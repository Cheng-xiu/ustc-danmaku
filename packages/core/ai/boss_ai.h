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
 * 越界值按上述区间夹紧；NaN 当作默认值。 */
typedef struct BossAiTuning {
    float dodge_prob;
    int32_t reaction_decisions;
    float aim_noise_deg;
    float move_noise;
    float attack_rate;
} BossAiTuning;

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

#ifdef __cplusplus
}
#endif

#endif /* DEMO_BOSS_AI_H */
