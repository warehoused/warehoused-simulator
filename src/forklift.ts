import {
  dockX, parkingPose, parseDockId, siteLayout, toWorld, toWorldPose, YARD,
  type DeviceEventInput, type Pose, type SiteLayout, type Spot, type TaskDto, type Vec2,
} from '@warehoused/contracts';
import { distance, turn } from './path.js';

const SPEED = 3.6, REVERSE = 2.4, TURN = 3.2, APRON_Z = -2.5;
const INSIDE_Z = -14, TRUCK_TAIL_Z = 1.4;
const DRAIN = 0.075, CHARGE = 1.1;

type Step = { kind: 'move'; to: Vec2; reverse: boolean } | { kind: 'face'; h: number } | { kind: 'wait'; seconds: number } | { kind: 'do'; run: () => void };

export class Forklift {
  pose: Pose;
  battery: number;
  speed = 0;
  task: TaskDto | null = null;
  carrying: string | null = null;
  state: 'free' | 'working' | 'asking' | 'charging' | 'fault' = 'free';
  inState = 0;
  private steps: Step[] = [];
  private fault = 0;
  private readonly site: SiteLayout;
  private readonly home: Pose;
  /** Two forklifts share a dock; each keeps to its own side of the door. */
  private readonly side: number;

  constructor(readonly id: string, readonly siteId: string, readonly slot: number, battery: number, private readonly emit: (e: DeviceEventInput) => void) {
    this.site = siteLayout(siteId);
    this.home = toWorldPose(this.site, parkingPose(this.site, slot));
    this.pose = { ...this.home };
    this.battery = battery;
    this.side = slot % 2 ? 1.05 : -1.05;
  }
  private set(state: Forklift['state']) { this.state = state; this.inState = 0; }

  private spot(spot: Spot): { at: Vec2; before: Vec2; h: number } {
    const flip = this.site.flipped ? Math.PI : 0;
    if (spot.type === 'slot') {
      const s = YARD.palletSlots[spot.slot]!;
      return { at: toWorld(this.site, { x: s.x - 2, z: s.z }), before: toWorld(this.site, { x: s.x - 5.5, z: s.z }), h: Math.PI / 2 + flip };
    }
    const x = dockX(this.site, parseDockId(spot.dockId).index) + this.side;
    const inside = spot.type === 'door';
    return { at: toWorld(this.site, { x, z: inside ? INSIDE_Z : TRUCK_TAIL_Z }), before: toWorld(this.site, { x, z: APRON_Z }), h: (inside ? Math.PI : 0) + flip };
  }
  /** Drives along the strip between the doors and the trucks, never through either. */
  private travel(from: Vec2, to: Vec2): Step[] {
    const z = toWorld(this.site, { x: 0, z: APRON_Z }).z;
    return [{ x: from.x, z }, { x: to.x, z }, to].map((p) => ({ kind: 'move' as const, to: p, reverse: false }));
  }

  assign(task: TaskDto) {
    const from = this.spot(task.from), to = this.spot(task.to);
    this.task = task;
    this.carrying = null;
    this.set('working');
    // Back away from wherever the last pallet went down before turning.
    this.steps = [
      ...this.backOut(), ...this.travel(this.pose, from.before),
      { kind: 'face', h: from.h }, { kind: 'move', to: from.at, reverse: false }, { kind: 'wait', seconds: 1 },
      { kind: 'do', run: () => { this.carrying = task.look; } }, { kind: 'wait', seconds: 0.5 },
      { kind: 'move', to: from.before, reverse: true }, ...this.travel(from.before, to.before),
      { kind: 'face', h: to.h }, { kind: 'move', to: to.at, reverse: false }, { kind: 'wait', seconds: 0.9 },
      { kind: 'do', run: () => {
        this.carrying = null;
        this.task = null;
        this.set('free');
        this.emit({ type: 'pallet.scanned', taskId: task.id, forkliftId: this.id });
      } },
    ];
  }
  private backOut(): Step[] {
    const f = this.site.flipped ? -1 : 1;
    const local = { x: (this.pose.x - this.site.center.x) * f, z: (this.pose.z - this.site.center.z) * f };
    const nearDoor = Math.abs(local.x) < this.site.building.width / 2 && (local.z < -4 || local.z > 0) && local.z < 5;
    return nearDoor ? [{ kind: 'move', to: toWorld(this.site, { x: local.x, z: APRON_Z }), reverse: true }] : [];
  }
  private park() {
    this.steps = [...this.backOut(), ...this.travel(this.pose, this.home), { kind: 'face', h: this.home.h }];
  }
  /** Drops the current task. The pallet is handed to someone else. */
  cancel() { this.task = null; this.carrying = null; this.steps = []; this.set('free'); }
  breakDown(seconds: number) { this.cancel(); this.fault = seconds; this.set('fault'); }
  charge() { this.set('charging'); if (distance(this.pose, this.home) > 0.5) this.park(); }
  answer(accepted: boolean) { if (this.state === 'asking') { if (accepted) this.charge(); else this.set('free'); } }

  step(dt: number) {
    this.inState += dt;
    if (this.state === 'fault') {
      this.speed = 0;
      if ((this.fault -= dt) <= 0) { this.set('free'); this.emit({ type: 'forklift.repaired', forkliftId: this.id }); }
      return;
    }
    if (this.speed > 0) this.battery = Math.max(2, this.battery - DRAIN * dt);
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
  private advance(dt: number) {
    const step = this.steps[0];
    if (!step) { this.speed = 0; return; }
    if (step.kind === 'do') { this.steps.shift(); step.run(); return; }
    if (step.kind === 'wait') { this.speed = 0; if ((step.seconds -= dt) <= 0) this.steps.shift(); return; }
    if (step.kind === 'face') { this.speed = 0; if (this.rotate(step.h, dt) < 0.03) this.steps.shift(); return; }
    const d = distance(this.pose, step.to);
    if (d < 0.12) { this.pose.x = step.to.x; this.pose.z = step.to.z; this.steps.shift(); return; }
    const h = Math.atan2(step.to.x - this.pose.x, step.to.z - this.pose.z) + (step.reverse ? Math.PI : 0);
    if (this.rotate(h, dt) > 0.25) { this.speed = 0; return; }
    const max = step.reverse ? REVERSE : SPEED;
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
