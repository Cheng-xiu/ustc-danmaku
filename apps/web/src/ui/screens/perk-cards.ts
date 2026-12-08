// 强化三选一卡片（替换 W1 的最简选择条：同槽位 'perk-offer'，更高 priority）。
// 选择只登记“下一 tick 的 perk_choice 输入”，由 C 核心判定并录入回放；超时由核心自动选第 1 项。
// 键盘 1/2/3、鼠标与触屏都能选；为免把出招键误当选择，强化公开后的前 PERK_KEY_GUARD_TICKS 个 tick 不接受按键。
import { element, registerWidget, type WidgetFrame } from './registry';
import type { PerkOfferView } from '../../app/session';
import { getPatch } from '../../content';
import './perk-cards.css';

export const PERK_MAX_LEVEL = 3;
export const PERK_KEY_GUARD_TICKS = 15;
/** 契约 §4.1 参数表中 perk.<key>.magnitude 的起始下标（只追加不重排）。 */
const PERK_MAGNITUDE_INDEX = 47;
/** 契约 §3.4 默认幅度 m。 */
const DEFAULT_MAGNITUDE = [0.2, 20, 1, 0.15, 4, 0.2, 1, 1, 0.1, 0.1, 0.4, 4] as const;
const PERK_KEY_LIST = ['energy_regen', 'energy_max', 'boss_heal', 'quick_windup', 'ring_density', 'course_tight',
  'mine_wave', 'shower_wave', 'bullet_speed', 'boss_speed', 'boss_invuln', 'kill_refund'] as const;

type PerkKind = '经济' | '生存' | '进攻';
const PERK_KIND: readonly PerkKind[] = ['经济', '经济', '生存', '进攻', '进攻', '经济', '进攻', '进攻', '进攻', '生存', '生存', '经济'];

/** 当前生效补丁里的强化幅度（补丁未调整时用契约默认值）。 */
export function perkMagnitude(id: number): number {
  let value: number = DEFAULT_MAGNITUDE[id] ?? 0;
  const key = `perk.${PERK_KEY_LIST[id]}.magnitude`;
  for (const [k, v] of getPatch().params) if (k === key || k === PERK_MAGNITUDE_INDEX + id) value = v;
  return value;
}

const pct = (m: number) => `${Math.round(m * 100)}%`;
const n = (m: number) => String(Math.round(m));

/** 一句话效果说明（契约 §3.4；调课已按第 1 次修订改为“课表费用 −20%”）。level 为当前等级。 */
export function perkEffect(id: number, level: number): string {
  const m = perkMagnitude(id);
  switch (id) {
    case 0: return `能量回复速度 +${pct(m)}`;
    case 1: return `能量上限 +${n(m)}，并立即回复 ${n(m)} 点能量`;
    case 2: return `Boss 血量上限 +1，并回复 ${n(m)} 点血`;
    case 3: return `四招预警时间缩短 ${pct(m)}（最短 0.1 秒）`;
    case 4: return `桃李苑每波多发 ${n(m)} 发弹`;
    case 5: return `课表能量费用 −${pct(m)}（四舍五入，最低 10）`;
    case 6: return `金矿波数 +${n(m)}`;
    case 7: return `淋浴波数 +${n(m)}`;
    case 8: return `四招弹速 +${pct(m)}`;
    case 9: return `Boss 移速 +${pct(m)}`;
    case 10: return `受击后的无敌时间 +${pct(m)}`;
    case 11: return `每击倒一名学生返还 ${Math.round(m * (level + 1))} 点能量`;
    default: return '';
  }
}

registerWidget({
  slot: 'perk-offer',
  priority: 10,
  mount(host, actions) {
    // data-ui="perk-bar" 与 W1 选择条保持一致（W1 验收脚本按它找卡片按钮）。
    const panel = element('section', { className: 'w4-perk-panel', attrs: { 'aria-label': '选择强化', 'data-ui': 'perk-bar', role: 'dialog' } });
    const heading = element('strong', { text: '本波已清空 · 选择一项强化' });
    const sub = element('span', { className: 'w4-perk-sub', attrs: { 'data-ui': 'perk-sub' } });
    const timerText = element('span', { className: 'w4-perk-timer-text', attrs: { 'data-ui': 'perk-timer' } });
    const timerBar = element('div', { className: 'w4-perk-timer', attrs: { 'aria-hidden': 'true' } }, element('span'));
    const cards = element('div', { className: 'w4-perk-cards' });
    const note = element('p', { className: 'w4-perk-note', attrs: { 'data-ui': 'perk-note' } });
    panel.append(element('header', {}, element('div', {}, heading, sub), timerText), timerBar, cards, note);
    panel.hidden = true;
    host.append(panel);

    let offer: PerkOfferView | null = null;
    let openKey = '';
    let openTick = 0;
    let lastTick = 0;
    let firstRemaining = 600;
    let builtKey = '';
    const consumed = new Set<string>();

    const choose = (index: number): boolean => {
      const option = offer?.open ? offer.options[index] : undefined;
      if (!option || offer?.pending) return false;
      return actions.choosePerk(option.slot);
    };

    // 捕获阶段先于 BrowserInput（window 冒泡阶段）处理：选中的数字键不会再被当作出招。
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || !offer?.open || offer.pending) return;
      const match = /^(?:Digit|Numpad)([1-3])$/.exec(event.code);
      if (!match) return;
      const target = event.target;
      if (target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (lastTick - openTick < PERK_KEY_GUARD_TICKS) return;
      const index = Number(match[1]) - 1;
      if (index >= offer.options.length) return;
      if (choose(index)) {
        consumed.add(event.code);
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!consumed.delete(event.code)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);

    const build = (view: PerkOfferView) => {
      cards.replaceChildren(...view.options.map((option, index) => {
        const level = option.level;
        const pips = element('span', { className: 'w4-perk-pips', attrs: { 'aria-hidden': 'true' } });
        for (let i = 0; i < PERK_MAX_LEVEL; i++) pips.append(element('i', { className: i < level ? 'on' : i === level ? 'next' : '' }));
        const chosen = view.pending === option.slot + 1;
        const button = element('button', { className: `w4-perk-card${chosen ? ' chosen' : ''}`,
          attrs: { type: 'button', 'data-ui': 'perk-card', 'data-perk-slot': String(option.slot), 'data-perk-id': String(option.id),
            'aria-label': `第 ${index + 1} 项：${option.name}，${perkEffect(option.id, level)}，当前 ${level} 级，上限 ${PERK_MAX_LEVEL} 级` } },
        element('span', { className: 'w4-perk-top' },
          element('kbd', { text: String(index + 1) }),
          element('em', { className: `w4-perk-kind kind-${PERK_KIND[option.id] === '经济' ? 'eco' : PERK_KIND[option.id] === '生存' ? 'live' : 'atk'}`, text: PERK_KIND[option.id] ?? '' })),
        element('strong', { text: option.name }),
        element('span', { className: 'w4-perk-effect', text: perkEffect(option.id, level) }),
        element('span', { className: 'w4-perk-level' }, pips, element('small', { text: `Lv ${level} → ${level + 1} / 上限 ${PERK_MAX_LEVEL}` })));
        button.addEventListener('pointerdown', (event) => event.stopPropagation());
        button.addEventListener('click', () => { choose(index); });
        return button;
      }));
    };

    const update = (frame: WidgetFrame) => {
      const view = frame.perkOffer;
      const open = frame.phase === 'playing' && !!view?.open && view.options.length > 0;
      offer = open ? view : null;
      panel.hidden = !open;
      if (!open || !view || !frame.snapshot) { openKey = ''; builtKey = ''; return; }
      lastTick = frame.snapshot.tick;
      const key = view.options.map((option) => `${option.slot}:${option.id}:${option.level}`).join('|');
      if (key !== openKey) {
        openKey = key;
        openTick = lastTick;
        firstRemaining = Math.max(1, view.remainingTicks || 600);
      }
      const seconds = Math.max(0, Math.ceil(view.remainingTicks / 60));
      timerText.textContent = view.pending ? '已选择，下一刻生效' : `${seconds} 秒后自动选第 1 项`;
      (timerBar.firstElementChild as HTMLElement).style.width = `${Math.max(0, Math.min(100, view.remainingTicks / firstRemaining * 100))}%`;
      const keysReady = lastTick - openTick >= PERK_KEY_GUARD_TICKS;
      sub.textContent = keysReady ? `按 1${view.options.length > 1 ? `—${view.options.length}` : ''} 或点击卡片选择` : '点击卡片选择';
      note.textContent = view.options.length < 3 ? `本次只有 ${view.options.length} 项可选：其余强化已满级或选了也不会再产生变化。` : '';
      note.hidden = view.options.length >= 3;
      const nextBuilt = `${key}#${view.pending}`;
      if (nextBuilt !== builtKey) { builtKey = nextBuilt; build(view); }
    };
    return {
      update,
      dispose: () => {
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('keyup', onKeyUp, true);
        panel.remove();
      },
    };
  },
});
