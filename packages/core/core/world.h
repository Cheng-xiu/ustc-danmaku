/* world.h - 逻辑世界: 固定步进、状态机、终局、只读视图
 * 接口版本: 1
 */
#ifndef DEMO_WORLD_H
#define DEMO_WORLD_H

#include "demo_base.h"

#ifdef __cplusplus
extern "C" {
#endif

/* AttackPlan 的容量上限: world 内部保存一份当前计划 */
#define DEMO_ATTACK_CAPACITY 4u

typedef struct PendingRequest {
    bool used;
    DemoPattern pattern;
} PendingRequest;

/* ---------------------------------------------------------------- 扩展状态（最终冲刺）
 * 契约 §3.3–3.6。全部为无指针 POD，随 World 一起可整体 memcpy。
 * 默认路径（扩展开关全 0、未传入扩展输入）下，除统计只读累加外不产生任何可观察差异。 */

/* 单招统计。前 8 个字按契约 §4.3 的顺序排列（扩展状态缓冲逐字导出）。 */
typedef struct DemoPatternStats {
    uint32_t accepted;
    uint32_t rejected_no_energy;
    uint32_t rejected_busy;
    uint32_t rejected_geometry; /* ATTACK_REJECTED 且原因为 NONE：几何/请求不可行 */
    uint32_t bullets;           /* WAVE_SPAWN 实际生成的 Boss 弹数 */
    uint32_t hits;              /* Boss 弹命中学生（有效受击）次数 */
    uint32_t kills;             /* 由该招造成的击倒数 */
    uint32_t energy_spent;
    uint32_t rejected_no_target; /* 没有存活学生（契约中的保留字，用于 NO_TARGET） */
    uint32_t reserved[3];
} DemoPatternStats;

/* 对局统计：每 tick 末尾由事件累加，只读，不参与任何规则判定（契约 §3.6）。 */
typedef struct DemoRunStats {
    DemoPatternStats pattern[DEMO_PATTERN_COUNT];
    uint32_t move_ticks;             /* 有移动输入的 tick 数 */
    uint32_t energy_full_idle_ticks; /* 能量已满且没有招式在进行的 tick 数 */
    uint32_t boss_hits_taken;
    uint32_t nearest_samples;        /* 有存活学生的 tick 数 */
    int32_t first_boss_hit_tick;     /* 无则 -1 */
    int32_t last_knockdown_tick;     /* 学生最后一次被击倒的 tick；无则 -1 */
    double boss_distance;            /* Boss 累计位移（px）；双精度累加以免长局丢精度 */
    double nearest_dist_sum;         /* 每 tick Boss 到最近存活学生的距离之和 */
    uint32_t reserved[4];
} DemoRunStats;

/* 本局扩展状态：强化、增援与统计。独立的 perk_rng 流只由种子决定，不触碰任何既有流。 */
typedef struct WorldExt {
    /* 强化（契约 §3.4） */
    int32_t perk_level[DEMO_PERK_COUNT];
    int32_t perk_offer_open;                      /* 0/1：当前是否有未选的公开强化 */
    int32_t perk_offer_count;                     /* 公开项数 0..3（可选强化不足 3 个时 < 3） */
    int32_t perk_offer[DEMO_PERK_OFFER_SIZE];     /* 公开的强化 id，空位为 -1 */
    int32_t perk_offer_remaining;                 /* 距自动选第 1 项的剩余 tick；无公开项为 0 */
    int32_t perk_picks;                           /* 已选强化次数 */
    Rng perk_rng;
    /* 对决增援（契约 §3.5） */
    int32_t reinforce_queue;                      /* 排队中的增援数，0..32 */
    int32_t reinforce_preview_active;             /* 0/1：是否正在公开预告 */
    int32_t reinforce_spawn_tick;                 /* 预告对应的绝对出生 tick（同 wave_spawn_tick 语义） */
    int32_t reinforce_slot;                       /* 预告占用的学生槽位 */
    Vec2 reinforce_point;                         /* 预告点 */
    DemoRunStats stats;
    /* 经济系统 v2（economy-v2-spec.md §5）：本局每招被核心接受的次数，决定递增费。
     * 只在 attack.c 扣能量的原子提交点饱和 +1；world_reset 的 memset 清零，清波/强化/增援不清零。
     * 不进 v5 快照、回放与配置哈希（由输入与种子决定）。必须保持在 WorldExt 末尾。 */
    uint32_t pattern_uses[DEMO_PATTERN_COUNT];
} WorldExt;

/* world_step_ex 的扩展输入（契约 §3.3）。作为输入进入世界，因此可回放。 */
typedef struct DemoExtInput {
    uint8_t perk_choice;   /* 0 = 不选；1..3 = 选当前公开的第几项 */
    uint8_t reinforce_add; /* 本 tick 新入队的增援数，0..8 */
} DemoExtInput;

typedef struct DemoStudentOverride {
    uint32_t mask;                            /* 第 i 位为 1：该学生本 tick 直接采用 action[i] */
    StudentAction action[DEMO_MAX_STUDENTS];
} DemoStudentOverride;

#define DEMO_REINFORCE_QUEUE_MAX 32
#define DEMO_REINFORCE_ADD_MAX 8

typedef struct World {
    DemoConfig cfg;
    Rng world_rng;
    Rng bot_rng;
    Rng explore_rng; /* 平局/同分裁决专用流, 与 world 流分离 */

    int32_t tick;
    uint64_t seed;
    DemoWorldStatus status;
    bool truncated;

    Actor boss;
    Actor students[DEMO_MAX_STUDENTS];
    uint32_t student_count;

    uint32_t wave_index;       /* 已派出的波次: 初始为 1 */
    uint32_t waves_cleared;
    DemoStudentWavePhase wave_phase;
    uint32_t next_wave_students;
    int32_t wave_spawn_tick;   /* 冻结出生预告的绝对 tick */
    uint32_t spawn_preview_count;
    Vec2 spawn_preview[DEMO_MAX_STUDENTS];
    DemoEntityId next_student_id; /* 跨波学生身份持续递增 */
    int32_t gpa_hundredths;
    uint32_t students_defeated;
    uint32_t students_deployed;

    /* 本 tick 移动前坐标: 扫掠碰撞需要位移段 */
    float boss_prev_x;
    float boss_prev_y;
    float student_prev_x[DEMO_MAX_STUDENTS];
    float student_prev_y[DEMO_MAX_STUDENTS];

    StudentBotState bot[DEMO_MAX_STUDENTS];
    StudentObservation obs[DEMO_MAX_STUDENTS];
    StudentAction action[DEMO_MAX_STUDENTS];
    /* student_fire_try 的 inout_cooldown 入参是 uint32_t*（接口 v2 冻结），
     * 而 StudentBotState.fire_cooldown_ticks 是 int32_t。
     * 这里保留一个 uint32_t 中转字段并在同一 tick 内同步，避免 `(uint32_t *)&int32_t` 强转
     * 触发的严格别名违规（S20 验收 P1）。 */
    uint32_t fire_cooldown_scratch[DEMO_MAX_STUDENTS];

    ProjectilePool pool;

    int32_t energy;
    float energy_regen_accum;

    DemoAttackState attack_state;
    AttackPlan plan;
    uint64_t next_plan_id;

    uint32_t student_since_decision; /* 决策调度: 由 world 统一协调, 不由各端自己决定 */
    PendingRequest pending[DEMO_PATTERN_COUNT];
    uint32_t pending_count;

    uint32_t boss_hits_taken;
    uint32_t student_hits_taken;
    uint32_t boss_bullets_spawned;
    uint32_t student_bullets_spawned;
    uint32_t spawn_overflow_count;
    uint32_t attack_accept_count;
    uint32_t attack_reject_count;

    StepEvents events;
    StepResult last_result;

    /* 最终冲刺扩展：必须保持在 World 末尾，既有字段偏移不变。 */
    WorldExt ext;
} World;

/* 初始化/重置世界。同 config 同 seed 必须得到同初始状态。
 * 返回 false 表示指针为空或配置非法。重置清除: 弹幕、计划、目标、能量、AI 状态、
 * 无敌计时、待处理请求与全部计数。 */
bool world_reset(World *world, const DemoConfig *config, uint64_t seed);

/* 仅由累计真实击倒数决定 GPA: floor(max*n/(n+k)), 单位为 0.01。
 * 使用 64 位整数计算, 不累计逐次舍入, 有限 n 不会达到正渐近上限。
 * 传入空配置、非正上限或 k=0 时返回 0。 */
int32_t world_gpa_for_kills(const DemoConfig *config, uint32_t kills);

/* 推进一个逻辑 tick。input 可为 NULL(视为无输入)。
 * 必须等价于 world_step_ex(world, input, NULL, NULL)。 */
void world_step(World *world, const BossInput *input);

/* 扩展步进（契约 §3.3）。ext 为 NULL 视为无扩展输入；students 为 NULL 或 mask 为 0 时
 * 学生按原决策周期用脚本行动。mask 位为 1 的学生每 tick 直接采用外部动作（不看决策周期，
 * 训练环境自己按 6 tick 重复动作）。 */
void world_step_ex(World *world, const BossInput *input, const DemoExtInput *ext,
                   const DemoStudentOverride *students);

/* 只读视图: 渲染、AI 与日志共用。不暴露未来波次与隐藏随机状态。 */
typedef struct WorldView {
    int32_t tick;
    DemoWorldStatus status;
    bool truncated;
    bool paused;

    const Actor *boss;
    const Actor *students;
    uint32_t student_count;

    uint32_t wave_index;
    uint32_t waves_cleared;
    DemoStudentWavePhase wave_phase;
    uint32_t next_wave_students;
    int32_t wave_spawn_tick;
    uint32_t spawn_preview_count;
    Vec2 spawn_preview[DEMO_MAX_STUDENTS]; /* 当前已公开, 不属于隐藏未来几何 */
    int32_t gpa_hundredths;
    uint32_t students_defeated;
    uint32_t students_deployed;

    const Projectile *projectiles;
    uint32_t projectile_capacity;
    uint32_t projectile_live;

    int32_t energy;
    int32_t energy_max;

    DemoAttackState attack_state;
    bool plan_active;
    DemoPattern plan_pattern;
    DemoEntityId plan_target;
    int32_t plan_start_tick;
    int32_t plan_windup_ticks;
    int32_t plan_active_ticks;
    PatternWarning warning;

    uint64_t plan_id;
    uint64_t world_seed;
    uint32_t attack_accept_count;
    uint32_t attack_reject_count;
    uint32_t boss_hits_taken;
    uint32_t student_hits_taken;

    const StepEvent *events;
    uint32_t event_count;

    /* 渲染只读派生量 */
    DemoEntityId marked_target; /* 最近存活学生; 无目标为 0 */
    bool pattern_available[DEMO_PATTERN_COUNT];

    /* 经济系统 v2（追加字段）：当前有效费用与本局被接受次数。energy_max 字段填 world_energy_max_now。 */
    int32_t pattern_cost_now[DEMO_PATTERN_COUNT];
    uint32_t pattern_uses[DEMO_PATTERN_COUNT];
} WorldView;

void world_make_view(const World *world, WorldView *out);

/* 便捷查询: 最近存活学生(同距按稳定 ID 小者优先); 无则返回 false。 */
bool world_nearest_student(const World *world, DemoEntityId *out_id, float *out_x,
                           float *out_y);
/* 该招式当前是否可请求(能量/忙碌/目标检查), 不改状态。 */
bool world_pattern_available(const World *world, DemoPattern pattern);

/* ---------------------------------------------------------------- 经济系统 v2 访问器
 * economy-v2-spec.md §2.2、§4.3。全部整数运算，原生与 Wasm 逐位一致。 */

/* 当前有效能量上限。本阶段恒等于 world->cfg.energy_max（已含“扩招”），不做自动成长。
 * world 为 NULL 时返回 0。 */
int32_t world_energy_max_now(const World *world);
/* 当前有效费用：
 *   a = cfg.ext.cost_escalation_permille[p] <= 0 时直接返回 cfg.patterns[p].cost（与改动前同一读法）；
 *   否则 min(c0 + ⌊c0·a·u/1000⌋, max(c0, world_pattern_cost_cap_now))。
 * 不变量：c0 <= 结果 <= max(c0, 上限)。world 为 NULL 或招式越界返回 0。 */
int32_t world_pattern_cost_now(const World *world, DemoPattern pattern);
/* 封顶 E − ⌊E·r/1000⌋（未与基础费取大），供导出与诊断。world 为 NULL 返回 0。 */
int32_t world_pattern_cost_cap_now(const World *world);
/* 当前刻的 student 观测(只读, 供渲染/诊断)。 */
const StudentObservation *world_student_observation(const World *world, uint32_t index);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_WORLD_H */
