import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadArchive } from '../src/source.mjs';
import { seedFromArchive } from '../src/seed.mjs';
import { Store } from '../src/store.mjs';

const TODAY = '2027-01-26';

async function seededStore() {
  const store = new Store({ today: () => TODAY });
  seedFromArchive(store, await loadArchive());
  return store;
}

function layout(store, certId) {
  return store.getCert(certId).segments.map(s => ({ span: s.span, status: s.status, basis: s.basis }));
}

test('撤回沿实际引用按区间传播，不波及整家客户或同台其他量程', async () => {
  const store = await seededStore();

  assert.deepEqual(layout(store, 'CRT-0001'), [
    { span: [5, 25], status: 'active', basis: 'R1' },
    { span: [25, 37], status: 'suspended', basis: 'R1' },
    { span: [37, 40], status: 'active', basis: 'R1' },
    { span: [40, 55], status: 'active', basis: 'R1' },
    { span: [55, 65], status: 'pending-substitute', basis: 'R1' },
    { span: [65, 75], status: 'suspended', basis: 'R1' },
    { span: [75, 82], status: 'suspended', basis: 'R1' },
    { span: [82, 96], status: 'active', basis: 'R1' },
  ]);

  // 下游证书只有经由 C-A 实际引用的 [55, 58) 受影响，候选替代来自该次登记的 R3
  const crt2 = store.internalCertView(store.getCert('CRT-0002'));
  const affected = crt2.segments.find(s => s.span[0] === 55);
  assert.equal(affected.status, 'pending-substitute');
  assert.deepEqual(affected.candidates, ['R3']);
  assert.equal(crt2.segments.find(s => s.span[0] === 38).status, 'active');

  // 同一台仪器 M26 的另一张证书 C-C（[85, 88)）完全不受影响
  assert.deepEqual(layout(store, 'CRT-0003'), [{ span: [85, 88], status: 'active', basis: 'C-A' }]);
});

test('恢复通知不自动复批，须签发人显式恢复且原依据重新有效', async () => {
  const store = await seededStore();
  // N3 已恢复 [75, 82)，但对应范围仍是停用状态
  assert.equal(store.getCert('CRT-0001').segments.find(s => s.span[0] === 75).status, 'suspended');

  store.reinstate('CRT-0001', [75, 82], { by: 'issuer', at: TODAY });
  assert.equal(store.getCert('CRT-0001').segments.find(s => s.span[0] === 75).status, 'active');

  // [65, 75) 仍在撤回中，不能恢复
  assert.throws(() => store.reinstate('CRT-0001', [65, 75], { by: 'issuer', at: TODAY }), /没有可恢复的依据/);
});

test('替代依据必须登记为该次实际使用且经签发人确认', async () => {
  const store = await seededStore();
  // R3 没有参加 C-A 这次校准，即使眼下有效也不能补进旧作业
  assert.throws(() => store.confirmSubstitute('CRT-0001', [55, 65], 'R3', { by: 'issuer', at: TODAY }), /没有可确认的替代依据/);
  // R2 登记为 C-A 实际使用且 [55, 65) 有效，确认后转为可用
  store.confirmSubstitute('CRT-0001', [55, 65], 'R2', { by: 'issuer', at: TODAY });
  const seg = store.getCert('CRT-0001').segments.find(s => s.span[0] === 55);
  assert.equal(seg.status, 'active');
  assert.equal(seg.basis, 'R2');
});

test('客户回报区分当时有依据后来受影响与当时已失效误用', async () => {
  const store = await seededStore();
  const u1 = store.internalReportView(store.getReport('U1'));
  assert.equal(u1.classification.status, 'impacted', 'U1 作业早于通知接收，属于后来受影响');
  assert.equal(u1.review.state, 'pending');
  assert.equal(u1.review.needsRecheck, true);

  const u2 = store.internalReportView(store.getReport('U2'));
  assert.equal(u2.classification.status, 'misuse', 'U2 作业时依据已停用，属于误用');
  assert.deepEqual(
    u2.classification.segments.map(s => s.status),
    ['clear', 'misuse'],
    '同一回报按子区间分别定性',
  );

  const u3 = store.internalReportView(store.getReport('U3'));
  assert.equal(u3.classification.status, 'pending-claim', '缺少作业时间的回报保留待认领');
  assert.equal(u3.review.needsRecheck, false, '待认领不等于无影响，也不计入重新核对');
});

test('待认领回报补充作业时间后重新分类', async () => {
  const store = await seededStore();
  store.patchReport('U3', { happenedOn: '2027-01-15' }, { by: 'client:lab-lime' });
  const view = store.internalReportView(store.getReport('U3'));
  assert.equal(view.classification.status, 'clear');
  assert.throws(() => store.patchReport('U3', { happenedOn: '2027-01-16' }, {}), /待认领/);
});

test('复核员可以确认影响、签发新凭据或保留未解决', async () => {
  const store = await seededStore();
  store.reviewReport('U1', 'confirm-impact', {}, { by: 'reviewer', at: TODAY });
  assert.equal(store.internalReportView(store.getReport('U1')).review.state, 'confirmed-impact');
  assert.equal(store.internalReportView(store.getReport('U1')).review.needsRecheck, true);

  const { review } = store.reviewReport('U2', 'issue-credential', {}, { by: 'reviewer', at: TODAY });
  assert.equal(review.state, 'credential-issued');
  const credential = store.getCert(review.credentialId);
  assert.equal(credential.holder, 'lab-lime');
  assert.equal(credential.instrument, 'M26');
  assert.deepEqual(credential.segments.map(s => s.span), [[55, 58]], '新凭据只覆盖误用范围');
  assert.equal(store.internalReportView(store.getReport('U2')).review.needsRecheck, false);

  // 先造一个受影响回报再保留未解决
  store.registerReport({ id: 'U9', client: 'lab-elm', instrument: 'M200', cert: 'C-A', happenedOn: '2027-01-10', receivedOn: '2027-01-20', span: [60, 70], purpose: 'reference' });
  store.reviewReport('U9', 'keep-unresolved', {}, { by: 'reviewer', at: TODAY });
  const u9 = store.internalReportView(store.getReport('U9'));
  assert.equal(u9.review.state, 'unresolved');
  assert.equal(u9.review.needsRecheck, true);
});

test('越权或超期限使用被识别为误用', async () => {
  const store = await seededStore();
  store.registerReport({ id: 'UX', client: 'lab-lime', instrument: 'M200', cert: 'C-A', happenedOn: '2027-01-05', receivedOn: TODAY, span: [10, 20], purpose: 'acceptance' });
  assert.equal(store.internalReportView(store.getReport('UX')).classification.status, 'misuse', '他人证书不能签收自己的作业');
  store.registerReport({ id: 'UY', client: 'lab-elm', instrument: 'M200', cert: 'C-A', happenedOn: '2030-01-05', receivedOn: TODAY, span: [10, 20], purpose: 'acceptance' });
  assert.match(store.internalReportView(store.getReport('UY')).classification.reason, /使用期限/);
});

test('未签发范围不自动转正，补发需签发人显式发起', async () => {
  const store = new Store({ today: () => '2027-02-20' });
  store.registerReferenceCert({ id: 'RX', laboratory: 'west', serial: 'STD-9', from: '2027-01-01', until: '2027-06-01', span: [0, 100] });
  store.registerCalibration({ id: 'CX', instrument: 'M1', at: '2027-02-01', customer: 'lab-a', uses: [{ cert: 'RX', span: [0, 50] }] });
  store.registerNotice({ id: 'NX', cert: 'RX', kind: 'withdraw', at: '2027-02-10', affectedFrom: '2027-01-15', affectedUntil: '2027-03-01', span: [0, 30], issuer: 'west' });

  const { cert, unissued } = store.issueCertificate({ calibration: 'CX', spans: [[0, 50]], validFrom: '2027-02-01', validUntil: '2028-02-01' }, { by: 'issuer', at: '2027-02-11' });
  assert.deepEqual(cert.segments.map(s => s.span), [[30, 50]], '只有有依据的部分可交付');
  assert.deepEqual(unissued, [{ span: [0, 30], reason: '被通知 NX 撤回' }]);

  // 恢复通知到达后，未签发范围保持未签发
  store.registerNotice({ id: 'NY', cert: 'RX', kind: 'restore', at: '2027-02-15', supersedes: 'NX', span: [0, 30], issuer: 'west' });
  assert.deepEqual(store.getCert(cert.id).segments.map(s => s.span), [[30, 50]]);
  assert.equal(store.getCert(cert.id).unissued[0].resolved, false);

  const amend = store.amendCertificate(cert.id, [[0, 30]], { by: 'issuer', at: '2027-02-20' });
  assert.deepEqual(amend.cert.segments.map(s => s.span), [[0, 30], [30, 50]]);
  assert.equal(store.getCert(cert.id).unissued[0].resolved, true);
});

test('客户视图不包含内部参考证书，且按持有方隔离', async () => {
  const store = await seededStore();
  const elm = store.clientCertView(store.getCert('CRT-0001'), TODAY);
  const text = JSON.stringify(elm);
  assert.ok(!text.includes('STD-'), '客户看不到内部原件序列号');
  assert.ok(!text.includes('"R1"') && !text.includes('"R2"'), '客户看不到内部依据编号');
  assert.deepEqual(elm.usable, [[5, 25], [37, 55], [82, 96]], '客户能查到当前可用范围');
  assert.deepEqual(elm.suspended, [[25, 37], [55, 82]]);

  const holders = [...store.issuedCerts.values()].filter(c => c.holder === 'lab-elm').map(c => c.id);
  assert.deepEqual(holders, ['CRT-0001'], '客户只看得到自己的证书');
});

test('状态可序列化并完整恢复', async () => {
  const store = await seededStore();
  store.reviewReport('U1', 'confirm-impact', {}, { by: 'reviewer', at: TODAY });
  const clone = Store.fromJSON(JSON.parse(JSON.stringify(store.toJSON())), { today: () => TODAY });
  assert.deepEqual(layout(clone, 'CRT-0001'), layout(store, 'CRT-0001'));
  assert.equal(clone.internalReportView(clone.getReport('U1')).review.state, 'confirmed-impact');
});
