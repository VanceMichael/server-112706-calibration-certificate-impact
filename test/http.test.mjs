import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { loadArchive } from '../src/source.mjs';
import { seedFromArchive } from '../src/seed.mjs';
import { Store } from '../src/store.mjs';
import { createApp } from '../src/server.mjs';

let server;
let base;

async function api(method, path, { role, client, body, asOf } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (role) headers['x-role'] = role;
  if (client) headers['x-client'] = client;
  if (asOf) headers['x-as-of'] = asOf;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  const store = new Store({ today: () => '2027-01-26' });
  seedFromArchive(store, await loadArchive());
  server = createApp(store);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('健康检查无需角色', async () => {
  const res = await api('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

test('内部接口要求角色，角色之间互不相通', async () => {
  assert.equal((await api('GET', '/api/issued-certs')).status, 401);
  assert.equal((await api('GET', '/api/issued-certs', { role: 'client', client: 'lab-elm' })).status, 403);
  assert.equal((await api('POST', '/api/issued-certs', { role: 'engineer', body: {} })).status, 403, '工程师不能签发');
  assert.equal((await api('POST', '/api/notices', { role: 'issuer', body: {} })).status, 403, '签发人不能登记通知');
  assert.equal((await api('GET', '/api/reviews', { role: 'issuer' })).status, 403, '签发人不能进复核队列');
  assert.equal((await api('GET', '/api/issued-certs', { role: 'issuer' })).status, 200);
});

test('签发人可查看每个范围的依据支撑', async () => {
  const res = await api('GET', '/api/calibrations/C-A/basis?span=50,70', { role: 'issuer' });
  assert.equal(res.status, 200);
  const pieces = res.body.pieces;
  assert.equal(pieces.length, 3, '[50,70) 被切成 [50,55) [55,65) [65,70)');
  const mid = pieces[1];
  assert.equal(mid.uses.find(u => u.cert === 'R1').usable, false, 'R1 在该段被撤回');
  assert.equal(mid.uses.find(u => u.cert === 'R2').usable, true, 'R2 在该段可作替代候选');
});

test('客户只能看到自己的证书与回报，视图不含内部依据', async () => {
  const certs = await api('GET', '/api/client/certs', { role: 'client', client: 'lab-elm', asOf: '2027-01-26' });
  assert.equal(certs.status, 200);
  assert.deepEqual(certs.body.map(c => c.id), ['CRT-0001']);
  const text = JSON.stringify(certs.body);
  assert.ok(!text.includes('STD-') && !text.includes('basis'), '客户视图不含内部依据');

  assert.equal((await api('GET', '/api/client/certs/CRT-0002', { role: 'client', client: 'lab-elm' })).status, 404);
  assert.equal((await api('GET', '/api/client/reports/U2', { role: 'client', client: 'lab-elm' })).status, 404);
  assert.equal((await api('GET', '/api/client/reports/U1', { role: 'client', client: 'lab-elm' })).status, 200);
  assert.equal((await api('GET', '/api/client/certs', { role: 'client' })).status, 401, '缺少客户编号');
});

test('客户经自己的接口回报实际使用并随后查询状态', async () => {
  const created = await api('POST', '/api/client/reports', {
    role: 'client', client: 'lab-elm',
    body: { instrument: 'M200', cert: 'CRT-0001', happenedOn: '2027-01-26', span: [85, 90], purpose: 'acceptance' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.client, 'lab-elm', '客户编号取自接口身份');
  const id = created.body.id;

  const view = await api('GET', `/api/client/reports/${id}`, { role: 'client', client: 'lab-elm' });
  assert.equal(view.body.classification.status, 'clear');
  assert.equal(view.body.review.needsRecheck, false);

  // 离线站点晚报：缺少实际时间，先保留待认领，再补充
  const late = await api('POST', '/api/client/reports', {
    role: 'client', client: 'lab-lime',
    body: { instrument: 'M26', cert: 'CRT-0003', span: [86, 87], purpose: 'acceptance' },
  });
  assert.equal(late.status, 201);
  const lateView = await api('GET', `/api/client/reports/${late.body.id}`, { role: 'client', client: 'lab-lime' });
  assert.equal(lateView.body.classification.status, 'pending-claim');

  const patched = await api('PATCH', `/api/client/reports/${late.body.id}`, {
    role: 'client', client: 'lab-lime', body: { happenedOn: '2027-01-15' },
  });
  assert.equal(patched.status, 200);
  const after2 = await api('GET', `/api/client/reports/${late.body.id}`, { role: 'client', client: 'lab-lime' });
  assert.equal(after2.body.classification.status, 'clear');

  // 不能替别的客户补充
  assert.equal((await api('PATCH', `/api/client/reports/${late.body.id}`, {
    role: 'client', client: 'lab-elm', body: { happenedOn: '2027-01-16' },
  })).status, 404);
});

test('复核员通过接口确认影响并签发新凭据', async () => {
  const queue = await api('GET', '/api/reviews?client=lab-elm', { role: 'reviewer' });
  assert.equal(queue.status, 200);
  assert.ok(queue.body.some(r => r.id === 'U1'));

  const confirmed = await api('POST', '/api/reports/U1/review', {
    role: 'reviewer', body: { action: 'confirm-impact' }, asOf: '2027-01-26',
  });
  assert.equal(confirmed.status, 201);
  assert.equal(confirmed.body.review.state, 'confirmed-impact');

  const credentialed = await api('POST', '/api/reports/U2/review', {
    role: 'reviewer', body: { action: 'issue-credential' }, asOf: '2027-01-26',
  });
  assert.equal(credentialed.status, 201);
  const credentialId = credentialed.body.review.credentialId;
  const view = await api('GET', `/api/client/certs/${credentialId}`, { role: 'client', client: 'lab-lime' });
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.usable, [[55, 58]]);

  const done = await api('GET', '/api/client/reports/U2', { role: 'client', client: 'lab-lime' });
  assert.equal(done.body.review.needsRecheck, false);
});
