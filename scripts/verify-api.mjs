/**
 * 调配服务端到端验收（基于同一套确定性运行图）：
 *  A 确定性数据与 R1→R2 换版主角
 *  B 同一车次跨版本各出新单；历史单 PATCH/PUT/DELETE 全部 405 且内容分毫未变
 *  C 滞后快照错读：客户端持旧工况，服务端独立按实时工况审核并拒批
 *  D 联锁施工闭锁挡单
 *  E 咽喉额度归零挡单
 *  F 旁侧南场畅通、余量宽裕照旧放行；南额归零同样挡单
 *  G 非法版本/车次/股道/缺参
 *
 * 自启服务（PORT 可用 API_VERIFY_PORT 覆盖），结束自动关闭。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.API_VERIFY_PORT ?? 3210);
const BASE = `http://127.0.0.1:${PORT}`;
const results = [];
let failures = 0;

function check(name, cond, detail = '') {
  results.push({ name, pass: !!cond, detail: String(detail) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures += 1;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHealth(proc, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* 等待 */ }
    if (proc.exitCode !== null) throw new Error(`服务进程提前退出 code=${proc.exitCode}`);
    await sleep(150);
  }
  throw new Error('服务健康检查超时');
}

async function req(method, p, body) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* */ }
  return { status: res.status, json };
}

function startServer() {
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', SEED: '20261211' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  proc.on('exit', (code) => { if (code !== 0 && code !== null) console.error('[server exit]', code, log); });
  return { proc, getLog: () => log };
}

async function main() {
  const srv = startServer();
  try {
    await waitForHealth(srv.proc);
    console.log(`\n=== 股道调配服务验收 @ ${BASE} ===\n`);

    // A. 基础数据
    const meta = (await req('GET', '/api/meta')).json;
    check('A1 /api/health+meta 正常', meta?.ok && meta.trackCount === 32, `trackCount=${meta?.trackCount}`);
    const tracks = (await req('GET', '/api/tracks')).json.tracks;
    check('A2 32 条股道且含南北两场', tracks.length === 32 && tracks.some((t) => t.yardId === 'north') && tracks.some((t) => t.yardId === 'south'));
    const r1 = (await req('GET', '/api/timetable?version=R1')).json;
    const r2 = (await req('GET', '/api/timetable?version=R2')).json;
    check('A3 两版运行图均为数百趟且车次集合稳定', r1.count >= 500 && r2.count === r1.count, `R1=${r1.count} R2=${r2.count}`);
    const heroR1 = r1.trains.find((t) => t.trackId === '03G');
    const heroR2 = r2.trains.find((t) => t.trainNo === heroR1.trainNo);
    check('A4 换版主角车次跨版稳定且 R2 改走南场 21G', heroR1?.trainNo && heroR2.trackId === '21G' && heroR2.arrMin === heroR1.arrMin + 12,
      `${heroR1.trainNo} R1=${heroR1.trackId}@${heroR1.arrMin} -> R2=${heroR2.trackId}@${heroR2.arrMin}`);
    const state0 = (await req('GET', '/api/state')).json.state;
    check('A5 种子工况：08G/09G 闭锁、北额 0、南额 180',
      !!state0.locks['08G'] && !!state0.locks['09G'] &&
      state0.throats.find((t) => t.id === 'TH-N').remainingQuota === 0 &&
      state0.throats.find((t) => t.id === 'TH-S').remainingQuota === 180,
      `rev=${state0.revision}`);

    // B. 换版出单 + 冻结
    const northTrain = r1.trains.find((t) => t.trackId === '01G');
    const o1Resp = await req('POST', '/api/allocate', {
      trainNo: heroR1.trainNo, version: 'R1', targetTrackId: '21G',
      expectedStateRevision: state0.revision,
    });
    const O1 = o1Resp.json.order;
    check('B1 R1 调配南场 21G 批准并出单', o1Resp.status === 201 && O1?.decision === 'APPROVED' && O1.orderNo,
      `${O1?.orderNo} ${O1?.decision} rev=${O1?.audit.stateRevision}`);
    check('B2 单据记录版本/原图股道/变更标记', O1.version === 'R1' && O1.diagramTrackId === '03G' && O1.targetTrackId === '21G' && O1.changed === true);

    const o2Resp = await req('POST', '/api/allocate', {
      trainNo: heroR1.trainNo, version: 'R2', targetTrackId: '18G',
      expectedStateRevision: state0.revision,
    });
    const O2 = o2Resp.json.order;
    check('B3 同一车次随 R2 修订另出新调配单', o2Resp.status === 201 && O2?.decision === 'APPROVED' && O2.id !== O1.id && O2.version === 'R2' && O2.diagramTrackId === '21G',
      `${O2?.orderNo}（R2 现图已在 21G）-> 18G`);

    const snapO1 = JSON.stringify(O1);
    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      const m = await req(method, `/api/orders/${O1.id}`, { decision: 'HACKED' });
      check(`B4 ${method} 历史单 ${O1.id} 被拒（405 ORDER_FROZEN）`, m.status === 405 && m.json.error === 'ORDER_FROZEN', m.json?.message ?? '');
    }
    const postCollection = await req('POST', '/api/orders', { foo: 1 });
    check('B5 直接 POST /api/orders 同样 405', postCollection.status === 405 && postCollection.json.error === 'ORDER_FROZEN');
    const o1Again = (await req('GET', `/api/orders/${O1.id}`)).json.order;
    check('B6 历史单重读与创建时分毫未变', JSON.stringify(o1Again) === snapO1, `orderNo=${o1Again.orderNo} decision=${o1Again.decision}`);
    const list = (await req('GET', '/api/orders')).json.orders;
    check('B7 台账包含两张不同版本单据且均 frozen', list.length >= 2 && list.every((o) => o.frozen === true), `orders=${list.length}`);

    // C. 滞后快照错读
    await req('POST', '/api/admin/state', { throatQuota: { 'TH-N': 60 } });
    const snapState = (await req('GET', '/api/state')).json.state;
    check('C1 仿真：北咽喉临时恢复 60 额度（客户端据此快照）', snapState.throats.find((t) => t.id === 'TH-N').remainingQuota === 60, `rev=${snapState.revision}`);
    await req('POST', '/api/admin/state', {
      locks: { '05G': '05G 突发联锁施工闭锁（滞后快照测试）' },
      throatQuota: { 'TH-N': 0 },
    });
    const liveState = (await req('GET', '/api/state')).json.state;
    check('C2 服务端实时工况已变为 05G 闭锁 + 北额 0', !!liveState.locks['05G'] && liveState.revision > snapState.revision, `rev=${liveState.revision}`);
    const staleResp = await req('POST', '/api/allocate', {
      trainNo: northTrain.trainNo, version: 'R1', targetTrackId: '05G',
      expectedStateRevision: snapState.revision, // 客户端持有的是旧修订号
      clientSnapshot: { revision: snapState.revision, locked: false, remainingQuota: 60, approve: true },
    });
    const O3 = staleResp.json.order;
    check('C3 滞后快照申请被服务端按实时工况拒批', staleResp.status === 201 && O3?.decision === 'REJECTED',
      `codes=${O3?.rejectCodes?.join(',')}`);
    check('C4 拒批同时命中联锁闭锁与额度归零，且审计修订号为最新',
      O3?.rejectCodes.includes('INTERLOCK_LOCK') && O3?.rejectCodes.includes('THROAT_QUOTA') &&
      O3.audit.stateRevision === liveState.revision && O3.audit.staleSnapshot === true &&
      O3.audit.clientAuditTrusted === false,
      `auditRev=${O3?.audit.stateRevision} stale=${O3?.audit.staleSnapshot}`);

    // D. 联锁闭锁挡单（重置回种子后，默认 08G 闭锁）
    await req('POST', '/api/admin/reset', {});
    const afterReset = (await req('GET', '/api/state')).json.state;
    const lockResp = await req('POST', '/api/allocate', {
      trainNo: r1.trains.find((t) => t.trackId === '02G').trainNo,
      version: 'R1', targetTrackId: '08G',
      expectedStateRevision: afterReset.revision,
    });
    const O4 = lockResp.json.order;
    const lockCheck = O4?.checks?.find((c) => c.code === 'INTERLOCK_LOCK');
    check('D1 对 08G（施工闭锁）调配立刻拒批', O4?.decision === 'REJECTED' && O4.rejectCodes.includes('INTERLOCK_LOCK'),
      `${O4?.orderNo} codes=${O4?.rejectCodes?.join(',')}`);
    check('D2 闭锁审核明细携带原因与来源', !!lockCheck?.detail?.reason?.includes('闭锁') && lockCheck.detail.locked === true, lockCheck?.detail?.reason ?? '');

    // E. 咽喉额归零（01G 未闭锁，仅额度闸门失败）
    const quotaResp = await req('POST', '/api/allocate', {
      trainNo: northTrain.trainNo, version: 'R1', targetTrackId: '01G',
      expectedStateRevision: afterReset.revision,
    });
    const O5 = quotaResp.json.order;
    check('E1 北咽喉额度 0 时对 01G 调配拒批且仅额度闸门',
      O5?.decision === 'REJECTED' && O5.rejectCodes.includes('THROAT_QUOTA') && !O5.rejectCodes.includes('INTERLOCK_LOCK'),
      `codes=${O5?.rejectCodes?.join(',')} remaining=${O5?.checks?.find((c) => c.code === 'THROAT_QUOTA')?.detail?.remainingQuota}`);

    // F. 南场畅通放行；南额归零挡单
    const southOk = await req('POST', '/api/allocate', {
      trainNo: northTrain.trainNo, version: 'R1', targetTrackId: '22G',
      expectedStateRevision: afterReset.revision,
    });
    const O6 = southOk.json.order;
    check('F1 旁侧南场 22G 畅通且余量宽裕，照旧放行', O6?.decision === 'APPROVED' && O6.checks.every((c) => c.passed),
      `${O6?.orderNo} -> 22G remaining=${O6?.checks?.[1]?.detail?.remainingQuota}`);
    await req('POST', '/api/admin/state', { throatQuota: { 'TH-S': 0 } });
    const southBlock = await req('POST', '/api/allocate', {
      trainNo: northTrain.trainNo, version: 'R1', targetTrackId: '17G',
    });
    const O7 = southBlock.json.order;
    check('F2 南咽喉额度归零后南场股道同样拒批', O7?.decision === 'REJECTED' && O7.rejectCodes.includes('THROAT_QUOTA'), `codes=${O7?.rejectCodes?.join(',')}`);
    await req('POST', '/api/admin/reset', {});

    // G. 非法请求
    const g1 = await req('POST', '/api/allocate', { trainNo: 'X', version: 'R9', targetTrackId: '17G' });
    check('G1 未知版本 400 UNKNOWN_VERSION', g1.status === 400 && g1.json.error === 'UNKNOWN_VERSION');
    const g2 = await req('POST', '/api/allocate', { trainNo: 'G9999', version: 'R1', targetTrackId: '17G' });
    check('G2 车次不在该版本（滞后快照错读旧图）404 TRAIN_NOT_IN_VERSION', g2.status === 404 && g2.json.error === 'TRAIN_NOT_IN_VERSION');
    const g3 = await req('POST', '/api/allocate', { trainNo: northTrain.trainNo, version: 'R1', targetTrackId: '99G' });
    check('G3 未知股道 400 UNKNOWN_TRACK', g3.status === 400 && g3.json.error === 'UNKNOWN_TRACK');
    const g4 = await req('POST', '/api/allocate', { version: 'R1', targetTrackId: '17G' });
    check('G4 缺车次 400 BAD_REQUEST', g4.status === 400 && g4.json.error === 'BAD_REQUEST');

    // H. 全部工况操作后，早期历史单仍分毫未变
    const o1Final = (await req('GET', `/api/orders/${O1.id}`)).json.order;
    const o2Final = (await req('GET', `/api/orders/${O2.id}`)).json.order;
    check('H1 经历换版/快照/闭锁/额度全部场景后 O1/O2 历史单冻结不变',
      JSON.stringify(o1Final) === snapO1 && JSON.stringify(o2Final) === JSON.stringify(O2),
      `台账总数=${(await req('GET', '/api/orders')).json.orders.length}`);

    const reportDir = path.join(root, 'reports');
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'api-verification.json'), JSON.stringify({
      generatedAt: new Date().toISOString(), port: PORT, total: results.length,
      passed: results.filter((r) => r.pass).length, failures, results,
    }, null, 2));
    console.log(`\nAPI 验收：${results.length - failures}/${results.length} 通过；报告 reports/api-verification.json`);
  } finally {
    srv.proc.kill('SIGTERM');
    await sleep(200);
  }
  if (failures > 0) process.exit(1);
}

main().catch((err) => { console.error('verify-api 执行异常：', err); process.exit(1); });
