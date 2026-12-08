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

typedef struct BossAiState {
    int32_t cooldown;  /* 距下一次决策还剩的 tick 数；0 = 本次调用决策 */
    BossInput held;    /* 保持的移动（出招字段恒为 false/0） */
    uint64_t serial;   /* SplitMix64 状态，由 boss_ai_init 的 seed 播种 */
} BossAiState;

void boss_ai_init(BossAiState *state, uint64_t seed);

/* 每个逻辑 tick 调用一次（world_step_ex 之前）。out 必填；ext_out 可为 NULL，
 * 非 NULL 时先清零，有公开强化时写入 perk_choice（1..3）。 */
void boss_ai_choose(const World *world, BossAiState *state, int32_t kind,
                    BossInput *out, DemoExtInput *ext_out);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_BOSS_AI_H */
