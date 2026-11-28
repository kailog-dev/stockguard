import { test } from 'node:test';
import assert from 'node:assert/strict';
import { burnPerDay } from './sentinel-watch.js';

const H = 3600_000;

test('burnPerDay needs at least 2 h of samples', () => {
  assert.equal(burnPerDay([]), null);
  assert.equal(burnPerDay([{ t: 0, balance: 5 }, { t: H, balance: 4.9 }]), null);
});

test('burnPerDay extrapolates a steady drain to a day', () => {
  const s = [0, 1, 2, 3, 4].map((i) => ({ t: i * H, balance: 5 - i * 0.05 }));
  assert.ok(Math.abs(burnPerDay(s)! - 1.2) < 1e-9);
});

test('a top-up is not counted as negative burn', () => {
  const s = [
    { t: 0, balance: 5 },
    { t: 2 * H, balance: 4.9 },
    { t: 3 * H, balance: 7.4 }, // +2.5 top-up
    { t: 4 * H, balance: 7.3 },
  ];
  assert.ok(Math.abs(burnPerDay(s)! - (0.2 / (4 * H)) * 86_400_000) < 1e-9);
});
