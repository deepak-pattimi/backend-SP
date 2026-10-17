const { test } = require('node:test');
const assert = require('node:assert/strict');
const { monthlyReport } = require('../monthly-report');
test('monthly report groups app usage by employee and day', () => {
  const employees = [{ id: 'A', name: 'Test' }];
  const attendance = [{ employeeId: 'A', date: '2026-10-17', totalMinutes: 60 }, { employeeId: 'A', date: '2026-10-18' }];
  const activities = [
    { employeeId: 'A', date: '2026-10-17', appName: 'Editor', _sum: { durationSec: 3600 } },
    { employeeId: 'A', date: '2026-10-17', appName: '__proto__', _sum: { durationSec: 90 } },
    { employeeId: 'B', date: '2026-10-17', appName: 'Other', _sum: { durationSec: 800 } }
  ];
  const report = monthlyReport(employees, attendance, activities);
  assert.equal(report[0].appUsageStr, 'Editor (1h 0m), __proto__ (1m 30s)');
  assert.equal(report[0].employeeId, 'A');
  assert.equal(report[1].appUsageStr, 'No app usage recorded');
});
