// 结算页“教授画像”卡片（小部件槽位 'persona-card'）。
// Boss 倒下进入成绩单时：在独立核心实例上逐 tick 重放本局回放，取得扩展统计，再用本地规则估计画像（写明“本地估计”）；
// 联网且 W2 注入了服务器画像来源时，显示服务器画像。卡片插在 HUD 成绩单的统计表之后（找不到时挂在小部件层）。
// 同时把本局（模式、存活 tick、击倒、档位）记入本机对局记录，供“系统推荐”的本地规则使用。
import { element, registerWidget, type WidgetFrame } from './registry';
import type { RunEnd } from '../../app/session';
import { createCoreInstance, type CoreInstance } from '../../wasm/ext';
import { ReplayPlayer } from '../../gallery/replayPlayer';
import { appRef } from '../../tutorial/appRef';
import { localPersona, PERSONA_BLURBS, PERSONA_NAMES, type PersonaId, type PersonaResult } from './persona-rules';
import { recordRun } from './tier-recommend';
import { getLastUpload, netOnline } from '../../net';
import './persona-card.css';

export type ServerPersona = { id: string | number; name: string; scores?: Record<string, number>; provisional?: boolean };
let personaProvider: ((end: RunEnd) => Promise<ServerPersona | null>) | null = null;
/** W2 调用：按本局回放取服务器画像（上传复算后返回的 persona）；传 null 取消。未注入时读 net 模块的最近上传结果。 */
export function setPersonaProvider(provider: ((end: RunEnd) => Promise<ServerPersona | null>) | null): void { personaProvider = provider; }

/** 未注入取数函数时：取本局上传结果里的服务器画像（上传成功后才有；离线或上传失败时为 null）。 */
function serverPersonaFor(run: RunEnd): ServerPersona | null {
  if (personaProvider || !netOnline()) return null;
  const upload = getLastUpload();
  if (!upload || upload.state !== 'done' || upload.run !== run) return null;
  const persona = upload.result.persona as ServerPersona | null | undefined;
  return persona?.name ? persona : null;
}

const PATTERN_SHORT = ['桃李苑', '课表', '金矿', '淋浴'] as const;
const SKIP_MODES = new Set(['tutorial', 'gallery']);

registerWidget({
  slot: 'persona-card',
  priority: 0,
  mount(host, _actions) {
    const card = element('section', { className: 'w4-persona', attrs: { 'data-ui': 'persona-card', 'aria-label': '教授画像', 'aria-live': 'polite' } });
    card.hidden = true;
    host.append(card);
    let handled: RunEnd | null = null;
    let instance: Promise<CoreInstance> | null = null;
    let generation = 0;
    let disposed = false;
    let localResult: PersonaResult | null = null;
    let renderedServer: ServerPersona | null = null;

    const place = () => {
      const report = document.querySelector('.demo-status-overlay [data-overlay="report"]');
      // 只在还没挂进成绩单时移动一次：W2 的上传结果也挂在统计表之后，逐帧争“紧挨统计表”会互相来回挪。
      if (report && card.parentElement !== report.parentElement) report.after(card);
      else if (!report && card.parentElement !== host) host.append(card);
    };

    const renderLoading = () => {
      card.dataset.state = 'loading';
      card.replaceChildren(element('header', {}, element('span', { className: 'w4-persona-eyebrow', text: '教授画像' })),
        element('p', { className: 'w4-persona-blurb', text: '正在根据本局统计估计画像…' }));
    };

    const renderResult = (result: PersonaResult, server: ServerPersona | null) => {
      card.dataset.state = 'ready';
      card.dataset.source = server ? 'server' : 'local';
      card.dataset.persona = server ? String(server.id) : result.id ?? 'none';
      const serverName = server?.name ?? '';
      const knownServer = server && (Object.keys(PERSONA_NAMES) as PersonaId[]).find((id) => PERSONA_NAMES[id] === serverName);
      const name = server ? serverName : result.name;
      const blurb = server ? (knownServer ? PERSONA_BLURBS[knownServer] : '服务器按你近期多局的行为特征归类得到。') : result.blurb;
      const s = result.stats;
      const bars = element('div', { className: 'w4-persona-bars', attrs: { 'aria-label': '四招能量占比' } },
        ...PATTERN_SHORT.map((label, i) => element('div', { className: 'w4-persona-bar' },
          element('span', { text: label }),
          element('i', {}, element('b', { attrs: { style: `width:${Math.round(s.energyShare[i] * 100)}%` } })),
          element('em', { text: `${Math.round(s.energyShare[i] * 100)}%` }))));
      const stat = (label: string, value: string) => element('div', {}, element('dt', { text: label }), element('dd', { text: value }));
      card.replaceChildren(
        element('header', {}, element('span', { className: 'w4-persona-eyebrow', text: '教授画像' }),
          element('em', { className: `w4-persona-source ${server ? 'server' : 'local'}`, text: server ? '服务器画像' : '本地估计' })),
        element('strong', { className: 'w4-persona-name', attrs: { 'data-ui': 'persona-name' }, text: name }),
        element('p', { className: 'w4-persona-blurb', text: blurb }),
        bars,
        element('dl', { className: 'w4-persona-stats' },
          stat('每分钟击倒', s.killsPerMinute.toFixed(1)),
          stat('平均距最近学生', s.avgNearestPx > 0 ? `${Math.round(s.avgNearestPx)} px` : '—'),
          stat('满能量空转', `${Math.round(s.idleRatio * 100)}%`),
          stat('出招被拒率', `${Math.round(s.rejectRate * 100)}%`)),
        element('p', { className: 'w4-persona-note', text: server
          ? '服务器画像：由服务器复算统计与近期多局行为特征归类。'
          : '本地估计：只根据本局统计按固定规则计算，不是服务器聚类结果；联网后显示服务器画像。' }));
    };

    const renderError = (message: string) => {
      card.dataset.state = 'error';
      card.replaceChildren(element('header', {}, element('span', { className: 'w4-persona-eyebrow', text: '教授画像' })),
        element('p', { className: 'w4-persona-blurb', text: `暂时无法估计画像：${message}` }));
    };

    const compute = async (run: RunEnd, token: number) => {
      renderLoading();
      try {
        instance ??= createCoreInstance();
        const inst = await instance;
        if (disposed || token !== generation) return;
        const player = ReplayPlayer.prepare(inst, run.replay);
        await player.runToEnd(3000, () => disposed || token !== generation);
        if (disposed || token !== generation) return;
        const summary = inst.ext.summary();
        localResult = localPersona(inst.ext.state(), summary.tick, summary.kills);
        renderResult(localResult, null);
        if (personaProvider && netOnline()) {
          const result = localResult;
          const server = await personaProvider(run).catch(() => null);
          if (server?.name && !disposed && token === generation) { renderedServer = server; renderResult(result, server); }
        }
      } catch (error) {
        if (!disposed && token === generation) renderError(error instanceof Error ? error.message : String(error));
      }
    };

    const update = (frame: WidgetFrame) => {
      if (frame.phase !== 'over') { card.hidden = true; return; }
      const app = appRef();
      const run = app?.lastRun() ?? null;
      if (!app || !run || SKIP_MODES.has(run.mode)) { card.hidden = true; return; }
      place();
      card.hidden = false;
      if (run === handled) {
        // 联网上传完成后换成服务器画像（本地统计条仍来自本机重放）。
        const server = localResult ? serverPersonaFor(run) : null;
        if (server && server !== renderedServer) { renderedServer = server; renderResult(localResult!, server); }
        return;
      }
      handled = run;
      localResult = null;
      renderedServer = null;
      generation++;
      const header = run.replay.header;
      recordRun({ at: Date.now(), mode: run.mode, ticks: header.ticks, kills: header.clientKills,
        tierId: app.resolvedTier(run.mode).tier.id, outcome: header.outcome });
      void compute(run, generation);
    };
    return {
      update,
      dispose: () => {
        disposed = true;
        card.remove();
        void instance?.then((inst) => inst.dispose()).catch(() => undefined);
      },
    };
  },
});
