// 结算页“教授画像”卡片（小部件槽位 'persona-card'）。成绩单里只有这一处画像（W2 上传结果条不再重复显示画像）。
// 数据来源：服务器画像优先 —— 联网且本局上传复算成功后，显示服务器返回的画像；
// 本地估计兜底 —— 离线、未登记、仍在复算或上传失败时，在独立核心实例上逐 tick 重放本局回放取得扩展统计，
// 用本地规则估计画像，并明确标注“本地估计”。四招占比等统计条始终来自本机重放。
// 卡片放在成绩单的具名插槽 'persona'（统计表与上传结果之后，位置固定，不再用选择器找挂载点）。
// 同时把本局（模式、存活 tick、击倒、档位）记入本机对局记录，供“系统推荐”的本地规则使用。
import { element, registerWidget, type WidgetFrame } from './registry';
import type { RunEnd } from '../../app/session';
import { createCoreInstance, type CoreInstance } from '../../wasm/ext';
import { ReplayPlayer } from '../../gallery/replayPlayer';
import { localPersona, PERSONA_BLURBS, PERSONA_NAMES, type PersonaId, type PersonaResult } from './persona-rules';
import { recordRun } from './tier-recommend';
import { readLocal, writeLocal } from '../../tutorial/appRef';
import { getLastUpload, netOnline } from '../../net';
import './persona-card.css';

export type ServerPersona = { id: string | number; name: string; scores?: Record<string, number>; provisional?: boolean };

/** 本局上传复算结果里的服务器画像（上传成功后才有；离线、未登记、复算中或上传失败时为 null）。 */
function serverPersonaFor(run: RunEnd): ServerPersona | null {
  if (!netOnline()) return null;
  const upload = getLastUpload();
  if (!upload || upload.state !== 'done' || upload.run !== run) return null;
  const persona = upload.result.persona as ServerPersona | null | undefined;
  return persona?.name ? persona : null;
}

/** 本地估计兜底时说明为什么没有服务器画像。 */
function fallbackReason(run: RunEnd): string {
  if (!netOnline()) return '离线';
  const upload = getLastUpload();
  if (!upload || upload.run !== run) return '本局未上传';
  switch (upload.state) {
    case 'uploading': return '服务器正在复算本局';
    case 'unregistered': return '未登记昵称，本局未上传';
    case 'error': return '本局上传失败';
    default: return '服务器未给出画像';
  }
}

const PATTERN_SHORT = ['桃李苑', '课表', '金矿', '淋浴'] as const;
const SKIP_MODES = new Set(['tutorial', 'gallery']);
/** 本机最佳纪录（只显示，不参与任何计分）：按模式记击倒数最多的一局。 */
const BEST_MODES: Record<string, string> = { standard: '标准模式', daily: '每日一考' };
const BEST_KEY = 'ustc-danmaku.ux.best';
type BestRecord = { kills: number; ticks: number };

function readBest(): Record<string, BestRecord> {
  try {
    const parsed: unknown = JSON.parse(readLocal(BEST_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed as Record<string, BestRecord> : {};
  } catch { return {}; }
}
const clock = (ticks: number) => {
  const seconds = Math.floor(ticks / 60);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};

/** 记入本局并给出一句“个人最佳”文案；不适用的模式返回空串。 */
function updateBest(run: RunEnd): { text: string; record: boolean } {
  const label = BEST_MODES[run.mode];
  const header = run.replay.header;
  if (!label || header.outcome !== 'dead') return { text: '', record: false };
  const all = readBest();
  const previous = all[run.mode];
  const current = { kills: header.clientKills, ticks: header.ticks };
  const valid = previous && Number.isInteger(previous.kills) && Number.isInteger(previous.ticks);
  const better = !valid || current.kills > previous.kills || (current.kills === previous.kills && current.ticks > previous.ticks);
  if (better) { all[run.mode] = current; writeLocal(BEST_KEY, JSON.stringify(all)); }
  if (!valid) return { text: `${label}本机第一条纪录：击倒 ${current.kills} 人、坚持 ${clock(current.ticks)}。再来一局试试刷新它！`, record: false };
  if (better) return { text: `新纪录！${label}本机最佳：击倒 ${current.kills} 人、坚持 ${clock(current.ticks)}（此前 ${previous.kills} 人）。`, record: true };
  const gap = previous.kills - current.kills;
  return { text: `${label}本机最佳：击倒 ${previous.kills} 人、坚持 ${clock(previous.ticks)}。${gap > 0 ? `本局还差 ${gap} 人，再来一局！` : '本局只差一点点，再来一局！'}`, record: false };
}

registerWidget({
  slot: 'persona-card',
  priority: 0,
  mount(_host, widget) {
    const app = widget.app;
    const card = element('section', { className: 'w4-persona', attrs: { 'data-ui': 'persona-card', 'aria-label': '教授画像', 'aria-live': 'polite' } });
    card.hidden = true;
    // 个人最佳一行放在画像卡之前（同一插槽内，位置固定在统计表与上传结果之后）。
    const best = element('p', { className: 'w4-best', attrs: { 'data-ui': 'personal-best', role: 'status' } });
    best.hidden = true;
    widget.reportSlot('persona').append(best, card);
    let handled: RunEnd | null = null;
    let instance: Promise<CoreInstance> | null = null;
    let generation = 0;
    let disposed = false;
    let localResult: PersonaResult | null = null;
    let renderedServer: ServerPersona | null = null;
    let renderedFallback = '';

    const renderLoading = () => {
      card.dataset.state = 'loading';
      delete card.dataset.source;
      card.replaceChildren(element('header', {}, element('span', { className: 'w4-persona-eyebrow', text: '教授画像' })),
        element('p', { className: 'w4-persona-blurb', text: '正在根据本局统计估计画像…' }));
    };

    const renderResult = (result: PersonaResult, server: ServerPersona | null, run: RunEnd) => {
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
      renderedFallback = server ? '' : fallbackReason(run);
      const note = server
        ? `服务器画像：由服务器复算统计与近期多局行为特征归类${server.provisional ? '（暂定：对局少于 3 局）' : ''}。下方统计来自本机重放本局。`
        : netOnline()
          ? `本地估计（${renderedFallback}，暂用兜底）：只根据本局统计按固定规则计算，不是服务器聚类结果；上传复算成功后换成服务器画像。`
          : '本地估计：只根据本局统计按固定规则计算，不是服务器聚类结果；联网后显示服务器画像。';
      card.replaceChildren(
        element('header', {}, element('span', { className: 'w4-persona-eyebrow', text: '教授画像' }),
          element('em', { className: `w4-persona-source ${server ? 'server' : 'local'}`, text: server ? '服务器画像' : '本地估计' })),
        element('strong', { className: 'w4-persona-name', attrs: { 'data-ui': 'persona-name' }, text: name }),
        element('p', { className: 'w4-persona-blurb', text: blurb }),
        bars,
        element('dl', { className: 'w4-persona-stats' },
          stat('每分钟击倒', s.killsPerMinute.toFixed(1)),
          stat('平均距最近学生', s.avgNearestPx > 0 ? `${Math.round(s.avgNearestPx)} 场地单位` : '—'),
          stat('满能量空转', `${Math.round(s.idleRatio * 100)}%`),
          stat('出招被拒率', `${Math.round(s.rejectRate * 100)}%`)),
        element('p', { className: 'w4-persona-note', text: note }));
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
        // 本机统计算完时服务器画像可能已经到了：直接以服务器画像为准。
        renderedServer = serverPersonaFor(run);
        renderResult(localResult, renderedServer, run);
      } catch (error) {
        if (!disposed && token === generation) renderError(error instanceof Error ? error.message : String(error));
      }
    };

    const update = (frame: WidgetFrame) => {
      if (frame.phase !== 'over') { card.hidden = true; best.hidden = true; return; }
      const run = app.lastRun();
      if (!run || SKIP_MODES.has(run.mode)) { card.hidden = true; best.hidden = true; return; }
      card.hidden = false;
      if (run === handled) {
        // 上传复算完成后换成服务器画像；兜底原因变化（例如复算中 → 上传失败）时更新标注。
        if (!localResult) return;
        const server = serverPersonaFor(run) ?? renderedServer;
        if (server !== renderedServer || (!server && fallbackReason(run) !== renderedFallback)) {
          renderedServer = server;
          renderResult(localResult, server, run);
        }
        return;
      }
      handled = run;
      localResult = null;
      renderedServer = null;
      renderedFallback = '';
      generation++;
      const header = run.replay.header;
      recordRun({ at: Date.now(), mode: run.mode, ticks: header.ticks, kills: header.clientKills,
        tierId: app.resolvedTier(run.mode).tier.id, outcome: header.outcome });
      const bestLine = updateBest(run);
      best.textContent = bestLine.text;
      best.classList.toggle('record', bestLine.record);
      best.hidden = !bestLine.text;
      void compute(run, generation);
    };
    return {
      update,
      dispose: () => {
        disposed = true;
        best.remove();
        card.remove();
        void instance?.then((inst) => inst.dispose()).catch(() => undefined);
      },
    };
  },
});
