# 招数强度自适应迭代（第二环完整形态，任务 ITER）

状态说明（沿用 `AGENTS.md`，严格区分规划、已实现、已验证）：

- **已实现**：`tools/balance/iterate.py`（可续跑状态机与全部决策逻辑）、`iterate_steps.py`（真实步骤：适应、评估、搜索、留出、出补丁、发布）、`iterate_plot.py`（画图）、配置 `tools/balance/configs/adapt-v7.json` 与 `adapt-smoke.json`、训练模板 `tools/train/configs/boss-adapt-r.json`、测试 `tools/balance/tests/test_iterate.py`。
- **已验证**：32 项新增单元测试（假实现，不跑训练/评估）通过，连同原有 28 项共 60 项通过；2026-12-09 做了一次**极小真实冒烟**（§9）：跳过适应训练，真实 danmaku_eval 评估、真实 env 路径随机化评估、真实 search.py（信赖域收窄参数表）、真实 holdout.py 端到端跑通；另对冒烟搜索目录真实调用了 `make_patch` 步骤，信赖域核对通过。
- **未运行**：真实适应训练（第 4 波 B 集成提交之前不启动任何会抢资源的训练）、正式 `adapt-v7` 运行、`push.py`/`embed.py` 的自动发布路径（只用假实现测过）、冒烟里没有出现“被接受”的补丁所以没有走到第 2 轮。
- **数据口径**：所有对局都是 AI 虚拟玩家（danmaku_eval 与训练环境），**真人数据为 0**；给了真人占比文件时目标函数的 human 项自动参与（沿用 `objective.py`，来源校验不变）。

依据：`docs/final-sprint/balance.md`（第二环工具）、`training-log.md`（Boss 阶段一与终评）、`CONTRACT.md` §3.2（补丁顺序）、AGENTS.md 平衡原则。

## 1. 要解决的问题

NN Boss 在默认配置上收敛到“课表 + 淋浴”（终评：对 t1–t3 学生，课表能量占比 84–93%，桃李苑与金矿 0 次）。只调一次补丁时，评估用的 NN Boss 是在旧数值上训出来的，不会对新数值重新适应，补丁效果会被高估或低估。闭环的做法：补丁每改一版，Boss 就在新数值下继续训练一段，再用适应后的 Boss 评估、再搜索。

## 2. 闭环

```mermaid
flowchart TD
  S[起点补丁 P_1<br/>正式 v7；没有则默认 v6] --> A
  A["1 适应：Boss 从上一轮检查点热启动<br/>在 P_k 下续训 N 步"] --> E["2 评估：danmaku_eval 部署路径<br/>适应后 NN Boss + skilled/casual × t0/t2/t4<br/>(+ 训练环境路径 randomize 0.25)"]
  E --> C{"3 收敛？<br/>NN Boss 四招能量/次数占比都在 15–40%<br/>且难度指标在目标带内"}
  C -- 是 --> Z1[停止：converged]
  C -- 否 --> M{"最大轮数？<br/>失衡指数连续两轮降幅 < 10%？"}
  M -- 是 --> Z2[停止：max_rounds / stagnated]
  M -- 否 --> Q["4 搜索：search.py，base = P_k<br/>Boss 池 = 本轮 NN 0.4 + 上轮 NN 0.2 + skilled 0.2 + casual 0.2<br/>信赖域 ±25%（收窄参数表）"]
  Q --> H{"5 把关：holdout.py 成对自助法<br/>点估计优于 P_k 且差值 95% 区间上界 < 0？"}
  H -- 否 --> Z3[停止：holdout_not_significant]
  H -- 是 --> P["make_patch：P_(k+1)，version = P_k.version + 1"]
  P --> R{"6 发布闸门<br/>auto_ship 且不在冻结窗口？"}
  R -- 否 --> D[只落盘 / PENDING_RELEASE.json]
  R -- 是 --> X[push.py + embed.py，写 TODO_REBUILD.txt]
  P --> A
```

最终补丁 = 停止那一轮的 P_k（它一定已经用适应后的 Boss 评估过）。最后一轮（`max_rounds`）只适应与评估、不再搜索，所以不会出现“最后接受了一版却没有用适应后 Boss 评估过”的补丁。

## 3. 每步命令与产物

状态目录：`tools/balance/runs/adapt-<name>/`，每轮 `round-NN/`。

```bash
PY=.venv/Scripts/python.exe
$PY -m tools.balance.iterate --config tools/balance/configs/adapt-v7.json            # 新运行
$PY -m tools.balance.iterate --config tools/balance/configs/adapt-v7.json --resume   # 中断后续跑
$PY -m tools.balance.iterate --smoke                                                 # 极小冒烟（跳过适应训练，2 线程）
$PY -m tools.balance.iterate --config tools/balance/configs/adapt-v7.json --ship-pending   # 冻结窗口结束后补发
$PY -m tools.balance.iterate_plot --run tools/balance/runs/adapt-v7 --tag v7         # 图 → docs/final-sprint/figures/balance-adaptive-*.png
$PY -m unittest discover tools/balance/tests                                         # 60 项
```

| 步骤 | 做什么 | 产物（round-NN/） |
|---|---|---|
| 1 适应 | 第 1 轮若配置 `reuse_boss_run`（默认 `tools/train/runs/boss-b2`）：**不启动训练**，轮询该运行目录直到出现 `summary.json`，取编号最大的 `boss_*.udnn` 与同号 `ckpt_*.pt`。否则由模板 `tools/train/configs/boss-adapt-r.json` 生成 `boss-adapt.config.json`（`ppo.init_from` = 上一轮 Boss 的 `.pt`、`env_args.params` = P_k 的补丁参数、对手池 = boss-b1 联赛的脚本学生 + 4 个学生检查点 + 网页 tiers 的 t1–t4 模型，按 sha256 去重），用 `launch.py` 后台启动并轮询；进程消失而无 `summary.json` 时用 `--resume` 续训（最多 2 次） | `adapt.json`（模型路径、sha256、FNV-1a、更新号、来源）、`boss-adapt.config.json` |
| 2 评估 | `evaluate.run_units` 跑 适应后 NN（0.4）/ skilled（0.3）/ casual（0.3）× t0/t2/t4（档位模型与难度目标取自 `base_config` 即 `v7.json`），种子 `4100001` 起 64 个（与搜索 3100001+、留出 3900001+、训练留出 2000001+ 都不重叠）。分别汇总 NN 单独、混合池、skilled、casual。另按 `eval.env_rand` 在训练环境路径用 `randomize=0.25` 跑 t2/t4（NN 对 NN 才有分散）。`distinct_games` 报告有效不同局数 | `eval.json`（含 `report`：四招能量/次数占比、每百能量击倒、每分钟击倒、存活中位、死亡率） |
| 3 收敛判定 | 见 §5；算失衡指数 | `converge.json` |
| 4 搜索 | 生成本轮配置（`search.config.json`）与收窄参数表（`param_table.narrow.json`），命令行调用 `tools.balance.search`（`--param-table`、`--base-patch round-NN/patch_in.json`），已有 `log.csv` 时自动 `--resume` | `search/`（search.py 全套产物）、`search.json` |
| 5 把关 | 命令行调用 `tools.balance.holdout`，规整成 `{label, significant, point_delta, ci95}` | `holdout.json`、`search/holdout.json` |
| 出补丁 | `make_patch --version P_k.version+1 --label <选定>`；再核对相对 P_k 没有越出信赖域、非搜索键未被改动；`source` 改为 `auto-balance:adaptive`。名称“教学改革第 n 版”，更新日志只写相对 P_k 的真实变化（`make_patch` 的模板） | `patch_out.json`、下一轮 `patch_in.json`、`search/patch/{patch,evidence,diff,changelog}_vN` |
| 汇总 | 每轮 `summary.json`：P_k、适应后 Boss 的 sha256 与 FNV-1a（FNV-1a 同 danmaku_eval 的 `boss_model_hash`）、上一轮 Boss、评估指标、失衡指数、搜索与留出结果、是否接受、停止原因；总表 `iterations.csv`；`final.json` | `summary.json`、`../iterations.csv`、`../final.json` |

## 4. 参数默认值与理由（`iterate.DEFAULT_CFG`，可被 `adapt-*.json` 覆盖）

| 配置项 | 默认 | 理由 |
|---|---|---|
| `adapt.steps` | 1.5 亿步（约 1144 次更新） | boss-b1 共 10 亿步；续训只需让策略适应数值变化，约为从头训的 15%（约 30–40 分钟独占 GPU 量级，非实测，以 b2 实际速度为准）。学习率 3e-4 重新退火、熵系数 0.005→0.002，比从头训小，避免热启动被大步长冲掉 |
| `max_rounds` | 4 | 每轮含一次训练与一次 30 代搜索，4 轮是时间预算上限；也是给“来回摆动”设的硬刹车 |
| `search.pool` | 本轮 NN 0.4 / 上一轮 NN 0.2 / skilled 0.2 / casual 0.2 | 上一轮 Boss 留在池里，防止补丁只对最新对手过拟合、在两个对手之间来回摆动；脚本预设保证不被单一 NN 的口味带偏 |
| `search.trust_region` | 0.25 | 每键相对 P_k 最多变化其调参区间宽度的 25%，一轮只做小步修正，让 Boss 有机会重新适应；累计 4 轮最多走 100% |
| `search.generations/popsize` | 30 / 14，32 个搜索种子 | 与 v7 同量级，评估成本由 Boss 池 4 项决定 |
| 难度目标 | 沿用 `v7.json` 各档位的基线 ±15% 带 | 防止靠整体变难/变易换均衡（占比好看但游戏变得太难或太水） |
| `convergence.band` | [0.15, 0.40] | 与 `objective.py` 的 `share_band` 一致 |
| `convergence.stagnation_*` | 降幅 < 10%，连续 2 轮 | 失衡指数基本不再下降就别再花训练时间 |
| `eval.seeds` | 64 个，4100001 起 | 与其他种子集互斥；固定不随轮次变化，使各轮失衡指数可比（但对手 Boss 与补丁每轮都在变，不是严格的成对对照） |
| `holdout` | 沿用 `v7.json`（留出种子 3900001 起 128 个，自助法 1000 次），所有轮固定 | 留出种子固定 = 各轮把关口径一致；搜索种子每轮换一组（`seed_first + (k−1)×1000`）避免对同一批种子过拟合 |
| `ship.auto_ship` | **false** | 默认只落盘；见 §7 |
| `ship.when` | `final` | 只发布最终补丁，避免连推多版让玩家的补丁版本反复变动（配置 `each` 可改为每轮接受即发布）。这是本实现的取舍，不是任务原文字面要求 |

**reg_l1 的尺度修正**：收窄后搜索空间的归一化单位变小（窗口约为原区间的一半或更窄），`reg_l1`（归一化距离的平均）会被同比放大。迭代脚本把 `weights.reg_l1` 乘以窗口宽度比的平均值（记录在 `search.json` 的 `reg_l1_scale`），使正则的实际强度与 v7 搜索保持同一尺度。`reg_l1` 本身仍相对 P_k（search.py 的 x0）计算。

**步长副作用**：`space.float_step` 按调参区间宽度取整步长，窗口收窄后步长随之变细（例如弹速由 10 变 1）。补丁数值可能出现不那么“整”的数字，但仍在硬边界内且整数键为整数；这是不改 `space.py` 的代价。

## 5. 停止条件

| 停止原因 | 判定 |
|---|---|
| `converged` | 评估后**同时满足**：(1) **每个**加权档位（t0/t2/t4，权重取自 `v7.json`）自己的四招能量占比与次数占比都在 [15%, 40%]（逐档位，与失衡指数同粒度；加权 overall 平均只作辅助记录，因为它会被互补失衡骗过，例如 t0 占比 .5/.5/0/0、t4 占比 0/0/.5/.5 时 overall 恰好均衡而失衡指数 0.5）；(2) 混合池（NN 0.4 / skilled 0.3 / casual 0.3）在各档位的难度目标（存活中位、每分钟击倒的 ±15% 带）全部在带内；(3) **样本闸门**：每个加权档位 NN 对 NN 评估的有效不同局数 ≥ `convergence.min_distinct`（默认 16 / 64 局），缺数据也算不足，summary 的 `eval.samples.insufficient` 列出不足档位；(4) 配置了参数随机化（`eval.env_rand`，真实分散）时，其各档位占比也须在带内且不同局数够（`require_env_rand` 可关为只记录）；(5) 没有退化档位（某档位能量或次数总量为 0，即 Boss 不出招；退化轮永不判收敛、不参与停滞比较、不会被选为最佳轮） |
| `max_rounds` | 第 `max_rounds` 轮评估后仍未收敛：停止，不再搜索 |
| `oscillating` | 第 3 轮起：最近三个补丁 P_{k-2}、P_{k-1}、P_k 中，被调整的键里至少 `oscillation_frac`（默认 60%，且至少 `oscillation_min_params`=3 个键）的调整方向相邻反转（A→B→A）；停止并回退到最佳轮 |
| `stagnated` | 失衡指数（NN Boss）连续两轮相对上一轮降幅都 < 10%（上升也算）；第 3 轮评估后才可能触发 |
| `holdout_not_significant` | 留出没有选定候选、点估计未优于 P_k、差值 95% 区间上界 ≥ 0，或（`holdout.bonferroni`，默认开）按候选数 m 做 Bonferroni 校正后的上界 ≥ 0；不出补丁 |

**最终补丁取哪一轮**：`converged` 取收敛那一轮的 P_k；其余停止原因取各轮 NN 失衡指数最低的**非退化**轮（并列取靠后者）的 P_j，`final.json` 记录 `best_round`、`rolled_back_from_round` 与各轮指数。`ship.when=each` 时已逐轮发布，不回退。注意各轮 Boss 与补丁都不同，跨轮指数只是粗略可比。

**失衡指数**与 `objective.py` 的 `share` 项同定义：各档位四招占比偏离 [15%, 40%] 的距离之和，多个口径（默认能量占比与次数占比）取平均，按档位权重平均（测试里与 `objective.compute` 的 share 项逐位对照）。`iterations.csv` 同时记录 NN 与混合池两列。

## 6. 为什么能防循环（来回摆动）

1. **信赖域**：每轮每键最多变 25%，补丁不会一步跳到另一个极端，Boss 有时间适应；
2. **上一轮 Boss 留池**：候选补丁必须同时对付本轮与上一轮的 Boss，两个 Boss 偏好相反时不会为讨好最新者而推翻上一轮的修正；
3. **显著性把关**：只有留出种子上成对自助法差值区间上界 < 0 才接受，噪声级的“改进”不会产生新版本；留出种子固定，各轮把关口径一致。**统计局限（如实记录）**：`holdout.choose_final` 在前 3 名里挑点估计最优者，区间本身是**未校正的 95% 区间，对被选中的赢家有乐观偏差（赢家诅咒）**；所有轮复用同一批留出种子，P_k 的基线值本身也是在这批种子上得出，**多轮顺序把关会累积假阳性**。缓解：迭代器按候选数 m（`holdout.json` 的 `n_candidates`，通常 3）做 Bonferroni 校正（正态近似，单侧 α=0.025/m，m=3 时 z 约 2.39，在 `summary.json` 的 `holdout.accept_reason` 写明）；**跨轮不校正**，也没有每轮换新留出种子（成本与口径可比的取舍）。需要更严格时把 `holdout.bonferroni` 保持为 true 并在最终补丁发布前用一批新的种子手工复核；
4. **停机条件**：停滞（两轮降幅 < 10%）、振荡检测（调整方向相邻反转）与最大轮数是硬刹车，停止时回退到最佳轮而不是最后一轮；
4b. **累计信赖域**：除每轮 25% 外，每键相对**起点补丁**的累计漂移不超过调参区间宽度的 `search.cumulative_trust`（默认 50%，窗口与 `make_patch` 后的核对都检查），不再“4 轮可漂 100%”；
5. **难度带不变**：目标带始终来自 v7 基线 ±15%，不能靠整体变难/变易换均衡。

## 7. 发布闸门与冻结窗口

- `ship.auto_ship` 默认 `false`：补丁只落盘（`round-NN/patch_out.json`，最终补丁路径在 `final.json`），由人工决定是否推送；
- **只发布一次**：成功发布后写 `SHIPPED.json`（版本与补丁 sha256）；同一补丁再次发布（`--resume`、`--ship-pending`）直接 `already_shipped`；`final.json` 已存在时 `--resume` 不再收尾也不再发布，冻结期间被推迟的补丁窗口后**不会**被 `--resume` 自动发布，只能 `--ship-pending`。推送失败也会写 `PENDING_RELEASE.json`，可修好后 `--ship-pending` 重试；
- `auto_ship=true`：接受的补丁先 `push.py`（管理令牌只从环境变量 `ADMIN_TOKEN` 或 `~/.danmaku/admin_token` 读取，不打印、不写仓库）；推送失败（退出码非 0）不内嵌；成功后 `embed.py` 写 `apps/web/src/content/patch.json`，并写 `TODO_REBUILD.txt`。**迭代脚本不自己构建网页**；需要人工 `npm run build`、全套回归（含 `bash .sprint-logs/check-golden.sh` 保持 46/0）再发布；
- **冻结窗口**：本地时间 2026-12-10 16:00（含）至 2026-12-11 02:00（不含）禁止推送——12-10 晚上真人试玩，新补丁会让旧补丁局 `patch_outdated` 不计榜。冻结期间接受的补丁只落盘并写 `PENDING_RELEASE.json`（连 embed 也不做），窗口结束后 `--ship-pending` 补发（仍在冻结则 `still_frozen`，`auto_ship` 关闭则 `disabled`）。窗口写在 `ship.freeze`；配置里把 `freeze` 置空**不会**关闭冻结（回退到默认窗口），只有显式 `ship.allow_ship_in_freeze=true` 才放行；测试覆盖边界与这两种情形；
- 经典模式（`?baseline=1`）不受补丁影响，这由网页保证，本脚本不涉及。

## 8. 与 AGENTS.md 平衡原则的对应

| 原则 | 本闭环中的体现 |
|---|---|
| 离线 AI 高频选招是诊断线索，不用 b_use 奖励或强制均匀选招掩盖策略优势 | 适应训练沿用 boss-b1 的默认 Boss 奖励（`b_use` 全 0，模板 `reward_note` 写明）；占比越界是触发“改数值”的诊断，不是对 Boss 的惩罚；改的是招式参数而不是逼 Boss 均匀选招 |
| 正式游戏不隐藏修改局内规则；补丁公开、有版本号与更新日志 | 产物是 `make_patch` 的公开补丁（版本 = P_k + 1、中文更新日志只写真实变化、证据文件）；**没有任何按单个玩家调招式强度的逻辑**，补丁对所有玩家相同 |
| 严格区分规划/已实现/已验证；AI 与真人数据分开 | 每个输出文件带 `data_source`；真人数据为 0；human 项沿用 `objective.load_human` 的来源校验 |
| NN 对 NN 评估是确定性的：必须随机化并报告有效不同局数 | `eval.json` 的 `distinct_games`（danmaku_eval 路径，分散只来自世界种子与强化抽签）与 `env_rand`（训练环境路径，`randomize=0.25`，每档位 `distinct_games`） |
| 默认路径黄金轨迹保持 46/0；经典模式不受影响 | 本任务**没有修改任何 C 核心、网页或根配置文件**，只新增 Python/JSON/文档；未重新运行 `check-golden.sh`（无需要） |

## 9. 本轮实际验证（2026-12-09）

**单元测试**：`.venv/Scripts/python.exe -m unittest discover tools/balance/tests`：60 项通过（当时；现 165 项含修复轮与闸门用例；原 28 + 新增 32，约 3 秒）。新增覆盖：失衡指数与 `objective.compute` 的 share 项逐位一致、收敛判定（能量/次数/难度三种不收敛各一）、停滞规则、接受规则、冻结窗口边界、FNV-1a 测试向量、**信赖域**（1500+ 随机向量解码后相对 P_k 的变化不超过调参区间宽度 25%，且在硬边界内；窗口裁到原区间、非搜索键不变；违规检测）、Boss 池权重与“上一轮 Boss”保留（第 2 轮的上一轮 Boss = 第 1 轮适应后的 Boss）、留出不显著时停止且不出补丁、版本号逐轮 +1（7、8）、补丁版本不符拒绝、最大轮数不再搜索、停滞第 3 轮停止、**中途中断后 `--resume` 不重做已完成步骤**（第 1 轮适应不重复）、已完成运行再 resume 为空操作、`auto_ship` 默认关闭、冻结窗口禁止推送与窗口后 `--ship-pending` 补发、推送失败不内嵌、`reuse_boss_run` 等待已有运行结束且**不启动训练**、训练进程死亡时的续训与超时、训练配置生成、图能渲染。

**极小真实冒烟**（`--smoke`，`tools/balance/runs/adapt-smoke/`，2 线程，约 34 秒；与第 4 波 B 并行，没有启动训练）：适应跳过（沿用 boss-b1 的 `boss_07630`）；评估 2 个种子；搜索 2 代 popsize 4（2 个种子）；留出 4 个种子、自助法 100 次。结果：

- 评估（P_1 = 默认 v6，2 个种子，**样本太小，只验证管线**）：NN Boss 失衡指数 0.7396、混合池 0.3261；NN Boss 课表能量占比约 58%、淋浴约 42%、桃李苑与金矿 0（与终评一致）；有效不同局数 2/2；env 路径 t2 随机化 0.25 的不同局数 2/2；
- 搜索：基线 2.2944 → 最好 0.7544（搜索种子上），留出复评：基线 0.9935，三个候选 1.0484 / 1.0444 / 1.2730，**没有候选优于基线**，按规则停止（`holdout_not_significant`），最终补丁保持 v6。这正是把关该有的行为：2 代 × 4 个体的搜索在留出种子上没有真实改进；
- 因为没有被接受的补丁，对冒烟搜索目录**手工调用了真实的 make_patch 步骤**（`--label rank1`，仅验证管线）：生成 22 个参数的 v7 补丁，信赖域核对与非搜索键核对通过，`source` 为 `auto-balance:adaptive`。该补丁是冒烟产物，**不是正式补丁，也未推送/内嵌**；
- 图：`tools/balance/runs/adapt-smoke/figures/balance-adaptive-{imbalance,shares}-smoke.png`（只有一个版本点）。没有写入 `docs/final-sprint/figures/`。

**没有验证**：真实适应训练（热启动 `--init-from` 路径、`env_args.params` 的键名是否与第 4 波 B 的 B2 实现一致、参数随机化与固定 `params` 的叠加方式）；多轮真实迭代与收敛；`push.py`/`embed.py` 实际调用；以 boss-b2 为 `reuse_boss_run` 的真实复用。

## 10. 局限

- **适应步数有限**：每轮默认 1.5 亿步，远小于从头训练；热启动的 Boss 可能只适应了一部分，评估里的 NN Boss 仍是“部分适应”的对手；
- **对手学生不随补丁重训**：学生档位模型（t0/t2/t4）是在旧数值上训练的，补丁变化大时它们的行为也会失真；Boss 池里没有对补丁重训过的学生；
- **适应训练的对手池**：用学生联赛 + 脚本学生（含 t1–t4 模型），评估只看 t0/t2/t4，t1/t3 不参与目标；
- **danmaku_eval 对 NN 对 NN 是确定的**：主评估的分散只来自世界种子与强化抽签，env 路径随机化是稳健性对照，两条路径的能量占比口径略有不同（总花费占比 vs 各局占比均值），收敛判定只用 danmaku_eval 路径；
- **各轮评估不是严格成对对照**：每轮 Boss 与补丁都变了，失衡指数跨轮比较只是趋势；
- **只有 AI 虚拟玩家数据**：真人数据到位后目标函数的 human 项（`--human`，配置项 `human`）会自动参与搜索与留出，但收敛判定（占比带、难度带）仍基于 AI 评估；
- **信赖域副作用**：窗口收窄使整数键（例如波数）在窗口窄于 1 时本轮不能变；浮点步长变细；
- **训练配置的补丁键名**：`env_args.params` 与 `launch.py`/`danmaku_vec` 的 `params` 关键字一致，集成时须与第 4 波 B 的 B2（boss-b2）实际用的键名核对；若 B2 另起了键名，改 `tools/train/configs/boss-adapt-r.json` 模板与 `iterate_steps.make_adapt_config` 一处即可；
- **冻结窗口**：本脚本的推送与内嵌受限；任务 HK 起 `tools.balance.push` 也拒绝窗口内推送（与 `iterate.DEFAULT_FREEZE` 共用同一定义），确需推送须显式 `--allow-freeze`（打印醒目警告），`--dry-run` 不受限；
- **检查点与磁盘**：适应训练完成后迭代器清理自己的 `boss-adapt-*` 运行目录的 `ckpt/*.pt`，只留本轮采用的、`last.pt` 与最新 `adapt.keep_ckpts`（默认 2）个；启动前检查剩余磁盘 ≥ `adapt.min_free_gb`（默认 5 GB）；复用的外部运行（boss-b2）绝不清理；`models/`、`league/` 副本与每轮 `candidates.jsonl` 不轮换；
- **PID 复用**：`pid_alive` 同时核对映像名含 python，并以 `train.log` 超过 `adapt.stall_hours`（默认 2 小时）未更新作为卡死/PID 被复用的兜底；仍可能被另一个长时间活跃的 python 进程骗过，但不会无限等到 12 小时超时；
- **ITER 修复轮（2026-12-09）**：上面各项来自两路独立审查的修复，对应测试在 `tools/balance/tests/test_iterate_review.py`；以上全是假实现下的单元测试结论，真实训练与评估路径（新增的样本闸门读 `eval.json` 的 `distinct_games`、检查点清理、停滞检测）未经真实长训验证；
- 强化选择率没有进入目标（沿用 `balance.md` §11 的局限）；本闭环补上的是 balance.md §6/§11 记载的“前三名策略微调未实现”——现在不是对前三名做微调，而是每轮让 Boss 在**当前补丁**下整体续训，再对候选做留出复评。注意：候选补丁本身（搜索产出的 rank1–3）仍没有各自再续训一遍 Boss，而是在下一轮用该补丁适应后的 Boss 复评。

## 11. 以正式 v7 为起点的真实冒烟（2026-12-09，第 5 波 INT7）

第 4 波 B 集成提交（6fa6e52）之后补做；全部为 AI 虚拟玩家数据，真人数据为 0。配置 `tools/balance/configs/adapt-smoke-v7.json`，运行目录 `tools/balance/runs/adapt-smoke-v7/`（不入库），命令 `.venv/Scripts/python.exe -m tools.balance.iterate --config tools/balance/configs/adapt-smoke-v7.json`，总用时 1 分 32 秒。

**与 B2 的接口核对（已验证）**：B2 在训练环境适配层加了 `env_args.patch`（补丁文件路径），本闭环的模板用 `env_args.params`（键值字典）。两者在 `danmaku_vec.merge_params` 合并后按契约 §3.2 顺序写入，同键以显式 `params` 为准；本次冒烟生成的 `boss-adapt.config.json` 里 `env_args.params` 的 30 个键值与 `patch_in.json`（v7，30 个参数）逐项相等，训练真实启动并跑完，所以无需改模板。`danmaku_vec.DanmakuVecEnv(role='boss', patch=<patch_in.json>)` 可加载冒烟补丁；`tools/train/tests/test_patch_params.py` 保证环境内配置哈希与网页同补丁（版本号除外）一致。

**真实适应训练**：`ppo.init_from` = boss-b1 的 `ckpt_07630.pt`，2 百万步（16 次更新，约 61 秒，56618 步/秒），产物 `boss_00016.udnn`（sha256 前 12 位 `582c774cc147`，FNV-1a 3611130303）。这只验证“热启动、补丁参数写入、产物登记”路径；2 百万步远不足以让 Boss 适应，Boss 仍只用课表与淋浴（课表能量占比约 55.5%、淋浴约 44.5%，桃李苑与金矿 0），NN 失衡指数 0.7038，混合池 0.1499，难度在带内。评估只有 2 个种子，**数字不能当结论**。

**NN Boss 权重确实生效（已验证）**：第 1 轮 `search/config.used.json` 的 Boss 池为 `nn_current`（本轮适应后 Boss，权重 0.4，`boss_00016.udnn`）、`nn_previous`（上一轮 Boss = 起点 boss-b1 `boss_07630.udnn`，权重 0.2）、`skilled` 0.2、`casual` 0.2，即 NN 合计 0.6。**母代理的诊断证据（未独立验证，独立评估由另一任务补做）**：在 v7 下从零训练（`boss-v7-fresh`，1.5 亿步）与加大熵系数续训（`boss-v7-explore`）的 Boss 最终都只用课表与淋浴，桃李苑与金矿为 0；b2 续训 3 亿步同样如此。初步判断不是热启动锁死，而是 NN Boss 在 v7 数值与当前奖励下认为这两招确实更划算，所以 v7 的均衡主要来自脚本 Boss，**闭环第 1 轮应以适应后的 NN Boss 为主要依据**——这也是池里 NN 权重取 0.6 的原因。

**搜索与把关**：2 代 × popsize 4 × 2 个搜索种子，基线 0.4048、最好 0.4493（没有优于基线）；4 个留出种子：基线 0.2736，三候选 0.4351 / 0.5966 / 0.3489，没有候选优于基线，按规则 `holdout_not_significant` 停止，最终补丁保持 v7（30 个参数，路径在 `final.json`）。极小规模下这是预期行为，不代表真实搜索效果。

**续跑与不重复（已验证）**：对已完成运行执行 `--resume` 0.4 秒返回，`tools/train/runs/` 下仍只有一个 `boss-adapt-smoke-v7-r01`，未重训、未重复发布（`auto_ship` 关闭，没有 push/embed）。

**其余回归**：`bash .sprint-logs/check-golden.sh` 46/0；`unittest discover tools/balance/tests` 165 项通过；`tools/train/tests` 70 项通过。

**仍未验证**：正式 `adapt-v7` 四轮（每轮 1.5 亿步适应）；`push.py`/`embed.py` 自动发布路径；多轮真实迭代与收敛；以 boss-b2 为 `reuse_boss_run` 的复用（b2 已训完，boss-b2 的 `summary.json` 存在，正式运行时第 1 轮会直接取其最终模型，但此路径本轮只在假实现下测过）。

## 12. 正式运行 adapt-main（2026-12-09 启动，运行中）

以下只记录已发生的事实；运行结果出来之前不写结论。全部为 AI 虚拟玩家对局，真人数据为 0。

**配置** `tools/balance/configs/adapt-main.json`（由 `adapt-v7.json` 派生，运行名 `main`，运行目录 `tools/balance/runs/adapt-main/`）：起点补丁为正式 v7（`tools/balance/runs/bal7/patch/patch_v7.json`）；最多 4 轮；第 1 轮复用已训完的 `tools/train/runs/boss-b2`，第 2 轮起每轮适应 1.5 亿步；评估 64 个种子外加 32 个环境随机化局（t2、t4）；搜索 30 代、种群 14、32 个种子、每轮 `--max-minutes 90`；留出复评 128 个种子；`auto_ship=false`（先不自动推送，逐版人工确认后发布）；冻结窗口沿用默认值（2026-12-10T16:00 ～ 2026-12-11T02:00，窗口内即使开启 auto_ship 也只落盘）。

**进程**：`python -m tools.balance.iterate --config tools/balance/configs/adapt-main.json` 以隐藏窗口的分离进程启动，PID 47728，启动时间 2026-12-09 16:16:35（本地时间）。日志 `tools/balance/runs/adapt-main/iterate.log`，标准错误 `iterate.err`。

**启动后 1 分钟内已发生**：第 1 轮适应一步 0 秒完成（复用 boss-b2，未启动训练）；评估 31 秒完成：NN 失衡指数 0.7153，混合池 0.1518，难度带内、逐档位占比均未达标；随后进入第 1 轮搜索。

**已知的假警告（已修复检查函数，进行中的进程不受影响）**：日志出现“复用的训练运行 boss-b2 的 env_args.params（0 项）与 P_1（30 项）不一致”。原因是 boss-b2 通过 `env_args.patch` 指向 `tools/train/runs/boss-b2/patch_v7.json` 文件传入补丁，而旧 `_check_reuse_params` 只比较 `env_args.params`。任务 HK 已改 `iterate_steps.py`：新增 `used_env_params()`，按 `danmaku_vec.merge_params` 同一语义（补丁文件在前、`params` 在后、同键后者为准）合并后再比较，并补了单元测试（`tools/balance/tests/test_iterate_review.py`）。**正在运行的 adapt-main 进程在启动时已加载旧模块，仍会在日志里保留这条假警告，直到重启或 `--resume` 才用新代码**；它不影响任何结果（只是日志警告）。

**预计耗时（估计，不是实测）**：第 1 轮无适应训练，约 90 分钟搜索 + 留出复评；第 2 轮起适应 1.5 亿步按冒烟速度（约 5.7 万步/秒，独占）约 45 分钟，与搜索不并行，所以每轮约 2.5～3.5 小时；四轮合计约 9～13 小时。留出复评耗时尚无实测。

**查看进度**
```
tail -f tools/balance/runs/adapt-main/iterate.log
cat tools/balance/runs/adapt-main/state.json
cat tools/balance/runs/adapt-main/iterations.csv      # 每轮结束后生成
ls tools/balance/runs/adapt-main/round-01            # 各步骤标记文件
tasklist | grep -i python                            # 进程是否存活
```

**停止与续跑**：在 PowerShell 用 `Stop-Process -Id 47728` 停止 iterate 进程（若正处在适应训练步，训练进程由 launch.py 单独拉起，需另行确认并结束对应训练运行，不要误杀别的运行）。续跑：
```
.venv/Scripts/python.exe -m tools.balance.iterate --config tools/balance/configs/adapt-main.json --resume
```
已完成的步骤不重做，搜索已有 `log.csv` 时自动续搜。补丁被接受但处于冻结窗口时落盘为 `PENDING_RELEASE.json`，发布仍须人工确认。

## 13. 已知局限：第 1 轮目标不含 Boss 死亡率（任务 HK 补记）

- **事实**：`adapt-main.json`（由 `adapt-v7.json` 派生）的难度目标项是 Boss 中位存活秒、每分钟击倒数等，**没有 `boss_dead_rate` 项**（`objective.py` 支持该项，但配置未启用）。正式 v7 补丁正是在这个目标下选出的（`balance.md` §12.7–§12.8），所以 v7 对 Boss 死亡率没有任何约束。
- **后果（AI 虚拟玩家数据，同一批评估口径；不是真人数据）**：v7 使 Boss 死亡率明显下降——t2 档由 13% 降到 5%，t4 档由 55% 降到 16%。即学生更难击倒 Boss，“Boss 死亡结束一局”的难度档位被拉向 Boss 更安全的一侧。adapt-main 第 1 轮沿用同一目标，因此第 1 轮的接受与否也不会约束这一项。
- **计划（只是计划，本任务未改配置、未动运行）**：adapt-main 第 1 轮结束后，若要把 `boss_dead_rate` 纳入各档位目标（需先定各档目标带，参考 v7 之前的 13%/55% 与现值 5%/16%），须由母代理决定是否停下 PID 47728 并改配置续跑（`--resume`；已完成的第 1 轮标记文件会被复用，改目标后第 1 轮的搜索与留出结论需判断是否作废重做）。在这之前，adapt-main 的各轮结论都应带上“目标不含 Boss 死亡率”的前提。

## 14. adapt-main 第 1–2 轮结果（2026-12-09，运行中）

数据来源：`tools/balance/runs/adapt-main/iterations.csv`、各轮 `summary.json` / `patch_out.json`（已归档到 `docs/final-sprint/evidence/balance/adapt-main/`；全部为 AI 虚拟玩家对局，真人数据 0）。

| 轮 | Boss | NN 失衡 | 混合池失衡 | 难度在带内 | 留出差值（128 种子） | 产物 |
|---|---|---|---|---|---|---|
| 1 | 复用 `boss-b2` @ v7 | 0.7153 | 0.1518 | 否 | −0.2189 [−0.2534, −0.1839] | v8（33 参数），接受 |
| 2 | 新训 `boss-adapt-main-r02` @ v8 | 0.8127 | 0.1691 | 否 | −0.2296 [−0.2568, −0.1876] | v9（33 参数），接受 |

**能确认的（正面）**

- 闭环按设计跑通：Boss 在补丁下续训 → 评估 → 收敛判定（两轮均未收敛）→ 信赖域 ±25% 搜索（两轮各 30 代、约 5,400 秒、421 个候选）→ 128 留出种子成对自助法（B=1000，种子 3900001 起）→ 接受并生成下一版补丁。两轮留出区间都不含 0。
- 补丁方向可解释：v9 把课表弹速 192→165、金矿预警 13→10、金矿弹速 370→388 等，目标是把学生侧四招能量占比拉回 [15%, 40%]。t4 学生侧课表占比 56%→40%，金矿 15%→18%（`patch_out.json` 内 notes）。
- 发布闸门仍为 `auto_ship=false`；v8/v9 都只落盘在 `round-0N/patch_out.json`，没有推送或部署，线上仍是 v7。

**必须同时写的问题（负面）**

- **NN Boss 在任何补丁下都只用课表 + 淋浴**：两轮评估中 NN Boss 的桃李苑与金矿能量占比都是 0.00（各档位一致）。连续两轮“Boss 自适应”没有改变这一行为。
- **第 2 轮 NN Boss 对 t4 崩成僵局**：在 v8 下续训的 Boss 对 t4 每分钟击倒 0.67（第 1 轮同一口径为 5.18），三分钟击倒中位 2，Boss 死亡率 0；64 局只有 **1 种**不同结果（`distinct_games.nn_by_tier.t4 = 1`，第 1 轮为 23）。即最强档对局基本变成“谁也打不死谁”。该轮 `difficulty_in_band` 仍为 False，且 t4 被标为样本不足。
- **失衡指数没有下降**：NN 0.7153 → 0.8127，混合池 0.1518 → 0.1691。接受依据是搜索目标与留出复评，不是 NN Boss 变均衡。
- 难度目标仍不含 `boss_dead_rate`（§13），两轮的接受都不约束“Boss 被击倒”的比例。

**结论**：作为“招数强度自适应”的机制，闭环可用且证据完整；作为“让 Boss 学会均衡用招”的手段，目前**没有效果**，且第 2 轮出现了 t4 僵局这一退化信号。不得写成“自适应有效”或“失衡指数下降”。

**待决（需用户决定）**：第 3 轮已在 v9 下续训（2026-12-09 20:11 起，1,145 次更新，约 50 分钟）。是否在它结束后停止运行、把 `boss_dead_rate` 加入目标并重启（`--resume`，已完成轮次是否作废需判断），还是让 4 轮跑完再统一评估。冻结窗口 2026-12-10 16:00 前必须定。

### 14.1 第 3 轮与最终停止（2026-12-09 20:57）

- **第 3 轮**：Boss `boss-adapt-main-r03` 在 v9 下续训 1,145 次更新（2,767 秒），评估（28 秒）：NN 失衡 **0.6227**，混合池 0.1096，难度仍在带外，t4 仍被标“样本不足”，未收敛。
- **第 2 轮的 t4 僵局没有延续**：同一部署口径下，t4 从第 2 轮的 0.67 击倒/分、Boss 死亡 0、**1 种**不同结果，回到 **3.77 击倒/分、Boss 死亡 0.328、14 种**不同结果（64 局）。t0 17.89 / 0.203 / 63 种，t2 7.32 / 0.000 / 28 种。
  - **本条原写“更像 r02 检查点退化”，已被 §14.2 的矩阵诊断推翻**：v7 下 r02 正常（4.87 击倒/分、25 种），v8 下 b2 也不锁（2.72、8 种），只有 r02 × v8 精确参数才锁，属三方交互。修正见 §14.2。
  - 但 t4 的 14 种不同结果仍低于收敛判定要求的 `min_distinct=16`，t4 相关结论依旧偏弱。
- **循环以 `oscillating` 停止，不是收敛**：检测规则是连续三版补丁（v7→v8→v9）中被调整的键里有 ≥60% 方向相反。这提示多轮局部搜索在交替方向上来回改同一批参数。
- **最终补丁 v9**（`round-02/patch_out.json`，33 参数），`auto_ship=false`，未推送、未内嵌；线上仍是 v7。
- **仍未解决的方法学缺口**：第 2 轮在 t4 有效样本只有 1 时仍被接受。接受闸门只看留出目标函数，不看 NN 对局是否退化。需要加“有效样本量 + 僵局下限”闸门，否则同类补丁仍可能被放行。诊断工作流正在量化这一点。

## 15. 僵局诊断与修复（2026-12-09，用户要求追查）

**问题**：第 2 轮 `r02 × v8` 在 t4 部署评估只有 0.67 击倒/分、Boss 死亡 0、64 局 1 种结果。用户认为“有僵局不一定是坏事，解决并写进报告是亮点”，要求追查。

**方法**：新增 `tools/train/scripts/eval_matrix.py`（63 个单元测试），跑 3 Boss（b2 / r02 / b1）× 3 补丁（v7 / v8 / v9）× 3 档 × 3 口径（deploy / rand0.25 / sample）= 81 格、每格 64 局；另有拆解复现（v7 上逐项换 v8 参数，22 个变体）与参数扫描。证据在 `tools/train/runs/stalemate-matrix/`（`matrix.json`、`diag/`、`ablation/`）。全部为 AI 虚拟玩家对局。

**结论（均已验证）**

1. **确定性死锁，不是统计波动**：144 个种子（2000001–、3000001–、4100001–）逐字段同签名——`kills=2`、`ticks=10800`、`boss_hits_taken=2`、`perk_picks=0`、`deployed=3`、`accepted=(0,30,0,2)`。
2. **机制**：首波 3 名学生击倒 2 名后，最后 1 人恰好落在课表离散横向弹道的空档；课表每局 1218 发只中 4 发（0.33%，`b2@v7` 为 2.93%）。`all_down` 永假 → 不开始下一波、不发强化 → 被 10800 tick 截断。不是能量不足（满能量闲置仅 0.5%）、不是放不出招（拒绝计数全 0）。
3. **三方交互，不是单因素**：`r02@v7` 正常（4.87 / 25 种）、`b2@v8` 不锁（2.72 / 8 种），只有 `r02@v8` 锁死；在 v7 上同时替换 v8 的课表与淋浴两招才复现，单独换一招不锁。
4. **几何刀锋**：`course.lane_spread_px` 129 锁、130 解（3.88 / 21 种）、131/132 又锁、133 解（4.62 / 24 种、Boss 死亡 2/64）、141 解（4.54 / 26 种）。本条的“种数”按含出招序列的签名统计；接受闸门读的 `eval.json` 也是这个签名，但矩阵导出与 `stalemate` 判定用含 `deployed` 的签名，同一批 64 局为 130→19、133→20、141→18，两种签名都远高于阈值 8（见 `tools/train/runs/stalemate-fix/summary.json` 与 `diag/out-*.json`）。从 v8 出发任何单参数回退 1 个单位就能破锁——说明不存在“某招被改坏”，也不能靠挪一格当修复。
5. **接受闸门从不看有效样本**：`accept_decision` 只读留出目标函数，`distinct_games` 只用于收敛判定。第 2 轮因此在 t4 有效样本 = 1 时仍接受并产出 v9。部署口径各格有效样本 1–25/64（中位 13），rand0.25 为 61–64——**按 64 个种子报部署口径均值会高估独立性**。
6. **两条执行路径在 v8 上分叉**：同一输入训练环境（argmax、不随机化）5.39 击倒/分，部署 0.67，相差 8.1 倍；v7 只差 3.7%。根因未定位，标为未定；因此闸门必须跑部署口径，不能只跑训练环境。
7. **不是纯截断**：30 分钟口径下仍有 22/64（34.4%）跑满 108000 tick 未结束——但它们已推进到第 2–3 波，不是严格首波锁（严格首波锁只在 180 秒口径是 64/64，30 分钟口径 0/64；见修复小节）。报告须同时给 180 秒与 30 分钟两组数字，并写清口径。
8. **学生侧背景因素**：Boss 6 点血、每命中 1 点、无被动回复；学生弹速 260 < Boss 移速 270 且不预判，180 秒只造成 2–3.5 点伤害。这是全局低命中，不是本次锁死的近因（rand0.25 下同样设置不锁）。

**修复（已实现并独立复核，2026-12-09；工作流 `stalemate-fix`，4 个子代理，复核结论 `pass_with_issues`）**

- **P0 接受闸门（`tools/balance/iterate.py`）**：`accept_decision` 先按原规则判留出，通过后再查三项——每个档位不同结果局数 ≥ `min_distinct`（默认 8）、t4 击倒 ≥ 1.0/分、t4 Boss 死亡率 ≤ 0.7；任一不过即拒绝：不出补丁、不推进版本、`stop_reason="gate_rejected"`。闸门读 `eval.json` 的 `report.nn.t4`（部署口径）与 `distinct_games.nn_by_tier`，不读混合池。真实回放（直接读运行目录）：第 1 轮通过（t4 23 种 / 5.177 击倒/分 / Boss 死亡率 0.141）；第 2 轮留出本身通过（−0.2296，CI [−0.2568, −0.1876]，Bonferroni 上界 −0.1873）但被闸门拒绝（“有效样本不足：t4 distinct=1 < 8；t4 击倒 0.67/分 < 1.0（僵局）”）；第 3 轮通过（14 种 / 3.7666 / 0.328）。留出与闸门同时失败时停止原因只记留出（先发生），`summary.gate.ok` 如实记录闸门自身三项结论。缺字段（旧评估或字段改名）仍放行以保持向后兼容，但会写日志“闸门数据缺失 …”，不再静默。测试 `tools/balance/tests/test_accept_gate.py` 17 项（真实回放 + 边界 + Runner 不写补丁 + 缺字段告警），balance 全套 165 项通过。
- **P0 矩阵导出（`tools/train/scripts/eval_matrix.py`）**：deploy 行新增 `deployed`、`waves_cleared`、逐招 `patterns`（接受数、弹丸、命中、击倒、能量、`kills_per_energy`、各类拒绝计数）、`energy_full_idle_ratio`、`stalemate` 标志、`path_ratio`（deploy 对 rand0.25 的击倒/分，超出 [0.5, 2.0] 记 `path_mismatch`）。与旧 `matrix.json` 共有的 6 格逐字段比对完全一致（只多出上述新字段），63 个单元测试。`r02@v8@t4` 的 `path_ratio` 为 0.105（部署 0.667/分 对 rand0.25 6.338/分），再次印证第 6 条。
- **P1 参数恢复**：`patch_v8b` 与 v8 的 33 个参数中只差 `course.lane_spread_px` 129→141。3 分钟口径（64 局，种子 2000001 起）：

| lane | 不同结果 | 击倒/分 | 上场人数 | 击倒范围 | 严格首波锁 |
|---|---|---|---|---|---|
| 129（v8 对照） | 1 | 0.667 | 3 | 2 | 64/64 |
| 139 | 27 | 5.247 | 18–25 | 12–21 | 0 |
| 140 | 18 | 3.915 | 7–18 | 6–17 | 0 |
| **141（v8b）** | 18 | 4.537 | 12–25 | 9–20 | 0 |
| 142 | 25 | 5.048 | 12–25 | 11–21 | 0 |
| 143 | 19 | 4.743 | 12–25 | 12–19 | 0 |

  选 141：邻域 139/140/142/143 全部开锁，不是孤立点。30 分钟口径：141 为 57 种 / 5.101 击倒/分 / Boss 死亡 64/64 / 0 局截断；种子族 3000001 与 4100001 也无锁死（18 种 / 4.787、14 种 / 4.516）。
- **30 分钟口径的细节（必须如实写）**：v8 对照在 108000 tick 下仍 22/64 跑满全程，但**不是严格首波锁**——它们已推进到第 2–3 波（13 局击倒 6 / 上场 7，9 局击倒 11 / 上场 12）；严格首波锁（击倒 < 3 且上场 = 3 且跑满）只在 180 秒口径是 64/64，在 30 分钟口径是 0/64。所以应表述为“跑满 30 分钟仍未结束、卡在后续波”，而不是“30 分钟仍首波锁死”。
- **未做，需用户批准**：在 `packages/core/core/world.c` 给进行中的波加“超时强制推进”机制兜底。属核心玩法规则变更，会影响所有模式与回放，不在本次自动执行范围。

**修复的已知局限**

- 两个“不同结果局数”不是同一个量：闸门读 `eval.json` 的签名（含出招序列），矩阵导出与 `stalemate` 判定用含 `deployed` 的签名；同一批 64 局为 141→26 / 18、133→24 / 20、130→21 / 19、r02@v7→30 / 25。被观测的锁死格两种签名都是 1，结论不变，但报告须写明用的哪一个（本文件第 4 条与报告均按“含出招序列的签名”叙述）。
- 闸门默认启用（`DEFAULT_CFG`；`deep_merge` 下未写 `gates` 的旧配置重跑也会启用）。这是有意的 fail-safe：闸门只能拒绝出补丁，不改变玩法；但它确实会改变历史配置的重跑结果，故记在此。已实现的三轮运行发生在闸门之前——闸门目前只有合成测试与真实回放证据，尚未在任何一次真实迭代中自动生效过。
- `stalemate-fix/summary.json` 的派生字段（`hard_lock_strict`、`truncated_ticks` 等）由临时脚本汇总，仓库里没有对应生成器；复核代理按原始输出独立重算了全部 10 条，定义：`hard_lock_strict = count(kills<3 且 deployed==3 且 ticks==max_ticks)`，`truncated_ticks = count(ticks==max_ticks)`。
- 矩阵 81 格中只有 6 格做了“导出前后逐字段一致”的比对（其余 75 格没有导出前的副本），该结论的适用范围即这 6 格。另 `verify-export` 的 r02@v7@t4 为 25 种，而 round-01 `eval.json` 同 Boss 同补丁为 23 种，是种子族不同（部署评估配置种子对 2000001 起），两者不可直接互证。

**报告口径**：写成“一次差点被放行的僵局被定位成可复现机制、并由新闸门堵住”，不写“自适应有效”；不得把“闸门能拦住”写成“僵局已修”。
