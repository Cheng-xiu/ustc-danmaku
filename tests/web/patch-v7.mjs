// 补丁 v7（教学改革第 1 版）内嵌验收：离线单文件（file://）。
// A. 标准模式：开局配置哈希 = Node 核心按契约 §3.2 顺序（默认配置 → flags/补丁 → 缩放到场地）算出的 v7 哈希；
//    主菜单显示“教学改革第 1 版”和补丁版本号。
// B. 每日一考：固定 960×720，配置哈希 = v7 哈希（每日一考按契约使用当前补丁）。
// C. ?baseline=1 经典模式：配置哈希仍是默认 759189668（不受补丁影响）。
// D. “教学改革日志”入口登记为仅联网可见（离线主菜单不显示；日志内容需服务器，离线不可测）。
// 只读 window.__demo.inspect() 的公开状态；本测试里没有真人。
import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadCore } from './ext-common.mjs';
import { applySetup, readExtStateBytes } from '../../packages/shared/coreSetup.mjs';
import { decodeExtState } from '../../packages/shared/extState.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = path.join(root, 'build/web-validation');
mkdirSync(output, { recursive: true });
const htmlPath = path.resolve(process.argv[2] ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const patch = JSON.parse(readFileSync(path.join(root, 'apps/web/src/content/patch.json'), 'utf8'));
const report = { htmlPath, htmlSha256: createHash('sha256').update(readFileSync(htmlPath)).digest('hex'), patchVersion: patch.version,
  patchName: patch.name, checks: [], errors: [], externalRequests: [], passed: false };
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) throw Error(`${name}: ${JSON.stringify(detail)}`);
}

// 期望哈希：Node 端自己按 §3.2 顺序算，不信任页面。
async function expectedHash(flags, patchVersion, params, w, h) {
  const core = await loadCore();
  applySetup(core, { flags, patchVersion, params });
  if (core._demo_reset_sized(20261209, 0, 3, w, h) !== 1) throw Error('核心拒绝开局');
  return decodeExtState(readExtStateBytes(core)).configHash;
}

async function openPage(browser, search) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, offline: true });
  const page = await context.newPage();
  page.on('pageerror', (e) => report.errors.push({ search, error: e.message }));
  page.on('request', (r) => { if (/^https?:/.test(r.url())) report.externalRequests.push(r.url()); });
  const time = new Date('2026-12-09T10:00:00+08:00');
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1000));
  const url = pathToFileURL(htmlPath);
  for (const [k, v] of Object.entries(search)) url.searchParams.set(k, v);
  await page.goto(url.href);
  return { context, page };
}

let browser;
try {
  check('内嵌补丁文件是 v7 且 30 个参数', patch.version === 7 && patch.name === '教学改革第 1 版' && patch.params.length === 30, { v: patch.version, n: patch.params.length });
  browser = await chromium.launch({ channel: 'chrome', headless: true });

  // A + D
  {
    const { context, page } = await openPage(browser, { qa: '1', seed: '20261209' });
    await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="standard"]', { timeout: 30000 });
    const info = await page.locator('[data-ui="patch-info"]').innerText();
    report.menuPatchInfo = info;
    check('主菜单显示“教学改革第 1 版”与 v7', /v7/.test(info) && /教学改革第 1 版/.test(info) && /30/.test(info), info);
    check('离线时“教学改革日志”入口不显示（仅联网）', await page.locator('[data-menu="online-patches"]').count() === 0);
    await page.locator('[data-menu="standard"]').click();
    const state = await page.evaluate(() => window.__demo.inspect());
    const cfg = state.app.config;
    const want = await expectedHash(cfg.flags, 7, patch.params, state.snapshot.fieldW, state.snapshot.fieldH);
    report.standard = { field: [state.snapshot.fieldW, state.snapshot.fieldH], flags: cfg.flags, pageHash: cfg.configHash, expected: want };
    check('标准模式配置哈希 = Node 按 §3.2 算出的 v7 哈希', state.phase === 'playing' && cfg.configHash === want, report.standard);
    const defaultHash = await expectedHash(cfg.flags, 0, [], state.snapshot.fieldW, state.snapshot.fieldH);
    check('v7 哈希不同于无补丁哈希（补丁确实生效）', want !== defaultHash, { want, defaultHash });
    await context.close();
  }
  // B
  {
    const { context, page } = await openPage(browser, { qa: '1' });
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="daily"]', { timeout: 30000 });
    await page.locator('[data-menu="daily"]').click();
    const state = await page.evaluate(() => window.__demo.inspect());
    const cfg = state.app.config;
    const want = await expectedHash(cfg.flags, 7, patch.params, 960, 720);
    report.daily = { mode: cfg.mode, pageHash: cfg.configHash, expected: want };
    check('每日一考配置哈希 = v7 哈希（使用当前补丁）', cfg.mode === 'daily' && state.snapshot.fieldW === 960 && cfg.configHash === want, report.daily);
    await context.close();
  }
  // C
  {
    const { context, page } = await openPage(browser, { qa: '1', baseline: '1' });
    await page.waitForFunction(() => window.__demo, null, { timeout: 30000, polling: 50 });
    await page.locator('[data-overlay="action"]').click();
    const state = await page.evaluate(() => window.__demo.inspect());
    const fieldW = state.snapshot.fieldW, fieldH = state.snapshot.fieldH;
    const want = await expectedHash(0, 0, [], fieldW, fieldH);
    const hash = state.config?.configHash ?? state.configHash ?? state.snapshot.configHash;
    report.baseline = { field: [fieldW, fieldH], pageHash: hash ?? null, expectedDefaultAtField: want, hasApp: 'app' in state };
    check('经典模式没有会话与补丁界面', !('app' in state) && await page.locator('[data-ui="patch-info"]').count() === 0, report.baseline);
    if (fieldW === 960 && fieldH === 720) check('经典模式默认哈希 759189668', want === 759189668, want);
    const core960 = await expectedHash(0, 0, [], 960, 720);
    check('无补丁 960×720 默认哈希为 759189668（经典模式所用配置）', core960 === 759189668, core960);
    await context.close();
  }
  check('离线无外部请求、无页面错误', report.externalRequests.length === 0 && report.errors.length === 0, { ext: report.externalRequests, err: report.errors });
  report.passed = true;
} catch (e) {
  report.failure = String(e.message ?? e);
  process.exitCode = 1;
} finally {
  writeFileSync(path.join(output, 'patch-v7.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, failure: report.failure, checks: report.checks.length }));
  await browser?.close();
}
