/**
 * 站场领域模型：
 *  - 32 条站台股道，分北场（北咽喉 01G–16G）/ 南场（南咽喉 17G–32G）
 *  - 由固定 seed 的确定性随机流在启服时现算全天数百趟列车
 *  - 同一份运行图产出 R1 / R2 两个修订版本（同一车次跨版本稳定）
 *  - 联锁施工闭锁态、咽喉剩余接发额度为服务端权威实时工况
 *  - 调配单只追加、创建即冻结
 */
import { createRng, hashString } from './rng.js';

export const STATION = {
  name: '滨江东站',
  subtitle: '高铁枢纽综控大厅 · 接发车股道时刻墙',
  date: '2026-12-11',
  tz: '+08:00',
  dayStartMin: 0,
  dayEndMin: 24 * 60,
};

export const YARDS = [
  { id: 'north', name: '北场', throatId: 'TH-N', throatName: '北咽喉', codeFrom: 1, codeTo: 16 },
  { id: 'south', name: '南场', throatId: 'TH-S', throatName: '南咽喉', codeFrom: 17, codeTo: 32 },
];

const ROUTE_CITIES = [
  '北京南', '上海虹桥', '杭州东', '南京南', '济南西', '合肥南', '武汉',
  '郑州东', '徐州东', '苏州北', '无锡东', '常州北', '镇江', '泰安',
  '曲阜东', '枣庄', '青岛北', '天津南', '宁波', '温州南', '南昌西', '长沙南',
];

const KIND_PREFIX = { G: 0.56, D: 0.27, C: 0.17 };

function buildTracks() {
  const tracks = [];
  for (const yard of YARDS) {
    for (let n = yard.codeFrom; n <= yard.codeTo; n++) {
      const code = `${String(n).padStart(2, '0')}G`;
      tracks.push({
        id: code,
        code,
        ordinal: n,
        yardId: yard.id,
        yardName: yard.name,
        throatId: yard.throatId,
        throatName: yard.throatName,
        platform: true,
      });
    }
  }
  return tracks;
}

/** 单条股道的全天接发序列：保证同一股道相邻占用之间留有正向间隔。 */
function generateTrackTrains(seed, track) {
  const rng = createRng(hashString(`${seed}:track:${track.id}`));
  const out = [];
  let seq = 0;
  let arr = rng.int(300, 350); // 首班 05:00–05:50

  while (arr < 1418) {
    const hour = arr / 60;
    const morningPeak = hour >= 7 && hour < 9.5;
    const eveningPeak = hour >= 17 && hour < 20.5;
    const peak = morningPeak || eveningPeak;

    // 车型 / 车次前缀
    const roll = rng.next();
    let kind = 'G';
    if (roll > KIND_PREFIX.G && roll <= KIND_PREFIX.G + KIND_PREFIX.D) kind = 'D';
    else if (roll > KIND_PREFIX.G + KIND_PREFIX.D) kind = 'C';

    // 停站时长：高峰以快速通过为主，平峰夹杂长停 / 始发终到
    let dwell;
    const roleRoll = rng.next();
    let role = 'stop';
    if (roleRoll < 0.12) {
      role = rng.chance(0.5) ? 'origin' : 'terminal';
      dwell = rng.int(14, 28);
    } else if (peak) {
      dwell = rng.int(2, 6);
    } else {
      dwell = rng.int(3, 11);
    }

    const dep = arr + dwell;
    const from = rng.pick(ROUTE_CITIES);
    let to = rng.pick(ROUTE_CITIES);
    while (to === from) to = rng.pick(ROUTE_CITIES);

    out.push({
      uid: `${track.id}-${String(seq).padStart(3, '0')}`,
      kind,
      role,
      arrMin: arr,
      depMin: dep,
      dwellMin: dwell,
      from,
      to,
      trackId: track.id,
      peak,
    });
    seq += 1;

    // 下一趟到达与本趟出发之间的最小间隔（接发档），高峰密插、夜间稀疏
    let gap;
    if (peak) gap = rng.int(11, 22);
    else if (hour >= 9.5 && hour < 17) gap = rng.int(38, 70);
    else if (hour >= 20.5) gap = rng.int(46, 92);
    else gap = rng.int(24, 46);
    arr = dep + gap;
  }
  return out;
}

/** 把临时条目按股道顺序 + 序列顺序赋予全局唯一、跨版本稳定的车次号。 */
function assignTrainNumbers(rawTrains) {
  const counters = { G: 0, D: 0, C: 0 };
  return rawTrains.map((t) => {
    const n = 1000 + counters[t.kind] * 1; // 每前缀独立号段起点
    counters[t.kind] += 1;
    // 全局数字唯一：用“前缀 + 四位序号”，序号在同类内递增
    const trainNo = `${t.kind}${1000 + counters[t.kind]}`;
    return { ...t, trainNo, number: n };
  });
}

function toWireTrain(t, version) {
  return {
    trainNo: t.trainNo,
    kind: t.kind,
    role: t.role,
    version,
    arrMin: t.arrMin,
    depMin: t.depMin,
    dwellMin: t.dwellMin,
    from: t.from,
    to: t.to,
    trackId: t.trackId,
    peak: !!t.peak,
  };
}

/** 由 R1 修订派生 R2：少量时刻微调、个别股道调整，车次号保持稳定。 */
function reviseVersion(r1Trains, seed) {
  const rng = createRng(hashString(`${seed}:revision:R2`));
  const hero = r1Trains.find((t) => t.trackId === '03G'); // 修订主角：03G 首班
  const revised = r1Trains.map((t) => {
    const next = { ...t };
    const notes = [];
    if (t === hero) {
      // 运行图换版的标志性变更：该车次 R2 改由南场 21G 接发，时刻顺延 12 分钟
      next.trackId = '21G';
      next.arrMin = Math.min(t.arrMin + 12, 1418);
      next.depMin = next.arrMin + t.dwellMin;
      notes.push('股道调整 03G→21G', '时刻顺延12分');
    } else {
      if (rng.chance(0.16)) {
        const shift = rng.int(-8, 16);
        next.arrMin = Math.max(300, Math.min(1430 - t.dwellMin, t.arrMin + shift));
        next.depMin = next.arrMin + t.dwellMin;
        notes.push(`时刻修订${shift >= 0 ? '+' : ''}${shift}分`);
      }
      if (rng.chance(0.08)) {
        const yard = t.trackId <= '16G' ? YARDS[0] : YARDS[1];
        const candidates = [];
        for (let n = yard.codeFrom; n <= yard.codeTo; n++) candidates.push(`${String(n).padStart(2, '0')}G`);
        let target = rng.pick(candidates);
        if (target === t.trackId) target = candidates[(candidates.indexOf(target) + 1) % candidates.length];
        next.trackId = target;
        notes.push(`股道调整 ${t.trackId}→${target}`);
      }
    }
    next.revisionNotes = notes;
    return next;
  });
  return revised;
}

function buildSeedState(trainsR1) {
  const movesByThroat = { 'TH-N': 0, 'TH-S': 0 };
  for (const t of trainsR1) {
    const track = TRACK_INDEX.get(t.trackId);
    movesByThroat[track.throatId] += 2; // 每趟车一次接车 + 一次发车，各占一个道口额度
  }
  const northUsed = movesByThroat['TH-N'];
  const southUsed = movesByThroat['TH-S'];
  return {
    revision: 1,
    updatedAt: `${STATION.date}T06:00:00${STATION.tz}`,
    locks: {
      '08G': {
        trackId: '08G',
        active: true,
        reason: '联锁施工闭锁：8G 接触网检修，对应道岔区段已封闭',
        since: `${STATION.date}T00:00${STATION.tz}`,
        until: `${STATION.date}T18:00${STATION.tz}`,
        source: '站场联锁/CBI',
      },
      '09G': {
        trackId: '09G',
        active: true,
        reason: '联锁施工闭锁：9G 信号联锁换装，进路无法排列',
        since: `${STATION.date}T01:30${STATION.tz}`,
        until: `${STATION.date}T20:00${STATION.tz}`,
        source: '站场联锁/CBI',
      },
    },
    throats: [
      {
        id: 'TH-N',
        name: '北咽喉',
        yardId: 'north',
        quotaTotal: northUsed,
        quotaUsed: northUsed,
        remainingQuota: 0, // 当日计划接发额度已被运行图占满，临时调配一律拒批
        unit: '接发列次',
      },
      {
        id: 'TH-S',
        name: '南咽喉',
        yardId: 'south',
        quotaTotal: southUsed + 180,
        quotaUsed: southUsed,
        remainingQuota: 180, // 旁侧咽喉畅通且余量宽裕，南场股道照旧放行
        unit: '接发列次',
      },
    ],
  };
}

const TRACKS = buildTracks();
const TRACK_INDEX = new Map(TRACKS.map((t) => [t.id, t]));

export function buildStationModel(options = {}) {
  const seed = options.seed ?? 20261211;
  const r1Raw = [];
  for (const track of TRACKS) {
    r1Raw.push(...generateTrackTrains(seed, track));
  }
  const trainsR1 = assignTrainNumbers(r1Raw);
  const trainsR2 = reviseVersion(trainsR1, seed);

  const versions = [
    {
      id: 'R1',
      label: '运行图 R1 · 当日初始图',
      publishedAt: `${STATION.date}T04:00:00${STATION.tz}`,
      trainCount: trainsR1.length,
    },
    {
      id: 'R2',
      label: '运行图 R2 · 午间修订版',
      publishedAt: `${STATION.date}T06:30:00${STATION.tz}`,
      trainCount: trainsR2.length,
      current: true,
    },
  ];

  const model = {
    seed,
    station: STATION,
    yards: YARDS,
    tracks: TRACKS,
    versions,
    currentVersionId: 'R2',
    /** 版本 -> 线网车次（wire 形态） */
    timetable: new Map([
      ['R1', trainsR1.map((t) => toWireTrain(t, 'R1'))],
      ['R2', trainsR2.map((t) => toWireTrain(t, 'R2'))],
    ]),
    /** 版本 -> 车次号 -> 车次（含修订备注的内部形态） */
    trainsByVersion: new Map([
      ['R1', new Map(trainsR1.map((t) => [t.trainNo, t]))],
      ['R2', new Map(trainsR2.map((t) => [t.trainNo, t]))],
    ]),
    state: buildSeedState(trainsR1),
    seedState: buildSeedState(trainsR1),
    orders: [],
    orderSeq: 0,
  };
  return model;
}

/** 复制一份确定性初始工况（用于“重置”），保留订单台账不动。 */
export function resetRuntimeState(model) {
  model.state = structuredClone(model.seedState);
  model.state.revision += 1; // 每次工况变更都推进修订号，便于滞后快照识别
  model.state.updatedAt = new Date().toISOString();
  return model.state;
}

/**
 * 验收仿真控制：注入联锁闭锁 / 咽喉额度工况。
 * patch: { locks: { '05G': true | false | '原因' }, throatQuota: { 'TH-N': 0 } }
 */
export function patchRuntimeState(model, patch = {}) {
  const state = model.state;
  if (patch.locks) {
    for (const [trackId, value] of Object.entries(patch.locks)) {
      if (!TRACK_INDEX.has(trackId)) continue;
      if (value === false || value === null) {
        delete state.locks[trackId];
      } else if (value === true) {
        state.locks[trackId] = {
          trackId,
          active: true,
          reason: `联锁施工闭锁：${trackId} 检修封闭（仿真注入）`,
          since: `${STATION.date}T00:00${STATION.tz}`,
          until: `${STATION.date}T23:59${STATION.tz}`,
          source: '站场联锁/CBI（仿真）',
        };
      } else {
        state.locks[trackId] = {
          trackId,
          active: true,
          reason: String(value),
          since: `${STATION.date}T00:00${STATION.tz}`,
          until: `${STATION.date}T23:59${STATION.tz}`,
          source: '站场联锁/CBI（仿真）',
        };
      }
    }
  }
  if (patch.throatQuota) {
    for (const [throatId, remaining] of Object.entries(patch.throatQuota)) {
      const throat = state.throats.find((x) => x.id === throatId);
      if (!throat) continue;
      throat.remainingQuota = Math.max(0, Math.floor(Number(remaining) || 0));
      throat.quotaUsed = throat.quotaTotal - throat.remainingQuota;
    }
  }
  state.revision += 1;
  state.updatedAt = new Date().toISOString();
  return state;
}

/** 股道索引视图：股道静态信息 + 服务端权威实时状态。 */
export function buildTrackIndex(model) {
  return model.tracks.map((track) => {
    const lock = model.state.locks[track.id] || null;
    const throat = model.state.throats.find((t) => t.id === track.throatId);
    return {
      ...track,
      locked: !!lock,
      lockReason: lock?.reason ?? null,
      lockUntil: lock?.until ?? null,
      throatId: track.throatId,
      throatName: track.throatName,
      throatRemainingQuota: throat?.remainingQuota ?? null,
      throatBlocked: (throat?.remainingQuota ?? 0) <= 0,
      available: !lock && (throat?.remainingQuota ?? 0) > 0,
    };
  });
}
