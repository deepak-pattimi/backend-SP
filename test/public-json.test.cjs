const { test } = require('node:test');
const assert = require('node:assert/strict');
const { publicJson } = require('../public-json');
test('API serialization strips nested credentials and keeps business data', () => {
  const payload = { employee: { id: 'test', password: 'private' }, rows: [{ password: 'secret', hours: 8 }], date: new Date('2026-10-17T00:00:00Z') };
  assert.deepEqual(JSON.parse(JSON.stringify(payload, publicJson)), {
    employee: { id: 'test' }, rows: [{ hours: 8 }], date: '2026-10-17T00:00:00.000Z'
  });
});
