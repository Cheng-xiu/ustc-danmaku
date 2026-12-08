/* danmaku_env.h - 基于同一 C 核心的批量训练环境（契约 §8，任务 E）
 *
 * 一个 DmkEnv 持有 N 个互相独立的对局（每个有自己的 World、RNG 与对手），用 OpenMP 并行步进。
 * Python 侧通过 ctypes（tools/train/danmaku_vec.py）调用，实现 tools/train/vecenv.py 的 VecEnv 协议。
 *
 * 角色：
 *   DMK_ROLE_STUDENT：外部策略控制全部存活学生（经 DemoStudentOverride 注入，A = 8，单头 9 动作）；
 *                     Boss 由 C 内部控制：脚本 boss_ai_choose(kind 0)，或对手模型句柄（等价 kind 1）。
 *   DMK_ROLE_BOSS   ：外部策略控制 Boss（A = 1，三头 9/5/16，经 ai_boss_action_decode）；
 *                     学生由 C 内部控制：脚本（核心自身的决策周期），或“学生模型句柄 + mix”混合推理，
 *                     NN 抽中的学生经 override 注入，其余学生仍走核心脚本。
 *
 * 帧跳步：一次 dmk_step 推进 frame_skip（默认 6）个 tick，期间重复同一动作；
 *   移动每 tick 重复，Boss 的出招请求只在第 1 个 tick 发出（与 boss_ai 的决策节奏、网页“松手发射”一致）。
 * 特征在 world_step_ex 之后取（契约 §8 第 1 次修订）。
 * 局终（Boss 死亡 = terminated，达到 max_ticks = truncated）后自动重置（auto_reset = 1）。
 *
 * 学生角色的“存活槽”语义（重要）：
 *   - 某决策点没有任何可行动学生时（波间出生预告、强化待选）环境继续内部推进，直到有学生可行动或局终；
 *   - 智能体槽与世界学生下标之间维护映射：一名学生整条命都在同一个智能体槽；新出生的学生只放进
 *     “此刻空闲、且在上一个返回的决策点未被报告”的槽，所以死去学生的槽在下一决策点一定为空，
 *     训练器不会把死去学生的最后一步自举到新学生的价值上（GAE 在 alive[t+1] 为假时截断）；
 *   - 放不下的新学生本决策点不报告（站住 frame_skip 个 tick），下一决策点再分配；若一个都报告不了
 *     （8 个槽在上一决策点全被报告且全部刚死，新波次同时出生），退回为复用这些槽（计数见统计）。
 *
 * 确定性：每个环境独立的 World、BossAiState 与 SplitMix64 流；对局种子 = f(reset 种子, 环境下标, 局序号)。
 * 同一 seed 两次运行、以及不同 OpenMP 线程数，观测/奖励/局终逐位一致。
 */
#ifndef DMK_DANMAKU_ENV_H
#define DMK_DANMAKU_ENV_H

#include <stdint.h>

#include "world.h"

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32) && defined(DMK_BUILD_DLL)
#define DMK_API __declspec(dllexport)
#else
#define DMK_API
#endif

#define DMK_ABI_VERSION 1

#define DMK_ROLE_STUDENT 0
#define DMK_ROLE_BOSS 1

#define DMK_MAX_RAND_KEYS 64
#define DMK_MAX_OVERRIDES 64
#define DMK_MAX_MODELS 64

/* 奖励权重（结构体传入）。默认值见 dmk_default_config 与 tools/train/env/README.md。 */
typedef struct DmkRewardWeights {
    /* 学生侧（每个学生槽各自领取） */
    float s_alive_tick;     /* 每存活 1 tick */
    float s_hit_boss;       /* 自己的弹命中 Boss（有效受击） */
    float s_hit_taken;      /* 自己被 Boss 弹命中（有效受击） */
    float s_knockdown;      /* 自己被击倒 */
    float s_boss_death;     /* Boss 死亡：该步开始时报告存活的槽各得一份 */
    /* Boss 侧 */
    float b_kill;           /* 每击倒 1 名学生 */
    float b_hit_student;    /* Boss 弹每命中学生 1 次 */
    float b_hit_taken;      /* Boss 每受击 1 次 */
    float b_death;          /* Boss 死亡 */
    float b_energy_waste;   /* 每个“能量已满且没有招式在进行”的 tick（应为负或 0） */
    float b_use[4];         /* 各招每被接受 1 次（“人格”：偏爱某招时给正值） */
    float b_reject;         /* 每次出招请求被拒绝（任何原因） */
    float b_alive_tick;     /* Boss 每存活 1 tick */
} DmkRewardWeights;

typedef struct DmkEnvConfig {
    int32_t role;                  /* DMK_ROLE_* */
    int32_t num_envs;              /* >= 1 */
    int32_t num_threads;           /* OpenMP 线程数；0 = 运行库默认（OMP_NUM_THREADS） */
    int32_t frame_skip;            /* 每次决策推进的 tick 数；默认 6 */
    int32_t max_ticks;             /* 每局截断 tick（> 0）；默认 7200（2 分钟） */
    float field_w, field_h;        /* 默认 960 x 720 */
    int32_t student_count;         /* 首波学生数；0 = 配置默认（3） */
    int32_t perks_enabled;         /* 0/1：强化 */
    int32_t perk_pick;             /* Boss 角色（外部 Boss）的强化选择：0 = 立即选第 1 项，1 = boss_ai 脚本偏好 */
    int32_t student_mix_permille;  /* Boss 角色：装了学生对手模型的环境中，每名学生每次决策用 NN 的千分比 */
    int32_t auto_reset;            /* 1 = 局终自动重置（默认）；0 = 局终后冻结（评估/测试用） */
    float randomize;               /* 参数随机化强度 0..1；0 = 不随机化 */
    int32_t rand_key_count;        /* -1 = 默认键集（四招全部键 + boss/student 移速 + 学生弹速 + 回能） */
    int32_t rand_keys[DMK_MAX_RAND_KEYS];         /* 参数表下标 */
    int32_t override_count;        /* 固定参数覆盖（960x720 参考值，先于随机化写入） */
    int32_t override_index[DMK_MAX_OVERRIDES];
    float override_value[DMK_MAX_OVERRIDES];
    DmkRewardWeights reward;
} DmkEnvConfig;

/* 每局统计（最近一局结束时的快照；评估器与 infos["metrics"] 都由它导出）。 */
typedef struct DmkEpisodeStats {
    int32_t valid;            /* 0 = 尚无结束的局 */
    int32_t terminated;       /* Boss 死亡 */
    int32_t truncated;        /* 达到 max_ticks */
    int32_t ticks;            /* 局长（tick） */
    int32_t steps;            /* 决策步数 */
    uint32_t kills;           /* 累计击倒学生 */
    uint32_t deployed;        /* 累计出生学生 */
    uint32_t boss_hits_taken;
    uint32_t student_hits_taken;
    int32_t gpa_hundredths;
    uint32_t perk_picks;
    uint32_t config_hash;
    uint32_t held_spawns;          /* 学生角色：新学生被暂扣一个决策点的次数 */
    uint32_t slot_reuse_fallbacks; /* 学生角色：不得不复用刚死去学生的槽的次数（极少见） */
    double episode_return;    /* 本局全部槽奖励之和 */
    DemoRunStats stats;
    int32_t boss_preset;      /* 任务 E2：本局脚本 Boss 的强度预设（BOSS_AI_PRESET_*）；-1 = 对手模型 */
} DmkEpisodeStats;

/* 填默认配置（role 之外全部取默认值，见 README） */
DMK_API void dmk_default_config(DmkEnvConfig *cfg, int32_t role);
DMK_API int32_t dmk_abi_version(void);
/* sizeof(DmkEnvConfig)，供 ctypes 适配器核对结构体布局 */
DMK_API int32_t dmk_config_size(void);
/* 失败返回 NULL 并把原因写入 err（可为 NULL） */
DMK_API void *dmk_create(const DmkEnvConfig *cfg, char *err, int32_t err_cap);
DMK_API void dmk_destroy(void *env);

DMK_API int32_t dmk_num_envs(const void *env);
DMK_API int32_t dmk_max_agents(const void *env);
DMK_API int32_t dmk_obs_dim(const void *env);
DMK_API int32_t dmk_logit_count(const void *env);   /* 学生 9，Boss 30 */
DMK_API int32_t dmk_feature_version(void);

/* 重置全部环境（局序号归零）；返回 1 成功 */
DMK_API int32_t dmk_reset(void *env, uint64_t seed);
/* 只重置第 i 个环境并直接指定其对局种子（评估/测试用）；返回 1 成功 */
DMK_API int32_t dmk_reset_one(void *env, int32_t i, uint64_t world_seed);
/* actions：int32 [N, A, H]（学生 H=1，Boss H=3）。返回 1 成功 */
DMK_API int32_t dmk_step(void *env, const int32_t *actions);

/* 输出缓冲（由环境持有，下一次 reset/step 覆盖）。 */
DMK_API const float *dmk_obs(const void *env);            /* [N, A, D] */
DMK_API const uint8_t *dmk_alive(const void *env);        /* [N, A] */
DMK_API const uint8_t *dmk_action_mask(const void *env);  /* [N, A, L]；学生角色全 1 */
DMK_API const float *dmk_rewards(const void *env);        /* [N, A] */
DMK_API const uint8_t *dmk_dones(const void *env);        /* [N] */
DMK_API const uint8_t *dmk_truncated(const void *env);    /* [N] */
DMK_API const float *dmk_final_obs(const void *env);      /* [N, A, D]，仅 done 行有意义 */
DMK_API const uint8_t *dmk_final_alive(const void *env);  /* [N, A]，仅 done 行有意义 */
DMK_API const float *dmk_metrics(const void *env);        /* [N, M]，仅 done 行有意义 */
DMK_API int32_t dmk_metric_count(void);
DMK_API const char *dmk_metric_name(int32_t i);

/* 对手：bytes 为对手角色的 UDNN1（学生角色 -> Boss 模型；Boss 角色 -> 学生模型）；bytes 为 NULL = 脚本。
 * env_mask 为 NULL = 全部环境，否则 uint8 [N]。立即生效（下一次决策起）。
 * 返回 1 成功；模型校验失败或角色不对返回 0 且不改任何环境。 */
DMK_API int32_t dmk_set_opponent(void *env, const uint8_t *bytes, uint32_t size, const uint8_t *env_mask);
/* 逐环境学生混合千分比（Boss 角色）；返回 1 成功 */
DMK_API int32_t dmk_set_env_mix(void *env, int32_t i, int32_t mix_permille);

/* ---- 任务 E2（附加；不改 DmkEnvConfig 布局，ABI 版本仍为 1）----
 * 对手混合（学生角色的脚本 Boss）：weights[k] 为预设 k（BOSS_AI_PRESET_*：0 script、1 skilled、2 casual、
 * 3 novice）的非负权重，count <= 预设数，缺省项为 0；全 0（或 count = 0）= 关闭（每局都是原脚本，默认）。
 * 每局开始（reset / 自动重置 / reset_one）时用由对局种子派生的独立随机流抽一个预设，不影响 slot 的
 * 参数随机化与学生混合抽签流。装了 Boss 对手模型的环境不受影响（指标 boss_preset 记 -1）。
 * 返回 1 成功；权重为负/非有限时返回 0 且不改。 */
DMK_API int32_t dmk_set_boss_mix(void *env, const float *weights, int32_t count);
/* 写出当前权重（out[预设数]），返回是否开启 */
DMK_API int32_t dmk_get_boss_mix(const void *env, float *out);
/* 第 i 个环境当前对局的预设 id（-1 = 对手模型；-2 = 参数非法） */
DMK_API int32_t dmk_env_boss_preset(const void *env, int32_t i);
DMK_API int32_t dmk_boss_preset_count(void);
DMK_API const char *dmk_boss_preset_name(int32_t id);
/* 预设数值：out5 = {dodge_prob, reaction_decisions, aim_noise_deg, move_noise, attack_rate}；返回 1 = id 有效 */
DMK_API int32_t dmk_boss_preset_tuning(int32_t id, float *out5);
/* 接近塑形（学生角色）：势能 Φ = -approach_w × 学生到 Boss 距离 / 场地对角线，每个步前存活的槽得
 * γΦ(s') − Φ(s)；学生倒下或 Boss 死亡时 Φ(s') = 0。默认 approach_w 0.25（Boss 角色 0）、gamma 0.99。
 * gamma 应与训练器的折扣一致。返回 1 成功（Boss 角色只能设 0）。下一步起生效。 */
DMK_API int32_t dmk_set_shaping(void *env, float approach_w, float gamma);
DMK_API int32_t dmk_get_shaping(const void *env, float *out2);
/* 第 i 个环境 Boss 的位置（测试用，只读）：xy2 = {x, y}；返回 1 = 对局进行中，0 = 已结束，-1 = 越界 */
DMK_API int32_t dmk_boss_debug(const void *env, int32_t i, float *xy2);
/* 第 i 个环境最近一局的统计；返回 1 成功 */
DMK_API int32_t dmk_episode_stats(const void *env, int32_t i, DmkEpisodeStats *out);
DMK_API int32_t dmk_episode_stats_size(void);
/* 第 i 个环境当前对局的世界（只读，测试用） */
DMK_API const World *dmk_world(const void *env, int32_t i);
DMK_API int32_t dmk_world_size(void);
/* 学生角色诊断（测试用，只读）：第 i 个环境当前决策点智能体槽 a 的映射。
 * 槽在本决策点被报告（alive）时返回 1，并写出世界学生下标与学生 ID；否则返回 0。 */
DMK_API int32_t dmk_agent_student(const void *env, int32_t i, int32_t a, int32_t *widx_out,
                                  uint32_t *id_out);
/* 第 i 个环境世界学生下标 widx 的状态（测试用，只读）：xy4 = {x, y, prev_x, prev_y}。
 * 返回该学生是否存活（1/0）；下标越界返回 -1。 */
DMK_API int32_t dmk_student_debug(const void *env, int32_t i, int32_t widx, float *xy4, uint32_t *id_out);

/* 参数表查询（供 Python 按键名解析下标） */
DMK_API int32_t dmk_param_count(void);
DMK_API const char *dmk_param_key(int32_t i);
/* field：0 hard_min，1 hard_max，2 tune_min，3 tune_max，4 默认值，5 is_int */
DMK_API float dmk_param_info(int32_t i, int32_t field);
DMK_API int32_t dmk_param_find(const char *key);

/* 按 GPA 公式（默认配置）由击倒数得到 GPA 百分位：floor(430n/(n+20)) */
DMK_API int32_t dmk_gpa_hundredths(uint32_t kills);

/* 与网页桥接 demo_ext_step_ai 相同的 Boss 输入规范化（攻击只取低 4 位、瞄准经 double hypot 归一化、
 * 无攻击时不瞄准）。训练环境与评估器都经过它，使 NN Boss 的输入与部署逐位一致。 */
DMK_API void dmk_sanitize_boss_input(BossInput *in);

#ifdef __cplusplus
}
#endif

#endif /* DMK_DANMAKU_ENV_H */
