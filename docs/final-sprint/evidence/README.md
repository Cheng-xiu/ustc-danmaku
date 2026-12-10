# 报告证据归档（AI 虚拟玩家数据）

**本目录全部是 AI 虚拟玩家之间的对局数据（学生策略、Boss 策略、脚本 Boss、脚本学生、isBot 机器人）。截至归档时线上没有任何真人数据，这里也没有。**

原始运行目录 `tools/train/runs/`、`tools/balance/runs/`、`tools/insight/runs/` 在 `.gitignore` 里不入库。本目录是由 `tools/report/archive_evidence.py` 复制出来的小型证据，供 `docs/final-sprint/report/report-draft.md`、`training-log.md`、`balance.md`、`insight.md` 引用的数字核对。

- 清单：`MANIFEST.json`（原路径、新路径、sha256、字节数、原文件 sha256 与字节数、是否抽样、复制时间；末尾 `skipped_summary` 聚合列出未归档的文件）。
- **没有归档**：模型检查点（`*.pt`、`*.udnn`）、`danmaku_env.dll`/`danmaku_eval.exe`、`state.pkl`、图片（图在 `docs/final-sprint/figures/`）、insight 的 `export.ndjson`（1 MB 以上原始导出）。总大小限制 8 MB（2026-12-10 晚间重算：497 个文件、7898 KB）。
- **抽样**：`log.csv` 保留首行、末行、全部含 `eval_*` 值的行，另每 N 行取 1 行（N 由脚本按目标 400 行计算，写在 MANIFEST 对应条目的 `sampled`）；`balance/**/candidates.jsonl` 每 N 行取 1 行加末行。其余文件原样复制，sha256 与原文件一致（抽样文件另记 `origin_sha256`）。
- **清单之外的历史文件**：`README.md`、`train/boss-final/README.md`、`balance/v7/` 下 8 个文件（`changelog_v7.md`、`config.used.json`、`diff_v7.md`、`ess_baseline.json`、`ess_v7.json`、`evidence_v7.json`、`holdout.json`、`patch_v7.json`）是脚本出现前手工放的，共 10 个；`archive_evidence.py` 不生成也不清理它们，核对时以“清单内 483 个 + 清单外这 10 个”为准。
- **重跑**：`.venv/Scripts/python.exe tools/report/archive_evidence.py`。第二次运行覆盖更新，MANIFEST 除 `generated_at`/`copied_at` 外内容不变（除非源文件变了）。Boss 阶段一已结束，`train/boss-b1/` 的归档已包含 `summary.json` 与终评结果。

## 各类证据

| 目录 | 内容 | 产生命令（仓库根） | 复现说明 |
|---|---|---|---|
| `train/student-s1/` | 学生阶段一（对原脚本 Boss）：`args.json`、`config.used.json`、`launch.json`、`train.log`、抽样 `log.csv`、`eval/presets_*.json`、`eval_checkpoints.json` | `.venv/Scripts/python.exe tools/train/scripts/launch.py tools/train/configs/student-s1.json`；`eval_checkpoints.json` 由 `tools/train/scripts/eval_student.py` 系列评估产生 | 配置与命令行见 `launch.json`；详见 `docs/final-sprint/training-log.md` TR2 |
| `train/student-s2/`、`train/student-s3/`、`train/student-s3-trial/` | 学生阶段二/三及试跑：同上，另有 `eval_presets.csv`、`eval/presets_*.json`（旁路 `tools/train/scripts/eval_watch.py` 产生）、`summary.json`、`init_from.json` | `launch.py tools/train/configs/student-s2.json`（s3 同理） | 同上 |
| `train/boss-b1/`、`boss-b1-trial/`、`boss-b1-abort1/` | Boss 阶段一（**进行中**）及试跑、中止的一次：配置、`train.log`、抽样 `log.csv`，试跑含 `eval_*.json` | `launch.py tools/train/configs/boss-b1.json` | 训练结束后重跑归档脚本 |
| `train/e2/`、`train/heldout/`、`train/trial1.out`、`trial2.out` | “学生打不到 Boss”排查（E2）与留出评估小样本 | 见 `training-log.md` E2 节 | 同左 |
| `train/tiers/` | 难度档挑选：`eval_tiers.json`、`eval_tiers.log`、`tables.md`、`candidates.txt`、`verify_casual_t1t2.json` | `.venv/Scripts/python.exe tools/train/scripts/eval_tiers.py ...`（参数见 `training-log.md`） | 需要被评估的 `.udnn` 检查点（未归档） |
| `balance/dryrun/`、`balance/dryrun/share-both/`、`balance/verify/` | 第二环平衡**演练**（非正式补丁）：`baseline.json`、`space.json`、`top.json`、`holdout.json`、`log.csv`、抽样 `candidates.jsonl`、`patch/`（`patch_v7.json`、`evidence_v7.json`、`changelog_v7.md`、`diff_v7.md`） | `tools/balance/` 下 `search.py` → `holdout.py` → `make_patch.py`（见 `docs/final-sprint/balance.md`；演练配置为运行目录里的 `config.used.json`） | 需要学生 `.udnn` 与 `danmaku_eval` |
| `insight/dryrun/` | 第三环洞察**演练**：`bots.ndjson`（isBot 机器人上报）、`features.json`、`cluster.json`、`als.json`、`bandit*.json`、`insight.json`、各 `.txt` 摘要与 `dryrun.log` | `bash tools/insight/dryrun.sh`（见 `docs/final-sprint/insight.md`） | 临时本地服务器 + 机器人灌数，全部为 AI 虚拟玩家 |

## 后续归档（2026-12-09 之后新增）

| 目录 | 内容 | 产生方式 |
|---|---|---|
| `train/boss-b2/`、`train/boss-v7-fresh/`、`train/boss-v7-explore/`、`train/boss-v7-diag/` | v7 补丁下的 Boss 续训、fresh/explore 对照与四招诊断 | `tools/train/configs/` 与 `tools/train/scripts/`（见 `training-log.md`） |
| `train/boss-final/` | Boss 终评表与 `README.md` | `tools/train/scripts/boss_final_tables.py` 等 |
| `balance/bal7/` | 正式补丁 v7：`patch/`（`patch_v7.json`、`evidence_v7.json`、`changelog_v7.md`、`diff_v7.md`）、`holdout.json`、抽样 `candidates.jsonl`、`log.csv` | `tools/balance/` 的 search → holdout → make_patch |
| `balance/adapt-main/` | 自适应迭代 3 轮：`round-0N/`（`converge.json`、`eval.json`、`summary.json`、`search*`、`holdout.json`、`patch_*.json`）、`iterations.csv`、`final.json` | `tools/balance/iterate.py`（配置 `configs/adapt-main.json`） |
| `balance/econ-baseline-v7/` | 经济 v2 P0 的 v7 长局基线（3 个 Boss 代理 × t0–t3 × 种子 1..1024，10 分钟上限）：`summary.json`、`README.md`、`merge.py`；逐局原始记录（约 7 MB）超出预算未归档，可按 README 的命令确定性重跑 | `tools/balance/longrun.py` |
| `train/stalemate-matrix/`、`train/stalemate-fix/`、`balance/stalemate-fix/` | 僵局诊断矩阵（288 格）与 v8b 修复回放、闸门回归 | `tools/train/scripts/eval_matrix.py`、`tools/balance/iterate.py`（见 `balance-adaptive.md` §15） |

## 注意

- `balance/dryrun/` 与 `insight/dryrun/` 是**演练**产物；正式补丁以 `balance/bal7/` 为准，`insight/` 下的机器人数据用于第三环演练。
- 引用的数字以本目录文件为证据；若发现与文档不一致，以 `docs/final-sprint/report/report-draft.md` 文末待办或母代理汇报的问题为准，不要直接改证据文件。
