# apps/server：联机服务器

Node ≥ 22.13，纯 ESM，唯一依赖 `ws`，数据库用内置 `node:sqlite`。契约见 `docs/final-sprint/CONTRACT.md` §7。
状态：骨架已实现，`node --test` 在本机通过；**成绩复算的真实实现尚未接入**（见下）。

```
npm.cmd start --prefix apps/server        # 或：node apps/server/src/index.mjs
cd apps/server && node --test             # 测试（用假复算器，临时数据目录）
```

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PORT` / `HOST` | 8080 / 0.0.0.0 | 监听端口与地址（`PORT=0` 为随机端口） |
| `DATA_DIR` | `apps/server/data/` | 数据目录，内含 `danmaku.db`（单文件 SQLite，WAL） |
| `STATIC_DIR` / `STATIC_INDEX` | `build/release` / `ustc-danmaku-endless.html` | 同源托管的网页目录与根路径返回的文件 |
| `ADMIN_TOKEN` | 空 | 管理接口令牌；**未设置则管理接口全部 403** |
| `TRUST_PROXY` | 0 | 设为 1 才信任 `X-Forwarded-For` |
| `VERIFIER_MODULE` | `src/verifier-wasm.mjs` | 复算器模块路径（测试用假实现覆盖） |
| `WASM_PATH` | `DATA_DIR/demo-core.wasm` | 真实复算器加载的 Wasm |
| `VERIFY_TIMEOUT_MS` / `VERIFY_MAX_QUEUE` | 20000 / 16 | 单次复算时限与排队上限 |
| `PARAM_TABLE` | `DATA_DIR/param-table.json` | 可选：`sim --dump-params` 的 JSON，存在则校验补丁键名与硬边界 |
| `MAX_ROOMS` / `MAX_WS` | 200 / 300 | 对决房间数与 WS 连接数上限 |
| `BANDIT_SEED` | 随机 | 汤普森采样的 PRNG 种子（可复现实验用） |

其余上限在 `src/config.mjs`：JSON 请求体 64 KB，回放 body ≤ 2 MiB（最多 72000 tick），模型 ≤ 1 MiB。

## 与契约相比新增或具体化的约定（请网页/实验室任务按此对接）

- **畸形请求路径**（如 `//`、坏的百分号编码）返回 400 `bad_url` 或 404，不再是 500。
- **统一错误格式**：`{ "error": { "code": "snake_case", "message": "中文说明", ...附加字段 } }`。
- **`replay` 字段是回放 body 的 base64**（游程编码字节，§5），头部单独放在 `header`。
- **回放头校验**：`outcome:'abandon'` 要求 `endStatus===0`；`dead` 要求 `endStatus!==0`；`flags` 含 bit2 时 `studentModelHash≠0`；
  `daily` 要求场地 960×720 且种子等于当日（或前一日，跨零点宽限）的每日种子。
- **复算后交叉核对**：复算的 `ticks / kills / endStatus` 必须等于头部自报值，`extStats` 里若带 `configHash / 模型哈希` 也必须一致，否则 422 `verify_rejected`（`reason` 给出原因）。
  复算不可用 503 `verifier_unavailable`，排队满 503 `verifier_busy`，超时 504 `verify_timeout`。被拒绝的局不入库，只计数。
- **每日种子**：`SHA-256("ustc-danmaku/daily/v1/" + YYYY-MM-DD)`（UTC+8 日期）的前 8 字节按小端取 `seedLo`、`seedHi`。
- **入榜规则**：仅 `mode==='daily'`、`outcome==='dead'` 且 `patchVersion` 等于服务器当前最新补丁（无补丁时为 6）的已复算局入榜（契约“排行榜类模式对所有人使用同一版规则”）；旧补丁的局照常入库、计入行为数据，但不入榜，响应里 `counted:false`、`countedReason:'patch_outdated'`（其他取值 `abandoned`、`no_leaderboard`）；每名玩家每个榜取最佳一局（击倒数降序、tick 升序、runId 升序）。
  `?isBot=1` 查看机器人榜，默认只含真人。`mode=duel` 返回对决胜负榜（`wins/losses/games`，字段不同于成绩榜）。其他模式无榜（400 `no_leaderboard`）。
- **`/api/runs` 响应**在契约字段之外多了 `outcome`、`session`（60 秒内再开局比例、弃局率、连续局数），`recommendation` 多一个 `arm`；`persona.scores` 为 `{画像名: 相似度}`，和为 1，`persona.provisional` 表示对局少于 3 局。
- **`/api/recommend`** 另带 `persona`；同一玩家 30 分钟内未使用的推荐保持不变（避免每次调用都重新采样）。
  服务器上没有学生模型时只推荐 NN 混合比例 0。推荐只挂接到 `standard` 局；每日/对决等排行榜类模式不受个性化影响。
- **机器人不参与学习**：`isBot` 玩家的局不更新汤普森计数（`config.banditLearnFromBots` 默认 false），避免虚拟玩家的回报混进给真人的推荐。
- **回报合成**：弃局为 0；否则 `0.6 × 死亡时刻得分（目标区间 [90s,300s] 内为 1，区间外线性衰减）+ 0.4 ×（下一局开始于本局结束后 60 秒内）`，按小数计入 Beta 的 α、β。
- **`/api/meta`** 多了 `mixes`（NN 混合比例候选）；`patch` 为最新补丁的摘要，没有补丁时为 `null`（基线 6）。`/api/patches` 每项另带 `params:[[key,value]…]`。
- **管理接口响应**：`POST /api/admin/models` 新建 201、同哈希重复 200 `duplicate:true`；补丁版本号不可重用（409 `patch_exists`）。

### `POST /api/admin/insight` 画像包格式（本任务自定，实验室任务 I 按此生成）

```json
{
  "centroids": { "featureNames": ["killsPerMin", "moveShare"], "mean": [5, 0.5], "std": [2, 0.2],
                 "centers": [[12, 0.9], [2, 0.2]] },
  "personaNames": ["猛攻", "佛系"],
  "banditPriors": { "猛攻": { "1:500": [3, 2] } },
  "patternWeights": { "ring": 1.2 }
}
```

`featureNames` 取自 `PERSONA_FEATURES`（`src/features.mjs`）的子集，省略则用全部 13 维；`mean/std` 用于标准化（省略时 `std=1`）；
`centroids` 也可直接给质心矩阵数组。`banditPriors[画像名][臂]=[α,β]`，臂 id 为 `"档位:混合比例"`，如 `"1:500"`；新玩家的画像名为 `"new"`。
`patternWeights` 只存储并经 `/api/insight` 回显。未下发画像包时使用内置默认（4 类，推荐原因里会写明“画像参照为内置默认，尚未经实验室校准”）。

### 对决 WS 消息（字段名 `type`，入站同时容忍 `t`）

客户端 → 服务器：`create{nickname?}`、`join{code,nickname?}`、`ready`、`progress{tick,hp,kills,wave,energy}`（≤5 Hz，超速丢弃）、
`waveClear{wave}`（每波只增援一次）、`dead{kills,ticks}`、`rematch`、`leave`。连接时可带 `?token=玩家令牌`，对局结果才会记到该玩家名下。

服务器 → 客户端：`room{code,you,players,peer}`、`peerReady`、`start{code,you,seedLo,seedHi,startAt,patchVersion,flags,tier}`、`peer{…}`、
`reinforce{count:1}`、`result{winner:'you'|'peer'|'draw',reason,you:{kills,ticks,dead},peer}`、`peerRematch`、`peerLeft`、`error{code,message}`。
`reason` 取 `bothDead | overtaken | timeCap | peerLeft`。**击倒数相同判平局**（契约未规定平局决胜）；对局中掉线判对手胜。
进度中的击倒数是客户端自报，未经复算（对决只做“胜负记录”）。

## 复算器接入点（下一波）

`src/verifier-wasm.mjs` 是真实复算器骨架：`init(workerData)` 实例化 `demo-core.wasm`，`verify({header, replayBytes, patch, models})`
调用 `packages/shared/replay.mjs` 的 `runReplay` 并返回 `{ok,kills,ticks,endStatus,extStats,reason}`。**当前 `instantiateCore` 故意未实现**，
所以默认配置下 `POST /api/runs` 返回 503，而不是信任客户端。`src/verifier.mjs` 的 `VerifierPool` 已负责：worker 内串行执行、
队列上限、单次超时（超时即终止并重建 worker）、空闲回收、返回值规范化。扩展统计的假定形状写在 `src/features.mjs` 文件头，
`normalizeExtStats` 对键名大小写/下划线不敏感，也能解析 §4.3 的 384 字节原始缓冲；接入后需对照 A3 的 `decodeExtState` 真实输出核对。
