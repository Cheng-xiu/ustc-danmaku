// W1 网页基础验收（Playwright + 系统 Chrome，离线 file:// 单文件）。
// A. 新主菜单 → 标准模式开局 → 真实键鼠操作清第一波 → 强化公开时在最简选择条上选择 → 死亡后得到回放 →
//    在 Node 里用 packages/shared 的 runReplay 复算（击倒数、tick、状态、强化次数一致）。
// B. ?baseline=1 仍是今天的经典流程：无主菜单屏、无会话；无输入 240 tick 后的公开快照与 Node 核心直接重置/步进逐值相同。
// C. 每日一考固定 960×720、种子按本地日期且不受 ?seed= 覆盖、跑满 60 tick 后暂停返回主菜单记为弃局、不足 60 tick 的弃局不产出回放；
//    设置屏、对决大厅、多核心实例自检；全程无页面错误、无外部请求。
// D. 手机触屏（Chromium 模拟）。E. 极扁窗口下开局被核心拒绝时，原因显示在主菜单顶部。
// 另：本机存的过期档位 id 回落到“系统推荐”；成绩单脚注写明本局学生档位的实际情况。
// 只读 window.__demo.inspect() 的公开状态；不注入任何核心状态。控制器是脚本，不是真人试玩。
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadCore } from './ext-common.mjs';
import { applySetup, readExtStateBytes } from '../../packages/shared/coreSetup.mjs';
import { decodeExtState } from '../../packages/shared/extState.mjs';
import { base64ToBytes, decodeReplay, runReplay } from '../../packages/shared/replay.mjs';
// 当前内嵌补丁（服务器复算同样带补丁参数；补丁版本 >= 7 时回放头的 patchVersion 与之对应）。
const embeddedPatch = JSON.parse(readFileSync(new URL('../../apps/web/src/content/patch.json', import.meta.url), 'utf8'));
const patchParams = embeddedPatch.params ?? [];

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = path.join(root, 'build/web-validation');
mkdirSync(output, { recursive: true });
const htmlPath = path.resolve(process.argv[2] ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const SEED = 20261006;
const started = performance.now(), deadline = started + 300000;
const report = {
  method: 'Offline single HTML (file://) in system Chrome; real keyboard/mouse; clock installed and paused before navigation; only public inspect() state read. Scripted controller, not human play.',
  htmlPath, htmlSha256: createHash('sha256').update(readFileSync(htmlPath)).digest('hex'),
  checks: [], errors: [], consoleErrors: [], externalRequests: [], passed: false,
};
let browser;
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) throw Error(`${name}: ${JSON.stringify(detail)}`);
}
function budget() { if (performance.now() > deadline) throw Error('w1-modes exceeded 300-second wall-time budget.'); }

const dirs = [[0, 0], [1, 0], [Math.SQRT1_2, Math.SQRT1_2], [0, 1], [-Math.SQRT1_2, Math.SQRT1_2],
  [-1, 0], [-Math.SQRT1_2, -Math.SQRT1_2], [0, -1], [Math.SQRT1_2, -Math.SQRT1_2]];
// 与 aim-endless-smoke 相同的公开状态控制器：贴近最近学生、躲当前可见子弹。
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

async function openPage(search, { viewport = { width: 1440, height: 900 }, storedTier } = {}) {
  const context = await browser.newContext({ viewport, offline: true });
  const page = await context.newPage();
  // 模拟本机存着旧档位表里的档位 id（验证读取时回落到“系统推荐”）。
  if (storedTier !== undefined) await page.addInitScript(value => { try { localStorage.setItem('ustc-danmaku.studentTier', value); } catch {} }, storedTier);
  page.on('pageerror', error => report.errors.push({ search, error: error.message }));
  page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push({ search, text: message.text() }); });
  page.on('request', request => { if (/^https?:/.test(request.url())) report.externalRequests.push(request.url()); });
  const time = new Date('2026-12-09T10:00:00+08:00');
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1000));
  const url = pathToFileURL(htmlPath);
  for (const [key, value] of Object.entries(search)) url.searchParams.set(key, value);
  await page.goto(url.href);
  return { context, page };
}

function rawSnapshotWords(core) {
  const ptr = core._demo_snapshot(), size = core._demo_snapshot_size();
  return new DataView(core.HEAPU8.slice(ptr, ptr + size).buffer);
}

try {
  check('single HTML has no external script or stylesheet references', !/<script[^>]*\bsrc=|<link[^>]*\bhref=/i.test(readFileSync(htmlPath, 'utf8')));
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  report.browser = await browser.version();

  // ---------------- C0：不带任何参数离线打开 ----------------
  {
    const { context, page } = await openPage({});
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="standard"]', { timeout: 30000 });
    await page.clock.runFor(500);
    check('plain file:// open shows the new main menu without errors', await page.locator('[data-menu="standard"]').isVisible()
      && report.errors.length === 0, report.errors);
    await context.close();
  }

  // ---------------- A：标准模式 ----------------
  {
    const { context, page } = await openPage({ qa: '1', seed: String(SEED) }, { storedTier: 't9-stale' });
    await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
    const inspect = () => page.evaluate(() => window.__demo.inspect());
    let state = await inspect();
    check('default entry is the main menu (not baseline)', state.phase === 'menu' && state.app?.screen === 'main-menu', { phase: state.phase, app: state.app?.screen });
    const menuIds = await page.locator('[data-menu]').evaluateAll(nodes => nodes.filter(n => n.offsetParent !== null).map(n => n.dataset.menu));
    check('main menu lists standard/daily/duel/tutorial/gallery/settings in order', JSON.stringify(menuIds) === JSON.stringify(['standard', 'daily', 'duel', 'tutorial', 'gallery', 'settings']), menuIds);
    check('online-only leaderboard entry hidden while offline', await page.locator('[data-menu="leaderboard"]').count() === 0);
    check('HUD status card is suppressed behind the main menu', await page.locator('.demo-status-overlay').isHidden());
    const menuText = await page.locator('.ustc-screens').innerText();
    check('menu copy: WASD movement, mouse aims only, M mutes', /WASD/.test(menuText) && /鼠标只负责瞄准/.test(menuText) && /M/.test(menuText) && !/鼠标移动/.test(menuText));
    const tierOptions = await page.locator('[data-ui="tier-select"] option').allTextContents();
    // 档位表以 apps/web/src/content/tiers.json 为准：有模型就是 NN 学生，没有模型（非 t0）才是“尚未训练”。
    const tiersTable = JSON.parse(readFileSync(new URL('../../apps/web/src/content/tiers.json', import.meta.url), 'utf8'));
    const expectUntrained = tiersTable.filter(t => t.id !== 't0' && t.studentModelHash === null).length;
    check('tier selector falls back from a stale stored id to system recommendation (new players: t0) and labels tiers by tiers.json',
      await page.locator('[data-ui="tier-select"]').inputValue() === 'auto' && tierOptions.length === tiersTable.length + 1
      && /系统推荐 · 第0届/.test(tierOptions[0])
      && tiersTable.every((t, i) => tierOptions[i + 1].includes(t.name)
        && (t.id === 't0' ? /脚本学生/.test(tierOptions[i + 1]) : (t.studentModelHash === null ? /尚未训练/ : /NN 学生/).test(tierOptions[i + 1])))
      && tierOptions.filter(text => /尚未训练/.test(text)).length === expectUntrained
      && /推荐原因/.test(await page.locator('[data-ui="tier-note"]').innerText()), tierOptions);
    report.tierOptions = tierOptions;
    await page.screenshot({ path: path.join(output, 'w1-main-menu.png') });

    await page.locator('[data-menu="settings"]').click();
    state = await inspect();
    const muteBefore = await page.locator('[data-ui="mute"]').isChecked();
    await page.locator('[data-ui="mute"]').click();
    const muteAfter = await page.locator('[data-ui="mute"]').isChecked();
    await page.locator('[data-ui="mute"]').click();
    check('settings screen toggles mute through the audio API', state.app.screen === 'settings' && muteAfter === !muteBefore
      && await page.locator('[data-ui="mute"]').isChecked() === muteBefore && /M 键/.test(await page.locator('.ustc-screens').innerText()));
    await page.locator('[data-ui="back"]').click();
    // 对决已由 W3 的对决大厅覆盖占位屏：检查大厅元素（人机对决卡片、联网对决卡片、开始按钮），不再期望“即将推出”。
    await page.locator('[data-menu="duel"]').click();
    const duelText = await page.locator('.ustc-screens').innerText();
    check('duel menu opens the duel lobby (AI duel card + online duel card) without errors', (await inspect()).app.screen === 'duel'
      && await page.locator('.ustc-screens [data-ui="duel-ai-card"]').isVisible()
      && await page.locator('.ustc-screens [data-ui="duel-online-card"]').isVisible()
      && await page.locator('.ustc-screens [data-ui="duel-ai"]').isEnabled()
      && !/即将推出/.test(duelText) && report.errors.length === 0, duelText.slice(0, 300));
    await page.locator('[data-ui="back"]').click();

    const selfTest = await page.evaluate(() => window.__demo.selfTestInstances());
    report.multiInstance = selfTest;
    check('two extra core instances run independently without touching the live instance', selfTest.stepsA === 120 && selfTest.stepsB === 120
      && selfTest.tickA === 120 && selfTest.tickB === 120 && selfTest.flagsA === 1 && selfTest.flagsB === 0
      && selfTest.hashA !== selfTest.hashB && selfTest.separateMemory === true && selfTest.mainUnchanged === true, selfTest);

    await page.locator('[data-menu="standard"]').click();
    state = await inspect();
    const cfg = state.app.config;
    check('standard starts playing with perks flag, patch v7, script tier and the QA seed', state.phase === 'playing'
      && state.snapshot.tick === 0 && cfg.mode === 'standard' && cfg.flags === 1 && cfg.patchVersion === embeddedPatch.version && cfg.seedLo === SEED
      && cfg.tier?.id === 't0' && cfg.tier?.nn === false && state.app.screen === null && await page.locator('.ustc-screens').isHidden(), cfg);
    const arena = await page.locator('#arena').boundingBox();
    check('standard uses the window-aspect equal-area field', Math.abs(cfg.fieldW / cfg.fieldH - arena.width / arena.height) < .002
      && Math.abs(cfg.fieldW * cfg.fieldH - 960 * 720) < 1, { cfg, arena });

    const held = new Set();
    async function applyMovement(movement) {
      const desired = new Set();
      if (movement[0] > .1) desired.add('d'); if (movement[0] < -.1) desired.add('a');
      if (movement[1] > .1) desired.add('s'); if (movement[1] < -.1) desired.add('w');
      for (const key of [...held]) if (!desired.has(key)) { await page.keyboard.up(key); held.delete(key); }
      for (const key of desired) if (!held.has(key)) { await page.keyboard.down(key); held.add(key); }
    }
    async function oneTick() {
      const before = state.snapshot.tick;
      for (let attempts = 0; attempts < 6; ++attempts) {
        budget(); await page.clock.runFor(16);
        state = await inspect();
        if (state.phase !== 'playing') return;
        if (state.snapshot.tick > before) return;
      }
      throw Error(`tick ${before} did not advance`);
    }
    async function castCourse() {
      const boss = state.snapshot.actors[0];
      const target = state.snapshot.actors.slice(1).filter(s => s.alive)
        .sort((a, b) => Math.hypot(a.x - boss.x, a.y - boss.y) - Math.hypot(b.x - boss.x, b.y - boss.y))[0];
      if (!target) return;
      await page.mouse.move(arena.x + target.x / state.snapshot.fieldW * arena.width, arena.y + target.y / state.snapshot.fieldH * arena.height);
      await page.keyboard.down('2'); await oneTick(); await page.keyboard.up('2'); await oneTick();
    }
    let lastCast = -12, lastMove = -6;
    while (state.phase === 'playing' && !state.app.perkOffer?.open && state.snapshot.tick < 4000) {
      budget();
      if (state.snapshot.tick - lastMove >= 6) { await applyMovement(direction(state.snapshot)); lastMove = state.snapshot.tick; }
      if (state.snapshot.wavePhase === 0 && state.snapshot.tick - lastCast >= 12 && state.snapshot.available[1]) {
        await castCourse(); lastCast = state.snapshot.tick; continue;
      }
      await oneTick();
    }
    await applyMovement([0, 0]);
    report.clear = { tick: state.snapshot.tick, kills: state.snapshot.kills, wavesCleared: state.snapshot.wavesCleared, perkOffer: state.app.perkOffer };
    check('first wave cleared by real input and a perk offer is public', state.phase === 'playing' && state.snapshot.wavesCleared === 1
      && state.app.perkOffer?.open === true && state.app.perkOffer.options.length >= 1, report.clear);
    const offer = state.app.perkOffer;
    await page.clock.runFor(16); // 让 RAF 把选择条画出来（不保证推进 tick）
    const buttons = page.locator('[data-ui="perk-bar"] button');
    check('minimal perk bar shows the offered perks with contract names', await page.locator('[data-ui="perk-bar"]').isVisible()
      && await buttons.count() === offer.options.length
      && (await buttons.first().innerText()).includes(offer.options[0].name), { offer, texts: await buttons.allTextContents() });
    await page.screenshot({ path: path.join(output, 'w1-perk-bar.png') });
    const pick = offer.options[offer.options.length - 1];
    const picksBefore = state.app.extState.perkPicks;
    await buttons.nth(offer.options.length - 1).click();
    await oneTick();
    state = await inspect();
    report.perkChosen = { slot: pick.slot, id: pick.id, name: pick.name, tick: state.snapshot.tick, levels: state.app.extState.perkLevels };
    check('choosePerk enters the world on the next tick', state.app.extState.perkPicks === picksBefore + 1
      && state.app.extState.perkLevels[pick.id] === pick.level + 1 && state.app.perkOffer.open === false
      && await page.locator('[data-ui="perk-bar"]').isHidden(), report.perkChosen);

    // 站着不动等 Boss 倒下（脚本学生会持续开火）。
    while (state.phase === 'playing' && state.snapshot.tick < 60 * 600) {
      budget();
      await page.clock.runFor(400);
      state = await inspect();
    }
    check('Boss eventually goes down and the run ends', state.phase === 'over' && state.snapshot.status !== 0, { phase: state.phase, tick: state.snapshot.tick });
    const run = state.app.lastRun;
    report.run = run;
    check('run end produced a replay header matching the final snapshot', run && run.header.outcome === 'dead' && run.header.mode === 'standard'
      && run.header.ticks === state.snapshot.tick && run.header.clientKills === state.snapshot.kills
      && run.header.endStatus === state.snapshot.status && run.header.flags === 1 && run.header.seedLo === SEED, run);
    check('over card offers “返回主菜单”', await page.locator('[data-overlay="to-menu"]').isVisible());
    const footnote = await page.locator('.demo-overlay-footnote').innerText();
    report.overFootnote = footnote;
    check('result card footnote states this round’s actual student tier (script fallback)', /第0届·旁听生/.test(footnote) && /脚本 AI/.test(footnote) && !/NN 策略/.test(footnote), footnote);
    await page.screenshot({ path: path.join(output, 'w1-over.png') });

    const replay = decodeReplay(base64ToBytes(await page.evaluate(() => window.__demo.lastReplayBase64())));
    // 服务器式复算：期望配置哈希由 Node 端自己按 §3.2 顺序（默认配置 → flags/补丁 → 缩放）算出，不信任回放头。
    const trusted = await loadCore();
    applySetup(trusted, { flags: 1, patchVersion: embeddedPatch.version, params: patchParams });
    check('Node core accepts the replay field size', trusted._demo_reset_sized(replay.header.seedLo, replay.header.seedHi, replay.header.students, replay.header.fieldW, replay.header.fieldH) === 1);
    const expectedConfigHash = decodeExtState(readExtStateBytes(trusted)).configHash;
    const core = await loadCore();
    const result = runReplay(core, replay, { params: patchParams, expectedConfigHash });
    report.recompute = { ok: result.ok, ticks: result.ticks, kills: result.kills, status: result.status, gpaHundredths: result.gpaHundredths,
      perkPicks: result.state.perkPicks, mismatches: result.mismatches, expectedConfigHash, headerConfigHash: replay.header.configHash,
      bodyBytes: replay.body.length };
    check('runReplay in Node recomputes kills, ticks, status, GPA and perk picks exactly', result.ok && result.mismatches.length === 0
      && result.ticks === state.snapshot.tick && result.kills === state.snapshot.kills && result.status === state.snapshot.status
      && result.gpaHundredths === state.snapshot.gpaHundredths && result.state.perkPicks === state.app.extState.perkPicks
      && result.state.perkLevels.join() === state.app.extState.perkLevels.join(), report.recompute);

    await page.locator('[data-overlay="to-menu"]').click();
    state = await inspect();
    check('return to main menu from the result card', state.phase === 'menu' && state.app.screen === 'main-menu' && await page.locator('.demo-status-overlay').isHidden());

    // ---------------- C：每日一考 + 暂停回菜单 = 弃局 ----------------
    await page.locator('[data-menu="daily"]').click();
    state = await inspect();
    check('daily uses a fixed 960×720 field, perks flag and fixed t0 tier', state.phase === 'playing' && state.app.config.mode === 'daily'
      && state.snapshot.fieldW === 960 && state.snapshot.fieldH === 720 && state.app.config.flags === 1 && state.app.config.tier?.id === 't0', state.app.config);
    // 每日一考种子 = 页面本地日期 YYYY-MM-DD 的 FNV-1a；QA 的 ?seed= 不得覆盖它（全服同一种子）。
    const localDate = await page.evaluate(() => { const d = new Date(), p = v => String(v).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; });
    let dailyHash = 0x811c9dc5;
    for (const ch of localDate) { dailyHash ^= ch.charCodeAt(0); dailyHash = Math.imul(dailyHash, 0x01000193) >>> 0; }
    report.daily = { localDate, expectedSeedLo: dailyHash, seedLo: state.app.config.seedLo, seedHi: state.app.config.seedHi };
    check('daily seed is the local-date FNV-1a and ignores the QA ?seed= override', state.app.config.seedLo === dailyHash
      && state.app.config.seedHi === 0 && state.app.config.seedLo !== SEED, report.daily);
    // 弃局至少 60 tick（1 秒）才产出回放（更短的弃局不留存、不上传）：先跑约 90 tick 再暂停。
    for (let i = 0; i < 95; i++) await page.clock.runFor(16);
    await page.keyboard.press('Escape');
    state = await inspect();
    check('daily run reached ≥60 ticks before pausing (abandon replays need at least 1 s)', state.snapshot.tick >= 60, { tick: state.snapshot.tick });
    check('pause card shows “返回主菜单”', state.phase === 'paused' && await page.locator('[data-overlay="to-menu"]').isVisible());
    const pausedTick = state.snapshot.tick;
    await page.locator('[data-overlay="to-menu"]').click();
    state = await inspect();
    check('leaving a paused daily run records an abandon replay', state.phase === 'menu' && state.app.lastRun?.header.outcome === 'abandon'
      && state.app.lastRun.header.mode === 'daily' && state.app.lastRun.header.ticks === pausedTick && state.app.lastRun.header.fieldW === 960, state.app.lastRun);
    const abandoned = decodeReplay(base64ToBytes(await page.evaluate(() => window.__demo.lastReplayBase64())));
    const abandonResult = runReplay(await loadCore(), abandoned, { params: patchParams });
    check('abandon replay also recomputes', abandonResult.ok && abandonResult.ticks === pausedTick, { ok: abandonResult.ok, mismatches: abandonResult.mismatches });
    // 不足 60 tick 的弃局不产出回放：刚开局几帧就回菜单，最近一局仍是上面的每日一考弃局。
    await page.locator('[data-menu="standard"]').click();
    for (let i = 0; i < 5; i++) await page.clock.runFor(16);
    await page.keyboard.press('Escape');
    await page.locator('[data-overlay="to-menu"]').click();
    state = await inspect();
    report.shortAbandon = { phase: state.phase, lastRun: state.app.lastRun?.header ?? null };
    check('an abandon shorter than 60 ticks produces no replay (last run is still the daily abandon)', state.phase === 'menu'
      && state.app.lastRun?.header.mode === 'daily' && state.app.lastRun.header.ticks === pausedTick, report.shortAbandon);
    await context.close();
  }

  // ---------------- D：手机触屏（Chromium 模拟，不是实体手机）----------------
  {
    const phoneUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3, userAgent: phoneUA, offline: true });
    const page = await context.newPage();
    page.on('pageerror', error => report.errors.push({ search: 'phone', error: error.message }));
    const url = pathToFileURL(htmlPath); url.searchParams.set('qa', '1');
    await page.goto(url.href);
    await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
    let state = await page.evaluate(() => window.__demo.inspect());
    check('phone: main menu in touch mode with joystick copy', state.controlMode.mode === 'touch' && state.app.screen === 'main-menu'
      && (await page.locator('.ustc-screens [data-ui="controls-toggle"]').innerText()).includes('触屏')
      && /摇杆/.test(await page.locator('.ustc-screens').innerText()), state.controlMode);
    await page.screenshot({ path: path.join(output, 'w1-main-menu-phone.png') });
    await page.locator('[data-menu="standard"]').tap();
    await page.waitForTimeout(200);
    state = await page.evaluate(() => window.__demo.inspect());
    check('phone: tapping 开始游戏 starts standard with touch controls visible', state.phase === 'playing' && state.app.config?.mode === 'standard'
      && await page.locator('[data-touch="controls"]').isVisible(), { phase: state.phase });
    await context.close();
  }

  // ---------------- E：菜单开局被核心拒绝（极扁窗口，场地比例超过核心允许范围）----------------
  {
    const { context, page } = await openPage({ qa: '1' }, { viewport: { width: 1600, height: 260 } });
    await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
    const arena = await page.locator('#arena').boundingBox();
    await page.locator('[data-menu="standard"]').click();
    const state = await page.evaluate(() => window.__demo.inspect());
    const notice = page.locator('[data-ui="screen-notice"]');
    report.rejectedStart = { arena, phase: state.phase, screen: state.app.screen, config: state.app.config,
      notice: await notice.count() ? await notice.innerText() : null };
    check('a start the core rejects stays on the main menu and shows the reason there (HUD card is hidden in menu)',
      state.phase === 'menu' && state.app.screen === 'main-menu' && state.app.config === null
      && await notice.isVisible() && /窗口空间不足/.test(await notice.innerText()), report.rejectedStart);
    await page.locator('[data-menu="settings"]').click();
    check('the notice clears when navigating to another screen', !(await notice.isVisible()));
    await context.close();
  }

  // ---------------- B：?baseline=1 ----------------
  {
    const { context, page } = await openPage({ qa: '1', baseline: '1' });
    await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
    const inspect = () => page.evaluate(() => window.__demo.inspect());
    let state = await inspect();
    check('baseline has no main-menu screen, no session hooks and the classic start card', state.phase === 'menu' && !('app' in state)
      && await page.locator('.ustc-screens').count() === 0 && await page.locator('.ustc-widgets').count() === 0
      && await page.locator('[data-overlay="to-menu"]').count() === 0
      && await page.locator('.demo-status-overlay').isVisible() && /开始试玩/.test(await page.locator('[data-overlay="action"]').innerText())
      && /学生当前使用脚本 AI。/.test(await page.locator('.demo-overlay-footnote').innerText())
      && typeof (await page.evaluate(() => window.__demo.lastReplayBase64)) === 'undefined');
    await page.locator('[data-overlay="action"]').click();
    state = await inspect();
    const fieldW = state.snapshot.fieldW, fieldH = state.snapshot.fieldH;
    while (state.snapshot.tick < 240) {
      budget(); await page.clock.runFor(16); state = await inspect();
      if (state.snapshot.tick > 240) throw Error('overshot 240');
    }
    const core = await loadCore();
    check('Node core resets with the same classic seed and field', core._demo_reset_sized(SEED, 0, 3, fieldW, fieldH) === 1);
    for (let i = 0; i < 240; i++) core._demo_step(0, 0, 0, 0, 0, 0);
    const words = rawSnapshotWords(core);
    const u = w => words.getUint32(w * 4, true), f = w => words.getFloat32(w * 4, true);
    const actorWord = u(40) / 4;
    const nodeActors = Array.from({ length: u(6) + 1 }, (_, i) => ({ x: f(actorWord + i * 10 + 2), y: f(actorWord + i * 10 + 3), hp: u(actorWord + i * 10 + 5) }));
    const browserActors = state.snapshot.actors.map(a => ({ x: a.x, y: a.y, hp: a.hp }));
    report.baseline = { tick: state.snapshot.tick, fieldW, fieldH, browserActors, nodeActors, energy: [state.snapshot.energy, u(10)],
      bullets: [state.snapshot.bullets.length, u(7)], seed: state.snapshot.seed };
    check('baseline 240 idle ticks equal a plain core reset/step (no ext setup) value for value',
      state.snapshot.tick === u(3) && state.snapshot.energy === words.getInt32(40, true) && state.snapshot.bullets.length === u(7)
      && state.snapshot.studentHits === u(25) && state.snapshot.bossHits === u(24) && state.snapshot.seed === String(SEED)
      && JSON.stringify(browserActors) === JSON.stringify(nodeActors), report.baseline);
    await context.close();
  }

  check('offline browser makes no external HTTP requests', report.externalRequests.length === 0, report.externalRequests);
  check('no runtime page errors or console errors', report.errors.length === 0 && report.consoleErrors.length === 0, { errors: report.errors, console: report.consoleErrors });
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  report.elapsedSeconds = (performance.now() - started) / 1000;
  writeFileSync(path.join(output, 'w1-modes.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, failure: report.failure,
    clear: report.clear, perkChosen: report.perkChosen, recompute: report.recompute, multiInstance: report.multiInstance,
    errors: report.errors, consoleErrors: report.consoleErrors, elapsedSeconds: report.elapsedSeconds,
    report: path.join(output, 'w1-modes.json') }, null, 2));
  await browser?.close();
}
