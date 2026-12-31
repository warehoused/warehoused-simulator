import {
  aisleX, checkerPose, dockX, INSIDE, parkingPose, parseDockId, parsePlace, pickerPose, placePoint, RACK, rackGrid, reachPose, siteLayout, toWorld, toWorldPose, YARD,
  type DeviceEventInput, type EquipmentKind, type Pose, type SiteLayout, type Spot, type TaskDto, type Vec2,
} from '@warehoused/contracts';
import { distance, turn } from './path.js';
import type { Random } from './random.js';

const SPEED: Record<EquipmentKind, number> = { forklift: 4.4, reach: 5.4, checker: 2.4, picker: 4.6 };
const REVERSE = 3.4, TURN = 3.6, LIFT = 2.4, REACH = 2.6;
const APRON_Z = -2.5, TRUCK_TAIL_Z = 1.4;
/** From the middle of a truck to the middle of the pallet on its forks. */
const FORKS = 2.05;
const DRAIN = 0.075, CHARGE = 1.1;
/** How often a delivery differs from what was announced. */
const MISSING = 0.008, DAMAGED = 0.02, SHORT = 0.03, OVER = 0.012;
/** How often a counter misreads. A second count then finds nothing wrong. */
const MISREAD = 0.01;

type Step =
  | { kind: 'move'; to: Vec2; reverse: boolean } | { kind: 'face'; h: number } | { kind: 'wait'; seconds: number } | { kind: 'do'; run: () => void }
  | { kind: 'lift'; to: number } | { kind: 'reach'; to: number } | { kind: 'enter'; aisle: string } | { kind: 'left' };

/** Which vehicle is in which aisle. Aisles are too narrow for two. */
export type AisleLocks = Map<string, string>;
/** What really stands on a pallet the records say holds `units`. */
export type Reality = (palletId: string, units: number) => number;

/** A yard forklift, an aisle truck, an order picker or a goods-in clerk. All plan in the site's local frame. */
export class Forklift {
  pose: Pose;
  battery: number;
  speed = 0;
  /** Fork height, and sideways reach towards the vehicle's own right. */
  lift = 0;
  reach = 0;
  task: TaskDto | null = null;
  carrying: string | null = null;
  state: 'free' | 'working' | 'asking' | 'charging' | 'fault' = 'free';
  inState = 0;
  private steps: Step[] = [];
  private fault = 0;
  private readonly site: SiteLayout;
  private readonly homeLocal: Pose;
  private readonly home: Pose;
  /** Two forklifts share a dock; each keeps to its own side of the door. */
  private readonly side: number;

  constructor(
    readonly id: string, readonly siteId: string, readonly slot: number, battery: number, private readonly emit: (e: DeviceEventInput) => void,
    readonly kind: EquipmentKind = 'forklift', private readonly rand: Random = () => 0.5, private readonly locks: AisleLocks = new Map(), private readonly reality: Reality = (_, units) => units,
  ) {
    this.site = siteLayout(siteId);
    this.homeLocal = kind === 'forklift' ? parkingPose(this.site, slot) : kind === 'reach' ? reachPose(this.site, slot) : kind === 'picker' ? pickerPose(this.site, slot) : checkerPose(this.site);
    this.home = toWorldPose(this.site, this.homeLocal);
    this.pose = { ...this.home };
    this.battery = kind === 'checker' ? 100 : battery;
    this.side = slot % 2 ? 1.05 : -1.05;
  }
  private set(state: Forklift['state']) { this.state = state; this.inState = 0; }

  // ---------------------------------------------------------- planning
  /** After a restart: a vehicle already standing in an aisle has it to itself. */
  claimAisle() {
    if (!this.inAisles || this.local.z > RACK.frontZ + 0.5) return;
    const aisle = rackGrid(this.site).aisles.sort((a, b) => Math.abs(aisleX(this.site, a) - this.local.x) - Math.abs(aisleX(this.site, b) - this.local.x))[0]!;
    this.locks.set(`${this.siteId}-${aisle}`, this.id);
  }
  /** Aisle trucks and order pickers work between the racks, from the cross aisle. */
  private get inAisles() { return this.kind === 'reach' || this.kind === 'picker'; }
  private get local(): Vec2 {
    const f = this.site.flipped ? -1 : 1;
    return { x: (this.pose.x - this.site.center.x) * f, z: (this.pose.z - this.site.center.z) * f };
  }
  private go(x: number, z: number, reverse = false): Step { return { kind: 'move', to: toWorld(this.site, { x, z }), reverse }; }
  private face(h: number): Step { return { kind: 'face', h: h + (this.site.flipped ? Math.PI : 0) }; }
  private do(run: () => void): Step { return { kind: 'do', run }; }

  /** From wherever the vehicle stands to the place all its trips start from. */
  private leave(from: Vec2): Step[] {
    if (this.kind === 'forklift') {
      const inside = from.z < YARD.dockWallZ && Math.abs(from.x) < this.site.building.width / 2;
      if (!inside) return from.z > 0 && from.z < 5 && Math.abs(from.x) < this.site.building.width / 2 ? [this.go(from.x, APRON_Z, true)] : [this.go(from.x, APRON_Z)];
      const door = this.nearestDoor(from.x);
      return [this.go(from.x, INSIDE.frontZ, true), this.go(door, INSIDE.frontZ, true), this.go(door, APRON_Z, true)];
    }
    if (this.kind === 'checker') return [this.go(from.x, -10.4)];
    const facingDocks = Math.cos(this.pose.h - (this.site.flipped ? Math.PI : 0)) > 0;
    // Interrupted work can leave the forks out, or the truck in the mouth of an aisle it still holds.
    const inAisle = from.z < RACK.frontZ + 0.5;
    return [{ kind: 'reach', to: 0 }, { kind: 'lift', to: 0 }, this.go(from.x, INSIDE.crossZ, inAisle ? !facingDocks : facingDocks), { kind: 'left' }];
  }
  private nearestDoor(x: number) {
    const doors = Array.from({ length: this.site.docks }, (_, i) => dockX(this.site, i));
    return doors.sort((a, b) => Math.abs(a - x) - Math.abs(b - x))[0]! + this.side;
  }
  /** To a spot and back out again, with `act` in between. Starts and ends on the vehicle's main path. */
  private visit(spot: Spot, act: Step[]): { steps: Step[]; back: Step[]; end: Vec2 } {
    if (spot.type === 'dock') {
      const x = dockX(this.site, parseDockId(spot.dockId).index) + this.side;
      return { steps: [this.go(x, APRON_Z), this.face(0), this.go(x, TRUCK_TAIL_Z), ...act], back: [this.go(x, APRON_Z, true)], end: { x, z: APRON_Z } };
    }
    const place = parsePlace(spot.placeId), p = placePoint(this.site, place);
    if (this.inAisles) {
      if (place.kind === 'rack') {
        const x = aisleX(this.site, place.aisle), out = Math.sign(p.x - x) * -(RACK.aisleWidth + RACK.depth) / 2;
        return {
          steps: [this.go(x, INSIDE.crossZ), { kind: 'enter', aisle: `${this.siteId}-${place.aisle}` }, this.face(Math.PI), this.go(x, p.z + (this.kind === 'picker' ? 0 : FORKS)), { kind: 'lift', to: this.kind === 'picker' ? Math.max(0, p.y - 0.2) : p.y }, { kind: 'reach', to: this.kind === 'picker' ? 0 : out }, ...act, { kind: 'reach', to: 0 }, { kind: 'lift', to: 0 }],
          back: [this.go(x, INSIDE.crossZ, true), { kind: 'left' }], end: { x, z: INSIDE.crossZ },
        };
      }
      return { steps: [this.go(p.x, INSIDE.crossZ), this.face(0), this.go(p.x, p.z - FORKS), ...act], back: [this.go(p.x, INSIDE.crossZ, true)], end: { x: p.x, z: INSIDE.crossZ } };
    }
    if (place.kind === 'lane') {
      const door = dockX(this.site, place.dock) + this.side;
      return {
        steps: [this.go(door, APRON_Z), this.go(door, INSIDE.frontZ), this.go(p.x, INSIDE.frontZ), this.face(Math.PI), this.go(p.x, p.z + FORKS), ...act],
        back: [this.go(p.x, INSIDE.frontZ, true), this.go(door, INSIDE.frontZ, true), this.go(door, APRON_Z, true)], end: { x: door, z: APRON_Z },
      };
    }
    return { steps: [this.go(p.x - 5.5, APRON_Z), this.go(p.x - 5.5, p.z), this.face(Math.PI / 2), this.go(p.x - FORKS, p.z), ...act], back: [this.go(p.x - 5.5, p.z, true), this.go(p.x - 5.5, APRON_Z)], end: { x: p.x - 5.5, z: APRON_Z } };
  }

  /** Takes cases from each face in turn. Faces in the same aisle need no trip back to the cross aisle. */
  private round(task: TaskDto): Step[] {
    const steps: Step[] = [], stops = task.stops ?? [];
    stops.forEach((stop, i) => {
      const place = parsePlace(stop.placeId), next = stops[i + 1] && parsePlace(stops[i + 1]!.placeId), before = stops[i - 1] && parsePlace(stops[i - 1]!.placeId);
      const same = (other?: ReturnType<typeof parsePlace> | false) => other && other.kind === 'rack' && place.kind === 'rack' && other.aisle === place.aisle;
      const act: Step[] = [{ kind: 'wait', seconds: Math.min(6, 1.5 + stop.units * 0.06) }, this.do(() => { this.carrying = task.look; })];
      const trip = this.visit({ type: 'place', placeId: stop.placeId }, act);
      steps.push(...(same(before) ? trip.steps.slice(3) : trip.steps), ...(same(next) ? [] : trip.back));
    });
    return steps;
  }
  assign(task: TaskDto) {
    this.task = task;
    this.carrying = null;
    this.set('working');
    const finish = (run: () => void) => this.do(() => { this.carrying = null; this.task = null; this.set('free'); run(); });
    const ids = { taskId: task.id, forkliftId: this.id };
    if (task.kind === 'check') {
      const p = placePoint(this.site, parsePlace((task.from as { placeId: string }).placeId)), x = p.x + 1.2;
      this.steps = [...this.leave(this.local), this.go(x, -10.4), this.go(x, p.z), this.face(-Math.PI / 2), { kind: 'wait', seconds: 4 }, finish(() => {
        const r = this.rand(), some = 1 + Math.floor(this.rand() * Math.max(1, task.units * 0.08));
        const units = r < SHORT ? Math.max(0, task.units - some) : r < SHORT + OVER ? task.units + some : task.units;
        this.emit({ type: 'pallet.checked', ...ids, units, damaged: this.rand() < DAMAGED });
      })];
      return;
    }
    if (task.kind === 'count') {
      const trip = this.visit(task.from, [{ kind: 'wait', seconds: 4 }]), real = this.reality(task.palletId, task.units);
      const seen = this.rand() < MISREAD ? Math.max(0, real - 3) : real;
      this.steps = [...this.leave(this.local), ...trip.steps, ...trip.back, finish(() => this.emit({ type: 'pallet.counted', ...ids, units: seen }))];
      return;
    }
    if (task.kind === 'case') {
      const drop = this.visit(task.to!, [{ kind: 'wait', seconds: 0.5 }, this.do(() => { this.carrying = null; })]);
      this.steps = [...this.leave(this.local), ...this.round(task), ...drop.steps, finish(() => this.emit({ type: 'pallet.scanned', ...ids }))];
      return;
    }
    const load = this.visit(task.from, [{ kind: 'wait', seconds: 0.5 }, this.do(() => {
      if (task.kind === 'unload' && this.rand() < MISSING) {
        // Nothing there: say so and take the next job.
        this.steps = [];
        this.task = null;
        this.set('free');
        this.emit({ type: 'pallet.missing', ...ids });
      } else this.carrying = task.look;
    }), { kind: 'wait', seconds: 0.3 }]);
    const drop = this.visit(task.to!, [{ kind: 'wait', seconds: 0.5 }, this.do(() => { this.carrying = null; })]);
    // The scan happens when the forks are clear, so the next job never starts with them in a rack.
    this.steps = [...this.leave(this.local), ...load.steps, ...load.back, ...drop.steps, finish(() => this.emit({ type: 'pallet.scanned', ...ids }))];
  }
  private park() {
    const h = this.homeLocal, line = this.kind === 'forklift' ? APRON_Z : this.inAisles ? INSIDE.crossZ : -10.4;
    this.steps = [...this.leave(this.local), this.go(h.x, line), ...(this.inAisles ? [this.face(h.h)] : []), this.go(h.x, h.z, this.inAisles), this.face(h.h)];
  }
  /** Drops the current task. The pallet is handed to someone else. */
  cancel() { this.task = null; this.carrying = null; this.steps = []; this.set('free'); }
  breakDown(seconds: number) { this.cancel(); this.fault = seconds; this.set('fault'); }
  charge() { this.set('charging'); if (distance(this.pose, this.home) > 0.5) this.park(); }
  answer(accepted: boolean) { if (this.state === 'asking') { if (accepted) this.charge(); else this.set('free'); } }

  // ---------------------------------------------------------- motion
  step(dt: number) {
    this.inState += dt;
    if (this.state === 'fault') {
      this.speed = 0;
      if ((this.fault -= dt) <= 0) { this.set('free'); this.emit({ type: 'forklift.repaired', forkliftId: this.id }); }
      return;
    }
    if (this.speed > 0 && this.kind !== 'checker') this.battery = Math.max(2, this.battery - DRAIN * dt);
    const home = distance(this.pose, this.home) < 0.5;
    if (this.state === 'free' && this.inState > 1.5 && !this.steps.length && !home) this.park();
    if (this.state === 'free' && this.inState > 1 && this.battery < 24) {
      this.set('asking');
      this.emit({ type: 'forklift.charging', forkliftId: this.id, battery: Math.round(this.battery) });
    }
    if (this.state === 'charging' && home && !this.steps.length) {
      this.battery = Math.min(100, this.battery + CHARGE * dt);
      if (this.battery >= 96) { this.set('free'); this.emit({ type: 'forklift.charged', forkliftId: this.id, battery: Math.round(this.battery) }); }
    }
    this.advance(dt);
  }
  private toward(value: number, target: number, rate: number, dt: number) { return value + Math.sign(target - value) * Math.min(Math.abs(target - value), rate * dt); }
  private advance(dt: number) {
    const step = this.steps[0];
    if (step?.kind !== 'move') this.speed = 0;
    if (!step) return;
    const next = () => { this.steps.shift(); };
    if (step.kind === 'do') { next(); step.run(); return; }
    if (step.kind === 'wait') { if ((step.seconds -= dt) <= 0) next(); return; }
    if (step.kind === 'face') { if (this.rotate(step.h, dt) < 0.03) next(); return; }
    if (step.kind === 'lift') { this.lift = this.toward(this.lift, step.to, LIFT, dt); if (this.lift === step.to) next(); return; }
    if (step.kind === 'reach') { this.reach = this.toward(this.reach, step.to, REACH, dt); if (this.reach === step.to) next(); return; }
    if (step.kind === 'enter') {
      const holder = this.locks.get(step.aisle);
      if (holder && holder !== this.id) return;
      this.locks.set(step.aisle, this.id);
      return next();
    }
    if (step.kind === 'left') { for (const [aisle, id] of this.locks) if (id === this.id) this.locks.delete(aisle); return next(); }
    const d = distance(this.pose, step.to);
    if (d < 0.12) { this.pose.x = step.to.x; this.pose.z = step.to.z; return next(); }
    const h = Math.atan2(step.to.x - this.pose.x, step.to.z - this.pose.z) + (step.reverse ? Math.PI : 0);
    if (this.rotate(h, dt) > 0.25) { this.speed = 0; return; }
    const max = step.reverse ? REVERSE : SPEED[this.kind];
    this.speed = Math.min(max, this.speed + 4 * dt, Math.max(0.8, d * 2));
    const go = Math.min(d, this.speed * dt);
    this.pose.x += ((step.to.x - this.pose.x) / d) * go;
    this.pose.z += ((step.to.z - this.pose.z) / d) * go;
  }
  private rotate(target: number, dt: number) {
    const err = turn(this.pose.h, target);
    this.pose.h += Math.sign(err) * Math.min(Math.abs(err), TURN * dt);
    return Math.abs(err);
  }
}
