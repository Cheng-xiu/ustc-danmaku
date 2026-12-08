/* nn_policy.h - 两个全局只读模型槽与 UDNN1 前向推理（契约 §3.7）
 *
 * UDNN1（小端）：u32 magic=0x4E4E4455、version=1、role(0 学生/1 Boss)、feature_version、
 * obs_dim、n_hidden(1..3)、hidden[3]、n_heads(1..3)、head_dim[3]、reserved[4]（共 17 个 u32）；
 * 随后依次为每个隐藏层的 W[out x in]（行主序 float32）与 b[out]，再依次为每个输出头的 W、b。
 * 隐藏层 ReLU，输出各头 logits。前向不调用 libm（只有乘加与比较），配合 -ffp-contract=off
 * 在原生/Wasm 上逐位一致。
 *
 * 加载之外不写全局状态：ai_model_forward 等查询函数可被多个线程并行调用，
 * 但 ai_model_load / ai_model_clear 不是线程安全的（应在训练/对局开始前完成）。
 *
 * 严格校验（任一不满足即 ai_model_load 返回 false 且槽保持原样）：
 *   - 大小在 [头部长度, AI_MODEL_MAX_BYTES(1 MiB)]，总长度与按头部推出的长度精确相等；
 *   - magic/version 正确，role 与槽位一致（学生槽 0、Boss 槽 1），feature_version 等于
 *     AI_FEATURE_VERSION，obs_dim 等于该角色的 ai_*_obs_dim()；
 *   - n_hidden/n_heads 在 1..3，未使用的 hidden/head_dim 槽与 reserved 全为 0，
 *     每个隐藏层宽度在 1..AI_MODEL_MAX_HIDDEN；
 *   - 输出头布局与角色一致：学生恰 1 个头、9 维；Boss 恰 3 个头、9/5/16 维；
 *   - 全部权重为有限数（拒绝 NaN/Inf）。
 */
#ifndef DEMO_NN_POLICY_H
#define DEMO_NN_POLICY_H

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define AI_MODEL_SLOT_STUDENT 0u
#define AI_MODEL_SLOT_BOSS 1u
#define AI_MODEL_SLOT_COUNT 2u
#define AI_MODEL_MAX_BYTES (1u << 20)
/* 单个隐藏层宽度上限：前向用栈上两块 AI_MODEL_MAX_HIDDEN 个 float 的临时缓冲。 */
#define AI_MODEL_MAX_HIDDEN 1024u
/* 各头 logits 拼接后的最大总长度（Boss 为 9+5+16 = 30）。 */
#define AI_MODEL_MAX_LOGITS 32u

bool ai_model_load(uint32_t slot, const uint8_t *bytes, uint32_t size);
void ai_model_clear(uint32_t slot);
bool ai_model_ready(uint32_t slot);
/* 模型字节的 FNV-1a 32 位哈希；空槽或槽号非法为 0。 */
uint32_t ai_model_hash(uint32_t slot);
/* 已加载模型的输入维度 / 全部输出头 logits 总数；空槽为 0。 */
uint32_t ai_model_obs_dim(uint32_t slot);
uint32_t ai_model_logit_count(uint32_t slot);
/* 前向：obs 为 ai_model_obs_dim(slot) 个 float；logits_out 需容纳 ai_model_logit_count(slot) 个
 * float（各头按顺序拼接，不超过 AI_MODEL_MAX_LOGITS）。槽未就绪、指针为空、obs 含非有限数
 * 或结果非有限时返回 false。 */
bool ai_model_forward(uint32_t slot, const float *obs, float *logits_out);
/* argmax，并列取最小下标；n 为 0 返回 -1。 */
int32_t ai_argmax(const float *values, uint32_t n);

#ifdef __cplusplus
}
#endif

#endif /* DEMO_NN_POLICY_H */
