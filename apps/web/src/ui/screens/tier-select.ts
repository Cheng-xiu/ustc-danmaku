// 学生 AI 档位选择屏（t0–t4 + 系统推荐），并在主菜单的档位面板里加一个入口。
// 档位决定学生 NN 位、学生模型与 student.nn_mix_permille（由 W1 会话施加）；未训练的档位照实标注并回退脚本学生。
import { AUTO_TIER, recommendationWhy } from '../../app/tiers';
import { MAIN_MENU } from './host';
import { element, getScreen, registerScreen, type ScreenAppApi } from './registry';
import {
  canInjectRecommendation, injectRecommendation, loadHistory, localRecommendation, recommendationSource, type RecommendationPayload,
} from './tier-recommend';
import { getServerRecommendation } from '../../net';
import './tier-select.css';

function tierName(app: ScreenAppApi, id: string): string {
  return app.tiers().find((tier) => tier.id === id)?.name ?? id;
}

/** 离线且有本地记录、应用层支持写入时，把本地估计写进“系统推荐”。返回本地估计（可能为 null）。 */
function syncLocalRecommendation(app: ScreenAppApi) {
  const local = localRecommendation(loadHistory(), (id) => tierName(app, id));
  // 联网时以服务器推荐为准（W2 写入应用层），本地估计只作参考，不覆盖。
  if (local && !app.isOnline()) injectRecommendation(app, { tier: local.tierId, reason: local.reason }, 'local');
  return local;
}

function statusText(tier: ReturnType<ScreenAppApi['tiers']>[number]): { text: string; kind: 'script' | 'nn' | 'untrained' } {
  if (tier.trained) return { text: `NN 学生 · 每次决策 ${(tier.mixPermille / 10).toFixed(0)}% 用 NN`, kind: 'nn' };
  if (tier.id === 't0' || tier.script) return { text: '脚本学生（不使用神经网络）', kind: 'script' };
  return { text: '尚未训练 · 暂用脚本学生', kind: 'untrained' };
}

/** 档位说明：只写档位表里的事实（脚本 / 计划的 NN 混合比例），不描述尚未训练出来的行为。 */
function tierBlurb(tier: ReturnType<ScreenAppApi['tiers']>[number]): string {
  if (tier.id === 't0' || tier.script) return '第 0 届：固定脚本学生，作为基准对手。';
  const share = tier.mixPermille >= 1000 ? '每次决策都用 NN' : `每次决策约 ${(tier.mixPermille / 10).toFixed(0)}% 用 NN、其余用脚本`;
  return tier.trained ? `训练出的 NN 学生：${share}。` : `训练完成后：${share}；现在是脚本学生。`;
}

registerScreen({
  id: 'tier-select',
  title: '学生 AI 档位',
  render(host, { app }) {
    let disposed = false;
    const local = syncLocalRecommendation(app);
    const injectable = canInjectRecommendation(app);

    const recBox = element('div', { className: 'w4-tier-rec', attrs: { 'data-ui': 'tier-recommend' } });
    const localBox = element('div', { className: 'w4-tier-local', attrs: { 'data-ui': 'tier-local' } });
    const onlineBox = element('div', { className: 'w4-tier-online', attrs: { 'data-ui': 'tier-online' } });
    onlineBox.hidden = true;
    const grid = element('div', { className: 'w4-tier-grid', attrs: { role: 'radiogroup', 'aria-label': '学生 AI 档位' } });
    const actual = element('p', { className: 'ustc-note warn', attrs: { 'data-ui': 'tier-actual' } });

    const paint = () => {
      const rec = app.recommendation();
      const choice = app.getTierChoice();
      // 服务器理由常以“系统推荐：某某班。”开头：去掉这句，避免“系统推荐：X（系统推荐：X…）”。
      recBox.replaceChildren(element('strong', { text: `系统推荐：${tierName(app, rec.tierId)}` }),
        element('span', { text: `（${recommendationWhy(rec.reason)}）` }));
      localBox.replaceChildren();
      localBox.hidden = true;
      if (local && (!injectable || rec.tierId !== local.tierId)) {
        localBox.hidden = false;
        localBox.append(element('span', { text: `${local.reason}。` }));
        if (choice === local.tierId) localBox.append(element('em', { className: 'w4-tier-adopted', text: '（已选用）' }));
        else {
          const adopt = element('button', { className: 'w4-ghost', text: `采用「${tierName(app, local.tierId)}」`, attrs: { type: 'button', 'data-ui': 'tier-adopt' } });
          adopt.addEventListener('click', () => { app.setTierChoice(local.tierId); paint(); });
          localBox.append(adopt);
        }
      }
      const cards: HTMLButtonElement[] = [];
      const autoCard = element('button', { className: 'w4-tier-card auto', attrs: { type: 'button', role: 'radio', 'data-tier-card': AUTO_TIER } },
        element('strong', { text: '系统推荐' }),
        element('span', { className: 'w4-tier-status', text: `当前推荐「${tierName(app, rec.tierId)}」` }),
        element('small', { text: rec.source === 'server' ? '服务器按你的对局表现推荐，界面写明原因'
          : rec.source === 'local' ? '本地估计：按本机最近几局推荐，界面写明原因' : '离线默认，界面写明原因' }));
      cards.push(autoCard);
      for (const tier of app.tiers()) {
        const status = statusText(tier);
        cards.push(element('button', { className: `w4-tier-card ${status.kind}`, attrs: { type: 'button', role: 'radio', 'data-tier-card': tier.id } },
          element('strong', { text: tier.name }),
          element('span', { className: 'w4-tier-status', text: status.text }),
          element('small', { text: tierBlurb(tier) })));
      }
      for (const card of cards) {
        const id = card.dataset.tierCard!;
        const selected = id === choice;
        card.classList.toggle('selected', selected);
        card.setAttribute('aria-checked', String(selected));
        card.addEventListener('click', () => { app.setTierChoice(id); paint(); });
      }
      grid.replaceChildren(...cards);
      const resolved = app.resolvedTier('standard');
      actual.textContent = `下一局标准模式实际：「${resolved.tier.name}」——${resolved.note}`;
    };
    paint();

    // 联网推荐：优先用 W2 注入的取数函数（/api/recommend），否则读 net 模块缓存的服务器推荐。单独标注来源；
    // 应用层支持写入时写进“系统推荐”，否则提示需手动选择。
    const showServer = (server: RecommendationPayload) => {
      onlineBox.hidden = false;
      const applied = (app.recommendation().source === 'server' && app.recommendation().tierId === server.tier)
        || injectRecommendation(app, server);
      onlineBox.textContent = `服务器推荐：「${tierName(app, server.tier)}」（${recommendationWhy(server.reason)}）${applied ? '' : '——当前版本需手动选择该档位'}`;
      paint();
    };
    const source = recommendationSource();
    const cached = getServerRecommendation();
    if (app.isOnline() && source) {
      onlineBox.hidden = false;
      onlineBox.textContent = '正在获取服务器推荐…';
      source().then((value) => {
        if (disposed) return;
        if (value) showServer(value);
        else onlineBox.textContent = '服务器暂未给出推荐（登记昵称并完成一局后生成），先使用离线默认。';
      }).catch(() => { if (!disposed) onlineBox.textContent = '暂时连不上服务器推荐，先使用离线默认。'; });
    } else if (app.isOnline() && cached) {
      showServer({ tier: cached.tier, mix: cached.mix, reason: cached.reason });
    } else if (app.isOnline()) {
      onlineBox.hidden = false;
      onlineBox.textContent = '服务器暂未给出推荐（登记昵称并完成一局后生成），先使用离线默认。';
    }

    const play = element('button', { className: 'w4-primary', text: '用此档位开始游戏', attrs: { type: 'button', 'data-ui': 'tier-play' } });
    play.addEventListener('click', () => app.startMode('standard'));
    const back = element('button', { className: 'ustc-back', text: '返回主菜单', attrs: { type: 'button', 'data-ui': 'back' } });
    back.addEventListener('click', () => app.closeScreen());
    host.append(
      element('span', { className: 'ustc-eyebrow', text: '学生 AI 档位' }),
      element('h2', { text: '选择对手强度' }),
      recBox, onlineBox, localBox, grid, actual,
      element('div', { className: 'w4-actions' }, play, back),
      element('p', { className: 'ustc-note', text: '档位只影响标准模式；每日一考与内卷对决的档位由规则固定，不受推荐影响。NN 学生是训练出的 AI 虚拟玩家；“尚未训练”的档位不会暗中使用神经网络。推荐理由照实写在这里，可随时手动改选。' }));
    (grid.querySelector('.selected') as HTMLButtonElement | null)?.focus({ preventScroll: true });
    return () => { disposed = true; };
  },
});

// —— 主菜单装饰：档位面板里加“档位详情与系统推荐”入口；有本地记录时同步本地估计 ——
const menu = getScreen(MAIN_MENU);
if (menu) {
  registerScreen({
    ...menu,
    render(host, context) {
      syncLocalRecommendation(context.app);
      const cleanup = menu.render(host, context);
      const panel = host.querySelector('[data-screen-part="tier"]');
      if (panel) {
        const more = element('button', { className: 'w4-ghost w4-tier-more', text: '档位详情与系统推荐 →', attrs: { type: 'button', 'data-ui': 'tier-more' } });
        more.addEventListener('click', () => context.app.openScreen('tier-select'));
        panel.append(more);
      }
      return cleanup;
    },
  });
}
