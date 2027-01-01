import { randomUUID } from 'node:crypto';
import {
  CLOCK_SCALE, dockedPose, dockId, docksOf, dockX, gateIn, parseDockId, PalletLook, setLayouts, SITE_LAYOUTS, siteLayout, spotHall, stagePose,
  type DeviceBootstrap, type DeviceCommand, type DeviceEvent, type DeviceEventInput, type DeviceEventReply, type Position, type Route, type TaskDto,
} from '@warehoused/contracts';
import { Forklift, type Reality } from './forklift.js';
import { seeded, type Random } from './random.js';
import { Truck } from './truck.js';

const CUSTOMERS = ['Alder & Finch Grocers', 'Brightwell Foods', 'Corner Pantry', 'Dunmore Supermarkets', 'Elmgate Cafés', 'Fenwick Catering', 'Garrow Hotels', 'Hallam Schools'];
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
const SUPPLIERS = ['Bramley Mills', 'Coldharbour Dairy', 'Delmar Imports', 'Eastfield Farms', 'Foxley Drinks', 'Greenacre Foods'];
/** How much of a full pallet's stock leaves with a mixed one. */
const MIXED_SHARE = 0.35;
/** Outbound orders being picked in one hall. More would only make each of them wait longer. */
const MAX_PICKING = 3;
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
  /** Full pallets out minus in, per hall, to keep stock level over time. */
  private readonly outflow = new Map<string, number>();

  constructor(state: DeviceBootstrap, seed = Date.now()) {
    setLayouts(state.layouts);
    this.rand = seeded(seed);
    this.clock = Date.parse(state.clock);
    this.speed = state.speed;
    this.paused = state.paused;
    this.cursor = state.lastCommandId;
    for (let i = Math.max(0, state.lastCommandId - 2000); i <= state.lastCommandId; i++) this.applied.add(i);
    const positions = new Map(state.positions.map((p) => [p.id, p]));

    for (const f of state.forklifts) {
      const at = positions.get(f.id);
      const forklift = new Forklift(f.id, f.siteId, f.hall, f.slot, at?.b ?? 45 + this.rand() * 55, this.emit, f.kind, this.rand, this.reality);
      if (at) { forklift.pose = { x: at.x, z: at.z, h: at.h }; }
      // A selector carries on with every pallet of its trip that is not down yet.
      const [task, ...also] = state.tasks.filter((t) => t.forkliftId === f.id && t.status === 'assigned');
      if (task) { forklift.assign({ ...task, also }); for (const t of [task, ...also]) this.note(t); }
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
      if (s?.hall) this.halls.set(t.id, s.hall);
      if (s) truck.order = { shipmentId: s.id, originSiteId: s.originSiteId, destSiteId: s.destSiteId, pallets: s.pallets };
      if (visit) {
        const site = siteLayout(visit.siteId), docked = visit.dockId ? dockedPose(site, parseDockId(visit.dockId).index) : null;
        truck.handled = visit.done;
        if (visit.state === 'docked' || visit.state === 'complete') {
          truck.place('docked', visit.siteId, docked!);
          if (visit.state === 'complete') truck.depart(visit.siteId, visit.dockId!, s?.status === 'loaded' ? s.destSiteId : null);
        } else {
          if (visit.stageSlot !== null) truck.place('staged', visit.siteId, stagePose(visit.stageSlot));
          else truck.place('gate', visit.siteId, { ...gateIn(site), h: Math.PI });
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

  /** The hall each truck was last sent to. */
  private readonly halls = new Map<string, string>();
  /** Stands in for the order feed of an ERP. */
  private readonly order = (truck: Truck) => {
    // The hall with the fewest trucks per dock gets the next order, and none gets more than its people can handle.
    const work = new Map<string, { trucks: number; picking: number }>(), at = (key: string) => work.get(key) ?? { trucks: 0, picking: 0 };
    for (const t of this.trucks.values()) if (t.order && t.phase !== 'transit') { const key = `${t.order.originSiteId ?? t.order.destSiteId}${this.halls.get(t.id)}`, w = at(key); work.set(key, { trucks: w.trucks + 1, picking: w.picking + (t.phase === 'preparing' ? 1 : 0) }); }
    const places = SITE_LAYOUTS.flatMap((s) => s.halls.map((h) => {
      const key = s.id + h.code, { trucks, picking } = at(key), out = this.outflow.get(key) ?? 0;
      return { siteId: s.id, hall: h.code, out, rank: trucks / h.docks + this.rand() * 0.6, open: trucks <= h.docks, ship: picking < MAX_PICKING && out <= 8, receive: out > -8 };
    })).filter((p) => p.open && (p.ship || p.receive)).sort((a, b) => a.rank - b.rank);
    if (!places.length) { truck.rest(10 + this.rand() * 10); return; }
    const { siteId, hall, ship, receive } = places[0]!, pick = <T>(list: T[]) => list[Math.floor(this.rand() * list.length)]!;
    const city = pick(CITIES), arriving = !ship || (receive && this.rand() < 0.4), minutes = 45 + this.rand() * 45;
    this.halls.set(truck.id, hall);
    this.emit({
      type: 'order.received', truckId: truck.id, hall, carrier: truck.carrier, customer: pick(arriving ? SUPPLIERS : CUSTOMERS), originSiteId: arriving ? null : siteId, destSiteId: arriving ? siteId : null,
      origin: arriving ? city : siteId, destination: arriving ? siteId : city, pallets: 3 + Math.floor(this.rand() * 5), dueAt: new Date(this.clock + minutes * 6e4).toISOString(),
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
    if (c.type === 'forklift.task') { for (const t of [c.task, ...c.also]) this.note(t); forklift?.assign({ ...c.task, also: c.also }); }
    else if (c.type === 'forklift.cancel') { if (forklift?.task?.id === c.taskId) forklift.cancel(); }
    else forklift?.breakDown(c.seconds);
  }
  private readonly docks = new Map<string, string>();
  private nearestDock(truck: Truck, siteId: string) {
    const site = siteLayout(siteId), f = site.flipped ? -1 : 1, x = (truck.pose.x - site.center.x) * f;
    return dockId(siteId, Array.from({ length: docksOf(site) }, (_, i) => i).reduce((a, b) => (Math.abs(dockX(site, b) - x) < Math.abs(dockX(site, a) - x) ? b : a)));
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
  private readonly tasks = new Map<string, TaskDto>();
  /** Mixed pallets, which take less out of stock than a full one. */
  private readonly mixed = new Set<string>();
  private note(t: TaskDto) { this.tasks.set(t.id, t); if (t.kind === 'case') this.mixed.add(t.palletId); }
  private countPallet(taskId: string) {
    const t = this.tasks.get(taskId);
    if (!t) return;
    this.tasks.delete(taskId);
    const truck = t.truckId && this.trucks.get(t.truckId);
    if (truck && (t.kind === 'load' || t.kind === 'unload')) truck.handled++;
    if (t.kind !== 'load' && t.kind !== 'unload') return;
    const key = `${t.siteId}${spotHall(t.kind === 'load' ? t.from : t.to!).code}`, share = this.mixed.delete(t.palletId) ? MIXED_SHARE : 1;
    this.outflow.set(key, (this.outflow.get(key) ?? 0) + (t.kind === 'load' ? share : -1));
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
      positions.push({ id: f.id, kind: f.kind, x: r2(f.pose.x), z: r2(f.pose.z), h: r2(f.pose.h), v: r2(f.speed * 3.6), ...(!f.onFoot && { b: r2(f.battery) }), ...(f.kind === 'reach' && { y: r2(f.lift), r: r2(f.reach) }), ...(f.kind === 'picker' && { y: r2(f.lift) }), ...(look.success && { c: look.data, ...(f.load > 1 && { n: f.load }) }) });
    }
    return { clock: new Date(this.clock).toISOString(), positions, routes };
  }
}
