import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { CONTRACT_VERSION, type DeviceEvent } from '@warehoused/contracts';
import { DeviceClient } from './client.js';
import { catchUp, DT, fastForward } from './lockstep.js';
import { World } from './world.js';

const base = process.env.API_URL ?? 'http://127.0.0.1:4000';
const key = process.env.DEVICE_KEY ?? (process.env.CREDENTIALS_FILE ? (JSON.parse(readFileSync(process.env.CREDENTIALS_FILE, 'utf8')) as { deviceKey: string }).deviceKey : '');
if (!key) throw new Error('Set DEVICE_KEY, or CREDENTIALS_FILE to the file the API wrote when it created the demo data');
/** Motion seconds to run before going live, so a new yard is not empty. */
const WARM_UP = Number(process.env.WARM_UP ?? 110);

const client = new DeviceClient(base, key);
const log = (message: string) => console.log(`[simulator] ${message}`);

async function connect(): Promise<World> {
  for (;;) {
    try {
      const state = await client.bootstrap();
      if (state.contractVersion.split('.')[0] !== CONTRACT_VERSION.split('.')[0]) log(`Contract mismatch: API ${state.contractVersion}, simulator ${CONTRACT_VERSION}`);
      const world = new World(state);
      if (!state.visits.length && WARM_UP > 0) {
        log('Filling the empty yard');
        await fastForward(world, client, WARM_UP);
      }
      log(`Running ${world.trucks.size} trucks and ${world.forklifts.size} forklifts`);
      return world;
    } catch (err) {
      log(`Waiting for the API: ${err instanceof Error ? err.message : err}`);
      await sleep(2000);
    }
  }
}

let world = await connect();
let running = true;
const stopListening = client.listen((c) => world.apply(c), () => { catchUp(world, client).catch(() => { world.resync = 'missed commands'; }); }, () => { world.resync = 'socket was reconnected'; });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { running = false; stopListening(); });

/** One batch at a time, resent until the API has it. Event ids make a resend harmless. */
let pending: DeviceEvent[] = [];
async function flush(target: World) {
  while (running && target === world) {
    if (!pending.length) pending = target.takeEvents();
    if (!pending.length) { await sleep(15); continue; }
    try {
      const sent = pending;
      const reply = await client.events(sent);
      pending = [];
      target.handleReply(sent, reply);
    } catch (err) {
      log(`Event delivery failed, retrying: ${err instanceof Error ? err.message : err}`);
      await sleep(1000);
    }
  }
}
async function report(target: World) {
  while (running && target === world) {
    const next = sleep(200);
    await client.telemetry(target.telemetry()).catch((err: unknown) => log(`Telemetry failed: ${err instanceof Error ? err.message : err}`));
    await next;
  }
}

while (running) {
  void flush(world);
  void report(world);
  let last = performance.now(), debt = 0;
  while (running && !world.resync) {
    await sleep(20);
    const now = performance.now();
    if (!world.paused) debt = Math.min(debt + ((now - last) / 1000) * world.speed, 3);
    last = now;
    for (; debt >= DT / 2; debt -= DT / 2) world.step(DT / 2);
  }
  if (!running) break;
  log(`Rebuilding from the API: ${world.resync}`);
  pending = [];
  world = await connect();
}
