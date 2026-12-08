import { makeNoiseBuffer, playRecipe, type SfxContext, type SfxName, type SfxOptions } from './sfx';

export type { SfxName, SfxOptions } from './sfx';

/**
 * 音效模块（只读快照事件，不碰任何规则状态）。
 *
 * 对外 API（菜单开关由后续网页基础任务接线）：
 *   initAudio()            幂等；挂首次手势监听与 M 键静音快捷键
 *   setMuted / getMuted / toggleMuted
 *   setVolume / getVolume  0..1
 *   onAudioChange(fn)      设置变化订阅（含 M 键切换），返回取消订阅函数
 *   playSfx(name, opts)    由 render 层在事件到达时调用
 * 偏好持久化到 localStorage，键名 ustc-danmaku.audio.muted / ustc-danmaku.audio.volume。
 */
const KEY_MUTED = 'ustc-danmaku.audio.muted';
const KEY_VOLUME = 'ustc-danmaku.audio.volume';
const DEFAULT_VOLUME = 0.6;
const MAX_VOICES = 40;
/** 同类音效最短间隔（毫秒），避免一帧内多个命中叠成爆音。 */
const MIN_INTERVAL_MS: Record<SfxName, number> = {
  cast: 40, release: 60, hit: 45, ko: 55, bossHit: 90, waveClear: 400, waveBegin: 300, deny: 160, defeat: 1000,
};

type AudioContextCtor = typeof AudioContext;

function readStorage(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function writeStorage(key: string, value: string): void {
  try { window.localStorage.setItem(key, value); } catch { /* 隐私模式或 file:// 限制：忽略 */ }
}

function loadVolume(): number {
  const raw = readStorage(KEY_VOLUME);
  const value = raw === null ? NaN : Number(raw);
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_VOLUME;
}

let muted = readStorage(KEY_MUTED) === '1';
let volume = loadVolume();
let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let sfxContext: SfxContext | null = null;
let voices = 0;
let initialized = false;
const lastPlayed = new Map<SfxName, number>();
const listeners = new Set<() => void>();

function emitChange(): void { for (const listener of listeners) listener(); }

/** 平方曲线让滑块低段更细腻。 */
function effectiveGain(): number { return muted ? 0 : volume * volume; }

function applyGain(): void {
  if (ctx && master) master.gain.setTargetAtTime(effectiveGain(), ctx.currentTime, 0.015);
}

function ensureContext(): void {
  if (ctx) return;
  const Ctor: AudioContextCtor | undefined = window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext;
  if (!Ctor) return;
  let created: AudioContext;
  try { created = new Ctor(); } catch { return; }
  ctx = created;
  master = created.createGain();
  master.gain.value = effectiveGain();
  const compressor = created.createDynamicsCompressor();
  compressor.threshold.value = -16;
  compressor.ratio.value = 6;
  master.connect(compressor).connect(created.destination);
  sfxContext = {
    ctx: created, dest: master, noise: makeNoiseBuffer(created),
    onVoiceStart: () => { voices++; }, onVoiceEnd: () => { voices = Math.max(0, voices - 1); },
  };
}

/** 必须在用户手势回调里调用；之后 AudioContext 才允许发声。 */
function unlock(): void {
  ensureContext();
  if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => undefined);
}

/** 幂等。只在浏览器环境挂监听；首次手势之前 playSfx 静默忽略。 */
export function initAudio(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  const options: AddEventListenerOptions = { capture: true, passive: true };
  window.addEventListener('pointerdown', unlock, options);
  window.addEventListener('keydown', unlock, options);
  window.addEventListener('touchend', unlock, options);
  window.addEventListener('keydown', (event) => {
    // M 键未被现有输入占用（browserInput 只处理 WASD/方向键/1-4/Esc/R/Space）。
    if (event.code !== 'KeyM' || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    toggleMuted();
  });
}

export function getMuted(): boolean { return muted; }
export function setMuted(value: boolean): void {
  if (muted === value) return;
  muted = value;
  writeStorage(KEY_MUTED, value ? '1' : '0');
  applyGain();
  emitChange();
}
export function toggleMuted(): boolean { setMuted(!muted); return muted; }

export function getVolume(): number { return volume; }
export function setVolume(value: number): void {
  const next = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_VOLUME;
  if (next === volume) return;
  volume = next;
  writeStorage(KEY_VOLUME, String(next));
  applyGain();
  emitChange();
}

export function onAudioChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function playSfx(name: SfxName, opts?: SfxOptions): void {
  if (muted || volume <= 0 || !ctx || !sfxContext || ctx.state !== 'running') return;
  if (voices >= MAX_VOICES) return;
  const now = performance.now();
  const last = lastPlayed.get(name);
  if (last !== undefined && now - last < MIN_INTERVAL_MS[name]) return;
  lastPlayed.set(name, now);
  playRecipe(sfxContext, name, opts);
}
