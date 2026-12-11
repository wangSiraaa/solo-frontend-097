/**
 * 真机浏览器验收（Playwright + Chromium），对应验收三项中的：
 *  1) 旧版 /legacy.html 重现死像素列宽 + 交叉读写 => 横滚 + 色块互压 + 跳变
 *  2) 现代改版：8 个屏幕连切（拼接大屏→站台竖屏），每屏零叠压 / 零横向溢出；
 *     8 连切 + GC 后堆增 <= 12MB；真实切屏重排样本 P90 < 20ms；引擎包 <= 123KB
 *  3) UI 点选车次 → 选南场股道 → 提交批准并即时移块；再对闭锁股道提交看到拒批闭环；
 *     运行图版本切换无异常；控制台无错误。
 * 报告：reports/browser-verification.json + 截图 reports/*.png
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBrowserLibraries, ensureCjkFonts } from './ensure-browser-libs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.BROWSER_VERIFY_PORT ?? 3211);
const BASE = `http://127.0.0.1:${PORT}`;
const REPORT_DIR = path.join(root, 'reports');
fs.mkdirSync(REPORT_DIR, { recursive: true });

const results = [];
let failures = 0;
function check(name, cond, detail = '') {
  results.push({ name, pass: !!cond, detail: String(detail) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures += 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 页面内量测函数（必须自包含，Playwright 会序列化） */
function measureModern() {
  const wall = window.__ganttWall;
  const health = wall ? wall.getHealth() : null;
  const scroll = document.querySelector('.wg-scroll');
  let domOverlapPairs = 0;
  let zeroSizeBlocks = 0;
  const overlapSamples = [];
  const rows = [...document.querySelectorAll('.wg-track-row')];
  for (const row of rows) {
    const rects = [...row.querySelectorAll('.wg-block')].map((b) => {
      const r = b.getBoundingClientRect();
      if (r.width < 2 || r.height < 10) zeroSizeBlocks += 1;
      return { no: b.dataset.trainNo, x: r.left, y: r.top, w: r.width, h: r.height };
    });
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ox > 0.5 && oy > 0.5) {
          domOverlapPairs += 1;
          if (overlapSamples.length < 6) overlapSamples.push(`${a.no}|${b.no}`);
        }
      }
    }
  }
  return {
    viewport: { w: window.innerWidth, h: window.innerHeight },
    health,
    domOverlapPairs,
    zeroSizeBlocks,
    overlapSamples,
    docOverflowX: document.documentElement.scrollWidth - window.innerWidth,
    bodyOverflowX: document.body.scrollWidth - window.innerWidth,
    scrollOverflowX: scroll ? scroll.scrollWidth - scroll.clientWidth : null,
    blockCount: document.querySelectorAll('.wg-block').length,
    trackRows: rows.length,
  };
}

const SWITCHES = [
  { w: 5120, h: 1440, name: '超宽拼接大屏 5120×1440' },
  { w: 3840, h: 1080, name: '超宽墙 3840×1080' },
  { w: 2560, h: 1080, name: '宽屏 2560×1080' },
  { w: 1920, h: 1080, name: '普通宽屏 1920×1080' },
  { w: 1440, h: 900, name: '笔记本 1440×900' },
  { w: 1024, h: 768, name: '横屏平板 1024×768' },
  { w: 768, h: 1024, name: '竖屏平板 768×1024' },
  { w: 390, h: 844, name: '站台竖屏 390×844' },
];
const SWEEP_WIDTHS = [360, 384, 420, 480, 560, 640, 720, 820, 900, 1024, 1100, 1280, 1366, 1440, 1536, 1680, 1800, 1920, 2100, 2300, 2560, 2880, 3200, 3840, 4500, 5120];

async function waitHealthy(page, prevSamplesLen) {
  await page.waitForFunction((prev) => {
    const w = window.__ganttWall;
    if (!w) return false;
    const h = w.getHealth();
    return h.overlapPairs === 0 && w.metrics.samples.length > prev;
  }, prevSamplesLen, { timeout: 8000 });
  await sleep(45);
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
  return { proc, getLog: () => log };
}

async function waitHealth(proc) {
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return; } catch { /* */ }
    if (proc.exitCode !== null) throw new Error(`服务退出 ${proc.exitCode}`);
    await sleep(150);
  }
  throw new Error('服务健康检查超时');
}

function p90(xs) {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)];
}

async function main() {
  const srv = startServer();
  let browser;
  const report = { generatedAt: new Date().toISOString(), port: PORT, phases: {} };
  try {
    await waitHealth(srv.proc);

    // 浏览器依赖库（无 root 时用户态解压前缀），并让 Playwright 的宿主校验继承
    const pw = await import('playwright');
    const exePath = pw.chromium.executablePath();
    const libPath = ensureBrowserLibraries(exePath);
    if (libPath) process.env.LD_LIBRARY_PATH = `${libPath}:${process.env.LD_LIBRARY_PATH || ''}`;
    ensureCjkFonts();

    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--expose-gc', '--enable-precise-memory-info', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    console.log('=== 真机浏览器验收（Chromium / Playwright）===');

    /* ---------- 阶段 0：首屏仅股道索引，引擎包未加载 ---------- */
    const mainContext = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
    const mainPage = await mainContext.newPage();
    const consoleErrors = [];
    mainPage.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    mainPage.on('pageerror', (e) => consoleErrors.push(`PAGEERROR: ${e.message}`));

    await mainPage.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await mainPage.waitForSelector('.track-chip', { timeout: 15000 });
    await sleep(300);
    const initial = await mainPage.evaluate(() => ({
      chips: document.querySelectorAll('.track-chip').length,
      engineLoaded: performance.getEntriesByType('resource').some((e) => e.name.includes('/gantt/engine.js')),
      ganttHidden: document.getElementById('ganttView').hidden,
      indexVisible: !document.getElementById('indexView').hidden,
      blocks: document.querySelectorAll('.wg-block').length,
    }));
    check('0-1 首屏渲染 32 个股道索引卡片', initial.chips === 32, `chips=${initial.chips}`);
    check('0-2 首屏未加载甘特引擎包', initial.engineLoaded === false);
    check('0-3 首屏甘特视图隐藏且无车次块', initial.ganttHidden === true && initial.blocks === 0 && initial.indexVisible === true);
    await mainPage.screenshot({ path: path.join(REPORT_DIR, 'index-track-index.png'), fullPage: true });
    report.phases.initial = initial;

    /* ---------- 阶段 1：旧版缺陷复现（独立上下文，测完关闭以隔离堆） ---------- */
    const legacyContext = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const legacyPage = await legacyContext.newPage();
    const legacyErrors = [];
    legacyPage.on('pageerror', (e) => legacyErrors.push(e.message));
    await legacyPage.goto(`${BASE}/legacy.html`, { waitUntil: 'networkidle' });
    await legacyPage.waitForFunction('window.__legacyReady === true', null, { timeout: 15000 });
    await sleep(400);
    const legacyBase = await legacyPage.evaluate(() => window.__legacy.measure());
    await legacyPage.screenshot({ path: path.join(REPORT_DIR, 'legacy-wide-1366.png') });

    await legacyPage.setViewportSize({ width: 390, height: 844 });
    await sleep(450); // 让 resize/RO 多监听风暴先跑
    const legacyPortrait = await legacyPage.evaluate(async () => await window.__legacy.reproduce('portrait'));
    await sleep(200);
    await legacyPage.screenshot({ path: path.join(REPORT_DIR, 'legacy-portrait-390.png') });

    await legacyPage.setViewportSize({ width: 1920, height: 1080 });
    await sleep(300);
    await legacyPage.evaluate(async () => await window.__legacy.reproduce('wide'));
    await sleep(150);
    await legacyPage.screenshot({ path: path.join(REPORT_DIR, 'legacy-wide-recovered.png') });
    const legacyWide = await legacyPage.evaluate(() => window.__legacy.measure());

    check('1-1 旧版死像素舞台在宽屏即横向溢出（8640px 时间列）',
      legacyBase.overflow.overflowX > 1000,
      `overflowX=${legacyBase.overflow.overflowX} scrollWidth=${legacyBase.overflow.scrollWidth}`);
    check('1-2 切竖屏+交叉重算后相邻车次色块大面积互压',
      legacyPortrait.overlaps.pairs >= 200 && legacyPortrait.overlaps.rowsWithOverlap >= 8,
      `互压对=${legacyPortrait.overlaps.pairs} 涉及行=${legacyPortrait.overlaps.rowsWithOverlap}`);
    check('1-3 旧版调度风暴产生多轮强算与位置跳变',
      legacyPortrait.stats.buggyPasses >= 8 && legacyPortrait.stats.forcedReflows >= 500 &&
      (legacyPortrait.stats.jitterSignatures >= 2 || legacyPortrait.stats.maxJitterDeltaPx > 5),
      `passes=${legacyPortrait.stats.buggyPasses} reflows=${legacyPortrait.stats.forcedReflows} ` +
      `signatures=${legacyPortrait.stats.jitterSignatures} maxJump=${legacyPortrait.stats.maxJitterDeltaPx}px`);
    check('1-4 旧版竖屏横向滚动条溢出同样存在', legacyPortrait.overflow.overflowX > 1000, `overflowX=${legacyPortrait.overflow.overflowX}`);
    check('1-5 旧版页面无未捕获异常', legacyErrors.length === 0, legacyErrors.join('; ') || '无');
    report.phases.legacy = {
      baseline: { overflowX: legacyBase.overflow.overflowX, overlapPairs: legacyBase.overlaps.pairs },
      portrait: { overflowX: legacyPortrait.overflow.overflowX, overlapPairs: legacyPortrait.overlaps.pairs,
        rowsWithOverlap: legacyPortrait.overlaps.rowsWithOverlap, buggyPasses: legacyPortrait.stats.buggyPasses,
        forcedReflows: legacyPortrait.stats.forcedReflows, jitterSignatures: legacyPortrait.stats.jitterSignatures,
        maxJitterDeltaPx: legacyPortrait.stats.maxJitterDeltaPx },
      recoveredWide: { overflowX: legacyWide.overflow.overflowX, overlapPairs: legacyWide.overlaps.pairs },
    };
    await legacyContext.close(); // 隔离旧页堆，保证八连切堆增只统计现代墙

    /* ---------- 阶段 2：打开现代甘特，校验异步引擎包体积 ---------- */
    await mainPage.click('#openGanttBtn');
    await mainPage.waitForFunction(() => window.__ganttWall && document.querySelectorAll('.wg-block').length >= 800, null, { timeout: 20000 });
    await mainPage.waitForFunction(() => window.__ganttWall.getHealth().overlapPairs === 0, null, { timeout: 10000 });
    await sleep(300);
    const engineResources = await mainPage.evaluate(() =>
      performance.getEntriesByType('resource').filter((e) => e.name.includes('/gantt/engine.js'))
        .map((e) => ({ name: e.name.split('/').pop(), decodedBodySize: e.decodedBodySize, transferSize: e.transferSize, durationMs: Number(e.duration.toFixed(2)) })));
    const engineBytes = fs.statSync(path.join(root, 'web/gantt/engine.js')).size;
    check('2-1 异步排布引擎包封顶 123KB（文件字节）', engineBytes <= 123 * 1024, `${(engineBytes / 1024).toFixed(2)} KiB / 123 KiB`);
    check('2-2 浏览器实际加载到 engine.js 且解码体积达标', engineResources.length === 1 && engineResources[0].decodedBodySize <= 123 * 1024,
      JSON.stringify(engineResources));
    const openHealth = await mainPage.evaluate(measureModern);
    check('2-3 首帧现代墙零叠压、零横向溢出、895 块均真实渲染',
      openHealth.domOverlapPairs === 0 && openHealth.health.overlapPairs === 0 &&
      openHealth.scrollOverflowX === 0 && openHealth.blockCount === 895 && openHealth.zeroSizeBlocks === 0,
      `domOverlap=${openHealth.domOverlapPairs} geomOverlap=${openHealth.health.overlapPairs} scrollX=${openHealth.scrollOverflowX} blocks=${openHealth.blockCount} zeroSize=${openHealth.zeroSizeBlocks}`);
    report.phases.engine = { engineBytes, engineResources, engineLoadMs: await mainPage.evaluate(() => window.__engineLoadMs ?? null) };

    /* ---------- 阶段 3：八连切 + 堆增 ---------- */
    const cdp = await mainContext.newCDPSession(mainPage);
    const gcHeap = async () => {
      await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      await sleep(120);
      await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      return mainPage.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : null));
    };
    const heap0 = await gcHeap();
    const sampleStart = await mainPage.evaluate(() => window.__ganttWall.metrics.samples.length);
    const switchMetrics = [];
    for (const sw of SWITCHES) {
      const before = await mainPage.evaluate(() => window.__ganttWall.metrics.samples.length);
      await mainPage.setViewportSize({ width: sw.w, height: sw.h });
      await waitHealthy(mainPage, before);
      const m = await mainPage.evaluate(measureModern);
      switchMetrics.push({ name: sw.name, ...m });
      check(`3-${switchMetrics.length} ${sw.name}：零叠压/零横溢/块可见`,
        m.domOverlapPairs === 0 && m.health.overlapPairs === 0 && m.zeroSizeBlocks === 0 &&
        m.docOverflowX <= 1 && (m.scrollOverflowX ?? 0) <= 1 && m.health.outOfBounds === 0,
        `DOM叠压=${m.domOverlapPairs} 几何叠压=${m.health.overlapPairs} 零尺寸块=${m.zeroSizeBlocks} docX=${m.docOverflowX} scrollX=${m.scrollOverflowX} maxLanes=${m.health.maxLanes} 重排=${m.health.lastReflowMs}ms`);
      if (sw.w === 390) await mainPage.screenshot({ path: path.join(REPORT_DIR, 'modern-portrait-390.png') });
      if (sw.w === 5120) await mainPage.screenshot({ path: path.join(REPORT_DIR, 'modern-wall-5120.png') });
    }
    // 静止稳定性：宽度不变，跨 300ms 两次采样前 60 个块的视口坐标，
    // 用于证明单帧批量排布没有交叉读写反馈循环、切屏 settle 后累计偏移为 0
    const stable = await mainPage.evaluate(async () => {
      const snap = () => [...document.querySelectorAll('.wg-block')].slice(0, 60).map((b) => {
        const r = b.getBoundingClientRect();
        return [Math.round(r.left * 100) / 100, Math.round(r.top * 100) / 100];
      });
      const a = snap();
      const relayoutsAtStart = window.__ganttWall.metrics.relayouts;
      await new Promise((r) => setTimeout(r, 320));
      const b = snap();
      let maxDrift = 0;
      for (let i = 0; i < a.length; i++) {
        maxDrift = Math.max(maxDrift, Math.abs(a[i][0] - b[i][0]), Math.abs(a[i][1] - b[i][1]));
      }
      return { maxDriftPx: Number(maxDrift.toFixed(3)), relayoutsAtStart, relayoutsAtEnd: window.__ganttWall.metrics.relayouts };
    });
    check('3-9 同宽静止 320ms 色块坐标零漂移且无额外重排（无布局反馈循环）',
      stable.maxDriftPx < 0.5 && stable.relayoutsAtEnd === stable.relayoutsAtStart,
      `maxDrift=${stable.maxDriftPx}px relayouts=${stable.relayoutsAtStart}->${stable.relayoutsAtEnd}`);
    const heap1 = await gcHeap();
    const heapGrowthMB = heap0 != null && heap1 != null ? (heap1 - heap0) / 1024 / 1024 : null;
    check('3-10 八连切并回收后堆增 <= 12MB', heapGrowthMB != null && heapGrowthMB <= 12,
      `heap0=${(heap0 / 1048576).toFixed(2)}MB heap1=${(heap1 / 1048576).toFixed(2)}MB 增长=${heapGrowthMB?.toFixed(2)}MB`);
    report.phases.switches = switchMetrics;
    report.phases.heap = { heap0Bytes: heap0, heap1Bytes: heap1, growthMB: heapGrowthMB };

    /* ---------- 阶段 4：宽度扫描收集真实切屏重排 P90 ---------- */
    const sweepSamples = [];
    for (const w of SWEEP_WIDTHS) {
      const before = await mainPage.evaluate(() => window.__ganttWall.metrics.samples.length);
      await mainPage.setViewportSize({ width: w, height: 900 });
      await waitHealthy(mainPage, before);
    }
    const allSamples = await mainPage.evaluate(() => window.__ganttWall.metrics.samples.map((s) => s.ms));
    const switchSamplesMs = allSamples.slice(sampleStart);
    const p90Ms = p90(switchSamplesMs);
    const maxMs = Math.max(...switchSamplesMs);
    check('4-1 真实切屏重排样本数 >= 34（8 连切 + 26 扫描）', switchSamplesMs.length >= 34, `samples=${switchSamplesMs.length}`);
    check('4-2 切屏重排时延 P90 < 20ms（含 DOM 批量写）', p90Ms < 20, `P90=${p90Ms.toFixed(3)}ms max=${maxMs.toFixed(3)}ms n=${switchSamplesMs.length}`);
    // 扫描终点再做一次全量防撞
    const sweepEnd = await mainPage.evaluate(measureModern);
    check('4-3 宽度扫描终点 5120px 仍零叠压零横溢', sweepEnd.domOverlapPairs === 0 && sweepEnd.scrollOverflowX === 0,
      `overlap=${sweepEnd.domOverlapPairs} scrollX=${sweepEnd.scrollOverflowX}`);
    report.phases.reflow = { sampleCount: switchSamplesMs.length, p90Ms: Number(p90Ms.toFixed(3)), maxMs: Number(maxMs.toFixed(3)), samplesMs: switchSamplesMs.map((x) => Number(x.toFixed(3))) };

    /* ---------- 阶段 5：UI 点选调单闭环 ---------- */
    await mainPage.setViewportSize({ width: 1920, height: 1080 });
    await waitHealthy(mainPage, await mainPage.evaluate(() => window.__ganttWall.metrics.samples.length));
    await mainPage.waitForTimeout(200);
    await mainPage.screenshot({ path: path.join(REPORT_DIR, 'modern-1920.png') });

    // 5a 快乐路径：点 01G 第一趟车 -> 选 22G -> 提交批准
    const picked = await mainPage.evaluate(() => {
      const b = document.querySelector('.wg-block[data-track-id="01G"]');
      const no = b.dataset.trainNo;
      b.click();
      return no;
    });
    await mainPage.waitForSelector('#trackPicker .track-option', { timeout: 5000 });
    await mainPage.waitForFunction(() => document.querySelector('#allocBody .train-no-badge')?.textContent?.trim()?.length > 0);
    await mainPage.click('.track-option[data-target="22G"]');
    await mainPage.waitForFunction(() => document.querySelector('#auditPreview')?.textContent?.includes('剩余 180'));
    await mainPage.click('#submitAllocBtn');
    await mainPage.waitForSelector('.result-box.approved', { timeout: 10000 });
    const approveText = await mainPage.evaluate(() => document.querySelector('.result-box.approved')?.textContent || '');
    const movedTrack = await mainPage.evaluate((no) => document.querySelector(`.wg-block[data-train-no="${no}"]`)?.dataset.trackId || null, picked);
    const orderCountAfter = await mainPage.textContent('#orderCount');
    check('5-1 UI 点选车次并提交南场 22G => 批准单', /调配批准/.test(approveText) && /PD20261211-/.test(approveText), approveText.replace(/\s+/g, ' ').slice(0, 160));
    check('5-2 批准后色条即时移到 22G 并带已调配标记', movedTrack === '22G', `train=${picked} nowTrack=${movedTrack}`);
    check('5-3 台账角标计数更新', Number(orderCountAfter.trim()) >= 1, `orderCount=${orderCountAfter.trim()}`);
    await mainPage.click('#ordersBtn');
    await mainPage.waitForSelector('.order-card', { timeout: 5000 });
    const drawerCards = await mainPage.evaluate(() => [...document.querySelectorAll('.order-card')].map((c) => c.className));
    check('5-4 台账抽屉展示冻结批准单', drawerCards.some((c) => c.includes('decision-APPROVED') && c.includes('order-card')), `cards=${drawerCards.length}`);
    await mainPage.screenshot({ path: path.join(REPORT_DIR, 'modern-alloc-approved.png') });
    await mainPage.click('#closeDrawerBtn');

    // 5b 拒批闭环：选 01G 另一趟 -> 目标 08G（种子闭锁 + 北额 0）
    const picked2 = await mainPage.evaluate((firstNo) => {
      const blocks = [...document.querySelectorAll('.wg-block[data-track-id="01G"]')];
      const b = blocks.find((x) => x.dataset.trainNo !== firstNo) || blocks[0];
      const no = b.dataset.trainNo;
      b.click();
      return no;
    }, picked);
    await mainPage.waitForTimeout(150);
    await mainPage.click('.track-option[data-target="08G"]');
    await mainPage.click('#submitAllocBtn');
    await mainPage.waitForSelector('.result-box.rejected', { timeout: 10000 });
    const rejectText = await mainPage.evaluate(() => document.querySelector('.result-box.rejected')?.textContent || '');
    check('5-5 UI 对闭锁股道 08G 提交 => 服务端拒批并展示闸门代码',
      /立刻拒批/.test(rejectText) && /INTERLOCK_LOCK/.test(rejectText), rejectText.replace(/\s+/g, ' ').slice(0, 200));
    const stillOnNorth = await mainPage.evaluate((no) => document.querySelector(`.wg-block[data-train-no="${no}"]`)?.dataset.trackId || null, picked2);
    check('5-6 拒批后色条留在原图股道、不做本地移动', stillOnNorth === '01G', `train=${picked2} track=${stillOnNorth}`);

    // 5c 运行图换版切换
    await mainPage.selectOption('#versionSelect', 'R1');
    await mainPage.waitForFunction(() => window.__ganttWall && document.querySelectorAll('.wg-block').length === 895, null, { timeout: 10000 });
    const r1Health = await mainPage.evaluate(measureModern);
    check('5-7 切换 R1 运行图后仍 895 块且零叠压零横溢', r1Health.domOverlapPairs === 0 && r1Health.scrollOverflowX === 0,
      `blocks=${r1Health.blockCount} overlap=${r1Health.domOverlapPairs}`);
    await mainPage.selectOption('#versionSelect', 'R2');
    await mainPage.waitForFunction(() => window.__ganttWall && document.querySelectorAll('.wg-block').length === 895);
    check('5-8 切回 R2 正常', true);

    // 5d 控制台错误
    await sleep(300);
    const realErrors = consoleErrors.filter((e) => !/ResizeObserver loop|favicon/i.test(e));
    check('5-9 现代页控制台无未捕获错误', realErrors.length === 0, realErrors.slice(0, 5).join(' | ') || '无');
    report.phases.ui = { picked, picked2, approveText: approveText.slice(0, 300), rejectText: rejectText.slice(0, 300), consoleErrors: realErrors };

    await mainPage.screenshot({ path: path.join(REPORT_DIR, 'modern-final.png') });
  } catch (err) {
    console.error('浏览器验收脚本异常：', err);
    report.fatal = String(err?.stack || err);
    failures += 1;
  } finally {
    report.total = results.length;
    report.passed = results.filter((r) => r.pass).length;
    report.failures = failures;
    report.results = results;
    fs.writeFileSync(path.join(REPORT_DIR, 'browser-verification.json'), JSON.stringify(report, null, 2));
    try { await browser?.close(); } catch { /* */ }
    srv.proc.kill('SIGTERM');
    await sleep(200);
    console.log(`\n浏览器验收：${report.passed}/${report.total} 通过；报告 reports/browser-verification.json；截图 reports/*.png`);
  }
  if (failures > 0) process.exit(1);
}

main();
