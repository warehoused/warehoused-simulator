import { homePose, parsePlace, RACK, siteLayout, toWorldPose, YARD, type DeviceEventInput, type EquipmentKind, type Hall, type Pose, type SiteLayout, type Spot, type TaskDto } from '@warehoused/contracts';
import { distance } from './path.js';
import { later, meet, near, rehearse, TICK, type Frame, type Step, type Trip } from './plan.js';
import { Route } from './route.js';
import type { Random } from './random.js';

const DRAIN = 0.075, CHARGE = 1.1;
/** How often a delivery differs from what was announced. */
const MISSING = 0.008, DAMAGED = 0.02, SHORT = 0.03, OVER = 0.012;
/** How often a counter misreads. A second count then finds nothing wrong. */
const MISREAD = 0.01;

/** Seconds a trip may start later to let others pass. */
const DELAYS = [0, 0.5, 1, 2, 3, 4.5, 6, 8, 11, 15, 20];
/** Seconds of waiting after which others no longer start trips across this vehicle's way. */
const FIRST = 12;
/** Seconds without a free trip before a vehicle gets out of the way to its park, and before it drives regardless, if everyone stands still. */
const STEP_ASIDE = 5, FORCE = 8;
/** Seconds after which people on foot make way. */
const POLITE = 1.5;

/** What really stands on a pallet the records say holds `units`. */
export type Reality = (palletId: string, units: number) => number;

/** A task, with the others of the same trip when several pallets are picked in one round. */
export type Work = TaskDto & { also?: TaskDto[] };

/** Anyone who works inside, with or without a vehicle. All plan in the site's local frame. */

export class Forklift {
  pose: Pose;
  battery: number;
  speed = 0;
  /** Fork height, and sideways reach towards the vehicle's own right. */
  lift = 0;
  reach = 0;
  task: TaskDto | null = null;
  carrying: string | null = null;
  /** Pallets on the forks. */
  load = 1;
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
  private job: ((from: Pose) => Step[]) | null = null;
  private started = false;
  private aside = false;
  private fault = 0;
  private readonly site: SiteLayout;
  private readonly hall: Hall;
  private readonly home: Pose;

  constructor(
    readonly id: string, readonly siteId: string, hall: string, readonly slot: number, battery: number, private readonly emit: (e: DeviceEventInput) => void,
    readonly kind: EquipmentKind, private readonly rand: Random = () => 0.5, private readonly reality: Reality = (_, units) => units,
  ) {
    this.site = siteLayout(siteId);
    this.hall = this.site.halls.find((h) => h.code === hall)!;
    this.home = toWorldPose(this.site, homePose(this.hall, kind, slot));
    this.pose = { ...this.home };
    this.battery = this.onFoot ? 100 : battery;
  }
  get onFoot() { return this.kind === 'checker' || this.kind === 'packer' || this.kind === 'supervisor'; }
  private set(state: Forklift['state']) { this.state = state; this.inState = 0; }

  // ---------------------------------------------------------- planning
  private get local(): Pose {
    const f = this.site.flipped ? -1 : 1;
    return { x: (this.pose.x - this.site.center.x) * f, z: (this.pose.z - this.site.center.z) * f, h: this.pose.h - (this.site.flipped ? Math.PI : 0) };
  }
  private route(from: Pose) { const r = new Route(this.site, this.hall, this.kind, from); return this.onFoot ? r : r.tidy(); }
  private do(run: () => void, loaded?: boolean): Step { return { kind: 'do', run, ...(loaded !== undefined && { loaded }) }; }

  assign(task: Work) {
    this.task = task;
    this.carrying = null;
    this.set('working');
    this.job = this.planTask(task);
    // On its way to the park it keeps rolling until a trip for the new task is found.
    this.aside = !!this.trip;
    this.started = false;
    if (!this.trip) this.steps = this.job(this.local);
  }
  /** The steps of a task, from wherever the vehicle is when it starts. */
  private planTask(task: Work): (from: Pose) => Step[] {
    const finish = (run: () => void) => this.do(() => { this.carrying = null; this.task = null; this.set('free'); run(); }, false);
    const ids = { taskId: task.id, forkliftId: this.id }, placeOf = (s: Spot | null) => (s as { placeId: string }).placeId;
    if (task.kind === 'check') {
      return (from) => this.route(from).walk(placeOf(task.from), [{ kind: 'wait', seconds: 4 }, finish(() => {
        const r = this.rand(), some = 1 + Math.floor(this.rand() * Math.max(1, task.units * 0.08));
        const units = r < SHORT ? Math.max(0, task.units - some) : r < SHORT + OVER ? task.units + some : task.units;
        this.emit({ type: 'pallet.checked', ...ids, units, damaged: this.rand() < DAMAGED });
      })]).steps;
    }
    if (task.kind === 'count') {
      const real = this.reality(task.palletId, task.units), seen = this.rand() < MISREAD ? Math.max(0, real - 3) : real;
      return (from) => { const r = this.route(from).rack(placeOf(task.from), [{ kind: 'wait', seconds: 4 }]); r.steps.push(finish(() => this.emit({ type: 'pallet.counted', ...ids, units: seen }))); return r.steps; };
    }
    if (task.kind === 'wrap') return (from) => this.route(from).walk(placeOf(task.from), [{ kind: 'wait', seconds: 6 }, finish(() => this.emit({ type: 'pallet.scanned', ...ids }))]).steps;
    if (task.kind === 'case') {
      const parts = [task, ...(task.also ?? [])], stops = parts.flatMap((p, fork) => (p.stops ?? []).map((s) => ({ ...s, fork })));
      return (from) => {
        const r = this.route(from).round(stops, (stop) => ({ fork: stop.fork, act: [{ kind: 'wait', seconds: Math.min(8, 2.5 + stop.units * 0.06) }, this.do(() => { this.carrying = task.look; this.load = parts.length; }, true)] }));
        // The pallet at the tips of the forks goes down first.
        for (let fork = parts.length - 1; fork >= 0; fork--) {
          const part = parts[fork]!;
          r.lane(placeOf(part.to), [{ kind: 'wait', seconds: 1 }, fork ? this.do(() => { this.load = fork; }) : this.do(() => { this.carrying = null; }, false)], fork);
          // Reported once the vehicle has backed out, so nobody is sent to a pallet that is still in the way.
          r.back();
          r.steps.push(fork ? this.do(() => this.emit({ type: 'pallet.scanned', taskId: part.id, forkliftId: this.id })) : finish(() => this.emit({ type: 'pallet.scanned', ...ids })));
          if (fork) r.pause();
        }
        return r.steps;
      };
    }
    const take = [{ kind: 'wait', seconds: 0.5 } as Step, this.do(() => {
      if (task.kind === 'unload' && this.rand() < MISSING) {
        // Nothing there: say so and take the next job.
        this.halt();
        this.steps = [];
        this.task = null;
        this.set('free');
        this.emit({ type: 'pallet.missing', ...ids });
      } else this.carrying = task.look;
    }, true), { kind: 'wait', seconds: 0.3 } as Step];
    const leave: Step[] = [{ kind: 'wait', seconds: 0.5 }, this.do(() => { this.carrying = null; }, false)];
    return (from) => {
      const r = this.route(from);
      for (const [spot, act] of [[task.from, take], [task.to!, leave]] as const) {
        if (this.kind === 'dock') r.serve(spot, [...act]);
        else if (parsePlace(placeOf(spot)).kind !== 'rack') r.lane(placeOf(spot), [...act]);
        else r.rack(placeOf(spot), [...act]);
      }
      // The scan happens when the forks are clear, so the next job never starts with them in a rack.
      r.steps.push(finish(() => this.emit({ type: 'pallet.scanned', ...ids })));
      return r.steps;
    };
  }
  /** The supervisor walks the floor and stops here and there. */
  private stroll() {
    const half = this.hall.width / 2 - 12;
    this.steps = this.route(this.local).stroll(this.hall.x + (this.rand() * 2 - 1) * half).steps;
    this.inState = this.rand() * 15;
  }
  private park() {
    this.halt();
    this.steps = this.route(this.local).home(this.slot).steps;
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
    if (this.speed > 0 && !this.onFoot) this.battery = Math.max(2, this.battery - DRAIN * dt);
    const home = distance(this.pose, this.home) < 0.5;
    if (this.kind === 'supervisor') { if (this.inState > 60 && !this.steps.length) this.stroll(); }
    else if (this.state === 'free' && this.inState > 0.6 && !this.steps.length && !home) this.park();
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
    // Selectors make long rounds, so they plan two stops ahead. Others try the whole trip first.
    const pauses = this.steps.flatMap((s, i) => (s.kind === 'pause' && i ? [i] : [])), all = [...pauses, this.steps.length], stages = this.kind === 'triple' || this.kind === 'jack' ? [...new Set([all[1] ?? all[0]!, all[0]!])] : [...new Set([this.steps.length, all[0]!])];
    for (const end of mode === 'force' ? stages.slice(-1) : stages) {
      const planned = rehearse(this.kind, this.frame, this.steps.slice(0, end)), me = { kind: this.kind, frames: planned.frames };
      const close = this.others.filter((o) => o !== this && near(planned.frames, o.ahead)), traffic = close.map((o) => ({ kind: o.kind, frames: o.ahead }));
      this.wanted = { frames: planned.frames, blockers: close.filter((o) => !o.trip && meet(me, { kind: o.kind, frames: o.ahead })) };
      if (mode !== 'force' && this.stuck < FIRST * 2.5 && this.others.some((o) => o !== this && o.wanted && o.stuck > FIRST && o.stuck > this.stuck && !o.wanted.blockers.includes(this) && near(planned.frames, o.wanted.frames) && meet(me, { kind: o.kind, frames: o.wanted.frames }))) continue;
      for (const delay of mode === 'now' ? [0] : DELAYS) {
        const trip = later(planned, delay);
        // Squeezing past a standing vehicle is the last resort. Past a person it is never allowed.
        if (traffic.some((t, i) => !(mode === 'force' && !close[i]!.trip && close[i]!.onFoot === this.onFoot) && meet({ kind: this.kind, frames: trip.frames }, t))) continue;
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
  /** Someone on foot makes way for a vehicle that waits for them, by walking to the nearest spot off its way. */
  private makeWay(frames: readonly Frame[]): boolean {
    if (this.trip) return false;
    const from = this.pose, here = this.local;
    for (const far of [1, 1.6, 2.4, 3.4, 4.6]) for (let i = 0; i < 12; i++) {
      const a = (i * Math.PI) / 6, x = from.x + Math.sin(a) * far, z = from.z + Math.cos(a) * far, lz = here.z + Math.cos(a) * far * (this.site.flipped ? -1 : 1);
      if (lz > YARD.dockWallZ - 0.8 || lz < RACK.frontZ + 0.5) continue;
      const step: Step = { kind: 'move', to: { x, z }, reverse: false, at: { x, z } }, trip = rehearse(this.kind, this.frame, [step]), me = { kind: this.kind, frames: trip.frames };
      const end = { kind: this.kind, frames: trip.frames.slice(-1) };
      if (meet(end, { kind: 'dock', frames }) || this.others.some((o) => o !== this && near(trip.frames, o.ahead) && meet(me, { kind: o.kind, frames: o.ahead }))) continue;
      // The work itself is planned again from there.
      this.steps = [step];
      this.aside = !!this.task && !!this.job;
      this.started = false;
      this.trip = trip;
      this.end = 1;
      this.wanted = null;
      this.age = this.stuck = this.ran = 0;
      return true;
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
        this.steps = this.job(this.local);
        this.started = false;
      }
      const before = Math.floor(this.stuck / 0.5);
      this.stuck += dt;
      // Looking for a free trip takes work, so it is tried twice a second.
      if (this.stuck > dt && Math.floor(this.stuck / 0.5) === before) return;
      if (!this.depart()) {
        if (!this.onFoot && this.stuck > POLITE) for (const o of this.wanted?.blockers ?? []) if (o.onFoot) o.makeWay(this.wanted!.frames);
        // A queue resolves itself. In a circle, or behind someone parked, one has to squeeze past.
        if (this.stuck > FORCE && this.hopeless()) { if (this.depart('force')) this.forced++; }
        else if (this.stuck > STEP_ASIDE && this.task && !this.started && !this.aside && distance(this.pose, this.home) > 0.5) { this.park(); this.aside = true; }
        return;
      }
    }
    if (this.aside && this.job && Math.floor((this.age + dt) / 0.5) !== Math.floor(this.age / 0.5)) {
      const steps = this.steps;
      this.steps = this.job(this.local);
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
