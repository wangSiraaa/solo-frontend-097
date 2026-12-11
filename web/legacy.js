/**
 * 旧版甘特墙 v0.9 —— 缺陷复现实现（故意保留三类老问题）：
 *  1) 时间刻度列宽写死 6px/分钟，全天固定 8640px 舞台 => 任何普通屏都横向溢出；
 *  2) resize / ResizeObserver 多监听 + rAF/setTimeout 交叉调度，逐块
 *     getBoundingClientRect 读、style 写，强制同步回流（layout thrash）；
 *  3) 切屏后的“弹性修正”仍用写死的 58px 最小块宽、每股道单泳道、无碰撞分配，
 *     窄宽下时间比例被压缩到 ~0.2px/分而块宽保底 58px => 同股道色条大面积互压；
 *     两次量宽来源（innerWidth-LABEL 与 viewport.clientWidth）交替使用 => 位置反复跳变。
 *
 * 仅供验收第一项对照复现，现代改版见 / 与 /gantt/engine.js。
 */
const PX_PER_MIN_FIXED = 6;
const DAY_MIN = 1440;
const FIXED_TIME_W = DAY_MIN * PX_PER_MIN_FIXED; // 8640
const LABEL_W = 86;
const MIN_BLOCK_W = 58; // 写死的“最小可点宽度”，没有泳道兜底

const viewport = document.getElementById('legacyViewport');
const axis = document.getElementById('legacyAxis');
const rowsRoot = document.getElementById('legacyRows');
const statsEl = document.getElementById('legacyStats');

const stats = {
  ready: false,
  fixedPasses: 0,
  buggyPasses: 0,
  scheduledStorms: 0,
  forcedReflows: 0,
  overlapPairs: 0,
  overlapRows: 0,
  overflowX: 0,
  scrollWidth: 0,
  clientWidth: 0,
  widthReadings: [],
  jitterSignatures: 0,
  maxJitterDeltaPx: 0,
  lastMode: 'fixed',
};
window.__legacyStats = stats;

const blockEls = new Map(); // trainNo -> element
let tracks = [];
let trains = [];
let passSeq = 0;
// 固定抽取前 12 趟（均在 01G）做跨轮坐标跳变采样
const jitterKeys = [];
const jitterSamples = [];

function fmt(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

async function boot() {
  const [tracksData, tt] = await Promise.all([
    fetch('/api/tracks').then((r) => r.json()),
    fetch('/api/timetable?version=R1').then((r) => r.json()),
  ]);
  tracks = tracksData.tracks;
  trains = tt.trains;
  jitterKeys.push(...trains.slice(0, 12).map((t) => t.trainNo));
  buildAxis();
  buildRows();
  fixedLayout();
  bindReproButtons();
  bindResizeStorm();
  stats.ready = true;
  window.__legacyReady = true;
  window.__legacy = {
    stats,
    reproduce,
    measure,
    fixedLayout,
    buggyPass: () => buggyResponsivePass('manual'),
  };
  setInterval(renderStatsBar, 250);
  renderStatsBar();
}

function buildAxis() {
  for (let m = 0; m <= DAY_MIN; m += 30) {
    const tick = document.createElement('div');
    tick.className = 'legacy-tick';
    tick.style.left = `${m * PX_PER_MIN_FIXED}px`;
    if (m === DAY_MIN) tick.style.transform = 'translateX(-100%)';
    const span = document.createElement('span');
    span.textContent = fmt(m);
    tick.appendChild(span);
    axis.appendChild(tick);
  }
}

function buildRows() {
  for (const track of tracks) {
    const row = document.createElement('div');
    row.className = 'legacy-row';
    row.dataset.trackId = track.id;
    const label = document.createElement('div');
    label.className = 'legacy-row-label';
    label.textContent = track.code;
    row.appendChild(label);
    const lane = document.createElement('div');
    lane.className = 'legacy-lane';
    lane.dataset.trackId = track.id;
    const list = trains.filter((t) => t.trackId === track.id).sort((a, b) => a.arrMin - b.arrMin);
    for (const tr of list) {
      const block = document.createElement('button');
      block.type = 'button';
      block.className = `legacy-block kind-${tr.kind}`;
      block.dataset.trainNo = tr.trainNo;
      block.textContent = tr.trainNo;
      block.title = `${tr.trainNo} ${tr.from}→${tr.to} ${fmt(tr.arrMin)}-${fmt(tr.depMin)} ${track.id}`;
      lane.appendChild(block);
      blockEls.set(tr.trainNo, block);
    }
    row.appendChild(lane);
    rowsRoot.appendChild(row);
  }
}

/** 旧版初始渲染：全部使用写死像素，单泳道。 */
function fixedLayout() {
  stats.fixedPasses += 1;
  for (const tr of trains) {
    const el = blockEls.get(tr.trainNo);
    if (!el) continue;
    // 交叉读写：每写一块前强读一次布局，制造同步回流
    void el.getBoundingClientRect();
    stats.forcedReflows += 1;
    const x = tr.arrMin * PX_PER_MIN_FIXED;
    const w = Math.max((tr.depMin - tr.arrMin) * PX_PER_MIN_FIXED, MIN_BLOCK_W);
    el.style.top = '3px';
    el.style.left = `${x}px`;
    el.style.width = `${w}px`;
  }
  measure();
  renderStatsBar();
}

/**
 * 切屏后的“弹性修正”（缺陷版）：
 * 用窗口宽 / 容器宽两种互相不一致的量取结果交替缩放，
 * 但块宽仍保底 58px、仍挤在同一泳道 —— 互压 + 跳变由此产生。
 */
function buggyResponsivePass(mode = 'resize') {
  stats.buggyPasses += 1;
  passSeq += 1;
  const clientW = viewport.clientWidth;
  const innerW = window.innerWidth;
  const reading = { pass: passSeq, mode, innerW, clientW, t: performance.now() };
  stats.widthReadings.push(reading);
  if (stats.widthReadings.length > 40) stats.widthReadings.shift();

  // 模拟老代码在滚动条出现/消失瞬态读到的两套宽度，交替采用
  const measured = passSeq % 2 === 0 ? innerW - LABEL_W : clientW;
  const scale = Math.max(0.05, measured / DAY_MIN);

  for (const tr of trains) {
    const el = blockEls.get(tr.trainNo);
    if (!el) continue;
    const rect = el.getBoundingClientRect(); // 读：强制回流
    stats.forcedReflows += 1;
    const x = tr.arrMin * scale;
    const w = Math.max((tr.depMin - tr.arrMin) * scale, MIN_BLOCK_W);
    el.style.left = `${x.toFixed(2)}px`;
    el.style.width = `${w.toFixed(2)}px`; // 写
  }

  // 记录固定样本在本轮的应用坐标，统计跨轮跳变
  const lefts = jitterKeys.map((no) => parseFloat(blockEls.get(no)?.style.left) || 0);
  jitterSamples.push({ pass: passSeq, lefts });
  if (jitterSamples.length > 24) jitterSamples.shift();
  stats.jitterSignatures = new Set(jitterSamples.map((s) => s.lefts.map((x) => x.toFixed(1)).join(','))).size;
  let maxD = 0;
  for (let i = 1; i < jitterSamples.length; i++) {
    for (let k = 0; k < jitterKeys.length; k++) {
      maxD = Math.max(maxD, Math.abs(jitterSamples[i].lefts[k] - jitterSamples[i - 1].lefts[k]));
    }
  }
  stats.maxJitterDeltaPx = Math.max(stats.maxJitterDeltaPx, Number(maxD.toFixed(1)));

  stats.lastMode = mode;
  measure();
  renderStatsBar();
}

/** 多监听 + 多调度的“布局风暴”：一次切屏触发若干轮交叉重算。 */
function scheduleStorm(reason) {
  stats.scheduledStorms += 1;
  // 老代码没有合并调度：rAF 与 setTimeout 各跑一串，互相叠加
  requestAnimationFrame(() => buggyResponsivePass(reason + ':raf1'));
  setTimeout(() => buggyResponsivePass(reason + ':to1'), 0);
  setTimeout(() => buggyResponsivePass(reason + ':to2'), 40);
  requestAnimationFrame(() => requestAnimationFrame(() => buggyResponsivePass(reason + ':raf2')));
  setTimeout(() => buggyResponsivePass(reason + ':to3'), 120);
}

function bindResizeStorm() {
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    scheduleStorm('window-resize');
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => scheduleStorm('window-resize-settle'), 180);
  });
  if ('ResizeObserver' in window) {
    const ro = new ResizeObserver(() => scheduleStorm('ro'));
    ro.observe(viewport);
  }
}

/** 验收/人工一键复现：在当前屏幕尺寸下连续 8 轮缺陷重算，结束后返回量测。 */
async function reproduce(mode = 'portrait') {
  stats.lastMode = mode;
  const delays = [0, 50, 110, 180, 260, 360, 480, 620];
  for (let i = 0; i < delays.length; i++) {
    await new Promise((r) => setTimeout(r, delays[i] - (delays[i - 1] ?? -50)));
    buggyResponsivePass(`${mode}:storm${i + 1}`);
  }
  await new Promise((r) => setTimeout(r, 120));
  return measure();
}

function measureOverlaps() {
  let pairs = 0;
  let rowsWithOverlap = 0;
  const perRow = [];
  for (const row of rowsRoot.querySelectorAll('.legacy-row')) {
    const rects = [];
    for (const b of row.querySelectorAll('.legacy-block')) {
      const r = b.getBoundingClientRect();
      rects.push({ no: b.dataset.trainNo, x: r.left, y: r.top, w: r.width, h: r.height });
    }
    let rowPairs = 0;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ox > 0.5 && oy > 0.5) rowPairs += 1;
      }
    }
    pairs += rowPairs;
    if (rowPairs > 0) rowsWithOverlap += 1;
    perRow.push({ trackId: row.dataset.trackId, pairs: rowPairs });
  }
  return { pairs, rowsWithOverlap, perRow };
}

function measure() {
  const ov = measureOverlaps();
  stats.overlapPairs = ov.pairs;
  stats.overlapRows = ov.rowsWithOverlap;
  stats.scrollWidth = viewport.scrollWidth;
  stats.clientWidth = viewport.clientWidth;
  stats.overflowX = viewport.scrollWidth - viewport.clientWidth;
  return {
    stats: { ...stats, widthReadings: stats.widthReadings.slice(-6) },
    overlaps: ov,
    overflow: { scrollWidth: stats.scrollWidth, clientWidth: stats.clientWidth, overflowX: stats.overflowX },
  };
}

function renderStatsBar() {
  statsEl.textContent =
    `重算轮次 ${stats.buggyPasses + stats.fixedPasses}｜强制回流 ${stats.forcedReflows}` +
    `｜互压对 ${stats.overlapPairs}（${stats.overlapRows} 行）｜横溢 ${stats.overflowX}px` +
    `｜跳变签名 ${stats.jitterSignatures}｜最大跳 ${stats.maxJitterDeltaPx}px`;
}

function bindReproButtons() {
  document.getElementById('reproPortrait').addEventListener('click', () => reproduce('portrait'));
  document.getElementById('reproWide').addEventListener('click', () => reproduce('wide'));
  document.getElementById('reproStorm').addEventListener('click', () => reproduce('storm'));
}

boot().catch((err) => {
  statsEl.textContent = `旧版页加载失败：${err.message}`;
  console.error(err);
});
