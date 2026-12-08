// 一局对局的会话：按模式构造配置、录制回放、公开强化选择（契约 §3.2、§5、§6）。
// 规则全部在 C 核心里；这里只决定“喂给核心什么输入”，并按“先规范化、再步进、再写入”录制。
import type { CoreInstance, ExtState } from '../wasm/ext';
import { MODEL_SLOT_STUDENT, PERK_EMPTY } from '../wasm/ext';
import type { Snapshot, TickInput } from '../types';
import { FLAG_STUDENT_NN, FLAG_PERKS } from '../../../../packages/shared/modes.mjs';
import {
  ReplayRecorder, encodeReplay, normalizeInput, type InputRecord, type Replay,
} from '../../../../packages/shared/replay.mjs';
import { getPatch, modelBytes, type Patch, type ParamAssignment } from '../content';
import { CLASSIC_SEED, MODE_DEFINITIONS, modeField, offlineDailySeed, randomSeed, type GameMode, type ModeDefinition } from './modes';
import { MIX_PARAM_KEY, resolveTier, type TierResolution } from './tiers';

/** 12 个强化的中文名（契约 §3.4，id 顺序冻结）。 */
export const PERK_NAMES = ['加课', '扩招', '教学评估优秀', '提前点名', '桃李满园', '调课', '深挖', '加时', '快弹', '教授步伐', '铁饭碗', '挂科返点'] as const;
export const PERK_KEYS = ['energy_regen', 'energy_max', 'boss_heal', 'quick_windup', 'ring_density', 'course_tight',
  'mine_wave', 'shower_wave', 'bullet_speed', 'boss_speed', 'boss_invuln', 'kill_refund'] as const;

export type SessionOptions = {
  mode: GameMode;
  /** 学生档位 id（none 档位的模式忽略）。 */
  tierId?: string;
  /** 推荐配方给出的混合比例覆盖。 */
  mixPermille?: number;
  /** 种子覆盖（对决/图鉴/每日一考由服务器给出；QA 可用 ?seed=）。 */
  seed?: { lo: number; hi: number };
  /** 学生数覆盖（每日一考由服务器声明）。 */
  students?: number;
  /** 补丁覆盖（默认取当前生效补丁）。 */
  patch?: Patch;
  /** Boss 由谁驱动：玩家输入，或核心内置 Boss AI（图鉴/人机对决的对手实例）。 */
  boss?: 'player' | { ai: 0 | 1 };
};

export type PerkOfferView = { open: boolean; options: Array<{ slot: number; id: number; key: string; name: string; level: number }>; remainingTicks: number; pending: number };

export type RunEnd = { replay: Replay; bytes: Uint8Array; summary: { tick: number; status: number; kills: number; gpaHundredths: number }; mode: GameMode };

/** 弃局至少要这么多 tick（1 秒）才产出回放；更短的弃局（含 0 tick）既不留存也不上传。死亡局不受此限。 */
export const MIN_ABANDON_TICKS = 60;

export type SessionConfig = {
  mode: GameMode; definition: ModeDefinition; seed: { lo: number; hi: number }; students: number;
  field: { width: number; height: number }; flags: number; patchVersion: number; patchName: string;
  params: ParamAssignment[]; headerParams: ParamAssignment[]; tier: TierResolution | null;
  configHash: number; studentModelHash: number; bossModelHash: number;
};

export class GameSession {
  readonly definition: ModeDefinition;
  private recorder: ReplayRecorder | null = null;
  private current: SessionConfig | null = null;
  private finished: RunEnd | null = null;
  private pendingPerk = 0;
  private pendingReinforce = 0;
  private stateCache: { tick: number; state: ExtState } | null = null;
  private readonly endListeners = new Set<(end: RunEnd) => void>();

  constructor(readonly instance: CoreInstance, readonly options: SessionOptions) {
    this.definition = MODE_DEFINITIONS[options.mode];
    if (!this.definition) throw new Error(`未知模式：${String(options.mode)}`);
  }

  get mode(): GameMode { return this.options.mode; }
  get config(): SessionConfig | null { return this.current; }
  get lastRun(): RunEnd | null { return this.finished; }
  get ticksRecorded(): number { return this.recorder?.ticks ?? 0; }

  onRunEnd(listener: (end: RunEnd) => void): () => void {
    this.endListeners.add(listener);
    return () => { this.endListeners.delete(listener); };
  }

  private seedFor(): { lo: number; hi: number } {
    if (this.options.seed) return { lo: this.options.seed.lo >>> 0, hi: this.options.seed.hi >>> 0 };
    switch (this.definition.seed) {
      case 'classic': return { ...CLASSIC_SEED };
      case 'daily': { const daily = offlineDailySeed(); return { lo: daily.lo, hi: daily.hi }; }
      default: return randomSeed();
    }
  }

  /**
   * 开新一局。顺序（契约 §3.2）：装/清学生模型 → 待用设置（flags → 补丁号 → 补丁参数 → 档位参数）→
   * reset_sized（核心内部先写参数、再缩放场地）→ 读 reset 后的扩展状态建录制器。
   * 核心拒绝时抛错，原对局保持可用（录制也保持）。
   */
  reset(windowField: { width: number; height: number }): Snapshot {
    const { client, ext } = this.instance;
    const def = this.definition;
    const seed = this.seedFor();
    const students = this.options.students ?? def.students;
    const field = modeField(def, windowField);
    const patch = def.usePatch ? (this.options.patch ?? getPatch()) : null;
    const tier = def.tier === 'none' ? null : resolveTier(this.options.tierId ?? 't0', this.options.mixPermille);
    let flags = def.flags;
    const headerParams: ParamAssignment[] = [];
    // 模型槽是实例级全局状态，正在进行的旧局每 tick 都会读它。开局失败时必须把槽恢复原样，
    // 否则旧局（暂停后继续）会换着模型跑下去，与它录下的回放不再一致。
    const previousStudentHash = ext.modelHash(MODEL_SLOT_STUDENT);
    const restoreStudentSlot = () => {
      if (ext.modelHash(MODEL_SLOT_STUDENT) === previousStudentHash) return;
      const bytes = previousStudentHash ? modelBytes(previousStudentHash) : null;
      if (bytes) ext.loadModel(MODEL_SLOT_STUDENT, bytes);
      else ext.clearModel(MODEL_SLOT_STUDENT);
    };
    try {
      if (tier?.nn && tier.modelHash !== null) {
        const bytes = modelBytes(tier.modelHash);
        if (!bytes) throw new Error(`缺少学生模型 ${tier.modelHash}`);
        const loaded = ext.loadModel(MODEL_SLOT_STUDENT, bytes);
        if (loaded !== tier.modelHash) throw new Error(`学生模型哈希不符：期望 ${tier.modelHash}，核心 ${loaded}`);
        flags |= FLAG_STUDENT_NN;
        headerParams.push([MIX_PARAM_KEY, tier.mixPermille]);
      } else {
        // 脚本学生：清空学生槽，回放头部记录的学生模型哈希为 0。
        ext.clearModel(MODEL_SLOT_STUDENT);
      }
    } catch (error) {
      restoreStudentSlot();
      throw error;
    }
    const patchParams = patch?.params ?? [];
    const extraParams = def.extraParams as ParamAssignment[];
    const patchVersion = patch && patch.version >= 7 ? patch.version : 0;
    // 换局前记下旧局结局（reset 会覆盖世界）；只在新局成功后才把旧局记为弃局。
    const previous = this.recorder && !this.finished ? ext.summary() : null;
    let snapshot: Snapshot;
    try {
      // 经典模式与新手引导（无补丁、无扩展）只清待用设置，等价于 cfg6 默认。
      if (flags === 0 && patchVersion === 0 && patchParams.length === 0 && extraParams.length === 0 && headerParams.length === 0) ext.clearSetup();
      else ext.applySetup({ flags, patchVersion, params: [...patchParams, ...extraParams, ...headerParams] });
      snapshot = client.reset(seed.lo, seed.hi, students, field.width, field.height);
    } catch (error) {
      restoreStudentSlot();
      throw error;
    }
    if (previous && this.recorder && this.recorder.ticks >= MIN_ABANDON_TICKS) this.emitEnd(this.recorder, previous, 'abandon');

    const state = ext.state();
    // 额外参数（extraParams）不在补丁里，与档位参数一样写进回放头部，服务器才能复算。
    const allHeaderParams = [...extraParams, ...headerParams];
    this.current = {
      mode: this.mode, definition: def, seed, students, field: { ...field }, flags, patchVersion: patch?.version ?? 6,
      patchName: patch?.name ?? 'cfg6 默认规则', params: [...patchParams], headerParams: allHeaderParams, tier,
      configHash: state.configHash, studentModelHash: state.studentModelHash, bossModelHash: state.bossModelHash,
    };
    this.recorder = new ReplayRecorder({
      mode: this.mode, seedLo: seed.lo, seedHi: seed.hi, students, fieldW: field.width, fieldH: field.height,
      flags, patchVersion: patch?.version ?? 6, configHash: state.configHash,
      studentModelHash: state.studentModelHash, bossModelHash: state.bossModelHash,
      ...(allHeaderParams.length ? { params: allHeaderParams } : {}),
    });
    this.finished = null;
    this.pendingPerk = 0;
    this.pendingReinforce = 0;
    this.stateCache = null;
    return snapshot;
  }

  /** 玩家驱动的一个 tick：先规范化、再用规范化记录步进、成功后写入回放。返回 1 = 已推进。 */
  step(input: TickInput): number {
    const recorder = this.requireRecorder();
    const record: InputRecord = normalizeInput({
      moveX: input.moveX, moveY: input.moveY, aimX: input.aimX ?? 0, aimY: input.aimY ?? 0,
      attacks: input.attacks, aimValid: input.aimValid === true,
      perkChoice: this.pendingPerk, reinforceAdd: this.pendingReinforce,
    });
    const advanced = this.instance.ext.stepRecord(record);
    if (advanced === 1) {
      recorder.push(record);
      this.pendingPerk = 0;
      this.pendingReinforce = 0;
    } else if (advanced !== 0) throw new Error('step 返回值非法');
    else if (this.instance.ext.summary().status === 0) throw new Error('运行中的核心拒绝 step（非法输入或实验截断）');
    return advanced;
  }

  /** Boss AI 驱动的一个 tick（图鉴 / 人机对决对手实例）；用核心给出的最后一条输入记录录回放。 */
  stepAi(kind: 0 | 1): number {
    const recorder = this.requireRecorder();
    const { ext } = this.instance;
    ext.input(this.pendingPerk, this.pendingReinforce);
    const advanced = ext.stepAi(kind);
    if (advanced === 1) {
      recorder.recordBytes(ext.lastInput());
      this.pendingPerk = 0;
      this.pendingReinforce = 0;
    }
    return advanced;
  }

  /** 按会话的 Boss 驱动方式推进（玩家输入在 AI 驱动时被忽略）。 */
  advance(input: TickInput): number {
    const boss = this.options.boss ?? 'player';
    return boss === 'player' ? this.step(input) : this.stepAi(boss.ai);
  }

  /** 当前扩展状态（同一 tick 内缓存）。 */
  extState(tick: number): ExtState {
    if (!this.stateCache || this.stateCache.tick !== tick) this.stateCache = { tick, state: this.instance.ext.state() };
    return this.stateCache.state;
  }

  /** 当前公开的强化（契约 §4.3 字 8–11、18–30）。 */
  perkOffer(tick: number): PerkOfferView {
    const state = this.extState(tick);
    const options = state.perkOffer.open ? state.perkOffer.ids
      .map((id, slot) => ({ slot, id }))
      .filter(({ id }) => id !== PERK_EMPTY && id >= 0 && id < PERK_NAMES.length)
      .map(({ slot, id }) => ({ slot, id, key: PERK_KEYS[id], name: PERK_NAMES[id], level: state.perkLevels[id] ?? 0 })) : [];
    return { open: state.perkOffer.open && options.length > 0, options, remainingTicks: state.perkOffer.remainingTicks, pending: this.pendingPerk };
  }

  /** 选择当前公开的第 slot 项（0..2）：下一 tick 经 demo_ext_input 进入世界并录入回放。 */
  choosePerk(slot: number): boolean {
    if (!this.current || (this.current.flags & FLAG_PERKS) === 0 || !Number.isInteger(slot) || slot < 0 || slot > 2) return false;
    const offer = this.perkOffer(this.instance.ext.summary().tick);
    if (!offer.open || !offer.options.some((option) => option.slot === slot)) return false;
    this.pendingPerk = slot + 1;
    return true;
  }

  /** 对决：下一 tick 入队的增援数（0..8，累加后夹紧）。 */
  addReinforce(count: number): void {
    if (!Number.isInteger(count) || count <= 0) return;
    this.pendingReinforce = Math.min(8, this.pendingReinforce + count);
  }

  /**
   * 结束本局并产出回放（同一局只产出一次）。死亡时由主循环调用；弃局在换局/回菜单/关页时调用。
   * 短于 MIN_ABANDON_TICKS（含 0 tick）的弃局不产出回放、不通知监听器（刚开局就退出不算一局）。
   */
  finish(outcome: 'dead' | 'abandon'): RunEnd | null {
    if (this.finished) return this.finished;
    if (!this.recorder) return null;
    if (outcome === 'abandon' && this.recorder.ticks < MIN_ABANDON_TICKS) { this.recorder = null; return null; }
    return this.emitEnd(this.recorder, this.instance.ext.summary(), outcome);
  }

  private emitEnd(recorder: ReplayRecorder, summary: { tick: number; status: number; kills: number; gpaHundredths: number }, outcome: 'dead' | 'abandon'): RunEnd {
    const replay = recorder.finish({ endStatus: summary.status, clientKills: summary.kills, outcome });
    const end: RunEnd = { replay, bytes: encodeReplay(replay), mode: this.mode,
      summary: { tick: summary.tick, status: summary.status, kills: summary.kills, gpaHundredths: summary.gpaHundredths } };
    this.finished = end;
    if (recorder === this.recorder) this.recorder = null;
    for (const listener of this.endListeners) {
      try { listener(end); } catch (error) { console.error('回放监听器出错', error); }
    }
    return end;
  }

  private requireRecorder(): ReplayRecorder {
    if (!this.recorder) throw new Error('会话尚未开局或已结束');
    return this.recorder;
  }
}
