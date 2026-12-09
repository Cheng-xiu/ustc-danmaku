// W4 上手与重玩验收（Playwright + 系统 Chrome，离线 file:// 单文件）。
// T. 首次进入：主菜单自动弹出引导提示（不遮挡菜单）→ 30 秒引导局（1 名慢速学生）四步走完 → 只首次弹出。
// P. 标准模式：真实键鼠清第一波 → 强化三选一卡片 → 键盘 1 选中（不触发出招）→ 回放里有 perkChoice → Node 复算一致；
//    Boss 倒下后成绩单出现“教授画像（本地估计）”，本机对局记录写入。
// G. AI 图鉴：幽灵回放本机最近一局（逐 tick 重放到同一 tick 与击倒数）；脚本 Boss × 档位 AI 对打，1×/4× 速度、暂停。
// K. 学生档位：档位屏选 t3 → 标准模式实际用 t3（尚未训练→脚本学生）；改回系统推荐；本地估计推荐有说明。
// M. 手机（Chromium 模拟，不是实体手机）与“减少动态效果”。
// 只读 window.__demo.inspect() 的公开状态与 DOM；控制器是脚本，不是真人试玩。
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadCore } from './ext-common.mjs';
import { base64ToBytes, decodeRecord, decodeReplay, expandBody, runReplay, RECORD_BYTES } from '../../packages/shared/replay.mjs';
// 当前内嵌补丁（服务器复算同样带补丁参数；补丁版本 >= 7 时回放头的 patchVersion 与之对应）。
const embeddedPatch = JSON.parse(readFileSync(new URL('../../apps/web/src/content/patch.json', import.meta.url), 'utf8'));
const patchParams = embeddedPatch.params ?? [];

const root = fileURLToPath(new URL('../../', import.meta.url));
// 档位表以 apps/web/src/content/tiers.json 为准：有模型就是 NN 学生，没有模型（非 t0）才是“尚未训练”。
const tiersTable = JSON.parse(readFileSync(new URL('../../apps/web/src/content/tiers.json', import.meta.url), 'utf8'));
const tierTrained = id => tiersTable.find(t => t.id === id)?.studentModelHash != null;
const expectUntrained = tiersTable.filter(t => t.id !== 't0' && t.studentModelHash === null).length;
const output = path.join(root, 'build/web-validation');
mkdirSync(output, { recursive: true });
const htmlPath = path.resolve(process.argv[2] ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const SEED = 20261006;
const started = performance.now(), deadline = started + 480000;
const report = {
  method: 'Offline single HTML (file://) in system Chrome; real keyboard/mouse; clock installed and paused before navigation; only public inspect() state and DOM read. Scripted controller, not human play.',
  htmlPath, htmlSha256: createHash('sha256').update(readFileSync(htmlPath)).digest('hex'),
  checks: [], errors: [], consoleErrors: [], externalRequests: [], passed: false,
};
let browser;
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) throw Error(`${name}: ${JSON.stringify(detail)}`);
}
function budget() { if (performance.now() > deadline) throw Error('w4-onboarding exceeded 480-second wall-time budget.'); }

const dirs = [[0, 0], [1, 0], [Math.SQRT1_2, Math.SQRT1_2], [0, 1], [-Math.SQRT1_2, Math.SQRT1_2],
  [-1, 0], [-Math.SQRT1_2, -Math.SQRT1_2], [0, -1], [Math.SQRT1_2, -Math.SQRT1_2]];
// 与 w1-modes / aim-endless-smoke 相同的公开状态控制器：贴近最近学生、躲当前可见子弹。
function direction(snapshot) {
  const boss = snapshot.actors[0];
  let nearest = null, distance = Infinity;
  for (const student of snapshot.actors.slice(1)) {
    if (!student.alive) continue;
    const d = Math.hypot(student.x - boss.x, student.y - boss.y);
    if (d < distance) { nearest = student; distance = d; }
  }
  if (!nearest) return [0, 0];
  const sign = distance > 158 ? 1 : distance < 142 ? -1 : 0;
  const wanted = distance > 0 ? [sign * (nearest.x - boss.x) / distance, sign * (nearest.y - boss.y) / distance] : [0, 0];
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

function watch(page, label) {
  page.on('pageerror', error => report.errors.push({ label, error: error.message }));
  page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push({ label, text: message.text() }); });
  page.on('request', request => { if (/^https?:/.test(request.url())) report.externalRequests.push(request.url()); });
}

async function openPage(context, search, label) {
  const page = await context.newPage();
  watch(page, label);
  const time = new Date('2026-12-09T10:00:00+08:00');
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1000));
  const url = pathToFileURL(htmlPath);
  for (const [key, value] of Object.entries(search)) url.searchParams.set(key, value);
  await page.goto(url.href);
  await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
  return page;
}

/** 每页一套驱动工具。 */
function driver(page) {
  const d = {
    state: null,
    inspect: async () => (d.state = await page.evaluate(() => window.__demo.inspect())),
    /** 推进到下一个 tick（RAF 每 16ms 一次，60 Hz 时钟不保证每帧都推进）。 */
    async oneTick() {
      const before = d.state.snapshot.tick;
      for (let attempts = 0; attempts < 6; ++attempts) {
        budget(); await page.clock.runFor(16);
        await d.inspect();
        if (d.state.phase !== 'playing') return;
        if (d.state.snapshot.tick > before) return;
      }
      throw Error(`tick ${before} did not advance`);
    },
    async frames(count) { for (let i = 0; i < count; i++) { budget(); await page.clock.runFor(16); } return d.inspect(); },
    async attr(selector, name) { return page.locator(selector).first().getAttribute(name); },
  };
  return d;
}

try {
  check('single HTML has no external script or stylesheet references', !/<script[^>]*\bsrc=|<link[^>]*\bhref=/i.test(readFileSync(htmlPath, 'utf8')));
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  report.browser = await browser.version();

  // ---------------- T：首次进入 → 新手引导 ----------------
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, offline: true });
    const page = await openPage(context, { qa: '1' }, 'tutorial');
    const d = driver(page);
    await d.inspect();
    check('first entry shows the main menu with an auto-popped tutorial callout', d.state.phase === 'menu' && d.state.app.screen === 'main-menu'
      && await page.locator('[data-ui="tutorial-callout"]').isVisible() && await page.locator('[data-menu="standard"]').isVisible());
    const menuIds = await page.locator('[data-menu]').evaluateAll(nodes => nodes.filter(n => n.offsetParent !== null).map(n => n.dataset.menu));
    report.menuIds = menuIds;
    check('the callout does not add or hide main-menu entries', menuIds.includes('standard') && menuIds.includes('tutorial') && menuIds.includes('gallery'), menuIds);
    await page.screenshot({ path: path.join(output, 'w4-menu-callout.png') });

    await page.locator('[data-ui="tutorial-callout-start"]').click();
    await d.inspect();
    const cfg = d.state.app.config;
    const headerParams = Object.fromEntries(cfg?.headerParams ?? []);
    report.tutorialConfig = cfg;
    check('tutorial round: 1 slow, one-hit student with forgiving Boss, written into replay header params', d.state.phase === 'playing'
      && cfg.mode === 'tutorial' && cfg.students === 1 && headerParams['student.speed'] === 70 && headerParams['student.hp'] === 1
      && headerParams['boss.hp'] === 20 && d.state.snapshot.actors.slice(1).filter(s => s.alive).length === 1, cfg);
    await d.frames(1);
    const step = () => d.attr('[data-ui="tutorial-coach"]', 'data-step');
    check('coach card visible at step 1 (move)', await page.locator('[data-ui="tutorial-coach"]').isVisible() && await step() === 'move');

    // 1. 走位
    await page.keyboard.down('d');
    for (let i = 0; i < 120 && await step() === 'move'; i++) await d.frames(1);
    await page.keyboard.up('d');
    check('step 1 completes after walking with WASD', await step() === 'aim', { step: await step(), tick: d.state.snapshot.tick });

    // 2. 按住预瞄：鼠标对准学生，按住 1
    const arena = await page.locator('#arena').boundingBox();
    const aimAtStudent = async () => {
      await d.inspect();
      const target = d.state.snapshot.actors.slice(1).find(s => s.alive) ?? d.state.snapshot.actors[0];
      await page.mouse.move(arena.x + target.x / d.state.snapshot.fieldW * arena.width, arena.y + target.y / d.state.snapshot.fieldH * arena.height);
    };
    await aimAtStudent();
    await page.keyboard.down('1');
    for (let i = 0; i < 120 && await step() === 'aim'; i++) await d.frames(1);
    check('step 2 completes after holding a skill key ~0.5 s (preview shown)', await step() === 'fire' && d.state.aim !== null, { step: await step(), aim: d.state.aim });

    // 3. 松手发射（被拒绝时重新按住再松开）
    await page.keyboard.up('1');
    for (let attempt = 0; attempt < 5 && await step() === 'fire'; attempt++) {
      for (let i = 0; i < 30 && await step() === 'fire'; i++) await d.frames(1);
      if (await step() !== 'fire') break;
      await aimAtStudent();
      await page.keyboard.down('1'); await d.frames(20); await page.keyboard.up('1');
    }
    report.tutorialAccepted = d.state.snapshot.accepted;
    check('step 3 completes when the released attack is accepted by the core', await step() === 'cancel' && d.state.snapshot.accepted >= 1,
      { step: await step(), accepted: d.state.snapshot.accepted, hint: await page.locator('[data-ui="tutorial-hint"]').innerText() });

    // 4. 预瞄后按空格取消
    const acceptedBefore = d.state.snapshot.accepted;
    await page.keyboard.down('2');
    await d.frames(10);
    await page.keyboard.press('Space');
    await page.keyboard.up('2');
    await d.frames(12);
    check('step 4 completes with Space while aiming, and nothing is fired', await step() === 'done' && d.state.snapshot.accepted === acceptedBefore && d.state.aim === null,
      { step: await step(), accepted: d.state.snapshot.accepted, acceptedBefore });
    report.tutorialDoneTick = d.state.snapshot.tick;
    check('tutorial walked through in about 30 seconds of game time', d.state.snapshot.tick <= 60 * 40, { tick: d.state.snapshot.tick });
    check('completion marks the tutorial as seen', await page.evaluate(() => localStorage.getItem('ustc-danmaku.tutorialSeen')) === '1');
    await page.screenshot({ path: path.join(output, 'w4-tutorial-done.png') });
    await page.locator('[data-ui="tutorial-play"]').click();
    await d.inspect();
    check('“开始正式游戏” starts the standard mode', d.state.phase === 'playing' && d.state.app.config.mode === 'standard');

    const second = await openPage(context, { qa: '1' }, 'tutorial-second-visit');
    await second.waitForSelector('.ustc-screens:not([hidden]) [data-menu="standard"]', { timeout: 30000 });
    check('the tutorial callout auto-pops only on first entry', await second.locator('[data-ui="tutorial-callout"]').count() === 0);
    await second.locator('[data-menu="tutorial"]').click();
    check('menu “新手引导” still opens the tutorial screen with skip', await second.locator('[data-ui="tutorial-start"]').isVisible()
      && await second.locator('[data-ui="tutorial-skip"]').isVisible());
    await second.locator('[data-ui="tutorial-skip"]').click();
    check('skip returns to the main menu', (await second.evaluate(() => window.__demo.inspect())).app.screen === 'main-menu');
    await context.close();
  }

  // ---------------- P + G + K：标准模式强化、画像、图鉴、档位（同一页，共享本机存储）----------------
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, offline: true });
    const page = await openPage(context, { qa: '1', seed: String(SEED) }, 'standard');
    const d = driver(page);
    await page.locator('[data-menu="standard"]').click();
    await d.inspect();
    check('standard starts with the perks flag', d.state.phase === 'playing' && d.state.app.config.flags === 1 && d.state.app.config.seedLo === SEED, d.state.app.config);
    const arena = await page.locator('#arena').boundingBox();
    const held = new Set();
    async function applyMovement(movement) {
      const desired = new Set();
      if (movement[0] > .1) desired.add('d'); if (movement[0] < -.1) desired.add('a');
      if (movement[1] > .1) desired.add('s'); if (movement[1] < -.1) desired.add('w');
      for (const key of [...held]) if (!desired.has(key)) { await page.keyboard.up(key); held.delete(key); }
      for (const key of desired) if (!held.has(key)) { await page.keyboard.down(key); held.add(key); }
    }
    async function castCourse() {
      const boss = d.state.snapshot.actors[0];
      const target = d.state.snapshot.actors.slice(1).filter(s => s.alive)
        .sort((a, b) => Math.hypot(a.x - boss.x, a.y - boss.y) - Math.hypot(b.x - boss.x, b.y - boss.y))[0];
      if (!target) return;
      await page.mouse.move(arena.x + target.x / d.state.snapshot.fieldW * arena.width, arena.y + target.y / d.state.snapshot.fieldH * arena.height);
      await page.keyboard.down('2'); await d.oneTick(); await page.keyboard.up('2'); await d.oneTick();
    }
    let lastCast = -12, lastMove = -6;
    while (d.state.phase === 'playing' && !d.state.app.perkOffer?.open && d.state.snapshot.tick < 4000) {
      budget();
      if (d.state.snapshot.tick - lastMove >= 6) { await applyMovement(direction(d.state.snapshot)); lastMove = d.state.snapshot.tick; }
      if (d.state.snapshot.wavePhase === 0 && d.state.snapshot.tick - lastCast >= 12 && d.state.snapshot.available[1]) {
        await castCourse(); lastCast = d.state.snapshot.tick; continue;
      }
      await d.oneTick();
    }
    await applyMovement([0, 0]);
    const offer = d.state.app.perkOffer;
    report.offer = { tick: d.state.snapshot.tick, offer };
    check('first wave cleared by real input and a perk offer is public', d.state.phase === 'playing' && offer?.open === true && offer.options.length >= 1, report.offer);
    await d.frames(1);
    const cards = page.locator('[data-ui="perk-bar"] button');
    const texts = await cards.allInnerTexts();
    report.perkCardTexts = texts;
    check('perk cards: one per public option, Chinese name, effect line, level / cap', await page.locator('[data-ui="perk-bar"]').isVisible()
      && texts.length === offer.options.length && offer.options.every((option, i) => texts[i].includes(option.name) && /上限 3/.test(texts[i]))
      && texts.every(text => text.split('\n').filter(Boolean).length >= 3), texts);
    const timerText = await page.locator('[data-ui="perk-timer"]').innerText();
    check('auto-pick countdown is shown', /秒后自动选第 1 项/.test(timerText), timerText);
    if (offer.options.some(option => option.id === 5)) {
      check('调课 card uses the revised “课表费用” wording', texts.some(text => /调课/.test(text) && /课表能量费用/.test(text)), texts);
    }
    await page.screenshot({ path: path.join(output, 'w4-perk-cards.png') });

    // 公开后先等过按键保护期（防止把出招键误当选择）。
    const openTick = d.state.snapshot.tick;
    while (d.state.snapshot.tick < openTick + 20 && d.state.phase === 'playing') await d.oneTick();
    const picksBefore = d.state.app.extState.perkPicks;
    const rejectedBefore = d.state.snapshot.rejected;
    const pick = offer.options[0];
    await page.keyboard.press('1');
    await d.oneTick(); await d.oneTick(); await d.oneTick();
    report.perkChosen = { slot: pick.slot, id: pick.id, name: pick.name, levels: d.state.app.extState.perkLevels, picks: d.state.app.extState.perkPicks };
    check('keyboard 1 picks the first card on the next tick', d.state.app.extState.perkPicks === picksBefore + 1
      && d.state.app.extState.perkLevels[pick.id] === pick.level + 1 && d.state.app.perkOffer.open === false
      && await page.locator('[data-ui="perk-bar"]').isHidden(), report.perkChosen);
    check('the perk key is not also treated as a skill (no aim, no rejected attack)', d.state.aim === null && d.state.snapshot.rejected === rejectedBefore,
      { aim: d.state.aim, rejected: d.state.snapshot.rejected, rejectedBefore });

    // 站着不动等 Boss 倒下。
    while (d.state.phase === 'playing' && d.state.snapshot.tick < 60 * 600) { budget(); await page.clock.runFor(400); await d.inspect(); }
    check('Boss eventually goes down', d.state.phase === 'over', { phase: d.state.phase, tick: d.state.snapshot.tick });
    const final = d.state.snapshot;
    for (let i = 0; i < 300 && await d.attr('[data-ui="persona-card"]', 'data-state') !== 'ready'; i++) await d.frames(1);
    const personaText = await page.locator('[data-ui="persona-card"]').innerText();
    report.persona = { state: await d.attr('[data-ui="persona-card"]', 'data-state'), id: await d.attr('[data-ui="persona-card"]', 'data-persona'),
      source: await d.attr('[data-ui="persona-card"]', 'data-source'), text: personaText };
    check('result card shows a “教授画像” card labelled 本地估计', report.persona.state === 'ready' && report.persona.source === 'local'
      && /本地估计/.test(personaText) && /(莽夫型|控场型|精算型|养生型|样本不足)/.test(personaText)
      && await page.locator('.demo-status-overlay [data-ui="persona-card"]').isVisible(), report.persona);
    await page.screenshot({ path: path.join(output, 'w4-persona.png') });
    const history = JSON.parse(await page.evaluate(() => localStorage.getItem('ustc-danmaku.w4.runHistory') ?? '[]'));
    check('run is recorded in local history for recommendations', history.length === 1 && history[0].mode === 'standard'
      && history[0].ticks === final.tick && history[0].kills === final.kills && history[0].outcome === 'dead', history);

    const replay = decodeReplay(base64ToBytes(await page.evaluate(() => window.__demo.lastReplayBase64())));
    const flat = expandBody(replay.body);
    let perkTick = -1;
    for (let i = 0; i < flat.length / RECORD_BYTES; i++) if (decodeRecord(flat, i * RECORD_BYTES).perkChoice === pick.slot + 1) { perkTick = i; break; }
    const result = runReplay(await loadCore(), replay, { params: patchParams });
    report.replay = { perkTick, ok: result.ok, picks: result.state.perkPicks, kills: result.kills, ticks: result.ticks };
    check('the keyboard pick is recorded in the replay and recomputes in Node', perkTick > openTick && result.ok
      && result.state.perkPicks === d.state.app.extState.perkPicks && result.state.perkLevels[pick.id] >= 1 && result.ticks === final.tick, report.replay);

    // G1：幽灵回放本机最近一局
    await page.locator('[data-overlay="to-menu"]').click();
    await page.locator('[data-menu="gallery"]').click();
    check('gallery screen replaces the placeholder', (await d.inspect()).app.screen === 'gallery' && await page.locator('[data-ui="gallery-canvas"]').isVisible());
    await page.locator('[data-gallery-speed="4"]').click();
    await page.locator('[data-ui="ghost-local"]').click();
    const galleryState = () => d.attr('[data-ui="gallery-status"]', 'data-state');
    for (let i = 0; i < 100 && await galleryState() !== 'running' && await galleryState() !== 'ended'; i++) await d.frames(1);
    for (let i = 0; i < 1500 && await galleryState() === 'running'; i++) { budget(); await page.clock.runFor(160); }
    const ghostTick = Number(await d.attr('[data-ui="gallery-status"]', 'data-tick'));
    const ghostKills = Number(await d.attr('[data-ui="gallery-status"]', 'data-kills'));
    report.ghost = { state: await galleryState(), ghostTick, ghostKills, runTick: final.tick, runKills: final.kills };
    check('ghost replay re-steps the last run tick by tick to the same tick and kills', await galleryState() === 'ended'
      && ghostTick === final.tick && ghostKills === final.kills, report.ghost);

    // G2：AI 对打，1× 与 4× 速度、暂停
    await page.locator('[data-ui="gallery-boss"]').selectOption('0');
    await page.locator('[data-ui="gallery-tier"]').selectOption('t0');
    await page.locator('[data-gallery-speed="1"]').click();
    await page.locator('[data-ui="gallery-start"]').click();
    for (let i = 0; i < 100 && await galleryState() !== 'running'; i++) await d.frames(1);
    const tickAt = async () => Number(await d.attr('[data-ui="gallery-status"]', 'data-tick'));
    const t0 = await tickAt();
    await page.clock.runFor(1000);
    const t1 = await tickAt();
    await page.locator('[data-gallery-speed="4"]').click();
    await page.clock.runFor(1000);
    const t2 = await tickAt();
    await page.locator('[data-ui="gallery-pause"]').click();
    await page.clock.runFor(500);
    const t3 = await tickAt();
    report.galleryAi = { t0, t1, t2, t3, speed1: t1 - t0, speed4: t2 - t1, caption: await page.locator('[data-ui="gallery-caption"]').innerText() };
    check('AI match plays: ~60 ticks per second at 1×, ~4× faster at 4×, frozen when paused', await galleryState() === 'running'
      && t1 - t0 >= 40 && t1 - t0 <= 80 && t2 - t1 >= 3 * (t1 - t0) - 20 && t3 === t2, report.galleryAi);
    check('gallery labels the match as AI virtual-player data', /AI 虚拟玩家/.test(report.galleryAi.caption) && /AI 虚拟玩家/.test(await page.locator('.ustc-screens').innerText()));
    await page.screenshot({ path: path.join(output, 'w4-gallery.png') });
    await page.locator('[data-ui="gallery-tier"]').selectOption('t2');
    await page.locator('[data-ui="gallery-start"]').click();
    for (let i = 0; i < 100 && await galleryState() !== 'running'; i++) await d.frames(1);
    check('gallery caption states the real tier (trained = NN student, untrained = script fallback)',
      (tierTrained('t2') ? !/尚未训练/.test(await page.locator('[data-ui="gallery-caption"]').innerText()) : /尚未训练/.test(await page.locator('[data-ui="gallery-caption"]').innerText())), await page.locator('[data-ui="gallery-caption"]').innerText());
    await page.locator('[data-ui="back"]').click();

    // K：学生档位切换
    check('main menu tier panel links to the tier screen', await page.locator('[data-ui="tier-more"]').isVisible());
    await page.locator('[data-ui="tier-more"]').click();
    check('tier screen lists 系统推荐 + t0–t4 with untrained tiers (per tiers.json) marked', (await d.inspect()).app.screen === 'tier-select'
      && await page.locator('[data-tier-card]').count() === tiersTable.length + 1
      && (await page.locator('[data-tier-card]').allInnerTexts()).filter(text => /尚未训练/.test(text)).length === expectUntrained
      && /系统推荐：/.test(await page.locator('[data-ui="tier-recommend"]').innerText()));
    const localText = await page.locator('[data-ui="tier-local"]').isVisible() ? await page.locator('[data-ui="tier-local"]').innerText() : '';
    const recText = await page.locator('[data-ui="tier-recommend"]').innerText();
    report.tierLocal = { localText, recText };
    // 应用层尚未开放写入接口时，本地估计单列并给“采用”按钮；开放后直接成为系统推荐的理由。两种情况都必须写明来源与依据。
    check('local recommendation explains itself from recent runs (本地估计 + 中位存活)',
      [localText, recText].some(text => /本地估计/.test(text) && /中位存活/.test(text)), report.tierLocal);
    await page.locator('[data-tier-card="t3"]').click();
    const actual = await page.locator('[data-ui="tier-actual"]').innerText();
    check('picking t3 is shown as selected and states the real tier (per tiers.json)', await d.attr('[data-tier-card="t3"]', 'aria-checked') === 'true'
      && /学霸班/.test(actual) && (tierTrained('t3') ? /NN/.test(actual) && !/尚未训练/.test(actual) : /尚未训练/.test(actual)), actual);
    await page.locator('[data-ui="tier-play"]').click();
    await d.inspect();
    report.tierRun = d.state.app.config;
    check('standard run actually uses tier t3 (trained = NN student flag 4, untrained = script) and the choice is stored', d.state.phase === 'playing'
      && d.state.app.config.tier?.id === 't3' && d.state.app.config.tier?.nn === tierTrained('t3') && ((d.state.app.config.flags & 4) !== 0) === tierTrained('t3')
      && await page.evaluate(() => localStorage.getItem('ustc-danmaku.studentTier')) === 't3', d.state.app.config);
    await d.frames(5);
    await page.keyboard.press('Escape');
    await page.locator('[data-overlay="to-menu"]').click();
    check('main menu tier selector reflects the change', await page.locator('[data-ui="tier-select"]').inputValue() === 't3');
    await page.locator('[data-ui="tier-more"]').click();
    await page.locator('[data-tier-card="auto"]').click();
    const recName = /系统推荐：(\S+?)（/.exec(await page.locator('[data-ui="tier-recommend"]').innerText())?.[1] ?? '';
    await page.locator('[data-ui="tier-play"]').click();
    await d.inspect();
    report.autoTier = { recName, tier: d.state.app.config.tier };
    check('switching back to 系统推荐 takes effect (run uses the recommended tier) and is stored', recName !== ''
      && d.state.app.config.tier?.label.startsWith(recName) && d.state.app.config.tier?.id !== 't3'
      && await page.evaluate(() => localStorage.getItem('ustc-danmaku.studentTier')) === 'auto', report.autoTier);
    await context.close();
  }

  // ---------------- M：手机（模拟）与减少动态效果 ----------------
  {
    const phoneUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3,
      userAgent: phoneUA, offline: true, reducedMotion: 'reduce' });
    const page = await openPage(context, { qa: '1' }, 'phone');
    const d = driver(page);
    await d.inspect();
    check('phone: callout fits the screen width', d.state.controlMode.mode === 'touch'
      && (await page.locator('[data-ui="tutorial-callout"]').boundingBox()).width <= 390);
    await page.locator('[data-ui="tutorial-callout-start"]').tap();
    await d.frames(2);
    const coachText = await page.locator('[data-ui="tutorial-coach"]').innerText();
    const box = await page.locator('[data-ui="tutorial-coach"]').boundingBox();
    check('phone: coach uses joystick wording and stays on screen', /摇杆/.test(coachText) && box.x >= 0 && box.x + box.width <= 390, { coachText, box });
    const animation = await page.locator('.w4-coach-dots span.current').evaluate(node => getComputedStyle(node).animationName);
    check('prefers-reduced-motion disables the coach pulse', animation === 'none', animation);
    await page.screenshot({ path: path.join(output, 'w4-phone-coach.png') });

    // 用 CDP 原生触摸（Chromium 模拟，不是实体手机）走完四步：摇杆走位 → 转盘按住预瞄 → 松手发射 → 上滑到取消区。
    const cdp = await context.newCDPSession(page);
    const points = new Map();
    const settle = () => new Promise(resolve => setTimeout(resolve, 25)); // 等原生触摸事件送达 DOM（游戏时钟仍暂停）
    const touch = async (type, entries = [...points]) => {
      budget();
      await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: entries.map(([id, p]) => ({ id, x: p.x, y: p.y, radiusX: 7, radiusY: 7, force: 1 })) });
      await settle();
    };
    const touchDown = async (id, p) => { points.set(id, p); await touch('touchStart'); };
    const touchMove = async (id, p) => { points.set(id, p); await touch('touchMove'); };
    const touchUp = async (id) => { const p = points.get(id); points.delete(id); await touch('touchEnd', [[id, p]]); };
    const center = async (selector) => { const b = await page.locator(selector).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
    const step = () => d.attr('[data-ui="tutorial-coach"]', 'data-step');
    const stick = await center('[data-touch="joystick-zone"]'), wheel = await center('[data-touch="wheel-trigger"]');
    await touchDown(1, stick); await touchMove(1, { x: stick.x + 50, y: stick.y });
    for (let i = 0; i < 200 && await step() === 'move'; i++) await d.frames(1);
    await touchUp(1);
    check('phone touch: joystick completes step 1', await step() === 'aim', { step: await step() });
    await touchDown(2, wheel); await touchMove(2, await center('[data-touch-skill="1"]'));
    for (let i = 0; i < 200 && await step() === 'aim'; i++) await d.frames(1);
    check('phone touch: holding a wheel sector completes step 2', await step() === 'fire' && d.state.aim !== null, { step: await step(), aim: d.state.aim });
    await touchUp(2);
    for (let attempt = 0; attempt < 5 && await step() === 'fire'; attempt++) {
      for (let i = 0; i < 40 && await step() === 'fire'; i++) await d.frames(1);
      if (await step() !== 'fire') break;
      await touchDown(2, wheel); await touchMove(2, await center('[data-touch-skill="0"]')); await d.frames(10); await touchUp(2);
    }
    await d.inspect();
    check('phone touch: releasing the wheel fires an accepted attack (step 3)', await step() === 'cancel' && d.state.snapshot.accepted >= 1,
      { step: await step(), accepted: d.state.snapshot.accepted });
    const touchAcceptedBefore = d.state.snapshot.accepted;
    await touchDown(2, wheel); await touchMove(2, await center('[data-touch-skill="1"]')); await d.frames(8);
    await touchMove(2, await center('[data-touch="cancel-zone"]')); await d.frames(4); await touchUp(2);
    await d.frames(14);
    check('phone touch: sliding up to the cancel zone completes step 4 without firing', await step() === 'done'
      && d.state.snapshot.accepted === touchAcceptedBefore && d.state.aim === null,
    { step: await step(), accepted: d.state.snapshot.accepted, touchAcceptedBefore, tick: d.state.snapshot.tick });
    report.phoneTutorialDoneTick = d.state.snapshot.tick;
    await page.screenshot({ path: path.join(output, 'w4-phone-done.png') });
    await context.close();
  }

  check('no page errors', report.errors.length === 0, report.errors);
  check('no external requests', report.externalRequests.length === 0, report.externalRequests);
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
} finally {
  await browser?.close();
  report.wallSeconds = Number(((performance.now() - started) / 1000).toFixed(1));
  writeFileSync(path.join(output, 'w4-onboarding.json'), `${JSON.stringify(report, null, 2)}\n`);
  const failed = report.checks.filter(c => !c.pass).length;
  console.log(`w4-onboarding: ${report.passed ? 'PASS' : 'FAIL'} (${report.checks.length - failed}/${report.checks.length} checks, ${report.wallSeconds}s)${report.failure ? ` — ${report.failure}` : ''}`);
  if (!report.passed) process.exitCode = 1;
}
