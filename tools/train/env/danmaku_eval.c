/* danmaku_eval.c - 多线程完整对局评估器（契约 §8，任务 E）
 *
 * 用法：danmaku_eval <input.json | -> [-o output.json]
 * 输入/输出格式见 tools/train/env/README.md。
 *
 * 对局走与网页完全相同的路径：配置按 §3.2 顺序构造（默认 -> 学生数/强化/学生策略 -> 参数覆盖
 * -> 档位 mix -> 缩放场地）；Boss 每 tick 由 boss_ai_choose(kind) 产生输入，经与桥接
 * demo_ext_step_ai 相同的规范化后 world_step_ex；学生 NN 用核心自身的挂接点（全局学生槽 + bot_rng 抽签），
 * Boss NN 用全局 Boss 槽（kind 1）。全局槽在每个档位开始前装入一次，档位内的对局只读、OpenMP 并行。
 *
 * 所有结果都是 AI 虚拟玩家对局数据，不是真人数据。
 */
#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _OPENMP
#include <omp.h>
#endif

#include "ai_features.h"
#include "boss_ai.h"
#include "danmaku_env.h"
#include "field_config.h"
#include "nn_policy.h"
#include "param_table.h"

/* ================================================================ 极简 JSON */

typedef enum JType { J_NULL, J_BOOL, J_NUM, J_STR, J_ARR, J_OBJ } JType;

typedef struct JVal {
    JType type;
    double num;
    int boolean;
    char *str;
    struct JVal **items; /* 数组元素或对象值 */
    char **keys;         /* 对象键 */
    int count;
} JVal;

typedef struct JParser {
    const char *s;
    size_t pos, len;
    char err[160];
} JParser;

static void jp_ws(JParser *p) {
    while (p->pos < p->len && isspace((unsigned char)p->s[p->pos])) p->pos++;
}

static JVal *jv_new(JType t) {
    JVal *v = (JVal *)calloc(1, sizeof(JVal));
    if (v) v->type = t;
    return v;
}

static void jv_free(JVal *v) {
    if (!v) return;
    for (int i = 0; i < v->count; ++i) {
        jv_free(v->items[i]);
        if (v->keys) free(v->keys[i]);
    }
    free(v->items);
    free(v->keys);
    free(v->str);
    free(v);
}

static JVal *jp_value(JParser *p, int depth);

static char *jp_string_raw(JParser *p) {
    if (p->pos >= p->len || p->s[p->pos] != '"') {
        snprintf(p->err, sizeof(p->err), "expected string at %zu", p->pos);
        return NULL;
    }
    p->pos++;
    size_t cap = 32, n = 0;
    char *out = (char *)malloc(cap);
    while (out && p->pos < p->len && p->s[p->pos] != '"') {
        char c = p->s[p->pos++];
        if (c == '\\' && p->pos < p->len) {
            char e = p->s[p->pos++];
            switch (e) {
                case 'n': c = '\n'; break;
                case 't': c = '\t'; break;
                case 'r': c = '\r'; break;
                case 'b': c = '\b'; break;
                case 'f': c = '\f'; break;
                case 'u': /* 只支持 ASCII 范围的 \u00XX，其余替换为 '?' */
                    if (p->pos + 4 <= p->len) {
                        unsigned code = 0;
                        sscanf(p->s + p->pos, "%4x", &code);
                        p->pos += 4;
                        c = code < 128 ? (char)code : '?';
                    }
                    break;
                default: c = e; break;
            }
        }
        if (n + 2 > cap) {
            cap *= 2;
            char *nb = (char *)realloc(out, cap);
            if (!nb) { free(out); return NULL; }
            out = nb;
        }
        out[n++] = c;
    }
    if (!out) return NULL;
    if (p->pos >= p->len) {
        snprintf(p->err, sizeof(p->err), "unterminated string");
        free(out);
        return NULL;
    }
    p->pos++;
    out[n] = 0;
    return out;
}

static int jv_push(JVal *v, char *key, JVal *item) {
    JVal **ni = (JVal **)realloc(v->items, sizeof(JVal *) * (size_t)(v->count + 1));
    if (!ni) return 0;
    v->items = ni;
    if (v->type == J_OBJ) {
        char **nk = (char **)realloc(v->keys, sizeof(char *) * (size_t)(v->count + 1));
        if (!nk) return 0;
        v->keys = nk;
        v->keys[v->count] = key;
    }
    v->items[v->count++] = item;
    return 1;
}

static JVal *jp_value(JParser *p, int depth) {
    jp_ws(p);
    if (depth > 64) {
        snprintf(p->err, sizeof(p->err), "nesting too deep");
        return NULL;
    }
    if (p->pos >= p->len) {
        snprintf(p->err, sizeof(p->err), "unexpected end");
        return NULL;
    }
    char c = p->s[p->pos];
    if (c == '{' || c == '[') {
        const int obj = c == '{';
        JVal *v = jv_new(obj ? J_OBJ : J_ARR);
        p->pos++;
        jp_ws(p);
        if (p->pos < p->len && p->s[p->pos] == (obj ? '}' : ']')) {
            p->pos++;
            return v;
        }
        for (;;) {
            char *key = NULL;
            if (obj) {
                jp_ws(p);
                key = jp_string_raw(p);
                if (!key) { jv_free(v); return NULL; }
                jp_ws(p);
                if (p->pos >= p->len || p->s[p->pos] != ':') {
                    snprintf(p->err, sizeof(p->err), "expected ':' at %zu", p->pos);
                    free(key);
                    jv_free(v);
                    return NULL;
                }
                p->pos++;
            }
            JVal *item = jp_value(p, depth + 1);
            if (!item || !jv_push(v, key, item)) {
                free(key);
                jv_free(item);
                jv_free(v);
                return NULL;
            }
            jp_ws(p);
            if (p->pos < p->len && p->s[p->pos] == ',') {
                p->pos++;
                continue;
            }
            if (p->pos < p->len && p->s[p->pos] == (obj ? '}' : ']')) {
                p->pos++;
                return v;
            }
            snprintf(p->err, sizeof(p->err), "expected ',' or close at %zu", p->pos);
            jv_free(v);
            return NULL;
        }
    }
    if (c == '"') {
        JVal *v = jv_new(J_STR);
        v->str = jp_string_raw(p);
        if (!v->str) { jv_free(v); return NULL; }
        return v;
    }
    if (strncmp(p->s + p->pos, "true", 4) == 0) { p->pos += 4; JVal *v = jv_new(J_BOOL); v->boolean = 1; return v; }
    if (strncmp(p->s + p->pos, "false", 5) == 0) { p->pos += 5; return jv_new(J_BOOL); }
    if (strncmp(p->s + p->pos, "null", 4) == 0) { p->pos += 4; return jv_new(J_NULL); }
    char *end = NULL;
    double d = strtod(p->s + p->pos, &end);
    if (end == p->s + p->pos) {
        snprintf(p->err, sizeof(p->err), "unexpected character '%c' at %zu", c, p->pos);
        return NULL;
    }
    p->pos = (size_t)(end - p->s);
    JVal *v = jv_new(J_NUM);
    v->num = d;
    return v;
}

static const JVal *jget(const JVal *obj, const char *key) {
    if (!obj || obj->type != J_OBJ) return NULL;
    for (int i = 0; i < obj->count; ++i)
        if (strcmp(obj->keys[i], key) == 0) return obj->items[i];
    return NULL;
}

static double jnum(const JVal *v, double dflt) { return (v && v->type == J_NUM) ? v->num : dflt; }
static int jbool(const JVal *v, int dflt) {
    if (!v) return dflt;
    if (v->type == J_BOOL) return v->boolean;
    if (v->type == J_NUM) return v->num != 0.0;
    return dflt;
}

/* ================================================================ 文件 */

static uint8_t *read_all(const char *path, size_t *size) {
    FILE *f = strcmp(path, "-") == 0 ? stdin : fopen(path, "rb");
    if (!f) return NULL;
    size_t cap = 1 << 16, n = 0;
    uint8_t *buf = (uint8_t *)malloc(cap + 1);
    while (buf) {
        size_t r = fread(buf + n, 1, cap - n, f);
        n += r;
        if (n < cap) break;
        cap *= 2;
        uint8_t *nb = (uint8_t *)realloc(buf, cap + 1);
        if (!nb) { free(buf); buf = NULL; break; }
        buf = nb;
    }
    if (f != stdin) fclose(f);
    if (buf) buf[n] = 0;
    *size = n;
    return buf;
}

/* ================================================================ 统计 */

typedef struct GameResult {
    uint64_t seed;
    int32_t ticks;
    uint32_t kills;
    int32_t boss_dead;
    int32_t truncated;
    int32_t gpa_hundredths;
    uint32_t boss_hits;
    uint32_t perk_picks;
    uint32_t deployed;
    DemoRunStats stats;
    /* 经济系统 v2 只读诊断（economy-v2-spec §10）：不参与对局，只在每 tick 结束后读核心访问器 */
    uint32_t uses[DEMO_PATTERN_COUNT];          /* 局末 world->ext.pattern_uses */
    uint32_t saturated[DEMO_PATTERN_COUNT];     /* 被接受时已顶格的出招次数：a>0 且 c0+⌊c0·a·u/1000⌋ ≥ max(c0, 封顶) */
    int32_t first_saturated_tick[DEMO_PATTERN_COUNT]; /* 首次顶格出招那一 tick 结束后的 w->tick；-1 = 本局未顶格 */
    int32_t final_cost_now[DEMO_PATTERN_COUNT]; /* 局末 world_pattern_cost_now */
    int32_t final_cost_base[DEMO_PATTERN_COUNT];/* 局末强化后基础费 cfg.patterns[p].cost */
    int32_t energy_max_end;                     /* 局末 world_energy_max_now */
} GameResult;

static int cmp_double(const void *a, const void *b) {
    const double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}

static double quantile(const double *sorted, int n, double q) {
    if (n <= 0) return 0.0;
    const double pos = q * (n - 1);
    const int lo = (int)floor(pos);
    const int hi = lo + 1 < n ? lo + 1 : lo;
    const double f = pos - lo;
    return sorted[lo] * (1.0 - f) + sorted[hi] * f;
}

static const char *const PATTERN_KEYS[4] = {"ring", "course", "mine", "shower"};

static void emit_dist(FILE *o, const char *name, double *vals, int n, const char *indent) {
    qsort(vals, (size_t)n, sizeof(double), cmp_double);
    double sum = 0.0;
    for (int i = 0; i < n; ++i) sum += vals[i];
    fprintf(o, "%s\"%s\": {\"mean\": %.6g, \"median\": %.6g, \"p10\": %.6g, \"p25\": %.6g, "
               "\"p75\": %.6g, \"p90\": %.6g, \"min\": %.6g, \"max\": %.6g}",
            indent, name, n ? sum / n : 0.0, quantile(vals, n, 0.5), quantile(vals, n, 0.1),
            quantile(vals, n, 0.25), quantile(vals, n, 0.75), quantile(vals, n, 0.9),
            n ? vals[0] : 0.0, n ? vals[n - 1] : 0.0);
}

static double ratio(double a, double b) { return b > 0.0 ? a / b : 0.0; }

static void emit_metrics(FILE *o, const GameResult *g, int n, const char *ind) {
    double *buf = (double *)malloc(sizeof(double) * (size_t)(n > 0 ? n : 1));
    int dead = 0, trunc = 0;
    double kills_total = 0.0, hits_total = 0.0, gpa_sum = 0.0, idle = 0.0, ticks_total = 0.0;
    double acc[4] = {0}, energy[4] = {0}, pk[4] = {0}, phits[4] = {0}, bullets[4] = {0};
    double rne[4] = {0}, rbusy[4] = {0}, rgeo[4] = {0}, rnt[4] = {0};
    for (int i = 0; i < n; ++i) {
        dead += g[i].boss_dead;
        trunc += g[i].truncated;
        kills_total += g[i].kills;
        hits_total += g[i].boss_hits;
        gpa_sum += g[i].gpa_hundredths / 100.0;
        idle += g[i].stats.energy_full_idle_ticks;
        ticks_total += g[i].ticks;
        for (int p = 0; p < 4; ++p) {
            const DemoPatternStats *ps = &g[i].stats.pattern[p];
            acc[p] += ps->accepted;
            energy[p] += ps->energy_spent;
            pk[p] += ps->kills;
            phits[p] += ps->hits;
            bullets[p] += ps->bullets;
            rne[p] += ps->rejected_no_energy;
            rbusy[p] += ps->rejected_busy;
            rgeo[p] += ps->rejected_geometry;
            rnt[p] += ps->rejected_no_target;
        }
    }
    const double acc_all = acc[0] + acc[1] + acc[2] + acc[3];
    const double energy_all = energy[0] + energy[1] + energy[2] + energy[3];
    const double mean_kills = n ? kills_total / n : 0.0;
    fprintf(o, "%s\"games\": %d,\n%s\"boss_dead\": %d,\n%s\"truncated\": %d,\n", ind, n, ind, dead, ind, trunc);
    for (int i = 0; i < n; ++i) buf[i] = g[i].ticks;
    emit_dist(o, "boss_survival_ticks", buf, n, ind);
    fprintf(o, ",\n");
    for (int i = 0; i < n; ++i) buf[i] = g[i].kills;
    emit_dist(o, "kills", buf, n, ind);
    fprintf(o, ",\n%s\"kills_total\": %.0f,\n", ind, kills_total);
    fprintf(o, "%s\"gpa_mean\": %.4f,\n", ind, n ? gpa_sum / n : 0.0);
    fprintf(o, "%s\"gpa_of_mean_kills\": %.4f,\n", ind,
            floor(430.0 * mean_kills / (mean_kills + 20.0)) / 100.0);
    fprintf(o, "%s\"boss_hits_taken_mean\": %.6g,\n", ind, n ? hits_total / n : 0.0);
    fprintf(o, "%s\"energy_spent_total\": %.0f,\n", ind, energy_all);
    fprintf(o, "%s\"kills_per_energy\": %.6g,\n", ind, ratio(kills_total, energy_all));
    fprintf(o, "%s\"energy_full_idle_ratio\": %.6g,\n", ind, ratio(idle, ticks_total));
    fprintf(o, "%s\"patterns\": {\n", ind);
    for (int p = 0; p < 4; ++p) {
        const double attempts = acc[p] + rne[p] + rbusy[p] + rgeo[p] + rnt[p];
        fprintf(o, "%s  \"%s\": {\"accepted\": %.0f, \"use_share\": %.6g, \"energy_spent\": %.0f, "
                   "\"energy_share\": %.6g, \"kills\": %.0f, \"hits\": %.0f, \"bullets\": %.0f, "
                   "\"kills_per_energy\": %.6g, \"attempts\": %.0f, "
                   "\"rejected\": {\"no_energy\": %.0f, \"busy\": %.0f, \"geometry\": %.0f, \"no_target\": %.0f}, "
                   "\"reject_rate\": {\"no_energy\": %.6g, \"busy\": %.6g, \"geometry\": %.6g, "
                   "\"no_target\": %.6g, \"total\": %.6g}}%s\n",
                ind, PATTERN_KEYS[p], acc[p], ratio(acc[p], acc_all), energy[p], ratio(energy[p], energy_all),
                pk[p], phits[p], bullets[p], ratio(pk[p], energy[p]), attempts, rne[p], rbusy[p], rgeo[p],
                rnt[p], ratio(rne[p], attempts), ratio(rbusy[p], attempts), ratio(rgeo[p], attempts),
                ratio(rnt[p], attempts), ratio(rne[p] + rbusy[p] + rgeo[p] + rnt[p], attempts),
                p < 3 ? "," : "");
    }
    fprintf(o, "%s}", ind);
    free(buf);
}

/* ================================================================ 对局 */

typedef struct Tier {
    char name[64];
    char model_path[1024];
    int has_model;
    int32_t mix;
    uint8_t *model_bytes;
    size_t model_size;
    uint32_t model_hash;
    uint32_t config_hash;
} Tier;

static uint32_t fnv1a(const uint8_t *b, size_t n) {
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < n; ++i) { h ^= b[i]; h *= 16777619u; }
    return h;
}

/* tuning 为 NULL 时走原 boss_ai_choose（与网页同路径）；否则 boss_ai_choose_ex（任务 E2 的强度预设）。 */
static void run_game(const DemoConfig *cfg, uint64_t seed, int32_t boss_kind, const BossAiTuning *tuning, World *w,
                     GameResult *r) {
    memset(r, 0, sizeof(*r));
    r->seed = seed;
    if (!world_reset(w, cfg, seed)) {
        r->ticks = -1;
        return;
    }
    BossAiState st;
    boss_ai_init(&st, seed); /* 与桥接 demo_reset_sized 相同 */
    uint32_t prev_uses[DEMO_PATTERN_COUNT];
    for (int p = 0; p < DEMO_PATTERN_COUNT; ++p) {
        prev_uses[p] = w->ext.pattern_uses[p];
        r->first_saturated_tick[p] = -1;
    }
    while (w->status == DEMO_STATUS_RUNNING && !w->truncated) {
        BossInput in;
        DemoExtInput ext;
        if (tuning != NULL) {
            boss_ai_choose_ex(w, &st, boss_kind, tuning, &in, &ext);
        } else {
            boss_ai_choose(w, &st, boss_kind, &in, &ext);
        }
        dmk_sanitize_boss_input(&in);
        if (ext.perk_choice > DEMO_PERK_OFFER_SIZE) ext.perk_choice = 0u;
        ext.reinforce_add = 0u;
        world_step_ex(w, &in, &ext, NULL);
        /* 只读诊断：本 tick 新接受的出招是否已顶格。强化选择在同 tick 出招之前生效（world.c 步骤 0），
         * 之后本 tick 不再改基础费与上限，所以 tick 结束后的 c0 与封顶就是出招时的值；
         * 实付按“+1 之前”的次数 u 计价（spec §2.4）。 */
        for (int p = 0; p < DEMO_PATTERN_COUNT; ++p) {
            const uint32_t now = w->ext.pattern_uses[p];
            for (uint32_t u = prev_uses[p]; u < now; ++u) {
                const int64_t a = w->cfg.ext.cost_escalation_permille[p];
                const int64_t c0 = w->cfg.patterns[p].cost;
                int64_t cap = world_pattern_cost_cap_now(w);
                if (cap < c0) cap = c0;
                if (a > 0 && c0 + (c0 * a * (int64_t)u) / 1000 >= cap) {
                    r->saturated[p]++;
                    if (r->first_saturated_tick[p] < 0) r->first_saturated_tick[p] = w->tick;
                }
            }
            prev_uses[p] = now;
        }
    }
    for (int p = 0; p < DEMO_PATTERN_COUNT; ++p) {
        r->uses[p] = w->ext.pattern_uses[p];
        r->final_cost_now[p] = world_pattern_cost_now(w, (DemoPattern)p);
        r->final_cost_base[p] = w->cfg.patterns[p].cost;
    }
    r->energy_max_end = world_energy_max_now(w);
    r->ticks = w->tick;
    r->kills = w->students_defeated;
    r->boss_dead = w->status == DEMO_STATUS_BOSS_LOSE;
    r->truncated = w->status == DEMO_STATUS_RUNNING && w->truncated;
    r->gpa_hundredths = world_gpa_for_kills(&w->cfg, w->students_defeated);
    r->boss_hits = w->boss_hits_taken;
    r->perk_picks = (uint32_t)w->ext.perk_picks;
    r->deployed = w->students_deployed;
    r->stats = w->ext.stats;
}

static int add_param(DemoConfig *cfg, const char *key, double value, char *err, size_t cap) {
    const int32_t idx = demo_param_find(key);
    if (idx < 0) {
        snprintf(err, cap, "unknown param key: %s", key);
        return 0;
    }
    if (!demo_param_set(cfg, (uint32_t)idx, (float)value)) {
        snprintf(err, cap, "param rejected: %s = %g", key, value);
        return 0;
    }
    return 1;
}

static int apply_params(DemoConfig *cfg, const JVal *params, char *err, size_t cap) {
    if (!params || params->type == J_NULL) return 1;
    if (params->type == J_OBJ) {
        for (int i = 0; i < params->count; ++i) {
            if (params->items[i]->type != J_NUM) {
                snprintf(err, cap, "param %s must be a number", params->keys[i]);
                return 0;
            }
            if (!add_param(cfg, params->keys[i], params->items[i]->num, err, cap)) return 0;
        }
        return 1;
    }
    if (params->type == J_ARR) {
        for (int i = 0; i < params->count; ++i) {
            const JVal *pair = params->items[i];
            if (pair->type != J_ARR || pair->count != 2 || pair->items[1]->type != J_NUM) {
                snprintf(err, cap, "params[%d] must be [key, number]", i);
                return 0;
            }
            const JVal *k = pair->items[0];
            if (k->type == J_STR) {
                if (!add_param(cfg, k->str, pair->items[1]->num, err, cap)) return 0;
            } else if (k->type == J_NUM) {
                const DemoParamInfo *info = demo_param_info((uint32_t)k->num);
                if (k->num < 0 || !info) {
                    snprintf(err, cap, "params[%d]: bad index", i);
                    return 0;
                }
                if (!add_param(cfg, info->key, pair->items[1]->num, err, cap)) return 0;
            } else {
                snprintf(err, cap, "params[%d]: key must be string or index", i);
                return 0;
            }
        }
        return 1;
    }
    snprintf(err, cap, "params must be an object or an array of pairs");
    return 0;
}

static void json_str(FILE *o, const char *s) {
    fputc('"', o);
    for (; *s; ++s) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') fprintf(o, "\\%c", c);
        else if (c < 0x20) fprintf(o, "\\u%04x", c);
        else fputc(c, o);
    }
    fputc('"', o);
}

static int fail(const char *msg) {
    fprintf(stderr, "danmaku_eval: %s\n", msg);
    return 2;
}

int main(int argc, char **argv) {
    const char *in_path = NULL, *out_path = NULL;
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "-o") == 0 && i + 1 < argc) out_path = argv[++i];
        else if (!in_path) in_path = argv[i];
        else return fail("usage: danmaku_eval <input.json|-> [-o output.json]");
    }
    if (!in_path) return fail("usage: danmaku_eval <input.json|-> [-o output.json]");
    size_t in_size = 0;
    uint8_t *text = read_all(in_path, &in_size);
    if (!text) return fail("cannot read input");
    JParser jp;
    memset(&jp, 0, sizeof(jp));
    jp.s = (const char *)text;
    jp.len = in_size;
    if (in_size >= 3 && text[0] == 0xEF && text[1] == 0xBB && text[2] == 0xBF) jp.pos = 3; /* BOM */
    JVal *root = jp_value(&jp, 0);
    if (!root || root->type != J_OBJ) {
        char msg[256];
        snprintf(msg, sizeof(msg), "invalid JSON input: %s", jp.err[0] ? jp.err : "root must be an object");
        return fail(msg);
    }

    char err[256] = {0};
    /* ---- 通用设置 */
    const int max_ticks = (int)jnum(jget(root, "max_ticks"), 36000);
    const int perks = jbool(jget(root, "perks"), 1);
    const int students = (int)jnum(jget(root, "students"), 3);
    const int threads = (int)jnum(jget(root, "threads"), 0);
    float field_w = 960.0f, field_h = 720.0f;
    const JVal *field = jget(root, "field");
    if (field && field->type == J_ARR && field->count == 2) {
        field_w = (float)jnum(field->items[0], 960);
        field_h = (float)jnum(field->items[1], 720);
    }
    if (max_ticks < 1) return fail("max_ticks must be > 0");
    if (students < 1 || students > (int)DEMO_MAX_STUDENTS) return fail("students must be 1..8");

    /* ---- 种子 */
    const JVal *seeds_v = jget(root, "seeds");
    if (!seeds_v || seeds_v->type != J_ARR || seeds_v->count < 1) return fail("seeds must be a non-empty array");
    const int n_seeds = seeds_v->count;
    uint64_t *seeds = (uint64_t *)malloc(sizeof(uint64_t) * (size_t)n_seeds);
    for (int i = 0; i < n_seeds; ++i) {
        if (seeds_v->items[i]->type != J_NUM || seeds_v->items[i]->num < 0) return fail("seeds must be non-negative numbers");
        seeds[i] = (uint64_t)seeds_v->items[i]->num;
    }

    /* ---- Boss */
    int32_t boss_kind = BOSS_AI_KIND_SCRIPT;
    uint32_t boss_hash = 0u;
    char boss_model_path[1024] = {0};
    const JVal *boss = jget(root, "boss");
    if (boss && boss->type == J_OBJ) {
        const JVal *kind = jget(boss, "kind");
        if (kind && kind->type == J_STR && strcmp(kind->str, "model") == 0) {
            const JVal *mp = jget(boss, "model");
            if (!mp || mp->type != J_STR) return fail("boss.kind == model requires boss.model (file path)");
            snprintf(boss_model_path, sizeof(boss_model_path), "%s", mp->str);
            size_t bsz = 0;
            uint8_t *bb = read_all(mp->str, &bsz);
            if (!bb) return fail("cannot read boss model file");
            if (!ai_model_load(AI_MODEL_SLOT_BOSS, bb, (uint32_t)bsz)) return fail("boss model rejected by ai_model_load");
            boss_hash = ai_model_hash(AI_MODEL_SLOT_BOSS);
            free(bb);
            boss_kind = BOSS_AI_KIND_NN;
        } else if (kind && !(kind->type == J_STR && strcmp(kind->str, "script") == 0)) {
            return fail("boss.kind must be \"script\" or \"model\"");
        }
    }
    /* 任务 E2：脚本 Boss 的强度预设与逐项覆盖（boss.preset：名称或 id；boss.tuning：{字段: 值}，在预设之上覆盖）。
     * 只作用于脚本决策（kind script，或 model 回退脚本时）。默认 = 原脚本，走 boss_ai_choose。 */
    BossAiTuning boss_tuning;
    boss_ai_tuning_default(&boss_tuning);
    char boss_preset_name[32] = "script";
    if (boss && boss->type == J_OBJ) {
        const JVal *pr = jget(boss, "preset");
        if (pr && pr->type != J_NULL) {
            int32_t id = -1;
            if (pr->type == J_NUM) {
                id = (int32_t)pr->num;
            } else if (pr->type == J_STR) {
                for (int32_t k = 0; k < BOSS_AI_PRESET_COUNT; ++k) {
                    if (strcmp(pr->str, boss_ai_tuning_preset_name(k)) == 0) id = k;
                }
            }
            if (!boss_ai_tuning_preset(id, &boss_tuning)) {
                return fail("boss.preset must be script/skilled/casual/novice or 0..3");
            }
            snprintf(boss_preset_name, sizeof(boss_preset_name), "%s", boss_ai_tuning_preset_name(id));
        }
        const JVal *tu = jget(boss, "tuning");
        if (tu && tu->type == J_OBJ) {
            for (int i = 0; i < tu->count; ++i) {
                const char *k = tu->keys[i];
                if (tu->items[i]->type != J_NUM) return fail("boss.tuning values must be numbers");
                const double v = tu->items[i]->num;
                if (strcmp(k, "dodge_prob") == 0) boss_tuning.dodge_prob = (float)v;
                else if (strcmp(k, "reaction_decisions") == 0) {
                    /* 先在 double 上夹紧再转整数（越界 double→int 是未定义行为；上限即 BOSS_AI_MAX_REACTION） */
                    boss_tuning.reaction_decisions = !(v > 0.0) ? 0 : (v > (double)BOSS_AI_MAX_REACTION ? BOSS_AI_MAX_REACTION : (int32_t)v);
                }
                else if (strcmp(k, "aim_noise_deg") == 0) boss_tuning.aim_noise_deg = (float)v;
                else if (strcmp(k, "move_noise") == 0) boss_tuning.move_noise = (float)v;
                else if (strcmp(k, "attack_rate") == 0) boss_tuning.attack_rate = (float)v;
                else return fail("boss.tuning: unknown field (dodge_prob/reaction_decisions/aim_noise_deg/move_noise/attack_rate)");
            }
            if (tu->count > 0) snprintf(boss_preset_name, sizeof(boss_preset_name), "custom");
        } else if (tu && tu->type != J_NULL) {
            return fail("boss.tuning must be an object");
        }
    }
    const BossAiTuning *boss_tuning_ptr = boss_ai_tuning_is_default(&boss_tuning) ? NULL : &boss_tuning;

    /* ---- 档位 */
    const JVal *tiers_v = jget(root, "student_tiers");
    if (!tiers_v) tiers_v = jget(root, "tiers");
    int n_tiers = (tiers_v && tiers_v->type == J_ARR) ? tiers_v->count : 0;
    Tier *tiers = (Tier *)calloc((size_t)(n_tiers > 0 ? n_tiers : 1), sizeof(Tier));
    if (n_tiers == 0) {
        n_tiers = 1;
        snprintf(tiers[0].name, sizeof(tiers[0].name), "script");
    }
    for (int t = 0; t < (tiers_v && tiers_v->type == J_ARR ? tiers_v->count : 0); ++t) {
        const JVal *tv = tiers_v->items[t];
        if (tv->type != J_OBJ) return fail("student_tiers items must be objects");
        const JVal *nm = jget(tv, "name");
        snprintf(tiers[t].name, sizeof(tiers[t].name), "%s", (nm && nm->type == J_STR) ? nm->str : "tier");
        const JVal *mp = jget(tv, "model");
        tiers[t].mix = (int32_t)jnum(jget(tv, "mix"), 1000);
        if (tiers[t].mix < 0 || tiers[t].mix > 1000) return fail("tier mix must be 0..1000");
        if (mp && mp->type == J_STR) {
            tiers[t].has_model = 1;
            snprintf(tiers[t].model_path, sizeof(tiers[t].model_path), "%s", mp->str);
            tiers[t].model_bytes = read_all(mp->str, &tiers[t].model_size);
            if (!tiers[t].model_bytes) return fail("cannot read student model file");
            tiers[t].model_hash = fnv1a(tiers[t].model_bytes, tiers[t].model_size);
        }
    }

    /* ---- 每档位配置（§3.2 顺序：默认 -> 开关 -> 参数 -> mix -> 缩放） */
    DemoConfig *cfgs = (DemoConfig *)calloc((size_t)n_tiers, sizeof(DemoConfig));
    for (int t = 0; t < n_tiers; ++t) {
        DemoConfig *c = &cfgs[t];
        demo_config_init(c);
        c->student_count = (uint32_t)students;
        c->ext.perks_enabled = perks ? 1 : 0;
        c->ext.student_policy = tiers[t].has_model ? (int32_t)DEMO_STUDENT_POLICY_NN
                                                   : (int32_t)DEMO_STUDENT_POLICY_SCRIPT;
        const JVal *pv = jget(root, "patch_version");
        if (pv && pv->type == J_NUM && pv->num >= 7) c->version = (uint32_t)pv->num;
        if (!apply_params(c, jget(root, "params"), err, sizeof(err))) return fail(err);
        if (tiers[t].has_model &&
            !add_param(c, "student.nn_mix_permille", tiers[t].mix, err, sizeof(err))) return fail(err);
        if (!demo_config_set_field_size(c, field_w, field_h)) return fail("field size rejected");
        c->max_ticks = max_ticks;
        tiers[t].config_hash = demo_config_hash(c); /* 不含 max_ticks（不在哈希内） */
    }

    /* ---- 运行 */
    const int total = n_tiers * n_seeds;
    GameResult *results = (GameResult *)calloc((size_t)total, sizeof(GameResult));
#ifdef _OPENMP
    const int nthreads = threads > 0 ? threads : omp_get_max_threads();
#else
    const int nthreads = 1;
#endif
    World *worlds = (World *)malloc(sizeof(World) * (size_t)nthreads);
    if (!results || !worlds || !cfgs) return fail("out of memory");
    for (int t = 0; t < n_tiers; ++t) {
        if (tiers[t].has_model) {
            if (!ai_model_load(AI_MODEL_SLOT_STUDENT, tiers[t].model_bytes, (uint32_t)tiers[t].model_size)) {
                snprintf(err, sizeof(err), "student model of tier %s rejected by ai_model_load", tiers[t].name);
                return fail(err);
            }
        } else {
            ai_model_clear(AI_MODEL_SLOT_STUDENT);
        }
#pragma omp parallel for schedule(dynamic, 1) num_threads(nthreads)
        for (int s = 0; s < n_seeds; ++s) {
#ifdef _OPENMP
            World *w = &worlds[omp_get_thread_num()];
#else
            World *w = &worlds[0];
#endif
            run_game(&cfgs[t], seeds[s], boss_kind, boss_tuning_ptr, w, &results[t * n_seeds + s]);
        }
    }
    for (int i = 0; i < total; ++i) {
        if (results[i].ticks < 0) return fail("world_reset failed");
    }

    /* ---- 输出 */
    FILE *o = out_path ? fopen(out_path, "wb") : stdout;
    if (!o) return fail("cannot open output");
    fprintf(o, "{\n  \"version\": 1,\n");
    fprintf(o, "  \"data_source\": \"AI virtual players (script/model vs script/model), not human data\",\n");
    fprintf(o, "  \"setup\": {\"max_ticks\": %d, \"perks\": %s, \"students\": %d, \"field\": [%g, %g], "
               "\"seeds\": %d, \"threads\": %d, \"boss_kind\": \"%s\", \"boss_model_hash\": %u, \"boss_model\": ",
            max_ticks, perks ? "true" : "false", students, (double)field_w, (double)field_h, n_seeds, nthreads,
            boss_kind == BOSS_AI_KIND_NN ? "model" : "script", boss_hash);
    json_str(o, boss_model_path);
    fprintf(o, ", \"boss_preset\": ");
    json_str(o, boss_preset_name);
    fprintf(o, ", \"boss_tuning\": {\"dodge_prob\": %.6g, \"reaction_decisions\": %d, \"aim_noise_deg\": %.6g, "
               "\"move_noise\": %.6g, \"attack_rate\": %.6g}",
            (double)boss_tuning.dodge_prob, (int)boss_tuning.reaction_decisions, (double)boss_tuning.aim_noise_deg,
            (double)boss_tuning.move_noise, (double)boss_tuning.attack_rate);
    fprintf(o, ", \"feature_version\": %u},\n", (unsigned)AI_FEATURE_VERSION);
    fprintf(o, "  \"overall\": {\n");
    emit_metrics(o, results, total, "    ");
    fprintf(o, "\n  },\n  \"tiers\": [\n");
    for (int t = 0; t < n_tiers; ++t) {
        fprintf(o, "    {\n      \"name\": ");
        json_str(o, tiers[t].name);
        fprintf(o, ",\n      \"student_policy\": \"%s\",\n      \"student_model_hash\": %u,\n"
                   "      \"mix_permille\": %d,\n      \"config_hash\": %u,\n      \"student_model\": ",
                tiers[t].has_model ? "nn" : "script", tiers[t].model_hash, tiers[t].has_model ? tiers[t].mix : 0,
                tiers[t].config_hash);
        json_str(o, tiers[t].model_path);
        fprintf(o, ",\n      \"metrics\": {\n");
        emit_metrics(o, &results[t * n_seeds], n_seeds, "        ");
        fprintf(o, "\n      },\n      \"games\": [\n");
        for (int s = 0; s < n_seeds; ++s) {
            const GameResult *g = &results[t * n_seeds + s];
            /* 逐局四招明细（经济系统 v2 P0 评估器需要逐局能量与按原因拒绝；只是输出追加，不改对局逻辑） */
            fprintf(o, "        {\"seed\": %llu, \"ticks\": %d, \"kills\": %u, \"boss_dead\": %s, "
                       "\"truncated\": %s, \"gpa\": %.2f, \"boss_hits_taken\": %u, \"perk_picks\": %u, "
                       "\"deployed\": %u, \"accepted\": [%u, %u, %u, %u], "
                       "\"energy\": [%u, %u, %u, %u], "
                       "\"rejected\": {\"no_energy\": [%u, %u, %u, %u], \"busy\": [%u, %u, %u, %u], "
                       "\"geometry\": [%u, %u, %u, %u], \"no_target\": [%u, %u, %u, %u]}, "
                       "\"uses\": [%u, %u, %u, %u], \"saturated\": [%u, %u, %u, %u], "
                       "\"first_saturated_tick\": [%d, %d, %d, %d], \"final_cost_now\": [%d, %d, %d, %d], "
                       "\"final_cost_base\": [%d, %d, %d, %d], \"energy_max_end\": %d}%s\n",
                    (unsigned long long)g->seed, g->ticks, g->kills, g->boss_dead ? "true" : "false",
                    g->truncated ? "true" : "false", g->gpa_hundredths / 100.0, g->boss_hits, g->perk_picks,
                    g->deployed, g->stats.pattern[0].accepted, g->stats.pattern[1].accepted,
                    g->stats.pattern[2].accepted, g->stats.pattern[3].accepted,
                    g->stats.pattern[0].energy_spent, g->stats.pattern[1].energy_spent,
                    g->stats.pattern[2].energy_spent, g->stats.pattern[3].energy_spent,
                    g->stats.pattern[0].rejected_no_energy, g->stats.pattern[1].rejected_no_energy,
                    g->stats.pattern[2].rejected_no_energy, g->stats.pattern[3].rejected_no_energy,
                    g->stats.pattern[0].rejected_busy, g->stats.pattern[1].rejected_busy,
                    g->stats.pattern[2].rejected_busy, g->stats.pattern[3].rejected_busy,
                    g->stats.pattern[0].rejected_geometry, g->stats.pattern[1].rejected_geometry,
                    g->stats.pattern[2].rejected_geometry, g->stats.pattern[3].rejected_geometry,
                    g->stats.pattern[0].rejected_no_target, g->stats.pattern[1].rejected_no_target,
                    g->stats.pattern[2].rejected_no_target, g->stats.pattern[3].rejected_no_target,
                    g->uses[0], g->uses[1], g->uses[2], g->uses[3],
                    g->saturated[0], g->saturated[1], g->saturated[2], g->saturated[3],
                    g->first_saturated_tick[0], g->first_saturated_tick[1], g->first_saturated_tick[2],
                    g->first_saturated_tick[3],
                    g->final_cost_now[0], g->final_cost_now[1], g->final_cost_now[2], g->final_cost_now[3],
                    g->final_cost_base[0], g->final_cost_base[1], g->final_cost_base[2], g->final_cost_base[3],
                    g->energy_max_end,
                    s + 1 < n_seeds ? "," : "");
        }
        fprintf(o, "      ]\n    }%s\n", t + 1 < n_tiers ? "," : "");
    }
    fprintf(o, "  ]\n}\n");
    if (o != stdout) fclose(o);
    return 0;
}
