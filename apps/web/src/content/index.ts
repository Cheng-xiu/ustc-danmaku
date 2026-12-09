// 构建时嵌入单文件 HTML 的内容（契约 §6.2）：平衡补丁、学生 AI 档位表、UDNN1 模型。
// 加载代码归 W1；文件内容（patch.json、tiers.json、models/*.udnn → models/embedded.json）由训练/平衡任务替换。
// 联网时以服务器下发的补丁与档位为准（W2 经 setOnlineContent 覆盖）；离线时使用这里的内嵌内容。
import patchJson from './patch.json';
import tiersJson from './tiers.json';
import embeddedJson from './models/embedded.json';
import { base64ToBytes } from '../../../../packages/shared/replay.mjs';

export type ParamAssignment = [key: string | number, value: number];
export type Patch = { version: number; name: string; notes: string; params: ParamAssignment[] };
export type Tier = { id: string; name: string; studentModelHash: number | null; mixPermille: number };
export type EmbeddedModel = { file: string; role: 0 | 1; bytes: number; hash: number };

/** 固定档位 id（契约 §6.1）。 */
export const TIER_IDS = ['t0', 't1', 't2', 't3', 't4'] as const;

const isU32 = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffff_ffff;

/** FNV-1a 32 位（与核心 ai_model_hash 同一算法）。 */
export function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 校验补丁格式；非法抛错。version 6 = 无补丁（cfg6），补丁号从 7 起。 */
export function validatePatch(value: unknown): Patch {
  const p = value as Partial<Patch> | null;
  if (!p || typeof p !== 'object') throw new Error('补丁不是对象');
  if (!Number.isInteger(p.version) || (p.version as number) < 6) throw new Error(`补丁 version 非法：${String(p.version)}`);
  if (!Array.isArray(p.params) || !p.params.every((entry) => Array.isArray(entry) && entry.length === 2
    && (typeof entry[0] === 'string' || Number.isInteger(entry[0])) && typeof entry[1] === 'number' && Number.isFinite(entry[1])))
    throw new Error('补丁 params 必须是 [[键, 值]…]');
  if ((p.version as number) === 6 && p.params.length > 0) throw new Error('version 6 表示无补丁，params 必须为空');
  return { version: p.version as number, name: String(p.name ?? ''), notes: String(p.notes ?? ''),
    params: p.params.map(([key, val]) => [key, val] as ParamAssignment) };
}

/** 校验档位表；非法抛错。 */
export function validateTiers(value: unknown): Tier[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('档位表必须是非空数组');
  return value.map((entry, index) => {
    const t = entry as Partial<Tier> | null;
    if (!t || typeof t.id !== 'string' || !t.id || typeof t.name !== 'string') throw new Error(`档位 ${index} 缺 id/name`);
    if (t.studentModelHash !== null && !isU32(t.studentModelHash)) throw new Error(`档位 ${t.id} 的 studentModelHash 非法`);
    if (!Number.isInteger(t.mixPermille) || (t.mixPermille as number) < 0 || (t.mixPermille as number) > 1000)
      throw new Error(`档位 ${t.id} 的 mixPermille 非法`);
    return { id: t.id, name: t.name, studentModelHash: t.studentModelHash ?? null, mixPermille: t.mixPermille as number };
  });
}

type EmbeddedFile = { format: string; models: Array<EmbeddedModel & { base64: string }> };
const embedded = embeddedJson as unknown as EmbeddedFile;

export const embeddedPatch: Patch = validatePatch(patchJson);
export const embeddedTiers: Tier[] = validateTiers(tiersJson);

/** 内嵌模型清单（不含字节）。 */
export function embeddedModels(): EmbeddedModel[] {
  return (embedded.models ?? []).map(({ file, role, bytes, hash }) => ({ file, role, bytes, hash }));
}

const modelCache = new Map<number, Uint8Array | null>();
/** 按 FNV-1a 哈希取内嵌模型字节（拷贝）；没有或字节与哈希不符时返回 null。 */
export function embeddedModelBytes(hash: number): Uint8Array | null {
  if (!modelCache.has(hash)) {
    const entry = (embedded.models ?? []).find((model) => model.hash === hash);
    let bytes: Uint8Array | null = null;
    if (entry) {
      const decoded = base64ToBytes(entry.base64);
      bytes = decoded.length === entry.bytes && fnv1a(decoded) === hash ? decoded : null;
    }
    modelCache.set(hash, bytes);
  }
  const cached = modelCache.get(hash);
  return cached ? cached.slice() : null;
}

// ---- 运行期生效内容：默认是内嵌内容，联网后由 W2 覆盖 ----

let activePatch: Patch = embeddedPatch;
let activeTiers: Tier[] = embeddedTiers;
let activeSource: 'embedded' | 'server' = 'embedded';
let modelFetcher: ((hash: number) => Uint8Array | null) | null = null;

export function getPatch(): Patch { return activePatch; }
export function getTiers(): Tier[] { return activeTiers; }
export function contentSource(): 'embedded' | 'server' { return activeSource; }

/** W2 使用：联网时以服务器下发的补丁、档位与模型为准（排行榜模式必须与服务器一致）。传 null 恢复内嵌内容。 */
export function setOnlineContent(content: { patch: unknown; tiers: unknown; models?: (hash: number) => Uint8Array | null } | null): void {
  if (!content) {
    activePatch = embeddedPatch; activeTiers = embeddedTiers; activeSource = 'embedded'; modelFetcher = null;
    return;
  }
  activePatch = validatePatch(content.patch);
  activeTiers = validateTiers(content.tiers);
  modelFetcher = content.models ?? null;
  activeSource = 'server';
}

/** 取模型字节：先服务器提供者，再内嵌。 */
export function modelBytes(hash: number): Uint8Array | null {
  const online = modelFetcher?.(hash) ?? null;
  if (online && fnv1a(online) === hash) return online.slice();
  return embeddedModelBytes(hash);
}

/** 内嵌 Boss 模型的玩家可读名：“训练的 AI 教授（阶段一，第 N 次更新）”；N 取自文件名末尾的更新次数（如 boss-b1_07630.udnn）。 */
export function bossModelTitle(model: EmbeddedModel): string {
  const match = /(?:^|[-_])b(\d+)[-_](\d+)\.udnn$/i.exec(model.file);
  return match ? `训练的 AI 教授（阶段${['', '一', '二', '三'][Number(match[1])] ?? match[1]}，第 ${Number(match[2])} 次更新）` : '训练的 AI 教授';
}

/** 档位是否已有可用模型（t0 恒为脚本，返回 false）。 */
export function tierHasModel(tier: Tier): boolean {
  return tier.studentModelHash !== null && modelBytes(tier.studentModelHash) !== null;
}
