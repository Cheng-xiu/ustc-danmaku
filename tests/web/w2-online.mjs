// W2 联网屏验收（Playwright + 系统 Chrome；真实服务器子进程 + 临时数据目录 + 真实 Wasm 复算）。
// A. file:// 离线：联网入口全部隐藏、不发任何 HTTP 请求、无页面错误与控制台错误；?server= 指向连不上的地址时同样静默离线。
// B. 同源但 /api 不存在（模拟 GitHub Pages 等静态托管）：静默离线，界面无错误提示。
// C. 同源联网：服务器先发布补丁 v7 → 网页采用服务器补丁 → 登记昵称 → 每日一考按 meta.daily 开考 → 不操作直到 Boss 倒下 →
//    自动上传、服务器复算 → 成绩单显示复算击倒数/GPA/名次/画像/推荐 → 排行榜显示本人（真人榜有、AI 虚拟玩家榜无）→
//    教学改革日志显示“教学改革第 1 版” → 标准模式中途弃局也静默上传（管理导出可见）。
// D. file:// + ?server= 指向真实服务器：跨源联网，排行榜可读。
// E. 手机视口下排行榜不横向溢出。
// 控制器是脚本（不操作或简单操作），不是真人试玩；上传的成绩是脚本对局。
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = path.join(root, 'build/web-validation');
mkdirSync(output, { recursive: true });
const htmlPath = path.resolve(process.argv[2] ?? path.join(root, 'build/release/ustc-danmaku-endless.html'));
const wasmPath = path.join(root, 'apps/web/public/wasm/demo-core.wasm');
const ADMIN = 'w2-test-admin-token';
const NICK = '测试同学W2';
const started = performance.now(), deadline = started + 420000;
const report = {
  method: 'Real server child process (temp DATA_DIR, same-origin static hosting of the single HTML, real Wasm verifier) + system Chrome. Scripted controller (idle / scripted input), not human play.',
  htmlPath, checks: [], errors: [], consoleErrors: [], passed: false,
};
let browser, server, dataDir;
function check(name, condition, detail) {
  report.checks.push({ name, pass: Boolean(condition), ...(detail === undefined ? {} : { detail }) });
  if (!condition) throw Error(`${name}: ${JSON.stringify(detail)}`);
}
function budget() { if (performance.now() > deadline) throw Error('w2-online exceeded 420-second wall-time budget.'); }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startServer() {
  dataDir = mkdtempSync(path.join(tmpdir(), 'w2-online-'));
  const child = spawn(process.execPath, [path.join(root, 'apps/server/src/index.mjs')], {
    cwd: root,
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, STATIC_DIR: path.dirname(htmlPath),
      STATIC_INDEX: path.basename(htmlPath), ADMIN_TOKEN: ADMIN, WASM_PATH: wasmPath, BANDIT_SEED: '12345' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`server did not start: ${log}`)), 20000);
    const onData = chunk => {
      log += chunk.toString('utf8');
      const match = /监听 [^\s:]+:(\d+)/.exec(log);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    };
    child.stderr.on('data', onData);
    child.stdout.on('data', onData);
    child.once('exit', code => { clearTimeout(timer); reject(Error(`server exited ${code}: ${log}`)); });
  });
  child.stderr.on('data', chunk => { report.serverLog = `${report.serverLog ?? ''}${chunk.toString('utf8')}`.slice(-4000); });
  return { child, port, base: `http://127.0.0.1:${port}` };
}

async function api(method, pathName, { body, token } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(server.base + pathName, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* NDJSON 或非 JSON */ }
  return { status: response.status, json, text };
}

async function newPage(url, { viewport = { width: 1440, height: 900 }, offline = false, label } = {}) {
  const context = await browser.newContext({ viewport, offline });
  const page = await context.newPage();
  const requests = [];
  page.on('pageerror', error => report.errors.push({ label, error: error.message }));
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const url = message.location()?.url ?? '';
    // 浏览器自动请求 /favicon.ico，服务器静态托管没有这个文件时记 404：不是页面脚本错误，单独记录（见报告 open issue）。
    if (/\/favicon\.ico$/.test(url)) { (report.faviconMisses ??= []).push({ label, url }); return; }
    report.consoleErrors.push({ label, text: message.text(), url });
  });
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  page.on('response', response => { if (response.status() >= 400) (report.httpErrors ??= []).push({ label, status: response.status(), url: response.url() }); });
  return { context, page, requests, open: () => page.goto(url) };
}

const inspect = page => page.evaluate(() => window.__demo.inspect());
// 无头 Chrome 开局头几帧偶尔超过 250 ms，主循环按“页面运行较慢”自动暂停（产品行为，与联网无关）：测试里按 Esc 继续。
let slowResumes = 0;
async function resumeIfPaused(page, state) {
  if (state.phase !== 'paused') return state;
  slowResumes++;
  await page.keyboard.press('Escape');
  await sleep(100);
  return inspect(page);
}
async function pauseNow(page) {
  for (let i = 0; i < 20; i++) {
    const state = await inspect(page);
    if (state.phase === 'paused') return state;
    if (state.phase === 'playing') await page.keyboard.press('Escape');
    await sleep(100);
  }
  return inspect(page);
}
const visibleMenuIds = page => page.locator('[data-menu]').evaluateAll(nodes => nodes.filter(n => n.offsetParent !== null).map(n => n.dataset.menu));

try {
  check('single HTML exists (run npm run build first)', existsSync(htmlPath), htmlPath);
  check('server verifier wasm exists (same build as the HTML)', existsSync(wasmPath), wasmPath);
  report.htmlSha256 = createHash('sha256').update(readFileSync(htmlPath)).digest('hex');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  report.browser = await browser.version();

  // ---------------- A：file:// 离线 ----------------
  {
    const fileUrl = pathToFileURL(htmlPath);
    fileUrl.searchParams.set('qa', '1');
    const { context, page, requests, open } = await newPage(fileUrl.href, { offline: true, label: 'file' });
    await open();
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="standard"]', { timeout: 30000 });
    await page.waitForTimeout(1500);
    const ids = await visibleMenuIds(page);
    report.offlineMenu = ids;
    check('file://: online-only entries hidden (leaderboard, my record, patch log)', !ids.includes('leaderboard') && !ids.includes('online-hub') && !ids.includes('online-patches'), ids);
    check('file://: daily entry still present and starts the offline daily directly', ids.includes('daily'));
    await page.locator('[data-menu="daily"]').click();
    const state = await inspect(page);
    check('file://: offline daily starts as before (W1 behaviour kept)', (state.phase === 'playing' || state.phase === 'paused')
      && state.app.config?.mode === 'daily' && state.app.config.fieldW === 960, { phase: state.phase, reason: state.reason, mode: state.app.config?.mode });
    check('file://: no HTTP requests at all', requests.length === 0, requests);
    const errorsHere = [...report.errors, ...report.consoleErrors].filter(e => e.label === 'file');
    check('file://: no page or console errors', errorsHere.length === 0, errorsHere);
    await context.close();
  }
  {
    const fileUrl = pathToFileURL(htmlPath);
    fileUrl.searchParams.set('server', 'http://127.0.0.1:9');
    const { context, page, open } = await newPage(fileUrl.href, { label: 'file-unreachable' });
    await open();
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="standard"]', { timeout: 30000 });
    await page.waitForTimeout(3000);
    const ids = await visibleMenuIds(page);
    const pageErrors = report.errors.filter(e => e.label === 'file-unreachable');
    // 连不上时浏览器自己会在控制台记一条网络失败（Failed to load resource / ERR_CONNECTION_REFUSED），不是页面脚本错误。
    const otherConsole = report.consoleErrors.filter(e => e.label === 'file-unreachable' && !/Failed to load resource|ERR_CONNECTION|net::/i.test(e.text));
    check('?server= unreachable: silently offline, no page errors, no notice shown',
      !ids.includes('leaderboard') && pageErrors.length === 0 && otherConsole.length === 0
      && await page.locator('[data-ui="screen-notice"]').isHidden(), { ids, pageErrors, otherConsole });
    report.consoleErrors = report.consoleErrors.filter(e => e.label !== 'file-unreachable');
    await context.close();
  }

  server = await startServer();
  report.serverPort = server.port;

  // ---------------- B：同源但没有 /api（静态托管） ----------------
  {
    const { context, page, open } = await newPage(`${server.base}/`, { label: 'static-404' });
    await page.route('**/api/**', route => route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not Found' }));
    await open();
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="standard"]', { timeout: 30000 });
    await page.waitForTimeout(1500);
    const ids = await visibleMenuIds(page);
    const pageErrors = report.errors.filter(e => e.label === 'static-404');
    check('same origin without API (404): silently offline, no page errors', !ids.includes('leaderboard') && pageErrors.length === 0
      && await page.locator('[data-ui="screen-notice"]').isHidden(), { ids, pageErrors });
    report.consoleErrors = report.consoleErrors.filter(e => !(e.label === 'static-404' && /Failed to load resource|404/.test(e.text)));
    await context.close();
  }

  // ---------------- C：同源联网全流程 ----------------
  const patch = await api('POST', '/api/admin/patches', { token: ADMIN, body: { version: 7, name: 'W2 测试补丁', notes: '桃李苑费用 25 → 30（测试用）',
    params: [['ring.cost', 30]], evidence: { note: 'w2 test fixture, not a balance result' }, source: 'w2-test' } });
  check('admin publishes patch v7 on the temp server', patch.status === 201, patch.json);
  const meta = (await api('GET', '/api/meta')).json;
  report.meta = { daily: meta.daily, patch: meta.patch };
  {
    const { context, page, open } = await newPage(`${server.base}/?qa=1`, { label: 'online' });
    await open();
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="leaderboard"]', { timeout: 30000 });
    const ids = await visibleMenuIds(page);
    report.onlineMenu = ids;
    check('online: leaderboard, my record and patch log entries appear', ['leaderboard', 'online-hub', 'online-patches'].every(id => ids.includes(id)), ids);
    const patchInfo = await page.locator('[data-ui="patch-info"]').innerText();
    check('online: main menu shows the server patch v7 (server content overrides embedded)', /v7/.test(patchInfo), patchInfo);

    // 登记昵称
    await page.locator('[data-menu="online-hub"]').click();
    const noticeText = await page.locator('[data-ui="net-data-notice"]').first().innerText();
    check('register: data notice (replay/stats recorded, no real identity) is shown before registering', /回放/.test(noticeText) && /操作统计/.test(noticeText) && /不收集真实身份/.test(noticeText), noticeText);
    await page.locator('[data-ui="net-nickname"]').fill(NICK);
    await page.locator('[data-ui="net-register-submit"]').click();
    await page.waitForSelector('[data-ui="net-player"]', { timeout: 15000 });
    check('register: nickname shown in my record', (await page.locator('[data-ui="net-player"]').innerText()).includes(NICK));
    const stored = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('ustc-danmaku.net.player:')).map(([k, v]) => [k, JSON.parse(v)]));
    check('register: token stored in localStorage keyed by server', stored.length === 1 && stored[0][0].endsWith(server.base)
      && typeof stored[0][1].token === 'string' && stored[0][1].nickname === NICK, stored.map(([k, v]) => [k, v.nickname]));
    const token = stored[0][1].token;
    await page.locator('[data-ui="back"]').click();

    // 每日一考
    await page.locator('[data-menu="daily"]').click();
    await page.waitForSelector('[data-ui="daily-start"]:not([disabled])', { timeout: 20000 }).catch(() => {});
    const dailyText = await page.locator('.ustc-screens').innerText();
    const startDisabled = await page.locator('[data-ui="daily-start"]').isDisabled();
    const dailyStatus = await page.locator('[data-ui="daily-status"]').innerText().catch(() => '');
    check('daily screen: start enabled (app wiring present: attachNetApp)', !startDisabled, { dailyStatus });
    check('daily screen shows date, seed and rule version', dailyText.includes(meta.daily.date) && /教学改革第 1 版/.test(dailyText), dailyText.slice(0, 400));
    await page.locator('[data-ui="daily-start"]').click();
    let state = await inspect(page);
    const cfg = state.app.config;
    report.dailyConfig = cfg;
    check('daily starts with the server seed, students, fixed field and patch v7', state.phase === 'playing' && cfg.mode === 'daily'
      && cfg.seedLo === meta.daily.seedLo && cfg.seedHi === meta.daily.seedHi && cfg.students === meta.daily.students
      && cfg.fieldW === 960 && cfg.fieldH === 720 && cfg.flags === meta.daily.flags && cfg.patchVersion === 7
      && JSON.stringify(cfg.params) === JSON.stringify([['ring.cost', 30]]), cfg);
    // 不操作：Boss 原地挨打（约 8 秒真实时间）。
    await page.bringToFront();
    const overDeadline = performance.now() + 90000;
    while ((state.phase === 'playing' || state.phase === 'paused') && performance.now() < overDeadline) {
      budget(); state = await resumeIfPaused(page, state); await sleep(500); state = await inspect(page);
    }
    check('idle daily run ends with the Boss down', state.phase === 'over', { phase: state.phase, tick: state.snapshot?.tick });
    const summary = state.app.lastRun.summary;
    report.dailyRun = { summary, header: state.app.lastRun.header };
    await page.waitForSelector('[data-ui="net-result"][data-state="done"], [data-ui="net-result"][data-state="error"]', { timeout: 60000 });
    const resultState = await page.locator('[data-ui="net-result"]').getAttribute('data-state');
    const resultText = await page.locator('[data-ui="net-result"]').innerText();
    report.resultText = resultText;
    check('result card: upload verified by the server', resultState === 'done', resultText);
    check('result card: verified kills equal the local summary and rank 1 today', await page.locator('[data-ui="net-result"]').getAttribute('data-kills') === String(summary.kills)
      && await page.locator('[data-ui="net-result"]').getAttribute('data-rank-daily') === '1', resultText);
    check('result card: shows GPA, personal best and recommendation', /GPA/.test(resultText) && /个人最佳/.test(resultText)
      && /系统推荐：.+（.+）/.test(resultText) && !/（系统推荐/.test(resultText), resultText);
    // 画像卡片的视觉由 W4 负责；这里核对它拿到的是 W2 上传结果里的服务器画像。
    const personaCard = page.locator('[data-ui="persona-card"]');
    await page.waitForSelector('[data-ui="persona-card"][data-source="server"]', { timeout: 30000 }).catch(() => {});
    report.personaCard = { source: await personaCard.getAttribute('data-source').catch(() => null), text: (await personaCard.innerText().catch(() => '')).slice(0, 200) };
    check('persona card (W4) shows the server persona from the upload result', report.personaCard.source === 'server'
      && /服务器画像/.test(report.personaCard.text), report.personaCard);
    // H1：联网时成绩单只有一处画像（W4 卡片，位于 'persona' 插槽）；上传结果条不再重复显示画像卡。
    const personaPlaces = await page.evaluate(() => {
      const visible = (n) => !!n && !n.hidden && n.getClientRects().length > 0;
      const cards = [...document.querySelectorAll('[data-ui="persona-card"]')];
      const panel = document.querySelector('[data-ui="net-result"]');
      return { cards: cards.length, visibleCards: cards.filter(visible).length,
        inPersonaSlot: cards.length === 1 && cards[0].parentElement?.dataset.reportSlot === 'persona',
        panelInNetSlot: panel?.parentElement?.dataset.reportSlot === 'net-result',
        panelHasPersonaHeading: /教授画像/.test(panel?.innerText ?? '') };
    });
    report.personaPlaces = personaPlaces;
    check('online result card shows exactly one persona (W4 card in the persona slot, none in the upload panel)',
      personaPlaces.cards === 1 && personaPlaces.visibleCards === 1 && personaPlaces.inPersonaSlot
      && personaPlaces.panelInNetSlot && !personaPlaces.panelHasPersonaHeading, personaPlaces);
    const overlayPlacement = await page.evaluate(() => {
      const report = document.querySelector('.demo-status-overlay [data-overlay="report"]');
      const panel = document.querySelector('[data-ui="net-result"]');
      const card = document.querySelector('[data-ui="persona-card"]');
      const order = () => [...report.parentElement.children].map(n => n.dataset.ui ?? n.dataset.overlay ?? n.tagName).join(',');
      return new Promise(resolve => {
        const first = order();
        let moves = 0;
        const observer = new MutationObserver(records => { moves += records.length; });
        observer.observe(report.parentElement, { childList: true });
        setTimeout(() => { observer.disconnect(); resolve({ first, last: order(), moves, panelAfterReport: !!(report.compareDocumentPosition(panel) & 4), cardPresent: !!card }); }, 1000);
      });
    });
    report.overlayPlacement = overlayPlacement;
    check('result panel and persona card stay put in the report card (no per-frame DOM reshuffling)', overlayPlacement.moves === 0
      && overlayPlacement.panelAfterReport, overlayPlacement);
    await page.screenshot({ path: path.join(output, 'w2-result.png') });

    const board = (await api('GET', `/api/leaderboard?mode=daily&scope=daily&date=${meta.daily.date}`)).json;
    report.serverBoard = board;
    check('server daily board lists the run with verified kills/ticks', board.entries.length === 1 && board.entries[0].nickname === NICK
      && board.entries[0].kills === summary.kills && board.entries[0].ticks === summary.tick && board.entries[0].isBot === false, board);
    const run = (await api('GET', `/api/runs/${board.entries[0].runId}`)).json;
    check('stored replay header: daily seed, patch 7, outcome dead', run.header.seedLo === meta.daily.seedLo && run.header.patchVersion === 7
      && run.header.outcome === 'dead' && run.header.mode === 'daily', run.header);

    // 排行榜屏
    await page.locator('[data-overlay="to-menu"]').click();
    await page.locator('[data-menu="leaderboard"]').click();
    await page.waitForSelector('[data-ui="lb-body"][data-state="ready"]', { timeout: 15000 });
    let lbText = await page.locator('[data-ui="lb-body"]').innerText();
    check('leaderboard (today, humans) shows me highlighted', lbText.includes(NICK) && await page.locator('[data-ui="lb-table"] tr.me').count() === 1, lbText);
    await page.locator('[data-ui="lb-kind"][data-kind="bot"]').click();
    await page.waitForSelector('[data-ui="lb-body"][data-state="ready"]', { timeout: 15000 });
    lbText = await page.locator('[data-ui="lb-body"]').innerText();
    check('AI virtual player board is separate and does not contain the human run', !lbText.includes(NICK), lbText);
    await page.locator('[data-ui="lb-kind"][data-kind="human"]').click();
    await page.locator('[data-ui="lb-scope"][data-scope="all"]').click();
    await page.waitForSelector('[data-ui="lb-body"][data-state="ready"]', { timeout: 15000 });
    lbText = await page.locator('[data-ui="lb-body"]').innerText();
    check('all-time board shows me with the rule version column', lbText.includes(NICK) && /教学改革第 1 版/.test(lbText), lbText);
    const noteText = await page.locator('.ustc-screens').innerText();
    check('leaderboard states the human/bot honesty rule', /未经实名或人机验证/.test(noteText));
    await page.screenshot({ path: path.join(output, 'w2-leaderboard.png') });
    await page.locator('[data-ui="back"]').click();

    // 教学改革日志
    await page.locator('[data-menu="online-patches"]').click();
    await page.waitForSelector('[data-ui="patch-list"] [data-version="7"]', { timeout: 15000 });
    const patchText = await page.locator('[data-ui="patch-list"]').innerText();
    check('patch log shows “教学改革第 1 版” with the diff', /教学改革第 1 版/.test(patchText) && /ring\.cost/.test(patchText) && /30/.test(patchText), patchText);
    await page.locator('[data-ui="back"]').click();

    // 我的学籍：推荐
    await page.locator('[data-menu="online-hub"]').click();
    const hubText = await page.locator('.ustc-screens').innerText();
    check('my record shows the latest verified run and “系统推荐：…（原因）”', /服务器复算通过/.test(hubText) && /系统推荐：.+（.+）/.test(hubText), hubText.slice(0, 600));
    await page.locator('[data-ui="back"]').click();

    // H1：主菜单档位面板用的是服务器推荐，且“推荐原因：”后不再重复“系统推荐：…”。
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-ui="tier-note"]', { timeout: 15000 });
    const tierNote = await page.locator('[data-ui="tier-note"]').innerText();
    report.tierNote = tierNote;
    check('main menu: “推荐原因：” shows the server reason without a repeated “系统推荐：” prefix',
      /^推荐原因：/.test(tierNote) && !/推荐原因：\s*(系统推荐|依据)/.test(tierNote) && /(局的操作更接近|第一次玩先从旁听生开始)/.test(tierNote), tierNote);

    // 标准模式中途弃局：静默上传（不入榜，进入行为数据）
    await page.locator('[data-menu="standard"]').click();
    state = await inspect(page);
    check('standard starts with the server patch', (state.phase === 'playing' || state.phase === 'paused') && state.app.config.patchVersion === 7, state.app.config);
    while (state.snapshot.tick < 150 && (state.phase === 'playing' || state.phase === 'paused')) {
      budget(); state = await resumeIfPaused(page, state); await sleep(250); state = await inspect(page);
    }
    state = await pauseNow(page);
    check('standard run paused after ≥150 ticks', state.phase === 'paused' && state.snapshot.tick >= 150, { phase: state.phase, tick: state.snapshot.tick });
    await page.locator('[data-overlay="to-menu"]').click();
    let exported = [];
    for (let i = 0; i < 40 && exported.length < 2; i++) {
      await sleep(250);
      const ndjson = await api('GET', '/api/admin/export', { token: ADMIN });
      exported = ndjson.text.split('\n').filter(Boolean).map(line => JSON.parse(line));
    }
    report.exported = exported.map(r => ({ mode: r.mode ?? r.header?.mode, outcome: r.outcome ?? r.header?.outcome, isBot: r.isBot }));
    check('abandoned standard run uploaded silently (admin export has daily dead + standard abandon)', exported.length === 2
      && exported.some(r => (r.header?.mode ?? r.mode) === 'standard' && (r.header?.outcome ?? r.outcome) === 'abandon'), report.exported);
    const rec = await api('GET', '/api/recommend', { token });
    check('server recommendation reachable with the stored token', rec.status === 200 && typeof rec.json.reason === 'string', rec.json);

    // 关页弃局（H1）：进行中的标准局在页面真正关闭（pagehide，非往返缓存）时经 keepalive 请求尽力上传。
    await page.locator('[data-menu="standard"]').click();
    state = await inspect(page);
    while (state.snapshot.tick < 120 && (state.phase === 'playing' || state.phase === 'paused')) {
      budget(); state = await resumeIfPaused(page, state); await sleep(250); state = await inspect(page);
    }
    const unloadTick = state.snapshot.tick;
    await page.close({ runBeforeUnload: false });
    let afterClose = exported;
    for (let i = 0; i < 40 && afterClose.length < 3; i++) {
      await sleep(250);
      const ndjson = await api('GET', '/api/admin/export', { token: ADMIN });
      afterClose = ndjson.text.split('\n').filter(Boolean).map(line => JSON.parse(line));
    }
    const closedRuns = afterClose.filter(r => (r.header?.mode ?? r.mode) === 'standard' && (r.header?.outcome ?? r.outcome) === 'abandon');
    report.unloadAbandon = { unloadTick, total: afterClose.length, standardAbandons: closedRuns.length,
      ticks: closedRuns.map(r => r.header?.ticks ?? r.ticks ?? null) };
    check('closing the page mid-run uploads the abandon replay (keepalive, best effort)', unloadTick >= 60 && afterClose.length === 3
      && closedRuns.length === 2, report.unloadAbandon);
    const onlineErrors = [...report.errors, ...report.consoleErrors].filter(e => e.label === 'online');
    check('online flow: no page or console errors', onlineErrors.length === 0, onlineErrors);
    await context.close();
  }

  // ---------------- D：file:// + ?server= 跨源联网 ----------------
  {
    const fileUrl = pathToFileURL(htmlPath);
    fileUrl.searchParams.set('server', server.base);
    const { context, page, open } = await newPage(fileUrl.href, { label: 'file-server' });
    await open();
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="leaderboard"]', { timeout: 30000 });
    await page.locator('[data-menu="leaderboard"]').click();
    await page.waitForSelector('[data-ui="lb-body"][data-state="ready"]', { timeout: 15000 });
    const text = await page.locator('[data-ui="lb-body"]').innerText();
    const errs = [...report.errors, ...report.consoleErrors].filter(e => e.label === 'file-server');
    check('file:// with ?server= goes online cross-origin and reads the board', text.includes(NICK) && errs.length === 0, { text, errs });
    await context.close();
  }

  // ---------------- E：手机视口（375×812）：四个联网屏都不横向溢出，主要按钮在可视区内 ----------------
  {
    const { context, page, open } = await newPage(`${server.base}/?qa=1`, { viewport: { width: 375, height: 812 }, label: 'mobile' });
    await open();
    await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="leaderboard"]', { timeout: 30000 });
    const overflowOf = () => page.evaluate(() => {
      const card = document.querySelector('.ustc-screen-card');
      return { card: card.scrollWidth - card.clientWidth, doc: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    report.mobile = {};
    const screens = [
      ['leaderboard', '[data-ui="lb-body"][data-state="ready"]', 'w2-leaderboard-mobile.png'],
      ['online-hub', '[data-ui="net-identity"]', 'w2-hub-mobile.png'],
      ['daily', '[data-ui="daily-facts"]', 'w2-daily-mobile.png'],
      ['online-patches', '[data-ui="patch-list"] [data-version="7"]', 'w2-patches-mobile.png'],
    ];
    for (const [menu, ready, shot] of screens) {
      await page.locator(`[data-menu="${menu}"]`).click();
      await page.waitForSelector(ready, { timeout: 15000 });
      await page.waitForTimeout(300);
      const overflow = await overflowOf();
      // 返回按钮滚动到可视区后能点到（不被其他层遮挡）。
      const back = page.locator('[data-ui="back"]').last();
      await back.scrollIntoViewIfNeeded();
      const box = await back.boundingBox();
      const hit = box && await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-ui="back"]') !== null, [box.x + box.width / 2, box.y + box.height / 2]);
      report.mobile[menu] = { overflow, backBox: box, backHittable: hit };
      await page.screenshot({ path: path.join(output, shot) });
      check(`mobile 375×812: ${menu} has no horizontal overflow and the back button is reachable`, overflow.card <= 1 && overflow.doc <= 1
        && hit && box.height >= 32, report.mobile[menu]);
      await back.click();
      await page.waitForSelector('.ustc-screens:not([hidden]) [data-menu="leaderboard"]', { timeout: 10000 });
    }
    // 手机上的成绩单：未登记时上传结果提示可见、“返回主菜单”能点到。
    await page.locator('[data-menu="daily"]').click();
    await page.waitForSelector('[data-ui="daily-start"]:not([disabled])', { timeout: 20000 });
    await page.locator('[data-ui="daily-start"]').click();
    let mState = await resumeIfPaused(page, await inspect(page));
    // 与 C 段的闲置局区分开：同种子下全程不操作的回放逐字节相同，服务器按指纹判为“已上传过”。这里先向右走一小段。
    await page.keyboard.down('KeyD'); await sleep(400); await page.keyboard.up('KeyD');
    mState = await inspect(page);
    const mDeadline = performance.now() + 90000;
    while (mState && (mState.phase === 'playing' || mState.phase === 'paused') && performance.now() < mDeadline) {
      budget(); mState = await resumeIfPaused(page, mState); await sleep(500); mState = await inspect(page);
    }
    await page.waitForSelector('[data-ui="net-result"][data-state="unregistered"]', { timeout: 15000 });
    const panel = page.locator('[data-ui="net-result"]');
    await panel.scrollIntoViewIfNeeded();
    const panelBox = await panel.boundingBox();
    const toMenu = page.locator('[data-overlay="to-menu"]');
    await toMenu.scrollIntoViewIfNeeded();
    const menuBox = await toMenu.boundingBox();
    const menuHit = menuBox && await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-overlay="to-menu"]') !== null, [menuBox.x + menuBox.width / 2, menuBox.y + menuBox.height / 2]);
    const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    report.mobile.result = { phase: mState?.phase, panelBox, menuBox, menuHit, docOverflow, text: await panel.innerText() };
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'w2-result-mobile.png') });
    check('mobile 375×812: report card shows the “not registered, not uploaded” hint and “返回主菜单” is reachable', mState?.phase === 'over'
      && panelBox && panelBox.width <= 375 && /未登记昵称/.test(report.mobile.result.text) && menuHit && docOverflow <= 1, report.mobile.result);
    // 结算后再登记：自动补传刚才那一局。
    await toMenu.click();
    await page.locator('[data-menu="online-hub"]').click();
    await page.locator('[data-ui="net-nickname"]').fill('W2手机补传');
    await page.locator('[data-ui="net-register-submit"]').click();
    await page.waitForSelector('[data-ui="net-recent"] [data-ui="net-rank"]', { timeout: 30000 }).catch(() => {});
    const hubAfter = await page.locator('[data-ui="net-recent"]').innerText();
    const boardAfter = (await api('GET', `/api/leaderboard?mode=daily&scope=daily&date=${meta.daily.date}`)).json;
    report.mobile.backfill = { hub: hubAfter, board: boardAfter.entries.map(e => [e.rank, e.nickname, e.kills, e.ticks]) };
    check('register after the run: the unregistered daily run is uploaded automatically and ranked', /服务器复算通过/.test(hubAfter)
      && boardAfter.entries.some(e => e.nickname === 'W2手机补传'), report.mobile.backfill);
    await context.close();
  }

  check('no runtime page errors or unexpected console errors overall', report.errors.length === 0 && report.consoleErrors.length === 0,
    { errors: report.errors, console: report.consoleErrors });
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  report.elapsedSeconds = (performance.now() - started) / 1000;
  report.slowPauseResumes = slowResumes;
  writeFileSync(path.join(output, 'w2-online.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, failure: report.failure, dailyRun: report.dailyRun?.summary,
    resultText: report.resultText, personaCard: report.personaCard, slowPauseResumes: slowResumes, exported: report.exported, unloadAbandon: report.unloadAbandon, errors: report.errors, consoleErrors: report.consoleErrors,
    elapsedSeconds: report.elapsedSeconds, report: path.join(output, 'w2-online.json') }, null, 2));
  await browser?.close();
  if (server) { server.child.kill(); await sleep(300); }
  if (dataDir) { try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows 上数据库文件可能仍被占用 */ } }
}
