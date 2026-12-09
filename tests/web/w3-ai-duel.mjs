// W3 人机对决验收（Playwright + 系统 Chrome，离线 file:// 单文件，时钟暂停后逐帧推进）。
// 流程：主菜单 → 内卷对决 → 人机对决：同种子、同配置哈希、固定 960×720、flags=强化|增援；AI 与玩家同步推进；
// 玩家清波 → AI 收到增援；AI 清波 → 玩家收到增援（预告横幅 + 场内标记，读扩展状态的预告点与出生 tick）→ 增援出生；
// 玩家倒下 → 结算屏（观战/快进）→ 胜负与本机口径一致；玩家回放含 reinforceAdd 且在 Node 复算一致；再来一局换新种子；
// 暂停回主菜单退出对决；手机触屏布局与 prefers-reduced-motion。
// 玩家是脚本控制器（不是真人试玩）；AI 对手是 AI 虚拟玩家。
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadCore } from './ext-common.mjs';
import { applySetup, readExtStateBytes } from '../../packages/shared/coreSetup.mjs';
import { decodeExtState } from '../../packages/shared/extState.mjs';
import { base64ToBytes, decodeRecord, decodeReplay, expandBody, runReplay } from '../../packages/shared/replay.mjs';
import { ScriptedPlayer, output, root, watchPage, worldToPage } from './w3-common.mjs';
// 当前内嵌补丁（服务器复算同样带补丁参数；补丁版本 >= 7 时回放头的 patchVersion 与之对应）。
const embeddedPatch = JSON.parse(readFileSync(new URL('../../apps/web/src/content/patch.json', import.meta.url), 'utf8'));
const patchParams = embeddedPatch.params ?? [];

mkdirSync(output, { recursive: true });
const htmlPath = path.resolve(process.argv[2] ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const started = performance.now(), deadline = started + 900000;
const report = {
  method: 'Offline single HTML (file://) in system Chrome; clock installed and paused; real keyboard/mouse from a scripted controller (not human play); AI opponent is an AI virtual player (core Boss AI). Only public __demo/__duel inspect() state read.',
  htmlPath, htmlSha256: createHash('sha256').update(readFileSync(htmlPath)).digest('hex'),
  checks: [], errors: [], consoleErrors: [], externalRequests: [], passed: false,
};
let browser;
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) throw Error(`${name}: ${JSON.stringify(detail)}`);
}
function budget() { if (performance.now() > deadline) throw Error('w3-ai-duel exceeded 900-second wall-time budget.'); }

async function openPage({ viewport = { width: 1440, height: 900 }, mobile = false, reducedMotion = 'no-preference' } = {}) {
  const options = mobile
    ? { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3, offline: true, reducedMotion,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' }
    : { viewport, offline: true, reducedMotion };
  const context = await browser.newContext(options);
  const page = await context.newPage();
  watchPage(page, report, mobile ? 'phone' : 'desktop');
  await page.clock.install({ time: new Date('2026-12-09T10:00:00+08:00') });
  await page.clock.pauseAt(new Date('2026-12-09T10:00:01+08:00'));
  const url = pathToFileURL(htmlPath); url.searchParams.set('qa', '1');
  await page.goto(url.href);
  await page.waitForFunction(() => window.__demo && window.__duel, null, { timeout: 30000, polling: 50 });
  return { context, page };
}

try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  report.browser = await browser.version();

  {
    const { context, page } = await openPage();
    const player = new ScriptedPlayer(page, budget);
    await page.waitForSelector('[data-menu="duel"]', { timeout: 30000 });
    await page.locator('[data-menu="duel"]').click();
    let lobbyText = await page.locator('.ustc-screens').innerText();
    check('duel lobby replaces the placeholder: AI duel card + online card explains a server is needed offline',
      !/即将推出/.test(lobbyText) && await page.locator('[data-ui="duel-ai"]').isVisible()
      && await page.locator('[data-ui="duel-create"]').count() === 0 && /需要游戏服务器/.test(lobbyText) && /AI 虚拟玩家/.test(lobbyText), lobbyText);
    await page.screenshot({ path: path.join(output, 'w3-duel-lobby.png') });
    await page.locator('[data-ui="duel-ai"]').click();
    await page.waitForFunction(() => window.__duel.inspect().stage === 'playing', null, { timeout: 30000, polling: 50 });
    let state = await player.inspect();
    const cfg = state.demo.app.config, duel = state.duel;
    report.start = { config: cfg, duelSeed: duel.seed, ai: duel.ai };
    check('AI duel starts: mode duel, flags 3 (perks+reinforce), fixed 960×720, playing',
      state.demo.phase === 'playing' && cfg.mode === 'duel' && cfg.flags === 3 && cfg.fieldW === 960 && cfg.fieldH === 720
      && state.demo.snapshot.fieldW === 960 && state.demo.app.screen === null, cfg);
    check('same seed and identical config hash on both cores (player and AI instance)',
      duel.seed && cfg.seedLo === duel.seed.lo && cfg.seedHi === duel.seed.hi && duel.ai.config.seedLo === cfg.seedLo
      && duel.ai.config.seedHi === cfg.seedHi && duel.ai.config.flags === 3 && duel.ai.config.configHash === cfg.configHash
      && duel.ai.config.fieldW === 960 && duel.ai.config.tier === cfg.tier?.id, report.start);
    check('AI kind: script Boss (kind 0) unless a role-1 model is embedded', duel.ai.kind === 0 || duel.ai.kind === 1, duel.ai);

    const arena = await page.locator('#arena').boundingBox();
    for (let i = 0; i < 30; i++) await player.oneTick();
    state = player.state;
    check('AI advances in lockstep with the player tick', state.duel.ai.progress.tick === state.demo.snapshot.tick
      && state.demo.snapshot.tick >= 30, { player: state.demo.snapshot.tick, ai: state.duel.ai.progress.tick });
    await page.clock.runFor(250);
    await player.inspect();
    const panelText = await page.locator('[data-ui="duel-panel"]').innerText();
    check('opponent panel visible with kills comparison, HP and wave', await page.locator('[data-ui="duel-panel"]').isVisible()
      && /击倒/.test(panelText) && /生命/.test(panelText) && /第 \d+ 波/.test(panelText) && /AI 虚拟玩家/.test(panelText), panelText);
    report.panelText = panelText;

    // 短暂状态（增援预告只持续约 2 秒）在每次读取状态时记录，避免步进间漏看。
    const seen = { aiPreview: false, playerPreview: null, playerPreviewEnded: false };
    player.onInspect = (s) => {
      if (s.duel.ai?.reinforceState?.previewActive) seen.aiPreview = true;
      const r = s.demo.app?.extState?.reinforce;
      if (r?.previewActive && !seen.playerPreview) seen.playerPreview = { tick: s.demo.snapshot.tick, reinforce: r, deployed: s.demo.snapshot.studentsDeployed };
      if (seen.playerPreview && !r?.previewActive) seen.playerPreviewEnded = true;
    };

    // 玩家清第一波 → AI 收到增援。
    state = await player.fight(arena, s => s.demo.snapshot.wavesCleared >= 1, 6000);
    report.playerClear = { tick: state.demo.snapshot.tick, kills: state.demo.snapshot.kills, sent: state.duel.reinforce.sent, ai: state.duel.ai };
    check('player cleared wave 1 by real input; one reinforcement sent to the AI', state.demo.snapshot.wavesCleared >= 1
      && state.duel.reinforce.sent >= 1, report.playerClear);
    // AI 世界：增援公开预告，然后出生（队列清空）。
    state = await player.fight(arena, s => seen.aiPreview && s.duel.ai.reinforceState.queue === 0 && !s.duel.ai.reinforceState.previewActive, 4000);
    report.aiReinforced = { sawAiPreview: seen.aiPreview, ai: state.duel.ai, sent: state.duel.reinforce.sent };
    check('AI world received the reinforcement: public preview then spawn (queue drained)', seen.aiPreview
      && state.duel.ai.reinforceState.queue === 0 && !state.duel.ai.reinforceState.previewActive, report.aiReinforced);

    // AI 清波 → 玩家收到增援：预告横幅 + 场内标记 → 出生。
    state = await player.fight(arena, s => s.duel.reinforce.received >= 1 && (!!s.demo.app.extState?.reinforce?.previewActive || seen.playerPreviewEnded), 12000);
    report.aiClear = { tick: state.demo.snapshot.tick, received: state.duel.reinforce.received, ai: state.duel.ai.progress, phase: state.demo.phase };
    check('AI cleared a wave and the player received a reinforcement', state.duel.reinforce.received >= 1, report.aiClear);
    if (!state.demo.app.extState?.reinforce?.previewActive) {
      // 已错过第一次预告的画面：再等一次（之后 AI 每清一波都会再来）。
      state = await player.fight(arena, s => !!s.demo.app.extState?.reinforce?.previewActive, 6000);
    }
    report.playerPreview = seen.playerPreview;
    check('player ext state shows the reinforcement preview point and spawn tick', seen.playerPreview
      && seen.playerPreview.reinforce.spawnTick > seen.playerPreview.tick && seen.playerPreview.reinforce.pointX > 0
      && seen.playerPreview.reinforce.pointX < 960 && seen.playerPreview.reinforce.pointY > 0 && seen.playerPreview.reinforce.pointY < 720, seen.playerPreview);
    if (state.demo.app.extState?.reinforce?.previewActive) {
      await page.clock.runFor(16); await player.inspect();
      const banner = page.locator('[data-ui="duel-banner"]'), marker = page.locator('[data-ui="duel-marker"]');
      const markerBox = await marker.boundingBox(), arenaBox = await page.locator('#arena').boundingBox();
      report.bannerCheck = { banner: await banner.isVisible() ? await banner.innerText() : null, markerVisible: await marker.isVisible(), markerBox, arenaBox,
        reinforce: player.state.demo.app.extState.reinforce };
      const expectedPoint = worldToPage(arenaBox, player.state.demo.snapshot, report.bannerCheck.reinforce.pointX, report.bannerCheck.reinforce.pointY);
      report.bannerCheck.expectedCenter = expectedPoint;
      await page.screenshot({ path: path.join(output, 'w3-reinforce-banner.png') });
      check('on-field marker is centred on the core preview point (world → page, ±4 px)', markerBox && Math.abs(markerBox.x + markerBox.width / 2 - expectedPoint.x) <= 4
        && Math.abs(markerBox.y + markerBox.height / 2 - expectedPoint.y) <= 4, report.bannerCheck);
      check('reinforcement banner and on-field marker are visible during the preview', report.bannerCheck.banner && /增援来袭/.test(report.bannerCheck.banner)
        && report.bannerCheck.markerVisible && markerBox && markerBox.width > 0 && markerBox.x + markerBox.width / 2 >= arenaBox.x
        && markerBox.x + markerBox.width / 2 <= arenaBox.x + arenaBox.width, report.bannerCheck);
      const deployedAt = player.state.demo.snapshot.studentsDeployed;
      state = await player.fight(arena, s => !s.demo.app.extState?.reinforce?.previewActive, 400);
      check('reinforcement spawned in the player world (students deployed +1 after the preview)', state.demo.snapshot.studentsDeployed >= deployedAt + 1,
        { before: deployedAt, after: state.demo.snapshot.studentsDeployed });
    } else {
      check('reinforcement spawned in the player world (students deployed +1 after the preview)', seen.playerPreviewEnded
        && state.demo.snapshot.studentsDeployed >= seen.playerPreview.deployed + 1, { seen, deployed: state.demo.snapshot.studentsDeployed });
      report.bannerCheck = 'skipped: no second preview within budget';
    }

    // 玩家不再操作，等待倒下（或 AI 先倒下且玩家击倒数已超过 → 立即分胜负）→ 结算屏。
    state = await player.idle(s => s.demo.phase === 'over' || s.duel.stage === 'finished', 60 * 600);
    check('the duel reaches its end (player down, or decided while alive)', state.demo.phase === 'over' || state.duel.stage === 'finished',
      { phase: state.demo.phase, tick: state.demo.snapshot.tick, stage: state.duel.stage });
    await page.clock.runFor(32); state = await player.inspect();
    check('result screen opens at the end of the player’s run', state.demo.app.screen === 'duel-result'
      && await page.locator('[data-ui="duel-winner"]').isVisible(), { screen: state.demo.app.screen, stage: state.duel.stage });
    if (state.duel.stage === 'waiting') {
      await page.screenshot({ path: path.join(output, 'w3-ai-waiting.png') });
      await page.locator('[data-ui="duel-skip"]').click();
      for (let i = 0; i < 400 && (await player.inspect()).duel.stage !== 'finished'; i++) { budget(); await page.clock.runFor(16); }
    }
    state = await player.inspect();
    const result = state.duel.result;
    report.result = { result, you: state.duel.you, peer: state.duel.peer, ai: state.duel.ai.progress, final: { tick: state.demo.snapshot.tick, kills: state.demo.snapshot.kills } };
    const expected = (() => {
      const y = result.you, p = result.peer;
      if (y.dead && p.dead) return y.kills > p.kills ? 'you' : p.kills > y.kills ? 'peer' : 'draw';
      if (y.dead && p.kills > y.kills) return 'peer';
      return y.kills > p.kills ? 'you' : p.kills > y.kills ? 'peer' : 'draw';
    })();
    check('duel finished with a winner consistent with the contract rule', state.duel.stage === 'finished' && result
      && result.you.kills === state.demo.snapshot.kills && result.peer.kills === state.duel.ai.progress.kills
      && result.winner === expected && await page.locator(`[data-ui="duel-winner"][data-winner="${result.winner}"]`).isVisible(), report.result);
    await page.screenshot({ path: path.join(output, 'w3-ai-result.png') });

    const round1 = { tick: state.demo.snapshot.tick, kills: state.demo.snapshot.kills, status: state.demo.snapshot.status, phase: state.demo.phase,
      received: state.duel.reinforce.received, perkPicks: state.demo.app.extState.perkPicks };
    // 再来一局：新种子，双方仍同种子。
    const firstSeed = state.duel.seed;
    await page.locator('[data-ui="duel-rematch"]').click();
    await page.waitForFunction(() => window.__duel.inspect().stage === 'playing', null, { timeout: 30000, polling: 50 });
    state = await player.inspect();
    report.rematch = { firstSeed, seed: state.duel.seed, round: state.duel.round, config: state.demo.app.config };
    check('rematch starts a new duel with a new seed shared by both cores', state.demo.phase === 'playing' && state.demo.app.screen === null
      && (state.duel.seed.lo !== firstSeed.lo || state.duel.seed.hi !== firstSeed.hi) && state.demo.app.config.seedLo === state.duel.seed.lo
      && state.duel.ai.config.seedLo === state.duel.seed.lo && state.duel.ai.progress.tick === 0, report.rematch);

    // 第一局的回放（倒下 = dead；结算时仍存活 = 再来一局时记为 abandon）：reinforceAdd 被录入，并在 Node 复算一致。
    const replay = decodeReplay(base64ToBytes(await page.evaluate(() => window.__demo.lastReplayBase64())));
    const records = expandBody(replay.body);
    let reinforceInReplay = 0;
    for (let at = 0; at < records.length; at += 20) reinforceInReplay += decodeRecord(records, at).reinforceAdd;
    const trusted = await loadCore();
    applySetup(trusted, { flags: 3, patchVersion: embeddedPatch.version, params: patchParams });
    trusted._demo_reset_sized(replay.header.seedLo, replay.header.seedHi, replay.header.students, 960, 720);
    const expectedConfigHash = decodeExtState(readExtStateBytes(trusted)).configHash;
    const recompute = runReplay(await loadCore(), replay, { params: patchParams, expectedConfigHash });
    report.replay = { header: replay.header, reinforceInReplay, received: round1.received, ok: recompute.ok, ticks: recompute.ticks,
      kills: recompute.kills, status: recompute.status, mismatches: recompute.mismatches, expectedConfigHash };
    check('player replay records every received reinforcement as reinforceAdd', replay.header.mode === 'duel' && replay.header.flags === 3
      && replay.header.outcome === (round1.phase === 'over' ? 'dead' : 'abandon') && reinforceInReplay === round1.received && reinforceInReplay >= 1, report.replay);
    check('duel replay recomputes in Node (ticks, kills, status) with a server-side expected config hash', recompute.ok && recompute.mismatches.length === 0
      && recompute.ticks === round1.tick && recompute.kills === round1.kills && recompute.status === round1.status && recompute.state.perkPicks === round1.perkPicks, report.replay);

    // 暂停 → 返回主菜单 = 退出对决。
    for (let i = 0; i < 5; i++) await player.oneTick();
    await page.keyboard.press('Escape');
    await page.locator('[data-overlay="to-menu"]').click();
    await page.clock.runFor(32);
    state = await player.inspect();
    check('leaving a running AI duel through the pause card ends the duel and disposes the AI core', state.demo.phase === 'menu'
      && state.duel.kind === null && state.duel.ai === null && state.demo.app.screen === 'main-menu', { phase: state.demo.phase, duel: state.duel.stage, screen: state.demo.app.screen });
    const animation = await page.evaluate(() => getComputedStyle(document.querySelector('[data-ui="duel-marker"]'), '::before').animationName);
    check('marker pulses when motion is allowed', animation === 'duel-marker-pulse', animation);
    await context.close();
  }

  // ---------------- 手机触屏 375×812 + 减少动态效果（Chromium 模拟，不是实体手机）----------------
  {
    const { context, page } = await openPage({ mobile: true, reducedMotion: 'reduce' });
    await page.locator('[data-menu="duel"]').tap();
    check('phone: duel lobby fits the viewport width', await page.locator('[data-ui="duel-ai"]').isVisible()
      && (await page.locator('[data-ui="duel-ai-card"]').boundingBox()).width <= 375
      && await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), await page.locator('[data-ui="duel-ai-card"]').boundingBox());
    await page.screenshot({ path: path.join(output, 'w3-duel-lobby-phone.png') });
    await page.locator('[data-ui="duel-ai"]').tap();
    await page.waitForFunction(() => window.__duel.inspect().stage === 'playing', null, { timeout: 30000, polling: 50 });
    for (let i = 0; i < 20; i++) await page.clock.runFor(16);
    const panel = await page.locator('[data-ui="duel-panel"]').boundingBox();
    const arena = await page.locator('#arena').boundingBox();
    const touchVisible = await page.locator('[data-touch="controls"]').isVisible();
    const phoneState = await page.evaluate(() => window.__demo.inspect());
    // 触屏竖屏固定场地贴顶（render/fieldLayout.ts）：场地上沿 = 战场上沿；下沿 = 上沿 + 场高 × 缩放。
    const fieldScale = Math.min(arena.width / phoneState.snapshot.fieldW, arena.height / phoneState.snapshot.fieldH);
    const fieldTop = arena.y;
    const fieldBottom = arena.y + phoneState.snapshot.fieldH * fieldScale;
    report.phone = { panel, arena, touchVisible, fieldTop, fieldBottom, minimapVisible: await page.locator('[data-ui="duel-minimap"]').isVisible(),
      aiTagVisible: await page.locator('[data-ui="duel-ai-tag"]').isVisible() };
    check('phone: opponent panel is inside the arena, compact, clear of the field (above or below, no overlap), AI label shown, touch controls stay visible', panel && touchVisible
      && panel.x >= arena.x && panel.x + panel.width <= arena.x + arena.width + 1 && panel.y >= arena.y && panel.width <= 160
      && (panel.y + panel.height <= fieldTop + 1 || panel.y >= fieldBottom - 1) && !report.phone.minimapVisible && report.phone.aiTagVisible, report.phone);
    const animation = await page.evaluate(() => getComputedStyle(document.querySelector('[data-ui="duel-marker"]'), '::before').animationName);
    check('prefers-reduced-motion disables the marker pulse', animation === 'none', animation);
    await page.screenshot({ path: path.join(output, 'w3-ai-duel-phone.png') });
    // 不操作直到分出胜负或倒下，检查结算屏在手机上可用（按钮在视口宽度内、可点）。
    const phonePlayer = new ScriptedPlayer(page, budget);
    await phonePlayer.inspect();
    await phonePlayer.idle(st => st.demo.phase === 'over' || st.duel.stage === 'finished', 60 * 600);
    await page.clock.runFor(32);
    const phoneResult = await phonePlayer.inspect();
    if (phoneResult.duel.stage === 'waiting') { await page.locator('[data-ui="duel-skip"]').tap(); for (let i = 0; i < 400 && (await phonePlayer.inspect()).duel.stage !== 'finished'; i++) { budget(); await page.clock.runFor(16); } }
    const buttons = await page.locator('.duel-actions button').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return { ui: node.dataset.ui, x: r.x, right: r.right, height: r.height }; }));
    report.phoneResult = { screen: phoneResult.demo.app.screen, stage: phoneResult.duel.stage, buttons };
    await page.locator('[data-ui="duel-rematch"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'w3-ai-result-phone.png') });
    check('phone: result screen buttons fit 375 px and are touch-sized (≥40 px)', (await phonePlayer.inspect()).demo.app.screen === 'duel-result' && buttons.length >= 3
      && buttons.every(b => b.x >= 0 && b.right <= 375 && b.height >= 40) && await page.locator('[data-ui="duel-rematch"]').isVisible(), report.phoneResult);
    await context.close();
  }

  check('offline browser makes no external requests', report.externalRequests.length === 0, report.externalRequests);
  check('no runtime page errors or console errors', report.errors.length === 0 && report.consoleErrors.length === 0, { errors: report.errors, console: report.consoleErrors });
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  report.elapsedSeconds = (performance.now() - started) / 1000;
  writeFileSync(path.join(output, 'w3-ai-duel.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, failure: report.failure, start: report.start?.config && {
    seedLo: report.start.config.seedLo, configHash: report.start.config.configHash, aiKind: report.start.ai?.kind },
  playerClear: report.playerClear && { tick: report.playerClear.tick, kills: report.playerClear.kills },
  aiClear: report.aiClear, result: report.result?.result, replay: report.replay && { reinforceInReplay: report.replay.reinforceInReplay, ok: report.replay.ok, ticks: report.replay.ticks, kills: report.replay.kills },
  errors: report.errors, consoleErrors: report.consoleErrors, elapsedSeconds: report.elapsedSeconds, report: path.join(output, 'w3-ai-duel.json') }, null, 2));
  await browser?.close();
}
