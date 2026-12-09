import { Container, Graphics, Text } from 'pixi.js';
import type { Snapshot } from '../types';
import { playSfx, initAudio, getMuted, getVolume, onAudioChange } from '../audio';
import { PATTERN_COLORS } from './warnings';

/**
 * 打击感层：击倒粒子、伤害飘字、连击计数、轻微震屏与音效触发。
 * 只读 snapshot.events 与 actors，不修改任何规则状态；动画以逻辑 tick 为时间基准，
 * 暂停时自然冻结。预分配粒子与飘字对象池，避免每帧分配。
 */
const EV_ATTACK_ACCEPTED = 1;
const EV_ATTACK_REJECTED = 2;
const EV_ATTACK_START = 4;
const EV_HIT = 7;
const EV_KNOCKDOWN = 8;
const EV_GAME_OVER = 11;
const EV_WAVE_CLEAR = 13;
const EV_WAVE_BEGIN = 15;

const MAX_PARTICLES = 220;
const MAX_FLOATERS = 14;
const COMBO_WINDOW_TICKS = 90;
const SHAKE_MS = 230;
const FONT = 'Microsoft YaHei, Arial, sans-serif';

type Floater = { text: Text; life: number; maxLife: number; vy: number; scale: number };

export class EffectsLayer extends Container {
  private readonly graphics = new Graphics();
  // 粒子用结构数组：x y vx vy life maxLife size color
  private readonly px = new Float32Array(MAX_PARTICLES);
  private readonly py = new Float32Array(MAX_PARTICLES);
  private readonly pvx = new Float32Array(MAX_PARTICLES);
  private readonly pvy = new Float32Array(MAX_PARTICLES);
  private readonly plife = new Float32Array(MAX_PARTICLES);
  private readonly pmax = new Float32Array(MAX_PARTICLES);
  private readonly psize = new Float32Array(MAX_PARTICLES);
  private readonly pcolor = new Uint32Array(MAX_PARTICLES);
  private particleCursor = 0;
  private liveParticles = 0;
  private readonly floaters: Floater[] = [];
  private readonly comboText = new Text({ text: '', style: { fontFamily: FONT, fontSize: 30, fill: 0xffe08a, fontWeight: '700', stroke: { color: 0x2a1a05, width: 4 } } });
  private combo = 0;
  private comboShownCount = 0;
  private lastKillTick = -100000;
  private comboPop = 0;
  private lastEventTick = -1;
  private lastTick = -1;
  private shakeAmp = 0;
  private shakeStart = 0;
  private reduced = false;
  // 音频状态提示：静音常驻小标，切换时弹出约 1.6 秒的提示（墙钟时间，暂停中也能看到）。
  private readonly muteBadge = new Text({ text: 'M 静音中', style: { fontFamily: FONT, fontSize: 13, fill: 0x9fb4c8, fontWeight: '600' } });
  private readonly audioToast = new Text({ text: '', style: { fontFamily: FONT, fontSize: 16, fill: 0xe8f1fa, fontWeight: '700', stroke: { color: 0x0b1020, width: 3 } } });
  private toastUntil = 0;
  private toastPending = false;
  /** 键鼠模式才在提示里写“M 键”；触屏没有 M 键，只写状态。 */
  keyHints = true;
  // 粒子画布是否需要重画：tick 未推进（暂停或高刷新率的空帧）时不重建 Graphics 指令。
  private particlesDirty = false;
  /** 当前震屏偏移（屏幕像素）；静止时严格为 0。 */
  shakeX = 0;
  shakeY = 0;

  constructor() {
    super();
    this.addChild(this.graphics);
    for (let i = 0; i < MAX_FLOATERS; i++) {
      const text = new Text({ text: '', style: { fontFamily: FONT, fontSize: 16, fill: 0xffffff, fontWeight: '700', stroke: { color: 0x0b1020, width: 3 } } });
      text.anchor.set(0.5);
      text.visible = false;
      this.addChild(text);
      this.floaters.push({ text, life: 0, maxLife: 1, vy: 0, scale: 1 });
    }
    this.comboText.anchor.set(1, 0);
    this.comboText.visible = false;
    this.addChild(this.comboText);
    this.muteBadge.anchor.set(1, 1);
    this.muteBadge.alpha = 0.7;
    this.muteBadge.visible = false;
    this.audioToast.anchor.set(0.5, 1);
    this.audioToast.visible = false;
    this.addChild(this.muteBadge, this.audioToast);
    initAudio();
    onAudioChange(() => { this.toastPending = true; });
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const query = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reduced = query.matches;
      const onChange = (event: MediaQueryListEvent) => { this.reduced = event.matches; };
      if (typeof query.addEventListener === 'function') query.addEventListener('change', onChange);
      else if (typeof query.addListener === 'function') query.addListener(onChange);
    }
  }

  /** 重开或 tick 回退时清空全部特效（含连击）。 */
  reset(): void {
    this.liveParticles = 0;
    this.plife.fill(0);
    for (const floater of this.floaters) { floater.life = 0; floater.text.visible = false; }
    this.graphics.clear();
    this.particlesDirty = false;
    this.combo = 0;
    this.comboShownCount = 0;
    this.lastKillTick = -100000;
    this.comboPop = 0;
    this.comboText.visible = false;
    this.lastEventTick = -1;
    this.lastTick = -1;
    this.shakeAmp = 0;
    this.shakeX = 0;
    this.shakeY = 0;
  }

  /** 每次 scene.draw 调用一次；now 为 performance.now() 毫秒（仅用于震屏衰减）。 */
  update(snapshot: Snapshot, fieldW: number, now: number): void {
    if (snapshot.tick < this.lastTick) this.reset();
    const dt = this.lastTick < 0 ? 0 : Math.min(6, snapshot.tick - this.lastTick);
    this.lastTick = snapshot.tick;

    const bossId = snapshot.actors.find((actor) => actor.faction === 1)?.id ?? 1;
    this.consumeEvents(snapshot, bossId, now);
    this.stepParticles(dt);
    this.stepFloaters(dt);
    this.updateCombo(snapshot.tick, fieldW, dt);
    this.updateShake(now);
    this.updateAudioHud(fieldW, snapshot.fieldH, now);
  }

  private updateAudioHud(fieldW: number, fieldH: number, now: number): void {
    const muted = getMuted();
    this.muteBadge.visible = muted;
    if (muted) this.muteBadge.position.set(fieldW - 24, fieldH - 20);
    if (this.toastPending) {
      this.toastPending = false;
      this.audioToast.text = muted ? `音效已关闭${this.keyHints ? '（M 键开启）' : ''}` : `音效已开启 · 音量 ${Math.round(getVolume() * 100)}%${this.keyHints ? '（M 键关闭）' : ''}`;
      this.toastUntil = now + 1600;
    }
    const remaining = this.toastUntil - now;
    this.audioToast.visible = remaining > 0;
    if (remaining > 0) {
      this.audioToast.position.set(fieldW / 2, fieldH - 56);
      this.audioToast.alpha = Math.min(1, remaining / 400);
    }
  }

  private consumeEvents(snapshot: Snapshot, bossId: number, now: number): void {
    let studentHits = 0, kills = 0, hitPattern = 0, koPattern = 0;
    let maxEventTick = this.lastEventTick;
    for (const event of snapshot.events) {
      // 暂停时 scene.draw 仍每帧收到同一批事件；逻辑 tick 单调，借此去重。
      if (event.tick <= this.lastEventTick) continue;
      if (event.tick > maxEventTick) maxEventTick = event.tick;
      switch (event.type) {
        case EV_ATTACK_ACCEPTED:
          playSfx('cast', { pattern: event.pattern });
          break;
        case EV_ATTACK_START:
          playSfx('release', { pattern: event.pattern });
          break;
        case EV_ATTACK_REJECTED:
          playSfx('deny');
          break;
        case EV_HIT:
          if (event.target === bossId) {
            this.burst(event.x, event.y, 0xff7a5c, this.reduced ? 0 : 9, 2.6, 22);
            this.floater(event.x, event.y - 24, `-${Math.max(1, event.amount)}`, 0xff8a6e, 22, 1.25);
            this.shake(5, now);
            playSfx('bossHit');
          } else {
            studentHits++;
            hitPattern = event.pattern;
            this.burst(event.x, event.y, PATTERN_COLORS[event.pattern] ?? 0xffe0b4, this.reduced ? 0 : 4, 2, 14);
            this.floater(event.x, event.y - 16, `-${Math.max(1, event.amount)}`, 0xffe3b0, 26, 1);
          }
          break;
        case EV_KNOCKDOWN:
          if (event.target === bossId) break;
          kills++;
          koPattern = event.pattern;
          this.registerKill(event.tick);
          this.burst(event.x, event.y, PATTERN_COLORS[event.pattern] ?? 0xffe0b4, this.reduced ? 4 : 16, 4.2, 38);
          this.burst(event.x, event.y, 0xffffff, this.reduced ? 0 : 6, 2.4, 26);
          this.floater(event.x, event.y - 30, this.combo >= 2 ? `击倒 x${this.combo}` : '击倒', 0xffd86b, 34, 1.3);
          this.shake(this.combo >= 4 ? 3 : 2, now);
          break;
        case EV_WAVE_CLEAR:
          this.burst(event.x, event.y, 0xffe28a, this.reduced ? 0 : 28, 5.5, 46);
          this.floater(event.x, event.y - 50, '清波！', 0xfff0a8, 60, 1.7);
          this.shake(3, now);
          playSfx('waveClear');
          break;
        case EV_WAVE_BEGIN:
          playSfx('waveBegin');
          break;
        case EV_GAME_OVER:
          playSfx('defeat');
          break;
        default:
          break;
      }
    }
    this.lastEventTick = maxEventTick;
    // 同帧多个命中/击倒合并成一次发声，避免爆音（playSfx 内另有限流）。
    if (kills > 0) playSfx('ko', { pattern: koPattern, combo: this.combo, intensity: Math.min(1, 0.7 + kills * 0.1) });
    else if (studentHits > 0) playSfx('hit', { pattern: hitPattern, intensity: Math.min(1, 0.6 + studentHits * 0.1) });
  }

  private registerKill(tick: number): void {
    this.combo = tick - this.lastKillTick <= COMBO_WINDOW_TICKS ? this.combo + 1 : 1;
    this.lastKillTick = tick;
  }

  private shake(amplitude: number, now: number): void {
    if (this.reduced) return;
    // 取较大者，避免连续小震覆盖大震。
    const remaining = this.shakeAmp * Math.max(0, 1 - (now - this.shakeStart) / SHAKE_MS);
    if (amplitude >= remaining) { this.shakeAmp = amplitude; this.shakeStart = now; }
  }

  private updateShake(now: number): void {
    const progress = (now - this.shakeStart) / SHAKE_MS;
    if (this.reduced || this.shakeAmp <= 0 || progress >= 1) {
      this.shakeAmp = 0; this.shakeX = 0; this.shakeY = 0;
      return;
    }
    const amp = this.shakeAmp * (1 - progress);
    this.shakeX = Math.sin(now * 0.13) * amp;
    this.shakeY = Math.cos(now * 0.17) * amp;
  }

  private burst(x: number, y: number, color: number, count: number, speed: number, life: number): void {
    if (count > 0) this.particlesDirty = true;
    for (let n = 0; n < count; n++) {
      const i = this.particleCursor;
      this.particleCursor = (this.particleCursor + 1) % MAX_PARTICLES;
      if (this.plife[i] <= 0) this.liveParticles++;
      const angle = Math.random() * Math.PI * 2;
      const v = speed * (0.35 + Math.random() * 0.65);
      this.px[i] = x; this.py[i] = y;
      this.pvx[i] = Math.cos(angle) * v; this.pvy[i] = Math.sin(angle) * v;
      this.pmax[i] = this.plife[i] = life * (0.7 + Math.random() * 0.3);
      this.psize[i] = 1.6 + Math.random() * 2;
      this.pcolor[i] = color;
    }
  }

  private stepParticles(dt: number): void {
    const g = this.graphics;
    if (dt === 0 && !this.particlesDirty) return;
    this.particlesDirty = false;
    g.clear();
    let live = 0;
    for (let i = 0; i < MAX_PARTICLES; i++) {
      if (this.plife[i] <= 0) continue;
      if (dt > 0) {
        this.plife[i] -= dt;
        if (this.plife[i] <= 0) continue;
        const drag = Math.pow(0.94, dt);
        this.px[i] += this.pvx[i] * dt;
        this.py[i] += this.pvy[i] * dt;
        this.pvx[i] *= drag; this.pvy[i] *= drag;
      }
      live++;
      const fade = this.plife[i] / this.pmax[i];
      g.circle(this.px[i], this.py[i], this.psize[i] * (0.4 + 0.6 * fade)).fill({ color: this.pcolor[i], alpha: Math.min(1, fade * 1.4) });
    }
    this.liveParticles = live;
  }

  private floater(x: number, y: number, label: string, color: number, life: number, scale: number): void {
    // 取空闲项；全部占用时复用最老的一个。
    let slot = this.floaters[0];
    for (const candidate of this.floaters) {
      if (candidate.life <= 0) { slot = candidate; break; }
      if (candidate.life < slot.life) slot = candidate;
    }
    slot.text.text = label;
    slot.text.style.fill = color;
    slot.text.position.set(x, y);
    slot.text.visible = true;
    slot.text.alpha = 1;
    slot.life = slot.maxLife = this.reduced ? Math.min(life, 30) : life;
    slot.vy = this.reduced ? 0 : -0.7;
    slot.scale = scale;
    slot.text.scale.set(scale);
  }

  private stepFloaters(dt: number): void {
    for (const floater of this.floaters) {
      if (floater.life <= 0) continue;
      floater.life -= dt;
      if (floater.life <= 0) { floater.text.visible = false; continue; }
      floater.text.y += floater.vy * dt;
      const fraction = floater.life / floater.maxLife;
      floater.text.alpha = Math.min(1, fraction * 2.5);
    }
  }

  private updateCombo(tick: number, fieldW: number, dt: number): void {
    const age = tick - this.lastKillTick;
    const active = this.combo >= 2 && age <= COMBO_WINDOW_TICKS;
    if (!active) {
      if (age > COMBO_WINDOW_TICKS) this.combo = 0;
      this.comboText.visible = false;
      this.comboShownCount = 0;
      return;
    }
    if (this.comboShownCount !== this.combo) {
      this.comboShownCount = this.combo;
      this.comboText.text = `连击 x${this.combo}`;
      this.comboPop = this.reduced ? 0 : 10;
    }
    this.comboPop = Math.max(0, this.comboPop - dt);
    this.comboText.visible = true;
    this.comboText.position.set(fieldW - 40, 74);
    this.comboText.scale.set(1 + this.comboPop * 0.035);
    this.comboText.alpha = Math.min(1, (COMBO_WINDOW_TICKS - age) / 30);
  }
}
