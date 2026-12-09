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

## 12. 正式 v7（任务 BAL7）

> 以下全部是 **AI 虚拟玩家对局数据**，没有任何真人数据；人类项权重 0。本节只完成“搜索 + 留出 + 出补丁文件”，**尚未推送、尚未内嵌**（下一阶段）。补丁尚未经过任何真人试玩，也不是浏览器端验证结论。

### 12.1 配置（`tools/balance/configs/v7.json`，运行目录 `tools/balance/runs/bal7/`）

- **Boss 策略池**：boss-b1 最终 NN 模型 `boss_07630.udnn`（与 `boss_last.udnn` 同一文件，sha256 `4e3179c7…5d4e`）权重 0.4；脚本预设 skilled 0.3、casual 0.3。
- **学生档位池**：t0（脚本）0.3、t2 0.4（`t2-s1_00960.udnn`，mix 1000）、t4 0.3（`t4-s2_02289.udnn`，mix 1000），模型与 mix 均取 `apps/web/src/content/tiers.json`，sha256 已核对与 tiers.json 记载一致。
- **目标**：`share_metric = ["energy_share","use_share"]`，占比区间 [15%, 40%]；难度目标 = 基线在搜索种子上的实测值 ±15%（`runs/bal7-baseline/baseline_search.json`）：t0 存活中位 [153,207] s、每分钟击倒 [19.30,26.12]；t2 [153,207] s、[4.36,5.90]；t4 [148.65,201.12] s、[2.31,3.13]。权重 share 1 / efficiency_cv 0.5 / difficulty 1 / reg_l1 0.5 / human 1，死区 0.08。（存活中位被 180 s 截断，上限 207 实际不可达，等价于“中位不得下降到 153 s 以下”。）
- **搜索空间**：默认 37 维（四招 25 键 + 12 个强化幅度）；基线 = 默认配置（`patch.json` 为 v6 空补丁）。
- **规模与耗时**：CMA-ES popsize 14、60 代（共 840 个候选评估）、sigma0 0.2、seed 7，搜索种子 3100001–3100032（32 个），12 线程，总用时 3322 s（约 55 min）；留出种子 3900001–3900128（128 个），自助法 B = 1000（按种子成对重抽样），6 进程 × 2 线程，留出评估 108.5 s。留出与训练留出 2000001–2000064、搜索种子均不重叠。单元测试 139 项通过（含他人新增测试）。
- 评估器 `danmaku_eval.exe` sha256 `0a42b0b6…fc6c`。

### 12.2 留出结果（128 个种子，前三名 + 基线）

| 候选 | 留出目标值 | 说明 |
|---|---|---|
| baseline | 0.6199 | share 0.342、efficiency_cv 0.556、difficulty 0、reg_l1 0 |
| rank1 | 0.3623 | |
| rank2 | 0.3673 | |
| **rank3（选定）** | **0.3568** | share 0.136、efficiency_cv 0.166、difficulty 0、reg_l1 0.2755 |

选定 rank3：差值 −0.2631，95% 区间 [−0.2752, −0.2499]，**不含 0，显著**（`significant=true`）。各项差值 95% 区间：share [−0.212, −0.199]、efficiency_cv [−0.410, −0.368]、reg_l1 恒 +0.2755（补丁大小的代价，非偶然）。搜索中的第 1 名（第 44 代，0.3565）在留出里排第 2（0.3623），搜索第 3 名在留出里最好（0.3568），三者留出值差距很小（0.357–0.367），选定带有一定偶然性。

### 12.3 补丁（`runs/bal7/patch/patch_v7.json`，version 7，名称“教学改革第 1 版”，30 个参数全部与默认值不同；sha256 `964672d6…`）

| 键 | 默认 → v7 |
|---|---|
| ring.cost / windup_ticks / bullet_speed / wave_count / manual_shots_per_wave | 25→35 / 24→40 / 360→390 / 2→3 / 24→27 |
| course.cost / windup_ticks / bullet_speed / manual_shots_per_wave / lane_spread_px | 50→54 / 60→90 / 210→200 / 24→21 / 140→133 |
| mine.cost / windup_ticks / bullet_speed / wave_count / manual_shots_per_wave / manual_arc_span_deg / spawn_safety_radius | 20→13 / 18→12 / 480→400 / 3→4 / 9→12 / 40→57 / 120→150 |
| shower.cost / windup_ticks / wave_count / corridor_width | 100→82 / 90→120 / 5→4 / 120→155 |
| perk.energy_regen / energy_max / boss_heal / quick_windup / course_tight / shower_wave / bullet_speed / boss_invuln / kill_refund `.magnitude` | 0.2→0.17 / 20→32 / 1→2 / 0.15→0.2 / 0.2→0.12 / 1→2 / 0.1→0.07 / 0.4→0.14 / 4→1 |

“小而可读”只达成一半：30 个键全变（reg_l1 0.2755，意味着平均偏离调参区间的 27.6%），说明 reg_l1 权重 0.5 与死区 0.08 对 37 维联合搜索约束偏弱；后续可考虑提高权重或砍掉强化维度。对照表见 `patch/diff_v7.md`。

### 12.4 每招能量占比 改前 → 改后（档位加权平均，留出 128 种子，AI 虚拟玩家）

| 招 | 改前 | 改后 | 差值 95% 区间 |
|---|---|---|---|
| 桃李苑 | 6.7% | 27.0% | [+19.8, +20.8] pp |
| 课表 | 31.0% | 27.0% | [−4.7, −3.5] pp |
| 金矿 | 44.2% | 25.5% | [−19.3, −18.1] pp |
| 淋浴 | 18.0% | 20.5% | [+1.9, +3.0] pp |

每百能量击倒：课表 2.04→1.31、金矿 0.84→1.56、桃李苑 1.20→1.61、淋浴 1.82→1.64（差距收窄）。分档位见 `figures/balance-v7-shares.png`：t0 13/22/19/46→35/15/12/38，t2 3/39/56/2→21/34/32/13，t4 6/30/54/11→27/30/30/13（桃李苑/课表/金矿/淋浴，%）。图：`figures/balance-v7-shares.png`、`balance-v7-objective.png`、`balance-v7-search.png`。

### 12.5 changelog 文本（`patch/changelog_v7.md` 自动生成，节选）

“教学改革第 1 版（v7）：基于 AI 评估的自动平衡。桃李苑｜基线 AI 评估：能量占比 7%，低于 15% 下限……改后 27%。（桃李苑费用 25→35 削弱、预警 24→40 削弱——联合搜索中的配套调整，方向与单项需求相反；弹速 360→390、波数 2→3、每波弹数 24→27 加强。）课表（费用 50→54、预警 60→90、弹速 210→200、每波弹数 24→21、弹墙半宽 140→133，均为配套削弱）。金矿（弹速 480→400、安全半径 120→150 削弱，因占比高于上限；费用 20→13、预警 18→12、波数 3→4、每波弹数 9→12、扇面 40→57 为配套加强）。淋浴（费用 100→82 加强；预警 90→120、波数 5→4、通道 120→155 削弱）。强化幅度九项联合搜索调整。……人类项：本版没有可用的真人选招数据（权重 0）。”完整文本见文件。注意模板里“因为……”只对应占比方向，不代表因果证据。

### 12.6 有效不同局数（NN 对 NN 的确定性）

`danmaku_eval` 没有“参数随机化”或“动作采样”开关：Boss 模型 argmax，学生按 mix 抽签，分散只来自世界种子、强化抽签和学生抽签。因此用新工具 `tools/balance/ess.py`（口径：同一 Boss×档位内，(ticks, kills, boss_dead, boss_hits_taken, accepted 向量) 指纹互不相同的局数）在 128 个留出种子上统计（基线 / v7）：

| Boss/档位 | t0 | t2 | t4 |
|---|---|---|---|
| nn_boss | 125 / 125 | 78 / **36** | 28 / **16** |
| skilled | 128 / 128 | 91 / 127 | 114 / 128 |
| casual | 128 / 128 | 118 / 128 | 124 / 128 |

NN Boss 对 t2/t4 学生的有效局数很低（v7 下 36、16/128），且这一对贡献了 0.4 的 Boss 权重 × 0.7 档位权重，所以目标值 95% 区间（按 128 个种子重抽样）对该部分**偏窄**，不应当作 128 个独立样本。输出文件：`runs/bal7/ess_baseline.json`、`ess_v7.json`。

### 12.7 局限与警示（必读）

1. **NN Boss 不会在 v7 下重新适应**：本工具没有“前三名策略微调”。分 Boss 复算留出（临时脚本，数字未存文件）显示：NN Boss 在 v7 下仍几乎只用课表+淋浴（t2：课表 75%/淋浴 25%；t4：71%/29%），桃李苑与金矿为 0。v7 的均衡化主要来自脚本 Boss（skilled/casual：t4 能量占比改前 桃李苑 9%/金矿 90% → 改后 45%/51%）。即**“四招更均衡”在 NN Boss 这一支上并没有实现**，需要后续任务 B2（Boss 在 v7 下续训）补上，之后再复评。
2. **难度并非“基本不变”**：混合后的每分钟击倒与存活中位在目标内（difficulty 项为 0），但混合会掩盖分量变化：Boss 死亡率 t2 13%→3–5%，t4 55%→16–34%（前三名，选定的 rank3 为 16%）；脚本 Boss 对 NN 学生的每分钟击倒 t2 0.57→4.07、t4 0.37→2.72（NN Boss 反而 t2 10.9→6.4、t4 5.7→3.3）。也就是 v7 把“脚本 Boss 对 NN 学生”变强、“NN Boss”变弱，整体 Boss 更难被击败。`boss_dead_rate` 不在难度目标里，下一轮建议加入。
3. 基线在 NN 学生档（t2/t4）上本就极端（金矿占 54–56%，击倒数低），“±15%”的目标围绕一个失衡基线，不等于“好难度”。
4. 有效不同局数低（见 12.6），自助法区间对 NN 对 NN 部分偏乐观。
5. 强化幅度与四招联合搜索，搜索评估不统计强化选择率，九项强化改动无法单独验证。
6. 本补丁仅在 960×720 参考场地、3 分钟截断、强化开启的评估口径上验证；`?baseline=1` 经典模式不受补丁影响，但本任务没有运行黄金轨迹或浏览器测试（没有改动 apps/ 或核心 C 代码，也没有推送/内嵌）。

### 12.8 独立复核（验证代理，AI 虚拟玩家数据）

- 重跑单元测试 139 项通过；补丁 30 个键全部通过 `validate_patch_params`（硬边界与调参区间，无问题）；种子 3100001–3100032（搜索）、3900001–3900128（留出）与训练留出 2000001–2000064 互不重叠；ess 表与 `ess_*.json` 一致。
- 子集重算（留出前 16 个种子 × t2 × casual Boss，`runs/bal7-verify/`，6 线程）：基线能量占比 桃李苑/课表/金矿/淋浴 = 4/1/95/0%，v7 = 38/4/54/5%；3 分钟击倒中位 1.5→11.5；方向与量级与 `evidence_v7.json` 的 t2 结论一致（该子集只含 casual Boss，数值不应与全池占比直接比较）。
- 补丁经 `danmaku_eval` 逐键 `demo_param_set` 写入（写入后要求配置仍通过 `demo_config_validate`），评估成功即视为通过；`sim.exe` 本身不加载补丁，因此没有另行用它验证。
- 选择偏差提示：选定名次（rank3）与显著性检验使用同一批 128 个留出种子，区间未对“三选一”做多重比较修正；因三者差距很小，区间宽度之外应预期略有乐观。

## 13. 自适应迭代（第 5 波 INT7）

第二环的完整闭环（Boss 在补丁下续训 → 评估 → 收敛判定 → 信赖域搜索 → 留出把关 → 出补丁 → 发布闸门）见 `docs/final-sprint/balance-adaptive.md`，工具为 `tools/balance/iterate*.py`。起点补丁取正式 v7，第 1 轮可复用 boss-b2。真实冒烟（含 2 百万步适应训练）结果见该文 §11；正式四轮尚未运行。
