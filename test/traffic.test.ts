import { expect, it } from 'vitest';
import { busy, CREW } from '../src/traffic.js';

// The halls are built alike, so different work tells more than a different hall.
it.each([['D', 5], ['C', 7], ['F', 9]] as const)('keeps hall %s moving when it is as busy as can be (%i)', (code, seed) => {
  const r = busy(code, 10, CREW, seed);
  expect(r.touchingPct).toBeLessThan(0.7);
  // A brush of a sleeve in passing is a tick or two. Driving through someone takes a second or more.
  expect(r.throughPeople).toBeLessThan(0.5);
  expect(r.scrapingPct).toBeLessThan(0.5);
  expect(Object.keys(r.perMinute).sort()).toEqual(['checker', 'dock', 'packer', 'picker', 'reach', 'triple']);
  expect(r.linesPerMinute).toBeGreaterThan(12);
  expect(r.perMinute.reach).toBeGreaterThan(1.5);
  expect(r.longestTask).toBeLessThan(600);
}, 30_000);
