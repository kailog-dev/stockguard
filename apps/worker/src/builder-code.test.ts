import { test } from 'node:test';
import assert from 'node:assert/strict';
import { builderCodeSuffix } from './builder-code.js';

test('matches ox Attribution.toDataSuffix for our code', () => {
  // value printed by ox 0.14.68: Attribution.toDataSuffix({ codes: ['bc_vrlx48q6'] })
  assert.equal(builderCodeSuffix(['bc_vrlx48q6']), '0x62635f76726c78343871360b0080218021802180218021802180218021');
});

test('ends with the ERC-8021 marker and rejects bad codes', () => {
  assert.ok(builderCodeSuffix(['abc']).endsWith('80218021802180218021802180218021'));
  assert.throws(() => builderCodeSuffix([]));
  assert.throws(() => builderCodeSuffix(['has space']));
  assert.throws(() => builderCodeSuffix(['a,b']));
});
