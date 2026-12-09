// 新主菜单（W1）：开始游戏（标准）、每日一考、内卷对决、新手引导、AI 图鉴、设置。
// 菜单按钮来自 registerMenuEntry；联网入口（requiresOnline）在没有服务器时隐藏。
import { SKILL_GUIDES } from '../hud';
import { AUTO_TIER, recommendationWhy } from '../../app/tiers';
import { MAIN_MENU } from './host';
import { element, menuEntriesFor, registerMenuEntry, registerScreen, type ScreenAppApi } from './registry';

registerMenuEntry({ id: 'standard', label: '开始游戏', hint: '标准模式：击倒学生涨 GPA，每清一波三选一强化', order: 10, primary: true, startMode: 'standard' });
registerMenuEntry({ id: 'daily', label: '每日一考', hint: '每天固定同一张“卷子”；离线时成绩只留在本机', order: 20, startMode: 'daily' });
registerMenuEntry({ id: 'duel', label: '内卷对决', hint: '同种子比拼击倒数，清波给对手派增援', order: 30 });
registerMenuEntry({ id: 'tutorial', label: '新手引导', hint: '30 秒学会预瞄、松手释放与取消', order: 40 });
registerMenuEntry({ id: 'gallery', label: 'AI 图鉴', hint: '观看各代 AI 对打与幽灵回放', order: 50 });
registerMenuEntry({ id: 'leaderboard', label: '排行榜', hint: 'GPA 总榜与每日榜', order: 60, requiresOnline: true });
registerMenuEntry({ id: 'settings', label: '设置', hint: '静音与音量', order: 90 });

function tierPanel(app: ScreenAppApi): HTMLElement {
  const panel = element('div', { className: 'ustc-panel', attrs: { 'data-screen-part': 'tier' } });
  const select = element('select', { attrs: { 'data-ui': 'tier-select', 'aria-label': '学生 AI 档位' } });
  const rec = app.recommendation();
  const tiers = app.tiers();
  const recTier = tiers.find((tier) => tier.id === rec.tierId);
  select.append(element('option', { text: `系统推荐 · ${recTier?.label ?? rec.tierId}`, attrs: { value: AUTO_TIER } }));
  for (const tier of tiers) select.append(element('option', { text: tier.label, attrs: { value: tier.id } }));
  select.value = app.getTierChoice();
  const note = element('p', { className: 'ustc-note', attrs: { 'data-ui': 'tier-note' } });
  const warn = element('p', { className: 'ustc-note warn', attrs: { 'data-ui': 'tier-warn' } });
  const paint = () => {
    const resolved = app.resolvedTier('standard');
    // 离线默认理由以“离线默认：”开头：挪到句末括注，避免“推荐原因：离线默认：…”两个冒号。
    const why = recommendationWhy(rec.reason);
    const offline = /^离线默认[:：]\s*/.test(why);
    note.textContent = app.getTierChoice() === AUTO_TIER
      // 服务器理由常以“系统推荐：某某班。”开头，去掉以免出现“推荐原因：系统推荐：…”。
      ? `推荐原因：${offline ? `${why.replace(/^离线默认[:：]\s*/, '')}（离线默认）` : why}`
      : `已手动选择「${resolved.tier.name}」，可随时改回系统推荐。`;
    warn.textContent = resolved.note;
    warn.hidden = resolved.nn;
  };
  select.addEventListener('change', () => { app.setTierChoice(select.value); paint(); });
  paint();
  panel.append(element('label', {}, '对手强度（学生 AI）：', select), note, warn);
  const patch = app.patchInfo();
  panel.append(element('p', { className: 'ustc-note', attrs: { 'data-ui': 'patch-info' },
    text: patch.version >= 7 ? `平衡补丁 v${patch.version}「${patch.name}」，共调整 ${patch.paramCount} 项参数。` : '规则：默认数值（尚未应用平衡补丁）。' }));
  return panel;
}

function controlsHint(touch: boolean): HTMLElement {
  const box = element('div', { className: 'ustc-controls' });
  box.innerHTML = touch
    ? '<span><kbd>左侧摇杆</kbd>移动并改变朝向，轻推慢走，推远全速</span><span><kbd>右侧转盘</kbd>按住中心滑向选招，松手释放；回中撤选</span><span><kbd>上滑取消</kbd>滑出转盘到上方取消区</span><span><kbd>M</kbd>外接键盘时可静音；设置里也可调整</span>'
    : '<span><kbd>WASD / ↑↓←→</kbd>八方向走位</span><span><kbd>鼠标</kbd>只负责瞄准，不移动 Boss</span><span><kbd>按住 1 — 4</kbd>预瞄，松开释放；也可拖动技能按钮</span><span><kbd>空格</kbd>取消预瞄 <kbd>Esc</kbd>暂停 <kbd>R</kbd>重开 <kbd>M</kbd>静音</span>';
  return box;
}

registerScreen({
  id: MAIN_MENU,
  title: '主菜单',
  render(host, { app }) {
    const touch = app.controlMode() === 'touch';
    const toggle = element('button', { className: 'ustc-mode-toggle', text: touch ? '操作：触屏' : '操作：键鼠',
      attrs: { type: 'button', 'data-ui': 'controls-toggle', 'aria-pressed': String(touch), 'aria-label': touch ? '当前触屏操作，切换到键鼠操作' : '当前键鼠操作，切换到触屏操作' } });
    toggle.addEventListener('click', () => app.toggleControls());
    const grid = element('div', { className: 'ustc-menu-grid', attrs: { role: 'menu' } });
    for (const entry of menuEntriesFor(app.isOnline())) {
      const button = element('button', { className: `ustc-menu-button${entry.primary ? ' primary' : ''}`,
        attrs: { type: 'button', role: 'menuitem', 'data-menu': entry.id } },
      element('strong', { text: entry.label }), element('small', { text: entry.hint ?? '' }));
      if (entry.primary) button.append(element('span', { className: 'ustc-menu-arrow', text: '→', attrs: { 'aria-hidden': 'true' } }));
      button.addEventListener('click', () => {
        if (entry.startMode) app.startMode(entry.startMode);
        else app.openScreen(entry.screen ?? entry.id);
      });
      grid.append(button);
    }
    const skills = element('div', { className: 'demo-overlay-skills' });
    // 招式标题用科大主题名（AGENTS：不把“近中距宽弧”等用途词当技能名），用途作副标题。
    skills.innerHTML = SKILL_GUIDES.map((pattern, index) => `<article class="demo-skill-guide ${pattern.color}"><div><kbd>${index + 1}</kbd><strong>${pattern.source}·${pattern.name}</strong></div><h3>${pattern.purpose}</h3><p>${pattern.description}</p></article>`).join('');
    host.append(toggle,
      element('span', { className: 'ustc-eyebrow', text: '科大弹幕录 · 绩点保卫战' }),
      element('h2', { text: '四招，撑到最后。' }),
      element('p', { className: 'demo-overlay-description', text: touch
        ? '你是校徽 Boss：躲开学生的反击，用四招弹幕击倒他们。左手摇杆走位并瞄准，右手按住转盘滑向一招、松手释放。击倒越多，GPA 越接近 4.30。'
        : '你是校徽 Boss：躲开学生的反击，用四招弹幕击倒他们。WASD 走位，鼠标只负责瞄准，按住 1—4 预瞄、松开释放。击倒越多，GPA 越接近 4.30。' }),
      grid, tierPanel(app),
      element('h3', { className: 'ustc-section-title', text: '四招速览（四招共用能量与出招冷却）' }),
      skills, controlsHint(touch),
      element('p', { className: 'demo-overlay-footnote', text: app.isOnline()
        ? '已连接服务器：排行榜与每日一考按服务器规则计分。'
        : '离线单文件：成绩只保存在本局，联网功能已隐藏。界面中的“AI”均为虚拟玩家，与真人数据分开统计。' }));
    // 首个按钮获得焦点，键盘可直接 Enter 开始。
    (grid.querySelector('button') as HTMLButtonElement | null)?.focus({ preventScroll: true });
  },
});
