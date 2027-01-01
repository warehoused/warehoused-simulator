import type { EquipmentKind, Pose, Vec2 } from '@warehoused/contracts';
import { footprint, overlap } from './footprint.js';
import { distance, turn } from './path.js';

/** `at` is the same point in the site's own frame. `loaded` says what a step does to the forks. */
export type Step =
  | { kind: 'move'; to: Vec2; reverse: boolean; at: Vec2 } | { kind: 'face'; h: number } | { kind: 'wait'; seconds: number }
  | { kind: 'do'; run: () => void; loaded?: boolean } | { kind: 'lift'; to: number } | { kind: 'reach'; to: number }
  /** A place to stand without being in anyone's way. Trips are planned from one to the next. */
  | { kind: 'pause' };

/** Where a vehicle is at one moment of its trip, and which step it is on. */
export interface Frame { pose: Pose; lift: number; reach: number; speed: number; loaded: boolean; step: number }
export interface Trip { frames: Frame[]; marks: { frame: number; step: number; run: () => void }[] }

export const TICK = 0.1;
const SPEED: Record<EquipmentKind, number> = { reach: 5.4, triple: 4.2, jack: 4.2, dock: 4.2, picker: 4.6, checker: 2.4, packer: 2.2, supervisor: 2.2 };
const REVERSE = 3.4, TURN = 3.6, LIFT = 2.4, REACH = 2.6;
/** Room kept between vehicles. */
const CLEAR = 0.06;
const FAR = 9;

const toward = (value: number, target: number, rate: number) => (Math.abs(target - value) <= rate * TICK ? target : value + Math.sign(target - value) * rate * TICK);

/** Drives through the steps in advance, one frame per tick. */
export function rehearse(kind: EquipmentKind, from: Frame, steps: readonly Step[]): Trip {
  const frames: Frame[] = [{ ...from, speed: 0, step: 0 }], marks: Trip['marks'] = [];
  let { pose, lift, reach, loaded } = from, speed = 0;
  steps.forEach((s, step) => {
    const add = () => frames.push({ pose, lift, reach, speed, loaded, step });
    if (s.kind !== 'move') speed = 0;
    if (s.kind === 'do') { marks.push({ frame: frames.length - 1, step, run: s.run }); if (s.loaded !== undefined) { loaded = s.loaded; add(); } return; }
    if (s.kind === 'pause') return;
    if (s.kind === 'wait') { for (let t = 0; t < s.seconds; t += TICK) add(); return; }
    if (s.kind === 'lift') { while (lift !== s.to) { lift = toward(lift, s.to, LIFT); add(); } return; }
    if (s.kind === 'reach') { while (reach !== s.to) { reach = toward(reach, s.to, REACH); add(); } return; }
    const rotate = (h: number) => { const err = turn(pose.h, h); pose = { ...pose, h: pose.h + Math.sign(err) * Math.min(Math.abs(err), TURN * TICK) }; return Math.abs(turn(pose.h, h)); };
    if (s.kind === 'face') { while (Math.abs(turn(pose.h, s.h)) > 0.01) { rotate(s.h); add(); } return; }
    for (let guard = 0; guard < 3000; guard++) {
      const d = distance(pose, s.to);
      if (d < 0.05) { pose = { ...pose, x: s.to.x, z: s.to.z }; break; }
      if (rotate(Math.atan2(s.to.x - pose.x, s.to.z - pose.z) + (s.reverse ? Math.PI : 0)) > 0.25) speed = 0;
      else {
        speed = Math.min(s.reverse ? REVERSE : SPEED[kind], speed + 4 * TICK, Math.max(0.8, d * 2));
        const go = Math.min(d, speed * TICK) / d;
        pose = { ...pose, x: pose.x + (s.to.x - pose.x) * go, z: pose.z + (s.to.z - pose.z) * go };
      }
      add();
    }
  });
  frames.push({ pose, lift, reach, speed: 0, loaded, step: steps.length });
  return { frames, marks };
}

/** The same trip, starting later. */
export function later(trip: Trip, delay: number): Trip {
  const wait = Math.round(delay / TICK);
  return wait ? { frames: [...Array.from({ length: wait }, () => trip.frames[0]!), ...trip.frames], marks: trip.marks.map((m) => ({ ...m, frame: m.frame + wait })) } : { frames: trip.frames, marks: [...trip.marks] };
}
export interface Traffic { kind: EquipmentKind; frames: readonly Frame[] }
/** Whether two vehicles come near each other at all, at whatever time. */
export function near(a: readonly Frame[], b: readonly Frame[]): boolean {
  const box = (frames: readonly Frame[]) => { let x1 = Infinity, x2 = -Infinity, z1 = Infinity, z2 = -Infinity; for (const { pose: p } of frames) { x1 = Math.min(x1, p.x); x2 = Math.max(x2, p.x); z1 = Math.min(z1, p.z); z2 = Math.max(z2, p.z); } return [x1, x2, z1, z2] as const; };
  const [ax1, ax2, az1, az2] = box(a), [bx1, bx2, bz1, bz2] = box(b);
  return ax1 - FAR < bx2 && bx1 - FAR < ax2 && az1 - FAR < bz2 && bz1 - FAR < az2;
}
const last = <T>(list: readonly T[], i: number) => list[Math.min(i, list.length - 1)]!;
/**
 * Whether two trips ever meet. Both start now, and whoever has arrived stays there.
 * Vehicles that are already in each other may move apart, but not further in.
 */
export function meet(a: Traffic, b: Traffic): boolean {
  let depth = 0;
  const end = Math.max(a.frames.length, b.frames.length);
  for (let i = 0; i < end; i++) {
    const p = last(a.frames, i), q = last(b.frames, i), dx = Math.abs(p.pose.x - q.pose.x), dz = Math.abs(p.pose.z - q.pose.z), gap = Math.max(dx, dz) - FAR;
    // Nobody covers more than a metre and a half of distance to someone else in one tick.
    if (gap > 0) { depth = 0; i += Math.floor(gap / 1.5); continue; }
    const now = overlap(p.pose, footprint(a.kind, p.loaded), q.pose, footprint(b.kind, q.loaded), CLEAR);
    if (i === 0) depth = Math.max(0, now);
    else if (now > depth + 0.02) return true;
    else depth = Math.max(0, Math.min(depth, now));
  }
  return false;
}
