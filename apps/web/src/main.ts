import './style.css';
import { loadCore } from './wasm/client';
import { createCoreInstance } from './wasm/ext';
import { AppShell } from './app/shell';
import { isBaselineUrl } from './app/modes';
import { BrowserInput } from './input/browserInput';
import { detectControlMode, type ControlMode } from './input/controlMode';
import { FixedStepClock } from './runtime/gameLoop';
import { GameScene } from './render/scene';
import { HUD } from './ui/hud';
import { TouchControls } from './ui/touchControls';
import type { CoreClient, Phase, Snapshot, GameEvent, AimPreview } from './types';

const arena = document.querySelector<HTMLElement>('#arena')!;
const loading = document.querySelector<HTMLElement>('#load-status')!;
const hud = new HUD(document.querySelector<HTMLElement>('#hud')!);
const detectedControls = detectControlMode();
let controlMode: ControlMode = detectedControls.mode;
let automaticControls = true;
let phase: Phase = 'menu';
let reason = '';
let reasonUntil = 0;
let snapshot: Snapshot | null = null;
let aimPreview: AimPreview | null = null;
let core: CoreClient;
let scene: GameScene;
let input: BrowserInput;
let touchControls: TouchControls;
const clock = new FixedStepClock();
let lastTime = 0;
let raf = 0;
let disposed = false;
// ?baseline=1：强制经典模式，走今天的完整流程（不建会话、不调用 demo_ext_*）。否则由 AppShell 管模式与会话。
const baseline = isBaselineUrl(location.search);
let shellApp: AppShell | null = null;
const samples: { interval: number; frame: number; core: number; decode: number; render: number; ticks: number }[] = [];
function resize() {
  if (!scene || disposed) return;
  const bounds = arena.getBoundingClientRect();
  scene.resize(bounds.width, bounds.height);
}
new ResizeObserver(resize).observe(arena);
window.addEventListener('resize', resize);

function roundFieldSize() {
  const bounds = arena.getBoundingClientRect();
  const aspect = bounds.width / Math.max(1, bounds.height);
  // Keep playable area constant while matching this round's window aspect.
  const area = 960 * 720;
  return { width: Math.sqrt(area * aspect), height: Math.sqrt(area / aspect) };
}

function changePhase(next: Phase, message = '') {
  if (disposed) return;
  phase = next;
  reason = message;
  reasonUntil = message ? Infinity : 0;
  clock.reset();
  // Establish the baseline using the next RAF timestamp, from the same clock domain.
  lastTime = 0;
  input?.clear();
  touchControls?.reset();
  aimPreview = null;
  scene?.drawAim(null);
  hud.renderAim(null, null);
  hud.render(snapshot, phase, reason);
  touchControls?.render(snapshot, phase, null, null);
  shellApp?.onPhase(next, message);
}
function setControlMode(mode: ControlMode, automatic = false) {
  controlMode = mode;
  automaticControls = automatic;
  input?.setTouchMode(mode === 'touch');
  touchControls?.setEnabled(mode === 'touch');
  hud.setTouchMode(mode === 'touch');
  // 触屏时纵向留白的战场贴顶，别压在摇杆/转盘下面；音效提示不提 M 键（只改显示；?baseline=1 保持原样）。
  if (!baseline) scene?.setTouchLayout(mode === 'touch');
  // Changing controls cancels outstanding gestures and edges, keeping the
  // current round and accepted C attack intact. Resize is display-only.
  changePhase(phase);
  shellApp?.refresh();
  resize();
}
function restart() {
  if (disposed) return;
  const field = roundFieldSize();
  try {
    snapshot = shellApp ? shellApp.resetRound(field) : core.reset(20261006, 0, 3, field.width, field.height);
  } catch (error) {
    // The bridge preserves the previous match when the new field is invalid.
    // 会话开局还可能因模型/待用设置被拒而失败（baseline 只会是场地问题，文案不变）。
    const detail = error instanceof Error ? error.message : String(error);
    const fieldRejected = !shellApp || detail.endsWith('核心重置失败');
    changePhase(phase === 'playing' ? 'paused' : phase, fieldRejected ? '窗口空间不足，请调整窗口大小后重试。' : `无法开局：${detail}`);
    return;
  }
  scene.reset();
  scene.draw(snapshot);
  resize();
  samples.length = 0;
  changePhase('playing');
}
function start() {
  if (phase === 'paused') changePhase('playing');
  else if (phase === 'menu' || phase === 'over') restart();
}
function pause(message = '战斗已暂停') {
  if (phase === 'playing') changePhase('paused', message);
  else if (phase === 'paused') start();
}
function processEvents(events: GameEvent[], now: number) {
  for (const event of events) {
    if (event.type === 2) {
      const messages = ['出生几何不安全，移动后重试', '能量不足，稍等恢复后再出招', '当前招式尚未结束', '没有存活目标', '没有出招请求'];
      reason = messages[event.reject] ?? '本次出招未被接受';
      reasonUntil = now + 2000;
    } else if (event.type === 1) {
      reason = '已锁定方向与弹道，预警后释放';
      reasonUntil = now + 1200;
    } else if (event.type === 14) {
      reason = `下一波 ${event.amount} 名学生即将出场，留意场内出生标记。`;
      reasonUntil = now + 2000;
    } else if (event.type === 15) {
      reason = `新一波 ${event.amount} 名学生已入场。`;
      reasonUntil = now + 1200;
    }
  }
}
function frame(now: number) {
  if (disposed) return;
  try {
    const begin = performance.now();
    const delta = lastTime ? now - lastTime : 0;
    lastTime = now;
    let coreMs = 0, decodeMs = 0, count = 0;
    if (phase === 'playing') {
      count = clock.advance(delta);
      if (clock.tooSlow) {
        changePhase('paused', '页面运行较慢，已暂停。继续后从当前位置开始。');
        count = 0;
      }
      const frameEvents: GameEvent[] = [];
      for (let i = 0; i < count; i++) {
        let t = performance.now();
        if (shellApp) shellApp.step(input.consume(snapshot?.actors[0]));
        else core.step(input.consume(snapshot?.actors[0]));
        coreMs += performance.now() - t;
        t = performance.now();
        snapshot = core.snapshot();
        decodeMs += performance.now() - t;
        frameEvents.push(...snapshot.events);
        if (snapshot.status !== 0) {
          shellApp?.roundOver();
          changePhase('over');
          break;
        }
      }
      processEvents(frameEvents, now);
      if (snapshot) snapshot.events = frameEvents;
    }
    if (reasonUntil < now) reason = '';
    if (snapshot) scene.draw(snapshot);
    hud.render(snapshot, phase, reason);
    shellApp?.frame(phase, snapshot);
    const selection = phase === 'playing' ? input.getSelection() : null;
    aimPreview = selection ? core.preview(selection.pattern, selection.dirX, selection.dirY) : null;
    scene.drawAim(aimPreview);
    hud.renderAim(selection, aimPreview);
    touchControls.render(snapshot, phase, selection, aimPreview);
    const renderStart = performance.now();
    scene.render();
    const renderMs = performance.now() - renderStart;
    if (phase === 'playing') {
      samples.push({ interval: delta, frame: performance.now() - begin, core: coreMs, decode: decodeMs, render: renderMs, ticks: count });
      if (samples.length > 600) samples.shift();
    }
    raf = requestAnimationFrame(frame);
  } catch (error) {
    changePhase('error', `运行错误：${error instanceof Error ? error.message : String(error)}`);
    loading.textContent = reason;
  }
}

async function boot() {
  const qa = new URLSearchParams(location.search);
  if (baseline) [core, scene] = await Promise.all([loadCore(), GameScene.create(arena)]);
  else {
    const [instance, created] = await Promise.all([createCoreInstance(), GameScene.create(arena)]);
    core = instance.client; scene = created;
    // ?seed=<u32> 仅供 QA 复现；正常游玩每局随机种子（每日一考按日期）。
    const seedText = qa.get('seed');
    const seedOverride = seedText !== null && /^\d{1,10}$/.test(seedText) ? { lo: Number(seedText) >>> 0, hi: 0 } : undefined;
    shellApp = new AppShell(document.querySelector<HTMLElement>('#game-shell')!, arena, hud, instance, {
      restart, toMenu: () => changePhase('menu'),
      pause: () => { if (phase === 'playing') pause(); }, phase: () => phase,
      toggleControls: () => setControlMode(controlMode === 'touch' ? 'desktop' : 'touch'), controlMode: () => controlMode,
    }, { seedOverride });
  }
  // 主菜单屏显示时 R 不开局（开局走菜单按钮）；baseline 行为不变。
  const restartKey = () => { if (!shellApp?.menuVisible) restart(); };
  input = new BrowserInput(scene.canvas, { pause: () => pause(), restart: restartKey,
    isPlaying: () => phase === 'playing', getBoss: () => snapshot?.actors[0] }, (x, y) => scene.screenToWorld(x, y));
  touchControls = new TouchControls(arena, {
    joystick: (x, y) => input.setJoystick(x, y),
    beginAim: (pattern, owner) => input.beginSelection(pattern, owner),
    endAim: owner => input.endSelection(owner),
    cancelAim: owner => input.cancelSelection(owner),
  });
  hud.setCallbacks({ start, pause: () => pause(), restart,
    beginAim: (pattern, owner) => input.beginSelection(pattern, owner),
    endAim: owner => input.endSelection(owner),
    cancelAim: owner => input.cancelSelection(owner),
    toggleControls: () => setControlMode(controlMode === 'touch' ? 'desktop' : 'touch') });
  setControlMode(controlMode, true);
  snapshot = core.reset(20261006, 0, 3);
  loading.hidden = true;
  hud.render(snapshot, phase);
  touchControls.render(snapshot, phase, null, null);
  scene.draw(snapshot);
  resize();
  raf = requestAnimationFrame(frame);
  // QA only reads the public display snapshot and timings. It cannot alter core state.
  if (qa.has('qa')) {
    Object.assign(window, { __demo: { inspect: () => ({ phase, snapshot, samples: [...samples], reason,
      aim: input.getSelection(), preview: aimPreview,
      controlMode: { mode: controlMode, detectedMode: detectedControls.mode, reason: detectedControls.reason, automatic: automaticControls },
      ...(shellApp ? { app: shellApp.inspect() } : {}) }),
      ...(shellApp ? { lastReplayBase64: () => shellApp?.lastReplayBase64() ?? null,
        selfTestInstances: () => shellApp?.selfTestInstances() } : {}) } });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && phase === 'playing') changePhase('paused', '页面已隐藏，战斗自动暂停。请点击继续。');
  });
  window.addEventListener('blur', () => {
    if (phase === 'playing') changePhase('paused', '窗口失去焦点，战斗自动暂停。请点击继续。');
  });
  window.addEventListener('pagehide', (event: PageTransitionEvent) => {
    cancelAnimationFrame(raf);
    raf = 0;
    if (event.persisted) {
      if (phase === 'playing') changePhase('paused', '返回页面后，请点击继续对局。');
      input.clear();
      touchControls.reset();
    } else {
      // 真正关闭/刷新：未结束的局记为弃局，联网时尽力上传（必须在释放核心之前）。
      try { shellApp?.pageHide(); } catch (error) { console.error('关页弃局处理出错', error); }
      disposed = true; input.dispose(); touchControls.dispose(); shellApp?.dispose(); core.dispose(); hud.dispose(); scene.destroy();
    }
  });
  window.addEventListener('pageshow', (event: PageTransitionEvent) => {
    if (event.persisted) {
      clock.reset(); lastTime = 0; input.clear(); touchControls.reset();
      if (phase === 'playing') changePhase('paused', '返回页面后，请点击继续对局。');
      if (!raf) raf = requestAnimationFrame(frame);
    }
  });
}
boot().catch(error => {
  loading.textContent = `游戏加载失败：${error instanceof Error ? error.message : String(error)}。请重新打开完整的单文件 HTML；源码运行时请检查本地 HTTP 服务及 Wasm 资源。`;
  changePhase('error', loading.textContent);
});
