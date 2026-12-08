// 联网屏（W2）：我的学籍（昵称登记、最近成绩、系统推荐）、排行榜、每日一考、教学改革日志，以及成绩单里的上传结果。
// 通过注册机制接入：同 id 覆盖占位屏 'leaderboard'；联网时把主菜单“每日一考”改为先进入本文件的每日一考屏。
// 没有服务器时这些入口全部隐藏（requiresOnline），也不发任何请求、不报错。
import { isBaselineUrl } from '../../app/modes';
import { onOnlineChange } from '../../app/online';
import { getPatch } from '../../content';
import {
  countedReasonText, dailyReadiness, fetchDuelBoard, fetchLeaderboard, forgetPlayer, formatDate, formatGpa, formatTicks,
  getLastUpload, getMeta, getPatchLog, getPersona, getPlayer, getServerRecommendation, initNet, netChangeVersion,
  onNetChange, patchLabel, splitRecommendation, refreshPatchLog, registerNickname, resyncContent, retryLastUpload, seedHex, serverBase, startDaily,
  tierById, type LeaderboardEntry, type PatchEntry, type UploadState,
} from '../../net';
import { element, menuEntriesFor, registerMenuEntry, registerScreen, registerWidget, type MenuEntry, type ScreenAppApi } from './registry';
import './online-screens.css';

const HONESTY = '“真人”指未声明为机器人的玩家（注册时自报，未经实名或人机验证）；AI 虚拟玩家的数据单独统计、单独成榜。';

// ---------------------------------------------------------------- 菜单入口

registerMenuEntry({ id: 'online-hub', label: '我的学籍', hint: '登记昵称、最近成绩与名次、系统推荐', order: 62, requiresOnline: true, screen: 'online-hub' });
registerMenuEntry({ id: 'online-patches', label: '教学改革日志', hint: '每一版平衡补丁改了什么', order: 64, requiresOnline: true, screen: 'online-patches' });

// 主菜单“每日一考”：离线时保持 W1 的直接开局（本地日期种子、成绩不上传）；联网时先进入每日一考屏，按服务器声明开考。
const offlineDailyEntry: MenuEntry | undefined = menuEntriesFor(false).find((entry) => entry.id === 'daily');
function syncDailyEntry(online: boolean): void {
  if (!offlineDailyEntry) return;
  if (online) {
    const { startMode: _ignored, ...rest } = offlineDailyEntry;
    registerMenuEntry({ ...rest, hint: '全服同一种子与档位，服务器复算后上榜', screen: 'online-daily' });
  } else registerMenuEntry(offlineDailyEntry);
}
// 先于 AppShell 的刷新监听器注册，菜单刷新时入口已切换。
onOnlineChange(syncDailyEntry);

// ?baseline=1 是今天的经典流程，不做联网检测。
if (!isBaselineUrl(window.location.search)) initNet();

// ---------------------------------------------------------------- 公共小部件

function backButton(app: ScreenAppApi, text = '返回主菜单'): HTMLButtonElement {
  const back = element('button', { className: 'ustc-back', text, attrs: { type: 'button', 'data-ui': 'back' } });
  back.addEventListener('click', () => app.closeScreen());
  return back;
}

function offlineNotice(host: HTMLElement, app: ScreenAppApi, title: string): void {
  host.append(element('h2', { text: title }),
    element('p', { className: 'demo-overlay-description', text: '没有连上游戏服务器，联网功能暂不可用。离线单文件可以照常游玩。' }),
    backButton(app));
}

function tierName(id: string): string { return tierById(id)?.name ?? id; }

/** “系统推荐：某某班（原因）”。 */
function recommendLine(tier: string, reason: string, attrs: Record<string, string> = {}): HTMLElement {
  const { head, why } = splitRecommendation(tierName(tier), reason);
  return element('p', { className: 'ustc-net-rec', attrs }, '系统推荐：', element('strong', { text: head }), why ? `（${why}）` : '');
}

/** 昵称登记表单。onDone 在成功后调用。 */
function registerForm(onDone: () => void, buttonText = '登记'): HTMLElement {
  const form = element('form', { className: 'ustc-net-form', attrs: { 'data-ui': 'net-register' } });
  const input = element('input', { attrs: { type: 'text', maxlength: '32', autocomplete: 'nickname', placeholder: '昵称（1–16 个字）',
    'aria-label': '昵称', 'data-ui': 'net-nickname', enterkeyhint: 'done' } });
  const submit = element('button', { text: buttonText, attrs: { type: 'submit', 'data-ui': 'net-register-submit' } });
  const error = element('p', { className: 'ustc-note ustc-net-error', attrs: { 'data-ui': 'net-register-error', role: 'alert' } });
  error.hidden = true;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit.disabled = true;
    error.hidden = true;
    void registerNickname(input.value).then((problem) => {
      submit.disabled = false;
      if (problem) { error.textContent = problem; error.hidden = false; input.focus(); return; }
      onDone();
    });
  });
  const wrap = element('div', {}, form, error);
  form.append(input, submit);
  return wrap;
}

/** 上传结果的文字（成绩单与学籍屏共用）。画像卡片的视觉由 W4 做，这里只给文字版数据。 */
function uploadLines(upload: UploadState): HTMLElement[] {
  const lines: HTMLElement[] = [];
  const p = (text: string, className = '') => element('p', { className, text });
  switch (upload.state) {
    case 'unregistered':
      lines.push(p('未登记昵称，本局成绩没有上传。回到主菜单 →「我的学籍」登记后会自动补传本局。', 'warn'));
      break;
    case 'uploading':
      lines.push(element('p', { className: 'pulse', text: '正在上传，服务器按同一份规则逐 tick 复算本局…' }));
      break;
    case 'error':
      lines.push(p(upload.message, 'warn'));
      break;
    case 'done': {
      const r = upload.result;
      const head = element('p', {}, '服务器复算通过：击倒 ', element('strong', { text: String(r.kills) }),
        ` 人 · GPA `, element('strong', { text: formatGpa(r.gpaHundredths) }), ` · 存活 ${formatTicks(r.ticks)}`);
      lines.push(head);
      if (r.counted) {
        const parts = [r.rank.daily !== null ? `今日榜第 ${r.rank.daily} 名` : '', r.rank.all !== null ? `总榜第 ${r.rank.all} 名` : ''].filter(Boolean);
        lines.push(element('p', { attrs: { 'data-ui': 'net-rank' } }, '名次：', element('strong', { text: parts.join(' · ') || '已上榜' })));
      } else {
        const text = countedReasonText(r.countedReason, upload.run.mode);
        if (text) lines.push(p(text));
      }
      if (r.personalBest) {
        lines.push(p(`个人最佳（本模式）：击倒 ${r.personalBest.kills} 人 · GPA ${formatGpa(r.personalBest.gpaHundredths)} · ${formatTicks(r.personalBest.ticks)}${r.personalBest.isNew ? '（本局刷新纪录！）' : ''}`));
      }
      // 教授画像在成绩单里由 W4 的画像卡片显示（它读 getLastUpload() 里的服务器画像），这里不重复；学籍屏另有文字版。
      if (r.recommendation?.tier) {
        lines.push(recommendLine(r.recommendation.tier, r.recommendation.reason, { 'data-ui': 'net-recommend' }));
      }
      break;
    }
  }
  return lines;
}

// ---------------------------------------------------------------- 成绩单里的上传结果（对局小部件）

registerWidget({
  slot: 'net-result',
  priority: 0,
  mount(host) {
    const panel = element('section', { className: 'ustc-net-result', attrs: { 'data-ui': 'net-result', 'aria-live': 'polite', 'aria-label': '成绩上传' } });
    panel.hidden = true;
    const retry = element('button', { text: '重试上传', attrs: { type: 'button', 'data-ui': 'net-retry' } });
    retry.addEventListener('click', () => retryLastUpload());
    let renderedVersion = -1;
    let renderedUpload: UploadState | null = null;
    const place = () => {
      // 结算时 HUD 状态卡（z-index 10）盖住战场里的小部件层，所以把结果挂到成绩单的报告表之后；找不到时留在小部件槽位里。
      // 只要已在报告表之后的同一容器里就不再移动：W4 的画像卡片也插在报告表后面，两边都要求“紧挨着”会每帧互相挤位置。
      const anchor = document.querySelector('.demo-status-overlay [data-overlay="report"]');
      if (anchor) {
        const after = panel.parentElement === anchor.parentElement
          && (anchor.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        if (!after) anchor.after(panel);
      } else if (panel.parentElement !== host) host.append(panel);
    };
    return {
      update(frame) {
        const upload = getLastUpload();
        const show = frame.phase === 'over' && upload !== null;
        if (!show) { if (!panel.hidden) panel.hidden = true; return; }
        place();
        panel.hidden = false;
        if (renderedVersion === netChangeVersion() && renderedUpload === upload) return;
        renderedVersion = netChangeVersion();
        renderedUpload = upload;
        panel.dataset.state = upload.state;
        const r = upload.state === 'done' ? upload.result : null;
        panel.dataset.kills = r ? String(r.kills) : '';
        panel.dataset.rankDaily = r?.rank.daily != null ? String(r.rank.daily) : '';
        panel.dataset.rankAll = r?.rank.all != null ? String(r.rank.all) : '';
        panel.replaceChildren(...uploadLines(upload));
        if (upload.state === 'error' && upload.retryable) panel.append(retry);
      },
      dispose() { panel.remove(); },
    };
  },
});

// ---------------------------------------------------------------- 我的学籍

registerScreen({
  id: 'online-hub',
  title: '我的学籍',
  render(host, { app }) {
    if (!app.isOnline()) { offlineNotice(host, app, '我的学籍'); return; }
    const identity = element('div', { className: 'ustc-panel', attrs: { 'data-ui': 'net-identity' } });
    const recent = element('div', { className: 'ustc-panel', attrs: { 'data-ui': 'net-recent' } });
    const rec = element('div', { className: 'ustc-panel ustc-net-rec', attrs: { 'data-ui': 'net-recommend-panel' } });
    const paint = () => {
      const player = getPlayer();
      identity.replaceChildren();
      if (player) {
        const change = element('button', { className: 'ustc-back', text: '换个昵称（新建学籍）', attrs: { type: 'button', 'data-ui': 'net-forget' } });
        change.addEventListener('click', () => forgetPlayer());
        identity.append(element('p', { attrs: { 'data-ui': 'net-player' } }, '已登记：', element('strong', { text: player.nickname })),
          element('p', { className: 'ustc-note', text: '每日一考与其他对局结束后自动上传，由服务器按同一份规则复算；以复算结果计分。' }), change);
      } else {
        identity.append(element('p', { text: '登记一个昵称即可上传成绩、上排行榜。不需要密码，学籍只保存在这台设备的浏览器里。' }),
          registerForm(() => paint()));
      }
      const upload = getLastUpload();
      recent.hidden = !upload;
      recent.replaceChildren(element('p', { className: 'ustc-eyebrow', text: '最近一局' }), ...(upload ? uploadLines(upload) : []));
      if (upload?.state === 'error' && upload.retryable) {
        const retry = element('button', { className: 'ustc-back', text: '重试上传', attrs: { type: 'button', 'data-ui': 'net-retry' } });
        retry.addEventListener('click', () => retryLastUpload());
        recent.append(retry);
      }
      const server = getServerRecommendation();
      const persona = getPersona();
      rec.replaceChildren();
      if (server) {
        rec.append(recommendLine(server.tier, server.reason));
      } else {
        rec.append(element('p', { text: player ? '系统推荐：暂无（服务器还没有给出推荐）。' : '登记并打几局后，系统会按你的对局表现推荐学生档位。' }));
      }
      if (persona?.name) rec.append(element('p', {}, '教授画像：', element('strong', { text: persona.name }), persona.provisional ? '（暂定：对局少于 3 局）' : ''));
      rec.append(element('p', { className: 'ustc-note', text: '推荐只影响“开始游戏”（标准模式）的默认档位，主菜单里可随时手动改选；每日一考等排行榜模式对所有人使用同一版规则，不受个性化影响。' }));
    };
    paint();
    const toBoard = element('button', { className: 'ustc-back', text: '排行榜', attrs: { type: 'button', 'data-ui': 'to-leaderboard' } });
    toBoard.addEventListener('click', () => app.openScreen('leaderboard'));
    const toPatches = element('button', { className: 'ustc-back', text: '教学改革日志', attrs: { type: 'button', 'data-ui': 'to-patches' } });
    toPatches.addEventListener('click', () => app.openScreen('online-patches'));
    host.append(element('span', { className: 'ustc-eyebrow', text: `联网 · ${serverLabel()}` }), element('h2', { text: '我的学籍' }),
      identity, recent, rec, element('p', { className: 'ustc-note', text: HONESTY }),
      element('div', { className: 'ustc-net-actions' }, toBoard, toPatches, backButton(app)));
    // 登记、上传、推荐变化时只重画本屏的面板（不重建表单外的结构）。
    let seen = netChangeVersion();
    const off = onNetChange(() => {
      if (netChangeVersion() === seen) return;
      seen = netChangeVersion();
      // 正在输入昵称时不重画，免得打断输入。
      if (identity.contains(document.activeElement) && !getPlayer()) return;
      paint();
    });
    return off;
  },
});

function serverLabel(): string {
  const base = serverBase();
  if (!base) return '';
  try { return new URL(base).host; } catch { return base; }
}

// ---------------------------------------------------------------- 排行榜

type BoardScope = 'daily' | 'all' | 'duel';

function rulesNote(): string {
  const meta = getMeta();
  if (!meta) return '';
  const d = meta.daily;
  return `只显示当前规则下的每日一考成绩：${patchLabel(d.patchVersion)}、学生档位「${d.tier.name}」、${d.students} 名起步、960×720 场地。规则更新后旧成绩自动下榜（仍保存在服务器上）。按击倒数降序、用时升序排名。`;
}

function leaderboardTable(entries: LeaderboardEntry[], me: LeaderboardEntry | null): HTMLElement {
  if (entries.length === 0 && !me) return element('p', { className: 'ustc-net-empty', attrs: { 'data-ui': 'lb-empty' }, text: '还没有人上榜。打一局每日一考，成为第一名！' });
  const table = element('table', { className: 'ustc-net-table', attrs: { 'data-ui': 'lb-table' } });
  table.append(element('thead', {}, element('tr', {},
    element('th', { className: 'num', text: '名次' }), element('th', { text: '昵称' }), element('th', { className: 'num', text: '击倒' }),
    element('th', { className: 'num', text: 'GPA' }), element('th', { className: 'num opt', text: '存活' }), element('th', { className: 'opt', text: '规则' }))));
  const body = element('tbody');
  const row = (entry: LeaderboardEntry, isMe: boolean) => element('tr', { className: isMe ? 'me' : '', attrs: { 'data-rank': String(entry.rank), 'data-bot': String(entry.isBot) } },
    element('td', { className: 'num', text: String(entry.rank) }),
    element('td', { className: 'name', text: entry.isBot ? `${entry.nickname}（AI）` : entry.nickname, attrs: { title: entry.nickname } }),
    element('td', { className: 'num', text: String(entry.kills) }),
    element('td', { className: 'num', text: formatGpa(entry.gpaHundredths) }),
    element('td', { className: 'num opt', text: formatTicks(entry.ticks) }),
    element('td', { className: 'opt', text: patchLabel(entry.patchVersion) }));
  for (const entry of entries) body.append(row(entry, me !== null && entry.runId === me.runId));
  if (me && !entries.some((entry) => entry.runId === me.runId)) {
    body.append(element('tr', {}, element('td', { className: 'num', text: '…', attrs: { colspan: '6' } })), row(me, true));
  }
  table.append(body);
  return element('div', { className: 'ustc-net-table-wrap' }, table);
}

registerScreen({
  id: 'leaderboard',
  title: '排行榜',
  render(host, { app }) {
    if (!app.isOnline()) { offlineNotice(host, app, '排行榜'); return; }
    let scope: BoardScope = 'daily';
    let bots = false;
    let controller: AbortController | null = null;
    const meta = getMeta();
    const scopes = element('div', { className: 'ustc-net-tabs', attrs: { role: 'group', 'aria-label': '榜单' } });
    const kinds = element('div', { className: 'ustc-net-tabs', attrs: { role: 'group', 'aria-label': '真人或 AI 虚拟玩家' } });
    const note = element('p', { className: 'ustc-note', attrs: { 'data-ui': 'lb-note' } });
    const body = element('div', { attrs: { 'data-ui': 'lb-body' } });
    const tab = (group: HTMLElement, label: string, attrs: Record<string, string>, onClick: () => void) => {
      const button = element('button', { text: label, attrs: { type: 'button', 'aria-pressed': 'false', ...attrs } });
      button.addEventListener('click', onClick);
      group.append(button);
      return button;
    };
    const scopeButtons: Record<BoardScope, HTMLButtonElement> = {
      daily: tab(scopes, `今日榜${meta ? `（${meta.daily.date}）` : ''}`, { 'data-ui': 'lb-scope', 'data-scope': 'daily' }, () => { scope = 'daily'; void load(); }),
      all: tab(scopes, '总榜', { 'data-ui': 'lb-scope', 'data-scope': 'all' }, () => { scope = 'all'; void load(); }),
      duel: tab(scopes, '对决胜负', { 'data-ui': 'lb-scope', 'data-scope': 'duel' }, () => { scope = 'duel'; void load(); }),
    };
    const humanButton = tab(kinds, '真人', { 'data-ui': 'lb-kind', 'data-kind': 'human' }, () => { bots = false; void load(); });
    const botButton = tab(kinds, 'AI 虚拟玩家', { 'data-ui': 'lb-kind', 'data-kind': 'bot' }, () => { bots = true; void load(); });

    async function load(): Promise<void> {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      for (const [key, button] of Object.entries(scopeButtons)) button.setAttribute('aria-pressed', String(key === scope));
      humanButton.setAttribute('aria-pressed', String(!bots));
      botButton.setAttribute('aria-pressed', String(bots));
      body.dataset.state = 'loading';
      body.replaceChildren(element('p', { className: 'ustc-net-empty', text: '正在读取榜单…' }));
      note.textContent = scope === 'duel'
        ? '对决胜负按胜场降序。对决中的击倒数由客户端自报、不复算，只作胜负记录，不入成绩榜。'
        : `${bots ? 'AI 虚拟玩家榜：机器人账号（isBot）的成绩，与真人分开。' : '真人榜：不含 AI 虚拟玩家。'}${rulesNote()}`;
      try {
        if (scope === 'duel') {
          const board = await fetchDuelBoard(bots, current.signal);
          if (current.signal.aborted) return;
          if (board.entries.length === 0) body.replaceChildren(element('p', { className: 'ustc-net-empty', attrs: { 'data-ui': 'lb-empty' }, text: '还没有对决记录。' }));
          else {
            const table = element('table', { className: 'ustc-net-table', attrs: { 'data-ui': 'lb-table' } });
            table.append(element('thead', {}, element('tr', {}, element('th', { className: 'num', text: '名次' }), element('th', { text: '昵称' }),
              element('th', { className: 'num', text: '胜' }), element('th', { className: 'num', text: '负' }), element('th', { className: 'num opt', text: '场次' }))));
            const tbody = element('tbody');
            for (const entry of board.entries) {
              tbody.append(element('tr', { attrs: { 'data-rank': String(entry.rank) } }, element('td', { className: 'num', text: String(entry.rank) }),
                element('td', { className: 'name', text: entry.nickname }), element('td', { className: 'num', text: String(entry.wins) }),
                element('td', { className: 'num', text: String(entry.losses) }), element('td', { className: 'num opt', text: String(entry.games) })));
            }
            table.append(tbody);
            body.replaceChildren(element('div', { className: 'ustc-net-table-wrap' }, table));
          }
        } else {
          const board = await fetchLeaderboard(scope, bots, current.signal);
          if (current.signal.aborted) return;
          body.replaceChildren(leaderboardTable(board.entries, board.me));
          if (!getPlayer()) body.append(element('p', { className: 'ustc-note', text: '在「我的学籍」登记昵称后，你的名次会高亮显示。' }));
        }
        body.dataset.state = 'ready';
      } catch {
        if (current.signal.aborted) return;
        body.dataset.state = 'error';
        body.replaceChildren(element('p', { className: 'ustc-net-empty', text: '暂时读不到榜单，请稍后再试。' }));
      }
    }

    host.append(element('span', { className: 'ustc-eyebrow', text: '排行榜 · 每日一考' }), element('h2', { text: 'GPA 排行榜' }),
      scopes, kinds, note, body, element('p', { className: 'ustc-note', text: HONESTY }),
      element('div', { className: 'ustc-net-actions' }, backButton(app)));
    void load();
    scopeButtons.daily.focus({ preventScroll: true });
    return () => { controller?.abort(); controller = null; };
  },
});

// ---------------------------------------------------------------- 每日一考

registerScreen({
  id: 'online-daily',
  title: '每日一考',
  render(host, { app }) {
    if (!app.isOnline()) { offlineNotice(host, app, '每日一考'); return; }
    const facts = element('dl', { className: 'ustc-net-facts', attrs: { 'data-ui': 'daily-facts' } });
    const who = element('div', { className: 'ustc-panel', attrs: { 'data-ui': 'daily-identity' } });
    const status = element('p', { className: 'ustc-note warn', attrs: { 'data-ui': 'daily-status', role: 'status' } });
    const start = element('button', { className: 'primary', text: '开考', attrs: { type: 'button', 'data-ui': 'daily-start' } });
    let syncing = true;
    start.addEventListener('click', () => {
      if (!startDaily(app)) paint();
    });
    const fact = (label: string, value: string) => element('div', {}, element('dt', { text: label }), element('dd', { text: value }));
    const paint = () => {
      const meta = getMeta();
      if (!meta) return;
      const d = meta.daily;
      const tier = tierById(d.tier.id);
      const trained = d.tier.studentModelHash !== null;
      facts.replaceChildren(
        fact('日期', d.date), fact('全服种子', seedHex(d.seedLo, d.seedHi)),
        fact('起始学生', `${d.students} 名`), fact('学生档位', `${tier?.name ?? d.tier.name}（${trained ? 'NN 学生' : '脚本学生'}）`),
        fact('场地', `${d.fieldW}×${d.fieldH}（固定）`), fact('规则', patchLabel(d.patchVersion)));
      const player = getPlayer();
      who.replaceChildren();
      if (player) {
        who.append(element('p', {}, '以「', element('strong', { text: player.nickname }), '」参加：死亡结算后自动上传，服务器复算后计入今日榜与总榜。'));
      } else {
        who.append(element('p', { text: '登记昵称后成绩才能上榜（不登记也能考，但成绩不上传）。' }), registerForm(() => paint()));
      }
      const ready = dailyReadiness();
      start.disabled = syncing || !ready.ok;
      start.textContent = syncing ? '正在同步今日考题…' : player ? '开考' : '不登记，直接开考';
      status.textContent = !syncing && !ready.ok ? ready.reason : '';
      status.hidden = !status.textContent;
    };
    host.append(element('span', { className: 'ustc-eyebrow', text: '每日一考 · 全服同一张卷子' }), element('h2', { text: '今日考题' }),
      element('p', { className: 'demo-overlay-description', text: '所有人用同一个种子、同一个学生档位、同一版平衡补丁，场地固定 960×720。排行榜类模式不受个性化推荐影响。' }),
      facts, who, status, element('div', { className: 'ustc-net-actions' }, start, backButton(app)));
    paint();
    // 开考前与服务器再同步一次规则（补丁可能刚更新）。
    let disposed = false;
    void resyncContent().then(() => { syncing = false; if (!disposed) paint(); });
    const off = onNetChange(() => {
      if (disposed || (who.contains(document.activeElement) && !getPlayer())) return;
      paint();
    });
    return () => { disposed = true; off(); };
  },
});

// ---------------------------------------------------------------- 教学改革日志（平衡补丁）

function patchArticle(entry: PatchEntry): HTMLElement {
  const article = element('article', { className: 'ustc-net-patch', attrs: { 'data-version': String(entry.version) } });
  article.append(element('h3', { text: `${patchLabel(entry.version)}${entry.name ? ` · ${entry.name}` : ''}` }),
    element('p', { className: 'ustc-note', text: `${formatDate(entry.createdAt)}${entry.source ? ` · 来源：${entry.source}` : ''}` }));
  if (entry.notes) article.append(element('p', { text: entry.notes }));
  if (entry.diff?.length) {
    const list = element('ul');
    for (const change of entry.diff) {
      list.append(element('li', {}, element('code', { text: String(change.key) }), `：${change.from === null ? '默认' : String(change.from)} → ${String(change.to)}`));
    }
    article.append(list);
  } else article.append(element('p', { className: 'ustc-note', text: '本版没有改动参数。' }));
  if (entry.evidence !== null && entry.evidence !== undefined) {
    let text = '';
    try { text = JSON.stringify(entry.evidence, null, 2); } catch { text = String(entry.evidence); }
    if (text.length > 4000) text = `${text.slice(0, 4000)}\n…（已截断）`;
    article.append(element('details', {}, element('summary', { text: '证据（发布方附带的评估数据）' }), element('pre', { text })));
  }
  return article;
}

registerScreen({
  id: 'online-patches',
  title: '教学改革日志',
  render(host, { app }) {
    if (!app.isOnline()) { offlineNotice(host, app, '教学改革日志'); return; }
    const list = element('div', { attrs: { 'data-ui': 'patch-list' } });
    const paint = (entries: PatchEntry[]) => {
      list.replaceChildren(...(entries.length ? entries.map(patchArticle)
        : [element('p', { className: 'ustc-net-empty', text: '还没有发布过平衡补丁：当前使用配置 v6 默认规则。' })]));
    };
    const current = getPatch();
    host.append(element('span', { className: 'ustc-eyebrow', text: '平衡补丁 · 公开可查' }), element('h2', { text: '教学改革日志' }),
      element('p', { className: 'demo-overlay-description', text: `当前生效：${patchLabel(current.version)}${current.version >= 7 && current.name ? `「${current.name}」` : ''}。每一版改了哪些参数、来源与证据都列在下面；补丁只在开局时生效，不暗改进行中的对局。` }),
      list, element('div', { className: 'ustc-net-actions' }, backButton(app)));
    paint(getPatchLog());
    let disposed = false;
    void refreshPatchLog().then((entries) => { if (!disposed) paint(entries); });
    return () => { disposed = true; };
  },
});
