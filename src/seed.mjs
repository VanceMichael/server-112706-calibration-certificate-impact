import { mergeSpans, addYears } from './domain.mjs';
import { loadArchive } from './source.mjs';

// 按业务时间线把档案资料注入存储：先登记参考证书与校准，再签发交付证书，
// 然后按接收日处理变化通知，最后登记客户回报。签发范围默认取该校准
// 登记使用区间的并集，使用期限默认校准日起一年。
export const seedSteps = {
  referenceCerts(store, groups) {
    for (const [id, facts] of groups.get('参考证书') ?? []) {
      store.registerReferenceCert({ id, ...facts }, { by: 'seed', at: facts.from });
    }
  },
  calibrations(store, groups) {
    for (const [id, facts] of groups.get('校准记录') ?? []) {
      store.registerCalibration({ id, ...facts }, { by: 'seed', at: facts.at });
    }
  },
  issueAll(store) {
    for (const cal of store.calibrations.values()) {
      store.issueCertificate({
        calibration: cal.id,
        spans: mergeSpans(cal.uses.map(u => u.span)),
        validFrom: cal.at,
        validUntil: addYears(cal.at, 1),
      }, { by: 'seed', at: cal.at });
    }
  },
  notices(store, groups) {
    const notices = [...(groups.get('变化通知') ?? [])]
      .sort((a, b) => a[1].at.localeCompare(b[1].at) || a[0].localeCompare(b[0]));
    for (const [id, facts] of notices) {
      store.registerNotice({ id, ...facts }, { by: 'seed', at: facts.at });
    }
  },
  reports(store, groups) {
    for (const [id, facts] of groups.get('客户报文') ?? []) {
      store.registerReport({ id, ...facts }, { by: 'seed', at: facts.receivedOn });
    }
  },
};

export function seedFromArchive(store, groups) {
  seedSteps.referenceCerts(store, groups);
  seedSteps.calibrations(store, groups);
  seedSteps.issueAll(store);
  seedSteps.notices(store, groups);
  seedSteps.reports(store, groups);
  return store;
}

export async function seedFromFile(store, file) {
  return seedFromArchive(store, await loadArchive(file));
}
