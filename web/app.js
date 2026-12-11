/**
 * 入口页逻辑：
 *  - 首屏只拉取 /api/meta、/api/tracks、/api/state 并渲染股道索引（不触碰甘特引擎包）
 *  - 点击“打开时刻甘特”后才 await import('/gantt/engine.js') 异步载入排布引擎
 *  - 承接车次点选 → 目标股道 → POST /api/allocate 的调配闭环与台账展示
 */

const $ = (id) => document.getElementById(id);

const api = async (path, options = {}) => {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok || (data && data.ok === false)) {
    const err = new Error(data?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
};

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const fmtMin = (min) => {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

const state0 = {
  meta: null,
  tracks: [],
  runtime: null,
  versionTrains: new Map(),
  controller: null,
  currentVersion: 'R2',
  selectedTrain: null,
  selectedTarget: null,
  overrides: new Map(),
  orders: [],
};

window.__ganttApp = {
  get state() { return state0; },
  getController: () => state0.controller,
};

/* ---------------- Toast ---------------- */
function toast(message, kind = '') {
  const stack = $('toastStack');
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  stack.appendChild(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .25s';
    setTimeout(() => node.remove(), 260);
  }, 3600);
}

/* ---------------- 股道索引 ---------------- */
function renderStats() {
  const { meta, tracks, runtime } = state0;
  $('statTracks').innerHTML = `${tracks.length || meta?.trackCount || 0}<small>条</small>`;
  const cur = meta?.versions?.find((v) => v.id === state0.currentVersion) ?? meta?.versions?.at(-1);
  $('statTrains').innerHTML = `${cur?.trainCount ?? '—'}<small>趟</small>`;
  const lockCount = runtime ? Object.keys(runtime.locks).length : tracks.filter((t) => t.locked).length;
  $('statLocks').innerHTML = `${lockCount}<small>条</small>`;
  const south = runtime?.throats?.find((t) => t.id === 'TH-S');
  const north = runtime?.throats?.find((t) => t.id === 'TH-N');
  $('statSouthQuota').innerHTML = `${south?.remainingQuota ?? '—'}<small>列次</small>`;
  $('statNorthQuota').innerHTML = `${north?.remainingQuota ?? '—'}<small>列次</small>`;
  $('serviceStatus').textContent = `服务运行中 · seed ${meta?.seed ?? '—'} · 工况修订 ${runtime?.revision ?? '—'}`;
}

function renderTrackIndex(filter = '') {
  const body = $('trackIndexBody');
  const q = filter.trim().toLowerCase();
  const yards = [
    { id: 'north', name: '北场 · 北咽喉', range: '01G–16G' },
    { id: 'south', name: '南场 · 南咽喉', range: '17G–32G' },
  ];
  const matched = state0.tracks.filter((t) => {
    if (!q) return true;
    return [t.code, t.id, t.yardName, t.throatName].some((x) => String(x).toLowerCase().includes(q));
  });

  if (matched.length === 0) {
    body.innerHTML = `<div class="wall-loading" style="position:static;min-height:90px">没有匹配“${escapeHtml(filter)}”的股道</div>`;
    return;
  }

  body.innerHTML = yards.map((yard) => {
    const list = matched.filter((t) => t.yardId === yard.id);
    if (list.length === 0) return '';
    const chips = list.map((t) => {
      const cls = t.locked ? 'is-lock' : t.throatBlocked ? 'is-quota' : '';
      const stateText = t.locked ? '联锁施工闭锁' : t.throatBlocked ? `${t.throatName}额度用尽` : '可排接发';
      const quota = t.throatRemainingQuota ?? null;
      return `
        <button type="button" class="track-chip ${cls}" data-track-code="${escapeHtml(t.code)}"
          title="${escapeHtml(t.code)} · ${escapeHtml(t.lockReason || t.throatName)}">
          ${quota !== null ? `<span class="tc-quota">余 ${quota}</span>` : ''}
          <div class="tc-code">${escapeHtml(t.code)}</div>
          <div class="tc-yard">${escapeHtml(t.yardName)} · ${escapeHtml(t.throatName)}</div>
          <span class="tc-state">${escapeHtml(stateText)}</span>
        </button>`;
    }).join('');
    return `
      <section class="yard-block">
        <h4 class="yard-title">${yard.name}<span class="tag">${yard.range} · ${list.length} 条</span><span class="line"></span></h4>
        <div class="track-grid">${chips}</div>
      </section>`;
  }).join('');
}

function renderSimReadout() {
  const r = state0.runtime;
  if (!r) { $('simReadout').textContent = '工况加载中…'; return; }
  const lockKeys = Object.keys(r.locks);
  const lines = [
    `state.revision = ${r.revision}（每次工况变更 +1）`,
    `联锁闭锁: ${lockKeys.length ? lockKeys.join('、') : '无'}`,
    ...r.throats.map((t) => `${t.id} ${t.name}: 剩余 ${t.remainingQuota}/${t.quotaTotal} ${t.unit}`),
  ];
  $('simReadout').textContent = lines.join('\n');
}

async function refreshIndexData() {
  const [meta, tracksData, stateData] = await Promise.all([
    api('/api/meta'),
    api('/api/tracks'),
    api('/api/state'),
  ]);
  state0.meta = meta;
  state0.tracks = tracksData.tracks;
  state0.runtime = stateData.state;
  if (!state0.currentVersion || !meta.versions.some((v) => v.id === state0.currentVersion)) {
    state0.currentVersion = meta.currentVersionId;
  }
  renderStats();
  renderTrackIndex($('trackSearch').value);
  renderSimReadout();
  return meta;
}

/* ---------------- 仿真控制台 ---------------- */
async function runSimAction(action) {
  try {
    if (action === 'refresh-state') {
      const s = await api('/api/state');
      state0.runtime = s.state;
      renderStats(); renderSimReadout(); renderTrackIndex($('trackSearch').value);
      toast('工况读数已刷新', 'ok');
      return;
    }
    if (action === 'reset') {
      await api('/api/admin/reset', { method: 'POST', body: '{}' });
      toast('已重置为确定性初始工况（历史调配单保留）', 'ok');
    } else if (action === 'lock-05') {
      await api('/api/admin/state', { method: 'POST', body: JSON.stringify({ locks: { '05G': true } }) });
      toast('已注入 05G 联锁施工闭锁', 'err');
    } else if (action === 'unlock-all') {
      const locks = {};
      for (const k of Object.keys(state0.runtime?.locks ?? {})) locks[k] = false;
      await api('/api/admin/state', { method: 'POST', body: JSON.stringify({ locks }) });
      toast('已解除全部联锁闭锁', 'ok');
    } else if (action === 'north-zero') {
      await api('/api/admin/state', { method: 'POST', body: JSON.stringify({ throatQuota: { 'TH-N': 0 } }) });
      toast('北咽喉剩余接发额度已置 0', 'err');
    } else if (action === 'south-zero') {
      await api('/api/admin/state', { method: 'POST', body: JSON.stringify({ throatQuota: { 'TH-S': 0 } }) });
      toast('南咽喉剩余接发额度已置 0', 'err');
    } else if (action === 'quota-restore') {
      await api('/api/admin/state', {
        method: 'POST',
        body: JSON.stringify({ throatQuota: { 'TH-N': 0, 'TH-S': 180 } }),
      });
      toast('咽喉额度已恢复为种子工况', 'ok');
    }
    await refreshIndexData();
    if (state0.controller) {
      // 甘特墙仍开着：同步股道状态点（不重算车次几何之外的状态）
      state0.controller.relayout();
    }
  } catch (err) {
    toast(`仿真操作失败：${err.message}`, 'err');
  }
}

/* ---------------- 打开甘特（异步引擎包） ---------------- */
let ganttOpening = false;
async function openGantt() {
  if (ganttOpening || state0.controller) return;
  ganttOpening = true;
  document.body.classList.add('gantt-mode');
  $('indexView').hidden = true;
  $('ganttView').hidden = false;
  const loading = $('wallLoading');
  loading.hidden = false;

  try {
    const meta = state0.meta ?? await api('/api/meta');
    state0.meta = meta;
    const select = $('versionSelect');
    select.innerHTML = meta.versions
      .map((v) => `<option value="${escapeHtml(v.id)}"${v.id === state0.currentVersion ? ' selected' : ''}>${escapeHtml(v.label)}</option>`)
      .join('');

    // 关键：点开后才动态导入排布引擎包（独立异步 chunk，封顶 123KB）
    const engineStarted = performance.now();
    const engine = await import('/gantt/engine.js');
    const engineLoadMs = performance.now() - engineStarted;
    window.__engineLoadMs = engineLoadMs;

    const version = select.value || meta.currentVersionId;
    state0.currentVersion = version;
    const tt = await api(`/api/timetable?version=${encodeURIComponent(version)}`);
    state0.versionTrains.set(version, tt.trains);

    const controller = engine.mountGantt($('wallHost'), {
      tracks: state0.tracks,
      trains: tt.trains,
      overrides: state0.overrides,
      onSelect: (trainNo, effectiveTrain) => onTrainSelected(trainNo, effectiveTrain),
      onMetrics: (m) => updatePerfBadge(m),
    });
    state0.controller = controller;
    window.__ganttWall = controller;
    window.__ganttReadyAt = performance.now();

    requestAnimationFrame(() => requestAnimationFrame(() => { loading.hidden = true; }));
    updatePerfBadge(controller.metrics);
    loadOrderCount();
  } catch (err) {
    loading.innerHTML = `引擎载入失败：${escapeHtml(err.message)}<br><button class="btn btn-sm btn-primary" type="button" id="retryOpenBtn">重试</button>`;
    const retry = $('retryOpenBtn');
    if (retry) retry.addEventListener('click', () => { location.reload(); });
    toast(`甘特引擎加载失败：${err.message}`, 'err');
  } finally {
    ganttOpening = false;
  }
}

function closeGantt() {
  if (state0.controller) {
    state0.controller.destroy();
    state0.controller = null;
    window.__ganttWall = null;
  }
  state0.selectedTrain = null;
  state0.selectedTarget = null;
  state0.overrides = new Map();
  $('allocPanel').classList.remove('open');
  renderAllocPlaceholder();
  $('ganttView').hidden = true;
  $('indexView').hidden = false;
  document.body.classList.remove('gantt-mode');
  refreshIndexData().catch(() => {});
}

function updatePerfBadge(m) {
  const p90 = m.p90;
  const last = m.samples.length ? m.samples[m.samples.length - 1].ms : 0;
  const badge = $('perfBadge');
  badge.textContent = `重排 ${last.toFixed(2)}ms · P90 ${p90.toFixed(2)}ms · ${m.relayouts} 次`;
  badge.classList.toggle('good', p90 > 0 && p90 < 20);
  badge.classList.toggle('warn', p90 >= 20);
}

/* ---------------- 车次点选与调配面板 ---------------- */
function renderAllocPlaceholder() {
  $('allocBody').innerHTML = `
    <div class="alloc-placeholder">
      <div><span class="big">🚄</span>尚未选择车次<br />点击墙面上的色条即可调单<br />窄屏下本面板以底部弹层呈现</div>
    </div>`;
  $('allocFoot').hidden = true;
}

function onTrainSelected(trainNo) {
  const trains = state0.versionTrains.get(state0.currentVersion) ?? [];
  const train = trains.find((t) => t.trainNo === trainNo);
  if (!train) return;
  state0.selectedTrain = train;
  state0.selectedTarget = train.trackId; // 默认带出当前图股道，可改选
  renderAllocPanel(train);
  $('allocPanel').classList.add('open');
}

function auditPreviewHtml(targetTrack) {
  const r = state0.runtime;
  const lock = r?.locks?.[targetTrack.id] || null;
  const throat = r?.throats?.find((t) => t.id === targetTrack.throatId);
  const lockOk = !lock;
  const quotaOk = !!throat && throat.remainingQuota > 0;
  const row = (ok, icon, title, detail) => `
    <div class="audit-row">
      <span class="audit-icon ${ok ? 'ok' : 'no'}">${ok ? '✓' : '✕'}</span>
      <div class="ar-main">
        <div class="ar-title">${escapeHtml(title)}</div>
        <div class="ar-detail">${escapeHtml(detail)}</div>
      </div>
    </div>`;
  return `
    <div class="audit-box">
      ${row(lockOk, '', '站场联锁施工闭锁态（服务端独立审核）',
        lock ? `${lock.reason}（至 ${lock.until ?? '—'}）` : `${targetTrack.id} 联锁正常，无施工闭锁`)}
      ${row(quotaOk, '', `${throat?.name ?? targetTrack.throatName} · 咽喉接发额度`,
        throat ? `剩余 ${throat.remainingQuota} / ${throat.quotaTotal} ${throat.unit}${quotaOk ? '，可放行' : '，额度用尽立刻拒批'}` : '无咽喉额度数据')}
    </div>`;
}

function renderAllocPanel(train) {
  const tracks = state0.tracks;
  const current = train.trackId;
  const picker = tracks.map((t) => {
    let cls = 'track-option';
    let stateText = `${t.yardName} · 余 ${t.throatRemainingQuota ?? '—'}`;
    if (t.locked) { cls += ' blocked-lock'; stateText = '施工闭锁'; }
    else if (t.throatBlocked) { cls += ' blocked-quota'; stateText = `咽喉额度 ${t.throatRemainingQuota}（用尽）`; }
    const active = t.id === state0.selectedTarget ? ' is-active' : '';
    const currentTag = t.id === current ? ' · 现图' : '';
    return `
      <button type="button" class="${cls}${active}" data-target="${escapeHtml(t.id)}" title="${escapeHtml(t.lockReason || t.throatName)}">
        <span class="to-code">${escapeHtml(t.code)}${currentTag}</span>
        <span class="to-state">${escapeHtml(stateText)}</span>
      </button>`;
  }).join('');

  $('allocBody').innerHTML = `
    <dl class="train-facts">
      <dt>车次</dt><dd><span class="train-no-badge kind-${train.kind}">${escapeHtml(train.trainNo)}</span></dd>
      <dt>运行图</dt><dd>${escapeHtml(state0.currentVersion)}（${escapeHtml($('versionSelect').selectedOptions[0]?.textContent ?? '')}）</dd>
      <dt>区间</dt><dd>${escapeHtml(train.from)} → ${escapeHtml(train.to)}</dd>
      <dt>到 / 发</dt><dd>${fmtMin(train.arrMin)} 到 · ${fmtMin(train.depMin)} 发（停 ${train.dwellMin} 分）</dd>
      <dt>现图股道</dt><dd><strong>${escapeHtml(current)}</strong>（${escapeHtml(tracks.find((t) => t.id === current)?.yardName ?? '')}）</dd>
    </dl>
    <label class="field-label">选择目标股道（点选后由服务端终审）</label>
    <div class="track-picker" id="trackPicker">${picker}</div>
    <label class="field-label">提交前工况预审（以服务端实时审核为准）</label>
    <div id="auditPreview">${auditPreviewHtml(tracks.find((t) => t.id === state0.selectedTarget) || tracks[0])}</div>
    <div id="allocResult"></div>`;
  $('allocFoot').hidden = false;

  $('trackPicker').querySelectorAll('.track-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      state0.selectedTarget = btn.dataset.target;
      $('trackPicker').querySelectorAll('.track-option').forEach((b) => b.classList.toggle('is-active', b === btn));
      const target = tracks.find((t) => t.id === state0.selectedTarget);
      $('auditPreview').innerHTML = auditPreviewHtml(target);
      $('allocResult').innerHTML = '';
    });
  });
}

async function submitAllocation() {
  const train = state0.selectedTrain;
  const target = state0.selectedTarget;
  if (!train || !target) { toast('请先选择车次与目标股道', 'err'); return; }
  const btn = $('submitAllocBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span> 正在提交服务端审核…';
  try {
    const revision = state0.runtime?.revision ?? null;
    const data = await api('/api/allocate', {
      method: 'POST',
      body: JSON.stringify({
        trainNo: train.trainNo,
        version: state0.currentVersion,
        targetTrackId: target,
        expectedStateRevision: revision,
        // 滞后快照：把客户端持有的旧工况一并上报，但服务端只作记录、永不采信
        clientSnapshot: state0.runtime ? {
          revision,
          locks: state0.runtime.locks,
          throats: state0.runtime.throats,
        } : null,
      }),
    });
    const order = data.order;
    const result = $('allocResult');
    if (order.decision === 'APPROVED') {
      result.innerHTML = `
        <div class="result-box approved">
          <div class="rb-title">✓ 调配批准 · 单据 ${escapeHtml(order.orderNo)}</div>
          车次 <code>${escapeHtml(order.trainNo)}</code>（${escapeHtml(order.version)}）
          ${escapeHtml(order.diagramTrackId)} → <strong>${escapeHtml(order.targetTrackId)}</strong><br />
          服务端工况修订 #${order.audit.stateRevision}${order.audit.staleSnapshot ? '（检测到滞后快照，已按实时工况审核）' : ''}；
          单据已冻结，可在右上角台账查看。
        </div>`;
      if (order.changed) {
        state0.overrides.set(order.trainNo, order.targetTrackId);
        state0.controller?.setOverrides(state0.overrides);
      }
      toast(`调配单 ${order.orderNo} 已批准`, 'ok');
    } else {
      const reasons = order.checks
        .filter((c) => !c.passed)
        .map((c) => `${c.label}：${c.detail.reason || (c.detail.remainingQuota === 0 ? '剩余额度为 0' : '审核未通过')}`)
        .join('<br />');
      result.innerHTML = `
        <div class="result-box rejected">
          <div class="rb-title">✕ 立刻拒批 · 单据 ${escapeHtml(order.orderNo)}</div>
          拒批代码：<code>${order.rejectCodes.join(', ')}</code><br />${reasons}<br />
          服务端工况修订 #${order.audit.stateRevision}；该拒批单同样已冻结留痕。
        </div>`;
      toast(`调配被拒：${order.rejectCodes.join(', ')}`, 'err');
    }
    await loadOrderCount();
  } catch (err) {
    $('allocResult').innerHTML = `<div class="result-box rejected"><div class="rb-title">请求失败</div>${escapeHtml(err.message)}</div>`;
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '提交股道调配单';
  }
}

/* ---------------- 台账抽屉 ---------------- */
async function loadOrderCount() {
  try {
    const data = await api('/api/orders');
    state0.orders = data.orders;
    $('orderCount').textContent = String(data.orders.length);
    if ($('ordersDrawer').classList.contains('open')) renderOrders();
  } catch { /* 计数失败不阻塞 */ }
}

function renderOrders() {
  const body = $('ordersBody');
  if (state0.orders.length === 0) {
    body.innerHTML = '<div class="drawer-empty">暂无调配单<br />在甘特墙点选车次并提交后，单据将在此追加展示</div>';
    return;
  }
  body.innerHTML = state0.orders.slice().reverse().map((o) => {
    const reasons = o.checks.filter((c) => !c.passed)
      .map((c) => `${c.code} ${c.label}`).join('、');
    return `
      <article class="order-card decision-${o.decision}">
        <div class="order-top">
          <span class="order-no">${escapeHtml(o.orderNo)}</span>
          <span class="order-badge ${o.decision}">${o.decision === 'APPROVED' ? '已批准' : '已拒批'}</span>
          <span class="order-frozen">🔒 已冻结</span>
        </div>
        <div class="order-flow">${escapeHtml(o.trainNo)} <span class="tag">${escapeHtml(o.version)}</span>
          <span class="arrow">${escapeHtml(o.diagramTrackId)} →</span><strong>${escapeHtml(o.targetTrackId)}</strong></div>
        <div class="order-meta">
          单据号 ${escapeHtml(o.id)} · ${new Date(o.createdAt).toLocaleString('zh-CN', { hour12: false })} ·
          工况修订 #${o.audit.stateRevision}${o.audit.staleSnapshot ? ' · 滞后快照已识别' : ''}
        </div>
        ${reasons ? `<div class="order-reasons">拒批闸门：${escapeHtml(reasons)}</div>` : ''}
      </article>`;
  }).join('');
}

function openDrawer() {
  renderOrders();
  $('ordersDrawer').classList.add('open');
  $('drawerBackdrop').classList.add('open');
  $('ordersDrawer').setAttribute('aria-hidden', 'false');
  loadOrderCount();
}
function closeDrawer() {
  $('ordersDrawer').classList.remove('open');
  $('drawerBackdrop').classList.remove('open');
  $('ordersDrawer').setAttribute('aria-hidden', 'true');
}

/* ---------------- 事件绑定与启动 ---------------- */
function bindEvents() {
  $('openGanttBtn').addEventListener('click', openGantt);
  $('openGanttBtn2').addEventListener('click', openGantt);
  $('refreshIndexBtn').addEventListener('click', async () => {
    await refreshIndexData();
    toast('股道索引与工况已刷新', 'ok');
  });
  $('trackSearch').addEventListener('input', (e) => renderTrackIndex(e.target.value));
  document.querySelectorAll('[data-sim]').forEach((btn) => {
    btn.addEventListener('click', () => runSimAction(btn.dataset.sim));
  });
  $('backToIndexBtn').addEventListener('click', closeGantt);
  $('versionSelect').addEventListener('change', async (e) => {
    const version = e.target.value;
    state0.currentVersion = version;
    try {
      let trains = state0.versionTrains.get(version);
      if (!trains) {
        const tt = await api(`/api/timetable?version=${encodeURIComponent(version)}`);
        trains = tt.trains;
        state0.versionTrains.set(version, trains);
      }
      state0.selectedTrain = null;
      renderAllocPlaceholder();
      state0.controller?.setTrains(trains);
      renderStats();
    } catch (err) {
      toast(`切换运行图失败：${err.message}`, 'err');
    }
  });
  $('submitAllocBtn').addEventListener('click', submitAllocation);
  $('ordersBtn').addEventListener('click', openDrawer);
  $('closeDrawerBtn').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeDrawer(); $('allocPanel').classList.remove('open'); }
  });
}

bindEvents();
refreshIndexData().catch((err) => {
  $('trackIndexBody').innerHTML = `<div class="wall-loading" style="position:static;min-height:120px">索引加载失败：${escapeHtml(err.message)}<br>请确认服务已启动（npm start）。</div>`;
  $('serviceStatus').textContent = '服务不可用';
});
