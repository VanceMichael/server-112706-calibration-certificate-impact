import { createServer } from 'node:http';
import { writeFile, readFile, rename } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Store } from './store.mjs';
import { seedFromFile } from './seed.mjs';
import { basisView, isDate, isSpan, fail, ServiceError } from './domain.mjs';

const INTERNAL = ['engineer', 'issuer', 'reviewer'];

function createRouter() {
  const routes = [];
  return {
    add(method, pattern, roles, handler) {
      routes.push({ method, parts: pattern.split('/').filter(Boolean), roles, handler });
    },
    match(method, pathname) {
      const parts = pathname.split('/').filter(Boolean);
      for (const route of routes) {
        if (route.method !== method || route.parts.length !== parts.length) continue;
        const params = {};
        let ok = true;
        for (let i = 0; i < parts.length; i++) {
          if (route.parts[i].startsWith(':')) params[route.parts[i].slice(1)] = decodeURIComponent(parts[i]);
          else if (route.parts[i] !== parts[i]) { ok = false; break; }
        }
        if (ok) return { route, params };
      }
      return null;
    },
  };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) fail(413, '请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(400, '请求体不是有效的 JSON');
  }
}

function parseSpanParam(value) {
  if (typeof value !== 'string') fail(400, '缺少 span 参数（格式 lo,hi）');
  const span = value.split(',').map(Number);
  if (!isSpan(span)) fail(400, 'span 参数无效（格式 lo,hi）');
  return span;
}

export function createApp(store, options = {}) {
  const router = createRouter();
  const onMutation = options.onMutation ?? (() => {});

  const r = router.add.bind(router);

  r('GET', '/api/health', [], () => ({ ok: true }));

  // 工程师：登记参考证书、校准记录、接收变化通知
  r('POST', '/api/reference-certs', ['engineer'], (c) => store.registerReferenceCert(c.body, c.actor));
  r('GET', '/api/reference-certs', INTERNAL, () => [...store.refCerts.values()]);
  r('POST', '/api/calibrations', ['engineer'], (c) => store.registerCalibration(c.body, c.actor));
  r('GET', '/api/calibrations', INTERNAL, () => [...store.calibrations.values()]);
  r('GET', '/api/calibrations/:id', INTERNAL, (c) => {
    const cal = store.calibrations.get(c.params.id);
    if (!cal) fail(404, `找不到校准记录 ${c.params.id}`);
    return cal;
  });
  r('GET', '/api/calibrations/:id/basis', INTERNAL, (c) => {
    const cal = store.calibrations.get(c.params.id);
    if (!cal) fail(404, `找不到校准记录 ${c.params.id}`);
    const span = parseSpanParam(c.query.get('span'));
    return { calibration: cal.id, at: cal.at, pieces: basisView(store, cal, span) };
  });
  r('POST', '/api/notices', ['engineer'], (c) => store.registerNotice(c.body, c.actor));
  r('GET', '/api/notices', INTERNAL, () => [...store.notices.values()]);

  // 签发人：批准交付证书、确认替代依据、恢复范围、补发范围
  r('POST', '/api/issued-certs', ['issuer'], (c) => store.issueCertificate(c.body, c.actor));
  r('GET', '/api/issued-certs', INTERNAL, (c) => {
    let certs = [...store.issuedCerts.values()];
    if (c.query.get('calibration')) certs = certs.filter(x => x.calibration === c.query.get('calibration'));
    return certs.map(x => store.internalCertView(x));
  });
  r('GET', '/api/issued-certs/:id', INTERNAL, (c) => store.internalCertView(store.getCert(c.params.id)));
  r('POST', '/api/issued-certs/:id/confirm-substitute', ['issuer'],
    (c) => store.confirmSubstitute(c.params.id, c.body.span, c.body.cert, c.actor));
  r('POST', '/api/issued-certs/:id/reinstate', ['issuer'],
    (c) => store.reinstate(c.params.id, c.body.span, c.actor));
  r('POST', '/api/issued-certs/:id/amend', ['issuer'],
    (c) => store.amendCertificate(c.params.id, c.body.spans, c.actor));

  // 复核员：处理受影响或误用的回报
  r('GET', '/api/reviews', ['reviewer'], (c) => store.reviewQueue({
    client: c.query.get('client') ?? undefined,
    state: c.query.get('state') ?? undefined,
  }));
  r('POST', '/api/reports/:id/review', ['reviewer'],
    (c) => store.reviewReport(c.params.id, c.body.action, c.body, c.actor));
  r('GET', '/api/reports/:id', INTERNAL, (c) => store.internalReportView(store.getReport(c.params.id)));

  // 客户接口：只看到自己的证书与回报，看不到内部依据
  r('POST', '/api/client/reports', ['client'], (c) =>
    store.registerReport({ ...c.body, client: c.clientId }, c.actor));
  r('PATCH', '/api/client/reports/:id', ['client'], (c) => {
    const report = store.getReport(c.params.id);
    if (report.client !== c.clientId) fail(404, `找不到回报 ${c.params.id}`);
    return store.patchReport(c.params.id, c.body, c.actor);
  });
  r('GET', '/api/client/reports', ['client'], (c) => {
    let reports = [...store.reports.values()].filter(x => x.client === c.clientId);
    if (c.query.get('cert')) reports = reports.filter(x => x.cert === c.query.get('cert'));
    return reports.map(x => store.clientReportView(x));
  });
  r('GET', '/api/client/reports/:id', ['client'], (c) => {
    const report = store.getReport(c.params.id);
    if (report.client !== c.clientId) fail(404, `找不到回报 ${c.params.id}`);
    return store.clientReportView(report);
  });
  r('GET', '/api/client/certs', ['client'], (c) =>
    [...store.issuedCerts.values()]
      .filter(x => x.holder === c.clientId)
      .map(x => store.clientCertView(x, c.asOf)));
  r('GET', '/api/client/certs/:id', ['client'], (c) => {
    const cert = store.getCert(c.params.id);
    if (cert.holder !== c.clientId) fail(404, `找不到证书 ${c.params.id}`);
    return store.clientCertView(cert, c.asOf);
  });

  return createServer(async (req, res) => {
    const send = (status, obj) => {
      const body = JSON.stringify(obj, null, 2);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      const found = router.match(req.method, url.pathname);
      if (!found) fail(404, '路径不存在');
      const { route, params } = found;
      const role = req.headers['x-role'];
      if (route.roles.length > 0) {
        if (!role) fail(401, '缺少角色（x-role）');
        if (!route.roles.includes(role)) fail(403, '该角色无权访问');
      }
      const clientId = req.headers['x-client'];
      if (route.roles.includes('client') && !clientId) fail(401, '缺少客户编号（x-client）');
      const asOfHeader = req.headers['x-as-of'] ?? url.searchParams.get('on');
      if (asOfHeader != null && !isDate(asOfHeader)) fail(400, '评估日期无效');
      const ctx = {
        params,
        query: url.searchParams,
        body: ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {},
        role,
        clientId,
        asOf: asOfHeader ?? undefined,
        actor: { by: role === 'client' ? `client:${clientId}` : role, at: asOfHeader ?? undefined },
      };
      const result = await route.handler(ctx);
      if (['POST', 'PATCH'].includes(req.method)) await onMutation();
      send(req.method === 'POST' ? 201 : 200, result ?? {});
    } catch (error) {
      if (error instanceof ServiceError) {
        send(error.status, { error: error.message, ...(error.details ? { details: error.details } : {}) });
      } else {
        send(500, { error: '服务内部错误' });
        console.error(error);
      }
    }
  });
}

async function loadPersisted(file, options) {
  try {
    return Store.fromJSON(JSON.parse(await readFile(file, 'utf8')), options);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function main(argv) {
  const args = { port: 8080 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') args.port = Number(argv[++i]);
    else if (argv[i] === '--seed') args.seed = true;
    else if (argv[i] === '--store') args.store = argv[++i];
    else if (argv[i] === '--date') args.date = argv[++i];
  }
  const options = args.date ? { today: () => args.date } : {};
  let store = args.store ? await loadPersisted(args.store, options) : null;
  if (!store) {
    store = new Store(options);
    if (args.seed) await seedFromFile(store);
  }
  const persist = args.store
    ? async () => {
        const tmp = `${args.store}.tmp`;
        await writeFile(tmp, JSON.stringify(store.toJSON()));
        await rename(tmp, args.store);
      }
    : null;
  const app = createApp(store, { onMutation: persist ?? (() => {}) });
  await new Promise(resolve => app.listen(args.port, resolve));
  console.log(`校准证书服务已启动：http://localhost:${args.port}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
