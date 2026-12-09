# tools/train：PyTorch PPO 训练框架

共享策略多智能体 PPO（学生最多 8 个槽、带存活掩码；Boss 为 移动9 × 出招5 × 瞄准16 三个动作头，出招头带掩码）。
环境通过 `vecenv.py` 里的 `VecEnv` 协议接入：任务 E 的 `danmaku_vec.py` 实现它；本目录的 `toy_env.py` 是 numpy 玩具实现，
用来在没有 C 环境时证明算法正确。

## 文件

| 文件 | 作用 |
|---|---|
| `vecenv.py` | `VecEnv` Protocol（每个数组的形状与 dtype 写在模块说明里）、`check_vecenv()` 协议核对器 |
| `policy.py` | `ActorCritic`（Actor 两层 128 ReLU + 多头 logits；Critic 默认独立）、`to_udnn()` 导出、`export_max_error()` |
| `ppo.py` | rollout、GAE、PPO 更新、评估、CSV 日志、检查点、命令行 |
| `league.py` | `OpponentPool`：从 `*.udnn` 池按概率（脚本概率 + 新近度权重）给环境分配对手 |
| `toy_env.py` | 躲避追踪威胁的玩具环境（8 槽、随机开局存活数、自动重置、截断自举、可换模型威胁） |
| `plot_curves.py` | 从 `log.csv` 画训练/评估曲线 |
| `udnn.py` | UDNN1 读写与 numpy 前向（任务 T1，不在本任务内改动） |
| `tests/` | 单元与端到端测试 |

## 命令

```bash
# 玩具环境（CPU 约 1.5 分钟，150 万环境步）
.venv/Scripts/python.exe -m tools.train.ppo --env toy --total-steps 1500000 --seed 1 \
    --run-name toy --out-dir tools/train/runs/toy
.venv/Scripts/python.exe -m tools.train.plot_curves tools/train/runs/toy/log.csv --out tools/train/runs/toy/curves.png

# 真实环境（任务 E 完成 tools/train/danmaku_vec.py 后）
.venv/Scripts/python.exe -m tools.train.ppo --env danmaku --role student --num-envs 256 --horizon 128 \
    --total-steps 50000000 --env-arg randomize=true --seed 1
.venv/Scripts/python.exe -m tools.train.ppo --env danmaku --role boss --league-dir tools/train/runs/<学生阶段>/models ...

# 测试
.venv/Scripts/python.exe -m unittest discover tools/train/tests
```

`--env` 还接受 `模块:工厂函数`，工厂签名为 `make_env(role, num_envs, seed, **env_args) -> VecEnv`；
`--env-arg key=value`（值按 JSON 解析）原样传给工厂。全部超参见 `python -m tools.train.ppo --help`。

### 热启动：`--init-udnn` 与 `--init-from`

| 参数 | 加载什么 | 不恢复什么 |
|---|---|---|
| `--init-udnn M.udnn` | 只有 Actor（UDNN1 不含价值网络），Critic 随机初始化 | 优化器、更新号、学习率/熵退火进度 |
| `--init-from C.pt` | `ckpt/ckpt_XXXXX.pt`（或 `last.pt`、纯 `state_dict`）里的 `policy`：Actor **和** Critic | 同上：优化器重新初始化，更新号从 1 起，`--lr` 从头线性退火 |
| `--resume` | `out_dir/ckpt/last.pt` 的全部（模型、优化器、更新号、随机数状态） | 环境状态 |

- `--init-from` 要求网络结构完全一致（键集合与每个张量形状，即同 `obs_dim`、`--hidden`、动作头、`--shared-trunk`），不一致直接报错，不做部分加载。
- 加载信息（路径、sha256、源检查点的更新号与环境步数）写进 `out_dir/init_from.json` 与 `summary.json` 的 `init_from`，启动时也打印一行 `[init-from] …`。
- `--init-from` 与 `--init-udnn` 互斥；带 `--resume` 且 `last.pt` 已存在时以 `last.pt` 为准，`--init-from` 被忽略（中断后续训不会重新热启动）。
- 热启动通常配合较小的 `--lr`（例如学生阶段二用 3e-4，阶段一为 6e-4）。测试：`tools/train/tests/test_init_from.py`（加载后前向与源检查点逐位一致、导出 UDNN1 逐字节相同、结构不符报错、`lr=0` 训练不改权重且优化器是新的）。

### 任务 E2 新增的环境参数（`--env-arg`，仅学生角色；需 E2 之后构建的动态库）

| 键 | 例 | 含义 |
|---|---|---|
| `boss_mix` | `{"novice":0.3,"casual":0.3,"skilled":0.2,"script":0.2}`、`"default"`、4 元列表 | 每局开始按权重从脚本 Boss 强度预设（script/skilled/casual/novice）抽一个；抽签用对局种子派生的独立流。默认关闭（每局原脚本 Boss） |
| `boss_preset` | `"novice"` | 固定一个预设（评估用）；与 `boss_mix` 二选一 |
| `reward` 里的 `s_approach` | `0.25` | 势能型接近塑形权重 w：每步加 `γΦ(s')−Φ(s)`，`Φ = −w·到 Boss 距离/场地对角线`。新库学生角色默认 0.25，Boss 角色 0；设 0 关闭 |
| `shaping_gamma` | `0.99` | 塑形用的 γ，**必须等于 `--gamma`**（ppo.py 不会自动同步），否则不再是势能型塑形 |

细节与取值理由见 `tools/train/env/README.md` §4.1–4.3。新库的默认 `s_hit_boss` 为 2.0（E2 之前 1.0）。
每局指标多了 `boss_preset`（预设下标，装 Boss 模型的环境记 −1），内置评估的 `eval_boss_preset` 是 64 局的均值。
内置评估只能用与训练相同的 `env_args`（开了 `boss_mix` 就是混合对手）；要分预设看命中，用
`tools/train/env/eval_presets.py`（单个模型）或 `tools/train/scripts/eval_watch.py`（训练期间跟随新导出的模型；
评编号为 `--every` 倍数的模型，训练进程结束后另评编号最大的最终导出，结果追加到 `<run>/eval_presets.csv`）。

### 任务 TRI：学生档位定档与联赛续训

- `tools/train/scripts/eval_tiers.py`：多个学生候选 × 多个 Boss 对手（预设名，或 `标签=Boss.udnn` 的 NN Boss）的统一口径评估
  （默认留出种子 2000001–2000064、960×720、强化开、`randomize 0`、**3 分钟**截断）。训练环境路径给存活、每局命中、
  Boss 每分钟击倒、Boss 3 分钟内被击倒、有效不同局数；`--c-eval` 另跑部署路径（含核心脚本学生对照）；
  NN Boss 对手另跑 `--nn-variants rand0.25 sample` 两种分散口径；`--tiers t1=…,t2=…` 输出相邻档差异检验。
  结果与本次定档见 `tools/train/runs/tiers/` 与 `docs/final-sprint/training-log.md`“定档与联赛”。
- `eval_watch.py --boss-model 标签=路径.udnn`（可重复）：另对 NN Boss 对手评估，列名 `nn_<标签>_*`，多一列 `distinct_games`；
  已有 CSV 表头与参数不一致时报错退出（不混写）。
- 学生角色可以用 NN Boss 作对手：`--league-dir` 指向 Boss 的 `*.udnn` 目录即可（`OpponentPool` 按组 `set_opponent`）；
  `script_prob` 的“脚本”组不装模型，若同时给了 `boss_mix` 就按预设混合每局抽签。示例配置 `configs/student-s3.json`。

**评估样本量提醒（TR2 验证实测）**：`danmaku_eval` 默认配置（不随机化）下，NN Boss 对 NN 学生两边都是确定性
argmax，局面只随强化抽签变化——关强化时 64 个种子是同一局（每档只有 1 种结果），开强化时每档也只有 13–16 种不同结果；
原脚本 Boss（script 预设）对阶段一第 320/960/1960 次的 NN 学生开强化时每档 20/16/20 种（第 80 次为 61 种；世界种子 2000001–2000064）。
对 Boss 模型做分档评估时，有效样本远少于种子数；需要分散时用训练环境路径并开参数随机化，或如实注明。

## 产物（`--out-dir`，默认 `tools/train/runs/<run-name>/`，已 gitignore）

- `args.json`：本次参数；`summary.json`：训练前/后评估、导出误差、用时
- `log.csv`：每次更新一行——`update, env_steps, agent_steps, time_s, sps, lr, ent_coef, episodes, mean_return,
  mean_length, entropy, approx_kl, clipfrac, policy_loss, value_loss, explained_var, opponent, train_<指标>,
  eval_return, eval_length, eval_<指标>`；`update=0` 那一行只含训练前评估。`eval_*` 仅在评估那几次更新非空
- `ckpt/ckpt_XXXXX.pt`、`ckpt/last.pt`：模型 + 优化器 + 随机数状态（`--resume` 续训，环境状态不恢复，续训不保证逐位复现）
- `models/<role>_XXXXX.udnn`、`models/<role>_last.udnn`：UDNN1（只含 Actor 的隐藏层与各头 logits，价值网络不导出）；
  每次导出都用 `udnn.forward` 与 PyTorch 前向对比，误差 ≥1e-5 会打印警告

## 约定

- 不做观测归一化；隐藏层 ReLU；Actor 头为 logits。
- 评估在**留出种子**上做：评估环境固定用种子 `1000000007`、`argmax` 策略（与部署推理一致）、脚本对手，
  每个评估环境只统计前 `--eval-episodes` 局以免短局偏置；训练环境用 `--seed`。
- 回报默认定义为“每局 sum(各槽奖励) / 开局存活数”；环境在 `infos["episode_return"]` 里给出时以环境为准。
- 时限截断（`infos["truncated"]` + `final_obs`）用 V(final_obs) 自举；槽死亡或整局终止不自举。
- 联赛：`--league-dir` 指向对手角色的 `*.udnn`；每 `--opp-refresh` 次更新重新扫描目录并重采样，
  环境支持逐环境对手（`supports_env_mask`）时分 `--opp-groups` 组各采一个。阶段交替由编排脚本完成：
  学生阶段结束后把 `models/` 里的检查点放进 Boss 训练的 `--league-dir`，反之亦然。
- 固定 `--seed`、同一台机器与线程数（`--torch-threads`，默认 4）下，同一命令两次运行的 CSV 与 UDNN 文件逐字节相同
  （玩具环境、CPU 已实测；CUDA 与 C 环境未测）。
- Boss 的瞄准头在不出招时仍参与 logp 与熵，未对其做特殊遮蔽。

## 给任务 E 的对接清单

实现 `VecEnv`：`num_envs / role / obs_dim / head_dims / max_agents / metric_names / supports_env_mask / feature_version`
属性，`reset(seed)`、`step(actions)`、`alive_mask()`、`action_mask()`、`set_opponent(model_bytes|None, env_mask)`、`close()`。
先用 `tools.train.vecenv.check_vecenv(env)` 自检；`make_env(role, num_envs, seed, **env_args)` 作为 `danmaku_vec` 的模块级工厂。
训练评估会同时创建两个环境实例（训练与评估），请保证模型槽等状态不在实例间互相覆盖（不能是进程级全局）。
