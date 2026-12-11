/**
 * 确定性随机流：同一 seed 下每次启服生成完全相同的股道 / 运行图 / 工况。
 * 不依赖任何外部随机源，保证三项并行验收基于同一份客运运行图。
 */

/** FNV-1a 字符串哈希，用于把语义键（版本号、车次号）派生成独立随机流。 */
export function hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32 —— 轻量、可复现的 32 位伪随机数发生器。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 生成带便捷抽样方法的确定性随机流。 */
export function createRng(seed) {
  const next = mulberry32(seed);
  return {
    next,
    /** [min, max] 闭区间整数。 */
    int(min, max) {
      return min + Math.floor(next() * (max - min + 1));
    },
    /** [min, max) 浮点。 */
    float(min, max) {
      return min + next() * (max - min);
    },
    pick(arr) {
      return arr[Math.floor(next() * arr.length)];
    },
    chance(p) {
      return next() < p;
    },
    /** 以 key 派生一条独立子流。 */
    fork(key) {
      return createRng(hashString(`${seed}:${key}`));
    },
  };
}
