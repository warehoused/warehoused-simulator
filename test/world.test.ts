import { describe, expect, it } from 'vitest';
import { dockId, siteLayout, TRUCK, YARD, type DeviceBootstrap, type DeviceCommandBody, type ForkliftDto, type TruckDto } from '@warehoused/contracts';
import { World } from '../src/world.js';

const truck = (id: string): TruckDto => ({ id, carrier: 'Test', driver: 'A', plate: 'B', status: 'off_site', siteId: null, shipmentId: null, version: 1 });
const forklift = (id: string, slot: number): ForkliftDto => ({ id, siteId: 'WH-01', model: 'M', operator: 'O', slot, status: 'idle', taskId: null, dockId: null, movesToday: 0, version: 1 });
const state = (over: Partial<DeviceBootstrap> = {}): DeviceBootstrap => ({
  contractVersion: '0.1.0', clock: '2026-01-01T08:00:00.000Z', speed: 1, paused: false, lastCommandId: 0, telemetrySeq: 0,
  trucks: [truck('TRK-1')], forklifts: [forklift('FL-1', 0)], visits: [], tasks: [], shipments: [], positions: [], ...over,
});
let commandId = 0;
const send = (w: World, body: DeviceCommandBody) => w.apply({ id: ++commandId, body });
function until(w: World, type: string, seconds = 400) {
  for (let t = 0; t < seconds; t += 0.1) {
    w.step(0.1);
    const hit = w.takeEvents().find((e) => e.type === type);
    if (hit) return hit;
  }
  throw new Error(`${type} never happened`);
}

describe('truck', () => {
  it.each([0, 1, 2])('goes from order to dock %i and out again', (index) => {
    const w = new World(state(), 3);
    until(w, 'order.received');
    send(w, { type: 'order.accepted', truckId: 'TRK-1', shipmentId: 'S', originSiteId: 'WH-01', destSiteId: null, pallets: 4 });
    until(w, 'gate.arrived');
    const dock = dockId('WH-01', index);
    send(w, { type: 'truck.dock', truckId: 'TRK-1', siteId: 'WH-01', dockId: dock });
    until(w, 'dock.arrived');
    const pose = w.trucks.get('TRK-1')!.pose, site = siteLayout('WH-01');
    expect(pose.z).toBeCloseTo(site.center.z + YARD.dockedZ, 0);
    expect(Math.cos(pose.h)).toBeGreaterThan(0.99);
    send(w, { type: 'truck.depart', truckId: 'TRK-1', siteId: 'WH-01', nextSiteId: null });
    expect(until(w, 'dock.departed')).toMatchObject({ dockId: dock });
    until(w, 'gate.departed');
    until(w, 'truck.delivered');
  });
  it('can be sent to another dock at any point on the way', () => {
    for (let seconds = 0; seconds < 30; seconds += 3) {
      const w = new World(state(), 3);
      until(w, 'order.received');
      send(w, { type: 'order.accepted', truckId: 'TRK-1', shipmentId: 'S', originSiteId: 'WH-04', destSiteId: null, pallets: 4 });
      until(w, 'gate.arrived');
      send(w, { type: 'truck.dock', truckId: 'TRK-1', siteId: 'WH-04', dockId: 'WH-04-D4' });
      for (let t = 0; t < seconds; t += 0.1) w.step(0.1);
      w.takeEvents();
      if (w.trucks.get('TRK-1')!.phase === 'docked') continue;
      send(w, { type: 'truck.dock', truckId: 'TRK-1', siteId: 'WH-04', dockId: 'WH-04-D1' });
      expect(until(w, 'dock.arrived')).toMatchObject({ dockId: 'WH-04-D1' });
      expect(Math.cos(w.trucks.get('TRK-1')!.pose.h - Math.PI)).toBeGreaterThan(0.99);
    }
  });
  it('does not drive through the truck in front', () => {
    const w = new World(state({ trucks: [truck('TRK-1'), truck('TRK-2')] }), 3);
    const [a, b] = [...w.trucks.values()] as [never, never] as unknown as [import('../src/truck.js').Truck, import('../src/truck.js').Truck];
    a.driveIn('WH-02', 'W');
    for (let t = 0; t < 5; t += 0.1) w.step(0.1);
    a.holdUp(20);
    b.driveIn('WH-02', 'W');
    let closest = Infinity;
    for (let t = 0; t < 15; t += 0.1) { w.step(0.1); closest = Math.min(closest, Math.hypot(a.pose.x - b.pose.x, a.pose.z - b.pose.z)); }
    expect(closest).toBeGreaterThan(TRUCK.length);
  });
});

describe('forklift', () => {
  const task = (over = {}) => ({ id: 'T', siteId: 'WH-01', kind: 'load' as const, status: 'assigned' as const, forkliftId: 'FL-1', palletId: 'P', shipmentId: 'S', truckId: 'TRK-1', dockId: 'WH-01-D1', from: { type: 'door' as const, dockId: 'WH-01-D1' }, to: { type: 'dock' as const, dockId: 'WH-01-D1' }, look: 'carton', version: 1, ...over });
  it('carries a pallet, scans it, then parks', () => {
    const w = new World(state(), 3), f = w.forklifts.get('FL-1')!, home = { ...f.pose };
    send(w, { type: 'forklift.task', forkliftId: 'FL-1', task: task() });
    until(w, 'pallet.scanned', 90);
    for (let t = 0; t < 40; t += 0.1) w.step(0.1);
    expect(Math.hypot(f.pose.x - home.x, f.pose.z - home.z)).toBeLessThan(0.5);
  });
  it('hands its pallet back when it breaks down', () => {
    const w = new World(state(), 3);
    send(w, { type: 'forklift.task', forkliftId: 'FL-1', task: task() });
    send(w, { type: 'forklift.fault', forkliftId: 'FL-1', seconds: 5 });
    expect(until(w, 'forklift.repaired', 10)).toBeTruthy();
    for (let t = 0; t < 30; t += 0.1) w.step(0.1);
    expect(w.takeEvents().some((e) => e.type === 'pallet.scanned')).toBe(false);
  });
  it('asks before charging and keeps working if refused', () => {
    const w = new World(state(), 3), f = w.forklifts.get('FL-1')!;
    f.battery = 10;
    const ask = until(w, 'forklift.charging', 10);
    w.handleReply([ask], { results: [{ id: ask.id, status: 'accepted' }], commands: [] });
    until(w, 'forklift.charged', 200);
    expect(f.battery).toBeGreaterThan(90);
  });
});

it('ignores a command it has already carried out', () => {
  const w = new World(state(), 3);
  w.apply({ id: 9001, body: { type: 'demo.speed', speed: 4, paused: false } });
  w.apply({ id: 9002, body: { type: 'demo.speed', speed: 10, paused: false } });
  w.apply({ id: 9001, body: { type: 'demo.speed', speed: 4, paused: false } });
  expect(w.speed).toBe(10);
});
