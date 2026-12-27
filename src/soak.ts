/**
 * Runs hours of yard time against a real API and checks that nothing is lost.
 * Usage: API_URL=… CREDENTIALS_FILE=… HOURS=10 pnpm soak
 */
import { readFileSync } from 'node:fs';
import { CLOCK_SCALE, type MovementDto, type StockLineDto } from '@warehoused/contracts';
import { DeviceClient } from './client.js';
import { fastForward } from './lockstep.js';
import { World } from './world.js';

const base = process.env.API_URL ?? 'http://127.0.0.1:4000';
const origin = process.env.WEB_ORIGIN ?? 'http://localhost:5180';
const hours = Number(process.env.HOURS ?? 10);
const credentials = JSON.parse(readFileSync(process.env.CREDENTIALS_FILE ?? '../warehoused-api/.data/demo-credentials.json', 'utf8')) as { deviceKey: string; users: { email: string; password: string; role: string }[] };

const viewer = credentials.users.find((u) => u.role === 'viewer')!;
/** Signed in once; the soak outlasts no session. */
let session: string | undefined;
const read = async <T>(path: string) => {
  const res = await fetch(`${base}/api/v1/${path}`, { headers: { cookie: session! } });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return await res.json() as T;
};
const signIn = async () => {
  const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ email: viewer.email, password: viewer.password }) });
  if (!login.ok) throw new Error(`Login failed: ${login.status}`);
  session = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
};
const stock = async () => new Map((await read<StockLineDto[]>('inventory')).map((l) => [`${l.siteId} ${l.skuId}`, { siteId: l.siteId, pallets: l.pallets, units: l.units }]));
const perSite = (lines: Awaited<ReturnType<typeof stock>>) => {
  const total = new Map<string, number>();
  for (const l of lines.values()) total.set(l.siteId, (total.get(l.siteId) ?? 0) + l.pallets);
  return total;
};
const SITES = ['WH-01', 'WH-02', 'WH-03', 'WH-04', 'WH-05'];
const latest = async (siteId: string) => (await read<MovementDto[]>(`movements?siteId=${siteId}`))[0]?.id ?? 0;

const client = new DeviceClient(base, credentials.deviceKey);
const world = new World(await client.bootstrap(), 7);
await signIn();
const before = await stock(), marks = new Map<string, number>();
for (const s of SITES) marks.set(s, await latest(s));
const net = new Map<string, number>();
const problems: string[] = [];
const work = new Map<string, number>();
let scans = 0, orders = 0, worstWait = 0, events = 0;
const dockedAt = new Map<string, number>(), stays: number[] = [];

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
    if (e.type === 'pallet.scanned' && r.status === 'accepted') {
      scans++;
      const t = sites.get(e.taskId);
      if (t && ['load', 'unload', 'quarantine'].includes(t.kind)) net.set(t.siteId, (net.get(t.siteId) ?? 0) + (t.kind === 'unload' ? 1 : -1));
      if (t) work.set(t.kind, (work.get(t.kind) ?? 0) + 1);
    }
  }
  for (const c of reply.commands) if (c.body.type === 'forklift.task') sites.set(c.body.task.id, c.body.task);
  original(sent, reply);
};
for (const f of (await client.bootstrap()).tasks) sites.set(f.id, f);

const started = Date.now();
let nextCheck = 60;
await fastForward(world, client, (hours * 3600) / CLOCK_SCALE, async (t) => {
  if (t < nextCheck) return;
  nextCheck += 60;
  for (const truck of world.trucks.values()) {
    worstWait = Math.max(worstWait, truck.inPhase);
    // Preparing includes picking the goods inside, which takes its turn behind other orders.
    if (truck.inPhase > (truck.phase === 'preparing' ? 900 : 600)) problems.push(`${truck.id} has been ${truck.phase} for ${Math.round(truck.inPhase)} s`);
  }
  for (const f of world.forklifts.values()) if (f.state === 'working' && f.inState > 240) problems.push(`${f.id} has worked on one pallet for ${Math.round(f.inState)} s`);
  const state = await client.bootstrap();
  const taken = state.visits.filter((v) => v.state === 'assigned' || v.state === 'docked').map((v) => v.dockId);
  if (new Set(taken).size !== taken.length) problems.push('Two trucks share a dock');
  for (const v of state.visits) if (v.done > v.total) problems.push(`${v.truckId} handled ${v.done} of ${v.total} pallets`);
});
if (world.resync) problems.push(`Lost sync: ${world.resync}`);

const after = await stock();
// Opening stock plus every recorded movement has to be the closing stock, per product.
const ledger = new Map([...before].map(([k, l]) => [k, { pallets: l.pallets, units: l.units }]));
let movements = 0;
for (const s of SITES) {
  for (let cursor = 0, more = true; more;) {
    const page = await read<MovementDto[]>(`movements?siteId=${s}${cursor ? `&before=${cursor}` : ''}`);
    const fresh = page.filter((m) => m.id > marks.get(s)!);
    for (const m of fresh) { const l = ledger.get(`${s} ${m.skuId}`) ?? { pallets: 0, units: 0 }; ledger.set(`${s} ${m.skuId}`, { pallets: l.pallets + m.palletDelta, units: l.units + m.unitDelta }); }
    movements += fresh.length;
    more = page.length > 0 && fresh.length === page.length;
    cursor = page.at(-1)?.id ?? 0;
  }
}
for (const [k, l] of after) { const e = ledger.get(k); if (e?.pallets !== l.pallets || e.units !== l.units) problems.push(`${k}: movements add up to ${e?.pallets} pallets and ${e?.units} units, stock says ${l.pallets} and ${l.units}`); }
for (const [site, count] of perSite(before)) {
  const expected = count + (net.get(site) ?? 0);
  const holds = perSite(after).get(site);
  if (holds !== expected) problems.push(`${site} should hold ${expected} pallets but holds ${holds}`);
}
const took = (Date.now() - started) / 1000;
console.log(JSON.stringify({
  hours, orders, events, palletsMoved: scans, movements, work: Object.fromEntries(work), truckVisits: stays.length, averageDockSeconds: Math.round(stays.reduce((a, b) => a + b, 0) / Math.max(1, stays.length)),
  timesFasterThanMotion: Math.round(((hours * 3600) / CLOCK_SCALE / took) * 10) / 10, longestPhaseSeconds: Math.round(worstWait), tookSeconds: Math.round(took), problems: [...new Set(problems)].slice(0, 20),
}, null, 2));
process.exit(problems.length ? 1 : 0);
