/* param_table.h - 平衡补丁、自动平衡搜索空间、服务器校验与文档共用的参数表
 *
 * 最终冲刺契约 §3.2。键名稳定、只追加不重排（下标即 ID）。
 * 只登记“手动瞄准路径”（pattern_aim.c）确实会读取的几何字段，逐项依据见
 * docs/final-sprint/params.md。旧自动瞄准路径独有的字段（shots_per_wave、gap_span_deg 等）
 * 不在表内，补丁对它们没有影响。
 *
 * 保证：对一份合法配置，demo_param_set 成功返回 true 之后 demo_config_validate 仍通过
 * （硬边界按默认 960x720 场地选取，并在写入前对副本再校验一次作为兜底；校验失败则
 * 返回 false 且配置保持原样）。
 */
#ifndef DEMO_PARAM_TABLE_H
#define DEMO_PARAM_TABLE_H

#include "demo_base.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct DemoParamInfo {
    const char *key;          /* 例 "ring.cost" */
    int32_t is_int;           /* 1 = 写入时四舍五入到整数 */
    float hard_min, hard_max; /* 合法硬边界：超出则 demo_param_set 返回 false */
    float tune_min, tune_max; /* 自动平衡允许搜索的区间，必须落在硬边界内 */
} DemoParamInfo;

uint32_t demo_param_count(void);
const DemoParamInfo *demo_param_info(uint32_t index);     /* 越界返回 NULL */
int32_t demo_param_find(const char *key);                 /* 找不到返回 -1 */
float demo_param_get(const DemoConfig *cfg, uint32_t index);
bool demo_param_set(DemoConfig *cfg, uint32_t index, float value);
/* 不改变契约接口的补充：demo_config_init 给出的默认值（越界返回 0）。 */
float demo_param_default(uint32_t index);
/* 强化使用：先夹紧到硬边界（整数参数再四舍五入），再按 demo_param_set 的规则写入。
 * 非有限值或写入后校验失败返回 false 且不修改 cfg。 */
bool demo_param_set_clamped(DemoConfig *cfg, uint32_t index, float value);

/* 对“全部参数当前值 + ext 开关 + 场地尺寸 + version”做 FNV-1a 32 位哈希；
 * 用规范化的小端字节序列（浮点取 IEEE-754 位模式，-0 归一为 +0），不哈希结构体内存，
 * 因此与结构体填充、编译器和平台无关，原生与 Wasm 结果一致。 */
uint32_t demo_config_hash(const DemoConfig *cfg);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_PARAM_TABLE_H */
