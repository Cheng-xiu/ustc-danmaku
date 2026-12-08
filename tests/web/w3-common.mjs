// tests/web/w3-*.mjs 共用：脚本控制器（公开状态驱动的真实键鼠输入）、固定场地坐标换算、逐 tick 推进。
// 控制器是脚本，不是真人试玩；只读 window.__demo / window.__duel 的公开只读状态，不注入任何核心状态。
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const output = path.join(root, 'build/web-validation');

const dirs = [[0, 0], [1, 0], [Math.SQRT1_2, Math.SQRT1_2], [0, 1], [-Math.SQRT1_2, Math.SQRT1_2],
  [-1, 0], [-Math.SQRT1_2, -Math.SQRT1_2], [0, -1], [Math.SQRT1_2, -Math.SQRT1_2]];

/** 与 w1-modes / aim-endless-smoke 相同的公开状态控制器：贴近最近学生、躲当前可见子弹。 */
export function direction(snapshot) {
  const boss = snapshot.actors[0];
  let nearest = null, distance = Infinity;
  for (const student of snapshot.actors.slice(1)) {
    if (!student.alive) continue;
    const d = Math.hypot(student.x - boss.x, student.y - boss.y);
    if (d < distance) { nearest = student; distance = d; }
  }
  const sign = nearest ? (distance > 158 ? 1 : distance < 142 ? -1 : 0) : 0;
  const wanted = nearest && distance > 0 ? [sign * (nearest.x - boss.x) / distance, sign * (nearest.y - boss.y) / distance] : [0, 0];
  let best = Infinity, chosen = dirs[0];
  for (const movement of dirs) {
    const [mx, my] = movement;
    let risk = 0;
    for (const bullet of snapshot.bullets) {
      if (bullet.faction !== 2) continue;
      const rx = bullet.x - boss.x, ry = bullet.y - boss.y;
      const vx = bullet.vx - mx * 270, vy = bullet.vy - my * 270;
      const speedSquared = vx * vx + vy * vy;
      const t = Math.max(0, Math.min(.45, speedSquared > 0 ? -(rx * vx + ry * vy) / speedSquared : 0));
      const closest = Math.hypot(rx + vx * t, ry + vy * t), safe = boss.radius + bullet.radius + 10;
      if (closest < safe) risk += 1 + (safe - closest) / safe;
    }
    let score = (mx - wanted[0]) ** 2 + (my - wanted[1]) ** 2 + 4 * risk;
    const x = boss.x + mx * 270 * .35, y = boss.y + my * 270 * .35;
    if (x < boss.radius || x > snapshot.fieldW - boss.radius || y < boss.radius || y > snapshot.fieldH - boss.radius) score += 8;
    if (score < best) { best = score; chosen = movement; }
  }
  return chosen;
}

/** 固定场地在战场里等比居中显示：世界坐标 → 页面坐标。 */
export function worldToPage(arena, snapshot, x, y) {
  const scale = Math.min(arena.width / snapshot.fieldW, arena.height / snapshot.fieldH);
  return { x: arena.x + (arena.width - snapshot.fieldW * scale) / 2 + x * scale, y: arena.y + (arena.height - snapshot.fieldH * scale) / 2 + y * scale };
}

/** 一个页面上的脚本玩家：真实键盘（WASD + 数字键）与鼠标瞄准。 */
export class ScriptedPlayer {
  constructor(page, budget) {
    this.page = page;
    this.budget = budget;
    this.held = new Set();
    this.state = null;
    this.lastCast = -12;
    this.lastMove = -6;
    /** 每次读取状态后调用（测试用它记录短暂出现的状态，例如增援预告）。 */
    this.onInspect = null;
  }
  async inspect() {
    this.state = await this.page.evaluate(() => ({ demo: window.__demo.inspect(), duel: window.__duel.inspect() }));
    this.onInspect?.(this.state);
    return this.state;
  }
  get snapshot() { return this.state.demo.snapshot; }
  async move(movement) {
    const desired = new Set();
    if (movement[0] > .1) desired.add('d'); if (movement[0] < -.1) desired.add('a');
    if (movement[1] > .1) desired.add('s'); if (movement[1] < -.1) desired.add('w');
    for (const key of [...this.held]) if (!desired.has(key)) { await this.page.keyboard.up(key); this.held.delete(key); }
    for (const key of desired) if (!this.held.has(key)) { await this.page.keyboard.down(key); this.held.add(key); }
  }
  async release() { await this.move([0, 0]); }
  /** 推进至少一个 tick（时钟已暂停，每 16 ms 一帧）；stride > 1 时一次推进约 stride 帧。 */
  async oneTick(stride = 1) {
    const before = this.snapshot.tick;
    for (let attempts = 0; attempts < 6; ++attempts) {
      this.budget();
      await this.page.clock.runFor(16 * stride);
      await this.inspect();
      if (this.state.demo.phase !== 'playing' || this.snapshot.tick > before) return;
    }
    throw Error(`tick ${before} did not advance (phase ${this.state.demo.phase})`);
  }
  async castCourse(arena) {
    const snapshot = this.snapshot, boss = snapshot.actors[0];
    const target = snapshot.actors.slice(1).filter(s => s.alive)
      .sort((a, b) => Math.hypot(a.x - boss.x, a.y - boss.y) - Math.hypot(b.x - boss.x, b.y - boss.y))[0];
    if (!target) return;
    const point = worldToPage(arena, snapshot, target.x, target.y);
    await this.page.mouse.move(point.x, point.y);
    await this.page.keyboard.down('2'); await this.oneTick(); await this.page.keyboard.up('2'); await this.oneTick();
  }
  /** 主动进攻与走位，直到 until(state) 为真、对局不再进行或超过 maxTicks。 */
  async fight(arena, until, maxTicks, stride = 3) {
    const start = this.snapshot.tick;
    while (this.state.demo.phase === 'playing' && !until(this.state) && this.snapshot.tick - start < maxTicks) {
      this.budget();
      const snapshot = this.snapshot;
      if (snapshot.tick - this.lastMove >= 6) { await this.move(direction(snapshot)); this.lastMove = snapshot.tick; }
      if (snapshot.wavePhase === 0 && snapshot.tick - this.lastCast >= 12 && snapshot.available[1]) {
        await this.castCourse(arena); this.lastCast = this.snapshot.tick; continue;
      }
      await this.oneTick(stride);
    }
    await this.release();
    return this.state;
  }
  /** 不操作，按大块推进（每块约 24 tick），直到 until 为真或超过 maxTicks。 */
  async idle(until, maxTicks, chunkMs = 400) {
    await this.release();
    const start = this.snapshot.tick;
    while (!until(this.state) && this.snapshot.tick - start < maxTicks) {
      this.budget();
      await this.page.clock.runFor(chunkMs);
      await this.inspect();
    }
    return this.state;
  }
}

/** 页面错误、控制台错误与外部请求收集。 */
export function watchPage(page, report, label, { allowOrigin } = {}) {
  page.on('pageerror', error => report.errors.push({ page: label, error: error.message }));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const entry = { page: label, text: message.text(), url: message.location()?.url ?? '' };
    // 浏览器自动请求 /favicon.ico：本地服务器没有该文件时返回 404，不是页面代码发出的请求。单独记录、不算页面错误。
    if (/\/favicon\.ico$/.test(entry.url) && /404/.test(entry.text)) (report.ignoredConsole ??= []).push(entry);
    else report.consoleErrors.push(entry);
  });
  page.on('request', request => {
    const url = request.url();
    if (/^(https?|wss?):/.test(url) && !(allowOrigin && url.startsWith(allowOrigin))) report.externalRequests.push(url);
  });
}
