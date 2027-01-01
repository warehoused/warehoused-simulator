import { describe, expect, it } from 'vitest';
import { aisleX, DEFAULT_LAYOUTS, dockId, siteLayout, TRUCK, YARD, type DeviceBootstrap, type DeviceCommandBody, type ForkliftDto, type TaskDto, type TruckDto } from '@warehoused/contracts';
import { footprint, overlap } from '../src/footprint.js';
import type { Forklift } from '../src/forklift.js';
import { slip, World } from '../src/world.js';

const truck = (id: string): TruckDto => ({ id, carrier: 'Test', driver: 'A', plate: 'B', status: 'off_site', siteId: null, shipmentId: null, version: 1 });
const forklift = (id: string, slot: number): ForkliftDto => ({ id, siteId: 'WH-01', hall: 'D', kind: 'dock', model: 'M', operator: 'O', slot, status: 'idle', taskId: null, dockId: null, movesToday: 0, version: 1 });
const state = (over: Partial<DeviceBootstrap> = {}): DeviceBootstrap => ({
  contractVersion: '0.5.0', layouts: [...DEFAULT_LAYOUTS], clock: '2026-01-01T08:00:00.000Z', speed: 1, paused: false, lastCommandId: 0, telemetrySeq: 0,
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
  it.each([0, 5, 11])('goes from order to dock %i and out again', (index) => {
    const w = new World(state(), 3);
    until(w, 'order.received');
    send(w, { type: 'order.accepted', truckId: 'TRK-1', shipmentId: 'S', originSiteId: 'WH-01', destSiteId: null, pallets: 4 });
    send(w, { type: 'truck.collect', truckId: 'TRK-1', siteId: 'WH-01' });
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
      send(w, { type: 'order.accepted', truckId: 'TRK-1', shipmentId: 'S', originSiteId: 'WH-01', destSiteId: null, pallets: 4 });
      send(w, { type: 'truck.collect', truckId: 'TRK-1', siteId: 'WH-01' });
      until(w, 'gate.arrived');
      send(w, { type: 'truck.dock', truckId: 'TRK-1', siteId: 'WH-01', dockId: 'WH-01-D12' });
      for (let t = 0; t < seconds; t += 0.1) w.step(0.1);
      w.takeEvents();
      if (w.trucks.get('TRK-1')!.phase === 'docked') continue;
      send(w, { type: 'truck.dock', truckId: 'TRK-1', siteId: 'WH-01', dockId: 'WH-01-D1' });
      expect(until(w, 'dock.arrived')).toMatchObject({ dockId: 'WH-01-D1' });
      expect(Math.cos(w.trucks.get('TRK-1')!.pose.h)).toBeGreaterThan(0.99);
    }
  });
  it('does not drive through the truck in front', () => {
    const w = new World(state({ trucks: [truck('TRK-1'), truck('TRK-2')] }), 3);
    const [a, b] = [...w.trucks.values()] as [never, never] as unknown as [import('../src/truck.js').Truck, import('../src/truck.js').Truck];
    a.driveIn('WH-01', 'W');
    for (let t = 0; t < 5; t += 0.1) w.step(0.1);
    a.holdUp(20);
    b.driveIn('WH-01', 'W');
    let closest = Infinity;
    for (let t = 0; t < 15; t += 0.1) { w.step(0.1); closest = Math.min(closest, Math.hypot(a.pose.x - b.pose.x, a.pose.z - b.pose.z)); }
    expect(closest).toBeGreaterThan(TRUCK.length);
  });
});

const task = (over = {}) => ({ id: 'T', siteId: 'WH-01', kind: 'load' as const, status: 'assigned' as const, forkliftId: 'FL-1', palletId: 'P', shipmentId: 'S', truckId: 'TRK-1', dockId: 'WH-01-D1', from: { type: 'place' as const, placeId: 'WH-01-L01-05' }, to: { type: 'dock' as const, dockId: 'WH-01-D1' }, look: 'carton', units: 100, stops: null, priority: 0, version: 1, ...over });
describe('forklift', () => {
  it('carries a pallet, scans it, then parks', () => {
    const w = new World(state(), 3), f = w.forklifts.get('FL-1')!, home = { ...f.pose };
    send(w, { type: 'forklift.task', forkliftId: 'FL-1', task: task(), also: [] });
    until(w, 'pallet.scanned', 90);
    for (let t = 0; t < 40; t += 0.1) w.step(0.1);
    expect(Math.hypot(f.pose.x - home.x, f.pose.z - home.z)).toBeLessThan(0.5);
  });
  it('hands its pallet back when it breaks down', () => {
    const w = new World(state(), 3);
    send(w, { type: 'forklift.task', forkliftId: 'FL-1', task: task(), also: [] });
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

/** Pairs of vehicles that stand in each other. */
const touching = (all: Forklift[]) => all.flatMap((a, i) => all.slice(i + 1).filter((b) => a.siteId === b.siteId && overlap(a.pose, footprint(a.kind, !!a.carrying), b.pose, footprint(b.kind, !!b.carrying)) > 0.1)).length;

describe('inside the building', () => {
  const reach = (id: string, slot: number): ForkliftDto => ({ ...forklift(id, slot), kind: 'reach' });
  const spot = (placeId: string) => ({ type: 'place' as const, placeId });
  const job = (forkliftId: string, kind: 'putaway' | 'pick' | 'check' | 'count' | 'case', from: string, to: string) => ({ type: 'forklift.task' as const, forkliftId, task: { id: `T-${forkliftId}`, siteId: 'WH-01', kind, status: 'assigned' as const, forkliftId, palletId: 'P', shipmentId: null, truckId: null, dockId: null, from: spot(from), to: spot(to), look: 'carton', units: 100, stops: null as TaskDto['stops'], priority: 0, version: 1 }, also: [] as TaskDto[] });
  it('lifts a pallet into its position and stays inside the walls', () => {
    const w = new World(state({ forklifts: [reach('RT-1', 0)] }), 3), f = w.forklifts.get('RT-1')!, site = siteLayout('WH-01');
    send(w, job('RT-1', 'putaway', 'WH-01-L02-03', 'WH-01-DC0504'));
    let top = 0, side = 0, droppedAt = 0;
    for (let t = 0; t < 90 && f.task; t += 0.1) {
      const had = f.carrying;
      w.step(0.1);
      top = Math.max(top, f.lift); side = Math.max(side, Math.abs(f.reach));
      if (had && !f.carrying) droppedAt = f.lift;
      expect(Math.abs(f.pose.x - site.center.x)).toBeLessThan(site.building.width / 2);
      expect(f.pose.z - site.center.z).toBeLessThan(YARD.dockWallZ);
    }
    expect(f.task).toBeNull();
    expect(droppedAt).toBeCloseTo(0.2 + 3 * 2.3, 1);
    expect([top, side, f.lift, f.reach].map((n) => Math.round(n * 10) / 10)).toEqual([7.1, 2.1, 0, 0]);
  });
  it('lets nobody drive through anybody in an aisle', () => {
    const w = new World(state({ forklifts: [reach('RT-1', 0), reach('RT-2', 1), reach('RT-3', 2)] }), 3), all = [...w.forklifts.values()]; let hits = 0;
    all.forEach((f, i) => send(w, job(f.id, 'pick', `WH-01-DC0${i * 2 + 1}02`, `WH-01-L01-0${i + 1}`)));
    for (let t = 0; t < 200; t += 0.1) { w.step(0.1); hits += touching(all); }
    expect(hits).toBe(0);
    expect(all.every((f) => !f.task)).toBe(true);
  });
  const jack = (id: string, slot: number): ForkliftDto => ({ ...forklift(id, slot), kind: 'jack' });
  const picker = (id: string, slot: number): ForkliftDto => ({ ...forklift(id, slot), kind: 'picker' });
  it('rises to a position to count it, and reports what is really there', () => {
    const w = new World(state({ trucks: [], forklifts: [picker('PK-1', 0)] }), 3), f = w.forklifts.get('PK-1')!;
    send(w, { type: 'demo.disturb', palletId: 'P', units: 77 });
    send(w, job('PK-1', 'count', 'WH-01-DC0503', 'WH-01-DC0503'));
    let top = 0;
    for (let t = 0; t < 120; t += 0.1) { w.step(0.1); top = Math.max(top, f.lift); const e = w.takeEvents()[0]; if (e) { expect(e).toMatchObject({ type: 'pallet.counted', units: 77 }); break; } }
    expect(top).toBeCloseTo(4.6, 1);
    expect([f.lift, f.task]).toEqual([0, null]);
  });
  it('picks cases from several faces, one aisle after the other', () => {
    const w = new World(state({ trucks: [], forklifts: [jack('PJ-1', 0)] }), 3), f = w.forklifts.get('PJ-1')!, order = job('PJ-1', 'case', 'WH-01-DB0101', 'WH-01-L01-04'), visited = new Set<string>();
    const stops = ['WH-01-DB0101', 'WH-01-DB0401', 'WH-01-DG0201'].map((placeId) => ({ placeId, palletId: placeId, skuId: 'S', units: 10 })), site = siteLayout('WH-01');
    send(w, { ...order, task: { ...order.task, stops } });
    for (let t = 0; t < 200 && f.task; t += 0.1) { w.step(0.1); if (f.pose.z - site.center.z < -29 && f.pose.z - site.center.z > -66) visited.add(['DB', 'DG'].find((a) => Math.abs(aisleX(site, a) - (f.pose.x - site.center.x)) < 1.6) ?? 'elsewhere'); }
    expect(f.task).toBeNull();
    expect([...visited]).toEqual(['DB', 'DG']);
    expect(w.takeEvents().map((e) => e.type)).toEqual(['pallet.scanned']);
  });
  it('carries three pallets on one trip, and sets each down in its own lane', () => {
    const w = new World(state({ trucks: [], forklifts: [{ ...forklift('TJ-1', 0), kind: 'triple' }] }), 3), f = w.forklifts.get('TJ-1')!, base = job('TJ-1', 'case', 'WH-01-DA0101', 'WH-01-L01-01');
    const parts = ['L01-01', 'L01-02', 'L02-06'].map((lane, i) => ({ ...base.task, id: `T${i}`, to: spot(`WH-01-${lane}`), stops: [1, 2].map((n) => ({ placeId: `WH-01-D${'ABC'[i]}0${n + i}01`, palletId: `${i}${n}`, skuId: 'S', units: 5 })) }));
    send(w, { ...base, task: parts[0]!, also: parts.slice(1) });
    const loads: number[] = [], scans: string[] = [];
    for (let t = 0; t < 400 && f.task; t += 0.1) { w.step(0.1); if (f.carrying && loads.at(-1) !== f.load) loads.push(f.load); scans.push(...w.takeEvents().flatMap((e) => (e.type === 'pallet.scanned' ? [e.taskId] : []))); }
    expect([loads, scans]).toEqual([[3, 2, 1], ['T2', 'T1', 'T0']]);
  });
  it('carries on with the rest of a trip after a restart', () => {
    const at = (id: string, lane: string) => ({ ...job('TJ-1', 'case', 'WH-01-DA0101', lane).task, id, stops: [{ placeId: 'WH-01-DA0101', palletId: 'Q', skuId: 'S', units: 5 }] });
    const w = new World(state({ trucks: [], forklifts: [{ ...forklift('TJ-1', 0), kind: 'triple', status: 'working', taskId: 'T1' }], tasks: [at('T1', 'WH-01-L01-02'), at('T2', 'WH-01-L01-03')] }), 3);
    expect([until(w, 'pallet.scanned', 200), until(w, 'pallet.scanned', 200)].map((e) => 'taskId' in e && e.taskId)).toEqual(['T2', 'T1']);
  });
  it('fetches a pallet from the lane of another hall, and wraps one on foot', () => {
    const w = new World(state({ trucks: [], forklifts: [forklift('FL-1', 0), { ...forklift('PA-1', 0), kind: 'packer' }] }), 3);
    send(w, { type: 'forklift.task', forkliftId: 'FL-1', task: task({ from: spot('WH-01-L06-05') }), also: [] });
    send(w, { ...job('PA-1', 'case', 'WH-01-L02-05', 'WH-01-L02-05'), task: { ...job('PA-1', 'case', 'WH-01-L02-05', 'WH-01-L02-05').task, kind: 'wrap' } });
    expect(until(w, 'pallet.scanned', 100)).toMatchObject({ forkliftId: 'PA-1' });
    expect(until(w, 'pallet.scanned', 200)).toMatchObject({ forkliftId: 'FL-1' });
  });
  it('counts a pallet where it stands', () => {
    const w = new World(state({ forklifts: [{ ...forklift('CK-1', 0), kind: 'checker' }] }), 3);
    send(w, job('CK-1', 'check', 'WH-01-L03-02', 'WH-01-L03-02'));
    expect(until(w, 'pallet.checked', 60)).toMatchObject({ taskId: 'T-CK-1' });
  });
});

it('ignores a command it has already carried out', () => {
  const w = new World(state(), 3);
  w.apply({ id: 9001, body: { type: 'demo.speed', speed: 4, paused: false } });
  w.apply({ id: 9002, body: { type: 'demo.speed', speed: 10, paused: false } });
  w.apply({ id: 9001, body: { type: 'demo.speed', speed: 4, paused: false } });
  expect(w.speed).toBe(10);
});

it('gives a pallet the same mistake every time, and mostly none', () => {
  const pallets = Array.from({ length: 5000 }, (_, i) => `PAL-${10000 + i}`), wrong = pallets.filter((p) => slip(p, 100) !== 100);
  expect(wrong.length / pallets.length).toBeGreaterThan(0.025);
  expect(wrong.length / pallets.length).toBeLessThan(0.055);
  for (const p of wrong) expect(slip(p, 100)).toBe(slip(p, 100));
  expect(wrong.some((p) => slip(p, 100) === 0)).toBe(true);
});
