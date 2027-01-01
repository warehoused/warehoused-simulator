/** Keeps one building as busy as it can be and measures how traffic copes. Needs no API: `pnpm traffic` */
import { pathToFileURL } from 'node:url';
import { laneId, LANE_SLOTS, rackGrid, rackId, SITE_LAYOUTS, siteLayout, type EquipmentKind, type TaskDto } from '@warehoused/contracts';
import { footprint, overlap } from './footprint.js';
import { Forklift } from './forklift.js';
import { seeded } from './random.js';

const DT = 0.1;
export function busy(siteId: string, minutes: number) {
  const site = siteLayout(siteId), grid = rackGrid(site), rand = seeded(5), pick = (n: number) => Math.floor(rand() * n);
  const crew: [EquipmentKind, number][] = [['forklift', 4], ['reach', 4], ['picker', 2], ['jack', 2], ['checker', 1]], done = new Map<string, number>();
  const all = crew.flatMap(([kind, n]) => Array.from({ length: n }, (_, slot) => new Forklift(`${kind}-${slot}`, siteId, slot, 100, (e) => { if (e.type === 'pallet.scanned' || e.type === 'pallet.counted' || e.type === 'pallet.checked') done.set(kind, (done.get(kind) ?? 0) + 1); }, kind, rand)));
  let id = 0, touching = 0, driving = 0, longest = 0;
  const aisleOf = (t: TaskDto | null) => (t ? [t.from, t.to] : []).flatMap((s) => (s?.type === 'place' && /-[A-Z]\d/.test(s.placeId) && !/-L\d/.test(s.placeId) ? [s.placeId[6]!] : []));
  const spots = () => new Set(all.flatMap((f) => [f.task?.from, f.task?.to].flatMap((s) => (s?.type === 'place' ? [s.placeId] : []))));
  const place = (make: () => string) => { const taken = spots(); for (;;) { const p = make(); if (!taken.has(p)) return { type: 'place' as const, placeId: p }; } };
  const rack = () => place(() => { for (;;) { const a = grid.aisles[pick(grid.aisles.length)]!; if (all.filter((f) => aisleOf(f.task).includes(a)).length < 1) return rackId(siteId, a, 1 + pick(grid.baysPerSide * 2), 1 + pick(grid.levels)); } });
  const ground = () => { const p = rack(); return { ...p, placeId: p.placeId.replace(/\d$/, '1') }; };
  const lane = (dock = pick(site.docks)) => place(() => laneId(siteId, dock, pick(LANE_SLOTS)));
  for (let t = 0; t < minutes * 60; t += DT) {
    for (const f of all) {
      if (f.state !== 'free' || f.task || f.inState < 0.3) continue;
      const dock = Math.floor(f.slot / 2) % site.docks, bay = { type: 'dock' as const, dockId: `${siteId}-D${dock + 1}` }, flip = f.kind === 'forklift' ? (Math.floor(t / 90) + dock) % 2 === 0 : rand() < 0.5;
      const from = f.kind === 'forklift' ? (flip ? bay : lane(dock)) : f.kind === 'picker' ? rack() : f.kind === 'jack' ? ground() : f.kind === 'checker' ? lane() : flip ? rack() : lane(), to = f.kind === 'forklift' ? (flip ? lane(dock) : bay) : f.kind === 'reach' ? (flip ? lane() : rack()) : f.kind === 'jack' ? lane() : from;
      f.assign({ id: String(++id), siteId, kind: f.kind === 'forklift' ? (flip ? 'unload' : 'load') : f.kind === 'picker' ? 'count' : f.kind === 'jack' ? 'case' : f.kind === 'checker' ? 'check' : flip ? 'pick' : 'putaway', status: 'assigned', forkliftId: f.id, palletId: 'P', shipmentId: null, truckId: null, dockId: null, from, to, look: 'carton', units: 50, stops: f.kind === 'jack' ? [from, ground()].map((s) => ({ placeId: (s as { placeId: string }).placeId, palletId: 'Q', skuId: 'S', units: 20 })) : null, priority: 0, version: 1 } as TaskDto);
    }
    for (const f of all) f.step(DT, all);
    for (const [i, a] of all.entries()) {
      if (a.speed > 0) driving += DT;
      longest = Math.max(longest, a.task ? a.inState : 0);
      for (const b of all.slice(i + 1)) if ((a.speed || b.speed) && overlap(a.pose, footprint(a.kind, !!a.carrying), b.pose, footprint(b.kind, !!b.carrying)) > 0.1) touching += DT;
    }
  }
  return { perMinute: Object.fromEntries([...done].map(([k, n]) => [k, +(n / minutes).toFixed(1)])), touchingPct: +((touching / driving) * 100).toFixed(2), forced: all.reduce((n, f) => n + f.forced, 0), longestTask: Math.round(longest), all };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) for (const { id } of SITE_LAYOUTS) {
  const { all, ...result } = busy(id, Number(process.env.MINUTES ?? 10));
  if (process.env.TRACE) for (const f of all) console.log(f.describe());
  console.log(id, result);
}
