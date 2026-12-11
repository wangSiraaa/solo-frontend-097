import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { computeGanttLayout, buildTicks, fmtMin } from '../web/gantt/engine.js';
import { buildStationModel } from '../server/model.js';

const model = buildStationModel({ seed: 20261211 });
const tracks = model.tracks;
const trains = model.timetable.get('R1');

describe('甘特几何防撞不变量', () => {
  for (const width of [240, 320, 360, 390, 480, 768, 1024, 1366, 1920, 2560, 3840, 5120, 7680]) {
    test(`宽度 ${width}px：任意两块不叠盖且不越界`, () => {
      const plan = computeGanttLayout({ width, tracks, trains });
      assert.equal(plan.blocks.length, trains.length);
      assert.equal(plan.rows.length, tracks.length);
      assert.equal(plan.overlapPairs, 0, `重叠样例：${JSON.stringify(plan.overlapSamples.slice(0, 3))}`);
      assert.equal(plan.outOfBounds, 0);
      for (const b of plan.blocks) {
        assert.ok(b.x >= -1e-6, `x 负越界 ${b.key}`);
        assert.ok(b.x + b.w <= width + 1e-6, `右越界 ${b.key} x=${b.x} w=${b.w}`);
        assert.ok(b.h > 0 && b.w > 0);
      }
      for (const r of plan.rows) assert.ok(r.height >= 29); // padTop + 1 lane*22 + padBottom
    });
  }

  test('确定性：同输入两次布局逐块一致', () => {
    const a = computeGanttLayout({ width: 1280, tracks, trains });
    const b = computeGanttLayout({ width: 1280, tracks, trains });
    assert.deepEqual(a.blocks, b.blocks);
    assert.deepEqual(a.rows, b.rows);
  });

  test('极端密插：同一股道 40 趟分钟级密车在 200px 槽宽下靠泳道堆叠且零叠压', () => {
    const denseTracks = [{ id: 'D1' }];
    const dense = [];
    for (let i = 0; i < 40; i++) {
      dense.push({ trainNo: `G${2000 + i}`, kind: 'G', trackId: 'D1', arrMin: 600 + i, depMin: 601 + i });
    }
    const plan = computeGanttLayout({ width: 200, tracks: denseTracks, trains: dense });
    assert.equal(plan.overlapPairs, 0);
    assert.ok(plan.maxLanes >= 4, `应发生多泳道撑高，实际 maxLanes=${plan.maxLanes}`);
    const row = plan.rowByTrack.get('D1');
    assert.equal(row.lanes, plan.maxLanes);
    assert.equal(row.height, 5 + plan.maxLanes * 22 + 7); // padTop + 泳道节距 + padBottom
    assert.ok(row.height > plan.maxLanes * 20, '行高随泳道数撑高');
    // 显式两两复核（含垂直方向）
    const bs = plan.blocks;
    for (let i = 0; i < bs.length; i++) for (let j = i + 1; j < bs.length; j++) {
      const a = bs[i], b = bs[j];
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      assert.ok(!(ox > 0.5 && oy > 0.5), `${a.key} 与 ${b.key} 叠盖`);
    }
  });

  test('刻度步长随宽度自适应且标签不溢出', () => {
    const narrow = buildTicks(300);
    const wide = buildTicks(5000);
    assert.ok(narrow.stepMin >= wide.stepMin || narrow.ticks.length <= wide.ticks.length);
    assert.ok(narrow.ticks.length >= 3);
    assert.equal(fmtMin(0), '00:00');
    assert.equal(fmtMin(1440), '00:00'); // 归一化
  });
});
