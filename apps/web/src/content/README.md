# 网页内嵌内容（契约 §6.2）

本目录的内容在构建时打包进单文件 HTML，`file://` 离线可用。加载代码（`index.ts`）归 W1；**文件内容**由训练/平衡任务替换，不需要改加载代码。

| 文件 | 格式 | 谁替换 |
|---|---|---|
| `patch.json` | `{ version, name, notes, params: [[键, 值]…] }`。无补丁时 `version` 为 6、`params` 为空。参数值是 960×720 参考场地上的值，会话按契约 §3.2 顺序施加（先写参数、再缩放场地）。 | 第二环（平衡） |
| `tiers.json` | 契约 §6.1 档位表：`[{ id, name, studentModelHash: number\|null, mixPermille }]`，固定 `t0`–`t4`。另有只供人看的 `source`（模型来源）、`trainUpdates`（累计 PPO 更新次数，含热启动前的阶段）、`trainEnvSteps`（累计环境步数）；加载代码与服务器校验都忽略这些键。 | 训练 |
| `models/*.udnn` | UDNN1 模型（契约 §3.7）。`tiers.json` 的 `studentModelHash` 填该文件字节的 FNV-1a 32 位哈希。 | 训练 |
| `models/embedded.json` | **生成文件**：`models/*.udnn` 的 base64 与哈希。不要手改。 | 自动 |

## 放入新模型

1. 把 `xxx.udnn` 放进 `models/`。
2. 运行 `node apps/web/src/content/embed-models.mjs`，输出里会给出数量；哈希见 `models/embedded.json` 的 `hash` 字段。
   （`vite build` 开始时也会自动执行这一步，所以根 `npm run build` 会自动同步。）
3. 在 `tiers.json` 对应档位填 `studentModelHash`。
4. `node apps/web/src/content/embed-models.mjs --check` 可校验 `embedded.json` 与 `.udnn` 是否同步。

## 当前内嵌（任务 TRI，2026-12-09）

| 档位 | 文件 | FNV-1a | mixPermille | 来源 |
|---|---|---|---|---|
| t1 大一新生 | `t1-s1_00080.udnn` | 3885994504 | 1000 | 学生阶段一第 80 次更新 |
| t2 普通班 | `t2-s1_00960.udnn` | 3794427945 | 1000 | 学生阶段一第 960 次更新 |
| t3 学霸班 | `t3-s2_00400.udnn` | 3473735154 | 1000 | 学生阶段二第 400 次更新 |
| t4 卷王班 | `t4-s2_02289.udnn` | 3030007434 | 1000 | 学生阶段二最终（第 2289 次） |

每个模型 142,952 字节（base64 后 190,604 字符），四个共约 0.76 MB 打进单文件。定档依据（AI 虚拟玩家对局，不是真人数据）见
`docs/final-sprint/training-log.md`“定档与联赛”；验收 `node tests/web/tier-models.mjs`。

`t1`–`t4` 的 `studentModelHash` 为 `null` 或找不到对应模型时，界面写明“尚未训练”，本局回退脚本学生（不开学生 NN 位、不写 `student.nn_mix_permille`）。
联网后由 W2 调用 `setOnlineContent` 以服务器下发的补丁、档位与模型为准。
