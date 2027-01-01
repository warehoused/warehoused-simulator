import { expect, it } from 'vitest';
import { busy } from '../src/traffic.js';

it.each(['D', 'C', 'F'])('keeps a full hall %s moving, apart from each other and from the racks', (code) => {
  const r = busy(code, 10);
  expect(r.touchingPct).toBeLessThan(0.5);
  expect(r.scrapingPct).toBeLessThan(0.5);
  expect(Object.keys(r.perMinute).sort()).toEqual(['checker', 'dock', 'picker', 'reach', 'triple']);
  expect(r.linesPerMinute).toBeGreaterThan(12);
  expect(r.perMinute.reach).toBeGreaterThan(1.5);
  expect(r.longestTask).toBeLessThan(600);
}, 30_000);
