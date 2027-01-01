import {
  bezier, dockedPose, EDGES, gateIn, gateOut, parseDockId, roundCorners, routeToEdge, routeToGate, siteLayout, stagePose, toWorld, toWorldPose, TRUCK, YARD,
  type DeviceEventInput, type Edge, type Pose, type SiteLayout, type Vec2,
} from '@warehoused/contracts';
import { Path, turn } from './path.js';
import type { Random } from './random.js';

const ROAD_SPEED = 11, YARD_SPEED = 5, REVERSE_SPEED = 2.4, ACCEL = 2.6;
/** Motion seconds a pallet takes, until this truck has shown its own pace. */
const SECONDS_PER_PALLET = 12;

interface Leg { path: Path; reverse: boolean; max: number; done?: () => void; mark?: { at: number; run: () => void } }
export interface Order { shipmentId: string; originSiteId: string | null; destSiteId: string | null; pallets: number }
export type Phase = 'off' | 'ordering' | 'preparing' | 'road' | 'gate' | 'staging' | 'staged' | 'docking' | 'docked' | 'departing' | 'leaving' | 'transit';

export class Truck {
  pose: Pose = { x: 0, z: 0, h: 0 };
  phase: Phase = 'off';
  /** Motion seconds spent in this phase. */
  inPhase = 0;
  speed = 0;
  hidden = true;
  order: Order | null = null;
  handled = 0;
  legs: Leg[] = [];
  routeChanged = true;
  private s = 0;
  private timer = 0;
  private onTimer: (() => void) | null = null;
  private delay = 0;
  private blocked = 0;
  private ignore = 0;

  constructor(readonly id: string, readonly carrier: string, private readonly emit: (e: DeviceEventInput) => void, private readonly rand: Random, private readonly requestOrder: (t: Truck) => void) {}

  private set(phase: Phase) { this.phase = phase; this.inPhase = 0; }
  private wait(seconds: number, then: () => void) { this.timer = seconds; this.onTimer = then; }
  private edge(): Edge { return EDGES[Math.floor(this.rand() * EDGES.length)]!; }

  // ---------------------------------------------------------- lifecycle
  rest(seconds: number) {
    this.order = null;
    this.hidden = true;
    this.legs = [];
    this.routeChanged = true;
    this.speed = 0;
    this.set('off');
    this.wait(seconds, () => { this.set('ordering'); this.requestOrder(this); });
  }
  accept(order: Order) {
    this.order = order;
    this.set('preparing');
    // At our own sites the goods are picked first; the truck is called when they are ready.
    if (order.originSiteId) return;
    this.wait(4 + this.rand() * 10, () => {
      this.emit({ type: 'shipment.picked', shipmentId: order.shipmentId });
      this.emit({ type: 'shipment.collected', shipmentId: order.shipmentId });
      this.driveIn(order.destSiteId!);
    });
  }
  collect(siteId: string) { if (this.phase === 'preparing') this.driveIn(siteId); }
  driveIn(siteId: string, from: Edge | { siteId: string } = this.edge()) {
    this.emit({ type: 'truck.inbound', truckId: this.id, siteId });
    const path = new Path(routeToGate(from, siteId));
    if (typeof from === 'string') { this.pose = { ...path.point(0), h: path.heading(0) }; this.speed = ROAD_SPEED; }
    this.hidden = false;
    this.set('road');
    this.go([{ path, reverse: false, max: ROAD_SPEED, done: () => { this.set('gate'); this.emit({ type: 'gate.arrived', truckId: this.id, siteId }); } }]);
  }
  /** The API has already cleared the shipment; the truck just needs to be put back where it belongs. */
  place(phase: 'gate' | 'staged' | 'docked', siteId: string, local: Pose) {
    this.pose = toWorldPose(siteLayout(siteId), local);
    this.hidden = false;
    this.speed = 0;
    this.legs = [];
    this.set(phase);
  }
  inTransit(seconds: number) {
    this.hidden = true;
    this.set('transit');
    const order = this.order!;
    this.wait(seconds, () => {
      this.emit({ type: 'truck.delivered', truckId: this.id, shipmentId: order.shipmentId });
      this.rest(25 + this.rand() * 90);
    });
  }

  // ---------------------------------------------------------- commands
  private local(site: SiteLayout): Vec2 {
    const f = site.flipped ? -1 : 1;
    return { x: (this.pose.x - site.center.x) * f, z: (this.pose.z - site.center.z) * f };
  }
  private path(site: SiteLayout, points: Vec2[], radius = 7) { return new Path(roundCorners(points, radius).map((p) => toWorld(site, p))); }

  stage(siteId: string, slot: number) {
    const site = siteLayout(siteId), p = this.local(site), t = stagePose(slot);
    // Along the lane, then across into the slot, so parked trucks are never in the way.
    this.set('staging');
    this.go([{ path: this.path(site, [p, { x: p.x, z: YARD.laneZ }, { x: t.x - 15, z: YARD.laneZ }, { x: t.x - 7, z: t.z }, t]), reverse: false, max: YARD_SPEED, done: () => this.set('staged') }]);
  }
  dock(siteId: string, dockId: string) {
    const site = siteLayout(siteId), p = this.local(site), d = dockedPose(site, parseDockId(dockId).index), lane = YARD.laneZ;
    let approach: Vec2[], side = 1;
    if (p.x < gateIn(site).x + 8 && p.z > lane + 4) approach = [p, { x: p.x, z: lane }, { x: d.x + 9, z: lane }];
    else if (p.z > lane + 6) {
      if (d.x + 9 >= p.x + 14) approach = [p, { x: p.x + 5, z: p.z }, { x: p.x + 12, z: lane }, { x: d.x + 9, z: lane }];
      else { approach = [p, { x: p.x + 11, z: p.z }, { x: p.x + 11, z: lane }, { x: d.x - 9, z: lane }]; side = -1; }
    } else {
      const start = p.z < lane - 1 ? [p, { x: p.x, z: lane }] : [p];
      approach = d.x + 9 >= p.x + 3 ? [...start, { x: d.x + 9, z: lane }]
        : [...start, { x: p.x + 8, z: lane }, { x: p.x + 8, z: lane + 12 }, { x: d.x - 14, z: lane + 12 }, { x: d.x - 14, z: lane }, { x: d.x + 9, z: lane }];
    }
    this.set('docking');
    this.handled = 0;
    const back = [...bezier({ x: d.x + side * 9, z: lane }, { x: d.x, z: lane }, { x: d.x, z: lane - 9 }, 10), { x: d.x, z: d.z }];
    this.go([
      { path: this.path(site, approach), reverse: false, max: YARD_SPEED },
      { path: new Path(back.map((q) => toWorld(site, q))), reverse: true, max: REVERSE_SPEED, done: () => { this.set('docked'); this.emit({ type: 'dock.arrived', truckId: this.id, dockId }); } },
    ]);
  }
  depart(siteId: string, dockId: string, nextSiteId: string | null) {
    const site = siteLayout(siteId), p = this.local(site), out = gateOut(site);
    this.set('departing');
    const path = this.path(site, [p, { x: p.x, z: YARD.laneZ }, { x: out.x, z: YARD.laneZ }, out], 9);
    this.go([{
      path, reverse: false, max: YARD_SPEED,
      mark: { at: Math.min(20, path.length), run: () => this.emit({ type: 'dock.departed', truckId: this.id, dockId }) },
      done: () => {
        this.emit({ type: 'gate.departed', truckId: this.id, siteId });
        if (nextSiteId) return this.driveIn(nextSiteId, { siteId });
        this.set('leaving');
        const loaded = this.order?.originSiteId === siteId;
        this.go([{ path: new Path(routeToEdge(siteId, this.edge())), reverse: false, max: ROAD_SPEED, done: () => (loaded ? this.inTransit(40 + this.rand() * 80) : this.rest(25 + this.rand() * 110)) }]);
      },
    }]);
  }
  holdUp(seconds: number) { this.delay = seconds; }

  // ---------------------------------------------------------- motion
  private go(legs: Leg[]) { this.legs = legs; this.s = 0; this.routeChanged = true; }

  step(dt: number, others: Truck[]) {
    this.inPhase += dt;
    if (this.onTimer && (this.timer -= dt) <= 0) {
      const run = this.onTimer;
      this.onTimer = null;
      run();
    }
    if (this.delay > 0) { this.delay -= dt; this.speed = 0; return; }
    const leg = this.legs[0];
    if (!leg) { this.speed = 0; return; }
    const left = leg.path.length - this.s;
    let target = Math.min(leg.max, Math.sqrt(2 * ACCEL * Math.max(left, 0)) + 0.35);
    const bend = Math.abs(turn(leg.path.heading(this.s), leg.path.heading(this.s + 6)));
    if (!leg.reverse) target = Math.min(target, leg.max * Math.max(0.42, 1 - bend * 0.75));
    if (this.ignore > 0) this.ignore -= dt;
    else {
      const room = this.roomAhead(others, leg.reverse);
      if (room < Infinity) target = Math.min(target, Math.max(0, room * 0.9));
      if (target < 0.2) {
        // Two trucks waiting for each other would wait forever; after a while one goes.
        if ((this.blocked += dt) > 7) { this.blocked = 0; this.ignore = 5; }
      } else this.blocked = 0;
    }
    this.speed += Math.max(-ACCEL * 2.5 * dt, Math.min(ACCEL * dt, target - this.speed));
    this.s += Math.max(0, this.speed) * dt;
    const p = leg.path.point(this.s);
    this.pose = { ...p, h: leg.path.heading(this.s) + (leg.reverse ? Math.PI : 0) };
    if (leg.mark && this.s >= leg.mark.at) { const { run } = leg.mark; delete leg.mark; run(); }
    if (this.s >= leg.path.length - 0.05) {
      this.legs.shift();
      this.s = 0;
      if (!this.legs.length) { this.speed = 0; this.routeChanged = true; }
      leg.mark?.run();
      leg.done?.();
    }
  }
  /** Free metres before another truck, or Infinity. */
  private roomAhead(others: Truck[], reverse: boolean) {
    const h = this.pose.h + (reverse ? Math.PI : 0), dx = Math.sin(h), dz = Math.cos(h);
    let room = Infinity;
    for (const o of others) {
      if (o === this || o.hidden) continue;
      const rx = o.pose.x - this.pose.x, rz = o.pose.z - this.pose.z;
      const ahead = rx * dx + rz * dz, side = Math.abs(rx * dz - rz * dx);
      if (ahead <= 0 || ahead > 30) continue;
      const same = Math.cos(o.pose.h - this.pose.h) > 0.5;
      if (side > (same ? TRUCK.width * 0.9 : TRUCK.width * 1.4)) continue;
      if (Math.cos(o.pose.h - h) < -0.7 && side > 2.5) continue;
      if (!same && o.legs.length && o.id > this.id) continue;
      room = Math.min(room, ahead - TRUCK.length - 2.5);
    }
    return Math.max(room, 0);
  }

  /** Motion seconds until the current step ends, or null when waiting on others. */
  remaining(): number | null {
    if (this.phase === 'docked' && this.order) {
      const pace = this.handled ? this.inPhase / this.handled : SECONDS_PER_PALLET;
      return Math.max(0.5, this.order.pallets - this.handled) * pace;
    }
    if (this.phase === 'transit') return Math.max(0, this.timer);
    if (!this.legs.length) return null;
    return this.delay + this.legs.reduce((t, l, i) => t + (l.path.length - (i ? 0 : this.s)) / (l.max * 0.8), 0);
  }
  route(): [number, number][] {
    if (this.phase === 'leaving' || this.phase === 'departing' || !this.legs.length) return [];
    const points = this.legs.flatMap((l) => l.path.points);
    return points.slice(0, 200).map((p) => [Math.round(p.x * 10) / 10, Math.round(p.z * 10) / 10]);
  }
}
