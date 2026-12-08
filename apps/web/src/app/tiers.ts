// 学生 AI 档位（契约 §6.1）：档位决定 flags 的学生 NN 位、学生模型槽里的模型与参数 student.nn_mix_permille。
// t1–t4 在模型训练出来之前回退脚本学生，界面必须写明“尚未训练”。
import { getTiers, tierHasModel, type Tier } from '../content';

export const AUTO_TIER = 'auto';
export const MIX_PARAM_KEY = 'student.nn_mix_permille';

export type TierResolution = {
  /** 选中的档位。 */
  tier: Tier;
  /** 是否实际开启学生 NN（有可用模型时才开）。 */
  nn: boolean;
  /** 实际装入的模型哈希；脚本学生为 null。 */
  modelHash: number | null;
  /** 实际写入的混合比例（只在 nn 时写入回放头 params 与配置哈希）。 */
  mixPermille: number;
  /** 档位界面标签，未训练时附“尚未训练”。 */
  label: string;
  /** 给玩家看的说明。 */
  note: string;
};

export type Recommendation = { tierId: string; mixPermille?: number; reason: string; source: 'offline' | 'server' };

export function findTier(tierId: string, tiers: Tier[] = getTiers()): Tier {
  return tiers.find((tier) => tier.id === tierId) ?? tiers[0];
}

/** 档位是否需要 NN（t0 等 studentModelHash 为 null 的档位是脚本学生）。 */
export function tierWantsNN(tier: Tier): boolean { return tier.studentModelHash !== null || tier.id !== 't0'; }

export function tierLabel(tier: Tier): string {
  if (!tierWantsNN(tier)) return `${tier.name}（脚本学生）`;
  return tierHasModel(tier) ? `${tier.name}（NN 学生）` : `${tier.name}（尚未训练，暂用脚本学生）`;
}

/** 解析档位；mixOverride 为推荐配方给出的混合比例（0..1000）。 */
export function resolveTier(tierId: string, mixOverride?: number, tiers: Tier[] = getTiers()): TierResolution {
  const tier = findTier(tierId, tiers);
  const trained = tierHasModel(tier);
  const mix = Number.isInteger(mixOverride) && (mixOverride as number) >= 0 && (mixOverride as number) <= 1000
    ? mixOverride as number : tier.mixPermille;
  if (!trained || tier.studentModelHash === null) {
    return { tier, nn: false, modelHash: null, mixPermille: 0, label: tierLabel(tier),
      note: tierWantsNN(tier) ? `${tier.name}尚未训练，本局学生使用脚本 AI。` : '学生使用脚本 AI。' };
  }
  return { tier, nn: true, modelHash: tier.studentModelHash, mixPermille: mix, label: tierLabel(tier),
    note: `学生使用训练出的 NN 策略（每次决策以 ${(mix / 10).toFixed(1)}% 概率用 NN，其余用脚本）。` };
}

/** 离线默认推荐：有训练好的“普通班”就推荐它，否则推荐脚本学生，并说明原因。 */
export function offlineRecommendation(tiers: Tier[] = getTiers()): Recommendation {
  for (const id of ['t2', 't1']) {
    const tier = tiers.find((entry) => entry.id === id);
    if (tier && tierHasModel(tier)) {
      return { tierId: id, source: 'offline', reason: `离线默认：推荐已训练的「${tier.name}」，强度适中、适合大多数玩家。联网后按你的对局表现推荐。` };
    }
  }
  const base = tiers.find((entry) => entry.id === 't0') ?? tiers[0];
  return { tierId: base.id, source: 'offline',
    reason: `离线默认：NN 学生尚未训练，推荐「${base.name}」（脚本学生）。联网后会按你的对局表现推荐。` };
}
