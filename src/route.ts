import { aislesOf, aisleX, dockX, homePose, INSIDE, northZ, parseDockId, parsePlace, placePoint, RACK, rackBackZ, SOUTH_Z, toWorld, TRIPLE_FORKS, type EquipmentKind, type Hall, type Pose, type SiteLayout, type Spot, type TaskStop } from '@warehoused/contracts';
import type { Step } from './plan.js';

/** From the middle of a vehicle to the middle of the pallet on its forks. */
const FORKS = 2.05, JACK_FORKS = TRIPLE_FORKS[0];
/** In an aisle a vehicle keeps this far from the middle, so that another can pass. */
const SIDE = 1.15;
/** In the cross aisles and the corridor everyone keeps right, this far from the middle. */
const CROSS = 1.4, CORRIDOR = 1.05;
/** A triple jack turns this far from whatever its forks swing towards. */
const SWING = 5.9;
/** Going further back than this takes longer than driving on and around. */
const BACK_OUT = 14;
/** People on foot walk between the corridor and the lanes. */
const WALK_Z = -12.4;

/** Writes the steps of a trip inside one hall, in the site's own frame. */
export class Route {
  readonly steps: Step[] = [];
  private readonly north: number;
  constructor(private readonly site: SiteLayout, private readonly hall: Hall, private readonly kind: EquipmentKind, private at: Pose) { this.north = rackBackZ(hall); }

  private get long() { return this.kind === 'triple'; }
  private go(x: number, z: number, reverse = false) {
    if (Math.hypot(x - this.at.x, z - this.at.z) < 0.02) return;
    this.steps.push({ kind: 'move', to: toWorld(this.site, { x, z }), reverse, at: { x, z } });
    this.at = { x, z, h: Math.atan2(x - this.at.x, z - this.at.z) + (reverse ? Math.PI : 0) };
  }
  /** Straight along z, backwards if the vehicle faces the other way. */
  private along(z: number) { this.go(this.at.x, z, (z - this.at.z) * Math.cos(this.at.h) < 0); }
  private face(h: number) { this.at = { ...this.at, h }; this.steps.push({ kind: 'face', h: h + (this.site.flipped ? Math.PI : 0) }); }
  private add(...steps: Step[]) { this.steps.push(...steps); }
  /** A place to stand without being in anyone's way. */
  pause() { this.add({ kind: 'pause' }); return this; }

  // ---------------------------------------------------------- cross aisles
  /** Along a cross aisle to x, ready to turn into the racks or away from them. */
  private cross(x: number, turnTo: 'racks' | 'away', toDocks = turnTo === 'away') {
    if (toDocks && this.at.z <= this.north) {
      // The only way to the docks from behind the racks is through an aisle.
      const through = aislesOf(this.hall).map((a) => aisleX(this.site, a) - SIDE).sort((a, b) => Math.abs(a - this.at.x) - Math.abs(b - this.at.x))[0]!;
      this.cross(through, 'racks', false);
      this.face(0);
      this.along(RACK.frontZ + (this.long ? 2.2 : 1.2));
    }
    const south = toDocks || this.at.z > (RACK.frontZ + this.north) / 2, out = south ? 1 : -1, edge = south ? RACK.frontZ : this.north;
    const line = (turn: 'racks' | 'away') => (this.long ? edge + out * (turn === 'racks' ? SWING : 2.2) : (south ? SOUTH_Z : northZ(this.hall)) + Math.sign(x - this.at.x) * CROSS);
    const inCross = south ? this.at.z < INSIDE.laneRows[0]! - 1 && this.at.z > RACK.frontZ + 1 : this.at.z < this.north - 1;
    if (!inCross) this.along(line('away'));
    // A long vehicle can't shift a little sideways on the spot. It drives past, turns to the racks, where there is room, and comes back.
    if (this.long && turnTo === 'racks' && Math.abs(x - this.at.x) < 7 && Math.abs(this.at.z - line('racks')) > 0.1) {
      this.go(x + (this.hall.x > x ? 10 : -10), line('racks'));
      this.face(south ? Math.PI : 0);
    }
    this.go(x, line(turnTo));
  }
  private inAisle(x?: number) { return this.at.z < RACK.frontZ && this.at.z > this.north && (x === undefined || Math.abs(this.at.x - x) < 0.1); }
  /** Anything left out by interrupted work comes in before driving. */
  tidy() { this.add({ kind: 'reach', to: 0 }, { kind: 'lift', to: 0 }); return this; }

  // ---------------------------------------------------------- aisle equipment
  /** To one rack position from the dock side, on the side of the aisle it is on. */
  rack(placeId: string, act: Step[]) {
    const place = parsePlace(placeId), p = placePoint(this.site, place);
    if (place.kind !== 'rack') throw new Error(`${placeId} is not in a rack`);
    const side = place.bay % 2 ? -1 : 1, x = aisleX(this.site, place.aisle) + side * SIDE, lifts = this.kind === 'reach';
    if (!this.inAisle(x)) { this.cross(x, 'racks'); this.face(this.at.z > RACK.frontZ ? Math.PI : 0); }
    const dir = Math.cos(this.at.h) < 0 ? -1 : 1, z = p.z - dir * (lifts ? FORKS : 0);
    this.along(z);
    this.add({ kind: 'lift', to: lifts ? p.y : Math.max(0, p.y - 0.2) });
    if (lifts) this.add({ kind: 'reach', to: dir * (p.x - x) });
    this.add(...act, { kind: 'reach', to: 0 }, { kind: 'lift', to: 0 });
    // Standing in the mouth of an aisle would block the cross aisle.
    if (this.at.z > RACK.frontZ - 2.5) this.along(RACK.frontZ - 2.5); else if (this.at.z < this.north + 2.5) this.along(this.north + 2.5);
    return this.pause();
  }
  /** Sets a pallet down in, or takes one from, a lane or quarantine spot, from the rack side. */
  lane(placeId: string, act: Step[], fork = 0) {
    const p = placePoint(this.site, parsePlace(placeId));
    if (Math.abs(this.at.x - p.x) > 0.05 || this.at.z > INSIDE.laneRows[0]! - 1 || this.inAisle()) this.cross(p.x, 'away');
    this.face(0);
    this.along(p.z - (this.kind === 'reach' ? FORKS : TRIPLE_FORKS[fork]!));
    this.add(...act);
    return this;
  }
  /**
   * A selector's round: up one aisle and down the next, always on the right, so two can pass.
   * The operator walks across to either side. `take` gives the work at a stop.
   */
  round<S extends TaskStop>(stops: readonly S[], take: (stop: S) => { act: Step[]; fork: number }) {
    const names = aislesOf(this.hall), at = (s: TaskStop) => { const p = parsePlace(s.placeId); if (p.kind !== 'rack') throw new Error(s.placeId); return { aisle: p.aisle, z: placePoint(this.site, p).z }; };
    const aisles = [...new Set(stops.map((s) => at(s).aisle))].sort((a, b) => names.indexOf(a) - names.indexOf(b));
    if (aisles.length > 1 && Math.abs(aisleX(this.site, aisles.at(-1)!) - this.at.x) < Math.abs(aisleX(this.site, aisles[0]!) - this.at.x)) aisles.reverse();
    aisles.forEach((aisle, i) => {
      const up = this.at.z > (RACK.frontZ + this.north) / 2, x = aisleX(this.site, aisle) + (up ? SIDE : -SIDE), dir = up ? -1 : 1;
      this.cross(x, 'racks');
      this.face(up ? Math.PI : 0);
      const mine = stops.filter((s) => at(s).aisle === aisle).sort((a, b) => dir * (at(a).z - at(b).z));
      for (const stop of mine) {
        const { act, fork } = take(stop), z = at(stop).z - dir * TRIPLE_FORKS[this.long ? fork : 0]!;
        this.along(z);
        this.add(...act);
        this.pause();
      }
      const last = i === aisles.length - 1;
      if (!up || (last && RACK.frontZ - this.at.z < BACK_OUT)) this.along(RACK.frontZ + (this.long ? 2.2 : 1.2));
      else {
        this.along(this.north - (this.long ? 2.7 : 1.2));
        // Down the same aisle again when there is nothing left to pick.
        if (last) { this.cross(x - 2 * SIDE, 'racks'); this.face(0); this.along(RACK.frontZ + (this.long ? 2.2 : 1.2)); }
      }
    });
    return this;
  }

  // ---------------------------------------------------------- the dock side
  private corridor(x: number) {
    const z = INSIDE.corridorZ + Math.sign(x - this.at.x) * CORRIDOR;
    if (Math.abs(this.at.z - INSIDE.corridorZ) > CORRIDOR + 0.3) this.along(z);
    this.go(x, z);
  }
  /** A dock worker takes a pallet to or from a lane spot or a truck, from the corridor. */
  serve(spot: Spot, act: Step[]) {
    const p = spot.type === 'dock' ? { x: dockX(this.site, parseDockId(spot.dockId).index), z: -4.1 } : placePoint(this.site, parsePlace(spot.placeId)), out = p.z > INSIDE.corridorZ ? 1 : -1;
    this.corridor(p.x);
    this.face(out > 0 ? 0 : Math.PI);
    this.along(p.z - out * JACK_FORKS);
    this.add(...act);
    return this;
  }
  /** Leaves what was just set down, towards the racks. */
  back() { this.along(INSIDE.laneRows[0]! - 2.2 - (this.long ? TRIPLE_FORKS[2]! : 1)); return this; }
  stroll(x: number) { this.along(WALK_Z); this.go(x, WALK_Z); return this; }
  /** On foot, to stand beside a pallet. */
  walk(placeId: string, act: Step[]) {
    // Between two pallets. Beside the last one of a dock's lanes others may be parked.
    const place = parsePlace(placeId), p = placePoint(this.site, place), side = place.kind === 'lane' && (place.slot + 1) % INSIDE.laneCols.length === 0 ? -1 : 1, x = p.x + side * 1.2;
    this.along(WALK_Z); this.go(x, WALK_Z); this.go(x, p.z); this.face((-side * Math.PI) / 2);
    this.add(...act);
    return this;
  }
  home(slot: number) {
    const h = homePose(this.hall, this.kind, slot);
    if (this.kind === 'dock') { this.corridor(h.x); this.face(0); } else if (this.kind === 'reach' || this.kind === 'picker' || this.long || this.kind === 'jack') {
      if (Math.hypot(this.at.x - h.x, this.at.z - h.z) > 0.05) this.cross(h.x, 'away');
      this.face(h.h);
    } else { this.along(WALK_Z); this.go(h.x, WALK_Z); }
    this.along(h.z);
    this.face(h.h);
    return this;
  }
}
