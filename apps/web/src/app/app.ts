// 网页应用层：模式选择、学生档位与推荐、会话生命周期、回放留存。
// main.ts 只在非 baseline 时创建它；?baseline=1 完全不经过这里。
import type { CoreInstance } from '../wasm/ext';
import { createCoreInstance } from '../wasm/ext';
import type { Snapshot, TickInput } from '../types';
import { getPatch, getTiers, type Tier } from '../content';
import { MODE_DEFINITIONS, type GameMode } from './modes';
import { GameSession, type PerkOfferView, type RunEnd, type SessionOptions } from './session';
import { AUTO_TIER, offlineRecommendation, resolveTier, tierLabel, type Recommendation, type TierResolution } from './tiers';
import { isOnline } from './online';

const TIER_STORAGE_KEY = 'ustc-danmaku.studentTier';

function readStorage(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function writeStorage(key: string, value: string): void {
  try { window.localStorage.setItem(key, value); } catch { /* 隐私模式等：只在本次会话内生效 */ }
}

export type TierView = { id: string; name: string; label: string; trained: boolean; script: boolean; mixPermille: number };
/** 写入“系统推荐”的值；source 缺省视为服务器推荐。 */
export type RecommendationInput = { tier: string; mix?: number; reason: string; source?: 'server' | 'local' };

export class GameApp {
  private session: GameSession | null = null;
  private tierChoice: string;
  private recommendationValue: Recommendation | null = null;
  private lastEnd: RunEnd | null = null;
  private readonly runListeners = new Set<(end: RunEnd) => void>();
  private seedOverride: { lo: number; hi: number } | undefined;

  constructor(readonly instance: CoreInstance, options: { seedOverride?: { lo: number; hi: number } } = {}) {
    this.tierChoice = readStorage(TIER_STORAGE_KEY) ?? AUTO_TIER;
    this.seedOverride = options.seedOverride;
  }

  isOnline(): boolean { return isOnline(); }
  get currentSession(): GameSession | null { return this.session; }
  get lastRun(): RunEnd | null { return this.lastEnd; }

  /**
   * 选择下一局的模式（会话在下一次 resetRound 时创建）。extra 覆盖种子、学生数、档位等（值为 undefined 的项视为未给出）；
   * 给出 tierId 而未给 mixPermille 时不沿用“系统推荐”的混合比例（那是另一个档位的配方）。
   */
  selectMode(mode: GameMode, extra: Partial<SessionOptions> = {}): void {
    this.session?.finish('abandon');
    const given = Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined)) as Partial<SessionOptions>;
    const tier = this.effectiveTierChoice(mode);
    const mixPermille = given.tierId !== undefined && given.tierId !== tier.tierId ? undefined : tier.mixPermille;
    // QA 的 ?seed= 只覆盖“每局随机种子”的模式；每日一考必须是当日全服同一种子，对决/图鉴的种子由调用方给出。
    const qaSeed = MODE_DEFINITIONS[mode].seed === 'random' ? this.seedOverride : undefined;
    this.session = new GameSession(this.instance, {
      mode, tierId: tier.tierId, mixPermille, seed: given.seed ?? qaSeed, ...given,
    });
    this.session.onRunEnd((end) => {
      this.lastEnd = end;
      for (const listener of this.runListeners) {
        try { listener(end); } catch (error) { console.error('对局结束监听器出错', error); }
      }
    });
  }

  get mode(): GameMode | null { return this.session?.mode ?? null; }

  /** 用当前会话开新一局；失败时抛错且原对局保持。 */
  resetRound(windowField: { width: number; height: number }): Snapshot {
    if (!this.session) this.selectMode('standard');
    return this.session!.reset(windowField);
  }

  step(input: TickInput): void { this.session?.advance(input); }

  /** 本局结束（Boss 倒下）。 */
  endRound(outcome: 'dead' | 'abandon'): RunEnd | null { return this.session?.finish(outcome) ?? null; }

  perkOffer(tick: number): PerkOfferView | null {
    const session = this.session;
    if (!session?.config) return null;
    return session.perkOffer(tick);
  }
  choosePerk(slot: number): boolean { return this.session?.choosePerk(slot) ?? false; }

  /** 对局结束（死亡或弃局）时得到回放：W2 用它上传。 */
  onRunEnd(listener: (end: RunEnd) => void): () => void {
    this.runListeners.add(listener);
    return () => { this.runListeners.delete(listener); };
  }

  // ---- 学生档位 ----
  tiers(): TierView[] {
    return getTiers().map((tier: Tier) => {
      const resolved = resolveTier(tier.id);
      return { id: tier.id, name: tier.name, label: tierLabel(tier), trained: resolved.nn,
        script: tier.studentModelHash === null && tier.id === 't0', mixPermille: tier.mixPermille };
    });
  }
  getTierChoice(): string {
    // 本机存的可能是旧档位表里的 id（或被手改）：不在当前档位表里时按“系统推荐”处理，界面下拉框也不会出现空选项。
    return this.tierChoice === AUTO_TIER || getTiers().some((tier) => tier.id === this.tierChoice) ? this.tierChoice : AUTO_TIER;
  }
  setTierChoice(choice: string): void {
    this.tierChoice = choice === AUTO_TIER || getTiers().some((tier) => tier.id === choice) ? choice : AUTO_TIER;
    writeStorage(TIER_STORAGE_KEY, this.tierChoice);
  }
  recommendation(): Recommendation { return this.recommendationValue ?? offlineRecommendation(); }
  /** 写入“系统推荐”：W2 的服务器推荐 { tier, mix, reason }，或 W4 的本地估计（source: 'local'）；null 恢复离线默认。 */
  setRecommendation(value: RecommendationInput | null): void {
    this.recommendationValue = value
      ? { tierId: value.tier, mixPermille: value.mix, reason: value.reason, source: value.source ?? 'server' } : null;
  }

  /** 某模式下一局实际使用的档位与混合比例。 */
  effectiveTierChoice(mode: GameMode): { tierId: string; mixPermille?: number; auto: boolean } {
    const def = MODE_DEFINITIONS[mode];
    if (def.tier === 'none') return { tierId: 't0', auto: false };
    // 每日一考：离线时固定 t0（联网后由服务器 meta.daily 声明，W2 经 selectMode 的 extra 传入）。
    if (def.tier === 'fixed' || def.tier === 'given') return { tierId: 't0', auto: false };
    const choice = this.getTierChoice();
    if (choice === AUTO_TIER) {
      const rec = this.recommendation();
      return { tierId: rec.tierId, mixPermille: rec.mixPermille, auto: true };
    }
    return { tierId: choice, auto: false };
  }
  resolvedTier(mode: GameMode): TierResolution {
    const choice = this.effectiveTierChoice(mode);
    return resolveTier(choice.tierId, choice.mixPermille);
  }
  patchInfo(): { version: number; name: string; notes: string; paramCount: number } {
    const patch = getPatch();
    return { version: patch.version, name: patch.name, notes: patch.notes, paramCount: patch.params.length };
  }

  /** 额外独立核心实例（对决 AI 对手、图鉴、幽灵回放用）。调用方负责 dispose。 */
  createExtraInstance(): Promise<CoreInstance> { return createCoreInstance(); }
}
