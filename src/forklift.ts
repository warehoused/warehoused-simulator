import {
  aisleX, checkerPose, dockX, INSIDE, jackPose, parkingPose, parseDockId, parsePlace, pickerPose, placePoint, RACK, reachPose, siteLayout, toWorld, toWorldPose, YARD,
  type DeviceEventInput, type EquipmentKind, type Pose, type SiteLayout, type Spot, type TaskDto, type Vec2,
} from '@warehoused/contracts';
import { distance } from './path.js';
import { later, meet, near, rehearse, TICK, type Frame, type Step, type Trip } from './plan.js';
import type { Random } from './random.js';

const APRON_Z = -2.5, TRUCK_TAIL_Z = 1.4;
/** From the middle of a truck to the middle of the pallet on its forks. */
const FORKS = 2.05;
/** The same for a pallet jack, whose forks are right in front of the operator. */
const JACK_FORKS = 1.1;
const DRAIN = 0.075, CHARGE = 1.1;
/** How often a delivery differs from what was announced. */
const MISSING = 0.008, DAMAGED = 0.02, SHORT = 0.03, OVER = 0.012;
/** How often a counter misreads. A second count then finds nothing wrong. */
const MISREAD = 0.01;

/** Traffic on the apron and in the cross aisle keeps to one side, this far from the middle. */
const KEEP: ReadonlyMap<number, number> = new Map([[APRON_Z, 1.15], [INSIDE.crossZ, 1]]);
/** In an aisle, from here on inwards a vehicle no longer sticks out into the cross aisle. */
const CLEAR_OF_MOUTH = RACK.frontZ - 3.2;
/** Seconds a trip may start later to let others pass. */
const DELAYS = [0, 0.5, 1, 2, 3, 4.5, 6, 8, 11, 15, 20];
/** Seconds of waiting after which others no longer start trips across this vehicle's way. */
const FIRST = 12;
/** Seconds without a free trip before a vehicle gets out of the way to its park, and before it drives regardless, if everyone stands still. */
const STEP_ASIDE = 5, FORCE = 8;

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
  /** Trips that started although nobody could get out of the way. */
  forced = 0;
  private steps: Step[] = [];
  /** What is being driven right now, and for how long. */
  private trip: Trip | null = null;
  private age = 0;
  /** How many of the steps it covers. */
  private end = 0;
  private stuck = 0;
  /** The trip this vehicle is waiting for, and the vehicles that have to move first. */
  private wanted: { frames: readonly Frame[]; blockers: readonly Forklift[] } | null = null;
  private others: readonly Forklift[] = [];
  /** Plans the current task from anywhere, for when the vehicle had to step aside first. */
  private job: ((from: Vec2) => Step[]) | null = null;
  private started = false;
  private aside = false;
  private fault = 0;
  private readonly site: SiteLayout;
  private readonly homeLocal: Pose;
  private readonly home: Pose;
  /** Two forklifts share a dock; each keeps to its own side of the door. */
  private readonly side: number;

  constructor(
    readonly id: string, readonly siteId: string, readonly slot: number, battery: number, private readonly emit: (e: DeviceEventInput) => void,
    readonly kind: EquipmentKind = 'forklift', private readonly rand: Random = () => 0.5, private readonly reality: Reality = (_, units) => units,
  ) {
    this.site = siteLayout(siteId);
    this.homeLocal = kind === 'forklift' ? parkingPose(this.site, slot) : kind === 'reach' ? reachPose(this.site, slot) : kind === 'picker' ? pickerPose(this.site, slot) : kind === 'jack' ? jackPose(this.site, slot) : checkerPose(this.site);
    this.home = toWorldPose(this.site, this.homeLocal);
    this.pose = { ...this.home };
    this.battery = kind === 'checker' ? 100 : battery;
    this.side = slot % 2 ? 1.05 : -1.05;
  }
  private set(state: Forklift['state']) { this.state = state; this.inState = 0; }

  // ---------------------------------------------------------- planning
  /** The operator stands beside the goods instead of in front of them. */
  private get alongside() { return this.kind === 'picker' || this.kind === 'jack'; }
  /** Aisle trucks, order pickers and pallet jacks work between the racks, from the cross aisle. */
  private get inAisles() { return this.kind === 'reach' || this.alongside; }
  private get local(): Vec2 {
    const f = this.site.flipped ? -1 : 1;
    return { x: (this.pose.x - this.site.center.x) * f, z: (this.pose.z - this.site.center.z) * f };
  }
  private go(x: number, z: number, reverse = false): Step { return { kind: 'move', to: toWorld(this.site, { x, z }), reverse, at: { x, z } }; }
  private face(h: number): Step { return { kind: 'face', h: h + (this.site.flipped ? Math.PI : 0) }; }
  private do(run: () => void, loaded?: boolean): Step { return { kind: 'do', run, ...(loaded !== undefined && { loaded }) }; }
  /** Puts both ends of every trip along a shared route on the side for its direction. */
  private drive(steps: Step[]): Step[] {
    const moves = steps.filter((s) => s.kind === 'move');
    for (const [i, a] of moves.entries()) {
      const b = moves[i + 1], keep = KEEP.get(a.at.z);
      if (!b || !keep || b.at.z !== a.at.z || Math.abs(b.at.x - a.at.x) < 1) continue;
      const z = a.at.z + Math.sign(b.at.x - a.at.x) * keep;
      a.to = toWorld(this.site, { x: a.at.x, z });
      b.to = toWorld(this.site, { x: b.at.x, z });
    }
    return steps;
  }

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
    // Interrupted work can leave the forks out, or the truck in the mouth of an aisle.
    const inAisle = from.z < RACK.frontZ + 0.5;
    return [{ kind: 'reach', to: 0 }, { kind: 'lift', to: 0 }, this.go(from.x, INSIDE.crossZ, inAisle ? !facingDocks : facingDocks)];
  }
  private nearestDoor(x: number) {
    const doors = Array.from({ length: this.site.docks }, (_, i) => dockX(this.site, i));
    return doors.sort((a, b) => Math.abs(a - x) - Math.abs(b - x))[0]! + this.side;
  }
  /** To a spot and back out again, with `act` in between. Starts and ends on the vehicle's main path. */
  private visit(spot: Spot, act: Step[]): { steps: Step[]; back: Step[]; end: Vec2 } {
    if (spot.type === 'dock') {
      const x = dockX(this.site, parseDockId(spot.dockId).index) + this.side;
      return { steps: [this.go(x, APRON_Z), this.face(0), this.go(x, TRUCK_TAIL_Z), ...act, { kind: 'pause' }], back: [this.go(x, APRON_Z, true)], end: { x, z: APRON_Z } };
    }
    const place = parsePlace(spot.placeId), p = placePoint(this.site, place);
    if (this.inAisles) {
      if (place.kind === 'rack') {
        const x = aisleX(this.site, place.aisle), out = Math.sign(p.x - x) * -(RACK.aisleWidth + RACK.depth) / 2;
        return {
          steps: [this.go(x, INSIDE.crossZ), this.face(Math.PI), this.go(x, p.z + (this.alongside ? 0 : FORKS)), { kind: 'lift', to: this.kind === 'jack' ? 0 : this.alongside ? Math.max(0, p.y - 0.2) : p.y }, { kind: 'reach', to: this.alongside ? 0 : out }, ...act, { kind: 'reach', to: 0 }, { kind: 'lift', to: 0 }, ...(p.z > CLEAR_OF_MOUTH - 2 ? [this.go(x, CLEAR_OF_MOUTH)] : []), { kind: 'pause' }],
          back: [this.go(x, INSIDE.crossZ, true)], end: { x, z: INSIDE.crossZ },
        };
      }
      return { steps: [this.go(p.x, INSIDE.crossZ), this.face(0), this.go(p.x, p.z - (this.kind === 'jack' ? JACK_FORKS : FORKS)), ...act], back: [this.go(p.x, INSIDE.crossZ, true)], end: { x: p.x, z: INSIDE.crossZ } };
    }
    if (place.kind === 'lane') {
      const door = dockX(this.site, place.dock) + this.side;
      return {
        steps: [this.go(door, APRON_Z), this.go(door, INSIDE.frontZ), this.go(p.x, INSIDE.frontZ), this.face(Math.PI), this.go(p.x, p.z + FORKS), ...act, { kind: 'pause' }],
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
      const act: Step[] = [{ kind: 'wait', seconds: Math.min(6, 1.5 + stop.units * 0.06) }, this.do(() => { this.carrying = task.look; }, true)];
      const trip = this.visit({ type: 'place', placeId: stop.placeId }, act);
      steps.push(...(same(before) ? trip.steps.slice(2) : trip.steps), ...(same(next) ? [] : trip.back));
    });
    return steps;
  }
  assign(task: TaskDto) {
    this.task = task;
    this.carrying = null;
    this.set('working');
    this.job = this.planTask(task);
    // On its way to the park it keeps rolling until a trip for the new task is found.
    this.aside = !!this.trip;
    this.started = false;
    if (!this.trip) this.steps = this.drive(this.job(this.local));
  }
  /** The steps of a task, from wherever the vehicle is when it starts. */
  private planTask(task: TaskDto): (from: Vec2) => Step[] {
    const finish = (run: () => void) => this.do(() => { this.carrying = null; this.task = null; this.set('free'); run(); }, false);
    const ids = { taskId: task.id, forkliftId: this.id };
    if (task.kind === 'check') {
      const p = placePoint(this.site, parsePlace((task.from as { placeId: string }).placeId)), x = p.x + 1.2;
      return (from) => [...this.leave(from), this.go(x, -10.4), this.go(x, p.z), this.face(-Math.PI / 2), { kind: 'wait', seconds: 4 }, finish(() => {
        const r = this.rand(), some = 1 + Math.floor(this.rand() * Math.max(1, task.units * 0.08));
        const units = r < SHORT ? Math.max(0, task.units - some) : r < SHORT + OVER ? task.units + some : task.units;
        this.emit({ type: 'pallet.checked', ...ids, units, damaged: this.rand() < DAMAGED });
      })];
    }
    if (task.kind === 'count') {
      const trip = this.visit(task.from, [{ kind: 'wait', seconds: 4 }]), real = this.reality(task.palletId, task.units);
      const seen = this.rand() < MISREAD ? Math.max(0, real - 3) : real;
      return (from) => [...this.leave(from), ...trip.steps, finish(() => this.emit({ type: 'pallet.counted', ...ids, units: seen }))];
    }
    if (task.kind === 'case') {
      const drop = this.visit(task.to!, [{ kind: 'wait', seconds: 0.5 }, this.do(() => { this.carrying = null; }, false)]);
      return (from) => [...this.leave(from), ...this.round(task), ...drop.steps, finish(() => this.emit({ type: 'pallet.scanned', ...ids }))];
    }
    const load = this.visit(task.from, [{ kind: 'wait', seconds: 0.5 }, this.do(() => {
      if (task.kind === 'unload' && this.rand() < MISSING) {
        // Nothing there: say so and take the next job.
        this.halt();
        this.steps = [];
        this.task = null;
        this.set('free');
        this.emit({ type: 'pallet.missing', ...ids });
      } else this.carrying = task.look;
    }, true), { kind: 'wait', seconds: 0.3 }]);
    const drop = this.visit(task.to!, [{ kind: 'wait', seconds: 0.5 }, this.do(() => { this.carrying = null; }, false)]);
    // The scan happens when the forks are clear, so the next job never starts with them in a rack.
    return (from) => [...this.leave(from), ...load.steps, ...load.back, ...drop.steps, finish(() => this.emit({ type: 'pallet.scanned', ...ids }))];
  }
  private park() {
    const h = this.homeLocal, line = this.kind === 'forklift' ? APRON_Z : this.inAisles ? INSIDE.crossZ : -10.4;
    this.halt();
    this.steps = this.drive([...this.leave(this.local), this.go(h.x, line), ...(this.inAisles ? [this.face(h.h)] : []), this.go(h.x, h.z, this.inAisles), this.face(h.h)]);
  }
  /** Drops the current task. The pallet is handed to someone else. */
  cancel() { this.halt(); this.job = null; this.aside = false; this.task = null; this.carrying = null; this.steps = []; this.set('free'); }
  breakDown(seconds: number) { this.cancel(); this.fault = seconds; this.set('fault'); }
  charge() { this.set('charging'); if (distance(this.pose, this.home) > 0.5) this.park(); }
  answer(accepted: boolean) { if (this.state === 'asking') { if (accepted) this.charge(); else this.set('free'); } }

  // ---------------------------------------------------------- motion
  step(dt: number, others: readonly Forklift[] = []) {
    this.others = others;
    this.inState += dt;
    if (this.state === 'fault') {
      this.speed = 0;
      if ((this.fault -= dt) <= 0) { this.set('free'); this.emit({ type: 'forklift.repaired', forkliftId: this.id }); }
      return;
    }
    if (this.speed > 0 && this.kind !== 'checker') this.battery = Math.max(2, this.battery - DRAIN * dt);
    const home = distance(this.pose, this.home) < 0.5;
    if (this.state === 'free' && this.inState > 0.6 && !this.steps.length && !home) this.park();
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
  // ---------------------------------------------------------- traffic
  /** One line about what this vehicle is doing, for the traffic benchmark. */
  describe() {
    const w = this.wanted, who = w ? this.others.filter((o) => o !== this && near(w.frames, o.ahead) && meet({ kind: this.kind, frames: w.frames }, { kind: o.kind, frames: o.ahead })).map((o) => o.id) : [];
    return `${this.id} ${this.state} ${this.local.x.toFixed(1)},${this.local.z.toFixed(1)} ${this.task?.kind ?? ''} ${this.started ? 'midway' : 'fresh'}${this.aside ? ' aside' : ''} ${this.trip ? 'driving' : `stuck ${this.stuck.toFixed(0)} by ${who.join() || 'nobody'}`} forced ${this.forced} next ${JSON.stringify(this.steps.flatMap((s) => (s.kind === 'move' ? [[Math.round(s.at.x * 10) / 10, Math.round(s.at.z * 10) / 10]] : [])).slice(0, 6))}`;
  }
  private get frame(): Frame { return { pose: this.pose, lift: this.lift, reach: this.reach, speed: 0, loaded: !!this.carrying, step: 0 }; }
  /** Where this vehicle will be from now on, as far as anyone knows. */
  get ahead(): readonly Frame[] { return this.trip ? this.trip.frames.slice(Math.min(this.trip.frames.length - 1, Math.floor(this.age / TICK + 1e-6))) : [this.frame]; }
  /** Stops where it is. Others who counted on it to move on have to think again. */
  private halt() {
    this.wanted = null;
    if (!this.trip) return;
    const step = Math.max(last(this.trip.frames, Math.floor(this.age / TICK + 1e-6)).step, this.ran);
    this.steps = this.steps.slice(step);
    this.trip = null;
    this.speed = 0;
    this.stuck = 0;
    const me = { kind: this.kind, frames: this.ahead };
    for (const o of this.others) if (o !== this && o.trip && meet(me, { kind: o.kind, frames: o.ahead })) o.halt();
  }
  /** Steps of the current trip that are finished for certain. */
  private ran = 0;
  private depart(mode: 'plan' | 'now' | 'force' = 'plan') {
    const pause = this.steps.findIndex((s) => s.kind === 'pause'), stages = pause < 0 ? [this.steps.length] : [this.steps.length, pause];
    for (const end of mode === 'force' ? stages.slice(-1) : stages) {
      const planned = rehearse(this.kind, this.frame, this.steps.slice(0, end)), me = { kind: this.kind, frames: planned.frames };
      const close = this.others.filter((o) => o !== this && near(planned.frames, o.ahead)), traffic = close.map((o) => ({ kind: o.kind, frames: o.ahead }));
      this.wanted = { frames: planned.frames, blockers: close.filter((o) => !o.trip && meet(me, { kind: o.kind, frames: o.ahead })) };
      if (mode !== 'force' && this.stuck < FIRST * 2.5 && this.others.some((o) => o !== this && o.wanted && o.stuck > FIRST && o.stuck > this.stuck && !o.wanted.blockers.includes(this) && near(planned.frames, o.wanted.frames) && meet(me, { kind: o.kind, frames: o.wanted.frames }))) continue;
      for (const delay of mode === 'now' ? [0] : DELAYS) {
        const trip = later(planned, delay);
        if (traffic.some((t, i) => !(mode === 'force' && !close[i]!.trip) && meet({ kind: this.kind, frames: trip.frames }, t))) continue;
        this.trip = trip;
        this.end = end;
        this.wanted = null;
        this.age = this.stuck = this.ran = 0;
        this.started = true;
        return true;
      }
    }
    return false;
  }
  /** Whether waiting is pointless: those in the way are, in the end, waiting for this vehicle, which has waited longest of them, or one is parked with nothing to do. */
  private hopeless(): boolean {
    const seen = new Set<Forklift>(), look = (v: Forklift): boolean => (v.wanted?.blockers ?? []).some((o) => o === this || (v === this && !o.task && !o.steps.length && o.inState > 5) || (!seen.has(o) && !!seen.add(o) && o.stuck <= this.stuck && look(o)));
    return look(this);
  }
  private advance(dt: number) {
    if (!this.trip) {
      if (!this.steps.length) {
        if (!this.aside || !this.job) return;
        this.aside = false;
        this.steps = this.drive(this.job(this.local));
        this.started = false;
      }
      const before = Math.floor(this.stuck / 0.5);
      this.stuck += dt;
      // Looking for a free trip takes work, so it is tried twice a second.
      if (this.stuck > dt && Math.floor(this.stuck / 0.5) === before) return;
      if (!this.depart()) {
        // A queue resolves itself. In a circle, or behind someone parked, one has to squeeze past.
        if (this.stuck > FORCE && this.hopeless()) { if (this.depart('force')) this.forced++; }
        else if (this.stuck > STEP_ASIDE && this.task && !this.started && !this.aside && distance(this.pose, this.home) > 0.5) { this.park(); this.aside = true; }
        return;
      }
    }
    if (this.aside && this.job && Math.floor((this.age + dt) / 0.5) !== Math.floor(this.age / 0.5)) {
      const steps = this.steps;
      this.steps = this.drive(this.job(this.local));
      if (this.depart('now')) this.aside = false; else { this.steps = steps; this.wanted = null; }
    }
    const trip = this.trip!;
    this.age += dt;
    const at = this.age / TICK, i = Math.floor(at + 1e-6), a = last(trip.frames, i), b = last(trip.frames, i + 1), k = Math.min(1, Math.max(0, at - i));
    this.pose = { x: a.pose.x + (b.pose.x - a.pose.x) * k, z: a.pose.z + (b.pose.z - a.pose.z) * k, h: a.pose.h + (b.pose.h - a.pose.h) * k };
    this.lift = a.lift + (b.lift - a.lift) * k;
    this.reach = a.reach + (b.reach - a.reach) * k;
    this.speed = a.speed;
    while (trip.marks[0] && trip.marks[0].frame <= i) {
      const mark = trip.marks.shift()!;
      this.ran = mark.step + 1;
      mark.run();
      // What was just done can end the trip, such as a pallet that is not there.
      if (this.trip !== trip) return;
    }
    if (i >= trip.frames.length - 1) { this.trip = null; this.steps = this.steps.slice(this.end + 1); this.speed = 0; this.stuck = 0; }
  }
}
const last = <T>(list: readonly T[], i: number) => list[Math.min(i, list.length - 1)]!;
