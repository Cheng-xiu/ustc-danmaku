// GPA 公式与每日种子（UTC+8 日界）。
import { createHash } from 'node:crypto';

/** GPA 百分位：floor(430*n/(n+20))，n 为累计真实击倒数。 */
export function gpaHundredths(kills) {
  const n = Math.max(0, Math.floor(kills));
  return Math.floor((430 * n) / (n + 20));
}

const DAY_MS = 86400000;
const UTC8_MS = 8 * 3600000;

/** 把毫秒时间戳换算为 UTC+8 的日期字符串 YYYY-MM-DD。 */
export function dailyDate(nowMs) {
  return new Date(nowMs + UTC8_MS).toISOString().slice(0, 10);
}

export function previousDate(date) {
  return new Date(Date.parse(`${date}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
}

export function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** 每日种子：对日期字符串做 SHA-256，取前 8 字节为小端 (seedLo, seedHi)。公开、确定。 */
export function dailySeed(date) {
  const h = createHash('sha256').update(`ustc-danmaku/daily/v1/${date}`).digest();
  return { date, seedLo: h.readUInt32LE(0), seedHi: h.readUInt32LE(4) };
}

/** 下一个 UTC+8 零点的毫秒时间戳。 */
export function nextDayStart(nowMs) {
  const local = nowMs + UTC8_MS;
  return Math.floor(local / DAY_MS) * DAY_MS + DAY_MS - UTC8_MS;
}
