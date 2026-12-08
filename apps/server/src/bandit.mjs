// Beta-Bernoulli 汤普森采样（纯函数 + 可注入种子的 PRNG，便于测试）。

/** mulberry32：32 位种子 → [0,1) 均匀随机数生成器。 */
export function createPrng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(rng) {
  // Box-Muller
  let u = 0;
  while (u === 0) u = rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Marsaglia–Tsang 伽马采样（shape > 0，scale = 1）。 */
export function sampleGamma(shape, rng) {
  if (shape < 1) {
    const u = Math.max(rng(), 1e-12);
    return sampleGamma(shape + 1, rng) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x;
    let v;
    do {
      x = normal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(u, 1e-300)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function sampleBeta(alpha, beta, rng) {
  const x = sampleGamma(alpha, rng);
  const y = sampleGamma(beta, rng);
  return x / (x + y);
}

/**
 * 汤普森选臂：对每个臂从 Beta(alpha, beta) 采样，取最大者。并列取下标最小。
 * @param {Array<{alpha:number, beta:number}>} posteriors
 * @returns {number} 被选中臂在数组中的下标
 */
export function thompsonSelect(posteriors, rng) {
  let best = -1;
  let bestV = -Infinity;
  for (let i = 0; i < posteriors.length; i++) {
    const v = sampleBeta(posteriors[i].alpha, posteriors[i].beta, rng);
    if (v > bestV) {
      bestV = v;
      best = i;
    }
  }
  return best;
}

/** 后验均值。 */
export const posteriorMean = (p) => p.alpha / (p.alpha + p.beta);

/** 内存版多臂（仅用于测试与离线仿真；服务器用数据库保存同样的计数）。 */
export class BetaBandit {
  constructor(nArms, prior = [1, 1]) {
    this.alpha = new Array(nArms).fill(prior[0]);
    this.beta = new Array(nArms).fill(prior[1]);
  }

  select(rng) {
    return thompsonSelect(this.alpha.map((a, i) => ({ alpha: a, beta: this.beta[i] })), rng);
  }

  /** reward ∈ [0,1]，允许小数（按比例计入成功与失败）。 */
  update(arm, reward) {
    const r = Math.min(1, Math.max(0, reward));
    this.alpha[arm] += r;
    this.beta[arm] += 1 - r;
  }
}
