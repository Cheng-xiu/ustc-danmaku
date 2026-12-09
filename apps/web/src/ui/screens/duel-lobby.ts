// 内卷对决的两块全屏界面（W3）：对决大厅 'duel'（覆盖 W1 占位屏）与结算 'duel-result'。
// 只读对决控制器状态；动作经控制器（开局、准备、再来一局、离开）与 ScreenAppApi。
import { element, registerMenuEntry, registerScreen, type ScreenAppApi } from './registry';
import { duel } from '../../duel/controller';
import * as bridge from '../../duel/bridge';
import { REASON_TEXT, WINNER_TEXT, formatTicks } from '../../duel/rules';
import { bossModelTitle, embeddedModels } from '../../content';
import '../../duel/duel.css';

registerMenuEntry({ id: 'duel', label: '内卷对决', hint: '同种子比拼击倒数，清一波给对手派增援；可打 AI 或真人', order: 30 });

const RULES_TEXT = '双方用同一种子、同一套规则（当前补丁 + 波间强化 + 增援），在固定 960×720 场地各打各的。'
  + '每清空一波，就给对手派 1 名增援学生（出场前公开预告位置）。双方都倒下后比较累计击倒数；'
  + '一方倒下时另一方击倒数已超过即立刻分胜负；5 分钟封顶。';

function button(text: string, ui: string, onClick: () => void, options: { primary?: boolean; disabled?: boolean } = {}): HTMLButtonElement {
  const node = element('button', { className: options.primary ? 'duel-button primary' : 'duel-button', text, attrs: { type: 'button', 'data-ui': ui } });
  node.disabled = options.disabled === true;
  node.addEventListener('click', onClick);
  return node;
}

function noticeLine(): HTMLElement | null {
  if (!duel.notice) return null;
  return element('p', { className: duel.noticeWarn ? 'duel-notice warn' : 'duel-notice', text: duel.notice, attrs: { 'data-ui': 'duel-notice', role: 'status' } });
}

function countdownSeconds(): number { return Math.max(0, Math.ceil((duel.countdownEndsAt - performance.now()) / 1000)); }

/** 离开对决并回到某个屏幕；对局处于暂停/结算阶段时先回到菜单阶段。 */
function leaveTo(app: ScreenAppApi, target: 'duel' | 'menu'): void {
  duel.leave();
  const phase = duel.currentPhase;
  if (phase === 'paused' || phase === 'over' || phase === 'playing') app.leaveRound();
  if (target === 'duel') app.openScreen('duel');
  else app.closeScreen();
}

// ------------------------------------------------------------ 对决大厅
function aiCard(app: ScreenAppApi): HTMLElement {
  const tier = app.resolvedTier('standard');
  const bossModel = embeddedModels().find((model) => model.role === 1);
  const card = element('section', { className: 'duel-card', attrs: { 'data-ui': 'duel-ai-card' } },
    element('h3', { text: '人机对决（离线可玩）' }),
    element('p', { text: '对手是本机运行的 AI Boss —— AI 虚拟玩家，不是真人。它与你同种子、同规则、同步推进，你暂停时它也暂停。' }),
    element('p', { className: 'ustc-note', text: bossModel ? `对手：${bossModelTitle(bossModel)}，由 AI 自博弈训练得到。` : '对手：脚本 AI 教授（没有可用的训练模型）。' }),
    element('p', { className: 'ustc-note', text: `学生档位：${tier.label}（沿用标准模式的设置，双方一致）。` }));
  card.append(button(duel.stage === 'preparing' ? '正在准备…' : '开始人机对决', 'duel-ai', () => { void duel.startAi(); },
    { primary: true, disabled: duel.stage === 'preparing' }));
  return card;
}

function onlineCard(): HTMLElement {
  const server = duel.server;
  const card = element('section', { className: 'duel-card', attrs: { 'data-ui': 'duel-online-card' } }, element('h3', { text: '联网对决（对战其他玩家）' }));
  if (!server) {
    card.append(element('p', { text: '需要游戏服务器：请从服务器网址打开游戏（离线单文件不能联网对决）。' }),
      element('p', { className: 'ustc-note', text: '人机对决不需要服务器，可以先和 AI 练手。' }));
    return card;
  }
  const nick = element('input', { attrs: { type: 'text', maxlength: '16', placeholder: '昵称（可选）', 'data-ui': 'duel-nick', 'aria-label': '昵称' } });
  nick.value = duel.nickname;
  const code = element('input', { attrs: { type: 'text', inputmode: 'numeric', maxlength: '4', placeholder: '4 位房间码', 'data-ui': 'duel-code', 'aria-label': '房间码', autocomplete: 'off' } });
  const busy = duel.stage === 'connecting';
  const join = button('加入房间', 'duel-join', () => {
    const value = code.value.trim();
    if (!/^\d{4}$/.test(value)) { code.focus(); code.setCustomValidity('房间码是 4 位数字'); code.reportValidity(); return; }
    duel.connectOnline({ join: value }, nick.value);
  }, { disabled: busy });
  code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 4); code.setCustomValidity(''); });
  code.addEventListener('keydown', (event) => { if (event.key === 'Enter') join.click(); });
  card.append(element('p', { text: '与另一位同学同种子比拼。创建房间后把 4 位房间码告诉对方。' }),
    server.nickname ? element('p', { className: 'ustc-note', text: `已登记为「${server.nickname}」：对决胜负记在你的学籍下。` })
      : element('label', { className: 'duel-field' }, '昵称', nick),
    element('div', { className: 'duel-row' }, button('创建房间', 'duel-create', () => duel.connectOnline({ create: true }, nick.value), { primary: true, disabled: busy })),
    element('div', { className: 'duel-row' }, code, join),
    element('p', { className: 'ustc-note', text: `服务器：${server.label}。对决胜负与击倒数是客户端自报、不复算，只作胜负记录，不进成绩榜。` }));
  return card;
}

function lobbyBody(app: ScreenAppApi): HTMLElement[] {
  const parts: HTMLElement[] = [
    element('span', { className: 'ustc-eyebrow', text: '内卷对决' }),
    element('h2', { text: '同一张卷子，比谁卷得多' }),
    element('p', { className: 'demo-overlay-description', text: RULES_TEXT }),
  ];
  const notice = noticeLine();
  if (notice) parts.push(notice);
  const stage = duel.stage;
  if (duel.kind === 'online' && (stage === 'connecting' || stage === 'lobby' || stage === 'countdown')) {
    const room = duel.room;
    const box = element('section', { className: 'duel-card duel-room', attrs: { 'data-ui': 'duel-room' } });
    if (stage === 'connecting' || !room) {
      box.append(element('h3', { text: '正在连接对决服务器…' }));
    } else {
      box.append(element('p', { className: 'duel-label', text: '房间码' }),
        element('div', { className: 'duel-code', text: room.code, attrs: { 'data-ui': 'duel-room-code', 'aria-label': `房间码 ${room.code.split('').join(' ')}` } }),
        element('p', { attrs: { 'data-ui': 'duel-players' }, text: room.players < 2 ? '等待对手加入（1/2）…' : `对手：${duel.peerName || '同学'}（2/2）` }),
        element('p', { className: 'ustc-note', attrs: { 'data-ui': 'duel-ready-state' },
          text: `你：${room.youReady ? '已准备' : '未准备'} · 对手：${room.players < 2 ? '—' : room.peerReady ? '已准备' : '未准备'}` }));
      if (stage === 'countdown') box.append(element('div', { className: 'duel-countdown', text: `${countdownSeconds()}`, attrs: { 'data-ui': 'duel-countdown', 'aria-live': 'assertive' } }),
        element('p', { text: '对决即将开始，请把手放到键盘 / 屏幕上。暂停不会让对手暂停。' }));
      else box.append(button(room.youReady ? '已准备，等待对手' : '准备', 'duel-ready', () => duel.ready(),
        { primary: true, disabled: room.youReady || room.players < 2 }));
    }
    box.append(button('离开房间', 'duel-leave', () => duel.leave('已离开房间。')));
    parts.push(box);
  } else {
    parts.push(element('div', { className: 'duel-cards' }, aiCard(app), onlineCard()));
  }
  const back = element('button', { className: 'ustc-back', text: '返回主菜单', attrs: { type: 'button', 'data-ui': 'back' } });
  back.addEventListener('click', () => leaveTo(app, 'menu'));
  parts.push(back);
  return parts;
}

registerScreen({
  id: 'duel',
  title: '内卷对决',
  render(host, { app }) {
    bridge.bindApp(app);
    const root = element('div', { className: 'duel-screen' });
    host.append(root);
    let key = '';
    const paint = () => {
      const room = duel.room;
      const next = [duel.kind, duel.stage, duel.notice, duel.peerName, duel.server?.label ?? '',
        room ? `${room.code}/${room.players}/${room.youReady}/${room.peerReady}` : '', duel.stage === 'countdown' ? countdownSeconds() : ''].join('|');
      if (next === key) return;
      // 输入框正在编辑时不重建（只有空闲阶段有输入框，空闲阶段的提示变化不打断输入）。
      const focused = document.activeElement;
      if (key && focused instanceof HTMLInputElement && root.contains(focused) && duel.stage === 'idle') return;
      key = next;
      root.replaceChildren(...lobbyBody(app));
    };
    paint();
    return duel.subscribe(paint);
  },
});

// ------------------------------------------------------------ 结算
function statRow(label: string, you: string, peer: string, stat: string): HTMLElement {
  return element('tr', {}, element('th', { text: label, attrs: { scope: 'row' } }),
    element('td', { text: you, attrs: { 'data-stat': `you-${stat}` } }), element('td', { text: peer, attrs: { 'data-stat': `peer-${stat}` } }));
}

function resultBody(app: ScreenAppApi): HTMLElement[] {
  const parts: HTMLElement[] = [element('span', { className: 'ustc-eyebrow', text: duel.kind === 'ai' ? '内卷对决 · 人机' : '内卷对决 · 联网' })];
  const result = duel.result;
  const peerTitle = duel.kind === 'ai' ? 'AI 对手' : `对手${duel.peerName ? `「${duel.peerName}」` : ''}`;
  if (duel.stage === 'preparing') parts.push(element('h2', { text: '正在准备新一局…' }));
  else if (duel.stage === 'countdown') parts.push(element('h2', { text: '对手同意再来一局！' }),
    element('div', { className: 'duel-countdown', text: `${countdownSeconds()}`, attrs: { 'data-ui': 'duel-countdown' } }));
  else if (result) {
    parts.push(element('h2', { className: `duel-winner ${result.winner}`, text: WINNER_TEXT[result.winner], attrs: { 'data-ui': 'duel-winner', 'data-winner': result.winner } }),
      element('p', { className: 'demo-overlay-description', text: REASON_TEXT[result.reason], attrs: { 'data-ui': 'duel-reason' } }));
  } else if (duel.stage === 'waiting') {
    parts.push(element('h2', { text: '你倒下了，等待对手结束…', attrs: { 'data-ui': 'duel-winner', 'data-winner': 'pending' } }),
      element('p', { className: 'demo-overlay-description', text: duel.kind === 'ai'
        ? 'AI 对手还在场上：它倒下、击倒数超过你，或到 5 分钟封顶时分出胜负。正在 8 倍速观战。'
        : '对手还在场上：对手倒下、击倒数超过你，或到 5 分钟封顶时由服务器判定胜负。' }));
  } else {
    parts.push(element('h2', { text: '无法判定胜负', attrs: { 'data-ui': 'duel-winner', 'data-winner': 'none' } }));
  }
  const notice = noticeLine();
  if (notice) parts.push(notice);
  if (duel.peerLeft) parts.push(element('p', { className: 'duel-notice warn', text: '对手已掉线或离开房间。', attrs: { 'data-ui': 'duel-peer-left' } }));
  const you = result?.you ?? { kills: duel.you.kills, ticks: duel.you.tick, dead: duel.you.dead };
  const peer = result?.peer ?? { kills: duel.peer.kills, ticks: duel.peer.tick, dead: duel.peer.dead };
  const table = element('table', { className: 'duel-table', attrs: { 'data-ui': 'duel-table' } },
    element('thead', {}, element('tr', {}, element('th', {}), element('th', { text: '你' }), element('th', { text: peerTitle }))),
    element('tbody', {},
      statRow('累计击倒', String(you.kills), String(peer.kills), 'kills'),
      statRow('坚持时间', formatTicks(you.ticks), formatTicks(peer.ticks), 'time'),
      statRow('状态', you.dead ? '已倒下' : '未倒下', peer.dead ? '已倒下' : duel.peerLeft ? '已离开' : '未倒下', 'state'),
      // 每列都是该方派给对方的增援数：对手派出的 = 你收到的（联网时只计到达你这边的）。
      statRow('派出增援', `${duel.reinforce.sent} 名`, `${duel.reinforce.received} 名`, 'reinforce')));
  parts.push(table);
  parts.push(element('p', { className: 'ustc-note', text: duel.kind === 'ai'
    ? '对手是 AI 虚拟玩家（本机 Boss AI），不是真人；人机对决结果只在本机显示，不上传。'
    : '对决胜负与击倒数由双方客户端自报、服务器不复算，只作胜负记录，不进成绩榜。' }));
  const actions = element('div', { className: 'duel-row duel-actions' });
  if (duel.stage === 'waiting' && duel.kind === 'ai') actions.append(button('快进到结果', 'duel-skip', () => duel.skip(), { disabled: duel.skipToResult }));
  if (duel.kind === 'online' && duel.room?.youRematch && duel.stage === 'finished')
    actions.append(button(duel.room.peerRematch ? '马上开始…' : '已请求，等待对手同意…', 'duel-rematch', () => {}, { disabled: true }));
  else if (duel.stage !== 'countdown' && duel.stage !== 'preparing')
    actions.append(button(duel.kind === 'online' && duel.room?.peerRematch ? '对手想再来一局：同意' : '再来一局', 'duel-rematch', () => duel.rematch(),
      { primary: true, disabled: !duel.canRematch() }));
  actions.append(button(duel.kind === 'online' ? '离开房间' : '返回对决大厅', 'duel-lobby', () => leaveTo(app, 'duel')),
    button('返回主菜单', 'back', () => leaveTo(app, 'menu')));
  parts.push(actions);
  if (duel.stage === 'waiting' && duel.kind === 'online') parts.push(element('p', { className: 'ustc-note', text: '提示：结果出来前离开房间按认负处理。' }));
  return parts;
}

registerScreen({
  id: 'duel-result',
  title: '对决结果',
  render(host, { app }) {
    bridge.bindApp(app);
    const root = element('div', { className: 'duel-screen duel-result' });
    host.append(root);
    let key = '';
    const paint = () => {
      const room = duel.room;
      const next = [duel.kind, duel.stage, duel.round, duel.result?.winner ?? '', duel.notice, duel.peerLeft, duel.skipToResult, duel.canRematch(),
        room ? `${room.youRematch}/${room.peerRematch}` : '', duel.stage === 'countdown' ? countdownSeconds() : ''].join('|');
      if (next !== key) {
        key = next;
        root.replaceChildren(...resultBody(app));
        return;
      }
      // 结构不变时只刷新数字（≤5 Hz），避免按钮在点击过程中被重建。
      if (duel.result) return;
      const set = (stat: string, text: string) => { const cell = root.querySelector(`[data-stat="${stat}"]`); if (cell) cell.textContent = text; };
      set('you-kills', String(duel.you.kills)); set('peer-kills', String(duel.peer.kills));
      set('you-time', formatTicks(duel.you.tick)); set('peer-time', formatTicks(duel.peer.tick));
      set('peer-state', duel.peer.dead ? '已倒下' : '未倒下');
      set('you-reinforce', `${duel.reinforce.sent} 名`); set('peer-reinforce', `${duel.reinforce.received} 名`);
    };
    paint();
    return duel.subscribe(paint);
  },
});
