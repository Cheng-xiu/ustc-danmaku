# 最终冲刺接口契约（2026-12-08 冻结，2026-12-09 第 1–9 次修订；第 10 次修订随分支 `feat/econ-v2` 合并生效）

本文件是最终冲刺期间所有代理与开发者的唯一接口依据。实现与本文不一致时，先改本文并通知母代理，不得各自发挥。
状态标注沿用 `AGENTS.md`：**规划 / 已实现 / 已验证** 三者严格区分。原文写下时全部属于“规划”；修订中标注“第 1 波实测”的条目来自第 1 波已审查的实现与验证报告，其余新增内容（学生 AI 档位、网页内容嵌入、每日一考白名单等）在第 1 次修订时仍属“规划”。第 2 次修订中标注“第 2 次修订”的条目按当时工作区代码核对写入，均为**已实现**；是否已验证以各条注明的实测为准。第 3 次修订同样只写已落地内容。

## 修订记录

### 2026-12-09 第 1 次修订

第 1 波（A1/A2/A3/S/T/J 与 F1 修复）完成后，按已审查接受的实测偏差同步本文，并补充第 2 波需要的接口。逐条如下：

1. **§2 源文件清单**：`packages/core/sources.txt` 现为 23 行（核心 19 个 + AI 4 个，读文件确认）。原因：A1/A2 新增 `param_table.c`、`perks.c`、`reinforce.c`、`run_stats.c`、`ai_features.c`、`nn_policy.c`、`boss_ai.c`，原文没有写实际数目。
2. **§3.2 参数表**：实为 62 键（以 `sim --dump-params` 与 `params.md` 为准）。未登记 `gap_span_deg`（手动瞄准路径不读取）；另登记了 `manual_entry_inset_px`、`mine.spawn_safety_radius` 等手动路径真实读取的字段。新增 `demo_param_default`、`demo_param_set_clamped`；`demo_param_set` 写入后若配置不再合法则拒绝。原因：原文的键名示例是推测，A1 按“只登记手动路径实际读取的字段”核对代码后得出。
3. **§3.2 新增“补丁应用顺序”**：参数值一律是 960×720 参考场地上的数值；必须先在默认配置上写参数，再调用 `demo_config_set_field_size` 缩放。原因：先缩放再写时，窄场地上 `course.lane_spread_px` 的调参上界会被拒绝（A1 `test_ext_edges` 在 8 种场地验证了“先写后缩放”恒成功）。注意：第 1 波 `packages/wasm/demo_bridge.c` 的 `build_config` 仍是“先缩放、后写参数”，与本条不一致，需由桥接所有者修正（见 §4.1）。
4. **§3.1 / §3.4 调课改语义（F1）**：`course_tight` 由“课表通道宽度 ×(1−m)，默认 0.12”改为“课表费用 ×(1−m)，默认 m=0.20”。原因：手动路径里通道宽度只做可行性校验，并不改变可通行宽度，旧效果实际无效。默认配置哈希因此由 1770495432 变为 759189668。
5. **§3.4 强化公开规则（F1）**：候选池排除“不会产生任何变化”的强化，可选不足 3 个时按实际数量公开，0 个时不公开、不阻塞出生。原因：旧规则会公开已到硬边界、选了也无效的强化（例如金矿波数已到上界时的深挖）。
6. **§3.6 统计字段类型**：`boss_distance`、`nearest_dist_sum` 内部为 double、导出为 f32；`first_boss_hit_tick`、`last_knockdown_tick` 内部无值为 −1，导出为 0xFFFFFFFF。原因：长局 float 累加丢精度；补全原文未写的无值表示。
7. **§3.7 AI**：观测维度定为学生 140、Boss 232；模型加载校验比原文更严；附加公开函数列表；只有 Boss 出招头有掩码；学生出生帧速度在根因处修复（F1，见 §3.7 末尾）；新增实测事实“脚本 Boss 对脚本学生几乎不死”，训练与评估不得只用脚本学生作对手。
8. **§4.1 / §4.3 桥接**：追加导出 `demo_ext_model_clear`、`demo_ext_last_input`、`demo_ext_last_input_size`；每招第 8 字（组内偏移 8）为 `rejected_no_target`；`demo_reset_sized` 在待用参数于新场地非法时返回 0 并保持原对局。原因：重放需要清空模型槽；Boss AI 驱动的对局要靠最后一条输入记录录回放；原保留字被用于“没有存活学生”的拒绝计数。
9. **§5 共用 JS 模块**：回放头增加可选 `params`；规范化规则补全；`ReplayRecorder` 接口为 `push` / `recordBytes`；**服务器复算必须传 `setup.expectedConfigHash`**；`packages/shared` 另有 `coreSetup.mjs`。原因：头部的 `params` 与 `configHash` 都来自客户端，二者自洽不代表规则是服务器认可的那一套。
10. **§6 模式表**：表不变，补一句 standard/daily/duel 的强化与补丁按 §3.2 顺序施加。
11. **§7 服务器**：补全 WS 消息格式、对决胜负判定（平局、掉线）、`POST /api/runs` 的 `replay` 编码、每日一考白名单与诚信说明。原因：第 1 波 S 实现中这些是自行选定的口径，现经审查纳入契约。
12. **§8 训练环境**：VecEnv 协议以 `tools/train/vecenv.py` 为准；特征取于 `world_step_ex` 之后；环境应提供 `infos['final_alive']`；逐环境不同对手通过 `nn_policy` 的模型句柄附加接口（任务 E 新增，规划）实现，不用全局槽。
13. **新增 §6.1 学生 AI 档位**、**§6.2 网页内容嵌入**（规划）。

### 2026-12-09 第 2 次修订

第 2 波（E/E2、W1、S2 等）、第 2.5 波（W2–W4）与第 3 波 A 组（H1/H2/H3、B、I）完成后，按代码与已审查的验证报告同步本文。只写已经落地的内容；逐条如下：

1. **§3.7 Boss AI 可调强度与人格（已实现）**：`BossAiState` 末尾追加 `pending_count`、`pending_move[BOSS_AI_MAX_REACTION]`（任务 E2，反应延迟队列）；新增 `BossAiTuning`（E2 的 5 个强度旋钮 + H2 的 `skill_bias[4]`、`perk_pref`、`energy_gate`、`pref_distance_px`）、`boss_ai_choose_ex`、强度预设 4 个（`script/skilled/casual/novice`）与人格预设 8 个。默认调参与原 `boss_ai_choose` 逐 tick 一致（`test_ai_boss` 与 H2 验证代理的新旧 `boss_ai.c` 逐 tick 对照）。
2. **§4.1 桥接（已实现并验证）**：`build_config` 已于任务 H2 改为 §3.2 的“先写参数、后缩放”，第 1 次修订记录的不一致已消除；非 960×720 场地且带补丁参数的配置哈希因此变化。新增 6 个 Boss 调参导出（`demo_ext_setup_boss_tuning` 等）。
3. **§3.4 调课语义**：第 1 次修订已改为“课表费用 ×(1−m)，默认 0.20”，本次核对 §3.4 表格与正文均已同步，无需再改。
4. **§5 `coreSetup.mjs`**：追加 Boss 调参包装函数（只新增，原 API 不变）。
5. **§6 排行榜排序**：击倒数相同时，击倒数 > 0 按 tick 升序，**0 击倒按 tick 降序（存活越久越靠前）**；最后 runId 升序。个人最佳同一口径（任务 H3）。
6. **新增 §6.3 网页应用接口**：`ScreenAppApi` 正式接口（任务 H1），取代第 2.5 波的过渡接线。
7. **§7 服务器（任务 H3）**：去重口径改为“同一玩家”（`(player_id, fingerprint)` 唯一）；每日一考的“搬运局”入库但不入榜（`countedReason:'copied_replay'`）；`isBot` 玩家可附带 `botMeta`；`/favicon.ico` 无图标时回 204；`GET /api/admin/export` 字段表以 `apps/server/README.md` 为准。
8. **§8 训练环境（任务 E/E2）**：模型句柄接口已实现；学生角色的脚本 Boss 对手可按权重混合强度预设；学生角色有势能型接近塑形。
9. **新增 §8.1 第二环 / 第三环工具**：`tools/balance/`、`tools/insight/` 的位置与数据流；人类项只用真人数据。

### 2026-12-09 第 3 次修订

第 3 波 B 组（TRI 学生档位定档、D VPS 部署、UX 可玩性审查、R 报告骨架）完成后，按工作区代码、已审查的验证报告与母代理决定同步本文。只写已经落地的内容；逐条如下：

1. **§7 搬运局（母代理确认保留）**：每日一考的“搬运局”规则（别的玩家已上传同指纹、且本局有实际操作时照常入库但 `counted:false`、`countedReason:'copied_replay'`）由母代理确认保留，目的是防止把 `GET /api/runs/:id` 公开的回放搬到自己名下上榜；去掉原“母代理待确认”字样，规则与副作用说明不变。
2. **§6.1 学生档位已定档（已实现）**：t1–t4 已挂上训练出的学生模型，来源（训练运行与更新号）、模型文件与 FNV-1a 哈希以 `apps/web/src/content/tiers.json` 为准，模型文件在 `apps/web/src/content/models/`，构建时按 §6.2 以 base64 内嵌单文件；四档 `mixPermille` 均为 1000。选档口径与评估见 `docs/final-sprint/training-log.md`（全部为 AI 虚拟玩家对局数据）。`tiers.json` 每项另有只供人看的 `source`、`trainUpdates`、`trainEnvSteps` 键，网页与服务器的 `validateTiers` 忽略它们，对外下发的形状仍是 `{id,name,studentModelHash,mixPermille}`。“尚未训练则回退脚本学生并写明”的规则继续有效：服务器库里没有对应模型时，`/api/meta` 仍按 `studentModelHash: null` 下发（`apps/server/src/tiers.mjs` 的 `effectiveTiers`）；线上同步状态见 `docs/final-sprint/deploy-log.md`。
3. **§6.3 两处行为变化（确认保留）**：离线本地估计经 `setRecommendation` 写入“系统推荐”，以及 `selectMode` 改选别的档位时不继承推荐档位的混合比例。二者只影响 standard 模式与人机对决的档位推荐和选择，界面写明“本地估计”及原因、玩家可手动改，不改变核心规则、计分或排行榜模式，按合理的界面行为调整确认保留。
4. **§7 部署形态（已实现，已在 VPS 外网冒烟）**：服务器部署在荷兰 VPS，网页与接口同源托管于 `http://82.47.146.198`（只开 80/tcp，无域名、无 HTTPS；GitHub Pages 的 HTTPS 版连不了它，定位为离线版）。由 systemd 单元 `apps/server/deploy/danmaku.service` 以无登录、无 sudo 的 `danmaku` 用户运行，资源上限为 MemoryHigh 400M / MemoryMax 512M、CPUQuota 60%、Nice 10、低 IO 优先级、TasksMax 64，并带 `ProtectSystem=strict` 等沙箱；每个 release 自带网页单文件与复算 Wasm，`deploy.sh` 部署、健康检查失败自动回滚、`rollback.sh` 手动回滚。做法见 `apps/server/deploy/DEPLOY.md`，每次部署的真实记录见 `docs/final-sprint/deploy-log.md`。线上目前只有 AI 虚拟玩家（`isBot`）数据。

### 2026-12-09 第 4 次修订

第 4 波 A 组（新手默认档位、过期测试修正、证据归档、线上 NN 档位复算与机器人灌数）完成后同步本文，只写已落地内容：

1. **新手默认档位（已实现，已由本地单元、接口与浏览器测试验证；服务器侧规则部署状态见 `deploy-log.md`）**：这是母代理按“可玩性优先”作出的推荐默认值调整，不改核心规则、计分，排行榜模式不受影响。
   - 离线：本机没有 standard 已结束局时，系统推荐 t0；之后按最近 3 局（同档位、Boss 倒下）的中位每分钟击倒与中位存活逐档升降，每次最多一档。升档：每分钟击倒中位 ≥ 8 且存活中位 ≥ 90 秒；降档：每分钟击倒中位 < 1.5 或存活中位 < 45 秒。依据是 `training-log.md` 中 AI 虚拟玩家对 casual Boss 的评估（每分钟击倒 t0 20.86、t1 6.04、t2 0.69、t3 0.54、t4 0.45），线上尚无真人数据，上线后需重新校准。仍经 §6.3 的 `setRecommendation` 注入，来源标注仍为 local。
   - 服务器：冷启动只推 t0，相对上一局最多升一档；汤普森默认先验向易档倾斜（t0 [4,1]、t1 [3,1]、t2 [1.5,1]、t3 与 t4 [1,1]），实验室经 `/api/admin/insight` 下发的 `banditPriors` 优先；推荐原因固定句不变。
2. **证据归档**：小型证据文件归档于 `docs/final-sprint/evidence/`（`train/`、`balance/`、`insight/`，含 `MANIFEST.json` 与 README），由 `tools/report/archive_evidence.py` 生成；全部是 AI 虚拟玩家数据。Boss 阶段一训练结束后需重跑。
3. **线上验证与灌数（AI 虚拟玩家数据，无真人数据）**：t1–t4 四个 NN 档位在 VPS 上各至少 1 局完整局通过服务器复算；机器人灌数 80 局复算全部通过；第三环质心用线上同款档位重跑后推送（质量偏弱，只作起步先验）。详见 `deploy-log.md`。
4. 测试按 v6 现状修正：`fullscreen-smoke` 改走 `?baseline=1`、配置 v6、ABI 5，按键鼠“只瞄准、按住预瞄、松手发射”重写。

### 2026-12-09 第 5 次修订

第 4 波 B 组（Boss 终评与内嵌、正式平衡补丁 v7、Boss 在 v7 下续训）完成后同步本文，只写已落地内容；全部对局数字是 AI 虚拟玩家数据，没有真人数据：

1. **Boss 模型内嵌（已实现并验证）**：`apps/web/src/content/models/boss-b1_07630.udnn`（Boss 阶段一第 7630 次更新，200892 字节，FNV-1a 3073173865，sha256 `4e3179c75f30a4956ead2234e59dc63087b9ba94b7f270243f15c2c7d9f45d4e`）已内嵌；人机对决的对手与 AI 图鉴的 Boss 选项按顺序尝试装入该模型，被核心接受就用 NN Boss，没有模型或被拒绝时回退脚本 Boss 并清空模型槽。模型文件名须保持 `b<阶段>_<更新次数>` 格式（界面标题据此生成）。服务器模型库中为 role `boss`、gen 7630（id 5），回放头 `bossModelHash` 用于复算取字节。该 NN Boss 的四招只用课表与淋浴，桃李苑与金矿接受次数为 0（终评证据 `evidence/train/boss-final/`，说明见 `training-log.md`），对真人学生的表现完全未验证。`?baseline=1` 经典模式不受影响。
2. **正式补丁 v7「教学改革第 1 版」（已实现并验证）**：版本号 7、30 个参数，补丁文件 sha256 前 16 位 `964672d63bb73a07`；2026-12-09 已推送到 VPS（`/api/meta` 的 patch 为 version 7）并内嵌到网页（`apps/web/src/content/patch.json`）。网页侧配置哈希：标准模式（场地 1137×608）1652161092，每日一考 1658368999，经典模式默认 759189668 不变。证据归档于 `docs/final-sprint/evidence/balance/v7/`。已知局限见 `balance.md` §12.7–§12.8：NN Boss 在 v7 下未重新适应、Boss 死亡率明显下降（难度目标不含 boss_dead_rate）、NN 对 NN 有效不同局数偏低、30 个键全变、选择与显著性检验共用留出种子。
3. **Boss 在 v7 下续训 b2（已实现，已训完）**：训练环境 Python 适配层新增 `patch` 字段（未改 C 与 packages/core）；b2 自 b1 终点续训 2289 次更新（约 3 亿步）。结果：NN Boss 仍不使用桃李苑与金矿（接受次数 0），失衡未缓解，作为 v8 的证据；b2 模型未选用、未内嵌。训练环境读出的配置哈希 539111822 与网页版本号 7 的 1658368999 仅差补丁版本号（版本号只进哈希），非字面相等。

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
packages/shared/      Web 与服务器共用的纯 ESM（回放、扩展状态解码、模式位、coreSetup）—— 任务 A3
apps/web/src/audio/, apps/web/src/render/      音效与打击感 —— 任务 J
apps/web/src/app/, wasm/, main.ts, ui/hud.*    网页基础（模式/会话/录制/菜单）—— 任务 W1
apps/web/src/content/                          构建时嵌入的补丁/档位/模型（§6.2；加载归 W1，文件内容由训练/平衡任务替换）
apps/web/src/net/, apps/web/src/ui/screens/    联网与各功能屏 —— 任务 W2..W4
apps/server/          Node 服务器 —— 任务 S
tools/train/          训练（C 批量环境 + Python PPO）—— 任务 T（PPO）与 E（环境）
tools/balance/        第二环：自动平衡 —— 任务 B
tools/insight/        第三环：玩家倾向建模 —— 任务 I
docs/final-sprint/    本冲刺文档与证据
```

`packages/core/sources.txt` 仍是共享 C 源文件的唯一清单；新增核心文件必须登记，并同步修改 `packages/core/CMakeLists.txt` 与 `scripts/build-wasm.ps1` 中写死的文件数断言。**第 1 波实测**：清单现为 23 行（`core/` 19 个，`ai/` 4 个）。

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

uint32_t demo_param_count(void);                          /* 第 1 波实测：62；经济系统 v2（第 10 次修订）：67 */
const DemoParamInfo *demo_param_info(uint32_t index);     /* 越界返回 NULL */
int32_t demo_param_find(const char *key);                 /* 找不到返回 -1 */
float demo_param_get(const DemoConfig *cfg, uint32_t index);
bool demo_param_set(DemoConfig *cfg, uint32_t index, float value);  /* 越界/非有限/超硬边界，或写入后 demo_config_validate 不通过，都返回 false 且不改 cfg */
float demo_param_default(uint32_t index);                 /* 第 1 波追加：demo_config_init 的默认值 */
bool demo_param_set_clamped(DemoConfig *cfg, uint32_t index, float value); /* 第 1 波追加：先夹到硬边界再写（强化使用） */
/* 对“前 62 个参数当前值 + ext 开关 + 场地尺寸 + version”做 FNV-1a 32 位哈希，
 * ID >= 62 的键只在非零时以“键序号 + 值位模式”追加到尾部（第 10 次修订）；
 * 用规范化的小端字节序列，原生与 Wasm 结果必须一致。 */
uint32_t demo_config_hash(const DemoConfig *cfg);
```

必须登记的键（A1 可在此基础上追加，但不得改名）：

- 每招（前缀 `ring.` `course.` `mine.` `shower.`）：`cost`、`windup_ticks`、`active_ticks`、`bullet_speed`、`wave_count`、`wave_interval_sec`，以及**手动瞄准路径实际读取**的几何字段（只登记该招确实会读到的字段，并在 `docs/final-sprint/params.md` 写明每个键影响什么）。
- 全局：`boss.hp`、`boss.speed`、`boss.hurt_invuln_ticks`、`student.hp`、`student.speed`、`student.fire_interval_ticks`、`student.bullet_speed`、`energy.max`、`energy.start`、`energy.regen_per_sec`、`boss_bullet.radius`。
- 强化：`perk.<key>.magnitude`（12 个，键见 §3.4）、`perk.first_wave`、`perk.every_waves`。
- AI 难度：`student.nn_mix_permille`。

**第 10 次修订（经济系统 v2）**：表尾追加 ID 62..66 共 5 个 `econ.*` 键，整张表 67 键；哈希方案与冻结规则见修订记录第 10 次。**第 1 波实测（已实现）**：当时整张表共 62 键，以 `sim --dump-params` 的输出与 `docs/final-sprint/params.md` 为准。手动路径读取的几何字段实际为 `manual_shots_per_wave`、`manual_arc_span_deg`、`manual_entry_inset_px`、`manual_density_pitch_px`，以及按招式不同的 `corridor_width`（课表、淋浴）、`lane_spread_px`（课表）、`spawn_safety_radius`（金矿）。原文示例中的 `gap_span_deg` 手动路径不读取，**未登记**。默认配置哈希为 `759189668`（F1 改调课默认值之前为 `1770495432`）。

任何参数组合写入后 `demo_config_validate` 必须仍然通过；硬边界要据此选取。`sim --dump-params` 以 JSON 打印整张表及默认值（供 Python、服务器与文档生成）。

**补丁应用顺序（所有使用方必须遵守）**：补丁和参数向量里的值一律是 **960×720 参考场地**上的数值。构造对局配置的顺序固定为：

1. `demo_config_init` 得到默认配置，设置学生数；
2. 写扩展开关、补丁版本号，再按顺序 `demo_param_set` 写入全部参数（任一被拒绝即整体失败）；
3. 最后调用 `demo_config_set_field_size` 缩放到实际场地（它会把 `lane_spread_px`、淋浴弹数等按场宽缩放）。

网页（经 Wasm 桥接）、服务器复算、自动平衡与训练环境都按此顺序。反过来先缩放再写，窄场地上 `course.lane_spread_px` 的调参上界会被拒绝。固定 960×720 的模式两种顺序结果相同，随窗口场地的模式不同。（第 2 次修订：Wasm 桥接已于任务 H2 改为此顺序，见 §4.1；训练环境 `danmaku_env.c` / `danmaku_eval.c` 本来就是先写后缩放。）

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

每清够波数后，在出生预告阶段用 `perk_rng`（只由种子决定）从**候选池**中不放回抽取至多 3 个互不相同的强化公开。**候选池（第 1 次修订，F1 已实现并验证）**= 等级未满、且 `perks_would_change` 为真的强化：

- `perks_would_change` 是纯函数，不推进任何 RNG：在配置副本上试应用该强化的配置效果，比较参数表全部 62 个字段，至少一项改变才算有效；
- 扩招与教学评估优秀的即时回复按潜在量 `round(m) > 0` 计入（即使上限已到硬上界，只要 m 取整非 0 仍会公开）；
- 挂科返点比较 `round(m×(L+1))` 与 `round(m×L)`（L 为当前等级）。

可选不足 3 个时只公开实际数量，空位为 −1（扩展状态缓冲里为 0xFFFFFFFF，下游跳过空位）；0 个时不公开、不阻塞出生（与关闭强化的同种子对局逐字节一致）。

有未选强化时下一波不出生；选择通过 `DemoExtInput.perk_choice` 作为**输入**进入世界，因此可回放。超过 `perk_auto_pick_ticks` 自动选第 1 项。选定后若已过原出生时刻，则在 60 tick 后出生。强化直接修改本局 `world->cfg` 的对应字段（经 `demo_param_set_clamped` 按硬边界夹紧），因此已锁定的攻击计划不受影响。

| id | key | 中文名 | 效果（m = `perk_magnitude[id]`） | 默认 m |
|---|---|---|---|---|
| 0 | `energy_regen` | 加课 | 能量回复 ×(1+m) | 0.20 |
| 1 | `energy_max` | 扩招 | 能量上限 +m，并立即回复 m 点 | 20 |
| 2 | `boss_heal` | 教学评估优秀 | Boss 血量上限 +1，并回复 m 点血 | 1 |
| 3 | `quick_windup` | 提前点名 | 四招预警时长 ×(1−m)，不低于 6 tick | 0.15 |
| 4 | `ring_density` | 桃李满园 | 桃李苑每波发数 +m | 4 |
| 5 | `course_tight` | 调课 | **课表费用 ×(1−m)**，四舍五入，不低于 `course.cost` 硬下界 10（第 1 次修订） | **0.20** |
| 6 | `mine_wave` | 深挖 | 金矿波数 +m | 1 |
| 7 | `shower_wave` | 加时 | 淋浴波数 +m | 1 |
| 8 | `bullet_speed` | 快弹 | 四招弹速 ×(1+m) | 0.10 |
| 9 | `boss_speed` | 教授步伐 | Boss 移速 ×(1+m) | 0.10 |
| 10 | `boss_invuln` | 铁饭碗 | Boss 受击无敌时长 ×(1+m) | 0.40 |
| 11 | `kill_refund` | 挂科返点 | 每击倒一名学生返还 round(m×等级) 点能量 | 4 |

id、key 与语义冻结（调课语义已在第 1 次修订中按 F1 决定改为费用折扣，此后冻结）；中文说明文案由网页任务维护。默认配置下调课逐级费用为 50→40→32→26（F1 实测）。

已知边界（F1 报告，接受）：挂科返点在 `0 < m < 0.5` 时 0→1 级返还为 0，会被永久排除出候选池；默认 m=4、调参区间 1..8 不会触发，只在硬区间 0..20 的低端出现。

### 3.5 对决增援（A1）

`reinforce_enabled` 时，`reinforce_add` 累加到队列（上限 32）。当波次处于进行中、没有正在预告的增援且队列非空：选一个空位（`student_count < 8` 时追加新槽位；否则取第一个已倒下的槽位复用，赋予新 ID），按现有出生安全规则选点并公开预告 `reinforce_preview_ticks`，到时出生、`students_deployed++`、队列减 1。预告期间清波则取消该次预告，队列保留。没有空位则等待。

### 3.6 对局统计（A1）

`DemoRunStats` 在每 tick 末尾由事件累加，字段至少包含：每招的 `accepted`、按原因的 `rejected`、`bullets`、`hits`、`kills`、`energy_spent`；全局的有移动输入的 tick 数、能量满而空闲的 tick 数、Boss 累计位移、每 tick 最近学生距离之和与样本数、首次受击 tick、最后一次击倒 tick。统计只读，不参与任何规则判定。

**第 1 波实测（已实现）**：每招另有 `rejected_no_target`（没有存活学生时的拒绝，例如出生预告阶段出招）。`boss_distance`、`nearest_dist_sum` 内部为 `double`（长局累加不丢精度），经扩展状态缓冲导出为 f32。`first_boss_hit_tick`、`last_knockdown_tick` 内部为 `int32_t`，无值为 −1，导出为 u32 即 `0xFFFFFFFF`（`packages/shared/extState.mjs` 按此判“无”）。

### 3.7 AI（`packages/core/ai/`，A2）

```c
/* ai_features.h —— 只使用公开信息；全部归一化到约 [-1,1] */
uint32_t ai_student_obs_dim(void);   /* 第 1 波实测：140 */
uint32_t ai_boss_obs_dim(void);      /* 第 1 波实测：232 */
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

**第 1 波追加的公开函数与宏（附加式，已实现）**：`ai_cond_features`、`ai_cond_param_index` / `ai_cond_param_key`、`ai_aim_direction`、`ai_model_obs_dim`、`ai_model_logit_count`、`ai_argmax`；宏 `AI_MODEL_SLOT_COUNT`、`AI_MODEL_MAX_HIDDEN`（1024）、`AI_MODEL_MAX_LOGITS`、`AI_STUDENT_OBS_DIM`、`AI_BOSS_OBS_DIM`。具体签名以 `packages/core/ai/*.h` 与 `docs/final-sprint/ai-features.md` 为准。

观测建议构成（A2 可微调，但维度必须由 `ai_*_obs_dim()` 返回，且写进 `docs/final-sprint/ai-features.md`）：

- 学生：自身位置/血量/无敌/开火冷却/到四壁距离；Boss 相对位置、距离、血量、速度；攻击状态、招式 one-hot、阶段进度、计划原点与方向；按“最近逼近时间”排序的 12 发最具威胁 Boss 弹（相对位置、速度、逼近时间、脱靶距离）；最近 2 名同伴的相对位置；16 维配置条件块（各招弹速与费用、学生/Boss 移速、学生开火间隔、能量回复等的归一化值）。
- Boss：自身位置/血量/无敌/能量/到四壁距离；攻击状态与四招可用位；波次阶段；按距离排序的 8 个学生槽（存活、相对位置、距离、血量、速度、开火冷却）；16 发最具威胁学生弹；12 个强化等级；同一 16 维配置条件块。

第 1 波定稿：学生 140 维、Boss 232 维（`AI_FEATURE_VERSION 1`），逐维说明见 `ai-features.md`。

配置条件块是第二环的关键：策略在随机化的配置下训练，因此补丁改数值后不必从零重训。

模型文件格式 **UDNN1**（小端）：`u32 magic=0x4E4E4455`、`u32 version=1`、`u32 role(0 学生/1 Boss)`、`u32 feature_version`、`u32 obs_dim`、`u32 n_hidden(1..3)`、`u32 hidden[3]`、`u32 n_heads(1..3)`、`u32 head_dim[3]`、`u32 reserved[4]`，随后依次为每个隐藏层的 `W[out×in]`（行主序 float32）与 `b[out]`，再依次为每个输出头的 `W`、`b`。隐藏层激活为 **ReLU**（不调用 libm，保证各平台一致），输出为各头 logits，推理取每个头的 argmax（并列取下标最小者；Boss 的出招头先按 `ai_boss_skill_mask` 屏蔽，**只有该头有掩码**，移动与瞄准头不屏蔽）。编译需禁用浮点收缩（GCC/Clang 加 `-ffp-contract=off`）。

**加载严格校验（第 1 波实测，比原文更严；训练导出必须遵守）**：任一不满足则 `ai_model_load` 返回 false 且槽保持原样——大小在 `[68, 1 MiB]` 且与头部推出的长度精确相等；magic/version 正确；`role` 与槽位一致；`feature_version == AI_FEATURE_VERSION`；`obs_dim` 等于该角色编译期的 `ai_*_obs_dim()`；`n_hidden`、`n_heads` 在 1..3；未使用的 hidden/head 槽与 reserved 全 0；每个隐藏层宽度 1..1024；输出头布局与角色一致（学生 1 头 × 9；Boss 3 头 × 9/5/16）；全部权重有限。`tools/train/udnn.py` 不做这些检查，训练导出方必须自行保证。

`tools/train/udnn.py` 提供该格式的读写与 numpy 参考前向，A2 用它生成测试向量，原生测试断言 C 前向与 numpy 前向逐元素误差 < 1e-5。

学生 NN 挂接点：`students_think_and_move` 的决策处，`student_policy == NN` 且学生槽就绪时改用 NN（按 `student_nn_mix_permille` 与脚本混合）。

**出生帧速度（F1 已实现并验证）**：`world_initialize_student` 把 `student_prev_x/y` 同步为出生位置，学生在开局、波次与增援三处出生都经过它，因此特征里的学生速度在出生帧为 0，不会出现跨越出生点的伪速度。`ai_features.c` 的 `step_velocity` 直接用 prev，不再有特征层兜底；训练环境若自行做了出生帧速度兜底，可以删除。

**可调强度与人格（第 2 次修订，已实现）**：`boss_ai.h` 附加以下接口（具体区间与语义以头文件注释、`docs/final-sprint/ai-features.md` §7.1–§7.2 为准）：

```c
#define BOSS_AI_MAX_REACTION 8
typedef struct BossAiState {
    int32_t cooldown; BossInput held; uint64_t serial;   /* 原字段 */
    int32_t pending_count;                               /* 任务 E2 追加：反应延迟队列长度 */
    int8_t pending_move[BOSS_AI_MAX_REACTION];           /* 任务 E2 追加：已决定、尚未生效的移动 */
} BossAiState;
typedef struct BossAiTuning {
    float dodge_prob; int32_t reaction_decisions; float aim_noise_deg; float move_noise; float attack_rate; /* E2 */
    float skill_bias[DEMO_PATTERN_COUNT]; int32_t perk_pref; float energy_gate; float pref_distance_px;    /* H2 */
} BossAiTuning;
void boss_ai_tuning_default(BossAiTuning *out);
int32_t boss_ai_tuning_preset(int32_t id, BossAiTuning *out);   /* 0 script（=默认）1 skilled 2 casual 3 novice */
const char *boss_ai_tuning_preset_name(int32_t id);
bool boss_ai_tuning_is_default(const BossAiTuning *tuning);
void boss_ai_choose_ex(const World *world, BossAiState *state, int32_t kind, const BossAiTuning *tuning,
                       BossInput *out, DemoExtInput *ext_out);   /* tuning 为 NULL 等价于默认 */
int32_t boss_ai_persona_preset(int32_t id, BossAiTuning *out);  /* 0..7：莽夫、控场、精算、养生、桃李控、金矿控、乱按、均衡 */
const char *boss_ai_persona_name(int32_t id);                   /* ASCII 名，如 "brute" */
const char *boss_ai_persona_label(int32_t id);                  /* UTF-8 中文名 */
```

- 旋钮只作用于脚本决策（kind 0，或 kind 1 回退脚本时）；**例外**：强化选择对两种 kind 都走偏好表（NN Boss 没有强化头），所以 `perk_pref` 对 NN Boss 的强化选择也生效。
- 默认调参下与原 `boss_ai_choose` 逐 tick 一致、不多抽随机数；非默认值只用 `BossAiState.serial` 的 SplitMix64 流，仍然确定。越界值夹紧，NaN 当默认值。`BossAiTuning` 只能经 `boss_ai_tuning_default` / `boss_ai_tuning_preset` / `boss_ai_persona_preset` 初始化后再改字段（清零的 `skill_bias` 表示“四招都不选”）。
- 人格只保证行为风格不同，不保证强度；H2 统计（AI 虚拟玩家数据，对手为脚本学生）显示各人格强弱差别很大，用作对决或训练对手前需另行确认强度。

**对手强度的实测事实（第 1 波，AI 虚拟玩家数据）**：在默认配置、20 个种子上，脚本 Boss 对脚本学生 20 局全部撑满 600 秒（36000 tick 触顶），0/20 死亡。原因是脚本学生不预判、只朝当前位置开火。**训练与评估不得把脚本学生当作唯一对手**（需要 NN 学生、联赛历史模型或其他对手），该结果也不代表真人强度。

## 4. Wasm 桥接扩展（`packages/wasm/demo_bridge.c`，A3）

### 4.1 新增导出（全部以 `demo_ext_` 开头；已有导出不变）

| 导出 | 含义 |
|---|---|
| `uint32_t demo_ext_version(void)` | 返回 1 |
| `void demo_ext_setup_clear(void)` | 待用设置恢复为 cfg6 默认、全部扩展关闭（不清模型槽） |
| `int demo_ext_setup_param(uint32_t index, float value)` | 写入待用设置的一个参数；成功 1。越界、非有限、超硬边界或叠加既有参数后配置不合法则返回 0 且设置不变 |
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
| `void demo_ext_model_clear(uint32_t slot)` | **第 1 次修订追加**：清空模型槽（重放需要“当时槽为空”，上一局残留的全局模型会改变结果） |
| `const uint8_t *demo_ext_last_input(void)` / `uint32_t demo_ext_last_input_size(void)` | **第 1 次修订追加**：最近一次被接受的 step 的规范化输入记录（20 字节，回放体记录格式；size 恒为 20）。Boss AI 驱动的对局靠它录回放 |
| `int demo_ext_setup_boss_tuning(uint32_t preset_kind, uint32_t id)` | **第 2 次修订追加（任务 H2）**：待用 Boss 调参取一个预设。`preset_kind` 0 = 强度预设（0..3），1 = 人格预设（0..7）；未知返回 0 且不变 |
| `int demo_ext_setup_boss_tuning_field(uint32_t field, float value)` | **第 2 次修订追加**：逐字段覆盖待用调参。field 0 dodge_prob、1 reaction_decisions、2 aim_noise_deg、3 move_noise、4 attack_rate、5..8 skill_bias（桃李苑/课表/金矿/淋浴）、9 perk_pref、10 energy_gate、11 pref_distance_px；越界或非有限返回 0 |
| `float demo_ext_boss_tuning_get(uint32_t which, uint32_t field)` | **第 2 次修订追加**：which 0 待用、1 当前对局；参数非法返回 NaN |
| `uint32_t demo_ext_boss_tuned(void)` | **第 2 次修订追加**：当前对局是否用非默认调参（1 = `boss_ai_choose_ex`，0 = 原 `boss_ai_choose`） |
| `uint32_t demo_ext_boss_preset_count(uint32_t kind)` / `const char *demo_ext_boss_preset_name(uint32_t kind, uint32_t id)` | **第 2 次修订追加**：预设数（4 / 8，未知种类 0）与 ASCII 名 |

待用设置在**下一次** `demo_reset` / `demo_reset_sized` 时生效并保持，直到 `demo_ext_setup_clear`。从未调用任何 `demo_ext_setup_*` 时，行为与今天完全一致。待用参数在新场地尺寸下不合法时，`demo_reset_sized` **返回 0，且原对局保持可用**（第 1 波实测）。

Boss 调参（第 2 次修订）只影响 `demo_ext_step_ai` 驱动的对局；JS 驱动的对局、回放与服务器复算不需要它（AI 对局的回放记录的是 AI 产生的输入）。它同样在下一次**成功的** reset 时生效、保持到 `demo_ext_setup_clear`，而 `demo_ext_setup_clear` 也会把待用 Boss 调参恢复默认——`packages/shared` 的 `applySetup` 会先 clear，所以必须在 `applySetup` **之后**再选 Boss 预设。从未设置、clear 之后或选默认调参时，`demo_ext_step_ai` 仍调用原 `boss_ai_choose`，与改动前逐字节相同。

待用设置构造配置时遵守 §3.2 的补丁应用顺序。**第 2 次修订：已于任务 H2 修正并验证**——`build_config` 现为 init → 学生数 → flags → 补丁号 → 按顺序 `demo_param_set` → 最后 `demo_config_set_field_size`；不带补丁参数的路径仍是原来三步、逐字节不变（check-golden 46 项、test:core 36,010 份快照、默认哈希 759189668 不变）。`tests/web/ext-patch-order.mjs` 在 650×1063、1280×540、960×720 上核对 Wasm 与原生桥接逐字节一致，`web_bridge_probe` 另核对 1120×617 并证明哈希等于手工按契约顺序构造的配置。**非 960×720 场地且带补丁参数的配置哈希因此变化**（例：`course.lane_spread_px=148` 在 650×1063 为 920629990、1280×540 为 1290581787）；此前按旧顺序录下的这类回放需要重录或按新哈希复算（仓库内未发现写死此类哈希的夹具）。完整导出说明见 `docs/final-sprint/ext-abi.md`。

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
| 9–11 | 公开的强化 id（无或空位则 0xFFFFFFFF；公开不足 3 个时有空位，见 §3.4） |
| 12 | 已选强化次数 |
| 13 | 增援队列长度 |
| 14 | 增援预告是否进行中 |
| 15 | 增援出生 tick |
| 16–17 | 增援预告点 x、y（f32） |
| 18–29 | 12 个强化等级 |
| 30 | 强化选择剩余 tick（无则 0） |
| 31 | 保留 0 |
| 32–79 | 每招 12 字 ×4（组内偏移）：0 accepted、1 rejected_no_energy、2 rejected_busy、3 rejected_geometry、4 bullets、5 hits、6 kills、7 energy_spent、**8 rejected_no_target**（第 1 次修订，原为保留）、**9 本局被接受次数、10 当前有效费用、11 强化后的基础费**（第 10 次修订，原为保留） |
| 80–95 | 全局统计 16 字：move_ticks、energy_full_idle_ticks、boss_hits_taken、boss_distance(f32，内部 double)、nearest_dist_sum(f32，内部 double)、nearest_samples、first_boss_hit_tick（无则 0xFFFFFFFF）、last_knockdown_tick（无则 0xFFFFFFFF）；**88 当前有效能量上限、89 递增费封顶（未与基础费取大）**（第 10 次修订，原为保留）；90–95 保留 |

共 96 字 = 384 字节。

## 5. 共用 JS 模块（`packages/shared/`，A3）

纯 ESM（`.mjs` + 同名 `.d.ts`），浏览器与 Node 均可直接导入，无依赖。

- `modes.mjs`：`FLAG_PERKS=1`、`FLAG_REINFORCE=2`、`FLAG_STUDENT_NN=4`；模式名常量 `classic | standard | daily | duel | gallery | tutorial`。
- `extState.mjs`：`decodeExtState(bytes)`。
- `coreSetup.mjs`（第 1 次修订登记）：参数表查询、`applySetup(core, {flags, patchVersion, params})`（依次 clear → flags → 补丁号 → 参数，下一次 reset 生效）、模型装入/清空、读取扩展状态与最后一条输入记录。**第 2 次修订追加（任务 H2）**：常量 `BOSS_PRESET_KIND_STRENGTH=0`、`BOSS_PRESET_KIND_PERSONA=1`、`BOSS_TUNING_FIELDS`、`BOSS_STRENGTH_LABELS`、`BOSS_PERSONA_LABELS`，函数 `hasBossTuning`、`bossPresetList`、`setBossPreset`、`setBossTuning`、`readBossTuning`、`isBossTuned`（必须在 `applySetup` 之后调用，见 §4.1）。
- `replay.mjs`：

```
回放 = { header, body }
header（JSON）= { v:1, mode, seedLo, seedHi, students, fieldW, fieldH, flags,
                  patchVersion, configHash, studentModelHash, bossModelHash,
                  ticks, endStatus, clientKills, outcome:'dead'|'abandon',
                  params?: [[键或下标, 值]…] }   // 可选：推荐配方给出的覆盖，如 student.nn_mix_permille
body = 游程编码的逐 tick 记录：[u16 重复次数][20 字节记录]…
记录 = f32 moveX, f32 moveY, f32 aimX, f32 aimY, u8 attacks, u8 aimValid, u8 perkChoice, u8 reinforceAdd
```

规范化规则（第 1 次修订补全）：非有限数一律记为 0；浮点先 `Math.fround`；`attacks` 取 `& 15`；`attacks == 0` 时 `aimValid = 0` 且 `aimX = aimY = 0`；瞄准向量长度 < 1e-6 视为无瞄准（`aimValid = 0`，与桥接一致）；`perkChoice` 限 0..3（其他记 0）；`reinforceAdd` 限 0..8；`pointerValid` 一律不记录、步进时传 0。**对局时必须“先规范化、再用规范化后的记录步进、再写入回放”**，保证回放与实况逐位一致；被核心拒绝的 step 不进回放。

提供 `ReplayRecorder`（`push(规范化记录)` 用于 JS 驱动的对局，`recordBytes(20 字节)` 用于读取 `demo_ext_last_input` 的 AI 驱动对局，`finish({endStatus, clientKills, outcome})` 收尾）、`encodeReplay`、`decodeReplay`、`runReplay(coreExports, replay, setup)`（按 §4 的导出重放并返回最终击倒数、tick、状态、扩展统计）。

**服务器复算必须传 `setup.expectedConfigHash`**：该值由服务器用自己库里的补丁与（自己判定的）推荐配方按 §3.2 顺序算出。不得信任回放头里的 `params` 或 `configHash`——二者都来自客户端，互相自洽不代表规则是服务器认可的那一套；复算初始哈希不等于期望值时拒绝。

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

排行榜排序：击倒数降序；击倒数相同时，击倒数 > 0 按用时（tick）升序，**击倒数为 0 按 tick 降序（存活越久越靠前）**；最后 runId 升序。个人最佳同一口径（第 2 次修订，任务 H3，`apps/server/src/store.mjs` 的 `rankOrderSql`）。GPA 公式不变。

`standard`、`daily`、`duel` 的强化开关与补丁参数一律按 §3.2 的补丁应用顺序施加（先在默认配置上写参数，再缩放到场地）。

### 6.1 学生 AI 档位（第 1 次修订新增；第 3 次修订：t1–t4 已定档，已实现）

档位表由服务器 `GET /api/meta` 的 `tiers` 下发；离线单文件内嵌同一份（§6.2 的 `tiers.json`）。每项为：

```
{ id, name, studentModelHash: number | null, mixPermille: 0..1000 }
```

固定档位 id 与名称：

| id | 名称 | 说明 |
|---|---|---|
| `t0` | 第0届·旁听生 | 脚本学生（`studentModelHash: null`，不开学生 NN） |
| `t1` | 大一新生 | NN 学生（低混合比例） |
| `t2` | 普通班 | NN 学生 |
| `t3` | 学霸班 | NN 学生 |
| `t4` | 卷王班 | NN 学生（高混合比例） |

- 第 3 次修订：t1–t4 已挂上训练出的模型，来源与哈希以 `apps/web/src/content/tiers.json` 为准（四档 `mixPermille` 均为 1000；上表 t1“低混合比例”、t4“高混合比例”是原规划说明，实际难度差别来自不同训练阶段的模型）。
- `t1`–`t4` 在对应模型训练出来之前（或服务器库里没有该模型时）回退为脚本学生，界面必须写明“尚未训练”，不得暗示已有 NN 对手。
- 选择档位即决定 `flags` 的 bit2、学生模型槽装入的模型与参数 `student.nn_mix_permille`（写入回放头 `params` 与配置哈希）。
- `standard` 默认“系统推荐”：界面写明推荐的档位与原因（来自服务器 `recommendation.reason` 或离线默认说明），玩家可手动改选。
- `daily`：固定档位由服务器在 `meta.daily` 中声明（见 §7 每日一考白名单）。
- `duel`：双方同一档位（由 `start{…,tier}` 下发）。

### 6.2 网页内容嵌入（第 1 次修订新增，规划）

`apps/web/src/content/` 存放构建时嵌入单文件 HTML 的内容，由 W1 实现加载，由训练/平衡任务替换文件内容（不改加载代码）：

- `patch.json`：`{ version, name, notes, params: [[key, value]…] }`。无补丁时 `version` 为 6、`params` 为空数组。参数值为 960×720 参考值，按 §3.2 顺序施加。
- `tiers.json`：§6.1 的档位表，格式与 `/api/meta` 的 `tiers` 相同。
- `models/*.udnn`：UDNN1 模型文件，构建时以 base64 内嵌；`tiers.json` 中的 `studentModelHash` 引用其 FNV-1a 哈希。

联网时以服务器下发的补丁与档位为准（排行榜模式必须与服务器一致）；离线时使用内嵌内容。

### 6.3 网页应用接口（第 2 次修订新增，任务 H1，已实现）

功能屏与小部件只经 `apps/web/src/ui/screens/registry.ts` 的正式接口接触应用，不再包装 `GameApp.prototype`、模拟按键或用 DOM 选择器挂载（第 2.5 波的过渡接线 `net/app-bridge.ts`、`tutorial/appRef` 的 `rememberApp` 已删除）。以代码为准，要点：

- `ScreenAppApi`：`startMode(mode, options?)`（`StartModeOptions = Pick<SessionOptions,'seed'|'students'|'tierId'|'mixPermille'>`；核心拒绝开局时原对局保持，原因显示在菜单顶部提示条）、`openScreen` / `closeScreen`、`isOnline`、`tiers` / `getTierChoice` / `setTierChoice`、`recommendation`、`resolvedTier`、`patchInfo`、`lastRun`、`onRunEnd(listener)`（返回取消函数）、`setRecommendation(value | null)`（`source` 标明服务器推荐或本地估计）、`currentSession()`（只读引用，规则仍全在 C 核心）、`pauseRound`、`leaveRound`、`toggleControls`、`controlMode`。
- `WidgetActions`：`choosePerk(slot)`、只读的 `app`（与屏幕上下文同一个 `ScreenAppApi`）、`reportSlot(name)`。成绩单具名插槽 `ReportSlotName = 'net-result' | 'persona'`，顺序固定为统计表 → 上传结果 → 教授画像。
- `AppShell` 自己调用 `attachNetApp`。成绩单只显示一个画像：本局上传已复算时用服务器画像，否则显示标明“本地估计”及原因的本地画像。
- 弃局短于 60 tick（`MIN_ABANDON_TICKS`，`app/session.ts`）不产生回放、不更新 `lastRun`、不通知 `onRunEnd`；联网时页面关闭的弃局用 `fetch` `keepalive` 尽力上传（`/api/runs` 需要 Bearer 头，`sendBeacon` 不能带头），请求体上限 60 KiB；只在同源托管下验证过。
- 行为变化（H1 验证报告记录，第 3 次修订确认保留，属界面行为调整）：离线时本地估计经 `setRecommendation` 直接写入“系统推荐”（选择为自动时会改变 standard 模式的学生档位，对决 AI 跟随该档位）；`selectMode` 给定与推荐档位不同的 `tierId` 且未给 `mixPermille` 时不再继承推荐档位的混合比例。

## 7. 服务器（`apps/server/`，S）

Node ≥ 22.13，纯 ESM JavaScript，依赖只允许 `ws`；数据库用内置 `node:sqlite`。单进程、单文件数据库，面向 2 核 2 GB 的 VPS（systemd 限制内存与 CPU）。同时负责托管构建好的网页（同源，避免混合内容问题）。第 3 次修订：已部署在荷兰 VPS `http://82.47.146.198`（systemd 资源上限与做法见修订记录第 3 次第 4 条与 `apps/server/deploy/DEPLOY.md`）。

```
GET  /api/health
GET  /api/meta            → { serverTime, patch, models:{student:[…],boss:[…]}, daily:{date,seedLo,seedHi,flags,students,tier}, tiers:[…] }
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

- **`POST /api/runs` 编码**（第 1 次修订补全）：`replay` 字段是回放 **body** 的 base64（游程编码字节，§5），`header` 作为 JSON 对象单独传。
- **成绩复算**：服务器在工作线程里加载同一份 `demo-core.wasm`，按回放头部找到自己库里的补丁与模型，重放后以复算结果为准入榜；`configHash`、模型哈希或结果不符则拒绝。复算时必须传 `setup.expectedConfigHash`（§5），期望哈希由服务器自己的补丁与配方算出。所有上榜与统计数据都来自复算，不来自客户端自报。中途弃局也上传（`outcome:'abandon'`），不入榜但进入行为数据。
- **每日一考白名单**（第 1 次修订新增，规划）：服务器在 `meta.daily` 里声明当日固定的 `flags`、`students` 与 `tier`（含学生模型哈希与 mix）；`mode==='daily'` 的上传若种子、场地（960×720）、`flags`、`students`、学生模型哈希或 `student.nn_mix_permille` 与声明不符则拒绝。
- **对决房间**（WS，JSON 消息，**字段名 `type`**）：`create` → `room{code}`；`join{code}`；`ready`；服务器发 `start{seedLo,seedHi,startAt,patchVersion,flags,tier}`；客户端 ≤5 Hz 发 `progress{tick,hp,kills,wave,energy}`，服务器转发为 `peer{…}`；清波发 `waveClear{wave}`，服务器给对手发 `reinforce{count:1}`；`dead{kills,ticks}`；服务器发 `result{winner,you,peer}`，`winner` 取 `'you' | 'peer' | 'draw'`；`rematch`；掉线发 `peerLeft`。胜负：双方都倒下后击倒数多者胜，**击倒数相同判平局**；一方倒下且另一方击倒数已超过时立即结束；5 分钟封顶按击倒数判。**对局中一方掉线**：服务器先给留下者发 `peerLeft`，再发 `result`，留下者胜。
- **在线推荐**（第三环的在线部分）：每名玩家维护行为特征滑动均值；按实验室下发的质心做最近质心画像；用汤普森采样在“学生档位 × NN 混合比例”的臂上选下一局配方，回报由隐式信号合成（是否 60 秒内再开一局、是否弃局、死亡时间是否落在目标区间）。推荐原因文案结尾固定为“可在主菜单的学生档位里手动更改；排行榜类模式不受个性化影响。”（第 2 次修订，任务 H3）。
- 机器人数据：带 `isBot` 标记的玩家与对局在所有统计接口中单独计数，默认不进真人榜。
- **去重口径（第 2 次修订，任务 H3，已实现）**：指纹按规范化后的逐 tick 输入计算（不含 `mode`、`outcome`、`clientKills`、`params` 与原始字节）；库里按 `(player_id, fingerprint)` 唯一。同一玩家重复上传同一局（含换编码）返回 409 `duplicate_run`；不同玩家的同指纹局都能入库（例如同一每日考题全程不操作的局）。旧库的列级 UNIQUE 由 `Store._migrate` 启动时重建 `runs` 表迁移（保留全部行、id 与自增计数，幂等）；已在第 2 波代码生成的本机旧库上验证，**未在 VPS 真实库上运行**，部署前须备份 `danmaku.db`。
- **搬运局（第 2 次修订，任务 H3 实现代理追加；第 3 次修订母代理确认保留）**：当前规则下的每日一考局，若别的玩家已上传过同指纹、且本局规范化后有实际操作（移动、出招、强化选择或增援），照常入库（200）但 `counted:false`、`countedReason:'copied_replay'`；全程不操作的局不受影响。目的是防止把 `GET /api/runs/:id` 公开的回放搬到自己名下上榜。副作用：确定性的机器人在同一考题上产出相同的有操作回放时，只有第一个进机器人榜。`countedReason` 的全部取值：`patch_outdated`、`abandoned`、`no_leaderboard`、`copied_replay`。
- **`botMeta`（第 2 次修订，任务 H3，已实现）**：`POST /api/runs` 请求体可选 `botMeta: { persona?, simulatedAt? }`，**只接受 `isBot` 玩家**（真人带了返回 400 `bot_meta_not_allowed`，格式错误或 `simulatedAt` 早于该机器人上一局结束时刻返回 400 `bad_bot_meta`）。`persona` 只记录与导出；`simulatedAt`（毫秒）只用于该机器人的会话特征，`createdAt`、`?since=` 过滤、复算、入榜、真人统计与推荐回报一律用服务器时间。真人玩家永远用服务器时间。
- **`GET /api/admin/export`（第 2 次修订）**：每行字段以 `apps/server/README.md` 的字段表为准（含 `isBot`、`botMeta`、复算统计 `extStats`、13 维行为特征 `features`、配方 `recipe`、挂接的 `recommendation`、`persona`、本局会话快照 `session` 及其 `clock`/`source`）。真人与机器人在同一流中，下游必须按 `isBot` 分开。
- **`/favicon.ico`**（第 2 次修订）：静态目录没有图标时回 204（空体，可缓存）。网页另在 `<head>` 用内联脚本插入空图标，不再请求它。
- **诚信说明**（第 1 次修订新增，界面与报告必须照此表述）：`isBot` 是注册时自报；“真人”指未声明为机器人的玩家，未经实名或人机验证。对决胜负与进度中的击倒数是客户端自报、不复算，只作胜负记录，不入成绩榜。

## 8. 训练环境（`tools/train/env/`，E）

基于同一 C 核心的批量环境动态库 `danmaku_env`（MinGW GCC + OpenMP；Linux 同源码可编），供 Python 通过 ctypes 调用。两侧动作都可由外部给出，也可由 C 内部策略（脚本或模型槽）给出；内部按 6 tick 帧跳步；局终自动重置；支持逐环境参数随机化（在 `tune_min..tune_max` 内采样，按 §3.2 顺序写入配置并反映到配置条件块）；奖励在 C 内由事件按可配置权重合成（权重不同即得到风格不同的“人格”策略）。头文件 `danmaku_env.h` 由任务 E 定稿，并提供 `tools/train/danmaku_vec.py` 适配器实现任务 T 定义的 `VecEnv` 协议。

第 1 次修订补充：

- **VecEnv 协议以 `tools/train/vecenv.py` 为准**（方法 `reset(seed)`、`step(actions)`、`alive_mask()`、`action_mask()`、`set_opponent(model, env_mask)`、`close()`；属性 `num_envs`、`role`、`obs_dim`、`head_dims`、`max_agents`、`metric_names`、`supports_env_mask`、`feature_version`；数组形状 obs `[N,A,D]` float32、actions `[N,A,H]` int32、rewards `[N,A]` float32、dones `[N]` bool；学生 A=8、头 (9,)，Boss A=1、头 (9,5,16)），可用其中 `check_vecenv()` 自检。
- 训练环境在 `world_step_ex` **之后**取特征（与部署时 Boss 特征的时刻一致；学生 NN 在步进内部取特征，差异不足一个 tick 的弹位移，接受）。
- 环境应提供 `infos['final_alive']`（被截断那一刻仍存活的槽），以及截断时的 `infos['truncated']`、`infos['final_obs']`。
- 模型槽是**进程级全局**状态。训练环境需要逐环境不同的对手模型时，通过 `nn_policy` 的“模型句柄”附加接口（任务 E 新增，规划：加载到调用方持有的句柄、按句柄前向，不写全局槽）在环境内推理，再经 `DemoStudentOverride`（学生对手）或外部 `BossInput`（Boss 对手）注入；不得为此反复改写全局槽。
- 不得只用脚本学生作为 Boss 的训练与评估对手（见 §3.7 实测事实）。

第 2 次修订补充（以 `tools/train/env/danmaku_env.h` 与 `tools/train/env/README.md` 为准，已实现）：

- **模型句柄**（任务 E）：`nn_policy.h` 的 `AiModel`、`ai_model_handle_clear`、`ai_model_parse`、`ai_model_forward_with`，由调用方持有、不触碰全局槽，可多线程对不同句柄并行调用；第 1 次修订中“规划”的接口已落地。
- **对手混合**（任务 E2，学生角色的脚本 Boss）：`dmk_set_boss_mix(env, weights, count)` 按权重从 4 个强度预设（`script/skilled/casual/novice`）中每局抽一个，抽签用由对局种子派生的独立随机流，不动参数随机化与学生混合抽签流；默认关闭（每局原脚本），只给 `script` 权重时与关闭逐位相同。装了 Boss 对手模型的环境不受影响（指标 `boss_preset` 记 −1）。Python 侧 `boss_mix` / `boss_preset`；`danmaku_eval` 的 `boss.preset` / `boss.tuning` 只认 E2 的 5 个强度字段，H2 的人格预设尚未接入训练环境与评估器。
- **势能型接近塑形**（任务 E2，学生角色）：`dmk_set_shaping(env, approach_w, gamma)`，Φ = −approach_w × 学生到 Boss 距离 / 场地对角线，每步对步前存活的槽加 γΦ(s′) − Φ(s)，学生倒下或 Boss 死亡时 Φ(s′)=0。默认 `approach_w` 0.25（Boss 角色只能为 0）、`gamma` 0.99；**gamma 必须等于训练器的折扣**，否则不再是势能型塑形。新库默认奖励与 E2 之前不同（`s_hit_boss` 2.0、`s_approach` 0.25），复现旧阶段需显式写旧权重或用运行目录里的 DLL 副本。`DmkEnvConfig` 布局与 `DMK_ABI_VERSION`（1）不变，E2 接口全部是新增函数。

同目录提供评估器可执行文件 `danmaku_eval`：给定参数向量、模型文件、种子集，在 C 内多线程跑完整对局并输出 JSON 指标（每招使用占比、单位能量击倒、拒绝率、Boss 存活 tick 分布、击倒数、GPA），供第二、三环使用。

### 8.1 第二环 / 第三环工具（第 2 次修订新增，已实现；正式运行尚未进行）

```
第二环 tools/balance/（任务 B，说明 docs/final-sprint/balance.md）
  sim --dump-params → space.py（37 维搜索空间）→ evaluate.py（调 danmaku_eval：Boss 池 × 学生档位池 × 成对种子，只汇总原始计数）
  → objective.py（份额惩罚、效率变异系数、难度偏差、L1 正则、人类项 ×min(1, n/200)）→ search.py（CMA-ES，可续跑）
  → holdout.py（前 N 名在留出种子上复评，成对自助法区间）→ make_patch.py（补丁 JSON，版本 ≥7，按 §3.2 顺序施加）
  → push.py（POST /api/admin/patches）/ embed.py（写 apps/web/src/content/patch.json）
第三环 tools/insight/（任务 I，说明 docs/final-sprint/insight.md）
  bots/（Node：isBot 机器人按 /api/recommend 配方、用同一份 Wasm 与 Boss 人格预设打完整局，经 POST /api/runs 带 botMeta 上传）
  → GET /api/admin/export（NDJSON）→ features.py（按 isBot 分真人表与机器人表）→ cluster.py（k=3..5，轮廓系数选 k）
  → als.py（带置信度隐式 ALS → banditPriors）→ push.py（POST /api/admin/insight）
  → simulate_bandit.py（离线遗憾对照）/ report.py（出图）
```

- **人类项只用真人数据**：`tools/balance/objective.py` 的 `load_human` 只接受完整的 `/api/insight` 响应（只读顶层真人字段）或显式声明 `isBot:false` / `data_source` 以 “human” 或 “真人” 开头的文件；声明为机器人/AI/虚拟/脚本/模型或来源不明一律报错，不得静默填入人类项。第三环的输出若要给第二环用，必须带此标记。人类项目前只覆盖技能能量占比（服务器没有逐招的真人效率）。
- 第三环真人与机器人严格按 `isBot` 分表、分开建模；真人不足 30 局时聚类质心先用机器人质心，来源只记在本地 `insight.json` 的 `_meta.centroidSource`（服务器画像包不保存来源字段）。
- 演练（2026-12-09，本机临时服务器与数据目录）全部是 **AI 虚拟玩家或模拟用户数据，没有任何真人数据**；“ALS 先验降低遗憾”只在同一份模拟偏好设定内部成立，不能外推到真人。未向 VPS 或任何线上服务器灌数或推送：第二环 `push.py` 与 `embed.py` 都没有实际写出过，第三环 `push.py` 只推送到本机临时服务器。
- 实验室服务器 `tools/insight/bots/local-server.mjs` 用同一份 `apps/server` 代码，只放宽限流并可选打开 `banditLearnFromBots`，只用于本机临时 `DATA_DIR`；线上默认 `banditLearnFromBots=false`，机器人局不消费推荐。
- 演练产物目录 `tools/balance/runs/`、`tools/insight/runs/` 不入库（`.gitignore`）。

## 9. 验收口径

每个任务交付时必须给出：改了哪些文件、实际运行的验证命令与真实输出摘要、与本契约的偏差、未解决的问题。没有运行过的验证不得写“通过”。

### 2026-12-09 第 6 次修订

第 5 波 INT7（招数强度自适应迭代闭环）完成后同步，只写已落地内容；全部为 AI 虚拟玩家数据，真人数据为 0：

1. **第二环自适应迭代（已实现；极小真实冒烟已验证，正式四轮未运行）**：`tools/balance/iterate.py`（可续跑状态机）、`iterate_steps.py`、`iterate_plot.py`，配置 `tools/balance/configs/adapt-v7.json`（起点补丁 v7、第 1 轮复用 `tools/train/runs/boss-b2`）与冒烟配置，说明 `docs/final-sprint/balance-adaptive.md`。每轮：Boss 在当前补丁 P_k 下热启动续训（补丁参数经训练环境 `env_args.params`，顺序同 §3.2）→ `danmaku_eval` 评估 → 收敛判定 → 以 P_k 为基线、信赖域 ±25% 搜索（Boss 池 本轮 NN 0.4 + 上轮 NN 0.2 + skilled 0.2 + casual 0.2）→ 留出成对自助法把关 → `make_patch` 版本 +1。
2. **停止条件**：`converged`（逐档位四招能量与次数占比均在 [15%, 40%]、难度在带内、有效不同局数达标）、`max_rounds`（默认 4）、`oscillating`、`stagnated`、`holdout_not_significant`（含按候选数的 Bonferroni 校正）；停止时非收敛情形回退到失衡指数最低的非退化轮。统计局限（赢家诅咒、跨轮累积假阳性）见 balance-adaptive §5–§6。
3. **发布闸门与冻结窗口**：`ship.auto_ship` 默认关闭，补丁只落盘；发布顺序 `push.py` 成功后才 `embed.py`，每个补丁只发布一次（`SHIPPED.json`）；本地时间 2026-12-10 16:00 至 2026-12-11 02:00 禁止推送与内嵌（真人试玩窗口），期间接受的补丁写 `PENDING_RELEASE.json`，窗口后 `--ship-pending` 补发。注意冻结检查只在迭代脚本内；`tools.balance.push` 直接调用不受限。迭代脚本不自己构建网页。
4. **公开原则**：补丁对所有玩家相同，有版本号、中文更新日志与证据文件；**不做按单个玩家暗调招式强度**；`?baseline=1` 经典模式不受补丁影响；不用 `b_use` 奖励或强制均匀选招掩盖策略优势。
5. **训练接口核对**：B2 的 `env_args.patch`（补丁文件）与迭代模板的 `env_args.params`（键值字典）等价，同键以 `params` 为准；`DMK_ABI_VERSION`、配置 v6、Web ABI v5 不变，未修改 C 与 `packages/core`。

### 2026-12-09 第 7 次修订

第 6 波（试玩准备 PT、遗留修复 HK、招式反事实诊断 CF、报告图表 RF）完成后同步，只写已落地内容；全部对局数字是 AI 虚拟玩家数据，真人数据为 0：

1. **联网数据告知（已实现，w2-online 断言已验证）**：昵称登记表单（「我的学籍」与「每日一考」共用）下增加一句固定告知，`data-ui="net-data-notice"`：联网后会记录对局回放与操作统计，用于排行榜复算、平衡与难度推荐，不收集真实身份，昵称勿用真名。只是显示，不改协议、规则与 `?baseline=1`。
2. **试玩预检/压测/真人分析工具（已实现）**：`tools/playtest/preflight.mjs`（线上 7 项预检）、`loadtest.mjs`（isBot 账号压测，令牌缓存在仓库外 `~/.danmaku/playtest-bots.json`）、`human_report.py`（真人数据分析，真人 0 局时输出“暂无真人数据”，n>0 路径只用合成夹具验证过）；说明见 `docs/final-sprint/playtest-1210.md`、`insight.md` §9、`deploy-log.md`。实测瓶颈是服务器按 IP 的限流（同 IP 最多 6 条 WS、注册每分钟 1 个），不是 CPU。
3. **push.py 冻结窗口（已实现，单元测试验证）**：本地时间 2026-12-10 16:00 ～ 2026-12-11 02:00（左闭右开）内拒绝真实推送，`--allow-freeze` 才放行并打印警告；`--dry-run` 不受限；窗口定义复用 `iterate.DEFAULT_FREEZE`。
4. **招式反事实诊断（已实现，结论为“倾向于”，非定论）**：`tools/train/scripts/eval_skill_mask.py` 做出招掩码对照，结论见 `training-log.md` DIAG §8。
5. **归档预算**：`tools/report/archive_evidence.py` 把 log.csv 抽样目标调到 150 行、candidates.jsonl 保留 20 行，抽样见 MANIFEST 的 sampled 字段；按 MiB 在 5 MB 内，按十进制 5 MB 略超。

### 2026-12-09 第 8 次修订

第 7 波（试玩网络加固 NET、本机备用服务器 LOCAL）完成后同步，只写已落地内容；不改任何游戏规则、数值、补丁、C 代码与 `packages/core`，配置 v6 / Web ABI v5 / `?baseline=1` 不变：

1. **按 IP 限流默认值放宽且可配置（已实现，`apps/server` 单元测试 86 项通过）**：`MAX_WS_PER_IP` 6→40；`ipPlayers` 5 个、每分钟 1 个 → 40 个、每 6 秒 1 个；`ipRuns` 8 个、每 5 秒 1 局 → 60 个、每秒 1 局；`ipWs` 12 个、每 2 秒 1 个 → 60 个、每秒 2 个；`ipGeneral` 120 个、每秒 20 个 → 600 个、每秒 100 个。`tokenRuns`、`tokenGeneral`、`ipAdminFail` 数值不变，全局 `MAX_WS=300`、`MAX_ROOMS`、复算串行与时长/大小上限、systemd `MemoryMax=512M`、`CPUQuota=60%` 均未放宽。环境变量：`RL_<IP_GENERAL|TOKEN_GENERAL|IP_RUNS|TOKEN_RUNS|IP_PLAYERS|IP_ADMIN_FAIL|IP_WS>_BURST`（整数 1..100000）与 `_PER_SEC`（小数 0.001..100000），越界或非数字时启动即报错；说明与试玩后收紧办法见 `apps/server/deploy/DEPLOY.md` 7.1 与 `danmaku.env.example`。
2. **首页静态预压缩（已实现）**：`make-release.mjs` 在发布包写入 `index.html.br`（brotli 11）与 `index.html.gz`（gzip 9）；`static.mjs` 按 `Accept-Encoding` 优先 br、其次 gzip、否则原文件；可压缩类型一律带 `Vary: Accept-Encoding`，ETag 按编码区分（`"<size>-<mtime>-br"`、`-gzip` 与原格式）——这改变了原 gzip 路径的 ETag（首次重新验证会多一次完整下载）。无 `.br` 时 br 请求退回 gzip；无 `.gz` 时仍按需压缩并缓存。本机实测首页 2,503,891 B，br 1,312,753 B，gzip 1,381,078 B（br 仅小约 5%，体积主要是内嵌 Wasm 的 base64）。
3. **本机备用服务器（已实现；局域网外部设备连入未验证）**：`tools/playtest/local-server/`（`serve.mjs`、`start.sh`、`start.ps1`、`README.md`）用同一份 `apps/server` 与本机构建单文件启动，数据目录在仓库外，幂等写入 4 个学生模型、Boss 模型、档位与补丁 v7，使 `/api/meta` 与 VPS 一致；不改防火墙。本机预检 6 项通过，但只用本机自己的 IP 验证，本机唯一非回环地址属运营商级 NAT 段，同学能否连入未验证。
4. **新增工具**：`tools/playtest/measure-static.mjs`（三种编码字节与耗时、304 耗时）、`tools/playtest/ipload.mjs`（同 IP 并发注册、对决房间、上传，不连 VPS）。真人数据仍为 0，上述验证全是 AI 虚拟玩家数据。

### 2026-12-09 第 9 次修订

僵局诊断与修复（STALEMATE）落地后同步，只写已落地内容；不改玩法、数值、C 代码与 `packages/core`，配置 v6 / Web ABI v5 / `?baseline=1` 不变；全部是 AI 虚拟玩家数据，真人数据为 0：

1. **接受闸门（已实现，balance 测试 165 项通过）**：`iterate.accept_decision` 在留出判据之后增加有效样本闸门——每档不同结果局数 ≥ 8、t4 击倒 ≥ 1.0/分、t4 Boss 死亡率 ≤ 0.7；不通过则拒绝出补丁、不推进版本（`stop_reason="gate_rejected"`）。缺字段（旧评估或字段改名）仍放行但写日志，不再静默。真实回放：adapt-main 第 2 轮被拒（distinct=1、0.667 击倒/分），第 1、3 轮通过。闸门默认启用，只能拒绝出补丁，不改变游戏行为。
2. **矩阵导出增强（已实现，63 项单元测试）**：`tools/train/scripts/eval_matrix.py` 的 deploy cell 增加 `deployed`、`waves_cleared`、逐招计数（接受/弹丸/命中/击倒/能量/拒绝）、`energy_full_idle_ratio`、`stalemate`、`path_ratio`；与旧 `matrix.json` 共有的 6 格逐字段一致。
3. **修复候选 v8b（未发布，供试玩后决定）**：只把 `course.lane_spread_px` 129→141；3 分钟口径 18 种不同结果 / 4.54 击倒/分，30 分钟 57 种 / 5.10 / 64 局全部击倒 Boss / 0 局截断，另两个种子族也无锁死。是否采纳由试玩与第 3 天数据决定，不自动发布。
4. **归档预算调整**：为容纳僵局证据（约 1.4 MB）与 adapt-main 三轮（约 1.4 MB），`archive_evidence.py` 默认预算 5 MB → 8 MB，并对 `stalemate-matrix/matrix.json` 允许 600 KB 单文件；现归档 483 个文件、7316 KB（另有人工放入的 v7 等证据，不入 MANIFEST）。第 7 次修订第 5 条的数字以本条为准。
5. **未做（需批准）**：`packages/core/core/world.c` 给进行中的波加“超时强制推进”属核心玩法规则变更，未实施。

### 2026-12-10 第 10 次修订（经济系统 v2：技能递增费；分支 `feat/econ-v2`，合并时生效）

依据 `docs/final-sprint/economy-v2-spec.md`。状态：**已实现、已在工作树验证，未提交、未合并、未部署**；默认关闭，经典模式（`?baseline=1`）与 v7 补丁对局逐位不变（check-golden 46 项、test:core 36,010 份快照、α=0 时 HEAD 与新 Wasm 7 个场景 35,259 tick 逐字节相同）。

1. **§3.2 参数表 62 → 67 键**：追加 ID 62..66 `econ.ring/course/mine/shower.escalation_permille`（整，默认 0，硬 0..1000，调参 0..150）与 `econ.cost_cap_margin_permille`（整，默认 0，硬 0..700，调参 **0**..300）。有效费用 = `min(c0 + ⌊c0·a·u/1000⌋, max(c0, E − ⌊E·r/1000⌋))`，`a=0` 时直接返回基础费。
2. **§3.2 配置哈希：尾部稀疏追加**。基础流（version、场地、5 个 ext 开关、前 62 个参数）与 v7 逐字节相同；ID ≥ 62 的键只在值的位模式非零时追加“键序号 u32 + 值 u32”。因此默认哈希 759189668、v7 网页哈希（标准 1652161092、每日 1658368999）与历史回放 `configHash` 全部不变。
3. **冻结规则（尾部键）**：(a) ID ≥ 62 的键默认值必须为 0 且永不改默认值；更严格地，**该键取 0 时必须与它出现之前的构建逐位同行为**（哈希中性值是字面量 0，若取 0 时行为不同，两份行为不同的配置就会同哈希）。(b) 前 62 个表项（键名、类型、边界、默认值）永不改动，`test_ext_econ` 以摘要常数 1009750954 断言。(c) 现有尾部键全是整数键；以后若追加浮点尾部键，`demo_config_validate`/`demo_param_set` 必须拒绝非有限值（不同 NaN 位模式会得到不同哈希），并补对应断言。(d) 以后再追加的键一律走尾部规则。
4. **哈希的安全边界**：32 位 FNV-1a 只防意外不一致，不防刻意构造的碰撞（复核者 2.9 秒内在 400 万组递增系数里找到 444 对同哈希）。这是旧哈希就有的性质。服务器以自己复算的 `expectedConfigHash` 为准（§5），不受影响；但客户端不得把 `configHash` 当作规则身份的唯一凭据（例如在线对决比较双方哈希、图鉴回放按哈希认规则只能作一致性提示），规则身份以补丁版本 + 服务器下发的参数为准。
5. **§4.3 扩展状态**：每招第 9/10/11 字 = 次数/有效费用/基础费，第 88/89 字 = 当前上限/封顶，**所有模式都写**（含经典模式），所以扩展状态原始字节相对 v7 已变（抹去这 14 字后相同）；`EXT_STATE_VERSION` 仍为 1。`packages/shared/extState.mjs` 已解码为 `patterns[p].uses/costNow/costBase` 与 `economy.energyMaxNow/costCapNow`，`diffExtState` 自动覆盖。
6. **Web ABI v5 快照第 32–35 字语义精确化**：由“配置费用”改为“当前有效费用”。α=0 时与基础费逐位相同；涨价后与第 36–39 字的可用位保持一致。网页 `client.ts` 的 `cost ≤ 第 11 字` 校验由“有效费用 ≤ 当前上限”不变量保证。
7. **部署顺序（v8 补丁上线前提）**：任何含 `econ.*` 的补丁上线之前，服务器复算用的 Wasm（`DATA_DIR/demo-core.wasm` 优先）与参数表 JSON（`models.mjs` 读取的 dump）都必须先升级到含经济系统的构建；否则 `coreSetup.resolveParam` 抛“未知参数”，所有 v8 上传被判 setup 失败（拒绝式失败，不会误放行）。离线单文件与 VPS 必须同批发布。
8. **固定上限**：服务器回放头 `MAX_HEADER_PARAMS` 64 → 128（形状上限，允许键集仍由 `rules.mjs` 判定）；`bridge_probe` 增加 `demo_param_count() <= 128` 断言防止静默截断。训练环境 `DMK_MAX_RAND_KEYS`/`DMK_MAX_OVERRIDES` 仍为 64（改它会改 `DmkEnvConfig` 布局与 ctypes 适配），超过 64 键的全表覆盖会被拒绝报错，登记为已知限制。
9. **脚本 Boss 费用项（§3.7）**：`choose_attack_biased` 的净收益费用项改为“基础费全额 + 溢价按能量稀缺度折算”：`MU × (c0 + (有效费用 − c0) × (上限 − 能量)/上限)`；满能量时溢价不计。α=0 时溢价恒 0，与改动前逐位相同。原因：按有效费用全额计价时，脚本 Boss 会在满能量、四招都付得起时长期空转，评估测到的是脚本拒绝出招而不是经济规则本身。
