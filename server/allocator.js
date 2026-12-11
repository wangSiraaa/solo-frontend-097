/**
 * 股道调配审核域服务：
 *  - 只认服务端权威工况（联锁闭锁态 + 咽喉剩余额度），绝不采信客户端快照里的闭锁/额度
 *  - 审核通过 / 拒批都生成“调配单”，单据创建即 Object.freeze，只追加、不可改
 *  - 同一车次在不同运行图版本下可分别出单，历史单与新版本单互不影响
 */

export class HttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** 独立审核目标股道的两道闸门：联锁施工闭锁、咽喉道口剩余接发额度。 */
export function auditTrack(state, track) {
  const lock = state.locks[track.id] || null;
  const throat = state.throats.find((t) => t.id === track.throatId) || null;

  const checks = [
    {
      code: 'INTERLOCK_LOCK',
      gate: 'interlock',
      label: '站场联锁施工闭锁态',
      passed: !lock,
      detail: lock
        ? {
            trackId: track.id,
            locked: true,
            reason: lock.reason,
            source: lock.source,
            until: lock.until ?? null,
          }
        : { trackId: track.id, locked: false, source: '站场联锁/CBI' },
    },
    {
      code: 'THROAT_QUOTA',
      gate: 'throat_quota',
      label: '咽喉道口剩余接发额度',
      passed: !!throat && throat.remainingQuota > 0,
      detail: throat
        ? {
            throatId: throat.id,
            throatName: throat.name,
            quotaTotal: throat.quotaTotal,
            quotaUsed: throat.quotaUsed,
            remainingQuota: throat.remainingQuota,
            unit: throat.unit,
          }
        : { throatId: track.throatId, available: false },
    },
  ];
  return checks;
}

/**
 * 提交股道调整。
 * input: { trainNo, version, targetTrackId, expectedStateRevision?, clientSnapshot? }
 * 任何业务拒批都返回一张 REJECTED 的冻结单据（HTTP 201）；
 * 只有请求本身不合法（版本/车次/股道不存在、字段缺失）才抛 HttpError。
 */
export function submitAllocation(model, input = {}) {
  const {
    trainNo,
    version,
    targetTrackId,
    expectedStateRevision = null,
    clientSnapshot = null,
  } = input;

  if (!trainNo || typeof trainNo !== 'string') {
    throw new HttpError(400, 'BAD_REQUEST', '缺少车次号 trainNo');
  }
  if (!version || typeof version !== 'string') {
    throw new HttpError(400, 'BAD_REQUEST', '缺少运行图版本 version');
  }
  if (!targetTrackId || typeof targetTrackId !== 'string') {
    throw new HttpError(400, 'BAD_REQUEST', '缺少目标股道 targetTrackId');
  }

  const versionDoc = model.versions.find((v) => v.id === version);
  if (!versionDoc) {
    throw new HttpError(400, 'UNKNOWN_VERSION', `运行图版本不存在：${version}`, {
      availableVersions: model.versions.map((v) => v.id),
    });
  }

  const train = model.trainsByVersion.get(version)?.get(trainNo);
  if (!train) {
    throw new HttpError(404, 'TRAIN_NOT_IN_VERSION', `车次 ${trainNo} 不在运行图 ${version} 中（滞后快照可能引用了旧图车次）`, {
      version,
      trainNo,
    });
  }

  const target = model.tracks.find((t) => t.id === targetTrackId);
  if (!target) {
    throw new HttpError(400, 'UNKNOWN_TRACK', `目标股道不存在：${targetTrackId}`, {
      availableTracks: model.tracks.map((t) => t.id),
    });
  }

  // —— 关键：审核基于服务端当前权威工况，客户端快照仅记录、永不参与判定 ——
  const state = model.state;
  const checks = auditTrack(state, target);
  const failed = checks.filter((c) => !c.passed);
  const decision = failed.length === 0 ? 'APPROVED' : 'REJECTED';
  const staleSnapshot =
    expectedStateRevision !== null &&
    expectedStateRevision !== undefined &&
    Number(expectedStateRevision) !== state.revision;

  model.orderSeq += 1;
  const seq = model.orderSeq;
  const order = {
    id: `ORD-${String(seq).padStart(4, '0')}`,
    orderNo: `PD${model.station.date.replace(/-/g, '')}-${String(seq).padStart(4, '0')}`,
    createdAt: new Date().toISOString(),
    frozen: true,
    // 申请要素（来自某一版运行图的某一车次）
    trainNo,
    version,
    diagramTrackId: train.trackId,
    targetTrackId,
    changed: train.trackId !== targetTrackId,
    // 审核结论
    decision,
    rejectCodes: failed.map((c) => c.code),
    checks: checks.map((c) => ({ ...c, detail: structuredClone(c.detail) })),
    audit: {
      source: 'server-live',
      stateRevision: state.revision,
      staleSnapshot,
      clientSnapshotReceived: clientSnapshot !== null && clientSnapshot !== undefined,
      // 明确记录：客户端自报的闭锁/额度字段被忽略，防止滞后快照错读
      clientAuditTrusted: false,
    },
  };

  // 严密冻结：单据及其嵌套数组/对象均不可再改
  for (const c of order.checks) Object.freeze(c.detail);
  Object.freeze(order.checks);
  Object.freeze(order.rejectCodes);
  Object.freeze(order.audit);
  Object.freeze(order);

  model.orders.push(order);
  return order;
}

/** 单据查询（只读）。 */
export function listOrders(model) {
  return model.orders.map((o) => Object.freeze({ ...o, checks: o.checks }));
}

export function getOrder(model, id) {
  return model.orders.find((o) => o.id === id || o.orderNo === id) || null;
}
