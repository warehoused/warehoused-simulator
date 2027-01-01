import { randomUUID } from 'node:crypto';
import {
  CLOCK_SCALE, dockedPose, parseDockId, PalletLook, SITE_LAYOUTS, siteLayout, stagePose, YARD,
  type DeviceBootstrap, type DeviceCommand, type DeviceEvent, type DeviceEventInput, type DeviceEventReply, type Position, type Route,
} from '@warehoused/contracts';
import { Forklift, type Reality } from './forklift.js';
import { seeded, type Random } from './random.js';
import { Truck } from './truck.js';

const CUSTOMERS = ['Alder & Finch', 'Brightwell Foods', 'Corvid Outdoor', 'Dunmore Retail', 'Elmgate Home', 'Fenwick Medical', 'Garrow Tools', 'Hallam Books'];
/** Share of pallets whose records are slightly wrong, badly wrong, or about nothing at all. */
const SLIPS = { small: 0.03, large: 0.006, gone: 0.0015 };
/** The same pallet and records always give the same number, so a second count confirms the first and a restart forgets nothing. */
export function slip(palletId: string, units: number): number {
  let h = 2166136261;
  for (const c of `${palletId}:${units}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  const r = ((h ^ (h >>> 13)) >>> 0) / 4294967296;
  if (r < SLIPS.gone) return 0;
  if (r < SLIPS.gone + SLIPS.large) return Math.floor(units * 0.6);
  if (r < SLIPS.gone + SLIPS.large + SLIPS.small) return Math.max(1, units - Math.max(1, Math.floor(units * 0.015)));
  return units;
}
const CITIES = ['Bristol', 'Leeds', 'Norwich', 'Cardiff', 'Exeter', 'York', 'Dundee', 'Lincoln'];

/** The physical yard: vehicles, their motion, and what they report. Knows nothing about networking. */
export class World {
  clock: number;
  speed: number;
  paused: boolean;
  readonly trucks = new Map<string, Truck>();
  readonly forklifts = new Map<string, Forklift>();
  /** Set when our picture no longer matches the API's and has to be rebuilt. */
  resync: string | null = null;
  private events: DeviceEvent[] = [];
  private readonly applied = new Set<number>();
  private readonly rand: Random;
  private readonly bySite = new Map<string, Forklift[]>();
  /** Last command fetched on request, see `catchUp`. */
  cursor = 0;
  /** Pallets a demo incident has taken cases from. */
  private readonly disturbed = new Map<string, number>();
  private readonly reality: Reality = (palletId, units) => this.disturbed.get(palletId) ?? slip(palletId, units);
  /** Loads minus unloads per site, to keep stock level over time. */
  private readonly outflow = new Map<string, number>();

  constructor(state: DeviceBootstrap, seed = Date.now()) {
    this.rand = seeded(seed);
    this.clock = Date.parse(state.clock);
    this.speed = state.speed;
    this.paused = state.paused;
    this.cursor = state.lastCommandId;
    for (let i = Math.max(0, state.lastCommandId - 2000); i <= state.lastCommandId; i++) this.applied.add(i);
    const positions = new Map(state.positions.map((p) => [p.id, p]));

    for (const f of state.forklifts) {
      const at = positions.get(f.id);
      const forklift = new Forklift(f.id, f.siteId, f.slot, at?.b ?? 45 + this.rand() * 55, this.emit, f.kind, this.rand, this.reality);
      if (at) { forklift.pose = { x: at.x, z: at.z, h: at.h }; }
      const task = state.tasks.find((t) => t.forkliftId === f.id && t.status === 'assigned');
      if (task) forklift.assign(task);
      else if (f.status === 'charging') forklift.charge();
      else if (f.status === 'fault') forklift.breakDown(10);
      this.forklifts.set(f.id, forklift);
      this.bySite.set(f.siteId, [...(this.bySite.get(f.siteId) ?? []), forklift]);
    }
    state.trucks.forEach((t, i) => {
      const truck = new Truck(t.id, t.carrier, this.emit, this.rand, this.order);
      this.trucks.set(t.id, truck);
      const visit = state.visits.find((v) => v.truckId === t.id);
      const s = state.shipments.find((x) => x.truckId === t.id);
      if (s) truck.order = { shipmentId: s.id, originSiteId: s.originSiteId, destSiteId: s.destSiteId, pallets: s.pallets };
      if (visit) {
        const site = siteLayout(visit.siteId), docked = visit.dockId ? dockedPose(site, parseDockId(visit.dockId).index) : null;
        truck.handled = visit.done;
        if (visit.state === 'docked' || visit.state === 'complete') {
          truck.place('docked', visit.siteId, docked!);
          if (visit.state === 'complete') truck.depart(visit.siteId, visit.dockId!, s?.status === 'loaded' ? s.destSiteId : null);
        } else {
          if (visit.stageSlot !== null) truck.place('staged', visit.siteId, stagePose(visit.stageSlot));
          else truck.place('gate', visit.siteId, { ...YARD.gateIn, h: Math.PI });
          if (visit.state === 'assigned') truck.dock(visit.siteId, visit.dockId!);
        }
      } else if (!s) truck.rest(1 + ((i * 11) % state.trucks.length) * 7 + this.rand() * 8);
      else if (s.status === 'confirmed') truck.accept(truck.order!);
      else if (s.status === 'in_transit' && !s.destSiteId) truck.inTransit(20 + this.rand() * 40);
      else truck.driveIn((s.status === 'in_transit' ? s.destSiteId : s.originSiteId)!);
    });
  }

  private readonly emit = (e: DeviceEventInput) => {
    this.events.push({ ...e, id: randomUUID(), at: new Date(this.clock).toISOString() } as DeviceEvent);
  };
  takeEvents() { return this.events.splice(0, 100); }

  /** Stands in for the order feed of an ERP. */
  private readonly order = (truck: Truck) => {
    const busy = (siteId: string) => [...this.trucks.values()].filter((t) => t.order && (t.order.originSiteId === siteId || t.order.destSiteId === siteId)).length / siteLayout(siteId).docks;
    const sites = SITE_LAYOUTS.map((s) => ({ id: s.id, rank: busy(s.id) + this.rand() * 0.9 })).sort((a, b) => a.rank - b.rank);
    const site = sites[0]!.id;
    const pick = <T>(list: T[]) => list[Math.floor(this.rand() * list.length)]!;
    const city = pick(CITIES), out = this.outflow.get(site) ?? 0;
    const kind = out > 12 ? 'in' : out < -12 ? 'out' : pick(['in', 'in', 'out', 'out', 'transfer'] as const);
    const origin = kind === 'in' ? null : site, dest = kind === 'in' ? site : kind === 'transfer' ? sites[1]!.id : null;
    const minutes = (kind === 'transfer' ? 60 : 45) + this.rand() * 45;
    this.emit({
      type: 'order.received', truckId: truck.id, carrier: truck.carrier, customer: pick(CUSTOMERS), originSiteId: origin, destSiteId: dest,
      origin: origin ?? city, destination: dest ?? city, pallets: 4 + Math.floor(this.rand() * 5), dueAt: new Date(this.clock + minutes * 6e4).toISOString(),
    });
  };

  // ---------------------------------------------------------- API replies
  apply(command: DeviceCommand) {
    // The same command can arrive with a reply and over the socket.
    if (this.applied.has(command.id)) return;
    this.applied.add(command.id);
    if (this.applied.size > 6000) for (const id of this.applied) { this.applied.delete(id); if (this.applied.size <= 4000) break; }
    const c = command.body;
    if (c.type === 'demo.speed') { this.speed = c.speed; this.paused = c.paused; return; }
    if (c.type === 'demo.disturb') { this.disturbed.set(c.palletId, c.units); return; }
    if (c.type === 'demo.reset') { this.resync = 'demo data was reset'; return; }
    if ('truckId' in c) {
      const truck = this.trucks.get(c.truckId);
      if (!truck) return;
      if (c.type === 'order.accepted') truck.accept({ shipmentId: c.shipmentId, originSiteId: c.originSiteId, destSiteId: c.destSiteId, pallets: c.pallets });
      else if (c.type === 'order.rejected') truck.rest(20);
      else if (c.type === 'truck.collect') truck.collect(c.siteId);
      else if (c.type === 'truck.stage') truck.stage(c.siteId, c.slot);
      else if (c.type === 'truck.dock') { truck.dock(c.siteId, c.dockId); this.docks.set(c.truckId, c.dockId); }
      else if (c.type === 'truck.depart') truck.depart(c.siteId, this.docks.get(c.truckId) ?? this.nearestDock(truck, c.siteId), c.nextSiteId);
      else if (c.type === 'truck.delay') truck.holdUp(c.seconds);
      return;
    }
    const forklift = this.forklifts.get(c.forkliftId);
    if (c.type === 'forklift.task') { this.tasks.set(c.task.id, { truckId: c.task.truckId, siteId: c.task.siteId, kind: c.task.kind }); forklift?.assign(c.task); }
    else if (c.type === 'forklift.cancel') { if (forklift?.task?.id === c.taskId) forklift.cancel(); }
    else forklift?.breakDown(c.seconds);
  }
  private readonly docks = new Map<string, string>();
  private nearestDock(truck: Truck, siteId: string) {
    const site = siteLayout(siteId), f = site.flipped ? -1 : 1, x = (truck.pose.x - site.center.x) * f;
    return `${siteId}-D${Math.round(x / YARD.dockSpacing + (site.docks - 1) / 2) + 1}`;
  }

  handleReply(sent: DeviceEvent[], reply: DeviceEventReply) {
    for (const r of reply.results) {
      const event = sent.find((e) => e.id === r.id);
      if (!event) continue;
      const ok = r.status !== 'rejected';
      if (event.type === 'forklift.charging') this.forklifts.get(event.forkliftId)?.answer(ok);
      else if (event.type === 'order.received') { if (!ok) this.trucks.get(event.truckId)?.rest(20); }
      else if ((event.type === 'pallet.scanned' || event.type === 'pallet.missing') && ok) this.countPallet(event.taskId);
      else if (!ok && event.type !== 'dock.departed' && event.type !== 'forklift.repaired') this.resync = `${event.type} was refused: ${r.reason}`;
    }
    for (const c of reply.commands) this.apply(c);
  }
  private readonly tasks = new Map<string, { truckId: string | null; siteId: string; kind: string }>();
  private countPallet(taskId: string) {
    const t = this.tasks.get(taskId);
    if (!t) return;
    this.tasks.delete(taskId);
    const truck = t.truckId && this.trucks.get(t.truckId);
    if (truck && (t.kind === 'load' || t.kind === 'unload')) truck.handled++;
    if (t.kind === 'load' || t.kind === 'unload') this.outflow.set(t.siteId, (this.outflow.get(t.siteId) ?? 0) + (t.kind === 'load' ? 1 : -1));
  }

  // ---------------------------------------------------------- time
  step(dt: number) {
    this.clock += dt * 1000 * CLOCK_SCALE;
    const trucks = [...this.trucks.values()];
    for (const t of trucks) t.step(dt, trucks);
    for (const f of this.forklifts.values()) f.step(dt, this.bySite.get(f.siteId));
  }

  telemetry(): { clock: string; positions: Position[]; routes: Route[] } {
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const positions: Position[] = [], routes: Route[] = [];
    for (const t of this.trucks.values()) {
      const left = t.remaining();
      const eta = left === null ? undefined : new Date(this.clock + left * 1000 * CLOCK_SCALE).toISOString();
      positions.push({ id: t.id, kind: 'truck', x: r2(t.pose.x), z: r2(t.pose.z), h: r2(t.pose.h), v: r2(t.speed * 3.6), ...(eta && { eta }), ...(t.hidden && { hidden: true }) });
      if (t.routeChanged) { t.routeChanged = false; routes.push({ id: t.id, points: t.route() }); }
    }
    for (const f of this.forklifts.values()) {
      const look = PalletLook.safeParse(f.carrying);
      positions.push({ id: f.id, kind: f.kind, x: r2(f.pose.x), z: r2(f.pose.z), h: r2(f.pose.h), v: r2(f.speed * 3.6), ...(f.kind !== 'checker' && { b: r2(f.battery) }), ...(f.kind === 'reach' && { y: r2(f.lift), r: r2(f.reach) }), ...(f.kind === 'picker' && { y: r2(f.lift) }), ...(look.success && { c: look.data }) });
    }
    return { clock: new Date(this.clock).toISOString(), positions, routes };
  }
}
