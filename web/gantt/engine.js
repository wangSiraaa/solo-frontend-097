/**
 * 股道时刻甘特 · 测算流排布引擎（异步加载的独立引擎包，零依赖）。
 *
 * 架构取舍（测算流）：
 *  - ResizeObserver 单帧回调统一量取“槽宽”（时间轴第二列 clientWidth），
 *    不在循环中交叉读写布局样式；
 *  - 一次批量 computeGanttLayout 算出全部泳道坐标，再一次性写 transform/width；
 *  - 同股道密插车次用区间贪心分配子泳道（lane packing），块矩形数学上绝不相交，
 *    股道行高随最大泳道数自动撑高 —— 兼顾紧贴车流的密度与零叠压；
 *  - 所有几何为纯函数，可在 Node 下直接做 P90 基准与不变量测试。
 *
 * 另在外壳使用容器查询 + 弹性网格负责索引/工具栏的声明式折栏（见 styles.css）。
 */

export const DAY_MIN = 24 * 60;
export const DAY_MS = DAY_MIN * 60 * 1000;

export const LAYOUT_DEFAULTS = {
  minBlockWidth: 10, // 窄屏保最小可点宽度，超出时间比例的部分由泳道堆叠消化
  blockHeight: 18,
  lanePitch: 22,
  padTop: 5,
  padBottom: 7,
  laneGap: 2, // 相邻块之间的安全间隙
  tickMinGap: 54, // 刻度目标最小像素间距
};

export function fmtMin(min) {
  const m = ((Math.round(min) % DAY_MIN) + DAY_MIN) % DAY_MIN;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

const TICK_STEPS_MIN = [5, 10, 15, 20, 30, 60, 120, 180, 240, 360];

/** 依据可用槽宽选择刻度步长，保证刻度标签不挤在一起。 */
export function buildTicks(width, opts = LAYOUT_DEFAULTS) {
  const scale = width / DAY_MIN; // 像素 / 分钟
  let step = TICK_STEPS_MIN[TICK_STEPS_MIN.length - 1];
  for (const candidate of TICK_STEPS_MIN) {
    if (candidate * scale >= opts.tickMinGap) {
      step = candidate;
      break;
    }
  }
  const ticks = [];
  for (let m = 0; m <= DAY_MIN; m += step) {
    const x = (m / DAY_MIN) * width;
    ticks.push({ min: m, label: m === DAY_MIN ? '24:00' : fmtMin(m), x });
  }
  return { stepMin: step, ticks };
}

/** 暴力矩形相交统计（按股道分组，仅用于健康度自检/验收）。 */
export function countOverlaps(blocks) {
  let pairs = 0;
  const samples = [];
  const byTrack = new Map();
  for (const b of blocks) {
    if (!byTrack.has(b.trackId)) byTrack.set(b.trackId, []);
    byTrack.get(b.trackId).push(b);
  }
  for (const list of byTrack.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (overlapX > 0.5 && overlapY > 0.5) {
          pairs += 1;
          if (samples.length < 12) samples.push({ a: a.key, b: b.key, trackId: a.trackId, overlapX, overlapY });
        }
      }
    }
  }
  return { pairs, samples };
}

/**
 * 纯批量几何计算。
 * @param {object} input
 * @param {number} input.width      时间槽可用像素宽（已扣除股道标签列）
 * @param {Array}  input.tracks    [{id,...}] 有序股道
 * @param {Array}  input.trains    [{trainNo,trackId,arrMin,depMin,kind,...}]
 * @param {object} [input.options]
 */
export function computeGanttLayout({ width, tracks, trains, options = {} }) {
  const o = { ...LAYOUT_DEFAULTS, ...options };
  const W = Math.max(120, Math.floor(width));
  const pxPerMin = W / DAY_MIN;

  const trainsByTrack = new Map(tracks.map((t) => [t.id, []]));
  for (const tr of trains) {
    const list = trainsByTrack.get(tr.trackId);
    if (list) list.push(tr);
  }

  const rows = [];
  const blocks = [];
  let maxLanes = 1;

  for (const track of tracks) {
    const list = (trainsByTrack.get(track.id) || [])
      .slice()
      .sort((a, b) => a.arrMin - b.arrMin || a.depMin - b.depMin || a.trainNo.localeCompare(b.trainNo));

    // 每条子泳道记录“最右已占位边界”（含安全间隙）
    const laneRights = [];
    let laneCount = 0;

    for (const tr of list) {
      const arr = Math.max(0, Math.min(DAY_MIN, tr.arrMin));
      const dur = Math.max(1, tr.depMin - tr.arrMin);
      let w = Math.max(dur * pxPerMin, o.minBlockWidth);
      let x = arr * pxPerMin;
      // 右端越界时左收（仅影响跨午夜贴边的极少数块）
      if (x + w > W) x = Math.max(0, W - w);

      let lane = -1;
      for (let i = 0; i < laneRights.length; i++) {
        if (laneRights[i] <= x + 1e-6) {
          lane = i;
          break;
        }
      }
      if (lane === -1) {
        lane = laneRights.length;
        laneRights.push(0);
      }
      const y = o.padTop + lane * o.lanePitch;
      laneRights[lane] = x + w + o.laneGap;
      laneCount = Math.max(laneCount, lane + 1);

      blocks.push({
        key: tr.trainNo,
        trainNo: tr.trainNo,
        trackId: track.id,
        kind: tr.kind,
        x,
        y,
        w,
        h: o.blockHeight,
        lane,
        laneCount,
        arrMin: tr.arrMin,
        depMin: tr.depMin,
        adjusted: !!tr.adjusted,
      });
    }

    const height = o.padTop + Math.max(1, laneCount) * o.lanePitch + o.padBottom;
    rows.push({ trackId: track.id, height, lanes: Math.max(1, laneCount), trainCount: list.length });
    maxLanes = Math.max(maxLanes, laneCount);
  }

  const { stepMin, ticks } = buildTicks(W, o);
  const overlap = countOverlaps(blocks);

  // 越界自检
  let outOfBounds = 0;
  for (const b of blocks) {
    if (b.x < -0.5 || b.x + b.w > W + 0.5) outOfBounds += 1;
  }

  return {
    width: W,
    pxPerMin,
    rows,
    rowByTrack: new Map(rows.map((r) => [r.trackId, r])),
    blocks,
    ticks,
    tickStepMin: stepMin,
    maxLanes,
    overlapPairs: overlap.pairs,
    overlapSamples: overlap.samples,
    outOfBounds,
  };
}

/* ------------------------------------------------------------------ */
/* 浏览器挂载与渲染                                                      */
/* ------------------------------------------------------------------ */

const ENGINE_STYLE = `
.wg-root{--wg-bg:#0a1120;--wg-panel:#0e1830;--wg-line:rgba(122,152,220,.18);
  --wg-text:#dce7ff;--wg-muted:#8ea2d0;position:relative;height:100%;min-height:0;
  container-type:inline-size;font-family:inherit;color:var(--wg-text);}
/* 容器是 .wg-root；变量落在后代 .wg-canvas 上，由容器查询正确切换（容器不查询自身） */
.wg-canvas{--wg-label-w:96px;}
@container (max-width:760px){.wg-canvas{--wg-label-w:62px}}
@container (max-width:460px){.wg-canvas{--wg-label-w:48px}}
.wg-scroll{position:absolute;inset:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;
  background:radial-gradient(1200px 500px at 30% -10%,rgba(56,110,220,.16),transparent 60%),var(--wg-bg);}
.wg-canvas{position:relative;width:100%;min-width:0;padding-bottom:18px;}
.wg-axis-row,.wg-track-row{display:grid;grid-template-columns:var(--wg-label-w) minmax(0,1fr);}
.wg-axis-row{position:sticky;top:0;z-index:40;height:32px;background:rgba(10,17,32,.96);
  backdrop-filter:blur(6px);border-bottom:1px solid var(--wg-line);}
.wg-axis-label{display:flex;align-items:center;padding-left:12px;font-size:11px;letter-spacing:.14em;color:var(--wg-muted);}
.wg-axis-slot{position:relative;min-width:0;}
.wg-tick{position:absolute;top:0;height:32px;pointer-events:none;}
.wg-tick::before{content:"";position:absolute;left:0;top:0;width:1px;height:7px;background:rgba(150,175,235,.55);}
.wg-tick span{position:absolute;top:9px;left:0;font-size:10px;line-height:1;color:#9db2e2;white-space:nowrap;
  transform:translateX(-50%);font-variant-numeric:tabular-nums;}
.wg-tick.tick-first span{transform:translateX(0);}
.wg-tick.tick-last span{transform:translateX(-100%);}
.wg-tick.tick-last::before{left:-1px;} /* 24:00 刻度线收进槽宽，杜绝 1px 横向溢出 */
.wg-group-header{display:flex;align-items:center;justify-content:space-between;gap:8px;
  position:sticky;top:32px;z-index:30;padding:7px 12px;font-size:12px;font-weight:600;letter-spacing:.12em;
  color:#b9ccf7;background:linear-gradient(90deg,rgba(38,66,130,.92),rgba(20,34,68,.92));
  border-top:1px solid var(--wg-line);border-bottom:1px solid var(--wg-line);}
.wg-group-header .wg-group-meta{font-size:10px;font-weight:500;letter-spacing:.06em;color:#8ea2d0;}
.wg-track-row{position:relative;border-bottom:1px solid var(--wg-line);}
.wg-label-cell{display:flex;align-items:center;gap:7px;padding:0 8px 0 12px;min-width:0;
  background:rgba(14,24,48,.55);border-right:1px solid var(--wg-line);}
.wg-track-code{font-size:12.5px;font-weight:700;letter-spacing:.02em;font-variant-numeric:tabular-nums;white-space:nowrap;}
.wg-dot{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:#34d399;box-shadow:0 0 6px rgba(52,211,153,.8);}
.wg-dot.is-lock{background:#f87171;box-shadow:0 0 7px rgba(248,113,113,.9);}
.wg-dot.is-quota{background:#fbbf24;box-shadow:0 0 7px rgba(251,191,36,.9);}
.wg-label-sub{font-size:9.5px;color:var(--wg-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.wg-lane-area{position:relative;min-width:0;}
.wg-block{position:absolute;left:0;top:0;margin:0;padding:0 5px;height:18px;border:0;border-radius:4px;cursor:pointer;
  display:flex;align-items:center;overflow:hidden;text-align:left;font-family:inherit;
  font-size:10px;line-height:1;color:#06101f;font-weight:700;white-space:nowrap;
  box-shadow:0 1px 3px rgba(0,0,0,.45),inset 0 0 0 1px rgba(255,255,255,.22);
  will-change:transform,width;transition:box-shadow .12s ease,filter .12s ease;}
.wg-block:hover{filter:brightness(1.12);box-shadow:0 0 0 2px rgba(255,255,255,.75),0 4px 12px rgba(0,0,0,.5);z-index:5;}
.wg-block.is-selected{box-shadow:0 0 0 2px #fff,0 0 14px rgba(125,211,252,.95);z-index:6;}
.wg-block.is-adjusted::after{content:"";position:absolute;right:2px;top:2px;width:5px;height:5px;border-radius:50%;
  background:#f59e0b;box-shadow:0 0 6px #f59e0b;}
.wg-block.kind-G{background:linear-gradient(180deg,#5cc8ff,#2f8fe8);color:#04122b;}
.wg-block.kind-D{background:linear-gradient(180deg,#c4b5fd,#8b5cf6);color:#160a33;}
.wg-block.kind-C{background:linear-gradient(180deg,#6ee7b7,#10b981);color:#032018;}
.wg-block[data-label="0"] .wg-block-no{display:none;}
.wg-block-no{overflow:hidden;text-overflow:ellipsis;}
.wg-empty{padding:40px;text-align:center;color:var(--wg-muted);font-size:13px;}
.wg-legend{display:flex;gap:14px;align-items:center;font-size:11px;color:var(--wg-muted);}
.wg-legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:5px;vertical-align:-1px;}
`;

let styleInjected = false;
function injectStyle() {
  if (styleInjected || typeof document === 'undefined') return;
  const el = document.createElement('style');
  el.setAttribute('data-wg-engine', '1');
  el.textContent = ENGINE_STYLE;
  document.head.appendChild(el);
  styleInjected = true;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function timeLabel(tr) {
  return `${tr.trainNo} · ${tr.from}→${tr.to} · ${fmtMin(tr.arrMin)} 到 / ${fmtMin(tr.depMin)} 发 · ${tr.trackId}`;
}

/**
 * 挂载甘特墙。
 * @param {HTMLElement} host
 * @param {object} opts { tracks, trains, overrides: Map, selectedTrainNo, onSelect }
 * @returns controller
 */
export function mountGantt(host, opts = {}) {
  injectStyle();
  const tracks = opts.tracks ?? [];
  let trains = opts.trains ?? [];
  let overrides = opts.overrides instanceof Map ? opts.overrides : new Map();
  let selectedTrainNo = opts.selectedTrainNo ?? null;

  const root = el('div', 'wg-root');
  const scroll = el('div', 'wg-scroll');
  const canvas = el('div', 'wg-canvas');

  // 时间轴
  const axisRow = el('div', 'wg-axis-row');
  axisRow.appendChild(el('div', 'wg-axis-label', '股道 / 时刻'));
  const axisSlot = el('div', 'wg-axis-slot');
  axisRow.appendChild(axisSlot);
  canvas.appendChild(axisRow);

  // 按 yard 分组的股道行
  const rowRefs = new Map(); // trackId -> { laneArea, labelDot, labelSub }
  let currentYard = null;
  let groupBody = null;
  for (const track of tracks) {
    if (track.yardId !== currentYard) {
      currentYard = track.yardId;
      const group = el('section', 'wg-group');
      const header = el('div', 'wg-group-header');
      header.appendChild(el('span', null, `${track.yardName ?? currentYard} · ${track.throatName ?? ''}`));
      const meta = el('span', 'wg-group-meta', `${track.yardId === 'north' ? '01G–16G' : '17G–32G'} · ${track.throatId ?? ''}`);
      header.appendChild(meta);
      group.appendChild(header);
      groupBody = el('div', 'wg-group-body');
      group.appendChild(groupBody);
      canvas.appendChild(group);
    }
    const row = el('div', 'wg-track-row');
    row.dataset.trackId = track.id;
    const labelCell = el('div', 'wg-label-cell');
    const dot = el('span', 'wg-dot');
    if (track.locked) dot.classList.add('is-lock');
    else if (track.throatBlocked) dot.classList.add('is-quota');
    labelCell.appendChild(dot);
    const codeWrap = el('div', 'wg-label-code', track.code ?? track.id);
    labelCell.appendChild(codeWrap);
    if (track.locked || track.throatBlocked) {
      labelCell.appendChild(el('span', 'wg-label-sub', track.locked ? '闭锁' : '额度0'));
    }
    row.appendChild(labelCell);
    const laneArea = el('div', 'wg-lane-area');
    laneArea.dataset.trackId = track.id;
    row.appendChild(laneArea);
    groupBody.appendChild(row);
    rowRefs.set(track.id, { laneArea, dot });
  }

  scroll.appendChild(canvas);
  root.appendChild(scroll);
  host.appendChild(root);

  const blockEls = new Map(); // trainNo -> button
  const metrics = {
    relayouts: 0,
    samples: [],
    lastPlan: null,
    get p90() {
      if (this.samples.length === 0) return 0;
      const xs = this.samples.map((s) => s.ms).sort((a, b) => a - b);
      const idx = Math.min(xs.length - 1, Math.ceil(xs.length * 0.9) - 1);
      return xs[Math.max(0, idx)];
    },
  };

  function effectiveTrains() {
    if (overrides.size === 0) return trains;
    return trains.map((t) => {
      const to = overrides.get(t.trainNo);
      return to && to !== t.trackId ? { ...t, trackId: to, adjusted: true } : t;
    });
  }

  function buildBlockNodes() {
    for (const node of blockEls.values()) node.remove();
    blockEls.clear();
    const list = effectiveTrains();
    for (const tr of list) {
      const ref = rowRefs.get(tr.trackId);
      if (!ref) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `wg-block kind-${tr.kind ?? 'G'}${tr.adjusted ? ' is-adjusted' : ''}`;
      btn.dataset.trainNo = tr.trainNo;
      btn.dataset.trackId = tr.trackId;
      btn.title = timeLabel(tr);
      const no = el('span', 'wg-block-no', tr.trainNo);
      btn.appendChild(no);
      if (tr.trainNo === selectedTrainNo) btn.classList.add('is-selected');
      ref.laneArea.appendChild(btn);
      blockEls.set(tr.trainNo, btn);
    }
  }

  function renderTicks(ticks) {
    axisSlot.innerHTML = '';
    const frag = document.createDocumentFragment();
    const n = ticks.length - 1;
    ticks.forEach((t, i) => {
      const node = el('div', `wg-tick${i === 0 ? ' tick-first' : i === n ? ' tick-last' : ''}`);
      node.style.left = `${t.x}px`;
      node.appendChild(el('span', null, t.label));
      frag.appendChild(node);
    });
    axisSlot.appendChild(frag);
  }

  function applyGridlines(plan) {
    const positions = plan.ticks.map((t) => `${t.x.toFixed(2)}px 0`).join(',');
    const images = plan.ticks
      .map(() => 'linear-gradient(to right, rgba(132,160,230,.16) 0 1px, transparent 1px)')
      .join(',');
    const size = plan.ticks.map(() => '1px 100%').join(',');
    for (const r of plan.rows) {
      const ref = rowRefs.get(r.trackId);
      if (!ref) continue;
      const area = ref.laneArea;
      area.style.height = `${r.height}px`;
      area.style.backgroundImage = images;
      area.style.backgroundSize = size;
      area.style.backgroundPosition = positions;
      area.style.backgroundRepeat = 'no-repeat';
    }
  }

  function relayout() {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    // 单帧内唯一一次尺寸量取：时间槽宽（所有泳道列同宽）
    const width = axisSlot.clientWidth;
    if (width <= 0) return;
    const plan = computeGanttLayout({ width, tracks, trains: effectiveTrains() });
    metrics.lastPlan = plan;
    metrics.relayouts += 1;

    renderTicks(plan.ticks);
    applyGridlines(plan);

    for (const b of plan.blocks) {
      const node = blockEls.get(b.key);
      if (!node) continue;
      node.style.width = `${b.w.toFixed(2)}px`;
      node.style.transform = `translate3d(${b.x.toFixed(2)}px,${b.y.toFixed(2)}px,0)`;
      node.dataset.label = b.w >= 44 ? '1' : '0';
      node.classList.toggle('is-selected', b.key === selectedTrainNo);
    }

    const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    metrics.samples.push({ ms, width, blocks: plan.blocks.length, maxLanes: plan.maxLanes, at: t0 });
    if (metrics.samples.length > 240) metrics.samples.shift();
    if (typeof opts.onMetrics === 'function') opts.onMetrics(metrics);
  }

  // 事件委托：整墙仅一个点击监听
  canvas.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.wg-block') : null;
    if (!btn || !canvas.contains(btn)) return;
    const trainNo = btn.dataset.trainNo;
    selectedTrainNo = trainNo;
    for (const [key, node] of blockEls) node.classList.toggle('is-selected', key === trainNo);
    if (typeof opts.onSelect === 'function') {
      const tr = effectiveTrains().find((t) => t.trainNo === trainNo);
      opts.onSelect(trainNo, tr);
    }
  });

  // 单帧尺寸监听 + rAF 合并：同一帧内多次 RO 回调只重排一次，同宽幂等
  let rafId = 0;
  let lastWidthKey = -1;
  const ro = new ResizeObserver(() => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const w = axisSlot.clientWidth;
      const key = Math.round(w);
      if (key === lastWidthKey && metrics.relayouts > 0) return;
      lastWidthKey = key;
      relayout();
    });
  });
  ro.observe(root);

  buildBlockNodes();
  // 首帧在挂载后立即量取一次（容器已可见）
  requestAnimationFrame(() => {
    lastWidthKey = Math.round(axisSlot.clientWidth);
    relayout();
  });

  const controller = {
    root,
    metrics,
    /** 切换运行图版本：重建块节点并重排。 */
    setTrains(nextTrains) {
      trains = nextTrains;
      buildBlockNodes();
      relayout();
    },
    /** 应用本地调配覆盖（车次 -> 目标股道），重建并即时重排。 */
    setOverrides(next) {
      overrides = next instanceof Map ? next : new Map(next ?? []);
      buildBlockNodes();
      relayout();
    },
    select(trainNo) {
      selectedTrainNo = trainNo;
      for (const [key, node] of blockEls) node.classList.toggle('is-selected', key === trainNo);
    },
    relayout,
    getHealth() {
      const p = metrics.lastPlan;
      return {
        relayouts: metrics.relayouts,
        width: p?.width ?? 0,
        blockCount: p?.blocks.length ?? 0,
        maxLanes: p?.maxLanes ?? 0,
        overlapPairs: p?.overlapPairs ?? -1,
        outOfBounds: p?.outOfBounds ?? -1,
        reflowP90Ms: Number(metrics.p90.toFixed(3)),
        lastReflowMs: metrics.samples.length ? Number(metrics.samples[metrics.samples.length - 1].ms.toFixed(3)) : 0,
        scrollOverflowX: scroll.scrollWidth - scroll.clientWidth,
      };
    },
    destroy() {
      ro.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
      root.remove();
      blockEls.clear();
    },
  };
  return controller;
}
