// 任务 TRI：内嵌学生档位模型验收（Playwright + 系统 Chrome，离线 file:// 单文件）。
// 对 t1 与 t4 各开一局标准模式：
//   1. 主菜单档位下拉框里 t1–t4 都不再标“尚未训练”；
//   2. 开局后跑若干秒无页面错误、无外部请求，会话 flags 含学生 NN 位，
//      会话配置与扩展状态里的学生模型哈希 = tiers.json 的 studentModelHash = 模型文件字节的 FNV-1a；
//   3. Boss 站着不动直到被学生击倒，局后回放在 Node 里用 packages/shared runReplay + 同一模型文件复算，
//      tick、击倒数、结束状态、GPA 与网页一致。
// 只读 window.__demo.inspect() 的公开状态；不注入任何核心状态。Boss 一方是“站着不动”的脚本，不是真人试玩。
// 用法：node tests/web/tier-models.mjs [单文件 HTML 路径，默认 build/release/ustc-danmaku-endless.html]
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadCore } from './ext-common.mjs';
import { base64ToBytes, decodeReplay, runReplay } from '../../packages/shared/replay.mjs';
import { FLAG_STUDENT_NN } from '../../packages/shared/modes.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = path.join(root, 'build/web-validation');
mkdirSync(output, { recursive: true });
const htmlPath = path.resolve(process.argv[2] ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const contentDir = path.join(root, 'apps/web/src/content');
const SEED = 20261209;
const started = performance.now(), deadline = started + 420000;
const report = {
  method: 'Offline single HTML (file://) in system Chrome; clock installed and paused before navigation; main-menu tier select + standard mode; Boss stands still; only public inspect() state read. Not human play.',
  htmlPath, htmlSha256: createHash('sha256').update(readFileSync(htmlPath)).digest('hex'),
  checks: [], errors: [], consoleErrors: [], externalRequests: [], tiers: {}, passed: false,
};
let browser;
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) throw Error(`${name}: ${JSON.stringify(detail)}`);
}
function budget() { if (performance.now() > deadline) throw Error('tier-models exceeded 420-second wall-time budget.'); }

/** FNV-1a 32 位（与核心 ai_model_hash 同一算法）。 */
function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

/** 当前内嵌补丁的参数（服务器复算时同样按补丁版本取）；补丁为空时即 []。 */
function patchParams() { return JSON.parse(readFileSync(path.join(contentDir, 'patch.json'), 'utf8')).params ?? []; }

/** tiers.json 与 models/*.udnn：按哈希找到模型文件。 */
function tierModels() {
  const tiers = JSON.parse(readFileSync(path.join(contentDir, 'tiers.json'), 'utf8'));
  const files = readdirSync(path.join(contentDir, 'models')).filter((name) => name.endsWith('.udnn') && !name.startsWith('boss-'));
  const byHash = new Map(files.map((file) => {
    const bytes = new Uint8Array(readFileSync(path.join(contentDir, 'models', file)));
    return [fnv1a(bytes), { file, bytes }];
  }));
  return { tiers, byHash };
}

async function openPage(search) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, offline: true });
  const page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push({ search, error: error.message }));
  page.on('console', (message) => { if (message.type() === 'error') report.consoleErrors.push({ search, text: message.text() }); });
  page.on('request', (request) => { if (/^https?:/.test(request.url())) report.externalRequests.push(request.url()); });
  const time = new Date('2026-12-09T10:00:00+08:00');
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1000));
  const url = pathToFileURL(htmlPath);
  for (const [key, value] of Object.entries(search)) url.searchParams.set(key, value);
  await page.goto(url.href);
  return { context, page };
}

async function playTier(tierId, tiers, byHash) {
  const tier = tiers.find((entry) => entry.id === tierId);
  check(`${tierId}: tiers.json has a model hash and the file is in models/`, tier && Number.isInteger(tier.studentModelHash)
    && byHash.has(tier.studentModelHash), tier);
  const model = byHash.get(tier.studentModelHash);
  const { context, page } = await openPage({ qa: '1', seed: String(SEED) });
  try {
    await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
    const inspect = () => page.evaluate(() => window.__demo.inspect());
    await page.waitForSelector('[data-ui="tier-select"]', { timeout: 30000 });
    const options = await page.locator('[data-ui="tier-select"] option').allTextContents();
    report.tierOptions = options;
    check(`${tierId}: tier selector no longer marks any tier as untrained`, options.length === 6
      && options.filter((text) => /尚未训练/.test(text)).length === 0
      && options.filter((text) => /NN 学生/.test(text)).length >= 4, options);
    await page.locator('[data-ui="tier-select"]').selectOption(tierId);
    await page.locator('[data-menu="standard"]').click();
    let state = await inspect();
    const cfg = state.app.config;
    check(`${tierId}: standard mode starts with the NN tier, NN flag and the tier's model hash`, state.phase === 'playing'
      && cfg.mode === 'standard' && cfg.tier?.id === tierId && cfg.tier?.nn === true && (cfg.flags & FLAG_STUDENT_NN) !== 0
      && cfg.studentModelHash === tier.studentModelHash && cfg.seedLo === SEED, cfg);
    // 精确核对 [键, 值] 对，避免数字 1000 恰好出现在别处时误判通过
    const mixPairs = [...(cfg.headerParams ?? []), ...(cfg.params ?? [])]
      .filter((pair) => Array.isArray(pair) && pair[0] === 'student.nn_mix_permille');
    check(`${tierId}: header params carry student.nn_mix_permille = tiers.json mixPermille`,
      mixPairs.length >= 1 && mixPairs.every((pair) => pair[1] === tier.mixPermille), { headerParams: cfg.headerParams, params: cfg.params });
    // 跑若干秒（Boss 不动）
    for (let i = 0; i < 10; ++i) { budget(); await page.clock.runFor(500); }
    state = await inspect();
    check(`${tierId}: a few seconds of play without page errors`, state.snapshot.tick >= 240 && report.errors.length === 0
      && report.consoleErrors.length === 0, { tick: state.snapshot.tick, errors: report.errors, console: report.consoleErrors });
    check(`${tierId}: extension state reports the same student model hash`,
      (state.app.extState.studentModelHash >>> 0) === tier.studentModelHash, state.app.extState.studentModelHash);
    // 站着不动直到 Boss 倒下（学生 NN 开火命中）
    while (state.phase === 'playing' && state.snapshot.tick < 60 * 600) {
      budget();
      await page.clock.runFor(1000);
      state = await inspect();
    }
    check(`${tierId}: Boss goes down and the run ends`, state.phase === 'over' && state.snapshot.status !== 0,
      { phase: state.phase, tick: state.snapshot.tick });
    const run = state.app.lastRun;
    check(`${tierId}: replay header records the NN flag and the tier model hash`, run && run.header.mode === 'standard'
      && (run.header.flags & FLAG_STUDENT_NN) !== 0 && (run.header.studentModelHash >>> 0) === tier.studentModelHash
      && run.header.ticks === state.snapshot.tick, run && run.header);
    await page.screenshot({ path: path.join(output, `tier-models-${tierId}-over.png`) });
    const replay = decodeReplay(base64ToBytes(await page.evaluate(() => window.__demo.lastReplayBase64())));
    const core = await loadCore();
    const result = runReplay(core, replay, { params: patchParams(), models: { student: model.bytes } });
    const entry = {
      tier: tier.id, name: tier.name, model: model.file, modelBytes: model.bytes.length, studentModelHash: tier.studentModelHash,
      mixPermille: tier.mixPermille, web: { ticks: state.snapshot.tick, kills: state.snapshot.kills, status: state.snapshot.status,
        gpaHundredths: state.snapshot.gpaHundredths, bossHitsTaken: state.app.extState.bossHitsTaken },
      node: { ok: result.ok, ticks: result.ticks, kills: result.kills, status: result.status, gpaHundredths: result.gpaHundredths,
        mismatches: result.mismatches }, replayBodyBytes: replay.body.length,
    };
    report.tiers[tierId] = entry;
    check(`${tierId}: Node runReplay with the same model recomputes ticks, kills, status and GPA exactly`, result.ok
      && result.mismatches.length === 0 && result.ticks === state.snapshot.tick && result.kills === state.snapshot.kills
      && result.status === state.snapshot.status && result.gpaHundredths === state.snapshot.gpaHundredths, entry);
    // 反例：换成另一档的模型复算必须被哈希核对拒绝
    const other = [...byHash.values()].find((m) => fnv1a(m.bytes) !== tier.studentModelHash);
    if (other) {
      let rejected = false;
      try { runReplay(await loadCore(), replay, { params: patchParams(), models: { student: other.bytes } }); } catch (error) { rejected = /哈希/.test(error.message); }
      check(`${tierId}: replay with a different tier's model is rejected by the hash check`, rejected, other.file);
    }
  } finally {
    await context.close();
  }
}

try {
  check('single HTML has no external script or stylesheet references', !/<script[^>]*\bsrc=|<link[^>]*\bhref=/i.test(readFileSync(htmlPath, 'utf8')));
  const { tiers, byHash } = tierModels();
  report.embedded = [...byHash.entries()].map(([hash, m]) => ({ file: m.file, hash, bytes: m.bytes.length }));
  check('tiers.json t1–t4 all point to distinct embedded models', ['t1', 't2', 't3', 't4'].every((id) => byHash.has(tiers.find((t) => t.id === id)?.studentModelHash))
    && new Set(['t1', 't2', 't3', 't4'].map((id) => tiers.find((t) => t.id === id).studentModelHash)).size === 4, tiers);
  const html = readFileSync(htmlPath, 'utf8');
  const embeddedJson = JSON.parse(readFileSync(path.join(contentDir, 'models/embedded.json'), 'utf8'));
  check('single HTML contains every embedded model as base64', embeddedJson.models.length >= 4
    && embeddedJson.models.every((m) => html.includes(m.base64.slice(0, 2000))), embeddedJson.models.map((m) => m.file));
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  report.browser = await browser.version();
  for (const tierId of ['t1', 't4']) await playTier(tierId, tiers, byHash);
  check('no external requests', report.externalRequests.length === 0, report.externalRequests);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
} finally {
  await browser?.close();
  report.wallSeconds = Math.round((performance.now() - started) / 100) / 10;
  writeFileSync(path.join(output, 'tier-models.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, failed: report.checks.filter((c) => !c.pass).map((c) => c.name),
    tiers: Object.fromEntries(Object.entries(report.tiers).map(([id, t]) => [id, { model: t.model, hash: t.studentModelHash, web: t.web, nodeOk: t.node.ok }])),
    failure: report.failure, wallSeconds: report.wallSeconds }, null, 1));
  if (!report.passed) process.exitCode = 1;
}
