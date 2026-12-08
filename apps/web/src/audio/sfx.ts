/**
 * 纯 WebAudio 合成音效配方：不加载任何音频文件，保证单文件 file:// 离线可用。
 * 配方只接收已创建的 AudioContext 与目标节点，不持有全局状态；限流与音量由 index.ts 负责。
 */
export type SfxName = 'cast' | 'release' | 'hit' | 'ko' | 'bossHit' | 'waveClear' | 'waveBegin' | 'deny' | 'defeat';

export type SfxOptions = {
  /** 招式编号 0..3（cast / release / hit 用来区分音色）。 */
  pattern?: number;
  /** 连击数（ko 的音高随连击上升，最多 12 个半音）。 */
  combo?: number;
  /** 0..1 的强度系数，默认 1。 */
  intensity?: number;
  /** 延后播放的秒数，用于同帧多个击倒错开。 */
  delay?: number;
};

export type SfxContext = { ctx: AudioContext; dest: AudioNode; noise: AudioBuffer; onVoiceStart(): void; onVoiceEnd(): void };

type ToneSpec = {
  type: OscillatorType; f0: number; f1?: number; start: number; dur: number; gain: number;
  attack?: number; filter?: { type: BiquadFilterType; freq: number; q?: number };
};

function tone(c: SfxContext, spec: ToneSpec): void {
  const { ctx } = c;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = spec.type;
  osc.frequency.setValueAtTime(spec.f0, spec.start);
  if (spec.f1 !== undefined && spec.f1 !== spec.f0) osc.frequency.exponentialRampToValueAtTime(Math.max(1, spec.f1), spec.start + spec.dur);
  const attack = Math.min(spec.attack ?? 0.004, spec.dur * 0.5);
  amp.gain.setValueAtTime(0.0001, spec.start);
  amp.gain.linearRampToValueAtTime(spec.gain, spec.start + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, spec.start + spec.dur);
  let tail: AudioNode = osc;
  if (spec.filter) {
    const filter = ctx.createBiquadFilter();
    filter.type = spec.filter.type;
    filter.frequency.value = spec.filter.freq;
    filter.Q.value = spec.filter.q ?? 0.7;
    osc.connect(filter);
    tail = filter;
  }
  tail.connect(amp).connect(c.dest);
  c.onVoiceStart();
  osc.onended = () => { c.onVoiceEnd(); amp.disconnect(); };
  osc.start(spec.start);
  osc.stop(spec.start + spec.dur + 0.02);
}

type NoiseSpec = {
  start: number; dur: number; gain: number;
  filter: BiquadFilterType; f0: number; f1?: number; q?: number;
};

function noise(c: SfxContext, spec: NoiseSpec): void {
  const { ctx } = c;
  const source = ctx.createBufferSource();
  source.buffer = c.noise;
  source.loop = true;
  const filter = ctx.createBiquadFilter();
  filter.type = spec.filter;
  filter.Q.value = spec.q ?? 0.8;
  filter.frequency.setValueAtTime(spec.f0, spec.start);
  if (spec.f1 !== undefined) filter.frequency.exponentialRampToValueAtTime(Math.max(20, spec.f1), spec.start + spec.dur);
  const amp = ctx.createGain();
  amp.gain.setValueAtTime(0.0001, spec.start);
  amp.gain.linearRampToValueAtTime(spec.gain, spec.start + Math.min(0.005, spec.dur * 0.4));
  amp.gain.exponentialRampToValueAtTime(0.0001, spec.start + spec.dur);
  source.connect(filter).connect(amp).connect(c.dest);
  c.onVoiceStart();
  source.onended = () => { c.onVoiceEnd(); amp.disconnect(); };
  source.start(spec.start);
  source.stop(spec.start + spec.dur + 0.02);
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** 触发一个音效。所有时间从 ctx.currentTime 起算，不读取任何游戏状态。 */
export function playRecipe(c: SfxContext, name: SfxName, opts: SfxOptions = {}): void {
  const t = c.ctx.currentTime + 0.005 + Math.max(0, opts.delay ?? 0);
  const k = clamp01(opts.intensity ?? 1);
  const pattern = Math.min(3, Math.max(0, Math.floor(opts.pattern ?? 0)));
  switch (name) {
    case 'cast': {
      // 四招各自一个可辨认的“咒语”：双环 = 两声上扬、分列墙 = 低沉滑音、三连 = 三连短音、扫描雨 = 噪声扫频加闪光。
      if (pattern === 0) {
        tone(c, { type: 'sine', f0: 392, f1: 587, start: t, dur: 0.11, gain: 0.32 * k });
        tone(c, { type: 'sine', f0: 523, f1: 784, start: t + 0.09, dur: 0.14, gain: 0.3 * k });
      } else if (pattern === 1) {
        tone(c, { type: 'sawtooth', f0: 150, f1: 300, start: t, dur: 0.22, gain: 0.22 * k, filter: { type: 'lowpass', freq: 900, q: 2 } });
        noise(c, { start: t, dur: 0.08, gain: 0.12 * k, filter: 'lowpass', f0: 1200 });
      } else if (pattern === 2) {
        for (let i = 0; i < 3; i++) tone(c, { type: 'triangle', f0: i === 2 ? 1175 : 880, start: t + i * 0.06, dur: 0.07, gain: 0.3 * k });
      } else {
        noise(c, { start: t, dur: 0.34, gain: 0.2 * k, filter: 'bandpass', f0: 3200, f1: 700, q: 2.5 });
        tone(c, { type: 'sine', f0: 1568, f1: 2093, start: t + 0.04, dur: 0.16, gain: 0.12 * k });
        tone(c, { type: 'sine', f0: 2349, f1: 1760, start: t + 0.14, dur: 0.14, gain: 0.1 * k });
      }
      break;
    }
    case 'release': {
      const base = [140, 110, 190, 95][pattern];
      tone(c, { type: 'sine', f0: base * 1.6, f1: base * 0.55, start: t, dur: 0.16, gain: 0.26 * k });
      noise(c, { start: t, dur: 0.06, gain: 0.08 * k, filter: 'highpass', f0: 2500 });
      break;
    }
    case 'hit': {
      const f = [760, 620, 980, 840][pattern];
      tone(c, { type: 'triangle', f0: f, f1: f * 0.55, start: t, dur: 0.07, gain: 0.2 * k });
      noise(c, { start: t, dur: 0.035, gain: 0.1 * k, filter: 'highpass', f0: 3500 });
      break;
    }
    case 'ko': {
      const steps = Math.min(12, Math.max(0, Math.floor((opts.combo ?? 1) - 1)));
      const pitch = Math.pow(2, steps / 12);
      tone(c, { type: 'sine', f0: 520 * pitch, f1: 1040 * pitch, start: t, dur: 0.14, gain: 0.34 * k });
      tone(c, { type: 'triangle', f0: 1040 * pitch, f1: 1560 * pitch, start: t + 0.05, dur: 0.12, gain: 0.18 * k });
      noise(c, { start: t, dur: 0.1, gain: 0.14 * k, filter: 'highpass', f0: 2200 });
      break;
    }
    case 'bossHit': {
      tone(c, { type: 'sine', f0: 170, f1: 48, start: t, dur: 0.26, gain: 0.6 * k });
      noise(c, { start: t, dur: 0.14, gain: 0.3 * k, filter: 'lowpass', f0: 1800, f1: 200 });
      break;
    }
    case 'waveClear': {
      [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(c, { type: 'triangle', f0: f, start: t + i * 0.085, dur: 0.22, gain: 0.26 * k }));
      tone(c, { type: 'sine', f0: 1046.5, start: t + 0.34, dur: 0.4, gain: 0.16 * k });
      break;
    }
    case 'waveBegin': {
      tone(c, { type: 'sine', f0: 262, f1: 330, start: t, dur: 0.2, gain: 0.16 * k });
      break;
    }
    case 'deny': {
      tone(c, { type: 'square', f0: 190, f1: 150, start: t, dur: 0.09, gain: 0.16 * k, filter: { type: 'lowpass', freq: 700 } });
      tone(c, { type: 'square', f0: 160, f1: 120, start: t + 0.11, dur: 0.11, gain: 0.16 * k, filter: { type: 'lowpass', freq: 700 } });
      break;
    }
    case 'defeat': {
      tone(c, { type: 'sawtooth', f0: 330, f1: 55, start: t, dur: 0.9, gain: 0.28 * k, filter: { type: 'lowpass', freq: 1200 } });
      noise(c, { start: t, dur: 0.5, gain: 0.16 * k, filter: 'lowpass', f0: 1500, f1: 120 });
      break;
    }
  }
}

/** 约 0.5 秒的白噪声缓冲，所有噪声音效共用（固定种子 LCG，不用 Math.random）。 */
export function makeNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const length = Math.floor(ctx.sampleRate * 0.5);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let seed = 0x1badf00d;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = (seed / 0x80000000) - 1;
  }
  return buffer;
}
