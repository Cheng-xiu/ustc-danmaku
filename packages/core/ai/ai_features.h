/* ai_features.h - 学生/Boss 的 AI 特征提取与动作解码（最终冲刺契约 §3.7）
 *
 * 只使用公开信息（屏幕上看得见的位置、速度、血量、能量、预警与弹），不读取任何 RNG、
 * 未来波次或隐藏状态；全部特征归一化到约 [-1,1]（实现里统一夹紧到 [-1,1]）。
 * 提取函数是纯函数：不写 World，不写全局状态，可在多线程批量环境中并行调用。
 * 逐维含义见 docs/final-sprint/ai-features.md；维度或含义变化必须递增 AI_FEATURE_VERSION。
 *
 * 浮点只使用加减乘除、sqrtf、fabsf，不调用三角/指数函数，原生与 Wasm 结果一致。
 */
#ifndef DEMO_AI_FEATURES_H
#define DEMO_AI_FEATURES_H

#include "world.h"

#ifdef __cplusplus
extern "C" {
#endif

#define AI_FEATURE_VERSION 1u

#define AI_STUDENT_ACTIONS 9      /* 0..7 八方向（同 student_bot 的 BOT_DIRS 顺序），8 = 停 */
#define AI_BOSS_MOVE_ACTIONS 9    /* 同上 */
#define AI_BOSS_SKILL_ACTIONS 5   /* 0 = 不出招，1..4 = 四招 */
#define AI_BOSS_AIM_ACTIONS 16    /* 第 k 项方向角 = k x 22.5 度（0 = +x，k 增大朝 +y，即屏幕下方） */

/* 配置条件块：各招弹速与费用、Boss/学生移速与血量、学生开火间隔与弹速、能量回复与上限。 */
#define AI_COND_DIM 16u

/* 学生观测分块（含义见 ai-features.md）。 */
#define AI_STUDENT_THREAT_SLOTS 12u
#define AI_BOSS_STUDENT_SLOTS 8u
#define AI_BOSS_THREAT_SLOTS 16u
#define AI_THREAT_STRIDE 7u /* 每发弹：存在位、相对位置 2、相对速度 2、逼近时间、脱靶距离 */
#define AI_STUDENT_OBS_DIM 140u
#define AI_BOSS_OBS_DIM 232u

uint32_t ai_student_obs_dim(void);
uint32_t ai_boss_obs_dim(void);

/* 写 ai_student_obs_dim() 个 float 到 out。index 越界或该学生已倒下时整段写 0。 */
void ai_student_features(const World *world, uint32_t index, float *out);
/* 写 ai_boss_obs_dim() 个 float 到 out。 */
void ai_boss_features(const World *world, float *out);

/* 动作解码。student：action 越界按“停”处理；request_fire 恒为 true（开火由核心裁决）。 */
void ai_student_action_decode(int32_t action, StudentAction *out);
/* Boss：先 boss_input_clear(out)；move 0..7 = 八方向，8 或越界 = 停；skill 1..4 = 请求第 skill 招，
 * 并按 aim（0..15）填入手动瞄准方向（manual_aim = true）；skill 0 或越界不出招、不瞄准。 */
void ai_boss_action_decode(int32_t move, int32_t skill, int32_t aim, BossInput *out);
/* 第 k 个瞄准方向的单位向量；越界返回 (1,0)。 */
void ai_aim_direction(int32_t aim, float *dir_x, float *dir_y);
/* 当前可出的招：mask[0] 恒为 1（不出招）；mask[1..4] 为 world_pattern_available 的结果。
 * 只看能量/忙碌/是否有存活目标；几何是否可行由出招时裁决，拒绝不扣能量。 */
void ai_boss_skill_mask(const World *world, uint8_t mask[AI_BOSS_SKILL_ACTIONS]);

/* 配置条件块（AI_COND_DIM 维）：按参数表 tune 区间归一化到 [-1,1]（区间外夹紧）。
 * 供测试与训练环境单独检查。 */
void ai_cond_features(const DemoConfig *cfg, float *out);
/* 条件块第 i 维对应的参数表下标与键名（测试用）；越界返回 -1 / NULL。 */
int32_t ai_cond_param_index(uint32_t i);
const char *ai_cond_param_key(uint32_t i);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_AI_FEATURES_H */
