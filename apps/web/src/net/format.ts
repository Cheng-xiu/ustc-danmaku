// 联网界面的中文格式化：补丁名“教学改革第 N 版”、GPA、用时、拒绝原因等。

/** 补丁版本号从 7 起：v7 = 教学改革第 1 版；v6 = 配置 v6 默认规则（无补丁）。 */
export function patchTitle(version: number): string {
  if (!Number.isInteger(version) || version < 7) return '配置 v6 默认规则';
  return `教学改革第 ${version - 6} 版`;
}

/** 带版本号的补丁短名，例如“教学改革第 1 版（v7）”。 */
export function patchLabel(version: number): string {
  return version >= 7 ? `${patchTitle(version)}（v${version}）` : patchTitle(version);
}

export function formatGpa(hundredths: number): string {
  return (Math.max(0, hundredths) / 100).toFixed(2);
}

/** tick（60 Hz）→ mm:ss。 */
export function formatTicks(ticks: number): string {
  const seconds = Math.max(0, Math.floor(ticks / 60));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export function formatDate(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function seedHex(lo: number, hi: number): string {
  return `${(hi >>> 0).toString(16).padStart(8, '0')}${(lo >>> 0).toString(16).padStart(8, '0')}`.toUpperCase();
}

/** 上传后“不计入排行榜”的原因。 */
export function countedReasonText(reason: string | null | undefined, mode: string): string {
  switch (reason) {
    case null: case undefined: return '';
    case 'patch_outdated': return '本局用的不是当前规则（补丁或今日档位已更新），成绩已保存但不上榜。';
    case 'abandoned': return '中途退出的局不上榜，只计入行为数据。';
    case 'no_leaderboard': return mode === 'duel' ? '对决局只作行为数据，胜负另记。' : '只有“每日一考”上排行榜；本局已保存，用于个人统计与推荐。';
    default: return `本局不上榜（${reason}）。`;
  }
}

/** 复算拒绝等错误码的中文说明。 */
export function rejectText(code: string, reason?: unknown): string {
  if (code === 'duplicate_run') return '服务器上已有一局逐 tick 完全相同的回放（例如同一考题全程不操作），本局不重复计分。';
  if (code === 'unauthorized') return '登记信息已失效，请重新登记昵称。';
  if (code === 'rate_limited') return '上传太频繁，请稍后再试。';
  if (code === 'verifier_busy' || code === 'verifier_unavailable') return '服务器复算暂时繁忙，请稍后重试。';
  if (code === 'verify_timeout') return '服务器复算超时，请稍后重试。';
  if (code === 'network' || code === 'aborted') return '连不上服务器，成绩暂未上传。';
  if (code === 'verify_rejected') {
    const map: Record<string, string> = {
      unknown_patch: '服务器没有这一版补丁', bad_daily_seed: '每日一考种子已过期', daily_mismatch: '与今日每日一考的规则不一致',
      config_hash_mismatch: '规则与服务器不一致', unknown_model: '服务器没有本局用到的学生模型', step_rejected: '回放中有被核心拒绝的输入',
      result_mismatch: '复算结果与本地不一致', ticks_mismatch: '回放长度不一致',
    };
    const text = typeof reason === 'string' ? map[reason] ?? reason : '';
    return `服务器复算未通过${text ? `：${text}` : ''}。`;
  }
  return '';
}

/**
 * 服务器推荐理由的第一句通常就是“系统推荐：档位名（脚本学生）。”：拆成“档位”与“原因”，
 * 界面按“系统推荐：某某班（原因）”显示，避免出现“系统推荐：X（系统推荐：X…）”的重复。
 */
export function splitRecommendation(tierName: string, reason: string): { head: string; why: string } {
  const text = (reason ?? '').trim();
  const match = /^系统推荐[:：]\s*([^。]*)。\s*([\s\S]*)$/.exec(text);
  if (match) return { head: match[1].trim() || tierName, why: match[2].trim() };
  return { head: tierName, why: text };
}
