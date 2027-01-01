/** Keeps one hall as busy as it can be and measures how traffic copes. Needs no API: `pnpm traffic` */
import { pathToFileURL } from 'node:url';
import { aislesOf, aisleX, dockId, docksOf, holdId, laneId, LANE_SLOTS, RACK, rackBackZ, rackId, siteLayout, YARD, type EquipmentKind, type TaskDto } from '@warehoused/contracts';
import { footprint, overlap } from './footprint.js';
import { Forklift, type Work } from './forklift.js';
import { seeded } from './random.js';

const DT = 0.1;
export const CREW: [EquipmentKind, number][] = [['triple', 5], ['reach', 3], ['dock', 3], ['picker', 1], ['checker', 1], ['packer', 1], ['supervisor', 1]];
export function busy(code: string, minutes: number, crew = CREW, seed = 5) {
  const siteId = 'WH-01', site = siteLayout(siteId), hall = site.halls.find((h) => h.code === code)!, rand = seeded(seed), pick = (n: number) => Math.floor(rand() * n);
  const firstDock = site.halls.slice(0, site.halls.indexOf(hall)).reduce((n, h) => n + h.docks, 0), done = new Map<string, number>();
  // How far a vehicle's corners are inside the racks or beyond the walls. Forks reaching into a position do not count.
  const back = rackBackZ(hall), stuckIn = (f: Forklift) => {
    const fp = footprint(f.kind, !!f.carrying), x0 = f.pose.x - site.center.x, z0 = f.pose.z - site.center.z, sin = Math.sin(f.pose.h), cos = Math.cos(f.pose.h);
    let worst = 0;
    for (const along of [fp.front, -fp.back, (fp.front - fp.back) / 2, 0]) for (const across of [-fp.half, fp.half]) {
      const x = x0 + sin * along + cos * across, z = z0 + cos * along - sin * across;
      worst = Math.max(worst, Math.abs(x - hall.x) - hall.width / 2, YARD.dockWallZ - site.building.depth - z);
      const inRows = Math.min(RACK.frontZ - z, z - back);
      if (inRows > 0) { const nearest = Math.min(...aislesOf(hall).map((a) => Math.abs(x - aisleX(site, a)))); worst = Math.max(worst, Math.min(inRows, nearest - RACK.aisleWidth / 2)); }
    }
    return worst;
  };
  let scraping = 0, deepest = 0, id = 0, touching = 0, people = 0, driving = 0, longest = 0, lines = 0;
  const all = crew.flatMap(([kind, n]) => Array.from({ length: n }, (_, slot) => new Forklift(`${kind}-${slot}`, siteId, code, slot, 100, (e) => { if (e.type === 'pallet.scanned' || e.type === 'pallet.counted' || e.type === 'pallet.checked') done.set(kind, (done.get(kind) ?? 0) + 1); }, kind, rand)));
  const spots = () => new Set(all.flatMap((f) => { const t = f.task as Work | null; return t ? [...[t.from, t.to, ...(t.also ?? []).map((x) => x.to)].flatMap((s) => (s?.type === 'place' ? [s.placeId] : []))] : []; }));
  const free = (make: () => string) => { const taken = spots(); for (;;) { const p = make(); if (!taken.has(p)) return p; } };
  const rack = (level = 1 + pick(hall.levels)) => free(() => rackId(siteId, aislesOf(hall)[pick(hall.aisles)]!, 1 + pick(hall.baysPerSide * 2), level));
  const lane = () => free(() => laneId(siteId, firstDock + pick(hall.docks), pick(LANE_SLOTS)));
  const at = (placeId: string) => ({ type: 'place' as const, placeId });
  for (let t = 0; t < minutes * 60; t += DT) {
    for (const f of all) {
      if (f.kind === 'supervisor' || f.state !== 'free' || f.task || f.inState < 0.3) continue;
      const flip = rand() < 0.5, door = { type: 'dock' as const, dockId: dockId(siteId, firstDock + pick(hall.docks)) }, one = f.kind === 'reach' && rand() < 0.08 ? at(holdId(siteId, code, pick(12))) : at(lane());
      // A round of a triple jack: three pallets, some fifteen stops in up to five aisles.
      const near = pick(hall.aisles - 4), stops = f.kind === 'triple' || f.kind === 'jack' ? Array.from({ length: f.kind === 'triple' ? 15 : 5 }, () => ({ placeId: rackId(siteId, aislesOf(hall)[near + pick(5)]!, 1 + pick(hall.baysPerSide * 2), 1), palletId: 'Q', skuId: 'S', units: 10 + pick(30) })) : null;
      const drops: string[] = [];
      if (stops) for (let i = 0; i < (f.kind === 'triple' ? 3 : 1); i++) drops.push(free(() => { const l = lane(); return drops.includes(l) ? drops[0]! : l; }));
      const [kind, from, to] = f.kind === 'dock' ? (flip ? ['unload', door, one] : ['load', one, door]) : f.kind === 'reach' ? (rand() < 0.4 ? ['replenish', at(rack(2 + pick(hall.levels - 1))), at(rack(1))] : flip ? ['pick', at(rack()), one] : ['putaway', one, at(rack())]) : f.kind === 'picker' ? ['count', at(rack()), null] : f.kind === 'checker' ? ['check', one, null] : f.kind === 'packer' ? ['wrap', one, null] : ['case', at(stops![0]!.placeId), at(drops[0]!)];
      lines += stops?.length ?? 0;
      const task = { id: String(++id), siteId, kind, status: 'assigned', forkliftId: f.id, palletId: 'P', shipmentId: null, truckId: null, dockId: null, from, to, look: 'carton', units: 50, stops: null, priority: 0, version: 1 } as TaskDto;
      const parts = [...new Set(drops)].map((d, i, all): TaskDto => ({ ...task, id: `${id}-${i}`, to: at(d), stops: stops!.filter((_, k) => k % all.length === i) }));
      f.assign(parts.length ? { ...parts[0]!, also: parts.slice(1) } : task);
    }
    for (const f of all) f.step(DT, all);
    for (const [i, a] of all.entries()) {
      if (a.speed > 0) driving += DT;
      const into = stuckIn(a);
      if (into > 0.15) { scraping += DT; deepest = Math.max(deepest, into); }
      longest = Math.max(longest, a.task ? a.inState : 0);
      for (const b of all.slice(i + 1)) if ((a.speed || b.speed) && overlap(a.pose, footprint(a.kind, !!a.carrying), b.pose, footprint(b.kind, !!b.carrying)) > 0.1) { touching += DT; if (a.onFoot !== b.onFoot) people += DT; }
    }
  }
  return { scrapingPct: +((scraping / driving) * 100).toFixed(2), deepest: +deepest.toFixed(2), perMinute: Object.fromEntries([...done].map(([k, n]) => [k, +(n / minutes).toFixed(1)])), linesPerMinute: +(lines / minutes).toFixed(1), touchingPct: +((touching / driving) * 100).toFixed(2), throughPeople: +people.toFixed(1), forced: all.reduce((n, f) => n + f.forced, 0), longestTask: Math.round(longest), docks: docksOf(site), all };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) for (const code of (process.env.HALLS ?? 'D,C,F').split(',')) {
  const t = Date.now(), { all, ...result } = busy(code, Number(process.env.MINUTES ?? 10), CREW, Number(process.env.SEED ?? 5));
  if (process.env.TRACE) for (const f of all) console.log(f.describe());
  console.log(code, JSON.stringify(result), `${((Date.now() - t) / 1000).toFixed(1)} s`);
}
