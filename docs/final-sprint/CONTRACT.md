# 最终冲刺接口契约（2026-12-08 冻结）

本文件是最终冲刺期间所有代理与开发者的唯一接口依据。实现与本文不一致时，先改本文并通知母代理，不得各自发挥。
状态标注沿用 `AGENTS.md`：**规划 / 已实现 / 已验证** 三者严格区分；本文在写下时全部属于“规划”。

## 0. 用户已批准的范围（2026-12-08）

用户在 2026-12-08 明确要求并批准以下内容，优先于旧规划中的“未定”表述：

1. **三重自迭代**：① 训练 AI 玩游戏（学生 AI 与 Boss AI，自博弈）；② 游戏根据 AI 表现自动调整内容（以四招强度为主）；③ 游戏根据真人行为自动识别玩家倾向并迭代，不使用手动问卷。
2. **联网**：GPA 排行榜、每日挑战、联机“内卷对决”（先做）与实时非对称（第三天有余力再做），联网对局数据回流到自迭代。
3. **肉鸽强化**（波间三选一）必须做。
4. **服务器**：荷兰 VPS 允许用作游戏服务器（不得占用过多性能），本机同时作为训练/平衡实验室和校内备用服务器。
5. 可玩性与可重玩性优先，不能让游戏难上手。
6. 子代理尽量使用较低档位模型；由母代理拆解任务、统一提交。
7. 报告材料全套：曲线与对照图、三环示意图、报告初稿、AI 使用与纠错记录、视频分镜。

诚信约束（不可协商）：报告与界面中，真人数据与 AI 虚拟玩家数据必须分开标注；未跑出的结果不得写成已完成；个性化调整必须在界面上告知玩家并可手动覆盖；排行榜类模式对所有人使用同一版规则。

## 1. 总原则：附加式改动，默认路径逐位不变

- 现有 9 个 Wasm 导出、v5 快照字节布局、`world_step` 签名与默认 `demo_config_init` 的行为**全部保持不变**。新能力只通过“新增字段（默认 0 = 关闭）+ 新增函数 + 新增导出”提供。
- **基线守卫**：`.sprint-logs/golden-native/*.bin` 是改动前 `web_native_replay` 的 10 份原生快照轨迹（36,010 份快照）。任何核心改动之后，重新运行 `node tests/web/compare-core.mjs` 生成的 `build/web-validation/native-*.bin` 必须与 golden **逐字节相同**（`sha256sum` 对照 `.sprint-logs/golden-native.sha256`）。`.sprint-logs/golden/` 下 12 份 `sim` 输出同理。
- 不新增 `DemoEventType`（v5 解码器拒绝 type > 15）；新状态一律经扩展状态缓冲（§4.3）暴露。
- `DemoConfig.version` 默认仍为 6。平衡补丁在运行期注入，补丁版本号从 7 起。
- 已知基线红灯（与本冲刺无关，改动前就失败）：`npm run test:input` 2 例、`npm run test:mobile:input` 若干例，原因是 11 月 12 日把 `pointer_to_position` 改为 false 后测试期望未同步。由网页基础任务修正测试期望，其他任务不要碰。
- `git commit`、根 `package.json`/`package-lock.json`、`AGENTS.md` 只由母代理指定的“集成子代理”在母代理指令下修改；母代理自己只做规划、派发与验收，不写实现。其余子代理不提交、不安装全局软件、不运行 `npm test` 全量（会与并行任务抢构建目录），只运行各自任务书列出的验证命令。

## 2. 目录与所有权

```
packages/core/core/   核心规则（C）            —— 任务 A1
packages/core/ai/     AI 特征/推理/Boss AI（C）—— 任务 A2
packages/wasm/        桥接（C）                —— 任务 A3
packages/shared/      Web 与服务器共用的纯 ESM（回放、扩展状态解码、模式位）—— 任务 A3
apps/web/src/audio/, apps/web/src/render/      音效与打击感 —— 任务 J
apps/web/src/app/, wasm/, main.ts, ui/hud.*    网页基础（模式/会话/录制/菜单）—— 任务 W1
apps/web/src/net/, apps/web/src/ui/screens/    联网与各功能屏 —— 任务 W2..W4
apps/server/          Node 服务器 —— 任务 S
tools/train/          训练（C 批量环境 + Python PPO）—— 任务 T（PPO）与 E（环境）
tools/balance/        第二环：自动平衡 —— 任务 B
tools/insight/        第三环：玩家倾向建模 —— 任务 I
docs/final-sprint/    本冲刺文档与证据
```

`packages/core/sources.txt` 仍是共享 C 源文件的唯一清单；新增核心文件必须登记，并同步修改 `packages/core/CMakeLists.txt` 与 `scripts/build-wasm.ps1` 中写死的文件数断言。

## 3. C 核心扩展

### 3.1 扩展配置（`demo_base.h`，A1）

```c
#define DEMO_PERK_COUNT 12u
#define DEMO_PERK_OFFER_SIZE 3u
#define DEMO_PERK_MAX_LEVEL 3

typedef enum DemoStudentPolicy {
    DEMO_STUDENT_POLICY_SCRIPT = 0, /* 默认：现有脚本，行为逐位不变 */
    DEMO_STUDENT_POLICY_NN = 1      /* 模型槽未就绪时回退脚本 */
} DemoStudentPolicy;

typedef struct DemoExtConfig {
    int32_t student_policy;          /* DemoStudentPolicy */
    int32_t student_nn_mix_permille; /* 0..1000：NN 策略下，每次决策以该概率用 NN，否则用脚本（抽 bot_rng）。连续难度旋钮 */
    int32_t perks_enabled;           /* 0/1 */
    int32_t perk_first_wave;         /* 清完第几波后首次给强化；perks_enabled 时默认 1 */
    int32_t perk_every_waves;        /* 之后每清几波给一次；默认 2 */
    int32_t perk_auto_pick_ticks;    /* 超时自动选第 1 项；默认 600 */
    int32_t reinforce_enabled;       /* 0/1：是否处理对决增援 */
    int32_t reinforce_preview_ticks; /* 增援公开预告；默认 120 */
    float perk_magnitude[DEMO_PERK_COUNT];
} DemoExtConfig;
/* DemoConfig 末尾追加： DemoExtConfig ext;  demo_config_init 将其全部置零，
 * 再填入 perk_first_wave=1, perk_every_waves=2, perk_auto_pick_ticks=600,
 * reinforce_preview_ticks=120 与 perk_magnitude 默认值（开关仍为 0）。 */
```

### 3.2 参数表（`core/param_table.c/.h`，A1）

平衡补丁、自动平衡搜索空间、服务器校验、文档四者共用同一张表。键名稳定、只追加不重排（下标即 ID）。

```c
typedef struct DemoParamInfo {
    const char *key;      /* 例 "ring.cost" */
    int32_t is_int;       /* 1 = 写入时四舍五入到整数 */
    float hard_min, hard_max; /* 合法硬边界：超出则 demo_param_set 返回 false */
    float tune_min, tune_max; /* 自动平衡允许搜索的区间，必须落在硬边界内 */
} DemoParamInfo;

uint32_t demo_param_count(void);
const DemoParamInfo *demo_param_info(uint32_t index);     /* 越界返回 NULL */
int32_t demo_param_find(const char *key);                 /* 找不到返回 -1 */
float demo_param_get(const DemoConfig *cfg, uint32_t index);
bool demo_param_set(DemoConfig *cfg, uint32_t index, float value);
/* 对“全部参数当前值 + ext 开关 + 场地尺寸 + version”做 FNV-1a 32 位哈希；
 * 用规范化的小端字节序列，原生与 Wasm 结果必须一致。 */
uint32_t demo_config_hash(const DemoConfig *cfg);
```

必须登记的键（A1 可在此基础上追加，但不得改名）：

- 每招（前缀 `ring.` `course.` `mine.` `shower.`）：`cost`、`windup_ticks`、`active_ticks`、`bullet_speed`、`wave_count`、`wave_interval_sec`，以及**手动瞄准路径实际读取**的几何字段（如 `manual_shots_per_wave`、`manual_arc_span_deg`、`corridor_width`、`lane_spread_px`、`manual_density_pitch_px`、`gap_span_deg`；只登记该招确实会读到的字段，并在 `docs/final-sprint/params.md` 写明每个键影响什么）。
- 全局：`boss.hp`、`boss.speed`、`boss.hurt_invuln_ticks`、`student.hp`、`student.speed`、`student.fire_interval_ticks`、`student.bullet_speed`、`energy.max`、`energy.start`、`energy.regen_per_sec`、`boss_bullet.radius`。
- 强化：`perk.<key>.magnitude`（12 个，键见 §3.4）、`perk.first_wave`、`perk.every_waves`。
- AI 难度：`student.nn_mix_permille`。

任何参数组合写入后 `demo_config_validate` 必须仍然通过；硬边界要据此选取。`sim --dump-params` 以 JSON 打印整张表及默认值（供 Python、服务器与文档生成）。

### 3.3 扩展步进（`world.h` / `world.c`，A1）

```c
typedef struct DemoExtInput {
    uint8_t perk_choice;   /* 0 = 不选；1..3 = 选当前公开的第几项 */
    uint8_t reinforce_add; /* 本 tick 新入队的增援数，0..8 */
} DemoExtInput;

typedef struct DemoStudentOverride {
    uint32_t mask;                            /* 第 i 位为 1：该学生本 tick 直接采用 action[i] */
    StudentAction action[DEMO_MAX_STUDENTS];
} DemoStudentOverride;

/* world_step(w, in) 必须等价于 world_step_ex(w, in, NULL, NULL)。 */
void world_step_ex(World *world, const BossInput *input, const DemoExtInput *ext,
                   const DemoStudentOverride *students);
```

`World` 末尾追加 `WorldExt ext;`（强化等级、当前公开的强化选项、增援队列与预告、`DemoRunStats`、独立的 `perk_rng` 流）。`World` 必须保持无指针、可整体 `memcpy`。override 生效时每 tick 直接采用外部动作，不看决策周期（训练环境自己按 6 tick 重复动作）。

### 3.4 强化（`core/perks.c/.h`，A1）

每清够波数后，在出生预告阶段公开 3 个互不相同、等级未满的强化（用 `perk_rng`，只由种子决定）。有未选强化时下一波不出生；选择通过 `DemoExtInput.perk_choice` 作为**输入**进入世界，因此可回放。超过 `perk_auto_pick_ticks` 自动选第 1 项。选定后若已过原出生时刻，则在 60 tick 后出生。强化直接修改本局 `world->cfg` 的对应字段（按硬边界夹紧），因此已锁定的攻击计划不受影响。

| id | key | 中文名 | 效果（m = `perk_magnitude[id]`） | 默认 m |
|---|---|---|---|---|
| 0 | `energy_regen` | 加课 | 能量回复 ×(1+m) | 0.20 |
| 1 | `energy_max` | 扩招 | 能量上限 +m，并立即回复 m 点 | 20 |
| 2 | `boss_heal` | 教学评估优秀 | Boss 血量上限 +1，并回复 m 点血 | 1 |
| 3 | `quick_windup` | 提前点名 | 四招预警时长 ×(1−m)，不低于 6 tick | 0.15 |
| 4 | `ring_density` | 桃李满园 | 桃李苑每波发数 +m | 4 |
| 5 | `course_tight` | 调课 | 课表通道宽度 ×(1−m) | 0.12 |
| 6 | `mine_wave` | 深挖 | 金矿波数 +m | 1 |
| 7 | `shower_wave` | 加时 | 淋浴波数 +m | 1 |
| 8 | `bullet_speed` | 快弹 | 四招弹速 ×(1+m) | 0.10 |
| 9 | `boss_speed` | 教授步伐 | Boss 移速 ×(1+m) | 0.10 |
| 10 | `boss_invuln` | 铁饭碗 | Boss 受击无敌时长 ×(1+m) | 0.40 |
| 11 | `kill_refund` | 挂科返点 | 每击倒一名学生返还 m×等级 点能量 | 4 |

id、key 与语义冻结；中文说明文案由网页任务维护。

### 3.5 对决增援（A1）

`reinforce_enabled` 时，`reinforce_add` 累加到队列（上限 32）。当波次处于进行中、没有正在预告的增援且队列非空：选一个空位（`student_count < 8` 时追加新槽位；否则取第一个已倒下的槽位复用，赋予新 ID），按现有出生安全规则选点并公开预告 `reinforce_preview_ticks`，到时出生、`students_deployed++`、队列减 1。预告期间清波则取消该次预告，队列保留。没有空位则等待。

### 3.6 对局统计（A1）

`DemoRunStats` 在每 tick 末尾由事件累加，字段至少包含：每招的 `accepted`、按原因的 `rejected`、`bullets`、`hits`、`kills`、`energy_spent`；全局的有移动输入的 tick 数、能量满而空闲的 tick 数、Boss 累计位移、每 tick 最近学生距离之和与样本数、首次受击 tick、最后一次击倒 tick。统计只读，不参与任何规则判定。

### 3.7 AI（`packages/core/ai/`，A2）

```c
/* ai_features.h —— 只使用公开信息；全部归一化到约 [-1,1] */
uint32_t ai_student_obs_dim(void);
uint32_t ai_boss_obs_dim(void);
#define AI_FEATURE_VERSION 1u
void ai_student_features(const World *world, uint32_t index, float *out);
void ai_boss_features(const World *world, float *out);

#define AI_STUDENT_ACTIONS 9      /* 0..7 八方向（同 student_bot 的 BOT_DIRS 顺序），8 = 停 */
#define AI_BOSS_MOVE_ACTIONS 9
#define AI_BOSS_SKILL_ACTIONS 5   /* 0 = 不出招，1..4 = 四招 */
#define AI_BOSS_AIM_ACTIONS 16    /* 第 k 项方向角 = k × 22.5° */
void ai_student_action_decode(int32_t action, StudentAction *out);
void ai_boss_action_decode(int32_t move, int32_t skill, int32_t aim, BossInput *out);
void ai_boss_skill_mask(const World *world, uint8_t mask[AI_BOSS_SKILL_ACTIONS]); /* 1 = 当前可出 */

/* nn_policy.h —— 两个全局只读模型槽；加载之外不写全局状态 */
#define AI_MODEL_SLOT_STUDENT 0u
#define AI_MODEL_SLOT_BOSS 1u
#define AI_MODEL_MAX_BYTES (1u << 20)
bool ai_model_load(uint32_t slot, const uint8_t *bytes, uint32_t size);
void ai_model_clear(uint32_t slot);
bool ai_model_ready(uint32_t slot);
uint32_t ai_model_hash(uint32_t slot);   /* 模型字节的 FNV-1a；空槽为 0 */
bool ai_model_forward(uint32_t slot, const float *obs, float *logits_out);

/* boss_ai.h */
typedef struct BossAiState { int32_t cooldown; BossInput held; uint64_t serial; } BossAiState;
void boss_ai_init(BossAiState *state, uint64_t seed);
/* kind 0 = 脚本（手动瞄准版：会走位躲弹、按能量与目标分布选招），1 = NN 槽（未就绪回退脚本）。
 * 每 6 tick 决策一次并保持移动；出招请求只在决策 tick 发出一次；有公开强化时立即选择。 */
void boss_ai_choose(const World *world, BossAiState *state, int32_t kind,
                    BossInput *out, DemoExtInput *ext_out);
```

观测建议构成（A2 可微调，但维度必须由 `ai_*_obs_dim()` 返回，且写进 `docs/final-sprint/ai-features.md`）：

- 学生：自身位置/血量/无敌/开火冷却/到四壁距离；Boss 相对位置、距离、血量、速度；攻击状态、招式 one-hot、阶段进度、计划原点与方向；按“最近逼近时间”排序的 12 发最具威胁 Boss 弹（相对位置、速度、逼近时间、脱靶距离）；最近 2 名同伴的相对位置；16 维配置条件块（各招弹速与费用、学生/Boss 移速、学生开火间隔、能量回复等的归一化值）。
- Boss：自身位置/血量/无敌/能量/到四壁距离；攻击状态与四招可用位；波次阶段；按距离排序的 8 个学生槽（存活、相对位置、距离、血量、速度、开火冷却）；16 发最具威胁学生弹；12 个强化等级；同一 16 维配置条件块。

配置条件块是第二环的关键：策略在随机化的配置下训练，因此补丁改数值后不必从零重训。

模型文件格式 **UDNN1**（小端）：`u32 magic=0x4E4E4455`、`u32 version=1`、`u32 role(0 学生/1 Boss)`、`u32 feature_version`、`u32 obs_dim`、`u32 n_hidden(1..3)`、`u32 hidden[3]`、`u32 n_heads(1..3)`、`u32 head_dim[3]`、`u32 reserved[4]`，随后依次为每个隐藏层的 `W[out×in]`（行主序 float32）与 `b[out]`，再依次为每个输出头的 `W`、`b`。隐藏层激活为 **ReLU**（不调用 libm，保证各平台一致），输出为各头 logits，推理取每个头的 argmax（并列取下标最小者；Boss 的出招头先按 `ai_boss_skill_mask` 屏蔽）。编译需禁用浮点收缩（GCC/Clang 加 `-ffp-contract=off`）。

`tools/train/udnn.py` 提供该格式的读写与 numpy 参考前向，A2 用它生成测试向量，原生测试断言 C 前向与 numpy 前向逐元素误差 < 1e-5。

学生 NN 挂接点：`students_think_and_move` 的决策处，`student_policy == NN` 且学生槽就绪时改用 NN（按 `student_nn_mix_permille` 与脚本混合）。

## 4. Wasm 桥接扩展（`packages/wasm/demo_bridge.c`，A3）

### 4.1 新增导出（全部以 `demo_ext_` 开头；已有导出不变）

| 导出 | 含义 |
|---|---|
| `uint32_t demo_ext_version(void)` | 返回 1 |
| `void demo_ext_setup_clear(void)` | 待用设置恢复为 cfg6 默认、全部扩展关闭 |
| `int demo_ext_setup_param(uint32_t index, float value)` | 写入待用设置的一个参数；成功 1 |
| `void demo_ext_setup_version(uint32_t version)` | 待用设置的配置版本号（补丁号，≥7）；0 = 保持 6 |
| `void demo_ext_setup_flags(uint32_t flags)` | bit0 强化、bit1 增援、bit2 学生用 NN |
| `uint32_t demo_ext_param_count(void)` / `const char *demo_ext_param_key(uint32_t)` | 参数表查询 |
| `float demo_ext_param_info(uint32_t index, uint32_t field)` | field：0 hard_min，1 hard_max，2 tune_min，3 tune_max，4 默认值，5 is_int，6 当前世界生效值 |
| `uint8_t *demo_ext_model_buffer(uint32_t slot, uint32_t size)` | 返回可写暂存区指针（size 超限返回 NULL） |
| `int demo_ext_model_commit(uint32_t slot, uint32_t size)` | 校验并装入模型槽；成功 1 |
| `uint32_t demo_ext_model_hash(uint32_t slot)` | 当前槽内模型哈希 |
| `void demo_ext_input(uint32_t perk_choice, uint32_t reinforce_add)` | 锁存到下一次 step 消费一次 |
| `int demo_ext_step_ai(uint32_t kind)` | 由 Boss AI 产生本 tick 输入并推进（kind 同 `boss_ai_choose`） |
| `const uint8_t *demo_ext_state(void)` / `uint32_t demo_ext_state_size(void)` | 扩展状态缓冲 |

待用设置在**下一次** `demo_reset` / `demo_reset_sized` 时生效并保持，直到 `demo_ext_setup_clear`。从未调用任何 `demo_ext_setup_*` 时，行为与今天完全一致。

### 4.2 构建

`scripts/build-wasm.ps1` 的导出列表追加上述函数并加 `-ffp-contract=off`。`CMakeLists.txt` 中链接桥接的原生目标同步可用。

### 4.3 扩展状态缓冲（u32 小端字）

| 字 | 内容 |
|---|---|
| 0 | magic `0x55445831` |
| 1 | 版本 1 |
| 2 | 字节数 |
| 3 | tick |
| 4 | 生效的 flags |
| 5 | `demo_config_hash` |
| 6 / 7 | 学生槽 / Boss 槽模型哈希 |
| 8 | 是否有公开强化（0/1） |
| 9–11 | 公开的强化 id（无则 0xFFFFFFFF） |
| 12 | 已选强化次数 |
| 13 | 增援队列长度 |
| 14 | 增援预告是否进行中 |
| 15 | 增援出生 tick |
| 16–17 | 增援预告点 x、y（f32） |
| 18–29 | 12 个强化等级 |
| 30 | 强化选择剩余 tick（无则 0） |
| 31 | 保留 0 |
| 32–79 | 每招 12 字 ×4：accepted、rejected_no_energy、rejected_busy、rejected_geometry、bullets、hits、kills、energy_spent、保留 ×4 |
| 80–95 | 全局统计 16 字：move_ticks、energy_full_idle_ticks、boss_hits_taken、boss_distance(f32)、nearest_dist_sum(f32)、nearest_samples、first_boss_hit_tick、last_knockdown_tick、保留 |

共 96 字 = 384 字节。

## 5. 共用 JS 模块（`packages/shared/`，A3）

纯 ESM（`.mjs` + 同名 `.d.ts`），浏览器与 Node 均可直接导入，无依赖。

- `modes.mjs`：`FLAG_PERKS=1`、`FLAG_REINFORCE=2`、`FLAG_STUDENT_NN=4`；模式名常量 `classic | standard | daily | duel | gallery | tutorial`。
- `extState.mjs`：`decodeExtState(bytes)`。
- `replay.mjs`：

```
回放 = { header, body }
header（JSON）= { v:1, mode, seedLo, seedHi, students, fieldW, fieldH, flags,
                  patchVersion, configHash, studentModelHash, bossModelHash,
                  ticks, endStatus, clientKills, outcome:'dead'|'abandon' }
body = 游程编码的逐 tick 记录：[u16 重复次数][20 字节记录]…
记录 = f32 moveX, f32 moveY, f32 aimX, f32 aimY, u8 attacks, u8 aimValid, u8 perkChoice, u8 reinforceAdd
```

规范化规则：`attacks == 0` 时 `aimValid = 0` 且 `aimX = aimY = 0`；`pointerValid` 一律不记录、步进时传 0。**对局时必须“先规范化、再用规范化后的记录步进、再写入回放”**，保证回放与实况逐位一致。提供 `ReplayRecorder`、`encodeReplay`、`decodeReplay`、`runReplay(coreExports, replay, setup)`（按 §4 的导出重放并返回最终击倒数、tick、状态、扩展统计）。

`flags` 的 bit2（学生 NN）开启时，回放只在装入了哈希一致的模型后才可复算；服务器按 `studentModelHash` 取自己库里的模型，不信任客户端传来的任何权重或参数。

## 6. 游戏模式（网页）

| 模式 | 规则 | 场地 | 排行榜 |
|---|---|---|---|
| `classic` 经典 | cfg6 原规则，无补丁、无强化、脚本学生 | 随窗口 | 无（基线与回归测试用；URL `?baseline=1` 强制进入） |
| `standard` 标准（默认） | 当前补丁 + 强化；学生 AI 档位可选，默认“系统推荐”并在界面写明 | 随窗口 | 无 |
| `daily` 每日一考 | 当前补丁 + 强化；全服同一种子；学生档位固定 | 固定 960×720 | 每日榜 + 总榜 |
| `duel` 内卷对决 | 当前补丁 + 强化 + 增援；双方同种子；对手是真人或 AI Boss | 固定 960×720 | 胜负记录 |
| `gallery` AI 图鉴 | 观看各代 AI 对打 / 幽灵回放 | 固定 | — |
| `tutorial` 新手引导 | 1 名慢速学生的引导局 | 随窗口 | — |

排行榜排序：击倒数降序，其次用时（tick）升序。GPA 公式不变。

## 7. 服务器（`apps/server/`，S）

Node ≥ 22.13，纯 ESM JavaScript，依赖只允许 `ws`；数据库用内置 `node:sqlite`。单进程、单文件数据库，面向 2 核 2 GB 的 VPS（systemd 限制内存与 CPU）。同时负责托管构建好的网页（同源，避免混合内容问题）。

```
GET  /api/health
GET  /api/meta            → { serverTime, patch, models:{student:[…],boss:[…]}, daily:{date,seedLo,seedHi}, tiers:[…] }
POST /api/players         { nickname } → { playerId, token, nickname }
POST /api/runs            (Bearer token) { header, replay(base64) }
                          → { runId, verified, kills, gpaHundredths, ticks, rank:{daily,all}, personalBest,
                              persona:{id,name,scores}, recommendation:{tier,mix,reason} }
GET  /api/leaderboard     ?mode=&scope=all|daily&date=&limit= → { entries:[{rank,nickname,kills,gpaHundredths,ticks,patchVersion,runId,isBot}], me }
GET  /api/runs/:id        → { header, replay(base64) }      （幽灵回放）
GET  /api/patches         → [{ version,name,notes,createdAt,source,diff:[{key,from,to}],evidence }]
GET  /api/models/:id      → 模型字节
GET  /api/insight         → { players, humanRuns, botRuns, patternShare, personaShare, updatedAt }
GET  /api/recommend       (Bearer token) → { tier, mix, reason, arm }
—— 管理端（Bearer ADMIN_TOKEN，仅实验室使用）——
POST /api/admin/patches   { version,name,notes,params:[[key,value]…],evidence,source }
POST /api/admin/models    ?role=&gen=&name=  （请求体为 UDNN1 字节）
GET  /api/admin/export    ?since=  → NDJSON（每局：头部、复算统计、行为特征、玩家、isBot）
POST /api/admin/insight   { centroids, personaNames, banditPriors, patternWeights }
WS   /ws
```

- **成绩复算**：服务器在工作线程里加载同一份 `demo-core.wasm`，按回放头部找到自己库里的补丁与模型，重放后以复算结果为准入榜；`configHash`、模型哈希或结果不符则拒绝。所有上榜与统计数据都来自复算，不来自客户端自报。中途弃局也上传（`outcome:'abandon'`），不入榜但进入行为数据。
- **对决房间**（WS，JSON 消息）：`create` → `room{code}`；`join{code}`；`ready`；服务器发 `start{seedLo,seedHi,startAt,patchVersion,flags,tier}`；客户端 ≤5 Hz 发 `progress{tick,hp,kills,wave,energy}`，服务器转发为 `peer{…}`；清波发 `waveClear{wave}`，服务器给对手发 `reinforce{count:1}`；`dead{kills,ticks}`；服务器发 `result{winner,you,peer}`；`rematch`；掉线发 `peerLeft`。胜负：双方都倒下后击倒数多者胜；一方倒下且另一方击倒数已超过时立即结束；5 分钟封顶按击倒数判。
- **在线推荐**（第三环的在线部分）：每名玩家维护行为特征滑动均值；按实验室下发的质心做最近质心画像；用汤普森采样在“学生档位 × NN 混合比例”的臂上选下一局配方，回报由隐式信号合成（是否 60 秒内再开一局、是否弃局、死亡时间是否落在目标区间）。
- 机器人数据：带 `isBot` 标记的玩家与对局在所有统计接口中单独计数，默认不进真人榜。

## 8. 训练环境（`tools/train/env/`，E）

基于同一 C 核心的批量环境动态库 `danmaku_env`（MinGW GCC + OpenMP；Linux 同源码可编），供 Python 通过 ctypes 调用。两侧动作都可由外部给出，也可由 C 内部策略（脚本或模型槽）给出；内部按 6 tick 帧跳步；局终自动重置；支持逐环境参数随机化（在 `tune_min..tune_max` 内采样并写入配置条件块）；奖励在 C 内由事件按可配置权重合成（权重不同即得到风格不同的“人格”策略）。头文件 `danmaku_env.h` 由任务 E 定稿，并提供 `tools/train/danmaku_vec.py` 适配器实现任务 T 定义的 `VecEnv` 协议。

同目录提供评估器可执行文件 `danmaku_eval`：给定参数向量、模型文件、种子集，在 C 内多线程跑完整对局并输出 JSON 指标（每招使用占比、单位能量击倒、拒绝率、Boss 存活 tick 分布、击倒数、GPA），供第二、三环使用。

## 9. 验收口径

每个任务交付时必须给出：改了哪些文件、实际运行的验证命令与真实输出摘要、与本契约的偏差、未解决的问题。没有运行过的验证不得写“通过”。
