const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
let child;
const base = 'http://127.0.0.1:13016';
before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: { ...process.env, PORT: '13016', SMTP_HOST: '', SMTP_USER: '', DATABASE_URL: 'mongodb://127.0.0.1:1/validation_test?serverSelectionTimeoutMS=50' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server startup timed out')), 10000);
    child.stdout.on('data', data => { if (data.toString().includes('Server running')) { clearTimeout(timer); resolve(); } });
    child.once('error', reject);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited: ${code}`)); });
  });
});
after(() => child?.kill());
async function post(route, body, method = 'POST') {
  const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(response.status, 400);
  assert.equal(typeof (await response.json()).error, 'string');
}
test('invalid leave dates are rejected before database access', async () => {
  await post('/api/leaves', { startDate: 'invalid', endDate: '2026-10-17' });
  await post('/api/leaves', { startDate: '2026-10-18', endDate: '2026-10-17' });
  await post('/api/leaves', { startDate: '2026-10-17', endDate: '2026-10-18', leaveType: 'INVALID' });
});
test('invalid approval statuses cannot be written', async () => {
  await post('/api/leaves/not-a-real-record', { status: 'INVALID' }, 'PUT');
  const response = await fetch(base + '/api/leaves/not-a-real-record/approve?status=INVALID');
  assert.equal(response.status, 400);
});
test('short passwords are rejected by both password endpoints', async () => {
  for (const route of ['change-password', 'update-password']) await post('/api/employees/' + route, { newPassword: 'abc' });
});
test('malformed JSON returns a JSON error', async () => {
  const response = await fetch(base + '/api/employees/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Invalid request body');
});
