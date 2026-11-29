// 用本地合成资料演示完整业务时间线：
// 登记 → 签发 → 参考证书被部分撤回 → 影响沿实际引用传播 → 客户回报分类 → 复核处理。
import { loadArchive } from '../src/source.mjs';
import { seedSteps } from '../src/seed.mjs';
import { Store } from '../src/store.mjs';

const store = new Store({ today: () => '2027-01-26' });
const groups = await loadArchive();

const show = (certId) => {
  const view = store.internalCertView(store.getCert(certId));
  console.log(`  ${certId}（${view.instrument}，持有方 ${view.holder}）`);
  for (const s of view.segments) {
    const extra = s.status === 'pending-substitute' ? `，候选替代 ${s.candidates.join('/')}` : '';
    console.log(`    [${s.span[0]}, ${s.span[1]}) ${s.status}（依据 ${s.basis}${extra}）`);
  }
};
const showReport = (id) => {
  const view = store.internalReportView(store.getReport(id));
  const segs = view.classification.segments
    .map(s => `[${s.span[0]}, ${s.span[1]}) ${s.status}`).join('，');
  console.log(`  ${id}：${view.classification.status}${view.classification.reason ? `（${view.classification.reason}）` : ''}${segs ? ` ${segs}` : ''} 复核=${view.review.state} 需重新核对=${view.review.needsRecheck}`);
};

console.log('== 1. 工程师登记参考证书与校准，签发人交付证书 ==');
seedSteps.referenceCerts(store, groups);
seedSteps.calibrations(store, groups);
seedSteps.issueAll(store);
for (const id of store.issuedCerts.keys()) show(id);

console.log('\n== 2. 参考实验室通知：R1 部分范围/时段撤回，随后部分恢复 ==');
seedSteps.notices(store, groups);
for (const id of store.issuedCerts.keys()) show(id);
console.log('  注：N3 恢复了 [75, 82)，但停用范围不会自动复批；同台的 C-C（[85, 88)）不受影响。');

console.log('\n== 3. 客户回报到达（含离线晚报），按当时状态分类 ==');
seedSteps.reports(store, groups);
for (const id of store.reports.keys()) showReport(id);

console.log('\n== 4. 签发人处理：确认实际使用过的替代、恢复已复原的范围 ==');
store.confirmSubstitute('CRT-0001', [55, 65], 'R2', { by: 'issuer', at: '2027-01-26' });
console.log('  CRT-0001 [55, 65) 改用 R2（R2 登记为该次实际使用）');
try {
  store.confirmSubstitute('CRT-0001', [65, 75], 'R3', { by: 'issuer', at: '2027-01-26' });
} catch (e) {
  console.log(`  CRT-0001 [65, 75) 改用 R3 被拒：${e.message}`);
}
store.reinstate('CRT-0001', [75, 82], { by: 'issuer', at: '2027-01-26' });
console.log('  CRT-0001 [75, 82) 原依据 R1 已恢复，显式复批');
try {
  store.reinstate('CRT-0001', [65, 75], { by: 'issuer', at: '2027-01-26' });
} catch (e) {
  console.log(`  CRT-0001 [65, 75) 复批被拒：${e.message}`);
}
store.confirmSubstitute('CRT-0002', [55, 58], 'R3', { by: 'issuer', at: '2027-01-26' });
console.log('  CRT-0002 [55, 58) 改用 R3');

console.log('\n== 5. 复核员处理客户回报 ==');
store.reviewReport('U1', 'confirm-impact', {}, { by: 'reviewer', at: '2027-01-26' });
store.reviewReport('U2', 'issue-credential', {}, { by: 'reviewer', at: '2027-01-26' });
store.patchReport('U3', { happenedOn: '2027-01-15' }, { by: 'client:lab-lime', at: '2027-01-26' });
for (const id of store.reports.keys()) showReport(id);

console.log('\n== 6. 客户按原编号查询（客户视图不含内部依据） ==');
for (const client of ['lab-elm', 'lab-lime']) {
  console.log(`  ${client} 的证书：`);
  for (const cert of store.issuedCerts.values()) {
    if (cert.holder !== client) continue;
    const view = store.clientCertView(cert, '2027-01-26');
    const fmt = spans => spans.map(s => `[${s[0]}, ${s[1]})`).join(' ') || '无';
    console.log(`    ${view.id} 可用：${fmt(view.usable)} 停用：${fmt(view.suspended)}`);
  }
  console.log(`  ${client} 的回报：`);
  for (const report of store.reports.values()) {
    if (report.client !== client) continue;
    const view = store.clientReportView(report);
    console.log(`    ${view.id} ${view.classification.status} 复核=${view.review.state} 需重新核对=${view.review.needsRecheck}`);
  }
}
