# 第二环：AI 驱动的自动平衡（任务 B）

状态说明（沿用 `AGENTS.md`）：

- **已实现**：`tools/balance/` 下的搜索空间、评估、目标函数、CMA-ES 搜索（可续跑）、留出复评（自助法）、补丁生成、推送、网页嵌入、画图脚本与单元测试。
- **已验证**：28 项单元测试通过；2026-12-09 做了两次小规模**演练**（见 §8），管线从参数表到补丁、图表端到端跑通；验证代理另做了一次极小复跑与补丁独立核对（§8.4）。
- **未运行**：`push.py`（没有向任何服务器推送）、`embed.py`（没有改 `apps/web/src/content/patch.json`）；正式 v7/v8 尚未运行。
- **数据口径**：本文所有评估数字都来自 `danmaku_eval` 的 **AI 虚拟玩家对局**（脚本 Boss × 脚本/模型学生），不是真人数据。人类项读的是第三环导出的真人选招占比；两次演练时没有真人数据，人类项为 0。

依据：`docs/final-sprint/HANDOFF.md` §8、`docs/final-sprint/CONTRACT.md` §3.2（参数表与补丁应用顺序）、§6.2（内嵌补丁格式）、§7（`POST /api/admin/patches`），`tools/train/env/README.md` §6（`danmaku_eval` 输入输出）。

## 1. 文件

| 文件 | 作用 |
|---|---|
| `tools/balance/space.py` | 从 `sim --dump-params` 读参数表；定义搜索空间（键白名单、归一化、取整、死区） |
| `tools/balance/evaluate.py` | 参数 → `danmaku_eval`（Boss 策略池 × 学生档位池 × 成对种子）→ 指标 |
| `tools/balance/objective.py` | 目标函数五项，各项单独输出 |
| `tools/balance/search.py` | CMA-ES（`cma` 4.6.0），断点续跑、CSV/JSONL 日志、前 N 名 |
| `tools/balance/holdout.py` | 前 N 名 + 基线在留出种子上复评，按种子成对自助法 95% 区间，选定最终候选 |
| `tools/balance/make_patch.py` | 补丁 JSON、参数前后对照 Markdown、证据 JSON、中文更新日志 |
| `tools/balance/push.py` | `POST /api/admin/patches`（`ADMIN_TOKEN` 只从环境变量读） |
| `tools/balance/embed.py` | 把补丁写入 `apps/web/src/content/patch.json`（只提供，不在本任务运行） |
| `tools/balance/plot.py` | “不平衡指标随版本下降”、四招占比前后对照、CMA-ES 搜索曲线 |
| `tools/balance/configs/dryrun.json`、`dryrun-both.json` | 两次演练的配置 |
| `tools/balance/configs/v7-template.json` | 正式 v7 的模板（**规划，未运行**；Boss 模型与档位由母代理补全） |
| `tools/balance/tests/` | unittest |

## 2. 流程与命令

所有命令在仓库根目录运行；后台有训练进程时线程不超过 4（评估默认 4 线程）。

```bash
PY=.venv/Scripts/python.exe
$PY -m tools.balance.space                                   # 查看搜索空间（37 维）
$PY -m tools.balance.search  --config tools/balance/configs/dryrun.json --out tools/balance/runs/dryrun --threads 4 --max-minutes 12
$PY -m tools.balance.search  --out tools/balance/runs/dryrun --resume --generations 20      # 续跑（读运行目录里的配置与 state.pkl）
$PY -m tools.balance.holdout --run tools/balance/runs/dryrun --workers 4 --threads 4
$PY -m tools.balance.make_patch --run tools/balance/runs/dryrun --dryrun                   # 正式版去掉 --dryrun
$PY -m tools.balance.plot versions --evidence <run>/patch/evidence_v7.json [<run8>/patch/evidence_v8.json]
$PY -m tools.balance.plot shares   --evidence <run>/patch/evidence_v7.json
$PY -m tools.balance.plot search   --run <run>
ADMIN_TOKEN=… $PY -m tools.balance.push --server http://<服务器> --patch <run>/patch/patch_v7.json   # 未运行
$PY -m tools.balance.embed --patch <run>/patch/patch_v7.json                                         # 未运行
$PY -m unittest discover -s tools/balance/tests -t .
```

`plot.py` 默认输出到 `docs/final-sprint/figures/`；演练的图用 `--out-dir` 放在运行目录里（见 §8）。`search.py` 的基线补丁默认读 `apps/web/src/content/patch.json`（只读），`--base-patch none` 表示默认配置；做 v8 时把 v7 补丁文件作为 `--base-patch`。

## 3. 搜索空间（`space.py`）

- 参数表现场运行 `build/native/sim.exe --dump-params` 读取（也可 `--param-table` 指定 JSON），快照存进运行目录的 `param_table.json`。演练时为 62 键、默认配置哈希 `759189668`。
- 默认 37 维 = 四招相关 25 个键 + 12 个强化幅度：
  - 每招 `cost`、`windup_ticks`、`bullet_speed`、`wave_count`；桃李苑/课表/金矿 `manual_shots_per_wave`；桃李苑/金矿 `manual_arc_span_deg`；课表 `lane_spread_px`；金矿 `spawn_safety_radius`；淋浴 `corridor_width`、`manual_density_pitch_px`。
  - 不搜：课表 `corridor_width`（手动路径只作校验，调参区间仅 110..130）、各招 `active_ticks` 与 `manual_entry_inset_px`（只影响时长与出生位置）、各招 `wave_interval_sec`。可在配置 `space.keys` 里用键名或通配（`ring.*`、`perk.*.magnitude`）改写。
- 归一化：`x = (v − tune_min)/(tune_max − tune_min)` ∈ [0,1]，CMA-ES 带边界 [0,1]。
- 解码取整：整数键四舍五入；浮点键按“区间宽度/10 向下取到 10 的整数次幂”取整（弹速 10、角度 1、幅度 0.01 等）；按整数生效的强化幅度（扩招、评估优秀、桃李满园、深挖、加时）步长 1，挂科返点 0.5。取整后一律夹回调参区间——调参区间在硬边界内，所以补丁**只会落在硬边界内**。浮点上界如 `0.449999988` 会向内取到 0.44，避免 JSON 的 0.45 在服务器的 double 比较下“超出”硬边界。
- 基线 = 默认值叠加基线补丁（960×720 参考值，契约 §3.2）。离基线不足半个步长、或归一化距离小于死区 `space.deadzone`（演练 0.08）时取基线值。
- 评估时传给 `danmaku_eval` 的 `params` 是“相对默认配置”的完整覆盖；`danmaku_eval` 按契约 §3.2 顺序（默认 → 写参数 → 缩放场地）构造配置。

## 4. 评估（`evaluate.py`）

- **Boss 策略池** `eval.bosses`：每项 `{name, kind: script|model, preset, tuning, model, weight}`。脚本强度预设（`script/skilled/casual/novice`，可加 `tuning` 覆盖）与 NN 模型文件都支持；多项按权重合并，就是“预设/人格混合”（`danmaku_eval` 一次只跑一个 Boss，混合在 Python 侧做）。
- **学生档位池** `eval.tiers`：`{name, model（null = 脚本学生）, mix, weight, target}`。
- **成对种子**：所有候选用同一组世界种子（公共随机数），候选之间的差异只来自参数。演练搜索种子 3100001–3100016，留出种子 3900001–3900048；都与训练留出种子 2000001–2000064 不重叠，`holdout.py` 会拒绝与搜索种子重叠的留出种子。
- **评估单元**：一次 `danmaku_eval` 调用 = 一个 Boss × 一组种子 × 全部档位。搜索时每个 Boss 一次调用（4 线程）；留出时每个种子一个单元（4 个进程 × 1 线程）。汇总只用原始计数（接受次数、能量、击倒、命中、各类拒绝）和逐局记录，所以任意子集、重抽样都能精确重算；单元测试验证了“按种子拆开评估再合并”与“一次评估”指标一致。
- **输出指标**（每个档位 + 档位加权平均）：每招能量占比与次数占比、每百能量击倒、拒绝率（总计与按原因）、Boss 存活秒分布（中位、四分位、均值；截断局按截断计，是删失数据）、三分钟击倒数分布（`max_ticks = 10800` 时每局击倒数就是三分钟击倒数）、每分钟击倒、Boss 死亡率、Boss 受击、满能量空转占比。
- 分位数用频数权重的逆分布函数（Hyndman–Fan 第 2 型），保证“权重 2 的一局”与“两局相同对局”结果一致，自助法的重抽样次数可直接当权重。
- 证据里记录 `danmaku_eval.exe` 与各模型文件的 sha256（评估器可能被其他任务重建）。

## 5. 目标函数（`objective.py`，越小越好）

`total = w_share·share + w_cv·efficiency_cv + w_diff·difficulty + w_reg·reg_l1 + w_human·human`，演练权重 1 / 0.5 / 1 / 0.5 / 1。

| 项 | 定义 |
|---|---|
| `share` | 每个档位四招占比偏离 [15%, 40%] 的距离之和，按档位权重平均。`share_metric` 可为 `energy_share`（默认，与服务器人类特征同口径）、`use_share`，或两者列表（取平均） |
| `efficiency_cv` | 每个档位四招“每百能量击倒”的变异系数（总体标准差/均值），按档位平均；从未使用的招记 0，全 0 记 1 |
| `difficulty` | 每个档位 `target` 里每个指标落在 [lo, hi] 外的距离 ÷ (hi − lo)，求和后按档位平均。可用 `survival_median_sec`、`kills_3min_median`、`kills_per_min`、`boss_dead_rate`、`reject_rate` |
| `reg_l1` | 离散后的归一化值与基线之差的绝对值平均（让补丁小而可读） |
| `human` | 读第三环导出的人类选招能量占比（服务器 `/api/insight` 的 `patternShare.skills`/`runsUsed`，或 `tools/insight` 产出的 `{n, shares}`），权重 `min(1, n/200)`。模型：人类在候选配置下的占比 ≈ AI 占比(候选) + [人类占比 − AI 占比](基线)，对它施加与 `share` 相同的区间惩罚。只读真人字段，`bots` 段一律不读；无文件或 n = 0 时为 0。**来源必须可确认是真人**：要么是 `/api/insight` 完整响应（顶层含 `humanRuns`，只取顶层 `patternShare`），要么文件显式声明 `"isBot": false` 或 `"data_source": "human…"`；声明为机器人/AI 的文件、来源不明的文件（例如单独存下的 `bots` 段，形状与真人段相同）直接报错，不会被当成人类数据。HANDOFF §8 的人类“效率”目前没有进入该项（服务器 `/api/insight` 不提供真人分招效率） |

每项单独写进 `log.csv`、`candidates.jsonl`、`holdout.json` 与证据文件，便于画图。

## 6. 搜索与留出

- **CMA-ES**：`cma.CMAEvolutionStrategy`，x0 = 基线，`sigma0`、`popsize`、代数、随机种子可配；每代结束把 CMA 状态与 numpy 随机数状态写进 `state.pkl`，`--resume` 续跑；相同的离散参数只评估一次（缓存）。`--max-minutes` 到时在当前代结束后停止。结束后从全部候选里按目标值取前 3 名（去重）写入 `top.json`。
- **留出复评**：基线 + 前 3 名在留出种子上重评；按种子做 B 次（演练 1000）重抽样，所有候选共用同一组重抽样下标（成对），给出每个指标的 95% 区间与“候选 − 基线”差值的 95% 区间。选定规则：在点估计优于基线的候选中，优先选差值区间上界 < 0 的，其中点估计最小者；都不显著则选点估计最小者并标 `significant=false`；没有候选优于基线时不选，`make_patch` 拒绝出补丁。
- HANDOFF §8 的“前三名做策略微调后再复评”针对 NN Boss；脚本 Boss 无需微调，本工具**没有实现**微调步骤。

## 7. 补丁产物（`make_patch.py`）

运行目录 `patch/` 下：

- `patch_v7.json`：`{version, name, notes, params:[[键, 值]…], evidence, source}`。`params` 是相对默认配置的完整覆盖（契约 §3.2 每次都在默认配置上写参数，所以 v8 会包含 v7 仍保留的改动），按参数表顺序；生成前按参数表校验（键存在、无重复、整数键为整数、在硬边界内、搜索键在调参区间内）。`version` 从 7 起，`name` 形如“教学改革第 1 版”（演练加“【演练】”前缀），`notes` ≤ 4000 字（服务器上限），`evidence` 是精简摘要，`source` 为 `auto-balance:cma-es`（演练为 `auto-balance-dryrun`）。
- `diff_v7.md`：默认 / 上一版 / 本版对照表与目标函数各项改前改后（含差值区间）。
- `evidence_v7.json`：各指标改前/改后与 95% 区间、差值区间、搜索与留出种子、评估配置（含评估器与模型 sha256）、目标函数配置、人类数据样本量、参数表版本。
- `changelog_v7.md`：按模板自动生成的中文更新日志。只写真实变化（相对上一版），每招先列一行基线依据，再逐条写“改前→改后（加强/削弱）”：方向与该招单项需求一致时写“因为……”；不一致时如实写“联合搜索中的配套调整，方向与该招单项需求相反”。“加强/削弱”按参数含义判断（例如费用、预警时长增大为削弱，弹速、弹数增大为加强）。

`push.py` 默认拒绝推送演练补丁，`embed.py` 默认拒绝写入演练补丁和版本回退。

## 8. 小规模演练（**演练，非正式补丁**）

两次演练都于 2026-12-09 在本机运行（4 线程，与后台训练并行），产物在 `tools/balance/runs/dryrun/`（演练 A）与 `tools/balance/runs/dryrun/share-both/`（演练 B）；`tools/balance/runs/` 应加入 `.gitignore`（本任务所有权外，交母代理处理）。

**共同设置**：Boss = 脚本 `skilled` 预设；学生档位 = 核心脚本学生、阶段一学生模型 `student-s1/models/student_00080.udnn`、`student_00320.udnn`（mix 1000）；3 人首波、强化开、960×720、`max_ticks` 10800（3 分钟）；搜索种子 16 个、留出种子 48 个、自助法 1000 次；CMA-ES `popsize` 12 × 10 代（120 次评估）、`sigma0` 0.2、死区 0.08。**难度目标是演练用占位值**：script 档三分钟击倒中位 [40, 80]，s1_00080 档 [15, 40]，s1_00320 档 [8, 30] 且 Boss 中位存活 [90, 180] 秒。

**耗时（实测）**：演练 A 搜索 4 分 58 秒、留出 36 秒；演练 B 搜索 4 分 52 秒、留出 37 秒；另为在证据里补记评估器哈希把两次留出各重跑一次（结果与第一次逐项相同，确定性），合计约 12.5 分钟。

### 8.1 演练 A：占比惩罚只看能量占比（`dryrun.json`）

基线在留出种子上：skilled 脚本 Boss 打模型学生时几乎只放金矿——s1_00320 档能量占比 桃李苑/课表/金矿/淋浴 = 4%/1%/95%/0%，三分钟击倒中位 2；s1_00080 档 10%/8%/81%/2%。

留出复评（48 个种子，括号内为自助法 95% 区间）：

| 指标 | 基线 v6 | 选定候选（rank2） | 差值 |
|---|---|---|---|
| 目标函数总值 | 0.862 [0.838, 0.950] | 0.221 [0.209, 0.239] | −0.641 [−0.732, −0.608] |
| 占比惩罚 | 0.536 | 0.000 [0.000, 0.003] | −0.536 [−0.556, −0.510] |
| 效率离散度 | 0.471 | 0.263 [0.239, 0.291] | −0.207 [−0.356, −0.170] |
| 难度偏差 | 0.091 | 0.000 [0.000, 0.008] | −0.091 [−0.104, −0.083] |
| L1 正则 | 0 | 0.179 | — |
| script 档三分钟击倒中位 | 70 [66, 72] | 78 [74, 81] | +8 [4, 12] |
| s1_00080 档三分钟击倒中位 | 16.5 [14, 18] | 30 [27.5, 31] | +13.5 [10.5, 17] |
| s1_00320 档三分钟击倒中位 | 2 [2, 2] | 24 [23, 25] | +22 [21, 23] |

候选补丁改了 27 个参数（例：金矿费用 20→10、金矿每波弹数 9→6、桃李苑波数 2→3、课表波数 2→3、淋浴费用 100→96、淋浴弹间距 51→41；完整对照见 `runs/dryrun/patch/diff_v7.md`）。

**发现：能量占比会被费用机械地改变。** 选定候选把过热的金矿**降价**（20→10），能量占比因此落进区间（s1_00320 档 95%→37%），但按**次数**算金矿仍占 72%（s1_00080 档 69%）。也就是说只看能量占比，搜索可以“把热门招降价”来满足目标，而不是让 Boss 真正换着用。

### 8.2 演练 B：能量占比与次数占比各占一半（`dryrun-both.json`）

只把 `share_metric` 改为 `["energy_share", "use_share"]`，其余相同。

| 指标 | 基线 v6 | 选定候选（rank1） | 差值 |
|---|---|---|---|
| 目标函数总值 | 0.923 [0.901, 1.008] | 0.271 [0.256, 0.481] | −0.652 [−0.732, −0.468] |
| 占比惩罚 | 0.597 | 0.028 [0.021, 0.037] | −0.569 [−0.588, −0.546] |
| 效率离散度 | 0.471 | 0.269 [0.239, 0.308] | −0.202 [−0.348, −0.160] |
| 难度偏差 | 0.091 | 0.000 [0.000, 0.208] | −0.091 [−0.104, 0.114] |
| s1_00320 档次数占比（桃李苑/课表/金矿/淋浴） | 3%/0%/96%/0% | 31%/26%/30%/14% | — |
| s1_00080 档次数占比 | 9%/3%/88%/0% | 34%/30%/20%/16% | — |
| script 档三分钟击倒中位 | 70 [66, 72] | 56.5 [17, 79.5] | −13.5 [−54.0, 10.0] |
| s1_00320 档三分钟击倒中位 | 2 [2, 2] | 18 [11, 23.5] | +16 [9, 21.5] |

这次金矿涨价（20→23）、淋浴降价（100→83）、课表降价（50→42）、桃李苑涨价（25→31），四招按次数也分散开了。代价是 script 档的三分钟击倒区间很宽（个别种子击倒很少），难度偏差的差值区间含 0，说明这个候选在 script 档上不稳定。

### 8.3 演练能说明什么、不能说明什么

- **能说明**：工具链端到端可用；同一组种子重跑结果逐项相同；留出复评显著改善了“四招占比失衡”这类可测指标；目标函数的口径选择（能量占比还是次数占比）会实质改变补丁方向。
- **不能说明**：两份候选都**不是正式补丁**——Boss 只用了一个脚本预设、只有 2 个学生模型、难度目标是占位值、搜索只有 120 次评估、留出 48 个种子；脚本 Boss 的“选招占比”反映的是它的启发式（按“预期收益 − 0.025 × 费用”选招，见 `packages/core/ai/boss_ai.c`），不等于真人或 NN Boss 的偏好。两份补丁都改了 27–28 个参数，正则与死区还不足以让补丁“小而可读”。
- Boss 中位存活在所有档位都是 180 秒（截断值）：skilled 脚本 Boss 对这些学生几乎不死（基线 script 档死亡率 4%），所以 `survival_median_sec` 目标对这组对手没有区分度；正式运行要用更弱/更像真人的 Boss（`casual`、NN 人格 Boss）或改用 `boss_dead_rate`、`kills_3min_median` 作难度目标。

演练图（运行目录内，未放进 `docs/final-sprint/figures/`）：`runs/dryrun/figures/balance_versions_dryrun.png`、`balance_shares_v7_dryrun.png`、`balance_search_dryrun.png`，演练 B 同名文件在 `runs/dryrun/share-both/figures/`。

### 8.4 验证代理复跑（极小演练，**演练，非正式补丁**）

2026-12-09 验证代理用 `tools/balance/runs/verify/config.mini.json`（同演练 A 的 Boss/档位/目标，搜索种子 8 个、`popsize` 4、留出种子 16 个、自助法 300 次，4 线程）重跑一遍，产物在 `tools/balance/runs/verify/run1/`：

- `search` 2 代（约 9 秒）后 `--resume --generations 3` 续跑 1 代：续跑读回 `state.pkl`，第 3 代正常接上；基线 0.9707 → 搜索最好 0.4335。
- `holdout`（约 9 秒）：选定 rank1，留出目标值 0.4202（基线 0.9136），差值 −0.4935，95% 区间 [−0.5776, −0.4352]；同参数再跑一次，四个候选的点估计与区间逐项相同。
- `make_patch --dryrun`：25 个参数。用现场 `sim --dump-params`（62 键、哈希 759189668）独立核对：每个键都在参数表里、无重复、按参数表顺序、整数键为整数、全部在硬边界与调参区间内。
- 补丁应用顺序：把补丁 `params` 原样交给 `danmaku_eval`（它按 §3.2 先写参数后缩放），在 960×720、480×720、640×480、1600×720、720×960 五种场地都构造成功；另把搜索空间的 32 个向量（全 0、全 1、20 个随机、10 个随机 0/1 角点）解码后在 4 种场地上全部构造成功。400×300 被拒绝是场地尺寸本身不合法（不带补丁同样被拒）。
- 用补丁文件直接跑 16 个留出种子，三档四招能量占比与留出复评里 rank1 的数字逐位相同；`patch_version` 7 只改变配置哈希，不改变对局结果。
- 人类项管线：用一份**合成的**服务器形状文件（只测管线，非真实数据，用后已删除）跑通 search→holdout→make_patch，`n` 取顶层 `runsUsed`，`bots` 段被忽略。

以上全部是 AI 虚拟玩家对局。

## 9. 正式 v7/v8 运行建议（规划）

1. Boss 训练完成后补全 `configs/v7-template.json`：Boss 池加入 NN Boss 与人格模型（与脚本预设混合），学生档位用 §6.1 的 t0/t2/t4 实际模型与 mix，母代理定各档难度目标。
2. 建议 `share_metric` 用 `["energy_share", "use_share"]`（§8.1 的发现）；考虑提高 `reg_l1` 权重或死区，让补丁更小。
3. 搜索种子 ≥ 32、留出种子 ≥ 128、代数 ≥ 30；4 线程下每次评估约 2–3 秒 × Boss 数 × 档位数比例，先用 `--max-minutes` 控时。
4. 若用 NN Boss，前 3 名应在新配置下做策略微调再留出复评（本工具未实现）。
5. 有真人数据后用 `--human` 指向第三环导出文件；人类项权重随样本量增长。
6. 定稿后：`make_patch`（去掉 `--dryrun`）→ `plot versions/shares` 出到 `docs/final-sprint/figures/` → `push`（`ADMIN_TOKEN`）→ `embed` → `npm run build`。v8 以 v7 补丁为 `--base-patch` 再跑一轮，`plot versions` 同时传 v7、v8 的证据画下降曲线。

## 10. 测试（本轮实际运行）

`.venv/Scripts/python.exe -m unittest discover -s tools/balance/tests -t .`（或 `-m unittest discover tools/balance/tests`）：28 项全部通过（约 1 秒）。覆盖：

- 目标函数各项：区间惩罚（含文档示例 0.94）、变异系数、区间偏差、人类权重 `min(1, n/200)`、各项单独与加权、档位权重、未知难度目标报错、`share_metric` 列表、人类项公式与“只有机器人数据时不当作人类数据”；人类数据来源校验（单独存下的 bots 段、声明为 AI/机器人、来源不明 → 报错；显式声明真人 → 接受）。
- 汇总：重抽样次数等价于复制单元、频数权重分位数、占比与效率。
- 搜索空间：基线解码回基线、2000 个随机（含越界）向量解码后都在调参区间与硬边界内且整数键为整数、float32 边界（0.449999988）、死区、基线补丁保留、白名单；真实参数表（`sim --dump-params`）上 37 维、500 个随机候选的补丁全部通过参数表校验。
- 补丁：伪造运行目录跑 `make_patch`，检查字段集合、版本与名称、与参数表一致、只含非默认值、更新日志、四个产物文件；版本号不大于基线时拒绝；留出未选定候选时拒绝。
- 推送：本地假 HTTP 服务器验证路径、Bearer 头、请求体字段、409/403；请求体校验。
- 集成：真实 `danmaku_eval` 2 个种子，按种子拆分评估与一次评估指标一致。

## 11. 已知局限

- 强化幅度参与搜索，但 `danmaku_eval` 不输出各强化的选择率，更新日志对强化只能写“联合搜索得出”；HANDOFF §9 的“很少被选的强化自动加强”需要第三环提供强化选择数据后另加一项，本工具未实现。
- 人类项用“基线差值平移”的简单模型预测人类在新配置下的占比，没有经过真人数据验证；口径上服务器真人占比是“逐局占比的平均”，AI 侧是“档位内合并计数的占比再按档位加权”，两者不完全同口径。
- 基线补丁里若有落在调参区间外的值（本工具自己产出的补丁不会），对应搜索键在 x0 处会被夹到区间边界，基线不能原样表达；用手工补丁作 `--base-patch` 前先核对。
- 评估器是全局模型槽、档位内并行；不同任务若同时重建 `build/train-env/danmaku_eval.exe`，结果会变——证据里记录了评估器 sha256，复现时先核对。
- “加强/削弱”方向按参数含义静态判定，`active_ticks`、`wave_interval_sec`、`manual_entry_inset_px` 记为“调整”。
