/**
 * Runs hours of yard time against a real API and checks that nothing is lost.
 * Usage: API_URL=… CREDENTIALS_FILE=… HOURS=10 pnpm soak
 */
import { readFileSync } from 'node:fs';
import { CLOCK_SCALE, type StockLineDto } from '@warehoused/contracts';
import { DeviceClient } from './client.js';
import { fastForward } from './lockstep.js';
import { World } from './world.js';

const base = process.env.API_URL ?? 'http://127.0.0.1:4000';
const origin = process.env.WEB_ORIGIN ?? 'http://localhost:5180';
const hours = Number(process.env.HOURS ?? 10);
const credentials = JSON.parse(readFileSync(process.env.CREDENTIALS_FILE ?? '../warehoused-api/.data/demo-credentials.json', 'utf8')) as { deviceKey: string; users: { email: string; password: string; role: string }[] };

const viewer = credentials.users.find((u) => u.role === 'viewer')!;
const stock = async () => {
  const login = await fetch(`${base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ email: viewer.email, password: viewer.password }) });
  if (!login.ok) throw new Error(`Login failed: ${login.status}`);
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const lines = await (await fetch(`${base}/api/v1/inventory`, { headers: { cookie } })).json() as StockLineDto[];
  const total = new Map<string, number>();
  for (const l of lines) total.set(l.siteId, (total.get(l.siteId) ?? 0) + l.pallets);
  return total;
};

const client = new DeviceClient(base, credentials.deviceKey);
const world = new World(await client.bootstrap(), 7);
const before = await stock();
const net = new Map<string, number>();
const problems: string[] = [];
let scans = 0, orders = 0, worstWait = 0;

const original = world.handleReply.bind(world);
const sites = new Map<string, { siteId: string; kind: string }>();
world.handleReply = (sent, reply) => {
  for (const r of reply.results) {
    const e = sent.find((x) => x.id === r.id)!;
    if (r.status === 'rejected' && e.type !== 'forklift.charging') problems.push(`${e.type} refused: ${r.reason}`);
    if (e.type === 'order.received' && r.status === 'accepted') orders++;
    if (e.type === 'pallet.scanned' && r.status === 'accepted') {
      scans++;
      const t = sites.get(e.taskId);
      if (t && t.kind !== 'move') net.set(t.siteId, (net.get(t.siteId) ?? 0) + (t.kind === 'unload' ? 1 : -1));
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
    if (truck.inPhase > 600) problems.push(`${truck.id} has been ${truck.phase} for ${Math.round(truck.inPhase)} s`);
  }
  for (const f of world.forklifts.values()) if (f.state === 'working' && f.inState > 180) problems.push(`${f.id} has worked on one pallet for ${Math.round(f.inState)} s`);
  const state = await client.bootstrap();
  const taken = state.visits.filter((v) => v.state === 'assigned' || v.state === 'docked').map((v) => v.dockId);
  if (new Set(taken).size !== taken.length) problems.push('Two trucks share a dock');
  for (const v of state.visits) if (v.done > v.total) problems.push(`${v.truckId} handled ${v.done} of ${v.total} pallets`);
});
if (world.resync) problems.push(`Lost sync: ${world.resync}`);

const after = await stock();
for (const [site, count] of before) {
  const expected = count + (net.get(site) ?? 0);
  if (after.get(site) !== expected) problems.push(`${site} should hold ${expected} pallets but holds ${after.get(site)}`);
}
console.log(JSON.stringify({ hours, orders, palletsMoved: scans, longestPhaseSeconds: Math.round(worstWait), tookSeconds: Math.round((Date.now() - started) / 1000), problems: [...new Set(problems)].slice(0, 20) }, null, 2));
process.exit(problems.length ? 1 : 0);
