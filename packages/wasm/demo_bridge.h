#ifndef WEB_DEMO_BRIDGE_H
#define WEB_DEMO_BRIDGE_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

int demo_reset(uint32_t seed_lo, uint32_t seed_hi, uint32_t students);
int demo_reset_sized(uint32_t seed_lo, uint32_t seed_hi, uint32_t students,
                     float field_width, float field_height);
int demo_step(float move_x, float move_y, int pointer_valid, float pointer_x,
              float pointer_y, uint32_t attack_mask);
int demo_step_aim(float move_x, float move_y, int pointer_valid, float pointer_x,
                  float pointer_y, uint32_t attack_mask, float aim_dir_x, float aim_dir_y);
/* Pure C preview; its independent buffer never replaces the accepted plan.
 * Readiness is separate from geometry, so CD/energy refusal can retain rays. */
const uint8_t *demo_preview(uint32_t pattern, float aim_dir_x, float aim_dir_y);
uint32_t demo_preview_size(void);
const uint8_t *demo_snapshot(void);
uint32_t demo_snapshot_size(void);
void demo_dispose(void);

/* ---------------------------------------------------------------------------
 * Final-sprint extension (contract section 4). Additive: never required, and a process that
 * never calls demo_ext_setup_* behaves exactly like ABI v5. Pending settings are applied by the
 * NEXT demo_reset/demo_reset_sized and persist until demo_ext_setup_clear.
 * ------------------------------------------------------------------------- */
uint32_t demo_ext_version(void);
void demo_ext_setup_clear(void);
int demo_ext_setup_param(uint32_t index, float value);
void demo_ext_setup_version(uint32_t version);
void demo_ext_setup_flags(uint32_t flags); /* bit0 perks, bit1 reinforce, bit2 student NN */
uint32_t demo_ext_param_count(void);
const char *demo_ext_param_key(uint32_t index);
/* field: 0 hard_min 1 hard_max 2 tune_min 3 tune_max 4 default 5 is_int 6 live world value */
float demo_ext_param_info(uint32_t index, uint32_t field);
uint8_t *demo_ext_model_buffer(uint32_t slot, uint32_t size);
int demo_ext_model_commit(uint32_t slot, uint32_t size);
void demo_ext_model_clear(uint32_t slot);
uint32_t demo_ext_model_hash(uint32_t slot);
void demo_ext_input(uint32_t perk_choice, uint32_t reinforce_add);
int demo_ext_step_ai(uint32_t kind);
/* 20-byte normalised input record of the last accepted step (replay body record layout). */
const uint8_t *demo_ext_last_input(void);
uint32_t demo_ext_last_input_size(void);
const uint8_t *demo_ext_state(void);
uint32_t demo_ext_state_size(void);

#ifdef __cplusplus
}
#endif
#endif
