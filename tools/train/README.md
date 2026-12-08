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
