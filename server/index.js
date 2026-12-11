/**
 * 单机启动的股道时刻甘特墙 + 股道调配服务。
 * 零运行时依赖：仅使用 Node 内置 http/fs/path。
 *
 * 启动：npm start            （默认 0.0.0.0:3000，可用 PORT/HOST 覆盖）
 * 健康：GET /api/health
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStationModel, buildTrackIndex, patchRuntimeState, resetRuntimeState } from './model.js';
import { submitAllocation, listOrders, getOrder, HttpError } from './allocator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..', 'web');
const SEED = Number(process.env.SEED ?? 20261211);
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '0.0.0.0';

export const model = buildStationModel({ seed: SEED });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof HttpError) {
    return sendJson(res, err.status, { ok: false, error: err.code, message: err.message, details: err.details ?? null });
  }
  console.error('[server] unhandled error:', err);
  return sendJson(res, 500, { ok: false, error: 'INTERNAL', message: String(err?.message ?? err) });
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 256KB'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'BAD_JSON', '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/legacy' || rel === '/legacy/') rel = '/legacy.html';

  const filePath = path.normalize(path.join(WEB_DIR, rel));
  if (!filePath.startsWith(WEB_DIR + path.sep) && filePath !== WEB_DIR) {
    return sendJson(res, 403, { ok: false, error: 'FORBIDDEN', message: '路径越界' });
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // 前端为多静态页，找不到资源时回退索引页（仅对无扩展名的导航路径）
      if (!path.extname(rel)) {
        return fs.readFile(path.join(WEB_DIR, 'index.html'), (e2, data) => {
          if (e2) return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
          res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
          res.end(data);
        });
      }
      return sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: `资源不存在：${rel}` });
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Content-Length': stat.size,
      // 引擎包使用内容哈希式文件名时可长缓存；本仓文件名固定，验收需要即时改动，使用 no-cache
      'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  if (p === '/api/health' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      service: 'hsr-track-gantt-wall',
      station: model.station.name,
      date: model.station.date,
      seed: model.seed,
      time: new Date().toISOString(),
    });
  }

  if (p === '/api/meta' && method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      station: model.station,
      seed: model.seed,
      currentVersionId: model.currentVersionId,
      versions: model.versions,
      trackCount: model.tracks.length,
      orderCount: model.orders.length,
      enginePackage: { path: '/gantt/engine.js', budgetBytes: 123 * 1024 },
    });
  }

  if (p === '/api/versions' && method === 'GET') {
    return sendJson(res, 200, { ok: true, versions: model.versions, currentVersionId: model.currentVersionId });
  }

  if (p === '/api/tracks' && method === 'GET') {
    return sendJson(res, 200, { ok: true, tracks: buildTrackIndex(model) });
  }

  if (p === '/api/state' && method === 'GET') {
    return sendJson(res, 200, { ok: true, state: model.state });
  }

  if (p === '/api/timetable' && method === 'GET') {
    const version = url.searchParams.get('version') ?? model.currentVersionId;
    const trains = model.timetable.get(version);
    if (!trains) {
      return sendJson(res, 400, {
        ok: false,
        error: 'UNKNOWN_VERSION',
        message: `运行图版本不存在：${version}`,
        availableVersions: model.versions.map((v) => v.id),
      });
    }
    const meta = model.versions.find((v) => v.id === version);
    return sendJson(res, 200, {
      ok: true,
      version,
      versionLabel: meta?.label ?? version,
      publishedAt: meta?.publishedAt ?? null,
      date: model.station.date,
      timezone: model.station.tz,
      dayEndMin: model.station.dayEndMin,
      count: trains.length,
      trains,
    });
  }

  if (p === '/api/allocate' && method === 'POST') {
    const body = await readJsonBody(req);
    const order = submitAllocation(model, body);
    // 业务拒批也是一张已冻结的正式单据：201 Created，decision 字段区分结论
    return sendJson(res, 201, { ok: true, order });
  }

  if (p === '/api/orders' && method === 'GET') {
    return sendJson(res, 200, { ok: true, orders: listOrders(model) });
  }
  if (p === '/api/orders' && method !== 'GET') {
    return sendJson(res, 405, {
      ok: false,
      error: 'ORDER_FROZEN',
      message: '调配单台账只允许追加（POST /api/allocate）与只读查询，禁止直接改写/删除',
      allow: ['GET'],
    });
  }

  const orderMatch = p.match(/^\/api\/orders\/([^/]+)$/);
  if (orderMatch) {
    const id = decodeURIComponent(orderMatch[1]);
    if (method === 'GET') {
      const order = getOrder(model, id);
      if (!order) return sendJson(res, 404, { ok: false, error: 'ORDER_NOT_FOUND', message: `调配单不存在：${id}` });
      return sendJson(res, 200, { ok: true, order });
    }
    // 历史变更单严密冻结：任何改/删方法一律拒绝
    return sendJson(res, 405, {
      ok: false,
      error: 'ORDER_FROZEN',
      message: `历史调配单 ${id} 已冻结，禁止${method}修改或删除`,
      allow: ['GET'],
    });
  }

  if (p === '/api/admin/state' && method === 'POST') {
    const body = await readJsonBody(req);
    const state = patchRuntimeState(model, body);
    return sendJson(res, 200, { ok: true, state });
  }

  if (p === '/api/admin/reset' && method === 'POST') {
    const state = resetRuntimeState(model);
    return sendJson(res, 200, { ok: true, state });
  }

  // 对已存在的 API 路径给出方法不允许
  if (p.startsWith('/api/')) {
    return sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: `未知接口：${method} ${p}` });
  }
  return false; // 交给静态处理
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    try {
      if (url.pathname.startsWith('/api/')) {
        const handled = await handleApi(req, res, url);
        if (handled === false) serveStatic(req, res, url.pathname);
        return;
      }
      // 单据集合的写方法在路由内已处理；其余非 GET 静态请求直接 405
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', message: `${req.method} 不支持` });
      }
      serveStatic(req, res, url.pathname);
    } catch (err) {
      sendError(res, err);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`[gantt-wall] 滨江东站股道时刻甘特墙已启动`);
    console.log(`[gantt-wall] 本机访问: http://127.0.0.1:${PORT}/`);
    console.log(`[gantt-wall] 缺陷复现页: http://127.0.0.1:${PORT}/legacy.html`);
    console.log(`[gantt-wall] 确定性 seed=${SEED} 股道=${model.tracks.length} ` +
      `车次 R1=${model.timetable.get('R1').length} R2=${model.timetable.get('R2').length}`);
  });
}
