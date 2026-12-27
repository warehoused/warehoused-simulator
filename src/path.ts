import type { Pose, Vec2 } from '@warehoused/contracts';

/** A polyline that can be sampled by distance. */
export class Path {
  readonly length: number;
  private readonly at: number[] = [0];
  constructor(readonly points: Vec2[]) {
    for (let i = 1; i < points.length; i++) this.at.push(this.at[i - 1]! + Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.z - points[i - 1]!.z));
    this.length = this.at[this.at.length - 1]!;
  }
  point(s: number): Vec2 {
    const d = Math.max(0, Math.min(this.length, s));
    let i = 1;
    while (i < this.at.length - 1 && this.at[i]! < d) i++;
    const a = this.points[i - 1]!, b = this.points[i] ?? a;
    const span = (this.at[i] ?? 0) - this.at[i - 1]!;
    const t = span ? (d - this.at[i - 1]!) / span : 0;
    return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
  }
  /** Direction of travel, averaged over a wheelbase so vehicles swing through corners. */
  heading(s: number, base = 2.6): number {
    const a = this.point(s - base), b = this.point(s + base);
    return Math.atan2(b.x - a.x, b.z - a.z);
  }
}

export const turn = (from: number, to: number) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
export const distance = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.z - b.z);
export type { Pose, Vec2 };
