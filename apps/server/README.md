# apps/server：联机服务器

Node ≥ 22.13，纯 ESM，唯一依赖 `ws`，数据库用内置 `node:sqlite`。契约见 `docs/final-sprint/CONTRACT.md` §5、§6.1、§7（第 1 次修订）。
状态（2026-12-09，任务 S2）：**成绩复算已接入真实 Wasm**（工作线程加载与网页同一份 `demo-core.wasm`，用 `packages/shared` 的 `runReplay` 复算并以复算结果入榜）。
`npm.cmd test` 在本机通过（含端到端：真实 Wasm 打一局 → 上传 → 复算 → 入榜，以及篡改拒绝）。**没有在 VPS 上部署或运行过。**
任务 H3（2026-12-09）：favicon 204、按玩家去重（含旧库迁移）、推荐原因文案、0 击倒排序、导出字段表、虚拟玩家 `botMeta`；`npm.cmd test` 本机 77 项全部通过（含 3 项真实 Wasm 端到端）。

```
npm.cmd start --prefix apps/server        # 或：node apps/server/src/index.mjs
cd apps/server && npm.cmd test            # 全部测试（临时数据目录；端到端测试把 wasm 复制到临时目录后使用）
cd apps/server && npm.cmd run test:e2e    # 只跑真实 Wasm 的端到端测试
cd apps/server && npm.cmd run bench:verify  # 内存与复算耗时实测（20 局）
```

端到端测试需要 `apps/web/public/wasm/demo-core.{wasm,mjs}`（`npm.cmd run build:wasm` 的产物）；不存在时这些测试标记为 skip 并写明原因。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PORT` / `HOST` | 8080 / 0.0.0.0 | 监听端口与地址（`PORT=0` 为随机端口） |
| `DATA_DIR` | `apps/server/data/` | 数据目录，内含 `danmaku.db`（单文件 SQLite，WAL） |
| `STATIC_DIR` / `STATIC_INDEX` | `build/release` / `ustc-danmaku-endless.html` | 同源托管的网页目录与根路径返回的文件 |
| `ADMIN_TOKEN` | 空 | 管理接口令牌；**未设置则管理接口全部 403** |
| `TRUST_PROXY` | 0 | 设为 1 才信任 `X-Forwarded-For` |
| `VERIFIER_MODULE` | `src/verifier-wasm.mjs` | 复算器模块路径（测试用假实现覆盖） |
| `WASM_PATH` | 见下 | 复算用的 `demo-core.wasm`。未设置时依次找 `DATA_DIR/demo-core.wasm`、`apps/web/public/wasm/demo-core.wasm`（`npm run build` 的 `build:wasm` 产物）、`apps/web/dist/wasm/demo-core.wasm`；都没有则复算返回 503 |
| `WASM_GLUE` | 与 wasm 同目录的 `demo-core.mjs` | Emscripten 胶水（ES 模块）。**必须与 wasm 同一次构建** |
| `VERIFY_TIMEOUT_MS` / `VERIFY_MAX_QUEUE` | 20000 / 16 | 单局复算时限与排队上限 |
| `MAX_TICKS` / `REPLAY_MAX_BYTES` | 72000 / 2097152 | 单局 tick 上限（默认 20 分钟）与解码后回放体上限。无尽模式没有时限，更长的局以 400 `bad_header` 被拒；要收更长的局两者一起调大 |
| `PARAM_TABLE` | `DATA_DIR/param-table.json` | 可选：`sim --dump-params` 的 JSON，存在则校验补丁键名与硬边界 |
| `TIERS_PATH` | `DATA_DIR/tiers.json` | 可选：档位表文件（格式同 `POST /api/admin/tiers` 的 `tiers`）；管理端写入的档位优先 |
| `DAILY_TIER` / `DUEL_TIER` | `t0` / `t0` | 每日一考与对决的固定档位（`t0..t4`） |
| `DAILY_STUDENTS` | 3 | 每日一考的学生数 |
| `MAX_ROOMS` / `MAX_WS` | 200 / 300 | 对决房间数与 WS 连接数上限 |
| `MAX_WS_PER_IP` | 40 | 同一 IP 同时最多的 WS 连接数（1..1000；试玩期放宽，原为 6） |
| `RL_<名称>_BURST` / `RL_<名称>_PER_SEC` | 见下表 | 令牌桶限流的突发量（整数 1..100000）与稳态每秒补充（0.001..100000）；名称为 `IP_GENERAL`、`TOKEN_GENERAL`、`IP_RUNS`、`TOKEN_RUNS`、`IP_PLAYERS`、`IP_ADMIN_FAIL`、`IP_WS`；越界或非数字时启动即报错 |
| `BANDIT_SEED` | 随机 | 汤普森采样的 PRNG 种子（可复现实验用） |

限流默认值（试玩期，`RATE_LIMIT_DEFAULTS`）：

| 桶 | 突发 | 稳态 | 说明 |
|---|---|---|---|
| `IP_PLAYERS` | 40 | 每 6 秒 1 个 | 注册（原 5 / 每分钟 1） |
| `IP_RUNS` | 60 | 每秒 1 局 | 上传（原 8 / 每 5 秒 1） |
| `IP_WS` | 60 | 每秒 2 个 | WS 建立（原 12 / 每 2 秒 1） |
| `IP_GENERAL` | 600 | 每秒 100 | 所有 API（原 120 / 每秒 20） |
| `TOKEN_RUNS` / `TOKEN_GENERAL` | 8 / 120 | 0.1 / 10 | 按玩家令牌，**未改**，约束单个玩家 |
| `IP_ADMIN_FAIL` | 8 | 每 30 秒 1 | 管理令牌错误，**未改** |

放宽的风险、理由与试玩后收紧办法见 `deploy/DEPLOY.md` 第 7.1 节。

静态首页：发布包里带 `index.html.br` / `index.html.gz`（`deploy/make-release.mjs` 生成），服务器按 `Accept-Encoding` 优先 br、其次 gzip，否则返回原文件；响应带 `Vary: Accept-Encoding`，ETag 按编码区分（`"<size>-<mtime>-br"` 等），HEAD 与 304 同样正确。没有预压缩文件的 `.html/.js/.css/...` 仍按需 gzip 并缓存。

其余上限在 `src/config.mjs`：JSON 请求体 64 KB，回放 body 默认 ≤ 2 MiB（默认最多 72000 tick），模型 ≤ 1 MiB，复算 worker 堆上限 192 MB。

## 成绩复算（`src/verifier-wasm.mjs` + `src/verifier.mjs` + `src/rules.mjs`）

流程（`POST /api/runs`）：

1. 校验头部（`validate.mjs`；保留可选 `params`，最多 64 项）与回放体形状；按 `patchVersion` 取服务器库里的补丁（没有则 422 `unknown_patch`）。
2. **按模式判定服务器认可的规则**（`rules.mjs`，见下表），给出 `serverParams` = 库里的补丁参数 + 服务器判定的配方参数。
3. 按头部的 `studentModelHash` / `bossModelHash` 从服务器库取模型字节（没有则 422 `unknown_model`）；不接受客户端传来的任何权重。
4. 工作线程（串行队列，单局超时，worker 崩溃或超时后下一局自动重建）里：清空两个模型槽 → 装入服务器的模型并核对哈希
   → 用 `serverParams` 在同一核心上算**期望配置哈希**（与网页同一套待用设置：默认配置 → 补丁参数 → 配方参数 → flags → 场地，由桥接完成）
   → 头部 `configHash` 与期望不符即拒 → `runReplay(core, replay, {params: serverParams, expectedConfigHash})` 逐 tick 复算。
5. 复算的击倒数、tick、`endStatus` 必须等于头部自报值；入库与入榜一律用复算值，扩展统计（`decodeExtState` 形状）存入 `ext_stats_json`。

| 模式 | 服务器认可的规则（不符 → 422 `verify_rejected`，`reason` 见括号） |
|---|---|
| `classic` | `flags == 0`、`patchVersion == 6`、头部不带 `params`（`bad_flags` / `bad_patch_for_mode` / `params_not_allowed`） |
| `standard` | `flags` = 强化（可加学生 NN 位），不开增援；`params` 只能是 `student.nn_mix_permille`（0..1000 整数）（`bad_flags` / `params_not_allowed`） |
| `daily` | **每日一考白名单**：场地 960×720、种子为当日（或前一日宽限）、`flags`/`students`/学生模型哈希等于 `meta.daily` 声明、`params` 只能是混合比例且等于档位的 `mixPermille`（`bad_daily_field` / `bad_daily_seed` / `daily_mismatch` / `params_not_allowed`）。配方参数由服务器按声明写入期望哈希，客户端漏写（档位 mix≠默认 0 时）会以 `config_hash_mismatch` 被拒 |
| `duel` | 场地 960×720，`flags` = 强化 + 增援（可加学生 NN 位），`params` 只能是混合比例（`bad_duel_field` / `bad_flags` / `params_not_allowed`）。对决局可上传作行为数据，不入成绩榜 |
| `tutorial` / `gallery` | 不入任何榜：服务器补丁打底，再附加头部 `params`（每个参数仍由核心按硬边界校验） |

复算拒绝原因（`reason`，稳定英文码）：`config_hash_mismatch`、`model_hash_mismatch`、`unknown_model`、`bad_model`、`step_rejected`（回放里有被核心拒绝的 step，例如局已结束后还有输入）、`result_mismatch`、`ticks_mismatch`、`bad_params`、`bad_setup`、`bad_replay`、`sim_error`。
复算不可用 503 `verifier_unavailable`，排队满 503 `verifier_busy`，超时 504 `verify_timeout`。被拒绝的局不入库，只计数（`counters` 表 `rejected:<reason>`）。

**交叉核对**：配置哈希只比复算器给出的**初始**哈希；扩展状态里的 `configHash` 是终局值（选强化后会变），不能与头部比较。模型哈希比槽哈希（整局不变）。

**去重（409 `duplicate_run`）**：指纹 = SHA-256(种子、学生数、场地、`flags`、补丁号、配置哈希、模型哈希 + **规范化后的逐 tick 输入**)。
规范化按契约 §5（`attacks` 取低 4 位，`attacks==0` 或瞄准长度 < 1e-6 时去掉瞄准，`perkChoice`/`reinforceAdd` 限界，−0 记为 +0）并合并相邻相同记录。
不含 `mode`、`outcome`、`clientKills`、`params` 和回放体原始字节：这些可以改写而不改变复算结果（重新切分游程、头部多写一项都得到同一指纹）。

- **去重口径是“同一玩家”**（任务 H3）：库里按 `(player_id, fingerprint)` 唯一（索引 `runs_player_fp`）。同一玩家重复上传同一局（含换编码）→ 409；
  不同玩家的同指纹局都能入库——例如同一每日考题全程不操作的局对所有人天然相同，不再互相 409。
- **搬运局不入榜**：别的玩家已传过同指纹、且整局**有实际操作**（规范化后存在移动、出招、强化选择或增援）的每日一考局，照常入库（200），
  但 `counted:false`、`countedReason:'copied_replay'`。这样 `GET /api/runs/:id` 公开的回放不能被“搬运”上榜（第 2 波实测过的攻击仍被挡住，见 e2e 测试），
  而全程不操作的局人人都能入榜。搬运局仍计入搬运者的行为数据（画像、会话特征）。
- **旧库迁移**（`Store._migrate`，启动时自动、幂等）：旧库 `runs.fingerprint` 是列级 `UNIQUE`，SQLite 无法单独删除，
  因此按官方步骤重建 `runs` 表（关外键 → 事务内建新表、复制全部行、删旧表、改名、恢复自增序列、外键检查 → 开外键），再建齐索引；
  同时补 `rules_key`、`bot_meta_json`、`recipe_json`、`persona_json`、`session_json` 列。测试 `H3-2 迁移` 用第 2 波的旧表定义覆盖。**没有在 VPS 的真实库上跑过。**

**超时**：主线程计时，到时 `worker.terminate()`；同步死循环（不让出事件循环）也能终止，测试 `复算池：同步死循环…` 覆盖。

**实测（本机 Windows 11，Node v24.19.0，2026-12-09，`npm.cmd run bench:verify`，AI 虚拟玩家回放）**：服务器空载 RSS 58.9 MiB；连续复算 20 局（10 局 36000 tick + 10 局平均 2215 tick）后 82.9 MiB，采样峰值 83.6 MiB；
36000 tick（10 分钟）一局从上传到响应平均 245 ms，约 2200 tick 一局 23 ms，首局含 worker 冷启动 392 ms。在 VPS 上未测。
第 2 波验证代理复测（同机，`node scripts/bench-verify.mjs 20` 两次）：空载 61.6 MiB、20 局后 87.0 MiB；36000 tick 平均 271 ms，短局 24 ms。
对真实进程（`node src/index.mjs`）手工上传：72000 tick 一局 441 ms，36000 tick 247–251 ms；约 30 次上传（其中约 25 局进入复算）后 RSS 84.2 MiB。

## 与契约相比新增或具体化的约定（请网页/实验室任务按此对接）

- **畸形请求路径**（如 `//`、坏的百分号编码）返回 400 `bad_url` 或 404，不再是 500。
- **`/favicon.ico`**：静态目录里有图标就照常返回；没有时回 204（空体，`cache-control: public, max-age=86400`），浏览器控制台不再出现 404。
- **统一错误格式**：`{ "error": { "code": "snake_case", "message": "中文说明", ...附加字段 } }`。
- **`replay` 字段是回放 body 的 base64**（游程编码字节，§5），头部单独放在 `header`。
- **回放头校验**：`outcome:'abandon'` 要求 `endStatus===0`；`dead` 要求 `endStatus!==0`；`flags` 含 bit2 时 `studentModelHash≠0`；
  `students` 1..8；场地为 200..4096 的有限数（可以不是整数，等面积缩放的场地如 1120×617.14…）。
- **每日种子**：`SHA-256("ustc-danmaku/daily/v1/" + YYYY-MM-DD)`（UTC+8 日期）的前 8 字节按小端取 `seedLo`、`seedHi`。
- **`/api/meta`**：
  - `daily = { date, seedLo, seedHi, flags, students, tier, fieldW:960, fieldH:720, patchVersion }`，`tier` 为档位对象（含 `studentModelHash` 与 `mixPermille`）。
    `flags` = 强化，档位有已上传的模型时再加学生 NN 位。网页按此开局，并把 `[["student.nn_mix_permille", tier.mixPermille]]` 写入回放头 `params`。
  - `tiers = [{ id, name, studentModelHash, mixPermille }]`（契约 §6.1，固定 `t0..t4`）。某档配置了模型但库里没有该模型时，对外 `studentModelHash:null`（尚未训练）。
    t1–t4 的默认 `mixPermille` 为占位值 250/500/750/1000，由实验室下发覆盖。
  - `patch` 为最新补丁摘要（无补丁为 `null`，即基线 6）；`mixes` 为当前可推荐的混合比例（由已训练档位推出，兼容第 1 波）。
- **入榜规则**（契约“排行榜类模式对所有人使用同一版规则”）：仅 `mode==='daily'`、`outcome==='dead'`、在**当前规则**下（当前补丁 + 当日声明的 flags/学生数/档位/混合比例 + 960×720）的已复算局入榜。
  规则写成规则键（如 `daily|p7|f1|s3|m0|x0|960x720`）存在每局的 `rules_key` 列；`all` 与 `daily` 两种 scope 的查询都只显示与当前规则键相同的局，
  规则一变（发新补丁、换每日档位）旧局自动下榜但仍在库里。旧补丁的局照常入库、计入行为数据，响应 `counted:false`、`countedReason:'patch_outdated'`
  （其他取值 `abandoned`、`no_leaderboard`、`copied_replay`）。每名玩家每个榜取最佳一局。
  **排序口径**（任务 H3 修订契约 §6）：击倒数降序；击倒数相同时，击倒数 > 0 按 tick 升序（越快越好），**击倒数为 0 按 tick 降序（存活越久越靠前）**；最后 runId 升序。
  个人最佳（`personalBest`）同一口径（`store.mjs` 的 `rankOrderSql`）。
  `/api/leaderboard` 响应多一个 `rulesKey`。`?isBot=1` 查看机器人榜，默认只含真人。`mode=duel` 返回对决胜负榜（`wins/losses/games`）。其他模式无榜（400 `no_leaderboard`）。
- **`/api/runs` 响应**在契约字段之外多了 `counted`、`countedReason`、`outcome`、`session`（60 秒内再开局比例、弃局率、连续局数），`recommendation` 多一个 `arm`；
  `persona.scores` 为 `{画像名: 相似度}`，和为 1，`persona.provisional` 表示对局少于 3 局。
- **推荐原因**结尾固定为“可在主菜单的学生档位里手动更改；排行榜类模式不受个性化影响。”（网页没有“设置”页，档位在主菜单里选）。
- **推荐**：`recommendation.tier` 是档位 id（`'t0'..'t4'`），`mix` 是该档的 `mixPermille`。臂 = 可用档位：`t0` 恒可用，`t1..t4` 只有挂了库里模型（已训练）时才可用，
  所以服务器没有已挂档的学生模型时只推荐 `t0`。臂 id 为 `"档位id:混合比例"`，如 `"t2:500"`（第 1 波是 `"1:500"`，实验室的 `banditPriors` 需按新 id 写）。
  `/api/recommend` 另带 `persona`；同一玩家 30 分钟内未使用的推荐保持不变。推荐只挂接到 `standard` 局；每日/对决等排行榜类模式不受个性化影响。
- **机器人不参与学习**：`isBot` 玩家的局不更新汤普森计数（`config.banditLearnFromBots` 默认 false）。
- **回报合成**：弃局为 0；否则 `0.6 × 死亡时刻得分（目标区间 [90s,300s] 内为 1，区间外线性衰减）+ 0.4 ×（下一局开始于本局结束后 60 秒内）`，按小数计入 Beta 的 α、β。
- **行为特征**（`features.mjs`）按 `decodeExtState` 的真实字段：`patterns[4]`（桃李苑、课表、金矿、淋浴；含 `rejectedNoTarget`）、`global`（无值的 tick 为 −1）、`perkLevels`。
  `rejectRate` = 四类拒绝（能量不足、忙、几何、没有存活学生）/（接受 + 拒绝）。第 1 波假定的 `skills` 键仍作为别名被接受。
- **管理接口**：`POST /api/admin/models` 新建 201、同哈希重复 200 `duplicate:true`；补丁版本号不可重用（409 `patch_exists`）。
  新增 **`POST /api/admin/tiers`**，请求体 `{ "tiers": [{ "id": "t2", "studentModelHash": 123456, "mixPermille": 500 }, …] }`（1..5 项，按 id 覆盖默认；名称固定，传了必须一致；
  `t0` 必须无模型且 mix 为 0；引用的模型必须已经上传，否则 400 `unknown_model`），返回生效的档位表。`GET /api/admin/export` 的字段见下节。

### 虚拟玩家上传的 `botMeta`（任务 H3，为 AI 虚拟玩家灌数）

`POST /api/runs` 请求体可多一个可选字段 `botMeta: { persona?, simulatedAt? }`：

- **只接受 `isBot` 玩家**；真人带了返回 400 `bot_meta_not_allowed`。格式错误 400 `bad_bot_meta`（只允许这两个键）。
- `persona`：虚拟玩家自称的人格名，1..32 字符、无控制字符。只记录进库与导出（`botMeta.persona`），不参与服务器的画像计算。
- `simulatedAt`：虚拟时钟下**本局结束时刻**（毫秒整数，2000..2100 年之间）。**只用于会话特征**（60 秒内再开局、连续局数等，按“结束时刻 − 局长”估计开始时刻）；
  不得早于该虚拟玩家上一局的结束时刻（否则 400 `bad_bot_meta`，附 `lastEndAt`）。不带时用服务器时间。**真人玩家永远用服务器时间。**
- 不影响复算、入榜、排序、个人最佳与真人统计：导出的 `createdAt` 与 `?since=` 过滤仍是服务器收到上传的时间；推荐回报（`banditLearnFromBots` 打开时）也按服务器时间结算。

### `GET /api/admin/export` 字段（NDJSON，每行一局，按 runId 升序；不含回放字节；任务 I 按此读取）

`?since=` 为毫秒时间戳或 ISO 时间，按 `createdAt`（服务器时间）过滤。真人与机器人数据都在同一流里，**用 `isBot` 分开**，不得混算。

| 字段 | 类型 | 含义 |
|---|---|---|
| `runId` | int | 局 id（`GET /api/runs/:id` 可取回放） |
| `playerId` / `nickname` | string | 玩家 id 与当前昵称 |
| `isBot` | bool | 注册时自报的虚拟玩家标记（真人 = 未声明为机器人，未经实名或人机验证） |
| `createdAt` | int ms | **上传时间**（服务器时间，始终不受 `botMeta.simulatedAt` 影响） |
| `mode` / `dailyDate` | string / string\|null | 模式；每日一考的日期（UTC+8） |
| `outcome` / `endStatus` | `'dead'\|'abandon'` / int | 结局（客户端声明，复算核对过 `endStatus`） |
| `kills` / `ticks` / `gpaHundredths` | int | **复算值**（击倒数、局长、GPA×100） |
| `clientKills` | int | 客户端自报击倒数（入库前已与复算值核对相等） |
| `counted` / `rulesKey` / `patchVersion` | bool / string\|null / int | 是否入榜、规则键、补丁号 |
| `header` | object | 规范化后的回放头（契约 §5，含 `flags`、种子、模型哈希、可选 `params`） |
| `extStats` | object\|null | **复算统计**，`decodeExtState` 的字段：`version, tick, flags, configHash(终局), studentModelHash, bossModelHash, perkOffer{open,ids,remainingTicks}, perkPicks, perkLevels[12], reinforce{queue,previewActive,spawnTick,pointX,pointY}, patterns[4]{accepted,rejectedNoEnergy,rejectedBusy,rejectedGeometry,rejectedNoTarget,bullets,hits,kills,energySpent}, global{moveTicks,energyFullIdleTicks,bossHitsTaken,bossDistance,nearestDistSum,nearestSamples,firstBossHitTick,lastKnockdownTick}`（顺序：桃李苑、课表、金矿、淋浴；无值的 tick 为 −1）。本次修订前入库的局没有 `version/perkOffer/reinforce`（为 null） |
| `features` | object | **行为特征向量**：`PERSONA_FEATURES` 13 维（`ringShare, courseShare, mineShare, showerShare, rejectRate, meanNearestDist, moveShare, idleFullShare, killsPerMin, deathSec, perkAttack, perkSurvive, perkEconomy`，缺失为 null）+ `accepted, rejected, bossHitsTaken, perkPicks, attackRequestTicks, ticks, kills, abandoned` |
| `recipe` | object | **配方**：`tier`（`t0..t4` 或 null）、`tierSource`（`daily_decl` 当日声明 / `matched` 按模型哈希与 mix 匹配档位表 / null）、`mix`（复算参数里的 `student.nn_mix_permille`，null = 核心默认）、`studentModelHash`、`studentNN`（flags bit2）、`source`（`upload` 上传时记录 / `derived` 旧局按头部与当前档位表补算，旧每日局的 `tier` 为 null） |
| `recommendation` | object\|null | 挂到这局的系统推荐 `{arm, persona}`（只有 standard 局会挂；臂 id 如 `"t2:500"`） |
| `persona` | object\|null | 上传时服务器算出的最近质心画像 `{id,key,name,provisional,n,scores}`（本局计入画像后；旧局为 null） |
| `botMeta` | object\|null | 虚拟玩家上传时附带的 `{persona, simulatedAt}`；真人与未附带的局为 null |
| `session` | object\|null | **会话特征**：本局入库后的快照 `lastEndAt, runs, abandons, restarts60, streak, maxStreak, lastGapMs`（本局开始距上一局结束的毫秒，首局 null）+ 比例 `restart60Rate, abandonRate` + `restartedWithin60s`（本局是否 60 秒内再开）+ `clock`（`server` / `simulated`）+ `source`（`run` 本局快照 / `player_latest` 旧局没有快照时退回玩家当前状态）。tutorial/gallery 局不更新会话，为玩家当前状态或 null |

### `POST /api/admin/insight` 画像包格式（本任务自定，实验室任务 I 按此生成）

```json
{
  "centroids": { "featureNames": ["killsPerMin", "moveShare"], "mean": [5, 0.5], "std": [2, 0.2],
                 "centers": [[12, 0.9], [2, 0.2]] },
  "personaNames": ["猛攻", "佛系"],
  "banditPriors": { "猛攻": { "t2:500": [3, 2] } },
  "patternWeights": { "ring": 1.2 }
}
```

`featureNames` 取自 `PERSONA_FEATURES`（`src/features.mjs`）的子集，省略则用全部 13 维；`mean/std` 用于标准化（省略时 `std=1`）；
`centroids` 也可直接给质心矩阵数组。`banditPriors[画像名][臂]=[α,β]`，臂 id 为 `"档位id:混合比例"`；新玩家的画像名为 `"new"`。
`patternWeights` 只存储并经 `/api/insight` 回显。未下发画像包时使用内置默认（4 类，推荐原因里会写明“画像参照为内置默认，尚未经实验室校准”）。

### 对决 WS 消息（契约 §7 第 1 次修订；字段名 `type`，入站同时容忍 `t`）

客户端 → 服务器：`create{nickname?}`、`join{code,nickname?}`、`ready`、`progress{tick,hp,kills,wave,energy}`（≤5 Hz，超速丢弃）、
`waveClear{wave}`（每波只增援一次）、`dead{kills,ticks}`、`rematch`、`leave`。连接时可带 `?token=玩家令牌`，对局结果才会记到该玩家名下。

服务器 → 客户端：`room{code,you,players,peer}`、`peerReady`、`start{code,you,seedLo,seedHi,startAt,patchVersion,flags,tier}`、`peer{…}`、
`reinforce{count:1}`、`result{winner:'you'|'peer'|'draw',reason,you:{kills,ticks,dead},peer}`、`peerRematch`、`peerLeft`、`error{code,message}`。
`start.tier` 是档位对象（`DUEL_TIER`，默认 `t0`），`flags` = 强化 + 增援，档位有模型时再加学生 NN 位。
`reason` 取 `bothDead | overtaken | timeCap | peerLeft`。击倒数相同判平局；对局中掉线：先给留下者发 `peerLeft`，再发 `result`（留下者胜）。
进度中的击倒数是客户端自报，未经复算（对决只做“胜负记录”，不入成绩榜）。

## 已知限制

- 服务器复算用的 `demo-core.wasm` 必须与玩家网页里的是**同一次构建**；两者不一致时配置哈希或复算结果会对不上，所有上传被拒。部署时同时更新网页与数据目录里的 wasm + 胶水。
- 桥接 `build_config` 目前“先缩放、后写参数”（契约 §4.1 已知不一致）。服务器与网页用同一个桥接算哈希，所以彼此一致；桥接修正后非 960×720 场地的配置哈希会变，
  修正前录的 `standard` 回放在新 wasm 上无法复算（每日一考与对决固定 960×720，不受影响）。
- `isBot` 是注册时自报；“真人”指未声明为机器人的玩家，未经实名或人机验证。
