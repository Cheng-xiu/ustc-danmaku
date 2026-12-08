/* boss_ai.h - 脚本 Boss 与 NN Boss 的统一入口（契约 §3.7）
 *
 * kind 0 = 脚本（手动瞄准版）：走位躲最具威胁的学生弹、按能量与目标分布挑招、
 *          按目标方向手动瞄准；有公开强化时立即选择。
 * kind 1 = NN：Boss 模型槽（AI_MODEL_SLOT_BOSS）就绪时用模型决定移动/出招/瞄准，
 *          否则回退脚本。强化选择始终用脚本偏好（模型没有强化输出头）。
 *
 * 节奏：每 BOSS_AI_DECISION_TICKS(6) tick 决策一次并保持移动；出招请求只在决策 tick 发出一次
 * （BossInput.attack_requested + manual_aim + aim_dir，与网页“松手发射”的输入语义一致：
 * 一个 tick 的请求，由核心原子检查几何/能量/CD）。其余 tick 只输出保持的移动。
 *
 * 确定性：除传入的 World 外只读写 BossAiState；唯一随机来源是 state->serial 里的
 * SplitMix64 流（只用于移动候选并列时的微小扰动）。同种子、同世界序列得到同输出。
 * （任务 E2 附加的 boss_ai_choose_ex 在非默认强度下还用同一条流做躲弹/走位/出手/瞄准抽签，见下文。）
 */
#ifndef DEMO_BOSS_AI_H
#define DEMO_BOSS_AI_H

#include "ai_features.h"
#include "nn_policy.h"

#ifdef __cplusplus
extern "C" {
#endif

#define BOSS_AI_DECISION_TICKS 6
#define BOSS_AI_KIND_SCRIPT 0
#define BOSS_AI_KIND_NN 1

#define BOSS_AI_MAX_REACTION 8 /* reaction_decisions 的上限（决策数） */

typedef struct BossAiState {
    int32_t cooldown;  /* 距下一次决策还剩的 tick 数；0 = 本次调用决策 */
    BossInput held;    /* 保持的移动（出招字段恒为 false/0） */
    uint64_t serial;   /* SplitMix64 状态，由 boss_ai_init 的 seed 播种 */
    /* ---- 以下为 2026-12-09（任务 E2）附加：只有非默认 BossAiTuning 才读写 ---- */
    int32_t pending_count;                       /* 反应延迟队列中的移动数 */
    int8_t pending_move[BOSS_AI_MAX_REACTION];   /* 已决定、尚未生效的移动（MOVE_DIRS 下标） */
} BossAiState;

void boss_ai_init(BossAiState *state, uint64_t seed);

/* 每个逻辑 tick 调用一次（world_step_ex 之前）。out 必填；ext_out 可为 NULL，
 * 非 NULL 时先清零，有公开强化时写入 perk_choice（1..3）。 */
void boss_ai_choose(const World *world, BossAiState *state, int32_t kind,
                    BossInput *out, DemoExtInput *ext_out);

/* ---------------------------------------------------------------- 可调强度（任务 E2，附加接口）
 *
 * 脚本 Boss 的“拟人化”削弱旋钮，只作用于脚本决策（kind 0，或 kind 1 回退脚本时）；NN 决策不受影响。
 * 默认值（boss_ai_tuning_default）= 原脚本：boss_ai_choose 与 boss_ai_choose_ex(默认) 逐 tick 输出一致，
 * 默认值下不额外抽任何随机数。非默认值只用 BossAiState.serial（种子化 SplitMix64），仍然确定。
 *
 *   dodge_prob         每次决策“做躲弹计算”的概率 [0,1]；未抽中时移动只看贴墙与距离偏好（不看学生弹）。
 *   reaction_decisions 反应延迟：本次决定的移动在 N 个决策（N x 6 tick = N x 0.1 s）之后才生效 [0,8]。
 *   aim_noise_deg      出招瞄准方向的随机偏转半宽（度）[0,90]；偏转用有理参数化，不用三角函数。
 *   move_noise         每次决策改为随机方向（9 选 1，含停）的概率 [0,1]（随机游走）。
 *   attack_rate        出招积极度 [0,1]：可出招时每次决策以此概率才评估/出招；1 = 每次都评估。
 *
 * 越界值按上述区间夹紧；NaN 当作默认值。
 *
 * 2026-12-09 任务 H2 附加的“人格”旋钮（同样只作用于脚本决策；默认值下与原脚本逐位一致，不多抽随机数）：
 *   skill_bias[4]      四招选择偏好乘子 [0,8]，默认 1（桃李苑/课表/金矿/淋浴，DemoPattern 顺序）：
 *                      出招评估时该招的预期收益 S 乘以它，再减费用项（N = bias x S - MU x 费用）。
 *                      0 = 永不选该招；>1 更愿意用（含“买不起时等能量攒它”）。
 *   perk_pref          强化偏好：0 = 现行固定偏好表（默认），1 = 进攻，2 = 生存，3 = 经济；越界当作 0。
 *                      例外：强化选择对 kind 0/1 都走偏好表（NN Boss 没有强化头），所以 perk_pref 对 NN Boss 的强化选择也生效。
 *   energy_gate        出招能量门槛 [0,1]，默认 0：能量 < energy_gate x 当前能量上限时本次决策不评估出招。
 *   pref_distance_px   与最近学生的期望距离（px）[120,600]，默认 300（原脚本常量）。
 * 注意：结构体只能用 boss_ai_tuning_default / boss_ai_tuning_preset / boss_ai_persona_preset 初始化后再改字段，
 * 不要用 {...} 聚合初始化或清零（清零的 skill_bias 表示“四招都不选”）。 */
typedef struct BossAiTuning {
    float dodge_prob;
    int32_t reaction_decisions;
    float aim_noise_deg;
    float move_noise;
    float attack_rate;
    /* ---- 以下为任务 H2 附加 ---- */
    float skill_bias[DEMO_PATTERN_COUNT];
    int32_t perk_pref;
    float energy_gate;
    float pref_distance_px;
} BossAiTuning;

#define BOSS_AI_SKILL_BIAS_MAX 8.0f
#define BOSS_AI_PERK_PREF_DEFAULT 0
#define BOSS_AI_PERK_PREF_OFFENSE 1
#define BOSS_AI_PERK_PREF_SURVIVAL 2
#define BOSS_AI_PERK_PREF_ECONOMY 3
#define BOSS_AI_PERK_PREF_COUNT 4

#define BOSS_AI_PRESET_SCRIPT 0   /* 原脚本（= 默认 tuning） */
#define BOSS_AI_PRESET_SKILLED 1  /* 熟练玩家 */
#define BOSS_AI_PRESET_CASUAL 2   /* 普通玩家 */
#define BOSS_AI_PRESET_NOVICE 3   /* 新手玩家 */
#define BOSS_AI_PRESET_COUNT 4

void boss_ai_tuning_default(BossAiTuning *out);
/* 预设表（见 boss_ai.c 的注释）。返回 1；id 未知时写默认值并返回 0。 */
int32_t boss_ai_tuning_preset(int32_t id, BossAiTuning *out);
/* 预设名（"script" / "skilled" / "casual" / "novice"）；未知 id 返回 NULL。 */
const char *boss_ai_tuning_preset_name(int32_t id);
/* tuning 是否等价于默认值（夹紧之后比较） */
bool boss_ai_tuning_is_default(const BossAiTuning *tuning);

/* 同 boss_ai_choose，另带强度旋钮。tuning 为 NULL 等价于默认值。 */
void boss_ai_choose_ex(const World *world, BossAiState *state, int32_t kind, const BossAiTuning *tuning,
                       BossInput *out, DemoExtInput *ext_out);

/* ---------------------------------------------------------------- 人格预设（任务 H2，附加接口）
 *
 * 8 种行为风格明显不同的脚本 Boss，用于对局多样性（对手人格、训练对手混合）。只是 BossAiTuning 的取值组合，
 * 不改核心规则。强度不做保证（有的人格明显更弱或更强），各人格的行为统计见 docs/final-sprint/ai-features.md。 */
#define BOSS_AI_PERSONA_BRUTE 0      /* 莽夫 */
#define BOSS_AI_PERSONA_CONTROL 1    /* 控场 */
#define BOSS_AI_PERSONA_ACCOUNTANT 2 /* 精算 */
#define BOSS_AI_PERSONA_WELLNESS 3   /* 养生 */
#define BOSS_AI_PERSONA_RING_FAN 4   /* 桃李控 */
#define BOSS_AI_PERSONA_MINE_FAN 5   /* 金矿控 */
#define BOSS_AI_PERSONA_MASHER 6     /* 乱按 */
#define BOSS_AI_PERSONA_BALANCED 7   /* 均衡 */
#define BOSS_AI_PERSONA_COUNT 8

/* 返回 1；id 未知时写默认值并返回 0。 */
int32_t boss_ai_persona_preset(int32_t id, BossAiTuning *out);
/* ASCII 名（"brute" / "control" / "accountant" / "wellness" / "ring_fan" / "mine_fan" / "masher" / "balanced"）；
 * 未知 id 返回 NULL。 */
const char *boss_ai_persona_name(int32_t id);
/* UTF-8 中文名（"莽夫" 等）；未知 id 返回 NULL。 */
const char *boss_ai_persona_label(int32_t id);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_BOSS_AI_H */
