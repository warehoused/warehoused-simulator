import type { EquipmentKind, Pose } from '@warehoused/contracts';

/** The floor a vehicle covers, in its own frame: half width, and how far it goes back and forward. */
export interface Footprint { half: number; back: number; front: number }
const BODY: Record<EquipmentKind, Footprint> = {
  reach: { half: 0.75, back: 1.8, front: 2.4 }, picker: { half: 0.72, back: 1.95, front: 2.3 }, checker: { half: 0.4, back: 0.3, front: 0.5 }, jack: { half: 0.45, back: 1.25, front: 1.9 }, dock: { half: 0.45, back: 1.1, front: 1.9 },
  triple: { half: 0.45, back: 1.25, front: 5.7 }, packer: { half: 0.4, back: 0.3, front: 0.5 }, supervisor: { half: 0.4, back: 0.3, front: 0.5 },
};
/** With a pallet on the forks a vehicle is wider and longer. */
export const footprint = (kind: EquipmentKind, loaded: boolean): Footprint => (loaded && kind !== 'checker' && kind !== 'packer' && kind !== 'supervisor' ? { half: 0.9, back: BODY[kind].back, front: kind === 'picker' ? 2.4 : kind === 'jack' || kind === 'dock' ? 2.05 : kind === 'triple' ? 5.85 : 2.95 } : BODY[kind]);

/** How deep two vehicles are in each other, in metres. Zero or less means they are apart. Runs millions of times, so it creates nothing. */
export function overlap(a: Pose, fa: Footprint, b: Pose, fb: Footprint, margin = 0): number {
  const as = Math.sin(a.h), ac = Math.cos(a.h), bs = Math.sin(b.h), bc = Math.cos(b.h);
  const am = (fa.front - fa.back) / 2, bm = (fb.front - fb.back) / 2, al = (fa.front + fa.back) / 2 + margin, bl = (fb.front + fb.back) / 2, aw = fa.half + margin, bw = fb.half;
  const dx = b.x + bs * bm - a.x - as * am, dz = b.z + bc * bm - a.z - ac * am;
  const along = Math.abs(as * bs + ac * bc), across = Math.abs(as * bc - ac * bs);
  // Both boxes seen along and across each of them.
  return Math.min(
    al + bl * along + bw * across - Math.abs(dx * as + dz * ac), aw + bl * across + bw * along - Math.abs(dx * ac - dz * as),
    bl + al * along + aw * across - Math.abs(dx * bs + dz * bc), bw + al * across + aw * along - Math.abs(dx * bc - dz * bs),
  );
}
