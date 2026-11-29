// 量程、日期与依据链的纯计算。所有区间均为含起点、不含终点的半开区间，
// 本地资料统一使用 kPa，日期为中心当地日期（YYYY-MM-DD，按字符串比较）。

export const UNIT = 'kPa';

export class ServiceError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function fail(status, message, details) {
  throw new ServiceError(status, message, details);
}

export function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isSpan(value) {
  return Array.isArray(value) && value.length === 2 &&
    value.every(n => typeof n === 'number' && Number.isFinite(n)) && value[0] < value[1];
}

export function spanIntersect(a, b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo < hi ? [lo, hi] : null;
}

export function spanCovers(a, b) {
  return a[0] <= b[0] && b[1] <= a[1];
}

export function spanSubtract(a, b) {
  const inter = spanIntersect(a, b);
  if (!inter) return [[...a]];
  const out = [];
  if (a[0] < inter[0]) out.push([a[0], inter[0]]);
  if (inter[1] < a[1]) out.push([inter[1], a[1]]);
  return out;
}

export function spanSubtractMany(a, list) {
  let rest = [[...a]];
  for (const b of list) rest = rest.flatMap(s => spanSubtract(s, b));
  return rest;
}

// 合并相接或重叠的区间，仅用于展示。
export function mergeSpans(spans) {
  const sorted = spans.map(s => [...s]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else out.push(s);
  }
  return out;
}

// 用一组切割区间把 span 切成基本小段，保证每小段相对所有切割区间一致。
export function partitionSpan(span, cuts) {
  const points = new Set([span[0], span[1]]);
  for (const c of cuts) {
    const inter = spanIntersect(span, c);
    if (inter) {
      points.add(inter[0]);
      points.add(inter[1]);
    }
  }
  const sorted = [...points].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    if (sorted[i] < sorted[i + 1]) out.push([sorted[i], sorted[i + 1]]);
  }
  return out;
}

export function dateIn(date, from, until) {
  return from <= date && date < until;
}

export function addYears(date, years) {
  const [y, m, d] = date.split('-').map(Number);
  return `${y + years}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// ---- 撤回与恢复 ----

// 某参考证书当前仍有效的撤回区间列表：restore 仅解除其 supersedes 指向通知
// 所覆盖区间中的相交部分，发生期沿用被指向的 withdraw 通知。
export function effectiveWithdrawals(notices, certId) {
  const forCert = notices.filter(n => n.cert === certId);
  const restoresByTarget = new Map();
  for (const n of forCert) {
    if (n.kind !== 'restore') continue;
    if (!restoresByTarget.has(n.supersedes)) restoresByTarget.set(n.supersedes, []);
    restoresByTarget.get(n.supersedes).push(n);
  }
  const memo = new Map();
  function effectiveSpans(notice) {
    if (memo.has(notice.id)) return memo.get(notice.id);
    memo.set(notice.id, []); // 防止通知相互指向造成死循环
    let spans = [notice.span];
    for (const r of restoresByTarget.get(notice.id) ?? []) {
      spans = spans.flatMap(s => spanSubtractMany(s, effectiveSpans(r)));
    }
    memo.set(notice.id, spans);
    return spans;
  }
  const out = [];
  for (const w of forCert.filter(n => n.kind === 'withdraw')) {
    for (const span of effectiveSpans(w)) {
      out.push({ span, from: w.affectedFrom, until: w.affectedUntil, notice: w.id });
    }
  }
  return out;
}

// 某次校准（日期 date）在区间 span 上命中的有效撤回。
export function withdrawalsHitting(store, certId, span, date) {
  return effectiveWithdrawals([...store.notices.values()], certId)
    .filter(w => dateIn(date, w.from, w.until) && spanIntersect(w.span, span));
}

// ---- 依据链 ----

// 把报文或校准中的证书编号解析为交付证书：先按交付证书编号，
// 再按校准记录编号（对应该校准最早签发的交付证书，即客户持有的原件编号）。
export function resolveIssuedId(store, ref) {
  if (store.issuedCerts.has(ref)) return ref;
  if (store.calibrations.has(ref)) {
    const list = [...store.issuedCerts.values()].filter(c => c.calibration === ref);
    if (list.length) return list[0].id;
  }
  return null;
}

function coveredByStatus(cert, span, status) {
  const segs = cert.segments.filter(s => s.status === status).map(s => s.span);
  return spanSubtractMany(span, segs).length === 0;
}

// 某次校准时（atDate）某编号在 piece 区间上能否作为依据。
export function usableRef(store, ref, piece, atDate) {
  if (store.refCerts.has(ref)) {
    const rc = store.refCerts.get(ref);
    if (!dateIn(atDate, rc.from, rc.until)) {
      return { usable: false, reason: `参考证书有效期 ${rc.from} 至 ${rc.until} 未覆盖校准日期 ${atDate}` };
    }
    const hits = withdrawalsHitting(store, ref, piece, atDate);
    if (hits.length) {
      return { usable: false, reason: `被通知 ${hits.map(h => h.notice).join('、')} 撤回` };
    }
    return { usable: true, via: { type: 'reference', id: ref } };
  }
  const certId = resolveIssuedId(store, ref);
  if (certId) {
    const cert = store.issuedCerts.get(certId);
    if (!dateIn(atDate, cert.validFrom, cert.validUntil)) {
      return { usable: false, reason: `交付证书 ${certId} 使用期限未覆盖 ${atDate}` };
    }
    if (!coveredByStatus(cert, piece, 'active')) {
      return { usable: false, reason: `交付证书 ${certId} 相应范围当前不可用` };
    }
    return { usable: true, via: { type: 'issued', id: certId } };
  }
  return { usable: false, reason: `找不到证书 ${ref}` };
}

// 校准 calibration 在 piece 上当前可用的依据候选（只来自该次登记的 uses）。
export function basisOptions(store, calibration, piece) {
  const options = [];
  for (const use of calibration.uses) {
    if (!spanCovers(use.span, piece)) continue;
    const check = usableRef(store, use.cert, piece, calibration.at);
    if (check.usable) options.push({ cert: use.cert, via: check.via });
  }
  return options;
}

// 与依据可用性相关的全部切割点：登记区间、参考证书的有效撤回区间、
// 被引用交付证书的分段边界。按这些点切开后，每小段上的可用性是一致的。
export function basisCuts(store, calibration) {
  const cuts = [];
  for (const use of calibration.uses) {
    cuts.push(use.span);
    if (store.refCerts.has(use.cert)) {
      for (const w of effectiveWithdrawals([...store.notices.values()], use.cert)) cuts.push(w.span);
    } else {
      const id = resolveIssuedId(store, use.cert);
      if (id) for (const s of store.issuedCerts.get(id).segments) cuts.push(s.span);
    }
  }
  return cuts;
}

// 给签发人看的依据视图：每个基本小段上各登记依据是否可用及原因。
export function basisView(store, calibration, span) {
  return partitionSpan(span, basisCuts(store, calibration)).map(piece => ({
    span: piece,
    uses: calibration.uses
      .filter(u => spanCovers(u.span, piece))
      .map(u => ({ cert: u.cert, ...usableRef(store, u.cert, piece, calibration.at) })),
  }));
}

export function noBasisReason(store, calibration, piece) {
  const covering = calibration.uses.filter(u => spanCovers(u.span, piece));
  if (!covering.length) return '该范围未登记实际使用的参考证书';
  const reasons = covering
    .map(u => usableRef(store, u.cert, piece, calibration.at).reason)
    .filter(Boolean);
  return reasons[0] ?? '无有效依据';
}

// ---- 签发 ----

// 计算请求签发范围中有依据的部分与未签发部分（不合并，保持基本小段）。
export function computeIssuance(store, calibration, spans) {
  const pieces = [];
  const unissued = [];
  for (const req of mergeSpans(spans)) {
    for (const piece of partitionSpan(req, basisCuts(store, calibration))) {
      const options = basisOptions(store, calibration, piece);
      if (options.length) pieces.push({ span: piece, basis: options[0].cert, options });
      else unissued.push({ span: piece, reason: noBasisReason(store, calibration, piece) });
    }
  }
  return { pieces, unissued: mergeReasons(unissued) };
}

function mergeReasons(entries) {
  const sorted = [...entries].sort((a, b) => a.span[0] - b.span[0]);
  const out = [];
  for (const e of sorted) {
    const last = out[out.length - 1];
    if (last && last.reason === e.reason && last.span[1] === e.span[0]) last.span[1] = e.span[1];
    else out.push({ span: [...e.span], reason: e.reason });
  }
  return out;
}

// ---- 通知到达后的依据重算（只降级，不自动恢复） ----

// cause: { notice?, at, by }。状态只会 active → pending-substitute → suspended，
// 恢复通知或依据重新可用都不会自动升级，须签发人显式操作。
export function recomputeCertificates(store, cause) {
  for (let guard = 0; guard < 50; guard++) {
    let changed = false;
    for (const cert of store.issuedCerts.values()) {
      if (repartitionCert(store, cert, cause)) changed = true;
    }
    if (!changed) return;
  }
  fail(500, '依据重算未收敛，可能存在循环引用');
}

function repartitionCert(store, cert, cause) {
  const cal = store.calibrations.get(cert.calibration);
  if (!cal) return false;
  const cuts = basisCuts(store, cal);
  const next = [];
  let changed = false;
  for (const seg of cert.segments) {
    for (const piece of partitionSpan(seg.span, cuts)) {
      const options = basisOptions(store, cal, piece);
      const primaryOk = options.some(o => o.cert === seg.basis);
      let status = seg.status;
      if (status === 'active' && !primaryOk) {
        status = options.length ? 'pending-substitute' : 'suspended';
      } else if (status === 'pending-substitute' && options.length === 0) {
        status = 'suspended';
      }
      const history = [...seg.history];
      if (status !== seg.status) {
        changed = true;
        history.push({
          event: 'demoted', from: seg.status, to: status,
          at: cause?.at ?? null, notice: cause?.notice ?? null, by: cause?.by ?? 'system',
        });
      }
      next.push({ span: piece, status, basis: seg.basis, history });
    }
  }
  cert.segments = next;
  return changed;
}

// ---- 使用回报分类 ----

// 重放区间历史，得到某日期时点的状态（issued 之后默认为 active）。
export function statusAt(segment, date) {
  let status = 'active';
  const events = segment.history
    .filter(h => h.at && h.at <= date)
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  for (const h of events) {
    if (h.event === 'demoted') status = h.to;
    else if (h.event === 'reinstated' || h.event === 'substituted') status = 'active';
  }
  return status;
}

// 分类一次客户回报：
// pending-claim 待认领（引用或作业时间无法关联），clear 无影响，
// impacted 当时有签发依据、后来受影响，misuse 当时已失效或无依据却使用。
export function classifyReport(store, report) {
  const certId = resolveIssuedId(store, report.cert);
  if (!certId) {
    return { status: 'pending-claim', reason: '证书引用无法关联，保留待认领', segments: [] };
  }
  const cert = store.issuedCerts.get(certId);
  if (!report.happenedOn) {
    return { status: 'pending-claim', reason: '缺少实际作业时间，等待补充', segments: [], cert: certId };
  }
  if (cert.holder !== report.client) {
    return { status: 'misuse', reason: '报告方不是该证书授权的持有方', segments: [], cert: certId };
  }
  if (cert.instrument !== report.instrument) {
    return { status: 'misuse', reason: '仪器不在该证书授权范围内', segments: [], cert: certId };
  }
  if (!dateIn(report.happenedOn, cert.validFrom, cert.validUntil)) {
    return { status: 'misuse', reason: '作业时间不在证书使用期限内', segments: [], cert: certId };
  }
  const segments = [];
  for (const piece of partitionSpan(report.span, cert.segments.map(s => s.span))) {
    const seg = cert.segments.find(s => spanCovers(s.span, piece));
    if (!seg) {
      segments.push({ span: piece, status: 'misuse', reason: '该范围从未签发' });
      continue;
    }
    if (statusAt(seg, report.happenedOn) !== 'active') {
      segments.push({ span: piece, status: 'misuse', reason: '使用时该范围依据已失效' });
      continue;
    }
    const later = seg.history
      .filter(h => h.event === 'demoted' && h.at && h.at > report.happenedOn)
      .sort((a, b) => (a.at < b.at ? -1 : 1))[0];
    if (later) {
      segments.push({ span: piece, status: 'impacted', reason: '使用时具备签发依据，之后受影响', notice: later.notice ?? undefined });
    } else {
      segments.push({ span: piece, status: 'clear' });
    }
  }
  const status = segments.some(s => s.status === 'misuse') ? 'misuse'
    : segments.some(s => s.status === 'impacted') ? 'impacted' : 'clear';
  return { status, segments, cert: certId };
}
