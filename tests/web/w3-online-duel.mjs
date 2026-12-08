// W3 联网对决验收：本地 apps/server（真实 WS 对决房间；复算器用服务器测试夹具里的假复算器，不影响对决）托管单文件 HTML，
// 两个浏览器上下文（两名脚本玩家，不是真人）跑通 create / join（含错误房间码）/ ready / start（同种子、同配置）/
// waveClear → reinforce（对手世界公开预告并出生，录入回放）/ progress 转发 / dead / result（被超越即结束）/ rematch / 掉线 peerLeft。
// 时钟在页面内暂停后逐帧推进；服务器与 WS 走真实时间。只读 __demo / __duel 的公开只读状态。
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { base64ToBytes, decodeRecord, decodeReplay, expandBody } from '../../packages/shared/replay.mjs';
import { startServer } from '../../apps/server/test/support/harness.mjs';
import { ScriptedPlayer, output, root, watchPage } from './w3-common.mjs';

mkdirSync(output, { recursive: true });
const htmlPath = path.resolve(process.argv[2] ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const started = performance.now(), deadline = started + 900000;
const report = {
  method: 'Local apps/server (real WS duel hub, fake replay verifier from the server test harness) serving the single HTML; two Chrome contexts driven by scripted controllers (not human play); page clocks paused and stepped, server/WS in real time.',
  htmlPath, htmlSha256: createHash('sha256').update(readFileSync(htmlPath)).digest('hex'),
  checks: [], errors: [], consoleErrors: [], externalRequests: [], passed: false,
};
let browser, server;
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) throw Error(`${name}: ${JSON.stringify(detail)}`);
}
function budget() { if (performance.now() > deadline) throw Error('w3-online-duel exceeded 900-second wall-time budget.'); }
const duelState = (page) => page.evaluate(() => window.__duel.inspect());
async function waitDuel(page, predicateSource, arg, timeout = 20000) {
  await page.waitForFunction(new Function('arg', `const d = window.__duel.inspect(); return (${predicateSource})(d, arg);`), arg, { timeout, polling: 50 });
  return duelState(page);
}
/** 推进两个页面的时钟直到双方进入对局（倒计时用页面内 setTimeout）。 */
async function runUntilPlaying(pages) {
  for (let i = 0; i < 60; i++) {
    budget();
    const states = await Promise.all(pages.map(duelState));
    if (states.every(s => s.stage === 'playing')) return states;
    await Promise.all(pages.map(page => page.clock.runFor(200)));
  }
  throw Error(`duel did not start: ${JSON.stringify(await Promise.all(pages.map(duelState)))}`);
}

try {
  server = await startServer({ overrides: { duelStartDelayMs: 600 }, env: { STATIC_DIR: path.dirname(htmlPath), STATIC_INDEX: path.basename(htmlPath) } });
  const origin = server.base, wsOrigin = server.wsUrl.replace(/\/ws$/, '');
  report.server = { base: origin };
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  report.browser = await browser.version();

  async function openPlayer(label) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    watchPage(page, report, label, { allowOrigin: origin });
    const now = Date.now();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(now + 500);
    await page.goto(`${origin}/?qa=1`);
    await page.waitForFunction(() => window.__demo && window.__duel, null, { timeout: 30000, polling: 50 });
    await page.waitForSelector('[data-menu="duel"]', { timeout: 30000 });
    return { context, page, player: new ScriptedPlayer(page, budget) };
  }
  const A = await openPlayer('A'), B = await openPlayer('B');
  report.externalRequests = report.externalRequests.filter(url => !url.startsWith(wsOrigin));

  // ---- 建房 / 加入 ----
  await A.page.locator('[data-menu="duel"]').click();
  check('online card is available when the page is served by the game server', await A.page.locator('[data-ui="duel-create"]').isVisible());
  await A.page.locator('[data-ui="duel-create"]').click();
  let a = await waitDuel(A.page, d => d.stage === 'lobby' && d.room?.code);
  const code = a.room.code;
  check('create → room with a 4-digit code shown on screen', /^\d{4}$/.test(code)
    && (await A.page.locator('[data-ui="duel-room-code"]').innerText()).trim() === code, a.room);
  await A.page.screenshot({ path: path.join(output, 'w3-online-room.png') });

  await B.page.locator('[data-menu="duel"]').click();
  const wrong = String((Number(code) + 1) % 10000).padStart(4, '0');
  await B.page.locator('[data-ui="duel-code"]').fill(wrong);
  await B.page.locator('[data-ui="duel-join"]').click();
  let b = await waitDuel(B.page, d => d.stage === 'idle' && /无法进入房间/.test(d.notice));
  check('join with a wrong code shows the server error and returns to idle', /房间不存在/.test(b.notice), b.notice);
  await B.page.locator('[data-ui="duel-code"]').fill(code);
  await B.page.locator('[data-ui="duel-join"]').click();
  b = await waitDuel(B.page, d => d.stage === 'lobby' && d.room?.players === 2);
  a = await waitDuel(A.page, d => d.room?.players === 2);
  check('join → both sides see 2/2 in the same room', a.room.code === code && b.room.code === code && a.room.you !== b.room.you, { a: a.room, b: b.room });

  // ---- 准备 → 同种子开局 ----
  await A.page.locator('[data-ui="duel-ready"]:not([disabled])').click();
  await waitDuel(B.page, d => d.room?.peerReady === true);
  await B.page.locator('[data-ui="duel-ready"]:not([disabled])').click();
  await Promise.all([waitDuel(A.page, d => d.stage === 'countdown' || d.stage === 'playing'), waitDuel(B.page, d => d.stage === 'countdown' || d.stage === 'playing')]);
  [a, b] = await runUntilPlaying([A.page, B.page]);
  let [sa, sb] = await Promise.all([A.player.inspect(), B.player.inspect()]);
  const cfgA = sa.demo.app.config, cfgB = sb.demo.app.config;
  report.start = { a: { seed: a.seed, cfg: cfgA }, b: { seed: b.seed, cfg: cfgB } };
  check('ready → start: both play the same seed, flags 3, 960×720 and identical config hash', sa.demo.phase === 'playing' && sb.demo.phase === 'playing'
    && cfgA.mode === 'duel' && cfgA.seedLo === cfgB.seedLo && cfgA.seedHi === cfgB.seedHi && cfgA.seedLo === a.seed.lo && cfgA.flags === 3 && cfgB.flags === 3
    && cfgA.fieldW === 960 && cfgA.fieldH === 720 && cfgA.configHash === cfgB.configHash && a.serverFlags === 3, report.start);
  const firstSeed = a.seed;

  // ---- A 清波 → B 收到增援 ----
  const arenaA = await A.page.locator('#arena').boundingBox();
  sa = await A.player.fight(arenaA, s => s.demo.snapshot.wavesCleared >= 1, 6000);
  check('A cleared wave 1 by real input and sent waveClear', sa.demo.snapshot.wavesCleared >= 1 && sa.duel.socket.sent.waveClear >= 1 && sa.duel.reinforce.sent >= 1,
    { tick: sa.demo.snapshot.tick, kills: sa.demo.snapshot.kills, socket: sa.duel.socket });
  sa = await A.player.fight(arenaA, () => false, 40); // 继续几帧，确保清波后的进度（击倒数）已发出
  const aKills = sa.demo.snapshot.kills;
  b = await waitDuel(B.page, (d, kills) => (d.socket?.received?.reinforce ?? 0) >= 1 && d.peer.kills >= kills, aKills);
  check('B receives reinforce{count:1} and A’s progress (kills) through the server', b.reinforce.received >= 1 && b.peer.known && b.peer.kills === aKills
    && (b.socket.received.peer ?? 0) >= 1, { reinforce: b.reinforce, peer: b.peer, received: b.socket.received });
  report.progressMessagesToB = b.socket.received.peer;

  // B 的世界：预告横幅 + 标记 → 出生。
  const seenB = { preview: null, ended: false };
  B.player.onInspect = (s) => {
    const r = s.demo.app?.extState?.reinforce;
    if (r?.previewActive && !seenB.preview) seenB.preview = { tick: s.demo.snapshot.tick, reinforce: r, deployed: s.demo.snapshot.studentsDeployed };
    if (seenB.preview && !r?.previewActive) seenB.ended = true;
  };
  await B.player.inspect();
  for (let i = 0; i < 200 && !seenB.preview; i++) await B.player.oneTick();
  check('B’s core publishes the reinforcement preview (point + spawn tick)', seenB.preview && seenB.preview.reinforce.spawnTick > seenB.preview.tick, seenB.preview);
  const bannerText = await B.page.locator('[data-ui="duel-banner"]').isVisible() ? await B.page.locator('[data-ui="duel-banner"]').innerText() : null;
  report.bannerB = { bannerText, marker: await B.page.locator('[data-ui="duel-marker"]').isVisible() };
  await B.page.screenshot({ path: path.join(output, 'w3-online-reinforce.png') });
  check('B shows the reinforcement banner and the on-field marker', bannerText && /增援来袭/.test(bannerText) && report.bannerB.marker, report.bannerB);
  for (let i = 0; i < 300 && !seenB.ended; i++) await B.player.oneTick();
  sb = B.player.state;
  check('reinforcement spawned in B’s world', seenB.ended && sb.demo.snapshot.studentsDeployed >= seenB.preview.deployed + 1,
    { seenB, deployed: sb.demo.snapshot.studentsDeployed });

  // ---- B 倒下 → 服务器判定（A 击倒数已超过 → 立即结束）----
  sb = await B.player.idle(s => s.demo.phase === 'over', 60 * 600);
  check('B goes down and sends dead', sb.demo.phase === 'over', { phase: sb.demo.phase, tick: sb.demo.snapshot.tick });
  await B.page.clock.runFor(32);
  b = await waitDuel(B.page, d => d.stage === 'finished' && d.result);
  a = await waitDuel(A.page, d => d.stage === 'finished' && d.result);
  sa = await A.player.inspect(); sb = await B.player.inspect();
  report.result = { a: a.result, b: b.result, aPhase: sa.demo.phase, bPhase: sb.demo.phase, aScreen: sa.demo.app.screen, bScreen: sb.demo.app.screen,
    sentByB: sb.duel.socket.sent };
  check('server result: A wins (overtaken), B loses; both show the result screen; A is paused while still alive',
    a.result.winner === 'you' && b.result.winner === 'peer' && a.result.reason === 'overtaken' && sb.duel.socket.sent.dead === 1
    && sa.demo.phase === 'paused' && sa.demo.app.screen === 'duel-result' && sb.demo.app.screen === 'duel-result'
    && await A.page.locator('[data-ui="duel-winner"][data-winner="you"]').isVisible()
    && await B.page.locator('[data-ui="duel-winner"][data-winner="peer"]').isVisible(), report.result);
  await A.page.screenshot({ path: path.join(output, 'w3-online-result-win.png') });
  await B.page.screenshot({ path: path.join(output, 'w3-online-result-lose.png') });

  // B 的回放：收到的增援作为 reinforceAdd 录入。
  const replay = decodeReplay(base64ToBytes(await B.page.evaluate(() => window.__demo.lastReplayBase64())));
  const records = expandBody(replay.body);
  let reinforceAdd = 0;
  for (let at = 0; at < records.length; at += 20) reinforceAdd += decodeRecord(records, at).reinforceAdd;
  report.replayB = { header: replay.header, reinforceAdd, received: sb.duel.reinforce.received };
  check('B’s replay records the received reinforcement (reinforceAdd)', replay.header.mode === 'duel' && replay.header.seedLo === firstSeed.lo
    && reinforceAdd === sb.duel.reinforce.received && reinforceAdd >= 1, report.replayB);

  // ---- 再来一局 ----
  await A.page.locator('[data-ui="duel-rematch"]').click();
  await waitDuel(B.page, d => d.room?.peerRematch === true);
  await B.page.locator('[data-ui="duel-rematch"]:not([disabled])').click();
  await Promise.all([waitDuel(A.page, d => d.stage === 'countdown' || d.stage === 'playing'), waitDuel(B.page, d => d.stage === 'countdown' || d.stage === 'playing')]);
  [a, b] = await runUntilPlaying([A.page, B.page]);
  [sa, sb] = await Promise.all([A.player.inspect(), B.player.inspect()]);
  report.rematch = { a: a.seed, b: b.seed, first: firstSeed };
  check('rematch → new shared seed, both playing again with screens closed', sa.demo.phase === 'playing' && sb.demo.phase === 'playing'
    && a.seed.lo === b.seed.lo && a.seed.hi === b.seed.hi && (a.seed.lo !== firstSeed.lo || a.seed.hi !== firstSeed.hi)
    && sa.demo.app.config.seedLo === a.seed.lo && sb.demo.app.config.seedLo === a.seed.lo && sa.demo.app.screen === null, report.rematch);
  for (let i = 0; i < 10; i++) { await A.player.oneTick(); await B.player.oneTick(); }

  // ---- 掉线：A 关闭页面 → B 收到 peerLeft 并获胜 ----
  await A.context.close();
  b = await waitDuel(B.page, d => d.peerLeft && d.stage === 'finished' && d.result);
  sb = await B.player.inspect();
  report.disconnect = { result: b.result, notice: b.notice, phase: sb.demo.phase, screen: sb.demo.app.screen };
  check('peer disconnect → peerLeft notice, B wins (peerLeft), B paused on the result screen', b.result.winner === 'you' && b.result.reason === 'peerLeft'
    && sb.demo.phase === 'paused' && sb.demo.app.screen === 'duel-result' && await B.page.locator('[data-ui="duel-peer-left"]').isVisible(), report.disconnect);
  await B.page.screenshot({ path: path.join(output, 'w3-online-peer-left.png') });
  await B.page.locator('[data-ui="duel-lobby"]').click();
  await B.page.clock.runFor(32);
  sb = await B.player.inspect();
  check('leaving the room returns to the duel lobby in the menu phase', sb.duel.kind === null && sb.demo.phase === 'menu' && sb.demo.app.screen === 'duel',
    { kind: sb.duel.kind, phase: sb.demo.phase, screen: sb.demo.app.screen });

  check('no requests outside the local server', report.externalRequests.length === 0, report.externalRequests);
  check('no runtime page errors or console errors', report.errors.length === 0 && report.consoleErrors.length === 0, { errors: report.errors, console: report.consoleErrors });
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  report.elapsedSeconds = (performance.now() - started) / 1000;
  writeFileSync(path.join(output, 'w3-online-duel.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, failure: report.failure,
    start: report.start && { seedLo: report.start.a.cfg.seedLo, configHash: report.start.a.cfg.configHash },
    result: report.result && { a: report.result.a, b: report.result.b }, replayB: report.replayB && { reinforceAdd: report.replayB.reinforceAdd },
    rematch: report.rematch, disconnect: report.disconnect?.result, errors: report.errors, consoleErrors: report.consoleErrors,
    elapsedSeconds: report.elapsedSeconds, report: path.join(output, 'w3-online-duel.json') }, null, 2));
  await browser?.close();
  await server?.close();
}
