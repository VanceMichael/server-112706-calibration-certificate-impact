import {
  UNIT, ServiceError, fail,
  isDate, isSpan, spanCovers, spanIntersect, spanSubtractMany, mergeSpans,
  dateIn, addYears,
  basisOptions, computeIssuance, recomputeCertificates, classifyReport,
} from './domain.mjs';

function isText(value) {
  return typeof value === 'string' && value.length > 0;
}

// 内存状态 + 全部业务迁移。所有区间 kPa，日期为中心当地日期。
export class Store {
  constructor(options = {}) {
    this.today = options.today ?? (() => new Date().toISOString().slice(0, 10));
    this.refCerts = new Map();     // 参考证书（内部原件）
    this.calibrations = new Map(); // 校准记录
    this.notices = new Map();      // 变化通知
    this.issuedCerts = new Map();  // 已签发的交付证书
    this.reports = new Map();      // 客户使用回报（凭据，登记后不改写分类）
    this.reviews = new Map();      // reportId -> { state, actions, credentialId? }
    this.counters = new Map();
  }

  nextId(prefix) {
    const n = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, n);
    return `${prefix}-${String(n).padStart(4, '0')}`;
  }

  now(opts = {}) {
    return opts.at ?? this.today();
  }

  // ---- 工程师登记 ----

  registerReferenceCert(data, opts = {}) {
    const id = data.id ?? this.nextId('REF');
    if (this.refCerts.has(id)) fail(409, `参考证书编号重复 ${id}`);
    if (!isText(data.laboratory) || !isText(data.serial)) fail(400, '参考证书缺少实验室或编号');
    if (!isDate(data.from) || !isDate(data.until) || !(data.from < data.until)) {
      fail(400, '参考证书有效期无效');
    }
    if (!isSpan(data.span)) fail(400, '参考证书量程无效');
    const unit = data.unit ?? UNIT;
    if (unit !== UNIT) fail(400, `本地资料统一使用 ${UNIT}`);
    const record = { id, laboratory: data.laboratory, serial: data.serial, from: data.from, until: data.until, span: [...data.span], unit };
    this.refCerts.set(id, record);
    return record;
  }

  registerCalibration(data, opts = {}) {
    const id = data.id ?? this.nextId('CAL');
    if (this.calibrations.has(id)) fail(409, `校准记录编号重复 ${id}`);
    if (!isText(data.instrument) || !isText(data.customer)) fail(400, '校准记录缺少仪器或委托方');
    if (!isDate(data.at)) fail(400, '校准日期无效');
    if (!Array.isArray(data.uses) || data.uses.length === 0) fail(400, '校准记录缺少实际使用的参考证书');
    const uses = data.uses.map((use, i) => {
      if (!isText(use?.cert) || !isSpan(use.span)) fail(400, `第 ${i + 1} 条使用登记无效`);
      this.assertUseCovered(use.cert, use.span);
      return { cert: use.cert, span: [...use.span] };
    });
    const record = { id, instrument: data.instrument, at: data.at, customer: data.customer, uses };
    this.calibrations.set(id, record);
    return record;
  }

  // 登记区间必须落在被引用证书已知的覆盖范围内。
  assertUseCovered(certRef, span) {
    if (this.refCerts.has(certRef)) {
      if (!spanCovers(this.refCerts.get(certRef).span, span)) {
        fail(400, `参考证书 ${certRef} 的量程不覆盖登记区间`);
      }
      return;
    }
    if (this.calibrations.has(certRef)) {
      const union = mergeSpans(this.calibrations.get(certRef).uses.map(u => u.span));
      if (spanSubtractMany(span, union).length === 0) return;
      fail(400, `校准 ${certRef} 的登记区间不覆盖所引用的范围`);
    }
    if (this.issuedCerts.has(certRef)) {
      const union = mergeSpans(this.issuedCerts.get(certRef).segments.map(s => s.span));
      if (spanSubtractMany(span, union).length === 0) return;
      fail(400, `交付证书 ${certRef} 的签发范围不覆盖所引用的范围`);
    }
    fail(400, `引用的证书不存在 ${certRef}`);
  }

  registerNotice(data, opts = {}) {
    const id = data.id ?? this.nextId('NTC');
    if (this.notices.has(id)) fail(409, `通知编号重复 ${id}`);
    if (!this.refCerts.has(data.cert)) fail(400, `通知针对的参考证书未登记 ${data.cert}`);
    if (!isDate(data.at)) fail(400, '通知接收日期无效');
    if (!isText(data.issuer)) fail(400, '通知缺少发布方');
    if (!isSpan(data.span)) fail(400, '通知区间无效');
    let record;
    if (data.kind === 'withdraw') {
      if (!isDate(data.affectedFrom) || !isDate(data.affectedUntil) || !(data.affectedFrom < data.affectedUntil)) {
        fail(400, '撤回通知的发生期无效');
      }
      record = { id, cert: data.cert, kind: 'withdraw', at: data.at, affectedFrom: data.affectedFrom, affectedUntil: data.affectedUntil, span: [...data.span], issuer: data.issuer };
    } else if (data.kind === 'restore') {
      if (!this.notices.has(data.supersedes)) fail(400, `恢复通知指向的通知不存在 ${data.supersedes}`);
      record = { id, cert: data.cert, kind: 'restore', at: data.at, supersedes: data.supersedes, span: [...data.span], issuer: data.issuer };
    } else {
      fail(400, `未知的通知类型 ${data.kind}`);
    }
    this.notices.set(id, record);
    recomputeCertificates(this, { notice: id, at: record.at, by: opts.by ?? 'registry' });
    return record;
  }

  // ---- 签发人 ----

  issueCertificate(data, opts = {}) {
    const cal = this.calibrations.get(data.calibration);
    if (!cal) fail(404, `找不到校准记录 ${data.calibration}`);
    if (!Array.isArray(data.spans) || data.spans.length === 0 || !data.spans.every(isSpan)) {
      fail(400, '签发范围无效');
    }
    if (!isDate(data.validFrom) || !isDate(data.validUntil) || !(data.validFrom < data.validUntil)) {
      fail(400, '证书使用期限无效');
    }
    const { pieces, unissued } = computeIssuance(this, cal, data.spans);
    if (pieces.length === 0) {
      fail(409, '没有任何范围具备签发依据', { unissued });
    }
    const at = this.now(opts);
    const cert = {
      id: data.id ?? this.nextId('CRT'),
      calibration: cal.id,
      holder: cal.customer,       // 授权只覆盖合同持有方
      instrument: cal.instrument, // 授权只覆盖合同仪器
      unit: UNIT,
      validFrom: data.validFrom,
      validUntil: data.validUntil,
      segments: pieces.map(p => ({
        span: p.span, status: 'active', basis: p.basis,
        history: [{ event: 'issued', at, by: opts.by ?? 'issuer' }],
      })),
      unissued: unissued.map(u => ({ ...u, at, resolved: false })),
      createdAt: at,
      createdBy: opts.by ?? 'issuer',
    };
    this.issuedCerts.set(cert.id, cert);
    recomputeCertificates(this, { at, by: opts.by ?? 'issuer' });
    return { cert, pieces, unissued };
  }

  getCert(certId) {
    const cert = this.issuedCerts.get(certId);
    if (!cert) fail(404, `找不到交付证书 ${certId}`);
    return cert;
  }

  // 对 intersect 部分逐段应用变换；apply 返回新段表示修改，返回 null 表示保持。
  applyToSegments(cert, span, apply) {
    const next = [];
    let touched = false;
    for (const seg of cert.segments) {
      const inter = spanIntersect(seg.span, span);
      if (!inter) {
        next.push(seg);
        continue;
      }
      if (seg.span[0] < inter[0]) next.push({ ...seg, span: [seg.span[0], inter[0]], history: [...seg.history] });
      const piece = { ...seg, span: inter, history: [...seg.history] };
      const replaced = apply(piece);
      if (replaced) touched = true;
      next.push(replaced ?? piece);
      if (inter[1] < seg.span[1]) next.push({ ...seg, span: [inter[1], seg.span[1]], history: [...seg.history] });
    }
    cert.segments = next;
    return touched;
  }

  // 替代依据：只接受该次校准登记过、相应范围当前有效、且处于待确认状态的区间。
  confirmSubstitute(certId, span, certRef, opts = {}) {
    const cert = this.getCert(certId);
    if (!isSpan(span) || !isText(certRef)) fail(400, '替代确认参数无效');
    const cal = this.calibrations.get(cert.calibration);
    const at = this.now(opts);
    const touched = this.applyToSegments(cert, span, (piece) => {
      if (piece.status !== 'pending-substitute') return null;
      const options = basisOptions(this, cal, piece.span);
      if (!options.some(o => o.cert === certRef)) return null;
      return {
        ...piece, status: 'active', basis: certRef,
        history: [...piece.history, { event: 'substituted', at, by: opts.by ?? 'issuer', cert: certRef }],
      };
    });
    if (!touched) {
      fail(409, '范围内没有可确认的替代依据：需该范围待确认、且所选证书登记为该次实际使用并当前有效');
    }
    recomputeCertificates(this, { at, by: opts.by ?? 'issuer' });
    return cert;
  }

  // 恢复被停用的范围：仅当原依据重新有效时才允许，且必须显式操作。
  reinstate(certId, span, opts = {}) {
    const cert = this.getCert(certId);
    if (!isSpan(span)) fail(400, '恢复范围无效');
    const cal = this.calibrations.get(cert.calibration);
    const at = this.now(opts);
    const touched = this.applyToSegments(cert, span, (piece) => {
      if (piece.status === 'active') return null;
      const options = basisOptions(this, cal, piece.span);
      if (!options.some(o => o.cert === piece.basis)) return null;
      return {
        ...piece, status: 'active',
        history: [...piece.history, { event: 'reinstated', at, by: opts.by ?? 'issuer' }],
      };
    });
    if (!touched) fail(409, '范围内没有可恢复的依据：原依据尚未重新有效');
    recomputeCertificates(this, { at, by: opts.by ?? 'issuer' });
    return cert;
  }

  // 补发此前未签发的范围（例如恢复通知到达后）。不自动进行，须签发人发起。
  amendCertificate(certId, spans, opts = {}) {
    const cert = this.getCert(certId);
    if (!Array.isArray(spans) || spans.length === 0 || !spans.every(isSpan)) fail(400, '补发范围无效');
    for (const span of mergeSpans(spans)) {
      if (cert.segments.some(s => spanIntersect(s.span, span))) fail(409, '范围已签发，不能重复补发');
    }
    const cal = this.calibrations.get(cert.calibration);
    const { pieces, unissued } = computeIssuance(this, cal, spans);
    const at = this.now(opts);
    for (const p of pieces) {
      cert.segments.push({
        span: p.span, status: 'active', basis: p.basis,
        history: [{ event: 'issued', at, by: opts.by ?? 'issuer', via: 'amend' }],
      });
    }
    cert.segments.sort((a, b) => a.span[0] - b.span[0]);
    const added = pieces.map(p => p.span);
    for (const entry of cert.unissued) {
      if (!entry.resolved && spanSubtractMany(entry.span, added).length === 0) entry.resolved = true;
    }
    cert.unissued.push(...unissued.map(u => ({ ...u, at, resolved: false })));
    recomputeCertificates(this, { at, by: opts.by ?? 'issuer' });
    return { cert, pieces, unissued };
  }

  // ---- 客户回报 ----

  registerReport(data, opts = {}) {
    const id = data.id ?? this.nextId('RPT');
    if (this.reports.has(id)) fail(409, `回报编号重复 ${id}`);
    if (!isText(data.client) || !isText(data.instrument) || !isText(data.cert) || !isText(data.purpose)) {
      fail(400, '回报缺少客户、仪器、证书或用途');
    }
    if (!isSpan(data.span)) fail(400, '回报范围无效');
    if (data.happenedOn != null && !isDate(data.happenedOn)) fail(400, '实际作业时间无效');
    const receivedOn = data.receivedOn ?? this.now(opts);
    if (!isDate(receivedOn)) fail(400, '接收日期无效');
    const record = {
      id, client: data.client, instrument: data.instrument, cert: data.cert,
      happenedOn: data.happenedOn ?? null, receivedOn,
      span: [...data.span], purpose: data.purpose,
    };
    this.reports.set(id, record);
    return record;
  }

  getReport(reportId) {
    const report = this.reports.get(reportId);
    if (!report) fail(404, `找不到回报 ${reportId}`);
    return report;
  }

  // 待认领的回报可以补充作业时间或更正证书引用，之后重新分类。
  patchReport(reportId, patch, opts = {}) {
    const report = this.getReport(reportId);
    const classification = classifyReport(this, report);
    if (classification.status !== 'pending-claim') fail(409, '仅待认领的回报可以补充或更正');
    if (patch.happenedOn !== undefined) {
      if (!isDate(patch.happenedOn)) fail(400, '实际作业时间无效');
      report.happenedOn = patch.happenedOn;
    }
    if (patch.cert !== undefined) {
      if (!isText(patch.cert)) fail(400, '证书引用无效');
      report.cert = patch.cert;
    }
    return report;
  }

  // ---- 复核 ----

  reviewReport(reportId, action, data = {}, opts = {}) {
    const report = this.getReport(reportId);
    const classification = classifyReport(this, report);
    if (classification.status !== 'impacted' && classification.status !== 'misuse') {
      fail(409, '该回报当前不在需要复核的状态');
    }
    const review = this.reviews.get(reportId) ?? { state: 'pending', actions: [] };
    const at = this.now(opts);
    const by = opts.by ?? 'reviewer';
    if (action === 'confirm-impact') {
      review.state = 'confirmed-impact';
      review.actions.push({ action, at, by });
    } else if (action === 'keep-unresolved') {
      review.state = 'unresolved';
      review.actions.push({ action, at, by });
    } else if (action === 'issue-credential') {
      const sourceCert = this.getCert(classification.cert);
      if (sourceCert.holder !== report.client) fail(409, '持有方不符，不能为其签发新凭据');
      const spans = data.spans ?? classification.segments.filter(s => s.status !== 'clear').map(s => s.span);
      if (!Array.isArray(spans) || spans.length === 0 || !spans.every(isSpan)) fail(400, '新凭据缺少签发范围');
      const validFrom = data.validFrom ?? at;
      const validUntil = data.validUntil ?? addYears(validFrom, 1);
      const result = this.issueCertificate(
        { calibration: sourceCert.calibration, spans, validFrom, validUntil },
        { ...opts, by },
      );
      review.state = 'credential-issued';
      review.credentialId = result.cert.id;
      review.actions.push({ action, at, by, credentialId: result.cert.id, spans: result.cert.segments.map(s => s.span) });
    } else {
      fail(400, `未知的复核动作 ${action}`);
    }
    this.reviews.set(reportId, review);
    return { review, classification };
  }

  // ---- 查询视图 ----

  reviewStateOf(report, classification = classifyReport(this, report)) {
    const review = this.reviews.get(report.id);
    if (review) return review.state;
    if (classification.status === 'impacted' || classification.status === 'misuse') return 'pending';
    if (classification.status === 'pending-claim') return 'pending-claim';
    return 'none';
  }

  needsRecheck(report, classification = classifyReport(this, report)) {
    if (classification.status !== 'impacted' && classification.status !== 'misuse') return false;
    return ['pending', 'confirmed-impact', 'unresolved'].includes(this.reviewStateOf(report, classification));
  }

  // 客户视图：不出现内部参考证书编号、序列号或依据链。
  clientCertView(cert, asOf = this.today()) {
    return {
      id: cert.id,
      holder: cert.holder,
      instrument: cert.instrument,
      validFrom: cert.validFrom,
      validUntil: cert.validUntil,
      asOf,
      withinValidity: dateIn(asOf, cert.validFrom, cert.validUntil),
      usable: mergeSpans(cert.segments.filter(s => s.status === 'active').map(s => s.span)),
      suspended: mergeSpans(cert.segments.filter(s => s.status !== 'active').map(s => s.span)),
    };
  }

  internalCertView(cert) {
    const cal = this.calibrations.get(cert.calibration);
    return {
      ...this.clientCertView(cert),
      calibration: cert.calibration,
      createdAt: cert.createdAt,
      createdBy: cert.createdBy,
      segments: cert.segments.map(s => ({
        span: s.span,
        status: s.status,
        basis: s.basis,
        candidates: s.status === 'pending-substitute'
          ? basisOptions(this, cal, s.span).map(o => o.cert)
          : [],
        history: s.history,
      })),
      unissued: cert.unissued,
    };
  }

  clientReportView(report) {
    const classification = classifyReport(this, report);
    return {
      id: report.id,
      cert: report.cert,
      instrument: report.instrument,
      happenedOn: report.happenedOn,
      receivedOn: report.receivedOn,
      span: report.span,
      purpose: report.purpose,
      classification: {
        status: classification.status,
        reason: classification.reason,
        segments: classification.segments.map(({ span, status, reason }) => ({ span, status, reason })),
      },
      review: {
        state: this.reviewStateOf(report, classification),
        needsRecheck: this.needsRecheck(report, classification),
        credentialId: this.reviews.get(report.id)?.credentialId,
      },
    };
  }

  internalReportView(report) {
    const classification = classifyReport(this, report);
    return {
      ...report,
      classification,
      review: {
        state: this.reviewStateOf(report, classification),
        needsRecheck: this.needsRecheck(report, classification),
        ...(this.reviews.get(report.id) ?? {}),
      },
    };
  }

  // 复核队列：受影响、误用与待认领的回报，不按客户整批处理。
  reviewQueue(filter = {}) {
    const out = [];
    for (const report of this.reports.values()) {
      const view = this.internalReportView(report);
      if (view.classification.status === 'clear') continue;
      if (filter.client && report.client !== filter.client) continue;
      if (filter.state && view.review.state !== filter.state) continue;
      out.push(view);
    }
    return out.sort((a, b) => a.receivedOn.localeCompare(b.receivedOn) || a.id.localeCompare(b.id));
  }

  // ---- 持久化 ----

  toJSON() {
    return {
      refCerts: [...this.refCerts.values()],
      calibrations: [...this.calibrations.values()],
      notices: [...this.notices.values()],
      issuedCerts: [...this.issuedCerts.values()],
      reports: [...this.reports.values()],
      reviews: [...this.reviews.entries()],
      counters: [...this.counters.entries()],
    };
  }

  static fromJSON(json, options = {}) {
    const store = new Store(options);
    for (const r of json.refCerts ?? []) store.refCerts.set(r.id, r);
    for (const r of json.calibrations ?? []) store.calibrations.set(r.id, r);
    for (const r of json.notices ?? []) store.notices.set(r.id, r);
    for (const r of json.issuedCerts ?? []) store.issuedCerts.set(r.id, r);
    for (const r of json.reports ?? []) store.reports.set(r.id, r);
    for (const [k, v] of json.reviews ?? []) store.reviews.set(k, v);
    for (const [k, v] of json.counters ?? []) store.counters.set(k, v);
    return store;
  }
}

export { ServiceError };
