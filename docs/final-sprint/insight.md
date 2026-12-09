# 第三环：玩家倾向建模与 AI 虚拟玩家灌数（任务 I）

> **本文所有数字都来自 AI 虚拟玩家（isBot 机器人）与模拟用户，不是真人数据。** 截至 2026-12-09 没有任何真人数据进入这条管线；真人部分只实现了“分开建模、数据不足时跳过”的逻辑，没有在真人数据上运行过。

状态（2026-12-09）：
- **已实现**：`tools/insight/` 下的机器人灌数客户端（Node）、特征表、聚类与命名、隐式 ALS 先验、推送、汤普森采样离线仿真、出图；单元测试与机器人冒烟测试。
- **已验证（本机实跑）**：`python -m unittest discover tools/insight/tests` 16 项通过；`node --test tools/insight/tests/bots-smoke.test.mjs` 1 项通过；本地临时服务器上的端到端演练 1 次（见 §4，88 秒）。验证代理复核后为 17 项（新增 1 项），见 §7。
- **没有做**：没有对 VPS 或任何线上服务器灌数或推送；没有真人数据；网页结算页的“教授画像”卡片不在本任务范围。

依据：HANDOFF §9、CONTRACT §5/§7、`apps/server/README.md`（任务 H3 的导出字段、`botMeta`、画像包格式）、`docs/final-sprint/ai-features.md` §7.2（任务 H2 的 8 个 Boss 人格预设）。

## 1. 文件

| 路径 | 作用 |
|---|---|
| `tools/insight/bots/play.mjs` | 用同一份 Wasm 打一局：`applySetup`（补丁参数 → 配方参数）→ `setBossPreset(人格)` → 装学生模型 → `demo_reset_sized` → 逐 tick `demo_ext_step_ai(0)` + `demo_ext_last_input` 写 `ReplayRecorder` |
| `tools/insight/bots/run-bots.mjs` | 灌数客户端：注册 isBot 玩家 → 每局 `GET /api/recommend` 照做 → 打局 → `POST /api/runs`（带 `botMeta {persona, simulatedAt}`）→ 按隐藏偏好决定是否继续 |
| `tools/insight/bots/preferences.json` | **已知答案**：每个人格的偏好档位、继续/弃局概率模型、虚拟时间间隔模型。不上传服务器 |
| `tools/insight/bots/local-server.mjs` | 实验室本地服务器：同一份 `apps/server` 代码，只放宽限流，可选打开 `banditLearnFromBots`（见 §5） |
| `tools/insight/bots/setup-lab.mjs` | 经管理接口上传学生模型并把 t1..t4 挂到该模型 |
| `tools/insight/common.py` | 读导出、从 `apps/server/src` 读服务器常量（`PERSONA_FEATURES`、先验、回报权重、目标区间、60 秒窗口） |
| `tools/insight/features.py` | 导出 NDJSON → 每局特征表，**真人与机器人分成两张表** |
| `tools/insight/cluster.py` | 标准化 → k-means（k=3..5 按轮廓系数）→ 规则命名 → 画像包质心；机器人另做混淆矩阵验证 |
| `tools/insight/als.py` | 玩家 × 配方隐式反馈的带置信度 ALS → `banditPriors` |
| `tools/insight/simulate_bandit.py` | 离线复现服务器的 Beta-Bernoulli 汤普森采样，在已知偏好的模拟用户上算累计遗憾 |
| `tools/insight/push.py` | `POST /api/admin/insight`（`ADMIN_TOKEN` 只从环境变量读） |
| `tools/insight/report.py` | 出图到 `docs/final-sprint/figures/insight_*.png` |
| `tools/insight/dryrun.sh` | 端到端演练脚本（§3） |
| `tools/insight/tests/` | `test_insight.py`（unittest）、`bots-smoke.test.mjs`（node --test） |
| `tools/insight/runs/dryrun/` | 本次演练的全部产物（导出、特征、聚类、ALS、画像包、仿真、日志） |

## 2. 方法

### 2.1 AI 虚拟玩家（`run-bots.mjs`）

- **身份**：`POST /api/players {nickname, isBot:true}`。昵称先试 `[AI]` 前缀；服务器昵称规则（`validate.mjs` 的 `NICK_RE`）不接受方括号，返回 `bad_nickname`，于是自动退回 `AI·` 前缀（如 `AI·桃李控01`）。被拒一次后，同一次灌数里其余机器人直接用 `AI·`（服务器先扣注册限流令牌再校验昵称，失败的注册同样占线上每 IP 的注册额度）。只走 isBot 账号，真人榜与真人统计不受影响。
- **人格**：核心的 8 个人格预设（brute 莽夫、control 控场、accountant 精算、wellness 养生、ring_fan 桃李控、mine_fan 金矿控、masher 乱按、balanced 均衡），每人格 `--bots-per-persona` 个机器人（均匀）。`botMeta.persona` 写 ASCII 名。
- **配方**：每局前 `GET /api/recommend` 拿 `{tier, mix}`，在 `/api/meta` 的档位表里找到模型哈希，按 `GET /api/models/:id` 下载服务器的学生模型；`flags = 强化 | (档位有模型 ? 学生 NN : 0)`；参数按 `[...补丁参数, ['student.nn_mix_permille', mix]]` 写入（与服务器 `rules.mjs` 的 `serverParams` 同序），回放头 `params` 只写混合比例；模式 `standard`、960×720、3 名首波学生。
- **对局与回放**：Boss 由脚本 AI 按人格预设驱动；每个被接受的 step 读 20 字节规范化记录写 `ReplayRecorder`（契约 §5）。局在 Boss 被击倒（`outcome:'dead'`）、到达最大 tick（截断）或虚拟玩家中途弃局时结束；后两种 `endStatus==0`，按服务器规则只能报 `outcome:'abandon'`。
- **继续与弃局（已知答案）**：档位序号 t0..t4 = 0..4，距离 d = |推荐档位 − 偏好档位|。继续概率 `p = max(0.05, 0.85 − 0.25·d)`；中途弃局概率 = 人格基础值（0.03–0.15）+ 0.1·[d ≥ 2]。偏好档位：莽夫 t4、控场 t2、精算 t3、养生 t0、桃李控 t3、金矿控 t1、乱按 t0、均衡 t2（`preferences.json`）。
- **虚拟时间线**：每个机器人的虚拟时钟从 2026-12-01 10:00（+08:00）起随机错开 0–8 小时；`simulatedAt` = 本局开始 + 局长；继续则下一局开始于 5–50 秒后，否则 20–360 分钟后。服务器只用它算会话特征（`restartedWithin60s` 等）。
- **耗时控制**：`--max-ticks`（默认 10800 = 3 分钟；`dryrun.sh` 里对应环境变量 `BOT_MAX_TICKS`）、`--games-per-bot`、`--concurrency`（同时推进的机器人数；对局模拟本身是单线程同步的，只占 1 个 CPU，并发只让上传与服务器复算重叠）。

### 2.2 特征（`features.py`）

每局取服务器复算出的 `features` 里 13 维 `PERSONA_FEATURES`（键名从 `apps/server/src/features.mjs` 读取并在测试里核对）。配方键 = `档位:混合比例:模式`，臂 id = `档位:混合比例`（同服务器 `armId`）。
“是否继续玩”= 同一玩家**下一局**的 `session.restartedWithin60s`（按会话时钟 `session.lastEndAt` 排序；机器人是虚拟时钟），玩家最后一局为删失，不进 ALS。只认下一局自己的会话快照（`session.source == 'run'`）；H3 之前入库的旧局导出时退回玩家当前状态（`player_latest`），那不是下一局的状态，同样按删失处理。机器人的已知人格只取 `botMeta.persona`；真人一律为空。

### 2.3 聚类与命名（`cluster.py`）

1. **选特征**：缺失率 > 20% 或方差为 0 的特征不用；其余缺失用中位数填补。
2. **标准化**：减均值除标准差。
3. **k-means**：k = 3、4、5 各跑一次（`n_init=20`，固定随机种子），取轮廓系数最大的 k（并列取小 k）。
4. **命名**：对标准化质心 z 给 8 个原型打分，`score = Σ w·z / Σ|w|`（只计用到的特征）；“均衡型”`= 0.5 − 0.5·mean|z|`。再用匈牙利算法做质心↔原型的一一指派（总分最大），保证名字不重复。原型权重：

   | 原型 | 规则（特征权重） |
   |---|---|
   | 莽夫型 | 与学生距离 −1、进攻强化 +1、移动占比 +0.5、桃李苑占比 +0.5 |
   | 控场型 | 课表占比 +1、淋浴占比 +0.5、与学生距离 +0.3 |
   | 精算型 | 满能量空转 +1、经济强化 +1、淋浴占比 +0.5、被拒率 −0.5 |
   | 养生型 | 与学生距离 +1、生存强化 +0.5、每分钟击倒 −0.5、移动占比 −0.3 |
   | 桃李专精型 | 桃李苑占比 +1.5 |
   | 金矿专精型 | 金矿占比 +1.5 |
   | 乱按型 | 被拒率 +1、移动占比 +0.5 |
   | 均衡型 | 离总体中心越近分越高 |

5. **画像包**：`centroids = {featureNames, mean, std, centers}`（`centers` 为原始单位，服务器按 `(v − center)/std` 算距离）、`personaNames`。真人局数 < 30（`--min-human`）时不建真人模型，**质心先用机器人质心**，来源写在 `insight.json` 的 `_meta.centroidSource = "bot"`。
6. **机器人验证**：已知人格 × 簇的混淆矩阵；匈牙利匹配后的准确率（k < 8 时最多配 k 对，另报“上限”= 最大的 k 个人格局数之和 / 总数）、纯度、ARI、NMI、“命名一致率”（簇名 == 人格的期望原型，如 ring_fan → 桃李专精型）。另报强制 k = 8 的诊断（只报告，不下发）。

### 2.4 隐式 ALS 与先验（`als.py`）

只用一边的数据（默认与画像包质心来源相同；本次为机器人）。玩家 u × 配方 i：n = 局数、k = 继续局数；偏好 p = k/n（未观测 0），置信度 c = 1 + α·n（α=5，未观测 1）；最小化 `Σ c(p − x·y)² + λ(‖X‖² + ‖Y‖²)`（3 个因子、λ=0.1），交替闭式求解。
先验：玩家的画像 = 其多数局所在簇；`m` = 该画像玩家预测值 clip 到 [0.02, 0.98] 的平均，强度 `s = 2 + min(观测局数, 8)`，`[α, β] = [m·s, (1−m)·s]`；另给 `new`（全体平均，强度 2）。
**口径差别**：先验估计的是“继续玩的概率”，而服务器汤普森的回报是 `0.6×死亡时刻区间得分 + 0.4×是否继续`（弃局 0）。所以先验强度刻意取小，让线上真实回报很快主导。

### 2.5 汤普森采样离线仿真（`simulate_bandit.py`）

与服务器一致：按画像键分组的独立多臂；默认先验 Beta(1,1)；每臂从 Beta 采样取最大；小数回报 `α += r, β += 1 − r`；`reward=server` 时按 `synthesizeReward`（权重 0.6/0.4、目标区间 [90, 300] 秒，从 `recommend.mjs`/`config.mjs` 源码读取，测试核对过没有退回默认值）。
不同：随机数用 numpy（服务器是 mulberry32 + Marsaglia–Tsang，分布相同、序列不同）；不模拟“30 分钟内推荐不变”。
模拟用户：每轮 1 名，8 个人格均匀；`reward=continue` 时回报 = Bernoulli(继续概率)；`reward=server` 时另按弃局概率给 0，死亡时刻从机器人对局局长的经验分布（人格 × 档位；截断局按“局长 = 最大 tick”近似，属右删失）抽取。画像键：按机器人聚类混淆矩阵的行比例把真实人格随机映射到簇名（模拟线上画像判错）；`--cluster` 不给时用真实人格（无判错）。
遗憾 = 该用户真实人格下最佳臂的期望回报 − 所选臂的期望回报，累计；20 个种子取均值与 2.5%–97.5% 分位。对照：随机推荐、ε-greedy（ε=0.1，按画像键分组）、平坦先验 TS、ALS 先验 TS；参考线“每个画像键固定选期望最优臂”。

## 3. 命令

```bash
# 测试
.venv/Scripts/python.exe -m unittest discover tools/insight/tests
node --test tools/insight/tests/bots-smoke.test.mjs   # 或 node --test "tools/insight/**/*.test.mjs"
# 注意：Node 24 的 node --test 不接受目录参数（node --test tools/insight/bots 会把目录当模块加载而报错）

# 端到端演练（临时 DATA_DIR，结束时自动关服务器并删除临时目录）
bash tools/insight/dryrun.sh tools/insight/runs/dryrun
#   可调：BOTS_PER_PERSONA=4 GAMES_PER_BOT=12 BOT_MAX_TICKS=10800 CONCURRENCY=2 SEED=20261209 ROUNDS=3000 SEEDS=20 FIG_OUT=…
#   （不要用 MAX_TICKS：那是服务器 config.mjs 的回放 tick 上限 3600..720000，会被本地服务器继承）

# 分步（对已有服务器；管理接口需要 ADMIN_TOKEN 环境变量）
node tools/insight/bots/run-bots.mjs --server http://127.0.0.1:8080 --bots-per-persona 2 --games-per-bot 8 \
     --max-ticks 10800 --concurrency 2 --out runs/x/bots.ndjson --summary-out runs/x/bots_summary.json
.venv/Scripts/python.exe -m tools.insight.features --export http://127.0.0.1:8080 --save-export runs/x/export.ndjson --out runs/x/features.json
.venv/Scripts/python.exe -m tools.insight.cluster  --features runs/x/features.json --out runs/x/cluster.json
.venv/Scripts/python.exe -m tools.insight.als      --features runs/x/features.json --cluster runs/x/cluster.json --out runs/x/als.json --prefs tools/insight/bots/preferences.json
.venv/Scripts/python.exe -m tools.insight.push     --server http://127.0.0.1:8080 --cluster runs/x/cluster.json --als runs/x/als.json --save runs/x/insight.json [--dry-run]
.venv/Scripts/python.exe -m tools.insight.simulate_bandit --out runs/x/bandit.json --priors runs/x/als.json --cluster runs/x/cluster.json --reward continue
.venv/Scripts/python.exe -m tools.insight.report   --cluster runs/x/cluster.json --bandit runs/x/bandit.json
```

**对线上服务器灌数前**：线上默认限流（每 IP 注册 5 次突发后每分钟 1 次、上传每 5 秒 1 次）会让灌数很慢（客户端遇 429 按 `retry-after` 重试）；而且线上默认 `banditLearnFromBots=false` 时机器人拿到的推荐 30 分钟内不变（§5）。灌数会进入线上库的机器人统计，是否、何时对 VPS 灌数由母代理与用户决定。

## 4. 端到端演练结果（2026-12-09，本机；**全部为 AI 虚拟玩家 / 模拟用户数据**）

环境：`bash tools/insight/dryrun.sh tools/insight/runs/dryrun`，临时 DATA_DIR 的本地服务器（`apps/server` 当前工作区代码，含 H3 的 `botMeta` 与导出字段），`INSIGHT_BANDIT_FROM_BOTS=1`、限流放宽。Wasm 为 `apps/web/public/wasm/demo-core.wasm` 的拷贝（sha256 `f369f7f8…a6a5003`，服务器与机器人用同一份）；学生模型为阶段一训练的 `student_00920.udnn`（从 `tools/train/runs/student-s1/models/` 只读复制到 `runs/dryrun/models/`，sha256 `c54eda8a…b1ac2abf`，FNV-1a `3690015702`），挂在 t1..t4（混合比例 250/500/750/1000）。后台训练进程未被触碰。

### 4.1 灌数

| 项 | 数值 |
|---|---|
| 机器人 | 32（8 人格 × 4），每个 12 局，共 **384 局** |
| 上传 / 复算通过 / 失败 | 384 / 384 / 0 |
| 结局 | Boss 死亡 77、中途弃局 36、到 10800 tick 截断 271（后两者导出里都是 `abandon`） |
| 配方分布（服务器推荐） | t0:0 84、t1:250 96、t2:500 109、t3:750 47、t4:1000 48 |
| 继续率（已知答案抽样） | 0.516 |
| 耗时 | 灌数 69 s（其中对局模拟 60 s，单线程）；全流程 88 s |

Boss 死亡集中在乱按（45/48 局）与莽夫（16/48），与 ai-features.md §7.2 的观察一致（乱按、莽夫对脚本学生偏弱）。

### 4.2 聚类（AI 虚拟玩家，n = 384 局）

- 用到 11 维特征；`deathSec` 缺失率 0.80（截断与弃局都没有死亡时刻）、`rejectRate` 方差为 0（脚本 AI 从不发出会被拒的出招）而被剔除。
- 轮廓系数：k=3 **0.268**、k=4 **0.310**、k=5 **0.323** → **k = 5**（取在区间上界，且轮廓系数整体偏低，簇之间并不很分开）。
- 画像（按局占比）：金矿专精型 28%、桃李专精型 27%、控场型 20%、精算型 13%、养生型 12%。

混淆矩阵（行 = 已知人格，列 = 簇）：

| 已知人格 | 簇0 金矿专精型 | 簇1 控场型 | 簇2 桃李专精型 | 簇3 精算型 | 簇4 养生型 |
|---|---|---|---|---|---|
| 莽夫 brute | 2 | 0 | **46** | 0 | 0 |
| 控场 control | 0 | **44** | 0 | 3 | 1 |
| 精算 accountant | 0 | 1 | 0 | **46** | 1 |
| 养生 wellness | 1 | 3 | 0 | 0 | **44** |
| 桃李控 ring_fan | 0 | 0 | **48** | 0 | 0 |
| 金矿控 mine_fan | **48** | 0 | 0 | 0 | 0 |
| 乱按 masher | **38** | 0 | 10 | 0 | 0 |
| 均衡 balanced | 18 | **29** | 1 | 0 | 0 |

| 指标 | k=5（下发） | 强制 k=8（诊断） |
|---|---|---|
| 匈牙利匹配准确率 | **0.599**（k=5 时上限 0.625） | 0.643 |
| 纯度 | 0.599 | 0.656 |
| ARI / NMI | 0.520 / 0.695 | 0.477 / 0.640 |
| 命名一致率 | 0.599 | — |
| 轮廓系数 | 0.323 | 0.277 |

解读：控场、精算、养生、桃李控、金矿控 5 个人格各自落在一个簇里，且规则命名与人格意图一致（匹配上的 5 对命名全对）；莽夫与桃李控被并成“桃李专精型”（两者都以桃李苑为主、强化偏进攻），乱按大多并进“金矿专精型”，均衡分散在金矿与控场两簇。强制 k=8 也没有把这些人格分开，说明在这 11 维特征上它们本来就接近，而不是 k 选小了。

### 4.3 隐式 ALS（AI 虚拟玩家）

- 矩阵：32 名机器人 × 5 个配方（全部 `standard`），观测格 138/160，带“是否继续”标签的局 352（每名机器人最后一局删失）。
- 50 轮，损失 201.3 → 40.4（单调下降；单元测试另验证小矩阵上单调收敛）。
- 与已知答案对照（按已知人格平均预测继续率）：RMSE **0.183**；最佳臂命中 **5/8**。未命中的 3 个：莽夫预测 t3（0.764）对真值 t4（预测 0.725，差很小）、桃李控预测 t2 对真值 t3、养生预测 t1 对真值 t0。
- 推送：`POST /api/admin/insight` 返回 200，`personas` = 金矿专精型、控场型、桃李专精型、精算型、养生型；先验含这 5 个画像与 `new`（`runs/dryrun/insight.json`）。

### 4.4 汤普森采样遗憾（模拟用户，3000 轮 × 20 种子）

累计遗憾（均值 [2.5%, 97.5%]），画像判错按 §4.2 的混淆矩阵模拟：

| 策略 | 回报 = 是否继续 | 回报 = 服务器合成 |
|---|---|---|
| 随机推荐 | 1135.3 [1121.8, 1164.9] | 551.2 [542.9, 567.2] |
| ε-greedy（ε=0.1） | 474.1 [399.4, 593.3] | 207.2 [178.7, 245.8] |
| 汤普森（平坦先验） | 396.1 [368.9, 419.9] | 199.9 [179.5, 230.7] |
| 汤普森（ALS 先验） | **354.3** [319.4, 378.7] | **147.4** [131.1, 161.9] |
| 参考：每画像键固定最优臂 | 304.8 [284.2, 321.3] | 112.2 [104.4, 119.6] |

最后 1/5 轮的每轮遗憾（回报 = 是否继续）：随机 0.374、ε-greedy 0.140、平坦 TS 0.113、ALS 先验 TS 0.110、参考线 0.103。
**画像无判错**（画像键 = 真实人格，`bandit_identity.json`）：平坦 TS 116.3 [91.2, 170.9]、末段斜率 0.0075/轮（随机 0.374），说明遗憾收敛；有判错时 TS 的斜率逼近参考线（0.103），剩下的线性遗憾来自“同一簇里混着偏好不同的人格”，不是采样本身。

图（`docs/final-sprint/figures/`）：`insight_bot_pca.png`（PCA 聚类散点）、`insight_bot_confusion.png`（混淆矩阵）、`insight_bot_share.png`（画像占比）、`insight_regret_continue.png`、`insight_regret_server.png`（遗憾曲线）。图题都写明“AI 虚拟玩家”或“模拟用户（已知偏好，非真人）”。真人图没有生成（没有真人数据）。

### 4.5 局限（必须随结果一起报告）

- **循环性**：机器人的“是否继续”是按 `preferences.json` 抽样的，仿真里的模拟用户用的是同一个偏好模型，ALS 先验也是从这些机器人学到的。“ALS 先验降低遗憾”是**同一模拟模型内部**的结论，不能外推为对真人有效。
- 继续/弃局行为是人为设定的，与对局内容（难度是否合适）无关；真人的继续意愿未知。
- 聚类只在 8 个脚本人格上验证；人格之间的区分度由 H2 的预设决定（莽夫≈桃李控、乱按≈金矿控在这些特征上接近）。
- `deathSec` 在 3 分钟截断下大量缺失；更长的上限会改变特征与簇。
- 配方的“模式”维度在本次全是 `standard`（服务器推荐只挂到 standard 局）。

## 5. 与契约/约定的偏差与需要别的所有者处理的问题

1. **昵称前缀**：任务要求“[AI]”前缀，但服务器 `NICK_RE` 不允许方括号；客户端自动退回 `AI·`。若要 `[AI]`，需服务器（S/H3）放宽昵称规则。
2. **机器人的推荐不会被消费（服务器行为，建议 H3/S 修）**：`banditLearnFromBots=false`（线上默认）时 `app.mjs` 对 isBot 局整段跳过 `recommender.onRun`，推荐既不挂到局也不结算，导出的 `recommendation` 恒为 null，且同一机器人 30 分钟（服务器时间）内 `/api/recommend` 返回同一个臂。高速灌数时每个机器人只会玩到一个配方，ALS 无法学习。本次演练在实验室服务器上打开了 `banditLearnFromBots`（`config.mjs` 注释允许的实验室闭环演示）绕过；副作用是实验室服务器的汤普森计数混入了机器人回报（按服务器时间结算，高速上传时“60 秒内继续”几乎恒真）。建议：isBot 局照常挂接并消费推荐，只是不调用 `banditAdd`。
3. **画像只在 `outcome:'dead'` 时更新（服务器行为）**：`updateProfile` 只对死亡局调用；截断与弃局（本次 307/384 局）不更新，所以演练里 233/384 局上传时服务器画像仍是“新玩家”。无尽模式里玩家主动退出（abandon）很常见，真人也会长期停在“新玩家”。需 S/H3 决定是否让弃局也计入画像（不计入 `deathSec` 即可）。
4. **截断与弃局不可区分**：到达最大 tick 的局只能报 `abandon`（`endStatus==0`），导出里与真正的弃局混在一起；离线工具用“局长 == 最大 tick”近似区分。
5. **画像包没有来源字段**：服务器只保存 `centroids/personaNames/banditPriors/patternWeights`，并把来源记为 `lab`；“质心来自机器人”只记在本地 `insight.json` 的 `_meta`。若要在 `/api/insight` 或推荐原因里注明，需要服务器加字段。
6. **先验口径**：`banditPriors` 估计的是 P(继续)，与服务器合成回报不同（§2.4）。
7. **仿真与服务器**：随机数序列不同、不模拟 30 分钟推荐粘滞（§2.5）。
8. 实验室服务器（`local-server.mjs`）放宽了全部限流，只用于本机临时数据目录。

## 6. 复现产物（`tools/insight/runs/dryrun/`）

`bots.ndjson`（每局：人格、偏好档位、配方、结局、是否继续、虚拟时间、上传结果）、`bots_summary.json`、`export.ndjson`（服务器导出原文，约 1.2 MB）、`features.json`、`cluster.json`（含混淆矩阵与诊断）、`als.json`（含真值对照）、`insight.json`（推送的画像包 + `_meta`）、`api_insight_after_push.json`、`bandit.json` / `bandit_server.json` / `bandit_identity.json`、各步 `*.txt` 输出、`dryrun.log`、`timing.json`、`wasm.sha256`、`setup.json`、`models/student_00920.udnn`（只读副本）。

## 7. 验证代理复核（2026-12-09，任务 I 验证）

全部是本机实跑；数据全部是 AI 虚拟玩家（isBot），另有 2 局用于检查分表的“真人”账号局也是脚本 AI 打的，只用来检验 isBot=false 的分流，不是真人数据。

- `python -m unittest discover tools/insight/tests`：修复前 16 项 OK；修复后 17 项 OK。
- `node --test "tools/insight/**/*.test.mjs"`：1 项通过（局长 755 tick、击倒 3、配方 t0:0、昵称 `AI·桃李控01`）。任务书写的 `node --test tools/insight/bots` 在 Node 24 上失败（目录参数被当作模块加载，`MODULE_NOT_FOUND`），不是测试本身的问题。
- 临时 DATA_DIR 的本地服务器 + `run-bots`（8 人格 × 1 机器人 × 2 局 = 16 局，最大 1800 tick，并发 2）：16/16 上传 200、`verified` 16；导出 16 行全部 `isBot=true`，`botMeta.persona/simulatedAt`、`kills==clientKills`、`ticks`、`recipe`、`recommendation.arm`、`outcome` 与客户端日志逐局一致，`session.clock=simulated`；客户端的“是否继续”与 `features.py` 从导出还原的标签 8/8 一致（每个机器人最后一局删失）。`/api/insight` 为 humanRuns 0 / botRuns 16；daily 真人榜与 `isBot=1` 榜都为空（机器人只打 standard，standard 无榜）。随后 features → cluster → als → push（HTTP 200）→ simulate_bandit → report 走通。16 局太少，聚类/ALS 数字没有意义，不作结论。
- 分表：同一服务器上 8 局机器人 + 1 名未声明 isBot 的账号上传 2 局：导出分成真人 2 局 / 机器人 8 局，真人行 `persona` 为空；该账号带 `botMeta` 上传被服务器 400 `bot_meta_not_allowed`。
- `dryrun.sh`（`BOTS_PER_PERSONA=1 GAMES_PER_BOT=2 BOT_MAX_TICKS=1800 ROUNDS=400 SEEDS=3`，输出与图都写到临时目录）：修复后 exit 0、16/16 上传、5 张图。
- 独立核对 `runs/dryrun/`：混淆矩阵的匈牙利匹配准确率用穷举排列复算为 0.5990，与工具一致；ALS 损失 50 轮单调不增（201.3 → 40.4）；遗憾表、灌数汇总与 §4 数字一致。用修复后的 `features.py` 重跑 `runs/dryrun/export.ndjson`，机器人特征表与原 `features.json` 完全相同（导出里全是 `session.source='run'`），所以 §4 的结果不受修复影响。

修掉的缺陷：
1. `dryrun.sh` 用环境变量 `MAX_TICKS` 表示机器人每局最大 tick，而服务器 `config.mjs` 也读 `MAX_TICKS`（回放 tick 上限，3600..720000）。`MAX_TICKS=1800` 时本地服务器启动即报错，脚本又没检查服务器是否起来，接着在 `setup-lab` 里报“Invalid URL”；≥3600 时则会悄悄改掉服务器的上限。改名为 `BOT_MAX_TICKS`，并在服务器 10 秒内没起来时打印日志退出。
2. `features.py` 用下一局导出的 `session.restartedWithin60s` 当“是否继续”，但没检查 `session.source`：旧局的 `player_latest` 是玩家当前状态，会把同一个值贴到该玩家所有旧局上。现在只认 `source=='run'`，否则按删失；新增单元测试。
3. `run-bots.mjs` 每个机器人都先用 `[AI]` 注册、被拒后再退回：服务器先扣每 IP 注册限流令牌再校验昵称，线上每个机器人要多耗一次注册额度。现在第一次被拒后其余机器人直接用 `AI·`（8 个机器人的注册请求从 16 次降为 9 次，实测）。


## 8. 线上灌数与质心推送（2026-12-09，任务 ON；全部为 AI 虚拟玩家数据，线上没有任何真人数据）

对线上 `http://82.47.146.198/`（release `20261209-002852Z`）做了串行限速灌数并推送第三环质心。完整命令、资源采样与 NN 档位复算表见 `deploy-log.md` 第 13 节，这里只记第三环相关的数字。

| 项 | 数值 |
|---|---|
| 灌数 | 16 个 `AI·` 机器人（8 人格 × 2）× 5 局 = 80 局，每人格 10 局（莽夫、控场、精算、养生、桃李控、金矿控、乱按、均衡各 10）；每人格第 1 个机器人的第 0 局为每日一考（8 局），其余 72 局为 standard 且按 `/api/recommend` 配方 |
| 复算通过率 | 上传 80/80，服务器复算通过 80/80，击倒数与客户端一致 80/80（灌数完成时线上机器人局合计 92：另含 6 局 NN 档位验证、此前冒烟 6 局；之后又加 4 局逐档复核，现为 96） |
| 配方分布 | daily 8（t0:0）、t0:0 10、t1:1000 14、t2:1000 9、t3:1000 18、t4:1000 21 |
| 结局 | Boss 死亡 13、虚拟弃局 5、截断 62（后两者导出里同为 `abandon`） |
| 每日一考 | 入榜 1（乱按）、`copied_replay` 1（莽夫，与冒烟账号同种子同人格的确定性回放指纹相同）、`abandoned` 6 |
| 资源峰值 | danmaku CPU 单窗口最高 41% 配额、均值 15.4%；`MemoryPeak` 70.3 MiB；pmrec 全程 active、MainPID 不变；未触发暂停 |
| 推荐学习 | `banditLearnFromBots` 保持 false：线上 92 条机器人局的 `recommendation` 全为 null，不进汤普森计数 |
| 榜单 | 真人榜空；机器人榜 2 条 |

### 8.1 质心版本

- 推送的不是第 4 节记载的 `runs/dryrun` 那一版：它的先验臂名是旧阶梯 `t1:250` … `t4:1000`，线上档位表 t1–t4 的混合比例都是 1000，对不上，推上去只有 `t0:0` 和 `t4:1000` 起作用。因此用线上同款档位重跑实验室（`LIVE_TIERS=1 bash tools/insight/dryrun.sh tools/insight/runs/live-lab`，本机临时 DATA_DIR；`setup-lab.mjs --content-dir apps/web/src/content` 把 4 个线上学生模型都挂上）。
- 推送的版本（`tools/insight/runs/live-lab/insight-live.json`，sha256 前 16 位 `89c61c2a2d17ab27`）：n = 384 局机器人数据（32 机器人 × 12 局，Boss 死亡 92、虚拟弃局 37、截断 255），k = 5（轮廓系数 k=3/4/5 为 0.285/0.335/0.342），画像：桃李专精型 25%、金矿专精型 28%、精算型 20%、养生型 8%、控场型 19%；质心与先验来源均为 `bot`（机器人，真人数据为 0）。推送返回 HTTP 200，`/api/insight` 的 `personaSource` 变为 `lab`，机器人局的画像分布变为 新玩家 0.68、桃李专精型 0.16、金矿专精型 0.16。
- 与第 4 节旧版相比质量下降，原因是臂分布：新档位下推荐更多落在 t0（235/384），t4 只有 9 局，NN 档位下 Boss 更难死亡（截断 255 局，deathSec 特征缺失更多）。已知答案对照：匈牙利匹配准确率 0.518（旧版 0.599），继续率 RMSE 0.320（旧版 0.183），最佳臂命中 3/8（旧版 5/8），ALS 观测格 89/160。这版先验统计力很弱，只能当起步先验；真人数据足够后必须重新聚类替换（契约规定的真人局数下限仍适用）。
- `/api/meta` 没有画像字段；画像名在 `/api/insight`（`bots.personaShare`、`personaSource`）与推荐接口的 `persona` 里。

### 8.2 局限

全部是脚本 AI 的虚拟玩家数据：偏好是人为设定的已知答案，不代表真人行为；确定性脚本导致同种子同人格回放完全相同（每日一考会撞指纹）；`banditLearnFromBots=false` 下每个机器人 30 分钟内只拿同一个推荐，所以每个机器人只覆盖一个配方，臂分布偏斜；线上灌数不能用来评价推荐效果。

## 9. 真人数据分析流程（12-10 试玩后；规划已实现、n = 0 路径已验证，真人路径只用合成夹具验证过）

**现状**：线上所有对局都来自 AI 虚拟玩家（isBot），真人数据为 0。试玩前后的准备与组织清单见 `playtest-1210.md`。

### 9.1 一条命令出真人汇总

```bash
.venv/Scripts/python.exe tools/playtest/human_report.py [--since 2026-12-10T18:00:00+08:00] [--min-runs 10]
```

- 令牌读 `~/.danmaku/admin_token`（或 `ADMIN_TOKEN`），不打印；调用 `GET /api/admin/export`，**只取 `isBot=false`**；AI 虚拟玩家行只用来画“对照”栏，始终分开标注。
- 输出 `docs/final-sprint/playtest/`：`human-report.md`、`human-summary.json`、`human-objective.json`、`insight-response.json`（`/api/insight` 原始响应）、真人局数 ≥ `--min-runs`（默认 10）时的 3 张图（图题“真人数据，n=…”）。
- 指标：真人账号数、局数、各模式局数、击倒数与 GPA 分位数及直方、四招能量占比（`extStats.patterns[i].energySpent` 汇总归一化，另给每局平均）、隐式留存（`features.build_rows` 的 `continued`：本局后 60 秒内再开一局，口径同第 2.2 节）、推荐档位与服务器画像分布。
- 样本不足（< 10 局）只出表不出结论；n = 0 写“暂无真人数据”，不报错、不画图。2026-12-09 对线上（只有机器人）运行：导出 103 行，真人 0 局，输出“暂无真人数据”，退出码 0。

### 9.2 接入第二环（objective 的 human 项）

`human-objective.json` 顶层声明 `"data_source": "human players (server replay-verified, isBot=false)"` 且 `"isBot": false`，符合 `balance.md` §5 的真人来源规则；形状 `{n, patternShare:{skills:{ring,course,mine,shower}, runsUsed}, skills}`。
用 `python -m tools.balance.search … --human docs/final-sprint/playtest/human-objective.json`（或自适应迭代配置里的 `human`）。n = 0 时 `skills` 为 null，`objective.load_human` 返回 None，人类项为 0；已验证。
合成夹具（把线上 6 个机器人账号的行临时改成真人，仅在临时目录里）验证：`load_human` 读出 n = 9 与四招占比，且不改动仓库里的任何数据。
`insight-response.json`（`/api/insight` 完整响应）单独作为 `--human` 来源时，因顶层 `humanRuns` 为 0 同样被忽略（占比为 null）。

### 9.3 接入第三环（重新聚类）

真人局数达到契约规定的下限之前，质心与先验仍来自 AI 虚拟玩家（见第 8 节局限）。够用之后：

```bash
ADMIN_TOKEN=$(cat ~/.danmaku/admin_token) .venv/Scripts/python.exe -m tools.insight.features --export http://82.47.146.198 --save-export tools/insight/runs/h1210/export.ndjson --out tools/insight/runs/h1210/features.json
# 再按第 3 节的分步命令跑 cluster / als / push（只用 features.json 的 human 表）
```

上面的 `ADMIN_TOKEN=$(cat …)` 只在命令行里展开，不要把令牌写进日志或文档。真人与 AI 虚拟玩家两张表不得合并。

### 9.4 解读时必须同时写明

小样本；真人未经实名或人机验证（只是没声明 isBot）；一晚上的数据，同学之间可能互相影响（同一教室、对决）；手机端表现是第一次实体设备数据；不要用单晚数据直接改补丁，先复核回放。
