# Wasm 扩展 ABI 与共用 JS 模块（任务 A3）

状态：以下导出、缓冲与模块**已实现**，验证命令与结果见文末“验证记录”。契约依据 `docs/final-sprint/CONTRACT.md` §4、§5。
默认路径不变：已有 9 个导出与 v5 快照字节布局没有改动；从未调用任何 `demo_ext_setup_*` 时行为与改动前逐字节相同
（`tests/web/ext-default-path.mjs` 对照改动前的基线 Wasm）。

## 1. 导出一览

C 声明在 `packages/wasm/demo_bridge.h`；Emscripten 的 `_` 前缀导出由 `scripts/build-wasm.ps1` 列出。

| 导出 | 说明 |
|---|---|
| `uint32_t demo_ext_version(void)` | 返回 1 |
| `void demo_ext_setup_clear(void)` | 待用设置恢复为 cfg6 默认、全部扩展关闭（清参数日志、flags、补丁号）。**不**清模型槽 |
| `int demo_ext_setup_param(uint32 index, float value)` | 写入待用设置的一个参数，成功 1。越界、非有限值、超出硬边界、或叠加既有参数后配置校验失败都返回 0 且不改变设置。同一下标再次写入覆盖原值（保持首次调用的位置）；最多 512 个不同参数。整数参数按四舍五入后的值保存 |
| `void demo_ext_setup_version(uint32 version)` | 补丁号；< 7（含 0）一律保持 cfg6 默认 6 |
| `void demo_ext_setup_flags(uint32 flags)` | bit0 强化、bit1 增援、bit2 学生 NN；高位被忽略 |
| `uint32 demo_ext_param_count(void)` / `const char *demo_ext_param_key(uint32)` | 参数表查询；越界键为 NULL |
| `float demo_ext_param_info(uint32 index, uint32 field)` | 0 hard_min，1 hard_max，2 tune_min，3 tune_max，4 默认值，5 is_int，6 当前世界生效值（尚无世界时返回默认值）；越界或 field 非法返回 NaN |
| `uint8_t *demo_ext_model_buffer(uint32 slot, uint32 size)` | 暂存区指针（槽 0 学生 / 1 Boss；size 为 0、> 1 MiB 或槽越界返回 NULL）。两个槽共用一块暂存区，写完立即 commit |
| `int demo_ext_model_commit(uint32 slot, uint32 size)` | 严格校验并装入模型槽（UDNN1，见 `docs/final-sprint/ai-features.md`）；失败返回 0，槽保持原样 |
| `uint32 demo_ext_model_hash(uint32 slot)` | 槽内模型字节的 FNV-1a；空槽 0 |
| `void demo_ext_input(uint32 perk_choice, uint32 reinforce_add)` | 锁存到**下一次实际推进世界的 step** 消费一次。`perk_choice > 3` 记为 0，`reinforce_add > 8` 夹紧到 8。后一次调用覆盖前一次未消费的锁存。reset/dispose 清除锁存 |
| `int demo_ext_step_ai(uint32 kind)` | 由 Boss AI（`boss_ai_choose`，kind 0 脚本 / 1 NN）产生本 tick 输入并推进；返回值同 `demo_step`。AI 状态（`BossAiState`）在每次 reset 时用世界种子重新初始化。AI 给出的强化选择在没有手动锁存时使用；增援数只来自锁存 |
| `uint8 *demo_ext_state(void)` / `uint32 demo_ext_state_size(void)` | 扩展状态缓冲（见 §3）。没有对局时返回 NULL / 0 |

### 契约之外追加的导出（均为纯增量）

| 导出 | 原因 |
|---|---|
| `void demo_ext_model_clear(uint32 slot)` | 重放需要“当时槽为空”（核心回退脚本）：契约没有清槽的办法，而模型槽是全局的，上一局残留的模型会改变结果 |
| `const uint8_t *demo_ext_last_input(void)` / `uint32 demo_ext_last_input_size(void)`（=20） | 最近一次**被接受**的 step 的规范化输入记录（回放体的 20 字节记录格式）。Boss AI 驱动的对局（`demo_ext_step_ai`）靠它录回放；JS 驱动的对局也可以读它做交叉核对 |

### Boss AI 强度/人格导出（任务 H2，2026-12-09 附加，已实现）

只影响 `demo_ext_step_ai` 驱动的对局（脚本决策，以及 kind 1 回退脚本时）；JS 驱动的对局、回放与服务器复算不受影响
（AI 对局的回放记录的是 AI 产生的输入，重放不需要知道 Boss 调参）。

| 导出 | 说明 |
|---|---|
| `int demo_ext_setup_boss_tuning(uint32 preset_kind, uint32 id)` | 待用 Boss 调参取一个预设：`preset_kind` 0 = 强度预设（0 script / 1 skilled / 2 casual / 3 novice），1 = 人格预设（0..7，见 `docs/final-sprint/ai-features.md` §7.2）。成功 1；种类或 id 未知返回 0，待用调参不变 |
| `int demo_ext_setup_boss_tuning_field(uint32 field, float value)` | 逐字段覆盖待用调参（在已选预设之上；从未选过预设时以默认值为底）。field：0 dodge_prob，1 reaction_decisions，2 aim_noise_deg，3 move_noise，4 attack_rate，5..8 skill_bias（桃李苑/课表/金矿/淋浴），9 perk_pref，10 energy_gate，11 pref_distance_px。field 越界或值非有限返回 0。整数字段（1、9）先在浮点上夹紧再取整；其余字段原样保存，核心使用时按 `boss_ai.h` 的区间夹紧 |
| `float demo_ext_boss_tuning_get(uint32 which, uint32 field)` | which 0 = 待用，1 = 当前对局实际使用（原脚本路径时返回默认值）。返回写入值（未夹紧）；参数非法返回 NaN |
| `uint32 demo_ext_boss_tuned(void)` | 当前对局是否使用非默认调参（1 = `boss_ai_choose_ex`，0 = 原 `boss_ai_choose`） |
| `uint32 demo_ext_boss_preset_count(uint32 preset_kind)` / `const char *demo_ext_boss_preset_name(uint32 preset_kind, uint32 id)` | 预设数（4 / 8，未知种类 0）与 ASCII 名；越界为 NULL |

生效规则：待用调参在**下一次成功的** `demo_reset` / `demo_reset_sized` 时复制为当前对局的调参，并一直保持到 `demo_ext_setup_clear`
（它同时把待用调参恢复为默认）。**`applySetup` 会先 clear**，所以要在 `applySetup` 之后再选 Boss 预设。
从未调用、clear 之后、或选的是默认调参（强度预设 script）时，`demo_ext_step_ai` 仍调用原 `boss_ai_choose`，与改动前逐字节相同
（`web_bridge_probe` 与 `tests/web/ext-boss-persona.mjs` 对 2400–3000 tick 的快照逐字节核对）。

## 2. 待用设置与 reset

- 设置只在下一次 `demo_reset` / `demo_reset_sized` 生效，并一直保持到 `demo_ext_setup_clear`。
- reset 的构造顺序（契约 §3.2，任务 H2 于 2026-12-09 修正）：`demo_config_init` → 学生数 → flags（强化/增援/学生策略）→ 补丁号 →
  参数日志按调用顺序逐个写入（值一律是 960×720 参考场地上的数值）→ **最后** `demo_config_set_field_size` 缩放到实际场地。
  缩放失败（例如极端比例）时 **reset 返回 0，且当前对局保持可用**。
- 第 1 波实现是“先缩放、后写参数”，与契约不一致：在 650×1063 这类窄场地上 `course.lane_spread_px=148` 会被拒绝，
  而 1280×540 等宽场地上补丁值没有按场宽缩放。修正后：两组补丁（只有 lane_spread_px=148；62 键全部取调参上界）在
  650×1063、1280×540、960×720（以及 1120×617）都能开局，Wasm 与原生桥接的配置哈希、扩展状态与初始快照逐字节一致
  （`tests/web/ext-patch-order.mjs`、`web_bridge_probe`，后者还核对哈希等于手工按契约顺序构造的配置）。
  **非 960×720 场地且带补丁参数的配置哈希因此变化**（例：lane_spread_px=148 在 1280×540 上的哈希为 1290581787，lane 生效值 197.333）；
  960×720 与无补丁路径不变。此前按旧顺序录下的、非 960×720 带补丁的回放需要重录或按新哈希复算。
- 没有 `demo_ext_setup_*` 调用（`used` 标志为 0）时，reset 走的是与改动前完全相同的三步（init → 学生数 → 场地尺寸），不碰扩展字段。
- 学生 NN 开关（bit2）只设置 `student_policy`；混合比例是参数 `student.nn_mix_permille`，**默认 0**（即默认仍全部走脚本），
  要让 NN 真正参与必须同时写这个参数。

## 3. 扩展状态缓冲（96 个 u32 小端字 = 384 字节）

逐字依契约 §4.3，下列是实现时的几处具体取值约定：

| 字 | 约定 |
|---|---|
| 4 | 生效的 flags：从**当前世界**的配置推出（不是待用设置） |
| 5 | `demo_config_hash(&world.cfg)`：当前世界，强化被选中之后会随之变化；回放头部的 `configHash` 取 reset 之后立即读到的值 |
| 9–11 | 公开强化 id；没有公开强化或空位为 `0xFFFFFFFF` |
| 15、16、17 | 增援预告未进行时全为 0 |
| 30 | 无公开强化时为 0 |
| 32 + 12·p + 0..7 | accepted、rejected_no_energy、rejected_busy、rejected_geometry、bullets、hits、kills、energy_spent |
| 32 + 12·p + 8 | **偏离契约**：契约写“保留”，这里放 `rejected_no_target`（没有存活学生时的拒绝数）。否则该原因的拒绝会在三类计数里丢失 |
| 32 + 12·p + 9..11 | 经济系统 v2（分支 `feat/econ-v2`，契约第 10 次修订）：9 = 本局被接受次数 `pattern_uses[p]`，10 = 当前有效费用 `world_pattern_cost_now`（与 v5 快照第 32+p 字相同），11 = 强化后的基础费 `cfg.patterns[p].cost`。**所有模式都写**（含经典模式与 α=0）：次数随出招增长，基础费恒非 0；v7 及以前的核心这三字为 0，`costBase === 0` 即“旧核心未提供” |
| 83、84 | 双精度累加值转成 f32 写出 |
| 86、87 | 无记录时为 `0xFFFFFFFF`（解码为 -1） |
| 88 | 经济系统 v2：当前有效能量上限 `world_energy_max_now`（本阶段等于 `cfg.energy_max`，含扩招）；旧核心为 0 |
| 89 | 经济系统 v2：封顶 `world_pattern_cost_cap_now` = 上限 − ⌊上限×r/1000⌋（**未**与基础费取大）；旧核心为 0 |
| 90–95 | 保留，0 |

**扩展状态原始字节相对 v7 已变（经济系统 v2）**：上面 9..11、88、89 这些字在 v7 核心里恒为 0，现在即使所有递增系数为 0 也非零，所以“扩展状态缓冲逐字节不变”只在把这 14 个字抹 0 之后成立；`EXT_STATE_VERSION` 仍为 1（只在原保留字写值，未改任何已有字的语义）。快照、配置哈希与对局轨迹逐位不变。共享解码器 `decodeExtState` 已解码为每招 `uses / costNow / costBase` 与顶层 `economy.{energyMaxNow, costCapNow}`，`diffExtState` 因此自动覆盖。

## 4. 输入记录与规范化（桥接侧）

`step_input` 在世界实际推进时写入 20 字节记录：`f32 moveX, moveY, aimX, aimY, u8 attacks, aimValid, perkChoice, reinforceAdd`。

- `aimValid` = 手动瞄准且 `attacks != 0`；`aim` 写入**调用方传入的原始方向**（核心用的是其归一化值，重放时把同一原始值再交给 `demo_step_aim` 就得到同一归一化值——对已归一化向量再归一化不保证位级不变，所以不能记录归一化后的值）。
- `pointerValid` 不记录，重放一律传 0。`demo_step`（非瞄准版）若调用方传了 `pointer_valid=1`，记录并不能复现指针目标，这条路径不用于需要回放的对局。
- `demo_ext_step_ai`：AI 输出中的非有限移动量记为 0；`attacks` 来自四个请求位；只有 `attacks != 0` 且方向可归一化时才走手动瞄准。

## 5. 共用 JS 模块（`packages/shared/`，纯 ESM，无依赖）

没有 `package.json`、不是 workspace，用相对路径导入。契约要求同名 `.d.ts`：TypeScript 对 `./x.mjs` 找的是 `./x.d.mts`，
所以完整声明写在 `*.d.mts`，`*.d.ts` 只是 `export * from './x.mjs'` 的转发。

| 文件 | 内容 |
|---|---|
| `modes.mjs` | `FLAG_PERKS=1`、`FLAG_REINFORCE=2`、`FLAG_STUDENT_NN=4`、六个模式名常量与 `MODES`、`FIXED_FIELD`、`isMode`、`isValidFlags`、`flagNames` |
| `extState.mjs` | `decodeExtState(bytes)`（严格校验魔数/版本/字节数）、`diffExtState(a, b, {floatRelTol})` |
| `coreSetup.mjs` | 对核心导出的封装：`paramTable`、`resolveParam`、`liveParam`、`loadModel`、`clearModel`、`applySetup`、`readExtStateBytes`、`readLastInputRecord`（`core` = Emscripten 模块实例） |
| `replay.mjs` | `normalizeInput`、`stepCore`、`ReplayRecorder`、`encodeReplay`、`decodeReplay`、`runReplay`、`readCoreSummary`、`expandBody`、`iterateRecords`、`bytesToBase64`/`base64ToBytes`、`ReplayError` |

### 对局时的正确写法（浏览器与服务器同一套）

```js
const rec = new ReplayRecorder({ mode, seedLo, seedHi, students, fieldW, fieldH, flags, patchVersion,
                                 configHash, studentModelHash, bossModelHash }); // 后三项取 reset 后 decodeExtState 的值
// 每个 tick：
const n = normalizeInput(raw);        // 1. 先规范化
if (stepCore(core, n) === 1) rec.push(n);   // 2. 用规范化后的记录步进  3. 成功后再写入回放
// Boss AI 驱动：
if (core._demo_ext_step_ai(kind) === 1) rec.recordBytes(readLastInputRecord(core));
const replay = rec.finish({ endStatus, clientKills, outcome });   // endStatus/clientKills 取 readCoreSummary
const bytes = encodeReplay(replay);
```

### 规范化规则（`normalizeInput`，契约 §5 加三条补充）

契约：`attacks == 0` 时 `aimValid = 0` 且 `aim = (0,0)`；`pointerValid` 不记录、步进传 0。补充（契约未写，但必须统一否则回放与实况可能分叉）：

1. 非有限数记为 0；浮点先 `Math.fround`。
2. `attacks` 取低 4 位；方向长度 < 1e-6 视为无方向（与桥接 `normalize_aim` 同判据），此时 `aimValid = 0`。
3. `perkChoice` 限 0..3（其他记 0），`reinforceAdd` 限 0..8——与桥接对 `demo_ext_input` 的夹紧一致。

### 回放容器

`'UDRP'(u32 LE)` + `u32 容器版本=1` + `u32 头长` + 头 JSON(UTF-8，固定键序) + `u32 体长` + 体（游程编码：`[u16 重复次数][20 字节记录]`，单段上限 65535）。
`decodeReplay` 严格校验：魔数、版本、长度精确相等（多余字节拒绝）、头部字段类型与范围、游程不为 0、头部 `ticks` 与体内 tick 总数一致，默认上限 16 MiB / 2,000,000 tick。

头部**可选字段 `params`**（偏离契约，纯增量）：`[[键或下标, 值], ...]`，用于携带不属于补丁的额外参数覆盖。
典型用途是学生 NN 的 `student.nn_mix_permille`——它来自在线推荐的“配方”而不是补丁，契约头部里没有位置，而 `configHash` 又覆盖它，
缺了它服务器无法复算。`runReplay` 先应用 `setup.params`（补丁），再应用 `header.params`。

### `runReplay(core, replay, setup)`

1. 装入 `setup.models`；学生 NN 开启时模型槽哈希必须等于 `header.studentModelHash`（头部为 0 则先清槽）；否则抛 `ReplayError('model-hash')`。Boss 模型哈希只是信息，不参与重放（Boss 输入已在回放里）。
2. 应用 flags、补丁号、参数；`reset_sized`；读 reset 后的 `configHash` 与头部比较，不符抛 `ReplayError('config-hash')`。
3. 逐条 `stepCore`（每个 tick 都显式调用 `demo_ext_input`，含 0，避免被拒 step 残留的锁存泄漏到下一 tick）；被核心拒绝抛 `ReplayError('step')`。
4. 返回 `{ ok, ticks, status, kills, gpaHundredths, state, mismatches }`；`mismatches` 列出头部自报的 `ticks`/`endStatus`/`clientKills` 与复算不符之处。服务器应以返回值为准，不以头部自报为准。

**信任边界**：头部的 `params` 与 `configHash` 都由客户端给出，二者自洽不代表规则是服务器认可的那一套。服务器必须传 `setup.expectedConfigHash`（自己按模式/补丁/配方在可信核心上预先复算），不符即抛 `ReplayError('config-hash')`；同时自行核对 `mode`、`flags`、`patchVersion`。

`runReplay` 会覆盖核心里的待用设置并重置世界；浏览器里一边玩一边看幽灵回放需要另一个核心实例。

## 6. 构建

- `scripts/build-wasm.ps1`：导出列表追加全部 `demo_ext_*`（任务 H2 再追加 6 个 Boss 调参导出），编译选项加 `-ffp-contract=off`。
- `packages/wasm/CMakeLists.txt`：Emscripten 目标同步导出列表与 `-ffp-contract=off`（该 CMake 路径本轮**没有**用 emcc 实际构建，实际构建走 `build-wasm.ps1`）；原生分支追加 `ext_native_replay`。
- 根 `CMakeLists.txt`：新增原生可执行 `ext_native_replay`（`packages/wasm/ext_native_replay.c` + 同一份桥接），并给直接编进桥接源码的目标 `web_native_replay`、`web_bridge_probe`、`ext_native_replay` 加 `-ffp-contract=off`。

`ext_native_replay <job-file> <out-file>`：任务文件（小端）= `'UDJ1'`、种子、学生数、场地、flags、补丁号、参数表、模型、逐 tick 记录；输出 = 384 字节扩展状态 + `u32` 快照字节数 + 快照。由 `tests/web/ext-native-compare.mjs` 生成任务文件。

## 7. 验证记录（2026-12-09，本机）

| 命令 | 结果 |
|---|---|
| `npm.cmd run build` | 通过（Wasm → Web → 单文件，Wasm 94,915 字节） |
| `npm.cmd run build:native`（含 23 项 CTest） | 23/23 通过 |
| `bash .sprint-logs/check-golden.sh` | PASS=46 FAIL=0（12 份 sim 输出各 3 个文件 + 10 份原生快照轨迹逐字节相同） |
| `node tests/web/ext-smoke.mjs` | 123 checks, 0 failures |
| `node tests/web/ext-native-compare.mjs` | 28 checks, 0 failures；四个场景的扩展状态原生/Wasm 逐位相同，快照浮点字最大差 0 |
| `node tests/web/ext-default-path.mjs` | 12 checks, 0 failures；36,010 份快照与改动前基线 Wasm 逐字节相同（含 `setup_clear` 之后） |
| `npm.cmd run test:core` | 通过（36,010 份快照，maxFloatDelta 0） |
| `npm.cmd run test:browser` | 退出码 0 |
| `npm.cmd run test:endless` | 退出码 0 |
| `npm.cmd run test:mobile:browser` | 退出码 0 |

`ext-smoke` 场景（`tests/web/ext-common.mjs` 的 `SCENARIOS`）：脚本 Boss 驱动 14000 tick（121 击倒、9 次强化选择）、NN Boss + 8 学生 + 非默认场地、
JS 驱动 + 强化 + 增援、JS 驱动 + 学生 NN。每个场景录制 → 编码/解码往返 → `runReplay`，击倒数、tick、状态、扩展状态逐项一致。
模型是 `tests/data/ai/*.udnn`（`tools/train/udnn.py` 生成的随机权重），**不是训练过的模型**，这些场景只证明管线与确定性，不证明 AI 强弱。

### 验证者复核（2026-12-09）

追加 `tests/web/ext-edges.mjs`（42 项）：attacks==0 但 aim 非零的编码、JS 规范化与桥接记录对 9 组边界输入逐字节一致、过期锁存不泄漏、逐字节篡改（moveX 符号、attacks、游程次数、头部种子/学生数/场地）均被检出、服务器期望哈希拒绝自洽作弊头部。

### 任务 H2 复核（2026-12-09，本机）

| 命令 | 结果 |
|---|---|
| `npm.cmd run build:native`（含 CTest） | 23/23 通过（`test_ai_boss` 33,090 checks, 0 failures） |
| `bash .sprint-logs/check-golden.sh` | PASS=46 FAIL=0 |
| `build/native/web_bridge_probe.exe` | 退出码 0（补丁顺序：2 组补丁 × 4 种场地；Boss 调参导出） |
| `npm.cmd run test:core` | 退出码 0（36,010 份快照，maxFloatDelta 0） |
| `node tests/web/ext-patch-order.mjs` | 47 checks, 0 failures |
| `node tests/web/ext-boss-persona.mjs` | 28 checks, 0 failures |
| `node tests/web/ext-default-path.mjs` / `ext-edges.mjs` / `ext-native-compare.mjs` / `ext-smoke.mjs` | 12 / 42 / 28 / 123 checks，全部 0 failures |

实现代理首次 `npm.cmd run build` 在 build:standalone 报“Standalone still references external resources”（当时 `apps/web` 正被其他任务并行修改），重跑通过。

H2 验证代理（2026-12-09，本机）独立重跑：

| 命令 / 探针 | 结果 |
|---|---|
| `npm.cmd run build:native` → `bash .sprint-logs/check-golden.sh` | CTest 23/23；PASS=46 FAIL=0 |
| `build/native/web_bridge_probe.exe` | 退出码 0（输出的 8 个补丁哈希与上文一致） |
| `npm.cmd run build` | 一次通过（单文件 1,454,064 字节，内嵌 Wasm 101,056 字节） |
| `npm.cmd run test:core` | 36,010 份快照，maxFloatDelta 0 |
| `node tests/web/ext-*.mjs` 逐个 | boss-persona 28 / default-path 12 / edges 42 / native-compare 28 / patch-order 47 / smoke 123，全部 0 failures；人格统计表与 `ai-features.md` §7.2 逐项相同 |
| `npm.cmd run test:browser` / `npm.cmd run test:endless` | passed（282 checks）/ passed |
| 独立探针 A：只链接核心（不含 `demo_bridge.c`）按 §3.2 顺序构造配置，对照 Wasm `applySetup` + `demo_reset_sized` 的配置哈希 | 45 组补丁（无补丁、lane=148、lane 下界、62 键全上界、62 键全下界、40 组随机子集）× 3 种场地 × flags 1/3 = 270 例，0 处不同，全部开局 |
| 独立探针 B：HEAD 版与当前版 `boss_ai.c` 分别编译，原 `boss_ai_choose` 与强度预设 0..3 × 4 种子 × kind 0/1 × 7200 tick 的逐 tick 输入/世界/状态哈希 | 40 行完全相同（训练用的强度预设行为未变） |
| `apps/server`：`node --test test/e2e-wasm.test.mjs test/verifier.test.mjs` | 12 pass / 0 fail |

## 8. 尚未做 / 注意

- 解码器不拒绝“非规范”记录（如 attacks==0 但 aim 非零）：这类篡改不改变结果，只让同一局有多种字节表示；若服务器需要按字节去重，应自行比对规范化后的编码。

- Emscripten CMake 目标（`packages/wasm/CMakeLists.txt` 的 `if(EMSCRIPTEN)` 分支）只改了文本，没有实际构建过。
- 浏览器端没有接入这些导出（网页基础任务 W1 的范围）；`apps/web/src/wasm/client.ts` 的导出检查列表没有改。
  Boss 调参导出（任务 H2）同样只有 `packages/shared/coreSetup.mjs` 的包装（`setBossPreset`、`setBossTuning`、`readBossTuning`、
  `bossPresetList`、`isBossTuned`、`hasBossTuning`），网页尚未接入。
- 服务器工作线程尚未使用 `runReplay`（任务 S）。
- 原生/Wasm 对照只覆盖 4 个场景；跨编译器（MSVC、Linux GCC/Clang）的一致性没有验证。
