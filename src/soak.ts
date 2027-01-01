/**
 * Runs hours of yard time against a real API and checks that nothing is lost.
 * Usage: API_URL=… CREDENTIALS_FILE=… HOURS=10 pnpm soak
 */
import { readFileSync } from 'node:fs';
import { CLOCK_SCALE, parseDockId, parsePlace, siteIds, type CountDto, type InteriorDto, type MovementDto, type PalletDto, type StockLineDto } from '@warehoused/contracts';
import { DeviceClient } from './client.js';
import { DT, fastForward } from './lockstep.js';
import { footprint, overlap } from './footprint.js';
import { World } from './world.js';

const base = process.env.API_URL ?? 'http://127.0.0.1:4000';
const origin = process.env.WEB_ORIGIN ?? 'http://localhost:5180';
const hours = Number(process.env.HOURS ?? 10);
const credentials = JSON.parse(readFileSync(process.env.CREDENTIALS_FILE ?? '../warehoused-api/.data/demo-credentials.json', 'utf8')) as { deviceKey: string; users: { email: string; password: string; role: string }[] };

const viewer = credentials.users.find((u) => u.role === 'viewer')!;
/** Signed in once; the soak outlasts no session. */
let session: string | undefined;
const read = async <T>(path: string): Promise<T> => {
  const res = await fetch(`${base}/api/v1/${path}`, { headers: { cookie: session! } });
  // The final checks ask for a lot at once, so they follow the API's pace.
  if (res.status === 429) { await new Promise((r) => setTimeout(r, 5000)); return read(path); }
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return await res.json() as T;
};
const enter = async (user: { email: string; password: string }) => {
  const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ email: user.email, password: user.password }) });
  if (!login.ok) throw new Error(`Login failed: ${login.status}`);
  return login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
};
const signIn = async () => { session = await enter(viewer); };
/** Something goes wrong every simulated hour, at each site in turn, so that every repair path is used. */
const INCIDENTS = ['pallet_damaged', 'lot_expired', 'bin_miscounted'];
let manager: { cookie: string; until: number } | undefined;
const goWrong = async (n: number) => {
  if (!manager || Date.now() > manager.until) manager = { cookie: await enter(credentials.users.find((u) => u.role === 'manager')!), until: Date.now() + 5 * 6e4 };
  for (const [i, kind] of INCIDENTS.entries()) {
    const res = await fetch(`${base}/api/v1/demo/incident`, { method: 'POST', headers: { 'content-type': 'application/json', origin, cookie: manager.cookie, 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ kind, siteId: SITES[(n + i) % SITES.length] }) });
    if (!res.ok) problems.push(`Incident ${kind} failed: ${res.status} ${await res.text()}`);
  }
};
const stock = async () => new Map((await read<StockLineDto[]>('inventory')).map((l) => [`${l.siteId} ${l.skuId}`, { siteId: l.siteId, pallets: l.pallets, units: l.units }]));
const SITES: string[] = [];
const latest = async (siteId: string) => (await read<MovementDto[]>(`movements?siteId=${siteId}`))[0]?.id ?? 0;

const client = new DeviceClient(base, credentials.deviceKey);
const world = new World(await client.bootstrap(), Number(process.env.SEED ?? 7));
SITES.push(...siteIds());
await signIn();
const before = await stock(), marks = new Map<string, number>();
for (const s of SITES) marks.set(s, await latest(s));
const problems: string[] = [];
const work = new Map<string, number>();
let scans = 0, orders = 0, worstWait = 0, events = 0;
const dockedAt = new Map<string, number>(), stays: number[] = [];
/** Seconds dock workers spent driving, standing with work, and without work, and how far goods stood from their truck. */
const dockWork = { driving: 0, standing: 0, free: 0 }, detours: number[] = [];

const original = world.handleReply.bind(world);
const sites = new Map<string, { siteId: string; kind: string }>();
world.handleReply = (sent, reply) => {
  for (const r of reply.results) {
    events++;
    const e = sent.find((x) => x.id === r.id)!;
    if (e.type === 'dock.arrived') dockedAt.set(e.truckId, Date.parse(e.at));
    if (e.type === 'dock.departed' && dockedAt.has(e.truckId)) stays.push((Date.parse(e.at) - dockedAt.get(e.truckId)!) / 1000 / CLOCK_SCALE);
    if (r.status === 'rejected' && e.type !== 'forklift.charging') problems.push(`${e.type} refused: ${r.reason}`);
    if (e.type === 'order.received' && r.status === 'accepted') orders++;
    if ((e.type === 'pallet.counted') && r.status === 'accepted') work.set('count', (work.get('count') ?? 0) + 1);
    if (e.type === 'pallet.scanned' && r.status === 'accepted') {
      scans++;
      const t = sites.get(e.taskId);
      if (t) work.set(t.kind, (work.get(t.kind) ?? 0) + 1);
    }
  }
  original(sent, reply);
};
for (const f of (await client.bootstrap()).tasks) sites.set(f.id, f);

const carryOut = world.apply.bind(world);
world.apply = (c) => { if (c.body.type === 'forklift.task') for (const t of [c.body.task, ...c.body.also]) {
  sites.set(t.id, t);
  const lane = t.kind === 'load' ? t.from : t.kind === 'unload' ? t.to : null, at = lane?.type === 'place' ? parsePlace(lane.placeId) : null;
  if (at?.kind === 'lane' && t.dockId) detours.push(Math.abs(at.dock - parseDockId(t.dockId).index));
} carryOut(c); };

/** Seconds during which two vehicles stood in each other, per pair of kinds, by depth. Slight touches do not count. */
const touching = new Map<string, number>(), TOUCH = 0.25;
let working = 0, throughPeople = 0;
const lookForOverlaps = () => {
  const all = [...world.forklifts.values()];
  for (const a of all) if (a.kind === 'dock') dockWork[a.state !== 'working' ? 'free' : a.speed > 0 ? 'driving' : 'standing'] += DT;
  for (const [i, a] of all.entries()) {
    if (a.speed > 0) working += DT;
    for (const b of all.slice(i + 1)) {
      if (a.siteId !== b.siteId || (!a.speed && !b.speed) || overlap(a.pose, footprint(a.kind, !!a.carrying), b.pose, footprint(b.kind, !!b.carrying)) < TOUCH) continue;
      const pair = [a.kind, b.kind].sort().join('+');
      touching.set(pair, (touching.get(pair) ?? 0) + DT);
      if (a.onFoot !== b.onFoot) throughPeople += DT;
    }
  }
};

const started = Date.now();
let nextCheck = 60, nextIncident = 120, incidents = 0;
await fastForward(world, client, (hours * 3600) / CLOCK_SCALE, async (t) => {
  lookForOverlaps();
  if (t >= nextIncident) { nextIncident += 3600 / CLOCK_SCALE; await goWrong(incidents++); }
  if (t < nextCheck) return;
  nextCheck += 60;
  for (const truck of world.trucks.values()) {
    worstWait = Math.max(worstWait, truck.inPhase);
    // Preparing includes picking the goods inside, which takes its turn behind other orders.
    if (truck.inPhase > (truck.phase === 'preparing' ? 900 : 600)) problems.push(`${truck.id} has been ${truck.phase} for ${Math.round(truck.inPhase)} s`);
  }
  for (const f of world.forklifts.values()) if (f.state === 'working' && f.inState > (f.kind === 'triple' ? 900 : 300)) {
    problems.push(`${f.id} has worked on one trip for ${Math.round(f.inState)} s`);
    console.error(`At ${Math.round(t)} s ${f.id} is stuck. Around it:\n  ${[...world.forklifts.values()].filter((o) => o.siteId === f.siteId).map((o) => o.describe()).join('\n  ')}`);
  }
  const state = await client.bootstrap();
  for (const truck of world.trucks.values()) {
    const siteId = truck.order?.originSiteId;
    if (truck.phase !== 'preparing' || truck.inPhase < 700 || !siteId) continue;
    const open = state.tasks.filter((x) => x.siteId === siteId), lanes = (await read<InteriorDto>(`sites/${siteId}/interior`)).places.filter((p) => p.id.includes('-L')), count = (kind: string, status: string) => open.filter((x) => x.kind === kind && x.status === status).length;
    console.error(`At ${Math.round(t)} s ${truck.id} has waited ${Math.round(truck.inPhase)} s for ${truck.order!.shipmentId} at ${siteId}. Lanes free ${lanes.filter((p) => p.status === 'free').length} of ${lanes.length}. Waiting/active: ${['pick', 'case', 'wrap', 'putaway', 'replenish', 'quarantine', 'check', 'count', 'load', 'unload'].map((k) => `${k} ${count(k, 'pending')}/${count(k, 'assigned')}`).join(', ')}
  ${open.filter((x) => x.shipmentId === truck.order!.shipmentId).map((x) => `${x.kind} ${x.status} ${x.forkliftId ?? ''} ${JSON.stringify(x.from)}`).join('\n  ')}
  ${[...world.forklifts.values()].filter((o) => o.siteId === siteId).map((o) => o.describe()).join('\n  ')}`);
  }
  const taken = state.visits.filter((v) => v.state === 'assigned' || v.state === 'docked').map((v) => v.dockId);
  if (new Set(taken).size !== taken.length) problems.push('Two trucks share a dock');
  for (const v of state.visits) if (v.done > v.total) problems.push(`${v.truckId} handled ${v.done} of ${v.total} pallets`);
});
if (world.resync) problems.push(`Lost sync: ${world.resync}`);

const after = await stock();
// Opening stock plus every recorded movement has to be the closing stock, per product.
const ledger = new Map([...before].map(([k, l]) => [k, { pallets: l.pallets, units: l.units }]));
let movements = 0;
const history: MovementDto[] = [];
for (const s of SITES) {
  for (let cursor = 0, more = true; more;) {
    const page = await read<MovementDto[]>(`movements?siteId=${s}${cursor ? `&before=${cursor}` : ''}`);
    const fresh = page.filter((m) => m.id > marks.get(s)!);
    for (const m of fresh) { const l = ledger.get(`${s} ${m.skuId}`) ?? { pallets: 0, units: 0 }; ledger.set(`${s} ${m.skuId}`, { pallets: l.pallets + m.palletDelta, units: l.units + m.unitDelta }); }
    movements += fresh.length;
    history.push(...fresh);
    more = page.length > 0 && fresh.length === page.length;
    cursor = page.at(-1)?.id ?? 0;
  }
}
for (const [k, l] of after) { const e = ledger.get(k); if (e?.pallets !== l.pallets || e.units !== l.units) problems.push(`${k}: movements add up to ${e?.pallets} pallets and ${e?.units} units, stock says ${l.pallets} and ${l.units}`); }
// Goods taken out of stock may only ship after someone released them, and nothing ships past its date.
const blocked = new Set<string>(), shipped: MovementDto[] = [];
for (const m of [...history].sort((x, y) => x.id - y.id)) {
  if (m.kind === 'block' || m.kind === 'quarantine') blocked.add(m.palletId);
  if (m.kind === 'release') blocked.delete(m.palletId);
  if (m.kind === 'ship') { shipped.push(m); if (blocked.has(m.palletId)) problems.push(`${m.palletId} was shipped while it was blocked`); }
}
const perishable = new Set((await read<InteriorDto>(`sites/${SITES[0]}/interior`)).skus.filter((s) => s.shelfDays !== null).map((s) => s.id)), dated = shipped.filter((m) => perishable.has(m.skuId));
for (let i = 0; i < dated.length; i += 10) await Promise.all(dated.slice(i, i + 10).map(async (m) => {
  const p = await read<PalletDto>(`pallets/${m.palletId}`);
  if (p.expiresAt && p.expiresAt <= m.at) problems.push(`${p.id} was shipped after it expired`);
}));
for (const s of SITES) {
  const { places } = await read<InteriorDto>(`sites/${s}/interior`), standing = places.filter((p) => p.status === 'occupied').map((p) => p.palletId);
  if (new Set(standing).size !== standing.length) problems.push(`${s}: a pallet stands in two places`);
}
const held = (await Promise.all(SITES.map((s) => read<InteriorDto>(`sites/${s}/interior`)))).map((x) => x.places.filter((p) => p.id.includes('-Q') && p.status !== 'free').length);
const counts = (await Promise.all(SITES.map((s) => read<CountDto[]>(`counts?siteId=${s}`)))).flat();
for (const c of counts) if (['counting', 'recount'].includes(c.status) && world.clock - Date.parse(c.openedAt) > 6 * 36e5) problems.push(`${c.id} has been open for hours`);
const outcomes = Object.fromEntries([...new Set(counts.map((c) => c.outcome ?? c.status))].map((o) => [o, counts.filter((c) => (c.outcome ?? c.status) === o).length]));
const took = (Date.now() - started) / 1000, overlapPct = (Math.max(0, [...touching.values()].reduce((a, b) => a + b, 0)) / Math.max(1, working)) * 100, dockAverage = stays.reduce((a, b) => a + b, 0) / Math.max(1, stays.length);
if (overlapPct >= 0.5) problems.push(`Vehicles stood in each other for ${overlapPct.toFixed(2)}% of their driving time`);
if (throughPeople > 1) problems.push(`Vehicles drove through people for ${throughPeople.toFixed(1)} s`);
// A short run has too few visits to judge.
if (hours >= 10 && dockAverage > 120) problems.push(`Trucks stood at a dock for ${dockAverage.toFixed(0)} s on average`);
console.log(JSON.stringify({
  hours, orders, events, palletsMoved: scans, movements, work: Object.fromEntries(work), kinds: Object.fromEntries([...new Set(history.map((m) => m.kind))].map((k) => [k, history.filter((m) => m.kind === k).length])), expiryChecked: dated.length, overlapSeconds: Object.fromEntries([...touching].map(([k, v]) => [k, Math.round(v)])), overlapSharePct: Math.round(([...touching.values()].reduce((a, b) => a + b, 0) / Math.max(1, working)) * 1000) / 10, forcedTrips: [...world.forklifts.values()].reduce((n, f) => n + f.forced, 0), latestCounts: outcomes, inQuarantine: held, truckVisits: stays.length, dockWorkPct: Object.fromEntries(Object.entries(dockWork).map(([k, n]) => [k, Math.round((n * 100) / (dockWork.driving + dockWork.standing + dockWork.free))])), docksFromGoods: Math.round((detours.reduce((a, b) => a + b, 0) / Math.max(1, detours.length)) * 100) / 100, averageDockSeconds: Math.round(stays.reduce((a, b) => a + b, 0) / Math.max(1, stays.length)),
  timesFasterThanMotion: Math.round(((hours * 3600) / CLOCK_SCALE / took) * 10) / 10, longestPhaseSeconds: Math.round(worstWait), tookSeconds: Math.round(took), problems: [...new Set(problems)].slice(0, 20),
}, null, 2));
process.exit(problems.length ? 1 : 0);
