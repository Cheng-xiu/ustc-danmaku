// 引导局对局中的分步指引卡（小部件槽位 'tutorial-coach'；只在 tutorial 模式出现）。
// 只读快照事件与 HUD 的预瞄显示状态来判定每一步，不拦截任何输入、不改核心状态。
import { element, registerWidget, type WidgetFrame } from './registry';
import { TutorialCoach, type CoachStepId } from '../../tutorial/coach';
import { appRef } from '../../tutorial/appRef';
import { markTutorialSeen } from '../../tutorial/config';
import { startTutorial } from './tutorial-screen';
import './tutorial-screens.css';

type StepText = { title: string; desktop: string; touch: string };
const STEP_TEXT: Record<CoachStepId, StepText> = {
  move: { title: '走位', desktop: '按 WASD 或方向键，让校徽 Boss 走几步。', touch: '拖动左侧摇杆，让校徽 Boss 走几步。' },
  aim: { title: '按住预瞄', desktop: '鼠标对准学生，按住数字键 1 不放，看清场上的预瞄范围。', touch: '按住右侧转盘中心，滑向任意一招并保持不放。' },
  fire: { title: '松手发射', desktop: '鼠标对准学生后松开按键：出招被接受（进入预警）即完成这一步，预警结束后招式释放。', touch: '用左侧摇杆把朝向对准学生，再松开右手手指：出招被接受（进入预警）即完成这一步。' },
  cancel: { title: '取消预瞄', desktop: '再按住任意 1—4 预瞄，然后按空格取消——不出招、不扣能量。', touch: '再按住转盘选一招，然后上滑到取消区（或点“取消预瞄”）。' },
  done: { title: '引导完成', desktop: '你已经会走位、预瞄、发射和取消了。四招共享能量与出招 CD，试试正式对局吧！', touch: '你已经会走位、预瞄、发射和取消了。试试正式对局吧！' },
};

function hudAiming(): boolean {
  return document.querySelector('#hud button.aiming') !== null;
}

registerWidget({
  slot: 'tutorial-coach',
  priority: 0,
  mount(host, _actions) {
    const coach = new TutorialCoach();
    const card = element('section', { className: 'w4-coach', attrs: { 'data-ui': 'tutorial-coach', 'aria-live': 'polite', 'aria-label': '新手引导' } });
    const progress = element('div', { className: 'w4-coach-dots', attrs: { 'aria-hidden': 'true' } });
    const dots = [0, 1, 2, 3].map(() => element('span'));
    progress.append(...dots);
    const counter = element('span', { className: 'w4-coach-count' });
    const title = element('strong', { className: 'w4-coach-title' });
    const text = element('p', { className: 'w4-coach-text' });
    const hint = element('p', { className: 'w4-coach-hint', attrs: { 'data-ui': 'tutorial-hint' } });
    const bar = element('div', { className: 'w4-coach-bar' }, element('span'));
    const actions = element('div', { className: 'w4-actions' });
    const skip = element('button', { className: 'w4-ghost', text: '跳过引导，开始游戏', attrs: { type: 'button', 'data-ui': 'tutorial-skip-run' } });
    const play = element('button', { className: 'w4-primary', text: '开始正式游戏', attrs: { type: 'button', 'data-ui': 'tutorial-play' } });
    const again = element('button', { className: 'w4-ghost', text: '再练一次', attrs: { type: 'button', 'data-ui': 'tutorial-again' } });
    const close = element('button', { className: 'w4-ghost', text: '自由练习', attrs: { type: 'button', 'data-ui': 'tutorial-free' } });
    for (const button of [skip, play, again, close]) button.addEventListener('pointerdown', (event) => event.stopPropagation());
    skip.addEventListener('click', () => { markTutorialSeen(); appRef()?.startMode('standard'); });
    play.addEventListener('click', () => { markTutorialSeen(); appRef()?.startMode('standard'); });
    again.addEventListener('click', () => { const app = appRef(); if (app) startTutorial(app); });
    let freePlay = false;
    close.addEventListener('click', () => { freePlay = true; card.hidden = true; });
    card.append(element('header', {}, progress, counter), title, text, bar, hint, actions);
    card.hidden = true;
    host.append(card);

    let paintedKey = '';
    let active = false;
    const paint = () => {
      const step = coach.step;
      const touch = appRef()?.controlMode() === 'touch';
      const key = `${step}|${touch}|${coach.hint}|${Math.round(coach.moveProgress * 20)}`;
      if (key === paintedKey) return;
      paintedKey = key;
      card.dataset.step = step;
      const index = coach.done ? 4 : coach.stepNumber - 1;
      dots.forEach((dot, i) => { dot.className = i < index ? 'done' : i === index ? 'current' : ''; });
      counter.textContent = coach.done ? '完成 4 / 4' : `第 ${coach.stepNumber} / 4 步`;
      title.textContent = STEP_TEXT[step].title;
      text.textContent = touch ? STEP_TEXT[step].touch : STEP_TEXT[step].desktop;
      bar.hidden = step !== 'move';
      (bar.firstElementChild as HTMLElement).style.width = `${Math.round(coach.moveProgress * 100)}%`;
      hint.textContent = coach.hint;
      hint.hidden = !coach.hint;
      actions.replaceChildren(...(coach.done ? [play, again, close] : [skip]));
    };

    const onKey = (event: KeyboardEvent) => {
      if (!active || event.code !== 'Space' || event.repeat) return;
      if (hudAiming() && coach.noteCancelKey()) { markTutorialSeen(); paint(); }
    };
    window.addEventListener('keydown', onKey);

    const update = (frame: WidgetFrame) => {
      const inTutorial = frame.mode === 'tutorial' && (frame.phase === 'playing' || frame.phase === 'paused') && !!frame.snapshot;
      active = inTutorial && frame.phase === 'playing';
      if (!inTutorial || !frame.snapshot) {
        card.hidden = true;
        if (frame.mode !== 'tutorial' || frame.phase === 'menu') { coach.reset(); freePlay = false; paintedKey = ''; }
        return;
      }
      const snapshot = frame.snapshot;
      if (frame.phase === 'playing') {
        const boss = snapshot.actors[0];
        let accepted = 0;
        const rejects: number[] = [];
        for (const event of snapshot.events) {
          if (event.type === 1) accepted++;
          else if (event.type === 2) rejects.push(event.reject);
        }
        const wasDone = coach.done;
        coach.observe({ tick: snapshot.tick, bossX: boss?.x ?? 0, bossY: boss?.y ?? 0, aiming: hudAiming(), accepted, rejects });
        if (coach.done && !wasDone) { markTutorialSeen(); freePlay = false; }
        if (snapshot.tick < 2) freePlay = false;
      }
      card.hidden = freePlay;
      card.classList.toggle('paused', frame.phase === 'paused');
      paint();
    };
    return { update, dispose: () => { window.removeEventListener('keydown', onKey); card.remove(); } };
  },
});
