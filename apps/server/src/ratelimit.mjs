// 令牌桶限流：按键（IP 或令牌）独立计数，内存有上限。
export class TokenBucketLimiter {
  /**
   * @param {{capacity:number, refillPerSec:number, now?:()=>number, maxKeys?:number}} opts
   */
  constructor({ capacity, refillPerSec, now = Date.now, maxKeys = 20000 }) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.now = now;
    this.maxKeys = maxKeys;
    /** @type {Map<string,{tokens:number,at:number}>} */
    this.buckets = new Map();
  }

  /** 尝试扣 cost 个令牌；失败时给出建议的等待秒数。 */
  take(key, cost = 1) {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.prune(t);
      b = { tokens: this.capacity, at: t };
      this.buckets.set(key, b);
    } else {
      b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) / 1000) * this.refillPerSec);
      b.at = t;
      // 重新插入以维持“最近使用”顺序，便于淘汰最久未用的键
      this.buckets.delete(key);
      this.buckets.set(key, b);
    }
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { ok: true, retryAfterSec: 0 };
    }
    const need = cost - b.tokens;
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil(need / this.refillPerSec)) };
  }

  /** 不扣令牌，仅查询该键当前是否已耗尽（用于“只对失败计数”的场景）。 */
  blocked(key) {
    const b = this.buckets.get(key);
    if (!b) return false;
    return b.tokens + ((this.now() - b.at) / 1000) * this.refillPerSec < 1;
  }

  prune(t = this.now()) {
    for (const [k, b] of this.buckets) {
      if (b.tokens + ((t - b.at) / 1000) * this.refillPerSec >= this.capacity) this.buckets.delete(k);
    }
    if (this.buckets.size >= this.maxKeys) {
      // 仍然太多：淘汰最久未用的 10%
      let n = Math.ceil(this.maxKeys * 0.1);
      for (const k of this.buckets.keys()) {
        this.buckets.delete(k);
        if (--n <= 0) break;
      }
    }
  }

  get size() {
    return this.buckets.size;
  }
}

/** 构造服务器用到的全部限流器。cfg 为 config.rateLimits。 */
export function createRateLimits(cfg, now = Date.now) {
  const mk = (spec) => new TokenBucketLimiter({ ...spec, now });
  return {
    ipGeneral: mk(cfg.ipGeneral),
    tokenGeneral: mk(cfg.tokenGeneral),
    ipRuns: mk(cfg.ipRuns),
    tokenRuns: mk(cfg.tokenRuns),
    ipPlayers: mk(cfg.ipPlayers),
    ipAdminFail: mk(cfg.ipAdminFail),
    ipWs: mk(cfg.ipWs),
  };
}
