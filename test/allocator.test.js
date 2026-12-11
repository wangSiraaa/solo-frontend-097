import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildStationModel, patchRuntimeState, resetRuntimeState } from '../server/model.js';
import { submitAllocation, getOrder, HttpError } from '../server/allocator.js';

function freshModel() {
  return buildStationModel({ seed: 20261211 });
}

describe('股道调配审核与冻结', () => {
  test('南场畅通 + 额度宽裕 => 批准，单据字段完整且冻结', () => {
    const m = freshModel();
    const train = m.timetable.get('R1')[0]; // 01G 的 C1001
    const order = submitAllocation(m, { trainNo: train.trainNo, version: 'R1', targetTrackId: '21G' });
    assert.equal(order.decision, 'APPROVED');
    assert.equal(order.rejectCodes.length, 0);
    assert.equal(order.audit.source, 'server-live');
    assert.equal(Object.isFrozen(order), true);
    assert.equal(Object.isFrozen(order.checks), true);
    assert.throws(() => { order.decision = 'REJECTED'; }, TypeError);
    assert.equal(m.orders.length, 1);
    assert.equal(getOrder(m, order.id).orderNo, order.orderNo);
  });

  test('08G 施工闭锁 => 拒批 INTERLOCK_LOCK（北额同时为 0 时两码都在）', () => {
    const m = freshModel();
    const train = m.timetable.get('R1').find((t) => t.trackId === '01G');
    const order = submitAllocation(m, { trainNo: train.trainNo, version: 'R1', targetTrackId: '08G' });
    assert.equal(order.decision, 'REJECTED');
    assert.ok(order.rejectCodes.includes('INTERLOCK_LOCK'));
    assert.ok(order.rejectCodes.includes('THROAT_QUOTA'));
    assert.equal(order.checks[0].passed, false);
  });

  test('01G 未闭锁但北咽喉额度 0 => 仅 THROAT_QUOTA 拒批', () => {
    const m = freshModel();
    const train = m.timetable.get('R1').find((t) => t.trackId === '02G');
    const order = submitAllocation(m, { trainNo: train.trainNo, version: 'R1', targetTrackId: '01G' });
    assert.equal(order.decision, 'REJECTED');
    assert.deepEqual(order.rejectCodes, ['THROAT_QUOTA']);
  });

  test('客户端快照中的闭锁/额度字段不参与审核；滞后修订号被标记', () => {
    const m = freshModel();
    patchRuntimeState(m, { throatQuota: { 'TH-N': 60 } }); // rev 2
    const staleRev = m.state.revision;
    patchRuntimeState(m, { locks: { '05G': '突发闭锁' }, throatQuota: { 'TH-N': 0 } }); // rev 3
    const train = m.timetable.get('R1').find((t) => t.trackId === '01G');
    const order = submitAllocation(m, {
      trainNo: train.trainNo, version: 'R1', targetTrackId: '05G',
      expectedStateRevision: staleRev,
      clientSnapshot: { revision: staleRev, locked: false, remainingQuota: 60 },
    });
    assert.equal(order.decision, 'REJECTED');
    assert.equal(order.audit.stateRevision, 3);
    assert.equal(order.audit.staleSnapshot, true);
    assert.equal(order.audit.clientAuditTrusted, false);
  });

  test('同一车次在 R1/R2 各出一单，历史单不受换版与工况重置影响', () => {
    const m = freshModel();
    const hero = m.timetable.get('R1').find((t) => t.trackId === '03G');
    const o1 = submitAllocation(m, { trainNo: hero.trainNo, version: 'R1', targetTrackId: '21G' });
    const snap = JSON.stringify(o1);
    const o2 = submitAllocation(m, { trainNo: hero.trainNo, version: 'R2', targetTrackId: '18G' });
    assert.notEqual(o1.id, o2.id);
    assert.equal(o1.version, 'R1');
    assert.equal(o2.version, 'R2');
    resetRuntimeState(m);
    patchRuntimeState(m, { locks: { '22G': true } });
    assert.equal(JSON.stringify(getOrder(m, o1.id)), snap);
    assert.equal(JSON.stringify(getOrder(m, o2.id)), JSON.stringify(o2));
    assert.equal(m.orders.length, 2);
  });

  test('非法版本/车次/股道/缺参抛 HttpError', () => {
    const m = freshModel();
    assert.throws(() => submitAllocation(m, { trainNo: 'X', version: 'R9', targetTrackId: '17G' }),
      (e) => e instanceof HttpError && e.status === 400 && e.code === 'UNKNOWN_VERSION');
    assert.throws(() => submitAllocation(m, { trainNo: 'G9999', version: 'R1', targetTrackId: '17G' }),
      (e) => e.status === 404 && e.code === 'TRAIN_NOT_IN_VERSION');
    assert.throws(() => submitAllocation(m, { trainNo: 'C1001', version: 'R1', targetTrackId: '99G' }),
      (e) => e.code === 'UNKNOWN_TRACK');
    assert.throws(() => submitAllocation(m, { version: 'R1', targetTrackId: '17G' }),
      (e) => e.code === 'BAD_REQUEST');
  });

  test('重置工况恢复种子值且不清除台账', () => {
    const m = freshModel();
    submitAllocation(m, { trainNo: m.timetable.get('R1')[0].trainNo, version: 'R1', targetTrackId: '21G' });
    patchRuntimeState(m, { locks: { '01G': true }, throatQuota: { 'TH-S': 0 } });
    resetRuntimeState(m);
    assert.ok(m.state.locks['08G'] && m.state.locks['09G'] && !m.state.locks['01G']);
    assert.equal(m.state.throats.find((t) => t.id === 'TH-S').remainingQuota, 180);
    assert.equal(m.orders.length, 1);
  });
});
