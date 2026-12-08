// AI 图鉴（覆盖 W1 占位屏 'gallery'）：
//  · AI 对打：选 Boss（脚本 / NN 模型）× 学生档位，在独立核心实例上用 demo_ext_step_ai 推进，可 1×/2×/4×；
//  · 幽灵回放：逐 tick 重放本机最近一局，或（联网时）服务器 /api/runs/:id 的回放。
// 画面只读快照；全部对局都由同一份 C 核心推进。图鉴中的对打是 AI 虚拟玩家数据，不是真人。
import { element, registerScreen } from './registry';
import { createCoreInstance, type CoreInstance } from '../../wasm/ext';
import type { Snapshot } from '../../types';
import { FieldRenderer } from '../../gallery/fieldRenderer';
import { AiMatch, bossChoices } from '../../gallery/aiMatch';
import { ReplayPlayer } from '../../gallery/replayPlayer';
import { rememberApp } from '../../tutorial/appRef';
import { netClient } from '../../net';
import { base64ToBytes, canonicalHeader, type Replay } from '../../../../../packages/shared/replay.mjs';
import './gallery-screen.css';

/** 可注入：按 id 取服务器回放（默认经 W2 的联网客户端取 /api/runs/:id）。 */
export type GhostFetcher = (id: string) => Promise<Replay>;
let ghostFetcher: GhostFetcher | null = null;
export function setGhostFetcher(fetcher: GhostFetcher | null): void { ghostFetcher = fetcher; }

async function defaultGhostFetch(id: string): Promise<Replay> {
  const client = netClient();
  if (!client) throw new Error('未连接服务器');
  const data = await client.json<{ header: unknown; replay: string }>(`/api/runs/${encodeURIComponent(id)}`);
  return { header: canonicalHeader(data.header), body: base64ToBytes(data.replay) };
}

const SPEEDS = [1, 2, 4] as const;
const MAX_TICKS_PER_FRAME = 24;
const MODE_NAMES: Record<string, string> = { classic: '经典', standard: '标准', daily: '每日一考', duel: '内卷对决', tutorial: '新手引导', gallery: 'AI 图鉴' };

function formatTime(ticks: number): string {
  const seconds = Math.floor(ticks / 60);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

registerScreen({
  id: 'gallery',
  title: 'AI 图鉴',
  render(host, { app }) {
    rememberApp(app);
    let instance: CoreInstance | null = null;
    let instancePromise: Promise<CoreInstance> | null = null;
    let renderer: FieldRenderer | null = null;
    let match: AiMatch | null = null;
    let ghost: ReplayPlayer | null = null;
    let speed: number = 1;
    let paused = false;
    let raf = 0;
    let lastTime = 0;
    let carry = 0;
    let disposed = false;
    let source: 'ai' | 'ghost' | null = null;
    let label = '';

    const getInstance = () => {
      instancePromise ??= createCoreInstance().then((created) => {
        if (disposed) { created.dispose(); throw new Error('图鉴已关闭'); }
        instance = created;
        return created;
      });
      return instancePromise;
    };

    // ---- 控件 ----
    const bossSelect = element('select', { attrs: { 'data-ui': 'gallery-boss', 'aria-label': 'Boss AI' } });
    const bosses = bossChoices();
    bosses.forEach((boss, index) => bossSelect.append(element('option', { text: boss.label, attrs: { value: String(index) } })));
    const tierSelect = element('select', { attrs: { 'data-ui': 'gallery-tier', 'aria-label': '学生档位' } });
    for (const tier of app.tiers()) tierSelect.append(element('option', { text: tier.label, attrs: { value: tier.id } }));
    const startButton = element('button', { className: 'w4-primary', text: '开始 AI 对打', attrs: { type: 'button', 'data-ui': 'gallery-start' } });
    const pauseButton = element('button', { className: 'w4-ghost', text: '暂停', attrs: { type: 'button', 'data-ui': 'gallery-pause' } });
    const speedButtons = SPEEDS.map((value) => element('button', { className: 'w4-ghost w4-speed', text: `${value}×`,
      attrs: { type: 'button', 'data-gallery-speed': String(value), 'aria-pressed': String(value === speed) } }));
    const ghostLocal = element('button', { className: 'w4-ghost', text: '播放本机最近一局', attrs: { type: 'button', 'data-ui': 'ghost-local' } });
    const ghostId = element('input', { attrs: { type: 'text', inputmode: 'numeric', placeholder: '回放编号', 'data-ui': 'ghost-id', 'aria-label': '服务器回放编号' } });
    const ghostRemote = element('button', { className: 'w4-ghost', text: '加载服务器回放', attrs: { type: 'button', 'data-ui': 'ghost-remote' } });
    const canvas = element('canvas', { className: 'w4-gallery-canvas', attrs: { 'data-ui': 'gallery-canvas', 'aria-label': '对局画面' } });
    const status = element('p', { className: 'w4-gallery-status', attrs: { 'data-ui': 'gallery-status', 'data-state': 'idle', 'data-tick': '0', 'data-kills': '0', role: 'status' } });
    status.textContent = '选择 Boss 与学生档位后开始；或播放一局幽灵回放。';
    const caption = element('p', { className: 'ustc-note', attrs: { 'data-ui': 'gallery-caption' } });

    const lastRun = app.lastRun();
    ghostLocal.disabled = !lastRun;
    ghostLocal.title = lastRun ? '' : '本页还没有结束过的对局';

    const setState = (state: string, text?: string) => {
      status.dataset.state = state;
      if (text !== undefined) status.textContent = text;
    };
    const paintSpeed = () => speedButtons.forEach((button) => button.setAttribute('aria-pressed', String(Number(button.dataset.gallerySpeed) === speed)));
    const paintPause = () => { pauseButton.textContent = paused ? '继续' : '暂停'; pauseButton.setAttribute('aria-pressed', String(paused)); };

    const drawSnapshot = (snapshot: Snapshot) => {
      renderer ??= new FieldRenderer(canvas);
      renderer.draw(snapshot);
      const boss = snapshot.actors[0];
      status.dataset.tick = String(snapshot.tick);
      status.dataset.kills = String(snapshot.kills);
      status.dataset.status = String(snapshot.status);
      const progress = source === 'ghost' && ghost ? ` · 回放 ${ghost.tick}/${ghost.total} tick` : '';
      const stateText = status.dataset.state === 'ended' ? ' · 已结束' : paused ? ' · 已暂停' : '';
      status.textContent = `${label} ｜ ${formatTime(snapshot.tick)} · 第 ${snapshot.wave} 波 · 击倒 ${snapshot.kills} · GPA ${(snapshot.gpaHundredths / 100).toFixed(2)} · Boss 血量 ${boss ? boss.hp : 0} · 能量 ${Math.round(snapshot.energy)}${progress}${stateText}`;
    };

    const frame = (now: number) => {
      raf = 0;
      if (disposed || !instance || !source) return;
      const delta = lastTime ? Math.min(250, now - lastTime) : 0;
      lastTime = now;
      try {
        if (!paused && status.dataset.state === 'running') {
          carry += delta / 1000 * 60 * speed;
          const want = Math.min(MAX_TICKS_PER_FRAME * speed, Math.floor(carry));
          carry -= want;
          if (carry > 8) carry = 8; // 掉帧时不追赶
          if (source === 'ai' && match) match.step(want);
          else if (source === 'ghost' && ghost) ghost.step(want);
        }
        const snapshot = instance.client.snapshot();
        const ended = (source === 'ai' && (match?.ended || snapshot.status !== 0)) || (source === 'ghost' && !!ghost?.done);
        if (ended && status.dataset.state === 'running') {
          match?.markEnded();
          setState('ended');
        }
        drawSnapshot(snapshot);
      } catch (error) {
        setState('error', `播放出错：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      // 暂停或结束后不再逐帧重画（继续时由 loop 重新挂上）。
      if (!paused && status.dataset.state === 'running') raf = requestAnimationFrame(frame);
    };
    const loop = () => { lastTime = 0; carry = 0; if (!raf) raf = requestAnimationFrame(frame); };

    const begin = async (kind: 'ai' | 'ghost', setup: (inst: CoreInstance) => void, text: string, note: string) => {
      setState('loading', '正在准备独立核心实例…');
      try {
        const inst = await getInstance();
        if (disposed) return;
        match = null; ghost = null; source = null;
        setup(inst);
        source = kind; label = text; paused = false; paintPause();
        caption.textContent = note;
        setState('running');
        drawSnapshot(inst.client.snapshot());
        loop();
      } catch (error) {
        if (!disposed) setState('error', `无法开始：${error instanceof Error ? error.message : String(error)}`);
      }
    };

    startButton.addEventListener('click', () => {
      const boss = bosses[Number(bossSelect.value)] ?? bosses[0];
      const tier = app.tiers().find((entry) => entry.id === tierSelect.value);
      void begin('ai', (inst) => { match = new AiMatch(inst, boss, tierSelect.value); },
        `${boss.trained ? 'NN Boss' : boss.kind === 1 ? 'NN Boss（回退脚本）' : '脚本 Boss'} 对 ${tier?.name ?? tierSelect.value}`,
        `AI 虚拟玩家对局（非真人）：Boss 由核心内置 AI 操控${boss.kind === 1 && !boss.trained ? '（NN Boss 尚未训练，实际使用脚本 Boss）' : ''}；学生档位「${tier?.label ?? tierSelect.value}」。当前平衡补丁 + 强化，固定 960×720 场地，每局随机种子。`);
    });
    pauseButton.addEventListener('click', () => {
      if (status.dataset.state !== 'running') return;
      paused = !paused;
      paintPause();
      if (paused && instance) drawSnapshot(instance.client.snapshot());
      else loop();
    });
    speedButtons.forEach((button) => button.addEventListener('click', () => { speed = Number(button.dataset.gallerySpeed); paintSpeed(); }));

    const playReplay = (replay: Replay, origin: string) => {
      const { header } = replay;
      void begin('ghost', (inst) => { ghost = ReplayPlayer.prepare(inst, replay); },
        `幽灵回放 · ${origin}`,
        `${origin}：${MODE_NAMES[header.mode] ?? header.mode}模式，${header.ticks} tick（${formatTime(header.ticks)}），击倒 ${header.clientKills}，${header.outcome === 'dead' ? 'Boss 倒下' : '中途离开'}。画面由本机核心按“种子 + 逐 tick 输入”重新推进得到，不是录像。`);
    };
    ghostLocal.addEventListener('click', () => {
      const run = app.lastRun();
      if (run) playReplay(run.replay, '本机最近一局');
    });
    ghostRemote.addEventListener('click', () => {
      const id = ghostId.value.trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) { setState('error', '请输入有效的回放编号。'); return; }
      setState('loading', '正在下载服务器回放…');
      (ghostFetcher ?? defaultGhostFetch)(id)
        .then((replay) => { if (!disposed) playReplay(replay, `服务器回放 #${id}`); })
        .catch((error: unknown) => { if (!disposed) setState('error', `下载失败：${error instanceof Error ? error.message : String(error)}`); });
    });

    const back = element('button', { className: 'ustc-back', text: '返回主菜单', attrs: { type: 'button', 'data-ui': 'back' } });
    back.addEventListener('click', () => app.closeScreen());
    const remoteRow = element('div', { className: 'w4-gallery-row' }, ghostId, ghostRemote);
    remoteRow.hidden = !app.isOnline();

    host.append(
      element('span', { className: 'ustc-eyebrow', text: 'AI 图鉴 · AI 虚拟玩家数据' }),
      element('h2', { text: 'AI 图鉴' }),
      element('p', { className: 'demo-overlay-description', text: '观看核心内置 Boss AI 与各档学生对打，或用幽灵回放重看一局。这里的对打全部是 AI 虚拟玩家，与真人数据分开统计。' }),
      element('div', { className: 'w4-gallery-panel' },
        element('div', { className: 'w4-gallery-row' }, element('label', {}, 'Boss', bossSelect), element('label', {}, '学生', tierSelect), startButton),
        element('div', { className: 'w4-gallery-row' }, element('span', { className: 'w4-gallery-label', text: '速度' }), ...speedButtons, pauseButton),
        element('div', { className: 'w4-gallery-row' }, element('span', { className: 'w4-gallery-label', text: '幽灵回放' }), ghostLocal),
        remoteRow),
      element('div', { className: 'w4-gallery-stage' }, canvas),
      status, caption, back);
    void getInstance().catch(() => { /* 开始时再报错 */ });

    return () => {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      const created = instance as CoreInstance | null;
      instance = null;
      created?.dispose();
    };
  },
});

