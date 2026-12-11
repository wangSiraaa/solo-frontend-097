/**
 * 测算流批量几何的 Node 基准 + 全宽度防撞不变量：
 *  - 对 32 股道 / 895 趟真实规模运行 computeGanttLayout
 *  - 遍历超宽墙→手机竖屏宽度，断言 overlapPairs=0、outOfBounds=0
 *  - 输出各宽度 P50/P90/P99，P90 必须 < 20ms（纯几何部分）
 * 报告写入 reports/layout-bench.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStationModel } from '../server/model.js';
import { computeGanttLayout } from '../web/gantt/engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const model = buildStationModel({ seed: 20261211 });
const tracks = model.tracks;
const trains = model.timetable.get('R1');

const WIDTHS = [320, 360, 390, 480, 768, 1024, 1366, 1440, 1920, 2560, 3840, 5120, 7680];
const ITER = 160;

function pct(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

console.log('=== 排布几何基准（32 股道 / 895 车次，每宽度 %d 次）===', ITER);
const rows = [];
let invariantFail = 0;
let worstP90 = 0;

for (const width of WIDTHS) {
  // 不变量先跑一次
  const plan = computeGanttLayout({ width, tracks, trains });
  const totalHeight = plan.rows.reduce((s, r) => s + r.height, 0) + 40;
  const invariantOk = plan.overlapPairs === 0 && plan.outOfBounds === 0 &&
    plan.blocks.length === trains.length && plan.rows.length === tracks.length;
  if (!invariantOk) {
    invariantFail += 1;
    console.log(`FAIL  width=${width} overlaps=${plan.overlapPairs} oob=${plan.outOfBounds} blocks=${plan.blocks.length}`);
  }

  // 预热
  for (let i = 0; i < 12; i++) computeGanttLayout({ width, tracks, trains });
  const samples = [];
  for (let i = 0; i < ITER; i++) {
    const t0 = performance.now();
    computeGanttLayout({ width, tracks, trains });
    samples.push(performance.now() - t0);
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  const p50 = pct(sorted, 50);
  const p90 = pct(sorted, 90);
  const p99 = pct(sorted, 99);
  worstP90 = Math.max(worstP90, p90);
  rows.push({ width, p50Ms: Number(p50.toFixed(3)), p90Ms: Number(p90.toFixed(3)), p99Ms: Number(p99.toFixed(3)),
    maxLanes: plan.maxLanes, totalCanvasHeightPx: totalHeight, overlapPairs: plan.overlapPairs, outOfBounds: plan.outOfBounds });
  console.log(
    `${String(width).padStart(5)}px  P50=${p50.toFixed(2).padStart(6)}ms  P90=${p90.toFixed(2).padStart(6)}ms  ` +
    `P99=${p99.toFixed(2).padStart(6)}ms  maxLanes=${String(plan.maxLanes).padStart(2)}  墙高≈${totalHeight}px  叠压=${plan.overlapPairs}`
  );
}

const budgetOk = worstP90 < 20;
console.log(`\n全宽度防撞不变量：${invariantFail === 0 ? '全部通过（零叠压 / 零越界）' : `${invariantFail} 个宽度失败`}`);
console.log(`纯几何最差 P90 = ${worstP90.toFixed(3)}ms（预算 20ms）：${budgetOk ? 'PASS' : 'FAIL'}`);

fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
fs.writeFileSync(path.join(root, 'reports', 'layout-bench.json'), JSON.stringify({
  generatedAt: new Date().toISOString(), trains: trains.length, tracks: tracks.length,
  iterations: ITER, worstP90Ms: Number(worstP90.toFixed(3)), budgetMs: 20, budgetOk,
  invariantAllPass: invariantFail === 0, rows,
}, null, 2));

if (invariantFail > 0 || !budgetOk) process.exit(1);
console.log('几何基准与不变量全部通过，报告 reports/layout-bench.json');
