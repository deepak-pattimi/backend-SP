const { test } = require('node:test');
const assert = require('node:assert/strict');
const { businessDate } = require('../business-date');
test('India midnight rolls over independently of UTC', () => {
  assert.equal(businessDate(new Date('2026-10-16T18:29:59Z')), '2026-10-16');
  assert.equal(businessDate(new Date('2026-10-16T18:30:00Z')), '2026-10-17');
});
test('India month boundary is correct', () => {
  assert.equal(businessDate(new Date('2026-10-31T20:00:00Z')), '2026-11-01');
});
