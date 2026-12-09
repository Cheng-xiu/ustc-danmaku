// 可玩性与上手自动走查（Playwright + 系统 Chrome，离线 file:// 单文件；时钟安装并暂停后逐帧推进）。
// 桌面 1440×900（键鼠）与手机 390×844（Chromium 触屏模拟，iPhone UA；不是实体手机）各走一遍：
//   首次打开（新手引导提示、可跳过）→ 主菜单（开始游戏在首屏、四招介绍、档位与系统推荐）→ 标准模式（顶部栏、静音开关、
//   强化三选一卡片、Boss 倒下后的成绩单与教授画像、醒目的“再来一局”）→ 每日一考（离线）→ 人机对决 → AI 图鉴 → 设置 → 新手引导屏。
// 断言：关键元素可见、无控制台错误与页面异常、无横向滚动条、手机上关键按钮 ≥ 40px。截图存 build/ux/<tag>/。
// 控制器是脚本（只读 window.__demo.inspect() 的公开状态与 DOM），不是真人试玩。
// 用法：node tests/web/ux-flow.mjs [html] [--tag=after] [--only=desktop|phone|phone360|phone375] [--soft]（--soft：失败也走完，供截图审查）。
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1];
const soft = args.includes('--soft');
const tag = flag('tag') ?? 'after';
const only = flag('only');
const htmlPath = path.resolve(args.find((arg) => !arg.startsWith('--')) ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const shots = path.join(root, 'build/ux', tag);
mkdirSync(shots, { recursive: true });
const SEED = 20261006;
const started = performance.now(), deadline = started + 600000;
const report = {
  method: 'Offline single HTML (file://) in system Chrome; clock installed and paused; scripted controller reads only public inspect() state and DOM. Automated walkthrough + screenshot review, NOT human play. Phone = Chromium touch emulation, not a physical phone.',
  htmlPath, htmlSha256: createHash('sha256').update(readFileSync(htmlPath)).digest('hex'), tag,
  checks: [], errors: [], consoleErrors: [], externalRequests: [], screenshots: [], metrics: {}, passed: false,
};
let browser;
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) {
    console.error(`FAIL ${name} ${detail === undefined ? '' : JSON.stringify(detail).slice(0, 600)}`);
    if (!soft) throw Error(`${name}: ${JSON.stringify(detail)}`);
  }
}
function budget() { if (performance.now() > deadline) throw Error('ux-flow exceeded 600-second wall-time budget.'); }

const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const VIEWPORTS = {
  desktop: { viewport: { width: 1440, height: 900 }, offline: true },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3, userAgent: PHONE_UA, offline: true },
  // 小屏手机（紧凑走查：只走每日一考与人机对决开局，检查固定 960×720 场地、转盘、摇杆、对决面板不重叠）。
  phone360: { viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3, userAgent: PHONE_UA, offline: true, compact: true },
  phone375: { viewport: { width: 375, height: 667 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, userAgent: PHONE_UA, offline: true, compact: true },
};

const dirs = [[0, 0], [1, 0], [Math.SQRT1_2, Math.SQRT1_2], [0, 1], [-Math.SQRT1_2, Math.SQRT1_2],
  [-1, 0], [-Math.SQRT1_2, -Math.SQRT1_2], [0, -1], [Math.SQRT1_2, -Math.SQRT1_2]];
// 与 w4-onboarding 相同的公开状态控制器：贴近最近学生、躲当前可见子弹。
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

/** 一个视口的一次完整走查。 */
async function walk(kind) {
  const { compact = false, ...contextOptions } = VIEWPORTS[kind];
  const phone = kind.startsWith('phone');
  const metrics = report.metrics[kind] = {};
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push({ kind, error: error.message }));
  page.on('console', (message) => { if (message.type() === 'error') report.consoleErrors.push({ kind, text: message.text() }); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) report.externalRequests.push(request.url()); });
  await page.clock.install({ time: new Date('2026-12-09T10:00:00+08:00') });
  await page.clock.pauseAt(new Date('2026-12-09T10:00:01+08:00'));
  let shotIndex = 0;
  const shot = async (name) => {
    const file = path.join(shots, `${kind}-${String(++shotIndex).padStart(2, '0')}-${name}.png`);
    await page.screenshot({ path: file, scale: 'css' });
    report.screenshots.push(path.relative(root, file).replaceAll('\\', '/'));
  };
  const press = (locator) => phone ? locator.tap() : locator.click();
  const inspect = () => page.evaluate(() => window.__demo.inspect());
  const frames = async (count) => { for (let i = 0; i < count; i++) { budget(); await page.clock.runFor(16); } return inspect(); };
  const open = async () => {
    const url = pathToFileURL(htmlPath);
    url.searchParams.set('qa', '1');
    url.searchParams.set('seed', String(SEED));
    await page.goto(url.href);
    await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="standard"]', { timeout: 30000 });
  };
  /** 页面本身与可见滚动层都没有横向溢出。 */
  const noHorizontalScroll = async (where) => {
    const overflow = await page.evaluate(() => {
      const list = [];
      const doc = document.documentElement;
      if (doc.scrollWidth > window.innerWidth + 1) list.push({ el: 'html', scrollWidth: doc.scrollWidth, width: window.innerWidth });
      if (document.body.scrollWidth > window.innerWidth + 1) list.push({ el: 'body', scrollWidth: document.body.scrollWidth, width: window.innerWidth });
      for (const node of document.querySelectorAll('.ustc-screens, .ustc-screen-card, .demo-status-overlay, .demo-status-card, #hud, #arena')) {
        const el = /** @type {HTMLElement} */ (node);
        if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') continue;
        if (el.scrollWidth > el.clientWidth + 1) list.push({ el: el.className || el.id, scrollWidth: el.scrollWidth, width: el.clientWidth });
      }
      return list;
    });
    check(`${kind} ${where}: no horizontal scrollbar`, overflow.length === 0, overflow);
  };
  /** 手机：容器内所有可见按钮（及给定的额外元素）≥ 40×40 CSS px。 */
  const bigEnough = async (where, selector) => {
    if (!phone) return;
    const small = await page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((node) => {
      const el = /** @type {HTMLElement} */ (node);
      if (el.offsetParent === null || el.closest('[hidden]')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.height < 40 || r.width < 40);
    }).map((node) => {
      const r = node.getBoundingClientRect();
      return { ui: node.dataset.ui ?? node.dataset.menu ?? node.dataset.overlay ?? node.className, text: node.textContent.trim().slice(0, 16), w: Math.round(r.width), h: Math.round(r.height) };
    }), selector);
    check(`${kind} ${where}: key buttons are at least 40px on phone`, small.length === 0, small);
  };
  /**
   * 手机固定场地（每日一考、对决）：战场按与 render/fieldLayout.ts 相同的规则贴顶摆放，
   * 场地下沿与 Boss 都落在摇杆、转盘上沿之上（几何换算，不读 WebGL 像素；画面另以截图人工复核）。
   */
  const fixedFieldClear = async (where, snapshot) => {
    if (!phone) return;
    const arena = await page.locator('#arena').boundingBox();
    const wheel = await page.locator('[data-touch="skill-wheel"]').boundingBox();
    const stick = await page.locator('[data-touch="joystick-base"]').boundingBox();
    const scale = Math.min(arena.width / snapshot.fieldW, arena.height / snapshot.fieldH);
    const fieldBottom = arena.y + snapshot.fieldH * scale;
    const boss = snapshot.actors[0];
    const bossBottom = arena.y + (boss.y + boss.radius) * scale;
    const controlsTop = Math.min(wheel.y, stick.y);
    check(`${kind} ${where}: fixed field sits above the joystick and skill wheel`, snapshot.fieldW === 960 && snapshot.fieldH === 720
      && fieldBottom <= controlsTop && bossBottom <= controlsTop,
    { arena, fieldBottom: Math.round(fieldBottom), bossBottom: Math.round(bossBottom), wheelTop: Math.round(wheel.y), stickTop: Math.round(stick.y) });
  };
  /** 元素在首屏（不滚动即可见、完整落在视口内）。 */
  const inFirstScreen = async (selector) => {
    const box = await page.locator(selector).first().boundingBox();
    const view = page.viewportSize();
    return !!box && box.y >= 0 && box.x >= 0 && box.y + box.height <= view.height && box.x + box.width <= view.width;
  };

  // ---------- 1. 首次打开 ----------
  /** 每日一考与人机对决开局（完整走查接在暂停卡之后；紧凑走查直接从主菜单开始）。 */
  async function dailyAndDuel(fromPause) {
    let state;
    if (!fromPause) state = await inspect();
    state = await inspect();
    check(`${kind} back to main menu`, state.phase === 'menu' && state.app.screen === 'main-menu', state.app.screen);
    const dailyHint = await page.locator('[data-menu="daily"]').innerText();
    check(`${kind} daily: offline entry explains it is local-only`, /离线|本机/.test(dailyHint), dailyHint);
    await press(page.locator('[data-menu="daily"]'));
    state = await frames(30);
    check(`${kind} daily: offline daily starts a local round`, state.phase === 'playing' && state.app.config?.mode === 'daily', state.app.config?.mode);
    check(`${kind} daily: top bar names the mode`, (await page.locator('#hud [data-ui="phase"]').innerText()).includes('每日一考'));
    await noHorizontalScroll('daily');
    await fixedFieldClear('daily', state.snapshot);
    await shot('daily');
    await press(page.locator('#hud [data-ui="pause"]'));
    await frames(1);
    await press(page.locator('.demo-status-overlay [data-overlay="to-menu"]'));

    // ---------- 5. 人机对决 ----------
    await press(page.locator('[data-menu="duel"]'));
    check(`${kind} duel lobby: AI duel button visible`, await page.locator('[data-ui="duel-ai"]').isVisible());
    await noHorizontalScroll('duel lobby');
    await bigEnough('duel lobby', '.ustc-screens button');
    await shot('duel-lobby');
    await press(page.locator('[data-ui="duel-ai"]'));
    await page.waitForFunction(() => window.__duel?.inspect().stage === 'playing', null, { timeout: 30000, polling: 50 });
    state = await frames(90);
    check(`${kind} duel: AI duel playing with the opponent panel`, state.phase === 'playing' && state.app.config?.mode === 'duel'
      && await page.locator('[data-ui="duel-panel"]').isVisible());
    await noHorizontalScroll('duel');
    await fixedFieldClear('duel', state.snapshot);
    if (phone) {
      const arena = await page.locator('#arena').boundingBox();
      const fieldBottom = arena.y + 720 * Math.min(arena.width / 960, arena.height / 720);
      const panelBox = await page.locator('[data-ui="duel-panel"]').boundingBox();
      const stick = await page.locator('[data-touch="joystick-base"]').boundingBox();
      const wheel = await page.locator('[data-touch="skill-wheel"]').boundingBox();
      const clearOf = (a, b) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      check(`${kind} duel: opponent panel sits below the field, clear of joystick and wheel`, panelBox.y >= fieldBottom - .5
        && clearOf(panelBox, stick) && clearOf(panelBox, wheel), { panelBox, fieldBottom: Math.round(fieldBottom), stick, wheel });
    }
    await shot('duel-playing');
  }

  await open();
  if (compact) {
    await press(page.locator('[data-ui="tutorial-callout-skip"]'));
    await dailyAndDuel(false);
    check(`${kind}: no page errors`, report.errors.filter((e) => e.kind === kind).length === 0, report.errors);
    check(`${kind}: no console errors`, report.consoleErrors.filter((e) => e.kind === kind).length === 0, report.consoleErrors);
    await context.close();
    return;
  }
  let state = await inspect();
  check(`${kind} first open: main menu with an auto tutorial callout`, state.phase === 'menu' && state.app.screen === 'main-menu'
    && await page.locator('[data-ui="tutorial-callout"]').isVisible());
  check(`${kind} first open: “开始游戏” is in the first screen without scrolling`, await inFirstScreen('[data-menu="standard"]'),
    await page.locator('[data-menu="standard"]').boundingBox());
  check(`${kind} first open: tutorial start and skip are both in the first screen`, await inFirstScreen('[data-ui="tutorial-callout-start"]')
    && await inFirstScreen('[data-ui="tutorial-callout-skip"]'));
  await noHorizontalScroll('first open');
  await bigEnough('first open', '.ustc-screens button, .ustc-screens select');
  await shot('first-open');

  // ---------- 2. 主菜单 ----------
  await press(page.locator('[data-ui="tutorial-callout-skip"]'));
  check(`${kind} menu: callout can be dismissed`, await page.locator('[data-ui="tutorial-callout"]').count() === 0);
  const menuText = await page.locator('.ustc-screens').innerText();
  metrics.menuTextChars = menuText.replace(/\s+/g, '').length;
  check(`${kind} menu: four skill guides with the restored themed names`, await page.locator('.ustc-screens .demo-skill-guide').count() === 4
    && ['绿色圆圈好辣', '课表华容道', '绩点淘金', '绩点淋浴'].every((name) => menuText.includes(name)), menuText.slice(0, 400));
  check(`${kind} menu: tier selector with a system recommendation and its reason`, await page.locator('[data-ui="tier-select"]').isVisible()
    && /系统推荐/.test(await page.locator('[data-ui="tier-select"]').innerText()) && /推荐原因/.test(await page.locator('[data-ui="tier-note"]').innerText()));
  check(`${kind} menu: no stale placeholder wording`, !/即将推出|尚在开发/.test(menuText), menuText.slice(0, 200));
  const guideTitles = await page.locator('.ustc-screens .demo-skill-guide strong').allInnerTexts();
  check(`${kind} menu: skill cards are headed by the themed names, not by purpose words`, guideTitles.length === 4
    && ['绿色圆圈好辣', '课表华容道', '绩点淘金', '绩点淋浴'].every((name, i) => guideTitles[i].includes(name)), guideTitles);
  const notes = await page.locator('[data-ui="tier-note"]').innerText();
  check(`${kind} menu: recommendation reason has no doubled colon prefix`, !/推荐原因：\s*\S{2,6}[:：]/.test(notes), notes);
  check(`${kind} menu: exactly one solid primary call to action (开始游戏)`, await page.locator('.ustc-screens .ustc-menu-button.primary').count() === 1);
  await noHorizontalScroll('menu');
  await shot('menu-top');
  await page.locator('.ustc-screens .demo-skill-guide').first().scrollIntoViewIfNeeded();
  await shot('menu-skills');
  await page.locator('[data-ui="tier-select"]').scrollIntoViewIfNeeded();
  await shot('menu-tier');
  await page.evaluate(() => { document.querySelector('.ustc-screens').scrollTop = 0; });

  // ---------- 3. 标准模式一局 ----------
  await press(page.locator('[data-menu="standard"]'));
  state = await frames(2);
  check(`${kind} standard: round starts playing in standard mode`, state.phase === 'playing' && state.app.config?.mode === 'standard', state.app.config?.mode);
  check(`${kind} standard: top bar shows GPA, energy and shared CD`, await page.locator('#hud [data-ui="gpa"]').isVisible()
    && await page.locator('#hud [data-ui="energy-text"]').isVisible() && await page.locator('#hud [data-ui="cd-text"]').isVisible());
  // 声音开关：键鼠在顶部栏；触屏顶部栏空间有限，放在暂停卡/成绩单右上角（下面暂停时检查）。
  const toggleWorks = async (where, button, expectPhase) => {
    check(`${kind} ${where}: sound on/off toggle visible`, await button.count() === 1 && await button.isVisible());
    if (!await button.count()) return;
    const before = await button.getAttribute('aria-pressed');
    await press(button);
    const after = await button.getAttribute('aria-pressed');
    await press(button);
    check(`${kind} ${where}: sound toggle flips mute and back without changing phase`, before !== after
      && await button.getAttribute('aria-pressed') === before && (await inspect()).phase === expectPhase, { before, after });
  };
  if (!phone) await toggleWorks('standard top bar', page.locator('#hud [data-ui="sound-toggle"]'), 'playing');
  if (phone) {
    check(`${kind} standard: touch joystick and skill wheel visible`, await page.locator('[data-touch="controls"]').isVisible()
      && await page.locator('[data-touch="wheel-trigger"]').isVisible());
    // 转盘与摇杆不应被强化卡片/提示等遮挡：这里先确认它们都在视口内。
    const wheel = await page.locator('[data-touch="skill-wheel"]').boundingBox();
    const view = page.viewportSize();
    check(`${kind} standard: skill wheel fully on screen`, wheel && wheel.x >= 0 && wheel.x + wheel.width <= view.width && wheel.y + wheel.height <= view.height, wheel);
  }
  await bigEnough('standard HUD', '#hud .demo-system-buttons button, .demo-touch-cancel');
  await noHorizontalScroll('standard');
  await shot('standard-start');

  // 真实键盘清第一波（手机：触屏模式下键盘移动仍优先，1—4 键按朝向预瞄）。
  const arena = await page.locator('#arena').boundingBox();
  const held = new Set();
  const applyMovement = async (movement) => {
    const desired = new Set();
    if (movement[0] > .1) desired.add('d'); if (movement[0] < -.1) desired.add('a');
    if (movement[1] > .1) desired.add('s'); if (movement[1] < -.1) desired.add('w');
    for (const key of [...held]) if (!desired.has(key)) { await page.keyboard.up(key); held.delete(key); }
    for (const key of desired) if (!held.has(key)) { await page.keyboard.down(key); held.add(key); }
  };
  const oneTick = async () => {
    const before = state.snapshot.tick;
    for (let attempts = 0; attempts < 6; ++attempts) {
      budget(); await page.clock.runFor(16);
      state = await inspect();
      if (state.phase !== 'playing' || state.snapshot.tick > before) return;
    }
  };
  let lastCast = -12, lastMove = -6, aimShot = false;
  while (state.phase === 'playing' && !state.app.perkOffer?.open && state.snapshot.tick < 5000) {
    budget();
    if (state.snapshot.tick - lastMove >= 6) { await applyMovement(direction(state.snapshot)); lastMove = state.snapshot.tick; }
    if (state.snapshot.wavePhase === 0 && state.snapshot.tick - lastCast >= 12 && state.snapshot.available[1]) {
      const boss = state.snapshot.actors[0];
      const target = state.snapshot.actors.slice(1).filter((s) => s.alive)
        .sort((a, b) => Math.hypot(a.x - boss.x, a.y - boss.y) - Math.hypot(b.x - boss.x, b.y - boss.y))[0];
      if (target) {
        if (!phone) await page.mouse.move(arena.x + target.x / state.snapshot.fieldW * arena.width, arena.y + target.y / state.snapshot.fieldH * arena.height);
        await page.keyboard.down('2'); await oneTick();
        if (!aimShot) { aimShot = true; await shot('standard-aiming'); }
        await page.keyboard.up('2'); await oneTick();
        lastCast = state.snapshot.tick;
        continue;
      }
    }
    await oneTick();
  }
  await applyMovement([0, 0]);
  metrics.perkOfferTick = state.snapshot.tick;
  const offerOpen = state.phase === 'playing' && state.app.perkOffer?.open === true;
  check(`${kind} standard: first wave cleared by scripted input and the perk offer opens`, offerOpen, { phase: state.phase, tick: state.snapshot.tick });
  if (offerOpen) {
    await frames(1);
    const panel = page.locator('[data-ui="perk-bar"]');
    check(`${kind} perks: card panel visible`, await panel.isVisible());
    const cardBoxes = await page.locator('[data-ui="perk-card"]').evaluateAll((nodes) => nodes.map((node) => {
      const r = node.getBoundingClientRect();
      const name = node.querySelector('strong');
      const effect = node.querySelector('.w4-perk-effect');
      return { w: r.width, h: r.height, x: r.x, right: r.right, bottom: r.bottom,
        nameSize: name ? parseFloat(getComputedStyle(name).fontSize) : 0, effectSize: effect ? parseFloat(getComputedStyle(effect).fontSize) : 0 };
    }));
    const view = page.viewportSize();
    metrics.perkCards = cardBoxes;
    check(`${kind} perks: every card fully on screen`, cardBoxes.length >= 1 && cardBoxes.every((b) => b.x >= 0 && b.right <= view.width && b.bottom <= view.height), cardBoxes);
    check(`${kind} perks: card name ≥ 14px and effect text ≥ 12px`, cardBoxes.every((b) => b.nameSize >= 14 && b.effectSize >= 12), cardBoxes);
    if (phone) {
      const wheel = await page.locator('[data-touch="skill-wheel"]').boundingBox();
      const panelBox = await panel.boundingBox();
      const overlaps = wheel && panelBox && !(panelBox.y + panelBox.height <= wheel.y || panelBox.y >= wheel.y + wheel.height
        || panelBox.x + panelBox.width <= wheel.x || panelBox.x >= wheel.x + wheel.width);
      check(`${kind} perks: card panel does not cover the skill wheel`, !overlaps, { wheel, panelBox });
    }
    await bigEnough('perk cards', '[data-ui="perk-card"]');
    await noHorizontalScroll('perk cards');
    await shot('perk-cards');
    const picksBefore = state.app.extState.perkPicks;
    await press(page.locator('[data-ui="perk-card"]').first());
    await oneTick(); await oneTick(); await oneTick();
    check(`${kind} perks: tapping/clicking a card picks it`, state.app.extState.perkPicks === picksBefore + 1, state.app.extState.perkPicks);
  }

  // 站着不动等 Boss 倒下。
  while (state.phase === 'playing' && state.snapshot.tick < 60 * 600) { budget(); await page.clock.runFor(400); state = await inspect(); }
  check(`${kind} result: Boss goes down and the report card shows`, state.phase === 'over' && await page.locator('.demo-status-overlay [data-overlay="report"]').isVisible(), state.phase);
  for (let i = 0; i < 300 && await page.locator('[data-ui="persona-card"]').getAttribute('data-state') !== 'ready'; i++) await frames(1);
  check(`${kind} result: persona card ready and labelled 本地估计`, await page.locator('.demo-status-overlay [data-ui="persona-card"]').isVisible()
    && /本地估计/.test(await page.locator('[data-ui="persona-card"]').innerText()));
  const personaText = await page.locator('[data-ui="persona-card"]').innerText();
  check(`${kind} result: persona distance uses field units, not screen px`, !/\d\s*px\b/.test(personaText) && /场地单位|—/.test(personaText), personaText.slice(0, 300));
  const again = page.locator('.demo-status-overlay [data-overlay="action"]');
  check(`${kind} result: “再来一局” is visible without scrolling`, /再来一局/.test(await again.innerText()) && await inFirstScreen('.demo-status-overlay [data-overlay="action"]'),
    await again.boundingBox());
  const againBox = await again.boundingBox();
  check(`${kind} result: “再来一局” is prominent (≥ 44px tall)`, againBox && againBox.height >= 44, againBox);
  check(`${kind} result: “返回主菜单” is visible`, await page.locator('.demo-status-overlay [data-overlay="to-menu"]').isVisible());
  check(`${kind} result: personal-best line encourages another run`, await page.locator('[data-ui="personal-best"]').isVisible()
    && /本机/.test(await page.locator('[data-ui="personal-best"]').innerText()));
  await bigEnough('result', '.demo-status-overlay button');
  await noHorizontalScroll('result');
  await shot('result-top');
  await page.locator('[data-ui="persona-card"]').scrollIntoViewIfNeeded();
  await shot('result-persona');
  await press(again);
  state = await frames(2);
  check(`${kind} result: “再来一局” starts a new standard round`, state.phase === 'playing' && state.app.config?.mode === 'standard' && state.snapshot.tick < 10, state.phase);
  await press(page.locator('#hud [data-ui="pause"]'));
  state = await frames(1);
  check(`${kind} pause: pause card with continue and back-to-menu`, state.phase === 'paused' && await page.locator('.demo-status-overlay [data-overlay="to-menu"]').isVisible());
  await toggleWorks('pause card', page.locator('.demo-status-overlay [data-overlay="sound-toggle"]'), 'paused');
  await bigEnough('pause card', '.demo-status-overlay button');
  await shot('paused');
  await press(page.locator('.demo-status-overlay [data-overlay="to-menu"]'));

  await dailyAndDuel(true);

  // ---------- 6. AI 图鉴、设置、引导屏（重新打开页面以离开对决；本机存储保留）----------
  await open();
  check(`${kind} reopen: tutorial callout does not pop again`, await page.locator('[data-ui="tutorial-callout"]').count() === 0);
  await press(page.locator('[data-menu="gallery"]'));
  check(`${kind} gallery: canvas and start visible`, await page.locator('[data-ui="gallery-canvas"]').isVisible() && await page.locator('[data-ui="gallery-start"]').isVisible());
  await press(page.locator('[data-ui="gallery-start"]'));
  for (let i = 0; i < 100 && await page.locator('[data-ui="gallery-status"]').getAttribute('data-state') !== 'running'; i++) await frames(1);
  await frames(60);
  check(`${kind} gallery: AI match labelled as AI virtual players`, /AI 虚拟玩家/.test(await page.locator('.ustc-screens').innerText()));
  await noHorizontalScroll('gallery');
  await bigEnough('gallery', '.ustc-screens button, .ustc-screens select');
  await shot('gallery');
  await press(page.locator('.ustc-screens [data-ui="back"]'));
  await press(page.locator('[data-menu="settings"]'));
  check(`${kind} settings: mute and volume visible`, await page.locator('[data-ui="mute"]').isVisible() && await page.locator('[data-ui="volume"]').isVisible());
  await noHorizontalScroll('settings');
  await bigEnough('settings', '.ustc-screens button');
  await shot('settings');
  await press(page.locator('.ustc-screens [data-ui="back"]'));
  await press(page.locator('[data-menu="tutorial"]'));
  check(`${kind} tutorial screen: start and skip visible`, await page.locator('[data-ui="tutorial-start"]').isVisible() && await page.locator('[data-ui="tutorial-skip"]').isVisible());
  await bigEnough('tutorial screen', '.ustc-screens button');
  await shot('tutorial-screen');
  await press(page.locator('[data-ui="tutorial-start"]'));
  state = await frames(3);
  check(`${kind} tutorial: coach card visible on screen`, state.app.config?.mode === 'tutorial' && await page.locator('[data-ui="tutorial-coach"]').isVisible());
  if (phone) {
    const coach = await page.locator('[data-ui="tutorial-coach"]').boundingBox();
    const wheel = await page.locator('[data-touch="skill-wheel"]').boundingBox();
    const overlaps = coach && wheel && !(coach.y + coach.height <= wheel.y || coach.y >= wheel.y + wheel.height);
    check(`${kind} tutorial: coach card does not cover the skill wheel`, !overlaps, { coach, wheel });
  }
  await shot('tutorial-coach');
  check(`${kind}: no page errors`, report.errors.filter((e) => e.kind === kind).length === 0, report.errors);
  check(`${kind}: no console errors`, report.consoleErrors.filter((e) => e.kind === kind).length === 0, report.consoleErrors);
  await context.close();
}

try {
  check('single HTML has no external script or stylesheet references', !/<script[^>]*\bsrc=|<link[^>]*\bhref=/i.test(readFileSync(htmlPath, 'utf8')));
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  report.browser = await browser.version();
  for (const kind of ['desktop', 'phone', 'phone360', 'phone375']) if (!only || only === kind) await walk(kind);
  check('no external network requests', report.externalRequests.length === 0, report.externalRequests);
  report.passed = report.checks.every((c) => c.pass);
} catch (error) {
  report.errors.push({ fatal: error instanceof Error ? error.stack : String(error) });
  report.passed = false;
} finally {
  await browser?.close();
  report.elapsedMs = Math.round(performance.now() - started);
  writeFileSync(path.join(shots, 'ux-flow.json'), JSON.stringify(report, null, 2));
  const failed = report.checks.filter((c) => !c.pass);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, failed: failed.map((c) => c.name),
    fatal: report.errors.filter((e) => e.fatal).map((e) => e.fatal.split('\n')[0]), screenshots: report.screenshots.length,
    output: path.relative(root, shots), elapsedMs: report.elapsedMs }, null, 2));
  process.exitCode = report.passed ? 0 : 1;
}
