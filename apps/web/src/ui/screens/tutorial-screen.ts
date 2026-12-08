// 新手引导屏（覆盖 W1 占位屏 'tutorial'）与主菜单首次进入时的引导提示。
// 引导局本身是 tutorial 模式（1 名慢速学生，参数见 tutorial/config.ts），对局中的分步指引由 tutorial-coach 小部件负责。
import { MAIN_MENU } from './host';
import { element, getScreen, registerScreen, type ScreenAppApi } from './registry';
import { installTutorialParams, markTutorialSeen, tutorialSeen } from '../../tutorial/config';
import { rememberApp } from '../../tutorial/appRef';
import './tutorial-screens.css';

installTutorialParams();

const STEPS_DESKTOP = [
  ['走位', '按 WASD 或方向键走几步。'],
  ['按住预瞄', '鼠标对准学生，按住数字键 1 不放，看清预瞄范围。'],
  ['松手发射', '对准学生松开按键，出招被接受即完成。'],
  ['取消', '再按住任意 1—4 预瞄，按空格取消，不扣能量。'],
] as const;
const STEPS_TOUCH = [
  ['走位', '拖动左侧摇杆走几步。'],
  ['按住预瞄', '按住右侧转盘中心，滑向任意一招并保持。'],
  ['松手发射', '摇杆朝向学生，松开手指，出招被接受即完成。'],
  ['取消', '再按住转盘选一招，上滑到取消区（或点“取消预瞄”）。'],
] as const;

function stepList(app: ScreenAppApi): HTMLElement {
  const list = element('ol', { className: 'w4-tutorial-steps' });
  const steps = app.controlMode() === 'touch' ? STEPS_TOUCH : STEPS_DESKTOP;
  for (const [title, text] of steps) list.append(element('li', {}, element('strong', { text: title }), element('span', { text })));
  return list;
}

export function startTutorial(app: ScreenAppApi): void {
  installTutorialParams();
  app.startMode('tutorial');
}

registerScreen({
  id: 'tutorial',
  title: '新手引导',
  render(host, { app }) {
    rememberApp(app);
    const start = element('button', { className: 'w4-primary', text: '开始引导（约 30 秒）', attrs: { type: 'button', 'data-ui': 'tutorial-start' } });
    start.addEventListener('click', () => startTutorial(app));
    const skip = element('button', { className: 'ustc-back', text: '跳过，返回主菜单', attrs: { type: 'button', 'data-ui': 'tutorial-skip' } });
    skip.addEventListener('click', () => { markTutorialSeen(); app.closeScreen(); });
    host.append(
      element('span', { className: 'ustc-eyebrow', text: '新手引导' }),
      element('h2', { text: '30 秒学会出招' }),
      element('p', { className: 'demo-overlay-description', text: '引导局里只有 1 名慢速、一击即倒的学生，Boss 血量很厚，放心练习。完成当前一步才会进入下一步，随时可以跳过。' }),
      stepList(app),
      element('div', { className: 'w4-actions' }, start, skip),
      element('p', { className: 'ustc-note', text: '引导局不计成绩；回放与正式对局一样由 C 核心逐 tick 推进。' }));
    start.focus({ preventScroll: true });
  },
});

// —— 主菜单装饰：首次进入时自动弹出引导提示（不遮挡菜单按钮，键盘焦点仍在“开始游戏”）——
let promptedThisPage = false;
let dismissed = false;
const baseMenu = getScreen(MAIN_MENU);
if (baseMenu) {
  registerScreen({
    ...baseMenu,
    render(host, context) {
      rememberApp(context.app);
      const cleanup = baseMenu.render(host, context);
      // 只在“首次进入”自动弹出：第一次看到提示即记为已提示，此后不再自动弹出（菜单里的“新手引导”随时可进）。
      if (!promptedThisPage && !tutorialSeen()) { promptedThisPage = true; markTutorialSeen(); }
      // 本页已经玩过一局（结束或弃局）后不再显示。
      if (promptedThisPage && !dismissed && !context.app.lastRun()) {
        const callout = element('aside', { className: 'w4-tutorial-callout', attrs: { 'data-ui': 'tutorial-callout', role: 'region', 'aria-label': '新手引导提示' } });
        const go = element('button', { className: 'w4-primary', text: '开始 30 秒引导', attrs: { type: 'button', 'data-ui': 'tutorial-callout-start' } });
        go.addEventListener('click', () => { dismissed = true; startTutorial(context.app); });
        const no = element('button', { className: 'w4-ghost', text: '不用了', attrs: { type: 'button', 'data-ui': 'tutorial-callout-skip' } });
        no.addEventListener('click', () => { dismissed = true; callout.remove(); });
        callout.append(
          element('div', {}, element('strong', { text: '第一次来？' }),
            element('span', { text: context.app.controlMode() === 'touch'
              ? '花 30 秒学会摇杆走位、转盘预瞄、松手释放和取消。'
              : '花 30 秒学会走位、按住预瞄、松手发射和空格取消。' })),
          element('div', { className: 'w4-actions' }, go, no));
        const grid = host.querySelector('.ustc-menu-grid');
        if (grid) grid.before(callout); else host.prepend(callout);
      }
      return cleanup;
    },
  });
}
