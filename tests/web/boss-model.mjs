// 任务 BFS：内嵌 Boss 模型验收（Playwright + 系统 Chrome，离线 file:// 单文件）。
//   1. 人机对决大厅写明“训练的 AI 教授（阶段一，第 N 次更新）”，不再出现“尚未装入”；
//   2. 开局后对手核心扩展状态里的 Boss 模型哈希 = embedded.json 的哈希 = boss-*.udnn 字节的 FNV-1a，对手用 NN（kind 1）；
//   3. 跑若干秒无页面错误、无外部请求；
//   4. 取 AI 对手这一局的回放，Node 里用 packages/shared runReplay + 同一模型文件复算，tick、击倒数、状态一致；
//   5. AI 图鉴 Boss 下拉框含“训练的 AI 教授”选项。
// 只读 window.__demo / __duel 的公开 QA 状态。玩家一方是脚本控制器（不是真人）；对手是 AI 虚拟玩家。
// 用法：node tests/web/boss-model.mjs [单文件 HTML 路径，默认 build/release/ustc-danmaku-endless.html]
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadCore } from './ext-common.mjs';
import { base64ToBytes, decodeReplay, runReplay } from '../../packages/shared/replay.mjs';
// 当前内嵌补丁（服务器复算同样带补丁参数；补丁版本 >= 7 时回放头的 patchVersion 与之对应）。
const embeddedPatch = JSON.parse(readFileSync(new URL('../../apps/web/src/content/patch.json', import.meta.url), 'utf8'));
const patchParams = embeddedPatch.params ?? [];
import { ScriptedPlayer, output, root, watchPage } from './w3-common.mjs';

mkdirSync(output, { recursive: true });
const htmlPath = path.resolve(process.argv[2] ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const modelsDir = path.join(root, 'apps/web/src/content/models');
const started = performance.now(), deadline = started + 300000;
const report = {
  method: 'Offline single HTML (file://) in system Chrome; clock paused and stepped; scripted player (not human play); the opponent is an AI virtual player (embedded trained Boss model). Only public __demo/__duel inspect() state read.',
  htmlPath, htmlSha256: createHash('sha256').update(readFileSync(htmlPath)).digest('hex'),
  checks: [], errors: [], consoleErrors: [], externalRequests: [], passed: false,
};
let browser;
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) throw Error(`${name}: ${JSON.stringify(detail)}`);
}
function budget() { if (performance.now() > deadline) throw Error('boss-model exceeded 300-second wall-time budget.'); }
function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
const TITLE = /训练的 AI 教授（阶段一，第 7630 次更新）/;

try {
  const bossFiles = readdirSync(modelsDir).filter((name) => /^boss-.*\.udnn$/.test(name));
  check('exactly one boss-*.udnn model file is present', bossFiles.length === 1, bossFiles);
  const bossBytes = new Uint8Array(readFileSync(path.join(modelsDir, bossFiles[0])));
  const bossHash = fnv1a(bossBytes);
  const embeddedJson = JSON.parse(readFileSync(path.join(modelsDir, 'embedded.json'), 'utf8'));
  const entry = embeddedJson.models.find((model) => model.role === 1);
  check('embedded.json carries the role-1 model with the same hash, bytes and content as the file',
    entry && entry.hash === bossHash && entry.bytes === bossBytes.length && entry.file === bossFiles[0]
    && Buffer.from(entry.base64, 'base64').equals(Buffer.from(bossBytes)),
    entry && { file: entry.file, hash: entry.hash, bytes: entry.bytes, fileHash: bossHash });
  report.model = { file: bossFiles[0], bytes: bossBytes.length, fnv1a: bossHash, sha256: createHash('sha256').update(bossBytes).digest('hex') };

  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const url = pathToFileURL(htmlPath); url.searchParams.set('qa', '1');
  const newPage = async (label) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, offline: true });
    const page = await context.newPage();
    watchPage(page, report, label);
    await page.clock.install({ time: new Date('2026-12-09T10:00:00+08:00') });
    await page.clock.pauseAt(new Date('2026-12-09T10:00:01+08:00'));
    await page.goto(url.href);
    await page.waitForFunction(() => window.__demo && window.__duel, null, { timeout: 30000, polling: 50 });
    return { context, page };
  };

  {
    const { context, page } = await newPage('duel');
    const player = new ScriptedPlayer(page, budget);
    await page.waitForSelector('[data-menu="duel"]', { timeout: 30000 });
    await page.locator('[data-menu="duel"]').click();
    const lobbyText = await page.locator('[data-ui="duel-ai-card"]').innerText();
    check('lobby names the trained AI professor with its update count and no longer says "not installed"',
      TITLE.test(lobbyText) && !/尚未装入/.test(lobbyText), lobbyText);
    await page.locator('[data-ui="duel-ai"]').click();
    await page.waitForFunction(() => window.__duel.inspect().stage === 'playing', null, { timeout: 30000, polling: 50 });
    let state = await player.inspect();
    const ai = state.duel.ai;
    check('opponent uses the NN Boss and the live extended-state hash equals the embedded file hash',
      ai.kind === 1 && ai.bossModelHash === bossHash && ai.liveBossModelHash === bossHash && TITLE.test(ai.label), ai);
    // 玩家不动只推进时钟（玩家 Boss 会在约 540 tick 被学生击倒，对手随之停在同一 tick）
    state = await player.idle((s) => s.duel.ai.progress.tick >= 1500 || s.demo.phase !== 'playing', 1500);
    const ref = { ...state.duel.ai.progress };
    check('opponent advanced for many ticks', ref.tick >= 300, { ref, phase: state.demo.phase });
    check('live hash is still the embedded model after running', state.duel.ai.liveBossModelHash === bossHash, state.duel.ai);
    const replayB64 = await page.evaluate(() => window.__duel.aiReplayBase64());
    check('opponent replay is available', typeof replayB64 === 'string' && replayB64.length > 0);
    const replay = decodeReplay(base64ToBytes(replayB64));
    check('opponent replay header records the Boss model hash', (replay.header.bossModelHash >>> 0) === bossHash, replay.header);
    const core = await loadCore();
    const result = runReplay(core, replay, { params: patchParams, models: { boss: bossBytes } });
    report.replay = { header: replay.header, web: ref,
      node: { ok: result.ok, ticks: result.ticks, kills: result.kills, status: result.status, gpaHundredths: result.gpaHundredths, mismatches: result.mismatches } };
    check('Node runReplay recomputes the opponent run exactly (ticks, kills, status)', result.ok && result.mismatches.length === 0
      && result.ticks === replay.header.ticks && result.kills === replay.header.clientKills && result.status === replay.header.endStatus
      && result.ticks === ref.tick && result.kills === ref.kills, report.replay);
    await context.close();
  }

  {
    const { context, page } = await newPage('gallery');
    await page.waitForSelector('[data-menu="gallery"]', { timeout: 30000 });
    await page.locator('[data-menu="gallery"]').click();
    await page.waitForSelector('[data-ui="gallery-boss"]', { timeout: 30000 });
    const options = await page.locator('[data-ui="gallery-boss"] option').allInnerTexts();
    report.galleryOptions = options;
    check('gallery Boss list offers the trained AI professor (no "not trained" fallback entry)',
      options.some((text) => TITLE.test(text)) && !options.some((text) => /尚未/.test(text)), options);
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
  writeFileSync(path.join(output, 'boss-model.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, failure: report.failure, model: report.model,
    replay: report.replay && { web: report.replay.web, node: report.replay.node }, errors: report.errors, consoleErrors: report.consoleErrors,
    elapsedSeconds: report.elapsedSeconds }, null, 2));
  await browser?.close();
}
