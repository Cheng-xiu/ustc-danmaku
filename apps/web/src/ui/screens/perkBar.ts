// 最简强化选择条（W1）：保证强化公开时玩家能选、游戏不卡。W4 以更高 priority 注册 'perk-offer' 槽位替换。
// 选择只登记“下一 tick 的 perk_choice 输入”，由核心判定并录入回放；超时由核心自动选第 1 项。
import { element, registerWidget, type WidgetFrame } from './registry';

/** 契约 §3.4 的效果说明（简版文案；默认数值，实际值以核心配置为准）。 */
const PERK_HINTS: Record<string, string> = {
  energy_regen: '能量回复加快', energy_max: '能量上限提高并立即回复', boss_heal: '血量上限 +1 并回血',
  quick_windup: '四招预警缩短', ring_density: '桃李苑每波弹数增加', course_tight: '课表费用降低',
  mine_wave: '金矿波数 +1', shower_wave: '淋浴波数 +1', bullet_speed: '四招弹速提高',
  boss_speed: 'Boss 移速提高', boss_invuln: '受击无敌时间延长', kill_refund: '每击倒一人返还能量',
};

registerWidget({
  slot: 'perk-offer',
  priority: 0,
  mount(host, actions) {
    const bar = element('section', { className: 'ustc-perk-bar', attrs: { 'aria-label': '选择强化', 'data-ui': 'perk-bar' } });
    const title = element('span', { text: '本波已清空 · 选择一项强化' });
    const timer = element('span', { attrs: { 'data-ui': 'perk-timer' } });
    const options = element('div', { className: 'ustc-perk-options' });
    bar.append(element('header', {}, title, timer), options);
    bar.hidden = true;
    host.append(bar);
    let key = '';
    const update = (frame: WidgetFrame) => {
      const offer = frame.perkOffer;
      const open = frame.phase === 'playing' && !!offer?.open;
      bar.hidden = !open;
      if (!open || !offer) { key = ''; return; }
      timer.textContent = offer.pending ? '已选择，下一刻生效' : `${Math.ceil(offer.remainingTicks / 60)} 秒后自动选第 1 项`;
      const nextKey = offer.options.map((option) => `${option.slot}:${option.id}:${option.level}`).join('|') + `#${offer.pending}`;
      if (nextKey === key) return;
      key = nextKey;
      options.replaceChildren(...offer.options.map((option) => {
        const button = element('button', { className: offer.pending === option.slot + 1 ? 'chosen' : '',
          attrs: { type: 'button', 'data-perk-slot': String(option.slot), 'data-perk-id': String(option.id) } },
        element('strong', { text: `${option.name} · Lv${option.level}→${option.level + 1}` }),
        element('small', { text: PERK_HINTS[option.key] ?? '' }));
        button.addEventListener('pointerdown', (event) => event.stopPropagation());
        button.addEventListener('click', () => { actions.choosePerk(option.slot); });
        return button;
      }));
    };
    return { update, dispose: () => bar.remove() };
  },
});
