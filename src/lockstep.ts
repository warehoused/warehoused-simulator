import type { DeviceClient } from './client.js';
import type { World } from './world.js';

export const DT = 0.1;

/** Carries out commands that did not come as a reply to our own events. */
export async function catchUp(world: World, client: DeviceClient) {
  for (const c of await client.commands(world.cursor)) { world.apply(c); world.cursor = c.id; }
}

/** Runs the yard as fast as the API can answer, one event batch at a time. */
export async function fastForward(world: World, client: DeviceClient, seconds: number, onStep?: (elapsed: number) => void | Promise<void>) {
  for (let i = 0, n = Math.round(seconds / DT); i < n && !world.resync; i++) {
    world.step(DT);
    for (let events = world.takeEvents(); events.length; events = world.takeEvents()) world.handleReply(events, await client.events(events));
    if (i % 20 === 0) { await client.telemetry(world.telemetry()); await catchUp(world, client); }
    await onStep?.(i * DT);
  }
}
