#define _GNU_SOURCE
#define NAPI_VERSION 8
#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if !defined(_WIN32)
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#endif

#if defined(__linux__)
#include <linux/io_uring.h>
#include <sys/eventfd.h>
#endif

#define LZ4_HASH_BITS 12
#define LZ4_HASH_SIZE (1u << LZ4_HASH_BITS)
#define LZ4_HASH_MASK (LZ4_HASH_SIZE - 1u)
#define LZ4_HASH_MULT 2654435761u

#define TP3_STREAM_DICT_WINDOW 65536u
#define TP3_STREAM_DECODER_CAP (2u * TP3_STREAM_DICT_WINDOW)
#define TP3_LZ4_MAX_BYTES 262144u
#define TP3_STREAM_ENC_MAX_CAP (TP3_STREAM_DICT_WINDOW + TP3_LZ4_MAX_BYTES)
#define TP_MAX_FRAME_BYTES (32u * 1024u * 1024u)

static inline uint32_t read_u32_le(const uint8_t *p) {
    uint32_t v;
    memcpy(&v, p, 4);
    return v;
}

static inline uint64_t read_u64_ne(const uint8_t *p) {
    uint64_t v;
    memcpy(&v, p, 8);
    return v;
}

static inline uint32_t lz4_hash4(const uint8_t *p) {
    return (read_u32_le(p) * LZ4_HASH_MULT) >> (32 - LZ4_HASH_BITS);
}

static inline size_t lz4_match_len(const uint8_t *a, const uint8_t *b, size_t limit) {
    size_t n = 0;
    while (n + 8 <= limit) {
        uint64_t diff = read_u64_ne(a + n) ^ read_u64_ne(b + n);
        if (diff != 0) {
#if defined(__BYTE_ORDER__) && (__BYTE_ORDER__ == __ORDER_BIG_ENDIAN__)
            return n + (size_t)(__builtin_clzll(diff) >> 3);
#else
            return n + (size_t)(__builtin_ctzll(diff) >> 3);
#endif
        }
        n += 8;
    }
    while (n < limit && a[n] == b[n]) {
        n++;
    }
    return n;
}

static inline void lz4_copy_match(uint8_t *out, size_t op, size_t offset, size_t match_len) {
    if (offset >= match_len) {
        memcpy(out + op, out + (op - offset), match_len);
    } else if (offset == 1) {
        memset(out + op, out[op - 1], match_len);
    } else {
        size_t copied = offset;
        memcpy(out + op, out + (op - offset), offset);
        while (copied < match_len) {
            size_t chunk = (match_len - copied < copied) ? (match_len - copied) : copied;
            memcpy(out + op + copied, out + op, chunk);
            copied += chunk;
        }
    }
}

static int get_mut_bytes_view(napi_env env, napi_value val, uint8_t **out_ptr, size_t *out_len) {
    bool is_buf = false;
    if (napi_is_buffer(env, val, &is_buf) == napi_ok && is_buf) {
        void *data = NULL;
        size_t len = 0;
        if (napi_get_buffer_info(env, val, &data, &len) != napi_ok) return 0;
        *out_ptr = (uint8_t *)data;
        *out_len = len;
        return 1;
    }
    bool is_ta = false;
    if (napi_is_typedarray(env, val, &is_ta) == napi_ok && is_ta) {
        napi_typedarray_type type;
        size_t len = 0;
        void *data = NULL;
        if (napi_get_typedarray_info(env, val, &type, &len, &data, NULL, NULL) != napi_ok) {
            return 0;
        }
        if (type != napi_uint8_array && type != napi_uint8_clamped_array) {
            return 0;
        }
        *out_ptr = (uint8_t *)data;
        *out_len = len;
        return 1;
    }
    return 0;
}

static int get_bytes_view(napi_env env, napi_value val, const uint8_t **out_ptr, size_t *out_len) {
    uint8_t *mut_ptr = NULL;
    if (!get_mut_bytes_view(env, val, &mut_ptr, out_len)) return 0;
    *out_ptr = mut_ptr;
    return 1;
}

/* Thread-local scratch for stateless block compress (avoids per-call malloc) */
static uint32_t g_block_hash[LZ4_HASH_SIZE];
static uint32_t g_block_gen = 0;
static uint8_t *g_scratch_out = NULL;
static size_t g_scratch_cap = 0;

static uint8_t *ensure_scratch(size_t needed) {
    if (needed <= g_scratch_cap) return g_scratch_out;
    size_t next = g_scratch_cap ? g_scratch_cap : 65536u;
    while (next < needed) next *= 2u;
    uint8_t *grown = (uint8_t *)realloc(g_scratch_out, next);
    if (!grown) return NULL;
    g_scratch_out = grown;
    g_scratch_cap = next;
    return g_scratch_out;
}

static size_t lz4_compress_range(
    const uint8_t *win,
    size_t start,
    size_t end,
    uint32_t *hash_table,
    int use_gen,
    uint32_t gen_mask,
    uint8_t *out
) {
    size_t src_len = end - start;
    size_t ip = start;
    size_t anchor = start;
    size_t op = 0;

    if (src_len >= 13) {
        size_t mflimit = end - 12;
        size_t matchlimit = end - 5;

        while (ip < mflimit) {
            uint32_t h = lz4_hash4(win + ip);
            uint32_t entry = hash_table[h];
            size_t ref = 0;
            int has_ref = 0;

            if (use_gen) {
                hash_table[h] = gen_mask | (uint32_t)ip;
                if ((entry & 0xfffc0000u) == gen_mask) {
                    ref = (size_t)(entry & 0x3ffffu);
                    has_ref = 1;
                }
            } else {
                hash_table[h] = (uint32_t)(ip + 1u);
                if (entry != 0) {
                    ref = (size_t)(entry - 1u);
                    has_ref = 1;
                }
            }

            if (has_ref &&
                ref < ip &&
                (ip - ref) <= 65535u &&
                read_u32_le(win + ref) == read_u32_le(win + ip)) {
                size_t m_len = 4u + lz4_match_len(
                    win + ref + 4u,
                    win + ip + 4u,
                    matchlimit - (ip + 4u)
                );
                size_t lit_len = ip - anchor;
                size_t offset = ip - ref;
                size_t token_pos = op++;
                uint8_t tok = (uint8_t)((lit_len >= 15u ? 15u : lit_len) << 4);
                if (lit_len >= 15u) {
                    size_t rem = lit_len - 15u;
                    while (rem >= 255u) {
                        out[op++] = 255u;
                        rem -= 255u;
                    }
                    out[op++] = (uint8_t)rem;
                }
                if (lit_len > 0) {
                    memcpy(out + op, win + anchor, lit_len);
                    op += lit_len;
                }
                out[op++] = (uint8_t)(offset & 0xffu);
                out[op++] = (uint8_t)((offset >> 8) & 0xffu);
                size_t ml = m_len - 4u;
                tok |= (uint8_t)(ml >= 15u ? 15u : ml);
                out[token_pos] = tok;
                if (ml >= 15u) {
                    size_t rem = ml - 15u;
                    while (rem >= 255u) {
                        out[op++] = 255u;
                        rem -= 255u;
                    }
                    out[op++] = (uint8_t)rem;
                }
                ip += m_len;
                anchor = ip;
            } else {
                ip += 1u + ((ip - anchor) >> 6);
            }
        }
    }

    size_t lit_len = end - anchor;
    out[op++] = (uint8_t)((lit_len >= 15u ? 15u : lit_len) << 4);
    if (lit_len >= 15u) {
        size_t rem = lit_len - 15u;
        while (rem >= 255u) {
            out[op++] = 255u;
            rem -= 255u;
        }
        out[op++] = (uint8_t)rem;
    }
    if (lit_len > 0) {
        memcpy(out + op, win + anchor, lit_len);
        op += lit_len;
    }
    return op;
}

static napi_value fn_lz4_compress_block(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, NULL, "lz4CompressBlock(src) expects 1 argument");
        return NULL;
    }
    const uint8_t *src = NULL;
    size_t src_len = 0;
    if (!get_bytes_view(env, args[0], &src, &src_len)) {
        napi_throw_type_error(env, NULL, "src must be a Uint8Array or Buffer");
        return NULL;
    }
    size_t max_out = src_len + (src_len >> 8) + 16u;
    uint8_t *scratch = ensure_scratch(max_out);
    if (!scratch) {
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }

    int use_gen = (src_len <= 0x3ffffu);
    uint32_t gen_mask = 0;
    if (use_gen) {
        g_block_gen = (g_block_gen + 1u) & 0x3fffu;
        if (g_block_gen == 0) {
            memset(g_block_hash, 0, sizeof(g_block_hash));
            g_block_gen = 1u;
        }
        gen_mask = g_block_gen << 18;
    } else {
        memset(g_block_hash, 0, sizeof(g_block_hash));
    }

    size_t out_len = lz4_compress_range(src, 0, src_len, g_block_hash, use_gen, gen_mask, scratch);
    napi_value result = NULL;
    if (napi_create_buffer_copy(env, out_len, scratch, NULL, &result) != napi_ok) {
        return NULL;
    }
    return result;
}

static napi_value fn_lz4_compress_block_into(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "lz4CompressBlockInto(src, dst) expects 2 arguments");
        return NULL;
    }
    const uint8_t *src = NULL;
    size_t src_len = 0;
    uint8_t *dst = NULL;
    size_t dst_cap = 0;
    if (!get_bytes_view(env, args[0], &src, &src_len) ||
        !get_mut_bytes_view(env, args[1], &dst, &dst_cap)) {
        napi_throw_type_error(env, NULL, "src and dst must be Uint8Array or Buffer");
        return NULL;
    }
    size_t max_out = src_len + (src_len >> 8) + 16u;
    if (dst_cap < max_out) {
        napi_value neg = NULL;
        napi_create_int32(env, -1, &neg);
        return neg;
    }

    int use_gen = (src_len <= 0x3ffffu);
    uint32_t gen_mask = 0;
    if (use_gen) {
        g_block_gen = (g_block_gen + 1u) & 0x3fffu;
        if (g_block_gen == 0) {
            memset(g_block_hash, 0, sizeof(g_block_hash));
            g_block_gen = 1u;
        }
        gen_mask = g_block_gen << 18;
    } else {
        memset(g_block_hash, 0, sizeof(g_block_hash));
    }

    size_t out_len = lz4_compress_range(src, 0, src_len, g_block_hash, use_gen, gen_mask, dst);
    napi_value result = NULL;
    napi_create_uint32(env, (uint32_t)out_len, &result);
    return result;
}

static napi_value fn_lz4_decompress_block(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "lz4DecompressBlock(src, expectedLen) expects 2 arguments");
        return NULL;
    }
    const uint8_t *src = NULL;
    size_t src_len = 0;
    uint32_t expected_u32 = 0;
    if (!get_bytes_view(env, args[0], &src, &src_len) ||
        napi_get_value_uint32(env, args[1], &expected_u32) != napi_ok) {
        napi_throw_type_error(env, NULL, "Invalid arguments to lz4DecompressBlock");
        return NULL;
    }
    size_t expected_len = (size_t)expected_u32;
    if (expected_len > TP_MAX_FRAME_BYTES) {
        napi_throw_range_error(env, NULL, "Decompressed LZ4 frame exceeds limit");
        return NULL;
    }

    void *out_ptr = NULL;
    napi_value out_buf = NULL;
    if (napi_create_buffer(env, expected_len, &out_ptr, &out_buf) != napi_ok) {
        return NULL;
    }
    uint8_t *out = (uint8_t *)out_ptr;
    size_t ip = 0;
    size_t op = 0;

    while (ip < src_len) {
        uint8_t token = src[ip++];
        size_t lit_len = (size_t)(token >> 4);
        if (lit_len == 15u) {
            uint8_t b;
            do {
                if (ip >= src_len) {
                    napi_throw_error(env, NULL, "Truncated LZ4 literal len");
                    return NULL;
                }
                b = src[ip++];
                lit_len += (size_t)b;
            } while (b == 255u);
        }
        if (lit_len > src_len - ip || lit_len > expected_len - op) {
            napi_throw_error(env, NULL, "Invalid LZ4 literal bounds");
            return NULL;
        }
        if (lit_len > 0) {
            memcpy(out + op, src + ip, lit_len);
            ip += lit_len;
            op += lit_len;
        }
        if (ip >= src_len) break;
        if (src_len - ip < 2u) {
            napi_throw_error(env, NULL, "Truncated LZ4 offset");
            return NULL;
        }
        size_t offset = (size_t)src[ip] | ((size_t)src[ip + 1] << 8);
        ip += 2u;
        if (offset == 0 || offset > op) {
            napi_throw_error(env, NULL, "Invalid LZ4 offset");
            return NULL;
        }
        size_t match_len = (size_t)(token & 0x0fu) + 4u;
        if ((token & 0x0fu) == 15u) {
            uint8_t b;
            do {
                if (ip >= src_len) {
                    napi_throw_error(env, NULL, "Truncated LZ4 match len");
                    return NULL;
                }
                b = src[ip++];
                match_len += (size_t)b;
            } while (b == 255u);
        }
        if (match_len > expected_len - op) {
            napi_throw_error(env, NULL, "LZ4 output overflow");
            return NULL;
        }
        lz4_copy_match(out, op, offset, match_len);
        op += match_len;
    }

    if (op != expected_len) {
        napi_throw_error(env, NULL, "LZ4 decompressed length mismatch");
        return NULL;
    }
    return out_buf;
}

/* -------------------------------------------------------------------------
 * Per-connection rolling 64 KiB LZ4 Stream Encoder
 * ------------------------------------------------------------------------- */

typedef struct {
    uint8_t *win;
    size_t win_cap;
    size_t win_pos;
    uint32_t hash[LZ4_HASH_SIZE];
} Tp3StreamEncoder;

static void stream_enc_finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    Tp3StreamEncoder *enc = (Tp3StreamEncoder *)data;
    if (enc) {
        free(enc->win);
        free(enc);
    }
}

static void stream_enc_seed(Tp3StreamEncoder *enc, size_t from, size_t to, size_t stride) {
    if (to < 4u) return;
    size_t limit = to - 4u;
    for (size_t p = from; p <= limit; p += stride) {
        enc->hash[lz4_hash4(enc->win + p)] = (uint32_t)(p + 1u);
    }
}

static int stream_enc_ensure(Tp3StreamEncoder *enc, size_t src_len) {
    size_t needed = enc->win_pos + src_len;
    if (needed <= enc->win_cap) return 1;
    if (needed <= TP3_STREAM_ENC_MAX_CAP && enc->win_cap < TP3_STREAM_ENC_MAX_CAP) {
        size_t next = enc->win_cap;
        while (next < needed && next < TP3_STREAM_ENC_MAX_CAP) next *= 2u;
        if (next > TP3_STREAM_ENC_MAX_CAP) next = TP3_STREAM_ENC_MAX_CAP;
        uint8_t *grown = (uint8_t *)realloc(enc->win, next);
        if (!grown) return 0;
        enc->win = grown;
        enc->win_cap = next;
        return 1;
    }
    size_t keep = enc->win_pos < TP3_STREAM_DICT_WINDOW ? enc->win_pos : TP3_STREAM_DICT_WINDOW;
    if (keep > 0) {
        memmove(enc->win, enc->win + (enc->win_pos - keep), keep);
    }
    enc->win_pos = keep;
    memset(enc->hash, 0, sizeof(enc->hash));
    size_t seed_from = keep > 8192u ? (keep - 8192u) : 0u;
    stream_enc_seed(enc, seed_from, keep, 2u);
    return (enc->win_pos + src_len <= enc->win_cap);
}

static napi_value fn_create_stream_encoder(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, NULL, "createLz4StreamEncoder(dict) expects 1 argument");
        return NULL;
    }
    const uint8_t *dict = NULL;
    size_t dict_len = 0;
    if (!get_bytes_view(env, args[0], &dict, &dict_len) || dict_len > TP3_STREAM_DICT_WINDOW) {
        napi_throw_type_error(env, NULL, "Invalid static dict");
        return NULL;
    }
    Tp3StreamEncoder *enc = (Tp3StreamEncoder *)calloc(1, sizeof(Tp3StreamEncoder));
    if (!enc) {
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }
    enc->win_cap = 32768u;
    if (enc->win_cap < dict_len + 16384u) enc->win_cap = TP3_STREAM_ENC_MAX_CAP;
    enc->win = (uint8_t *)malloc(enc->win_cap);
    if (!enc->win) {
        free(enc);
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }
    if (dict_len > 0) {
        memcpy(enc->win, dict, dict_len);
        enc->win_pos = dict_len;
        stream_enc_seed(enc, 0, dict_len, 1u);
    }
    napi_value ext = NULL;
    if (napi_create_external(env, enc, stream_enc_finalize, NULL, &ext) != napi_ok) {
        stream_enc_finalize(env, enc, NULL);
        return NULL;
    }
    return ext;
}

static napi_value fn_stream_record_uncompressed(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "streamRecordUncompressed(handle, src, start?, len?)");
        return NULL;
    }
    void *ext = NULL;
    const uint8_t *src = NULL;
    size_t total_len = 0;
    if (napi_get_value_external(env, args[0], &ext) != napi_ok || !ext ||
        !get_bytes_view(env, args[1], &src, &total_len)) {
        napi_throw_type_error(env, NULL, "Invalid arguments to streamRecordUncompressed");
        return NULL;
    }
    uint32_t start_u32 = 0;
    uint32_t len_u32 = (uint32_t)total_len;
    if (argc >= 3 && napi_get_value_uint32(env, args[2], &start_u32) != napi_ok) return NULL;
    if (argc >= 4 && napi_get_value_uint32(env, args[3], &len_u32) != napi_ok) return NULL;
    size_t start = (size_t)start_u32;
    size_t len = (size_t)len_u32;
    if (len == 0 || len > TP3_LZ4_MAX_BYTES || start > total_len || len > total_len - start) {
        return NULL;
    }
    Tp3StreamEncoder *enc = (Tp3StreamEncoder *)ext;
    if (!stream_enc_ensure(enc, len)) {
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }
    size_t pos = enc->win_pos;
    memcpy(enc->win + pos, src + start, len);
    enc->win_pos = pos + len;
    stream_enc_seed(enc, pos, enc->win_pos, len <= 256u ? 2u : 4u);
    return NULL;
}

static napi_value fn_stream_compress(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "streamCompress(handle, src, start?, len?)");
        return NULL;
    }
    void *ext = NULL;
    const uint8_t *src = NULL;
    size_t total_len = 0;
    if (napi_get_value_external(env, args[0], &ext) != napi_ok || !ext ||
        !get_bytes_view(env, args[1], &src, &total_len)) {
        napi_throw_type_error(env, NULL, "Invalid arguments to streamCompress");
        return NULL;
    }
    uint32_t start_u32 = 0;
    uint32_t len_u32 = (uint32_t)total_len;
    if (argc >= 3 && napi_get_value_uint32(env, args[2], &start_u32) != napi_ok) return NULL;
    if (argc >= 4 && napi_get_value_uint32(env, args[3], &len_u32) != napi_ok) return NULL;
    size_t src_start = (size_t)start_u32;
    size_t src_len = (size_t)len_u32;
    if (src_len > TP3_LZ4_MAX_BYTES || src_start > total_len || src_len > total_len - src_start) {
        napi_throw_range_error(env, NULL, "streamCompress slice out of bounds");
        return NULL;
    }

    Tp3StreamEncoder *enc = (Tp3StreamEncoder *)ext;
    if (!stream_enc_ensure(enc, src_len)) {
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }
    size_t win_start = enc->win_pos;
    memcpy(enc->win + win_start, src + src_start, src_len);
    size_t win_end = win_start + src_len;
    enc->win_pos = win_end;

    size_t max_out = src_len + (src_len >> 8) + 16u;
    uint8_t *scratch = ensure_scratch(max_out);
    if (!scratch) {
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }

    size_t out_len = lz4_compress_range(enc->win, win_start, win_end, enc->hash, 0, 0, scratch);
    napi_value result = NULL;
    if (napi_create_buffer_copy(env, out_len, scratch, NULL, &result) != napi_ok) {
        return NULL;
    }
    return result;
}

static napi_value fn_stream_compress_into(napi_env env, napi_callback_info info) {
    size_t argc = 5;
    napi_value args[5];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 5) {
        napi_throw_type_error(env, NULL, "streamCompressInto(handle, src, start, len, dst)");
        return NULL;
    }
    void *ext = NULL;
    const uint8_t *src = NULL;
    size_t total_len = 0;
    uint32_t start_u32 = 0;
    uint32_t len_u32 = 0;
    uint8_t *dst = NULL;
    size_t dst_cap = 0;
    if (napi_get_value_external(env, args[0], &ext) != napi_ok || !ext ||
        !get_bytes_view(env, args[1], &src, &total_len) ||
        napi_get_value_uint32(env, args[2], &start_u32) != napi_ok ||
        napi_get_value_uint32(env, args[3], &len_u32) != napi_ok ||
        !get_mut_bytes_view(env, args[4], &dst, &dst_cap)) {
        napi_throw_type_error(env, NULL, "Invalid arguments to streamCompressInto");
        return NULL;
    }
    size_t src_start = (size_t)start_u32;
    size_t src_len = (size_t)len_u32;
    if (src_len > TP3_LZ4_MAX_BYTES || src_start > total_len || src_len > total_len - src_start) {
        napi_throw_range_error(env, NULL, "streamCompressInto slice out of bounds");
        return NULL;
    }
    size_t max_out = src_len + (src_len >> 8) + 16u;
    if (dst_cap < max_out) {
        napi_value neg = NULL;
        napi_create_int32(env, -1, &neg);
        return neg;
    }

    Tp3StreamEncoder *enc = (Tp3StreamEncoder *)ext;
    if (!stream_enc_ensure(enc, src_len)) {
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }
    size_t win_start = enc->win_pos;
    memcpy(enc->win + win_start, src + src_start, src_len);
    size_t win_end = win_start + src_len;
    enc->win_pos = win_end;

    size_t out_len = lz4_compress_range(enc->win, win_start, win_end, enc->hash, 0, 0, dst);
    napi_value result = NULL;
    napi_create_uint32(env, (uint32_t)out_len, &result);
    return result;
}

/* -------------------------------------------------------------------------
 * Per-connection rolling 64 KiB LZ4 Stream Decoder (128 KiB double-buffer)
 * ------------------------------------------------------------------------- */

typedef struct {
    uint8_t hist[TP3_STREAM_DECODER_CAP];
    size_t hist_len;
} Tp3StreamDecoder;

static void stream_dec_finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    free(data);
}

static void stream_dec_append(Tp3StreamDecoder *dec, const uint8_t *data, size_t len) {
    if (len == 0) return;
    if (len >= TP3_STREAM_DICT_WINDOW) {
        memcpy(dec->hist, data + (len - TP3_STREAM_DICT_WINDOW), TP3_STREAM_DICT_WINDOW);
        dec->hist_len = TP3_STREAM_DICT_WINDOW;
        return;
    }
    if (dec->hist_len + len > TP3_STREAM_DECODER_CAP) {
        size_t keep = dec->hist_len < TP3_STREAM_DICT_WINDOW ? dec->hist_len : TP3_STREAM_DICT_WINDOW;
        if (keep + len > TP3_STREAM_DECODER_CAP) {
            keep = TP3_STREAM_DECODER_CAP - len;
        }
        memmove(dec->hist, dec->hist + (dec->hist_len - keep), keep);
        dec->hist_len = keep;
    }
    memcpy(dec->hist + dec->hist_len, data, len);
    dec->hist_len += len;
}

static napi_value fn_create_stream_decoder(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, NULL, "createLz4StreamDecoder(dict) expects 1 argument");
        return NULL;
    }
    const uint8_t *dict = NULL;
    size_t dict_len = 0;
    if (!get_bytes_view(env, args[0], &dict, &dict_len) || dict_len > TP3_STREAM_DICT_WINDOW) {
        napi_throw_type_error(env, NULL, "Invalid static dict");
        return NULL;
    }
    Tp3StreamDecoder *dec = (Tp3StreamDecoder *)calloc(1, sizeof(Tp3StreamDecoder));
    if (!dec) {
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }
    if (dict_len > 0) {
        memcpy(dec->hist, dict, dict_len);
        dec->hist_len = dict_len;
    }
    napi_value ext = NULL;
    if (napi_create_external(env, dec, stream_dec_finalize, NULL, &ext) != napi_ok) {
        free(dec);
        return NULL;
    }
    return ext;
}

static napi_value fn_stream_append_history(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "streamAppendHistory(handle, src) expects 2 arguments");
        return NULL;
    }
    void *ext = NULL;
    const uint8_t *src = NULL;
    size_t len = 0;
    if (napi_get_value_external(env, args[0], &ext) != napi_ok || !ext ||
        !get_bytes_view(env, args[1], &src, &len)) {
        napi_throw_type_error(env, NULL, "Invalid arguments to streamAppendHistory");
        return NULL;
    }
    stream_dec_append((Tp3StreamDecoder *)ext, src, len);
    return NULL;
}

static napi_value fn_stream_decompress(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 3) {
        napi_throw_type_error(env, NULL, "streamDecompress(handle, src, expectedLen) expects 3 arguments");
        return NULL;
    }
    void *ext = NULL;
    const uint8_t *src = NULL;
    size_t src_len = 0;
    uint32_t expected_u32 = 0;
    if (napi_get_value_external(env, args[0], &ext) != napi_ok || !ext ||
        !get_bytes_view(env, args[1], &src, &src_len) ||
        napi_get_value_uint32(env, args[2], &expected_u32) != napi_ok) {
        napi_throw_type_error(env, NULL, "Invalid arguments to streamDecompress");
        return NULL;
    }
    size_t expected_len = (size_t)expected_u32;
    if (expected_len > TP_MAX_FRAME_BYTES) {
        napi_throw_range_error(env, NULL, "Decompressed LZ4 frame exceeds limit");
        return NULL;
    }

    Tp3StreamDecoder *dec = (Tp3StreamDecoder *)ext;
    void *out_ptr = NULL;
    napi_value out_buf = NULL;
    if (napi_create_buffer(env, expected_len, &out_ptr, &out_buf) != napi_ok) {
        return NULL;
    }
    uint8_t *out = (uint8_t *)out_ptr;
    const uint8_t *hist = dec->hist;
    size_t hist_len = dec->hist_len;
    size_t visible_hist = hist_len < TP3_STREAM_DICT_WINDOW ? hist_len : TP3_STREAM_DICT_WINDOW;
    size_t ip = 0;
    size_t op = 0;

    while (ip < src_len) {
        uint8_t token = src[ip++];
        size_t lit_len = (size_t)(token >> 4);
        if (lit_len == 15u) {
            uint8_t b;
            do {
                if (ip >= src_len) {
                    napi_throw_error(env, NULL, "Truncated LZ4 literal len");
                    return NULL;
                }
                b = src[ip++];
                lit_len += (size_t)b;
            } while (b == 255u);
        }
        if (lit_len > src_len - ip || lit_len > expected_len - op) {
            napi_throw_error(env, NULL, "Invalid LZ4 literal bounds");
            return NULL;
        }
        if (lit_len > 0) {
            memcpy(out + op, src + ip, lit_len);
            ip += lit_len;
            op += lit_len;
        }
        if (ip >= src_len) break;
        if (src_len - ip < 2u) {
            napi_throw_error(env, NULL, "Truncated LZ4 offset");
            return NULL;
        }
        size_t offset = (size_t)src[ip] | ((size_t)src[ip + 1] << 8);
        ip += 2u;
        if (offset == 0 || offset > op + visible_hist) {
            napi_throw_error(env, NULL, "Invalid LZ4 dict offset");
            return NULL;
        }
        size_t match_len = (size_t)(token & 0x0fu) + 4u;
        if ((token & 0x0fu) == 15u) {
            uint8_t b;
            do {
                if (ip >= src_len) {
                    napi_throw_error(env, NULL, "Truncated LZ4 match len");
                    return NULL;
                }
                b = src[ip++];
                match_len += (size_t)b;
            } while (b == 255u);
        }
        if (match_len > expected_len - op) {
            napi_throw_error(env, NULL, "LZ4 output overflow");
            return NULL;
        }

        if (offset <= op) {
            lz4_copy_match(out, op, offset, match_len);
            op += match_len;
        } else {
            size_t from_hist = offset - op;
            size_t hist_start = hist_len - from_hist;
            size_t copy_from_hist = match_len < from_hist ? match_len : from_hist;
            memcpy(out + op, hist + hist_start, copy_from_hist);
            op += copy_from_hist;
            size_t rem = match_len - copy_from_hist;
            size_t out_pos = 0;
            while (rem > 0) {
                out[op++] = out[out_pos++];
                rem--;
            }
        }
    }

    if (op != expected_len) {
        napi_throw_error(env, NULL, "LZ4 dict decompressed length mismatch");
        return NULL;
    }
    stream_dec_append(dec, out, expected_len);
    return out_buf;
}

/* -------------------------------------------------------------------------
 * POSIX MAP_SHARED external ArrayBuffer for lock-free TP3 SHM Ring
 * ------------------------------------------------------------------------- */

#if !defined(_WIN32)
static void munmap_finalizer(napi_env env, void *data, void *hint) {
    (void)env;
    size_t size = (size_t)(uintptr_t)hint;
    if (data && data != MAP_FAILED && size > 0) {
        munmap(data, size);
    }
}

static napi_value fn_mmap_shared(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "mmapShared(path, size, create?) expects at least 2 arguments");
        return NULL;
    }
    char path[4096];
    size_t path_len = 0;
    uint32_t size_u32 = 0;
    bool create = false;
    if (napi_get_value_string_utf8(env, args[0], path, sizeof(path), &path_len) != napi_ok ||
        napi_get_value_uint32(env, args[1], &size_u32) != napi_ok) {
        napi_throw_type_error(env, NULL, "Invalid arguments to mmapShared");
        return NULL;
    }
    if (argc >= 3 && napi_get_value_bool(env, args[2], &create) != napi_ok) {
        napi_throw_type_error(env, NULL, "create must be boolean");
        return NULL;
    }
    size_t size = (size_t)size_u32;
    if (size == 0 || size > 64u * 1024u * 1024u) {
        napi_throw_range_error(env, NULL, "Invalid mmapShared size");
        return NULL;
    }
    int flags = O_RDWR | (create ? O_CREAT : 0);
    int fd = open(path, flags, 0600);
    if (fd < 0) {
        napi_throw_error(env, NULL, "Failed to open SHM file");
        return NULL;
    }
    if (create) {
        if (ftruncate(fd, (off_t)size) != 0) {
            close(fd);
            napi_throw_error(env, NULL, "Failed to resize SHM file");
            return NULL;
        }
    } else {
        struct stat st;
        if (fstat(fd, &st) != 0 || (size_t)st.st_size < size) {
            close(fd);
            napi_throw_error(env, NULL, "SHM file smaller than expected size");
            return NULL;
        }
    }
    void *ptr = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (ptr == MAP_FAILED) {
        napi_throw_error(env, NULL, "mmap(MAP_SHARED) failed");
        return NULL;
    }
    napi_value ab = NULL;
    if (napi_create_external_arraybuffer(env, ptr, size, munmap_finalizer, (void *)(uintptr_t)size, &ab) != napi_ok) {
        munmap(ptr, size);
        return NULL;
    }
    return ab;
}

static napi_value fn_mmap_fd(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "mmapFd(fd, size) expects 2 arguments");
        return NULL;
    }
    int32_t fd = -1;
    uint32_t size_u32 = 0;
    if (napi_get_value_int32(env, args[0], &fd) != napi_ok ||
        napi_get_value_uint32(env, args[1], &size_u32) != napi_ok ||
        fd < 0 || size_u32 == 0 || size_u32 > 64u * 1024u * 1024u) {
        napi_throw_range_error(env, NULL, "Invalid fd or size for mmapFd");
        return NULL;
    }
    size_t size = (size_t)size_u32;
    void *ptr = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (ptr == MAP_FAILED) {
        napi_throw_error(env, NULL, "mmap(MAP_SHARED) on fd failed");
        return NULL;
    }
    napi_value ab = NULL;
    if (napi_create_external_arraybuffer(env, ptr, size, munmap_finalizer, (void *)(uintptr_t)size, &ab) != napi_ok) {
        munmap(ptr, size);
        return NULL;
    }
    return ab;
}

static napi_value fn_create_memfd_shm(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, NULL, "createMemfdShm(size) expects 1 argument");
        return NULL;
    }
    uint32_t size_u32 = 0;
    if (napi_get_value_uint32(env, args[0], &size_u32) != napi_ok ||
        size_u32 == 0 || size_u32 > 64u * 1024u * 1024u) {
        napi_throw_range_error(env, NULL, "Invalid memfd size");
        return NULL;
    }
    size_t size = (size_t)size_u32;
    int fd = -1;
#if defined(__linux__) && defined(__NR_memfd_create)
    fd = (int)syscall(__NR_memfd_create, "tp3-shm", 1u /* MFD_CLOEXEC */);
#else
    char name[64];
    static uint32_t seq = 0;
    uint32_t id = __atomic_fetch_add(&seq, 1u, __ATOMIC_RELAXED);
    int n = 0;
    const char *prefix = "/tp3-shm-";
    memcpy(name, prefix, 9);
    n = 9;
    unsigned long pid = (unsigned long)getpid();
    for (int shift = 28; shift >= 0; shift -= 4) {
        name[n++] = "0123456789abcdef"[(pid >> shift) & 0xfu];
    }
    name[n++] = '-';
    for (int shift = 28; shift >= 0; shift -= 4) {
        name[n++] = "0123456789abcdef"[(id >> shift) & 0xfu];
    }
    name[n] = '\0';
    fd = shm_open(name, O_RDWR | O_CREAT | O_EXCL, 0600);
    if (fd >= 0) shm_unlink(name);
#endif
    if (fd < 0) {
        napi_throw_error(env, NULL, "Failed to create anonymous SHM fd");
        return NULL;
    }
    if (ftruncate(fd, (off_t)size) != 0) {
        close(fd);
        napi_throw_error(env, NULL, "ftruncate on anonymous SHM fd failed");
        return NULL;
    }
    void *ptr = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (ptr == MAP_FAILED) {
        close(fd);
        napi_throw_error(env, NULL, "mmap on anonymous SHM fd failed");
        return NULL;
    }
    napi_value ab = NULL;
    if (napi_create_external_arraybuffer(env, ptr, size, munmap_finalizer, (void *)(uintptr_t)size, &ab) != napi_ok) {
        munmap(ptr, size);
        close(fd);
        return NULL;
    }
    napi_value obj = NULL;
    napi_value fd_val = NULL;
    napi_create_object(env, &obj);
    napi_create_int32(env, fd, &fd_val);
    napi_set_named_property(env, obj, "fd", fd_val);
    napi_set_named_property(env, obj, "buffer", ab);
    return obj;
}

static napi_value fn_send_fds_over_unix(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "sendFdsOverUnix(sockFd, fds, tagByte?)");
        return NULL;
    }
    int32_t sock_fd = -1;
    bool is_arr = false;
    if (napi_get_value_int32(env, args[0], &sock_fd) != napi_ok || sock_fd < 0 ||
        napi_is_array(env, args[1], &is_arr) != napi_ok || !is_arr) {
        napi_throw_type_error(env, NULL, "Invalid arguments to sendFdsOverUnix");
        return NULL;
    }
    uint32_t arr_len = 0;
    napi_get_array_length(env, args[1], &arr_len);
    if (arr_len == 0 || arr_len > 4u) {
        napi_throw_range_error(env, NULL, "fds length must be 1..4");
        return NULL;
    }
    int fds[4];
    for (uint32_t i = 0; i < arr_len; i++) {
        napi_value elem = NULL;
        int32_t v = -1;
        if (napi_get_element(env, args[1], i, &elem) != napi_ok ||
            napi_get_value_int32(env, elem, &v) != napi_ok || v < 0) {
            napi_throw_type_error(env, NULL, "Invalid fd element");
            return NULL;
        }
        fds[i] = (int)v;
    }
    uint32_t tag_u32 = 0x53u; /* 'S' */
    if (argc >= 3) napi_get_value_uint32(env, args[2], &tag_u32);
    uint8_t tag_byte = (uint8_t)(tag_u32 & 0xffu);

    struct iovec iov;
    iov.iov_base = &tag_byte;
    iov.iov_len = 1;

    union {
        char buf[CMSG_SPACE(sizeof(int) * 4)];
        struct cmsghdr align;
    } ctrl;
    memset(&ctrl, 0, sizeof(ctrl));

    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = ctrl.buf;
    msg.msg_controllen = CMSG_SPACE(sizeof(int) * arr_len);

    struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
    cmsg->cmsg_level = SOL_SOCKET;
    cmsg->cmsg_type = SCM_RIGHTS;
    cmsg->cmsg_len = CMSG_LEN(sizeof(int) * arr_len);
    memcpy(CMSG_DATA(cmsg), fds, sizeof(int) * arr_len);

    ssize_t sent = sendmsg(sock_fd, &msg, MSG_NOSIGNAL);
    napi_value ok = NULL;
    napi_get_boolean(env, sent == 1, &ok);
    return ok;
}

static napi_value fn_recv_fds_over_unix(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, NULL, "recvFdsOverUnix(sockFd)");
        return NULL;
    }
    int32_t sock_fd = -1;
    if (napi_get_value_int32(env, args[0], &sock_fd) != napi_ok || sock_fd < 0) {
        napi_throw_type_error(env, NULL, "Invalid sockFd");
        return NULL;
    }
    uint8_t tag_byte = 0;
    struct iovec iov;
    iov.iov_base = &tag_byte;
    iov.iov_len = 1;

    union {
        char buf[CMSG_SPACE(sizeof(int) * 4)];
        struct cmsghdr align;
    } ctrl;
    memset(&ctrl, 0, sizeof(ctrl));

    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;
    msg.msg_control = ctrl.buf;
    msg.msg_controllen = sizeof(ctrl.buf);

#ifdef MSG_CMSG_CLOEXEC
    ssize_t got = recvmsg(sock_fd, &msg, MSG_CMSG_CLOEXEC);
#else
    ssize_t got = recvmsg(sock_fd, &msg, 0);
#endif
    if (got <= 0) {
        napi_value nul = NULL;
        napi_get_null(env, &nul);
        return nul;
    }
    int fds[4];
    size_t fd_count = 0;
    for (struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg); cmsg != NULL; cmsg = CMSG_NXTHDR(&msg, cmsg)) {
        if (cmsg->cmsg_level == SOL_SOCKET && cmsg->cmsg_type == SCM_RIGHTS) {
            size_t data_len = cmsg->cmsg_len - CMSG_LEN(0);
            size_t n = data_len / sizeof(int);
            if (n > 4u) n = 4u;
            memcpy(fds, CMSG_DATA(cmsg), n * sizeof(int));
            fd_count = n;
#ifndef MSG_CMSG_CLOEXEC
            for (size_t i = 0; i < fd_count; i++) {
                (void)fcntl(fds[i], F_SETFD, FD_CLOEXEC);
            }
#endif
            break;
        }
    }
    napi_value obj = NULL;
    napi_value arr = NULL;
    napi_value tag_val = NULL;
    napi_create_object(env, &obj);
    napi_create_array_with_length(env, fd_count, &arr);
    for (size_t i = 0; i < fd_count; i++) {
        napi_value v = NULL;
        napi_create_int32(env, fds[i], &v);
        napi_set_element(env, arr, (uint32_t)i, v);
    }
    napi_create_uint32(env, (uint32_t)tag_byte, &tag_val);
    napi_set_named_property(env, obj, "fds", arr);
    napi_set_named_property(env, obj, "tag", tag_val);
    return obj;
}

static napi_value fn_close_fd(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc >= 1) {
        int32_t fd = -1;
        if (napi_get_value_int32(env, args[0], &fd) == napi_ok && fd >= 0) {
            close(fd);
        }
    }
    return NULL;
}

static napi_value fn_create_eventfd(napi_env env, napi_callback_info info) {
    (void)info;
    int fd = -1;
#if defined(__linux__)
    fd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
#endif
    napi_value v = NULL;
    napi_create_int32(env, fd, &v);
    return v;
}

static napi_value fn_signal_eventfd(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc >= 1) {
        int32_t fd = -1;
        if (napi_get_value_int32(env, args[0], &fd) == napi_ok && fd >= 0) {
#if defined(__linux__)
            uint64_t one = 1;
            ssize_t ignored = write(fd, &one, sizeof(one));
            (void)ignored;
#else
            uint8_t one = 1;
            ssize_t ignored = write(fd, &one, sizeof(one));
            (void)ignored;
#endif
        }
    }
    return NULL;
}

/* -------------------------------------------------------------------------
 * Linux io_uring Zero-Poll SHM Doorbell Watcher (automatic poll() fallback)
 * ------------------------------------------------------------------------- */

static int probe_io_uring_available(void) {
#if defined(__linux__) && defined(__NR_io_uring_setup)
    struct io_uring_params params;
    memset(&params, 0, sizeof(params));
    int fd = (int)syscall(__NR_io_uring_setup, 8u, &params);
    if (fd >= 0) {
        close(fd);
        return 1;
    }
#endif
    return 0;
}

static napi_value fn_io_uring_available(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value res = NULL;
    napi_get_boolean(env, probe_io_uring_available() != 0, &res);
    return res;
}

typedef struct {
    int watch_fd;
    int stop_pipe_r;
    int stop_pipe_w;
    int is_eventfd;
    int used_io_uring;
    volatile int stopped;
    pthread_t thread;
    int thread_started;
    napi_threadsafe_function tsfn;
} Tp3FdWatcher;

static void watcher_js_cb(napi_env env, napi_value js_cb, void *context, void *data) {
    (void)context;
    (void)data;
    if (env == NULL || js_cb == NULL) return;
    napi_value undef = NULL;
    napi_get_undefined(env, &undef);
    napi_call_function(env, undef, js_cb, 0, NULL, NULL);
}

static void drain_watch_fd(int fd, int is_eventfd) {
#if defined(__linux__)
    if (is_eventfd) {
        uint64_t val = 0;
        while (read(fd, &val, sizeof(val)) > 0) {}
        return;
    }
#else
    (void)is_eventfd;
#endif
    uint8_t tmp[64];
    while (read(fd, tmp, sizeof(tmp)) > 0) {}
}

#if defined(__linux__) && defined(__NR_io_uring_setup) && defined(__NR_io_uring_enter)
static int run_io_uring_poll_loop(Tp3FdWatcher *w) {
    struct io_uring_params p;
    memset(&p, 0, sizeof(p));
    int ring_fd = (int)syscall(__NR_io_uring_setup, 8u, &p);
    if (ring_fd < 0) return 0;

    size_t sq_sz = (size_t)p.sq_off.array + (size_t)p.sq_entries * sizeof(uint32_t);
    size_t cq_sz = (size_t)p.cq_off.cqes + (size_t)p.cq_entries * sizeof(struct io_uring_cqe);
    if (p.features & IORING_FEAT_SINGLE_MMAP) {
        if (cq_sz > sq_sz) sq_sz = cq_sz;
        cq_sz = sq_sz;
    }
    uint8_t *sq_ptr = (uint8_t *)mmap(NULL, sq_sz, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_POPULATE, ring_fd, IORING_OFF_SQ_RING);
    if (sq_ptr == MAP_FAILED) {
        close(ring_fd);
        return 0;
    }
    uint8_t *cq_ptr = (p.features & IORING_FEAT_SINGLE_MMAP)
        ? sq_ptr
        : (uint8_t *)mmap(NULL, cq_sz, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_POPULATE, ring_fd, IORING_OFF_CQ_RING);
    if (cq_ptr == MAP_FAILED) {
        munmap(sq_ptr, sq_sz);
        close(ring_fd);
        return 0;
    }
    size_t sqes_sz = (size_t)p.sq_entries * sizeof(struct io_uring_sqe);
    struct io_uring_sqe *sqes = (struct io_uring_sqe *)mmap(NULL, sqes_sz, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_POPULATE, ring_fd, IORING_OFF_SQES);
    if (sqes == MAP_FAILED) {
        if (cq_ptr != sq_ptr) munmap(cq_ptr, cq_sz);
        munmap(sq_ptr, sq_sz);
        close(ring_fd);
        return 0;
    }

    uint32_t *sq_tail = (uint32_t *)(sq_ptr + p.sq_off.tail);
    uint32_t sq_mask = *(uint32_t *)(sq_ptr + p.sq_off.ring_mask);
    uint32_t *sq_array = (uint32_t *)(sq_ptr + p.sq_off.array);

    uint32_t *cq_head = (uint32_t *)(cq_ptr + p.cq_off.head);
    uint32_t *cq_tail = (uint32_t *)(cq_ptr + p.cq_off.tail);
    uint32_t cq_mask = *(uint32_t *)(cq_ptr + p.cq_off.ring_mask);
    struct io_uring_cqe *cqes = (struct io_uring_cqe *)(cq_ptr + p.cq_off.cqes);

    w->used_io_uring = 1;

#ifndef IORING_POLL_ADD_MULTI
#define IORING_POLL_ADD_MULTI (1U << 0)
#endif
#ifndef IORING_CQE_F_MORE
#define IORING_CQE_F_MORE (1U << 1)
#endif

    int use_multishot = 1;

    /* Submit initial POLL_ADD for both watch_fd (ud=1, multishot) and stop_pipe_r (ud=2) */
    uint32_t tail = *sq_tail;
    for (int i = 0; i < 2; i++) {
        uint32_t idx = tail & sq_mask;
        struct io_uring_sqe *sqe = &sqes[idx];
        memset(sqe, 0, sizeof(*sqe));
        sqe->opcode = IORING_OP_POLL_ADD;
        sqe->fd = (i == 0) ? w->watch_fd : w->stop_pipe_r;
        sqe->len = (i == 0 && use_multishot) ? IORING_POLL_ADD_MULTI : 0u;
        sqe->poll32_events = POLLIN;
        sqe->user_data = (uint64_t)(i + 1);
        sq_array[idx] = idx;
        tail++;
    }
    __atomic_store_n(sq_tail, tail, __ATOMIC_RELEASE);
    uint32_t pending_submit = 2;

    while (!__atomic_load_n(&w->stopped, __ATOMIC_ACQUIRE)) {
        long ret = syscall(__NR_io_uring_enter, ring_fd, pending_submit, 1u, IORING_ENTER_GETEVENTS, NULL, 0);
        pending_submit = 0;
        if (ret < 0) {
            if (errno == EINTR) continue;
            break;
        }
        uint32_t head = *cq_head;
        uint32_t ctail = __atomic_load_n(cq_tail, __ATOMIC_ACQUIRE);
        int should_exit = 0;
        int rearm_watch = 0;
        while (head != ctail) {
            struct io_uring_cqe *cqe = &cqes[head & cq_mask];
            if (cqe->user_data == 2u) {
                should_exit = 1;
            } else if (cqe->user_data == 1u) {
                if (cqe->res == -EINVAL && use_multishot) {
                    /* Older kernel without IORING_POLL_ADD_MULTI: fall back to one-shot */
                    use_multishot = 0;
                    rearm_watch = 1;
                } else if (cqe->res < 0 || (cqe->res & (POLLHUP | POLLERR | POLLNVAL))) {
                    should_exit = 1;
                } else {
                    drain_watch_fd(w->watch_fd, w->is_eventfd);
                    napi_call_threadsafe_function(w->tsfn, NULL, napi_tsfn_nonblocking);
                    if (!(cqe->flags & IORING_CQE_F_MORE)) {
                        rearm_watch = 1;
                    }
                }
            }
            head++;
        }
        __atomic_store_n(cq_head, head, __ATOMIC_RELEASE);
        if (should_exit) break;
        if (rearm_watch) {
            uint32_t t = *sq_tail;
            uint32_t idx = t & sq_mask;
            struct io_uring_sqe *sqe = &sqes[idx];
            memset(sqe, 0, sizeof(*sqe));
            sqe->opcode = IORING_OP_POLL_ADD;
            sqe->fd = w->watch_fd;
            sqe->len = use_multishot ? IORING_POLL_ADD_MULTI : 0u;
            sqe->poll32_events = POLLIN;
            sqe->user_data = 1u;
            sq_array[idx] = idx;
            __atomic_store_n(sq_tail, t + 1u, __ATOMIC_RELEASE);
            pending_submit = 1;
        }
    }

    munmap(sqes, sqes_sz);
    if (cq_ptr != sq_ptr) munmap(cq_ptr, cq_sz);
    munmap(sq_ptr, sq_sz);
    close(ring_fd);
    return 1;
}
#endif

static void *watcher_thread_main(void *arg) {
    Tp3FdWatcher *w = (Tp3FdWatcher *)arg;
#if defined(__linux__) && defined(__NR_io_uring_setup) && defined(__NR_io_uring_enter)
    if (run_io_uring_poll_loop(w)) {
        return NULL;
    }
#endif
    /* Portable poll() fallback */
    struct pollfd pfds[2];
    pfds[0].fd = w->watch_fd;
    pfds[0].events = POLLIN;
    pfds[1].fd = w->stop_pipe_r;
    pfds[1].events = POLLIN;
    while (!__atomic_load_n(&w->stopped, __ATOMIC_ACQUIRE)) {
        int r = poll(pfds, 2, -1);
        if (r < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pfds[1].revents & (POLLIN | POLLHUP | POLLERR)) break;
        if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) break;
        if (pfds[0].revents & POLLIN) {
            drain_watch_fd(w->watch_fd, w->is_eventfd);
            napi_call_threadsafe_function(w->tsfn, NULL, napi_tsfn_nonblocking);
        }
    }
    return NULL;
}

static void stop_watcher_internal(Tp3FdWatcher *w) {
    if (!w) return;
    if (!__atomic_exchange_n(&w->stopped, 1, __ATOMIC_ACQ_REL)) {
        uint8_t b = 1;
        if (w->stop_pipe_w >= 0) {
            ssize_t ignored = write(w->stop_pipe_w, &b, 1);
            (void)ignored;
        }
    }
    if (w->thread_started) {
        pthread_join(w->thread, NULL);
        w->thread_started = 0;
    }
    if (w->tsfn) {
        napi_release_threadsafe_function(w->tsfn, napi_tsfn_abort);
        w->tsfn = NULL;
    }
    if (w->stop_pipe_r >= 0) {
        close(w->stop_pipe_r);
        w->stop_pipe_r = -1;
    }
    if (w->stop_pipe_w >= 0) {
        close(w->stop_pipe_w);
        w->stop_pipe_w = -1;
    }
}

static void watcher_finalize(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    Tp3FdWatcher *w = (Tp3FdWatcher *)data;
    if (w) {
        stop_watcher_internal(w);
        free(w);
    }
}

static napi_value fn_create_shm_watcher(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "createShmWatcher(fd, onSignal, isEventFd?)");
        return NULL;
    }
    int32_t fd = -1;
    bool is_efd = true;
    if (napi_get_value_int32(env, args[0], &fd) != napi_ok || fd < 0) {
        napi_throw_type_error(env, NULL, "Invalid watch fd");
        return NULL;
    }
    if (argc >= 3) napi_get_value_bool(env, args[2], &is_efd);

    int fflags = fcntl(fd, F_GETFL, 0);
    if (fflags >= 0) fcntl(fd, F_SETFL, fflags | O_NONBLOCK);

    int pipefds[2] = { -1, -1 };
    if (pipe(pipefds) != 0) {
        napi_throw_error(env, NULL, "pipe() failed");
        return NULL;
    }
    fcntl(pipefds[0], F_SETFD, FD_CLOEXEC);
    fcntl(pipefds[1], F_SETFD, FD_CLOEXEC);

    Tp3FdWatcher *w = (Tp3FdWatcher *)calloc(1, sizeof(Tp3FdWatcher));
    if (!w) {
        close(pipefds[0]);
        close(pipefds[1]);
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }
    w->watch_fd = fd;
    w->stop_pipe_r = pipefds[0];
    w->stop_pipe_w = pipefds[1];
    w->is_eventfd = is_efd ? 1 : 0;

    napi_value res_name = NULL;
    napi_create_string_utf8(env, "tp3_shm_watcher", NAPI_AUTO_LENGTH, &res_name);
    if (napi_create_threadsafe_function(
            env, args[1], NULL, res_name, 0, 1, NULL, NULL, NULL, watcher_js_cb, &w->tsfn) != napi_ok) {
        stop_watcher_internal(w);
        free(w);
        return NULL;
    }
    napi_unref_threadsafe_function(env, w->tsfn);

    if (pthread_create(&w->thread, NULL, watcher_thread_main, w) != 0) {
        stop_watcher_internal(w);
        free(w);
        napi_throw_error(env, NULL, "pthread_create failed");
        return NULL;
    }
    w->thread_started = 1;

    napi_value ext = NULL;
    if (napi_create_external(env, w, watcher_finalize, NULL, &ext) != napi_ok) {
        stop_watcher_internal(w);
        free(w);
        return NULL;
    }
    return ext;
}

static napi_value fn_stop_shm_watcher(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) == napi_ok && argc >= 1) {
        void *ext = NULL;
        if (napi_get_value_external(env, args[0], &ext) == napi_ok && ext) {
            stop_watcher_internal((Tp3FdWatcher *)ext);
        }
    }
    return NULL;
}

/* -------------------------------------------------------------------------
 * C-Side Lock-Free SHM Ring Read/Write + Hot TP3 Frame Encoder
 * ------------------------------------------------------------------------- */

#define TP3_SHM_HEADER_BYTES 128u
#define TP3_SHM_RING_BYTES (1024u * 1024u)
#define TP3_SHM_RING_MASK (TP3_SHM_RING_BYTES - 1u)
#define TP3_SHM_TOTAL_BYTES (TP3_SHM_HEADER_BYTES + 2u * TP3_SHM_RING_BYTES)

static napi_value fn_shm_write_frame(napi_env env, napi_callback_info info) {
    size_t argc = 7;
    napi_value args[7];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 4) {
        napi_throw_type_error(env, NULL, "shmWriteFrame(shmAb, isServer, kind, payload, start?, len?, bellFd?)");
        return NULL;
    }
    void *ab_ptr = NULL;
    size_t ab_len = 0;
    bool is_server = false;
    uint32_t kind_u32 = 0;
    const uint8_t *payload = NULL;
    size_t payload_total = 0;
    if (napi_get_arraybuffer_info(env, args[0], &ab_ptr, &ab_len) != napi_ok ||
        ab_len < TP3_SHM_TOTAL_BYTES ||
        napi_get_value_bool(env, args[1], &is_server) != napi_ok ||
        napi_get_value_uint32(env, args[2], &kind_u32) != napi_ok ||
        !get_bytes_view(env, args[3], &payload, &payload_total)) {
        napi_throw_type_error(env, NULL, "Invalid arguments to shmWriteFrame");
        return NULL;
    }
    uint32_t start_u32 = 0;
    uint32_t len_u32 = (uint32_t)payload_total;
    int32_t bell_fd = -1;
    if (argc >= 5) napi_get_value_uint32(env, args[4], &start_u32);
    if (argc >= 6) napi_get_value_uint32(env, args[5], &len_u32);
    if (argc >= 7) napi_get_value_int32(env, args[6], &bell_fd);

    size_t start = (size_t)start_u32;
    size_t len = (size_t)len_u32;
    if (start > payload_total || len > payload_total - start) {
        napi_value f = NULL;
        napi_get_boolean(env, false, &f);
        return f;
    }
    uint8_t *base = (uint8_t *)ab_ptr;
    uint32_t *closed_ptr = (uint32_t *)(base + 76);
    if (__atomic_load_n(closed_ptr, __ATOMIC_ACQUIRE) != 0) {
        napi_value f = NULL;
        napi_get_boolean(env, false, &f);
        return f;
    }
    uint32_t *head_ptr = (uint32_t *)(base + (is_server ? 12 : 64));
    uint32_t *tail_ptr = (uint32_t *)(base + (is_server ? 16 : 68));
    uint32_t *armed_ptr = (uint32_t *)(base + (is_server ? 20 : 72));
    uint8_t *ring = base + TP3_SHM_HEADER_BYTES + (is_server ? 0u : TP3_SHM_RING_BYTES);

    size_t total = 5u + len;
    if (total > TP3_SHM_RING_BYTES - 1u) {
        napi_value f = NULL;
        napi_get_boolean(env, false, &f);
        return f;
    }
    uint32_t head = __atomic_load_n(head_ptr, __ATOMIC_RELAXED);
    uint32_t tail = __atomic_load_n(tail_ptr, __ATOMIC_ACQUIRE);
    uint32_t used = head - tail;
    if (TP3_SHM_RING_BYTES - used <= total) {
        napi_value f = NULL;
        napi_get_boolean(env, false, &f);
        return f;
    }

    uint32_t pos = head & TP3_SHM_RING_MASK;
    uint8_t hdr[5];
    hdr[0] = (uint8_t)(kind_u32 & 0xffu);
    hdr[1] = (uint8_t)(len & 0xffu);
    hdr[2] = (uint8_t)((len >> 8) & 0xffu);
    hdr[3] = (uint8_t)((len >> 16) & 0xffu);
    hdr[4] = (uint8_t)((len >> 24) & 0xffu);

    if (pos + total <= TP3_SHM_RING_BYTES) {
        memcpy(ring + pos, hdr, 5u);
        if (len > 0) memcpy(ring + pos + 5u, payload + start, len);
    } else {
        size_t first_h = TP3_SHM_RING_BYTES - pos;
        if (first_h >= 5u) {
            memcpy(ring + pos, hdr, 5u);
        } else {
            memcpy(ring + pos, hdr, first_h);
            memcpy(ring, hdr + first_h, 5u - first_h);
        }
        if (len > 0) {
            uint32_t p2 = (head + 5u) & TP3_SHM_RING_MASK;
            size_t first_p = TP3_SHM_RING_BYTES - p2;
            if (first_p >= len) {
                memcpy(ring + p2, payload + start, len);
            } else {
                memcpy(ring + p2, payload + start, first_p);
                memcpy(ring, payload + start + first_p, len - first_p);
            }
        }
    }

    __atomic_store_n(head_ptr, head + (uint32_t)total, __ATOMIC_RELEASE);
    if (bell_fd >= 0 && __atomic_load_n(armed_ptr, __ATOMIC_SEQ_CST) != 0) {
        __atomic_store_n(armed_ptr, 0u, __ATOMIC_RELEASE);
#if defined(__linux__)
        uint64_t one = 1;
        ssize_t ignored = write(bell_fd, &one, sizeof(one));
        (void)ignored;
#else
        uint8_t one = 1;
        ssize_t ignored = write(bell_fd, &one, sizeof(one));
        (void)ignored;
#endif
    }

    napi_value ok = NULL;
    napi_get_boolean(env, true, &ok);
    return ok;
}

static napi_value fn_shm_read_frame_into(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 4) {
        napi_throw_type_error(env, NULL, "shmReadFrameInto(shmAb, isServer, dst, metaInt32)");
        return NULL;
    }
    void *ab_ptr = NULL;
    size_t ab_len = 0;
    bool is_server = false;
    uint8_t *dst = NULL;
    size_t dst_cap = 0;
    napi_typedarray_type ta_type;
    size_t meta_len = 0;
    void *meta_ptr = NULL;
    if (napi_get_arraybuffer_info(env, args[0], &ab_ptr, &ab_len) != napi_ok ||
        ab_len < TP3_SHM_TOTAL_BYTES ||
        napi_get_value_bool(env, args[1], &is_server) != napi_ok ||
        !get_mut_bytes_view(env, args[2], &dst, &dst_cap) ||
        napi_get_typedarray_info(env, args[3], &ta_type, &meta_len, &meta_ptr, NULL, NULL) != napi_ok ||
        ta_type != napi_int32_array || meta_len < 2u) {
        napi_throw_type_error(env, NULL, "Invalid arguments to shmReadFrameInto");
        return NULL;
    }

    uint8_t *base = (uint8_t *)ab_ptr;
    uint32_t *head_ptr = (uint32_t *)(base + (is_server ? 64 : 12));
    uint32_t *tail_ptr = (uint32_t *)(base + (is_server ? 68 : 16));
    uint8_t *ring = base + TP3_SHM_HEADER_BYTES + (is_server ? TP3_SHM_RING_BYTES : 0u);

    uint32_t head = __atomic_load_n(head_ptr, __ATOMIC_ACQUIRE);
    uint32_t tail = __atomic_load_n(tail_ptr, __ATOMIC_RELAXED);
    uint32_t avail = head - tail;
    if (avail < 5u) {
        napi_value z = NULL;
        napi_create_int32(env, 0, &z);
        return z;
    }

    uint8_t hdr[5];
    uint32_t pos = tail & TP3_SHM_RING_MASK;
    if (pos + 5u <= TP3_SHM_RING_BYTES) {
        memcpy(hdr, ring + pos, 5u);
    } else {
        size_t first_h = TP3_SHM_RING_BYTES - pos;
        memcpy(hdr, ring + pos, first_h);
        memcpy(hdr + first_h, ring, 5u - first_h);
    }
    uint32_t kind = hdr[0];
    uint32_t len = (uint32_t)hdr[1] | ((uint32_t)hdr[2] << 8) | ((uint32_t)hdr[3] << 16) | ((uint32_t)hdr[4] << 24);
    uint32_t total = 5u + len;
    if (avail < total) {
        napi_value z = NULL;
        napi_create_int32(env, 0, &z);
        return z;
    }

    int32_t *meta = (int32_t *)meta_ptr;
    meta[0] = (int32_t)kind;
    meta[1] = (int32_t)len;
    if (len > dst_cap) {
        napi_value neg = NULL;
        napi_create_int32(env, -1, &neg);
        return neg;
    }
    if (len > 0) {
        uint32_t p2 = (tail + 5u) & TP3_SHM_RING_MASK;
        size_t first_p = TP3_SHM_RING_BYTES - p2;
        if (first_p >= len) {
            memcpy(dst, ring + p2, len);
        } else {
            memcpy(dst, ring + p2, first_p);
            memcpy(dst + first_p, ring, len - first_p);
        }
    }
    __atomic_store_n(tail_ptr, tail + total, __ATOMIC_RELEASE);

    napi_value one = NULL;
    napi_create_int32(env, 1, &one);
    return one;
}

static inline size_t write_varuint_c(uint8_t *dst, uint32_t v) {
    size_t n = 0;
    while (v >= 0x80u) {
        dst[n++] = (uint8_t)((v & 0x7fu) | 0x80u);
        v >>= 7;
    }
    dst[n++] = (uint8_t)v;
    return n;
}

static napi_value fn_encode_terminal_frame_into(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 3) {
        napi_throw_type_error(env, NULL, "encodeTerminalFrameInto(slot, payload, dst, useLz4?)");
        return NULL;
    }
    uint32_t slot = 0;
    const uint8_t *payload = NULL;
    size_t payload_len = 0;
    uint8_t *dst = NULL;
    size_t dst_cap = 0;
    bool use_lz4 = true;
    if (napi_get_value_uint32(env, args[0], &slot) != napi_ok ||
        !get_bytes_view(env, args[1], &payload, &payload_len) ||
        !get_mut_bytes_view(env, args[2], &dst, &dst_cap)) {
        napi_throw_type_error(env, NULL, "Invalid arguments to encodeTerminalFrameInto");
        return NULL;
    }
    if (argc >= 4) napi_get_value_bool(env, args[3], &use_lz4);

    size_t raw_max = 8u + payload_len;
    if (dst_cap < raw_max + (raw_max >> 8) + 24u) {
        napi_value neg = NULL;
        napi_create_int32(env, -1, &neg);
        return neg;
    }
    uint8_t *raw = ensure_scratch(raw_max);
    if (!raw) {
        napi_throw_error(env, NULL, "Out of memory");
        return NULL;
    }
    size_t rp = 0;
    raw[rp++] = 0x23u; /* TP_S2C.TERMINAL_OUTPUT */
    raw[rp++] = (uint8_t)(slot & 0xffu);
    rp += write_varuint_c(raw + rp, (uint32_t)payload_len);
    if (payload_len > 0) {
        memcpy(raw + rp, payload, payload_len);
        rp += payload_len;
    }

    if (use_lz4 && rp >= 1536u && rp <= TP3_LZ4_MAX_BYTES) {
        int use_gen = (rp <= 0x3ffffu);
        uint32_t gen_mask = 0;
        if (use_gen) {
            g_block_gen = (g_block_gen + 1u) & 0x3fffu;
            if (g_block_gen == 0) {
                memset(g_block_hash, 0, sizeof(g_block_hash));
                g_block_gen = 1u;
            }
            gen_mask = g_block_gen << 18;
        } else {
            memset(g_block_hash, 0, sizeof(g_block_hash));
        }
        uint8_t len_buf[5];
        size_t len_sz = write_varuint_c(len_buf, (uint32_t)rp);
        size_t comp_len = lz4_compress_range(raw, 0, rp, g_block_hash, use_gen, gen_mask, dst + 2u + len_sz);
        if (comp_len + len_sz < rp) {
            dst[0] = 0x54u; /* TP_MAGIC */
            dst[1] = 0x02u | 0x08u; /* TP_COMP_LZ4 | TP_FLAG_V3 */
            memcpy(dst + 2u, len_buf, len_sz);
            napi_value out_v = NULL;
            napi_create_uint32(env, (uint32_t)(2u + len_sz + comp_len), &out_v);
            return out_v;
        }
    }
    dst[0] = 0x54u;
    dst[1] = 0x08u; /* TP_COMP_NONE | TP_FLAG_V3 */
    memcpy(dst + 2u, raw, rp);
    napi_value out_v = NULL;
    napi_create_uint32(env, (uint32_t)(2u + rp), &out_v);
    return out_v;
}

/* --------------------------------------------------------------------------
 * Persistent libzstd ZSTD_CCtx / ZSTD_CDict / ZSTD_DCtx / ZSTD_DDict via dlopen
 * Eliminates per-frame ZSTD_CCtx allocation and dictionary re-digestion (~3-5x faster).
 * -------------------------------------------------------------------------- */
typedef void *(*pfn_zstd_create_cctx)(void);
typedef size_t (*pfn_zstd_free_cctx)(void *);
typedef void *(*pfn_zstd_create_cdict)(const void *, size_t, int);
typedef size_t (*pfn_zstd_free_cdict)(void *);
typedef size_t (*pfn_zstd_compress_using_cdict)(void *, void *, size_t, const void *, size_t, const void *);
typedef void *(*pfn_zstd_create_dctx)(void);
typedef size_t (*pfn_zstd_free_dctx)(void *);
typedef void *(*pfn_zstd_create_ddict)(const void *, size_t);
typedef size_t (*pfn_zstd_free_ddict)(void *);
typedef size_t (*pfn_zstd_decompress_using_ddict)(void *, void *, size_t, const void *, size_t, const void *);
typedef unsigned (*pfn_zstd_is_error)(size_t);

static struct {
    int loaded;
    int available;
    void *dl;
    pfn_zstd_create_cctx create_cctx;
    pfn_zstd_free_cctx free_cctx;
    pfn_zstd_create_cdict create_cdict;
    pfn_zstd_free_cdict free_cdict;
    pfn_zstd_compress_using_cdict compress_cdict;
    pfn_zstd_create_dctx create_dctx;
    pfn_zstd_free_dctx free_dctx;
    pfn_zstd_create_ddict create_ddict;
    pfn_zstd_free_ddict free_ddict;
    pfn_zstd_decompress_using_ddict decompress_ddict;
    pfn_zstd_is_error is_error;
    void *cctx;
    void *cdict;
    void *dctx;
    void *ddict;
    int dict_level;
} g_zstd;

static int ensure_libzstd_loaded(void) {
    if (g_zstd.loaded) return g_zstd.available;
    g_zstd.loaded = 1;
    const char *names[] = {
        "libzstd.so.1",
        "libzstd.so",
        "libzstd.1.dylib",
        "libzstd.dylib",
        "/opt/homebrew/opt/zstd/lib/libzstd.1.dylib",
        "/opt/homebrew/lib/libzstd.1.dylib",
        "/usr/local/opt/zstd/lib/libzstd.1.dylib",
        NULL
    };
    void *h = NULL;
    for (int i = 0; names[i] != NULL; i++) {
        h = dlopen(names[i], RTLD_LAZY | RTLD_LOCAL);
        if (h) break;
    }
    if (!h) return 0;
    g_zstd.dl = h;
    g_zstd.create_cctx = (pfn_zstd_create_cctx)dlsym(h, "ZSTD_createCCtx");
    g_zstd.free_cctx = (pfn_zstd_free_cctx)dlsym(h, "ZSTD_freeCCtx");
    g_zstd.create_cdict = (pfn_zstd_create_cdict)dlsym(h, "ZSTD_createCDict");
    g_zstd.free_cdict = (pfn_zstd_free_cdict)dlsym(h, "ZSTD_freeCDict");
    g_zstd.compress_cdict = (pfn_zstd_compress_using_cdict)dlsym(h, "ZSTD_compress_usingCDict");
    g_zstd.create_dctx = (pfn_zstd_create_dctx)dlsym(h, "ZSTD_createDCtx");
    g_zstd.free_dctx = (pfn_zstd_free_dctx)dlsym(h, "ZSTD_freeDCtx");
    g_zstd.create_ddict = (pfn_zstd_create_ddict)dlsym(h, "ZSTD_createDDict");
    g_zstd.free_ddict = (pfn_zstd_free_ddict)dlsym(h, "ZSTD_freeDDict");
    g_zstd.decompress_ddict = (pfn_zstd_decompress_using_ddict)dlsym(h, "ZSTD_decompress_usingDDict");
    g_zstd.is_error = (pfn_zstd_is_error)dlsym(h, "ZSTD_isError");
    if (!g_zstd.create_cctx || !g_zstd.create_cdict || !g_zstd.compress_cdict ||
        !g_zstd.create_dctx || !g_zstd.create_ddict || !g_zstd.decompress_ddict || !g_zstd.is_error) {
        dlclose(h);
        g_zstd.dl = NULL;
        return 0;
    }
    g_zstd.cctx = g_zstd.create_cctx();
    g_zstd.dctx = g_zstd.create_dctx();
    if (!g_zstd.cctx || !g_zstd.dctx) return 0;
    g_zstd.available = 1;
    return 1;
}

static napi_value fn_zstd_init_dict(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 1) {
        napi_throw_type_error(env, NULL, "zstdInitDict(dictBuf, level?)");
        return NULL;
    }
    const uint8_t *dict = NULL;
    size_t dict_len = 0;
    int32_t level = 3;
    if (!get_bytes_view(env, args[0], &dict, &dict_len)) {
        napi_throw_type_error(env, NULL, "dictBuf must be a Buffer or TypedArray");
        return NULL;
    }
    if (argc >= 2) napi_get_value_int32(env, args[1], &level);

    bool ok = false;
    if (ensure_libzstd_loaded()) {
        if (g_zstd.cdict && g_zstd.free_cdict) g_zstd.free_cdict(g_zstd.cdict);
        if (g_zstd.ddict && g_zstd.free_ddict) g_zstd.free_ddict(g_zstd.ddict);
        g_zstd.cdict = g_zstd.create_cdict(dict, dict_len, level);
        g_zstd.ddict = g_zstd.create_ddict(dict, dict_len);
        g_zstd.dict_level = level;
        ok = (g_zstd.cdict != NULL && g_zstd.ddict != NULL);
    }
    napi_value res = NULL;
    napi_get_boolean(env, ok, &res);
    return res;
}

static napi_value fn_zstd_compress_dict_into(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "zstdCompressDictInto(src, dst)");
        return NULL;
    }
    const uint8_t *src = NULL;
    size_t src_len = 0;
    uint8_t *dst = NULL;
    size_t dst_cap = 0;
    if (!get_bytes_view(env, args[0], &src, &src_len) ||
        !get_mut_bytes_view(env, args[1], &dst, &dst_cap)) {
        napi_throw_type_error(env, NULL, "Invalid buffers for zstdCompressDictInto");
        return NULL;
    }
    uint32_t written = 0;
    if (g_zstd.available && g_zstd.cctx && g_zstd.cdict) {
        size_t n = g_zstd.compress_cdict(g_zstd.cctx, dst, dst_cap, src, src_len, g_zstd.cdict);
        if (!g_zstd.is_error(n)) {
            written = (uint32_t)n;
        }
    }
    napi_value out = NULL;
    napi_create_uint32(env, written, &out);
    return out;
}

static napi_value fn_zstd_decompress_dict(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc < 2) {
        napi_throw_type_error(env, NULL, "zstdDecompressDict(src, expectedLen)");
        return NULL;
    }
    const uint8_t *src = NULL;
    size_t src_len = 0;
    uint32_t expected_len = 0;
    if (!get_bytes_view(env, args[0], &src, &src_len) ||
        napi_get_value_uint32(env, args[1], &expected_len) != napi_ok ||
        expected_len > TP_MAX_FRAME_BYTES) {
        napi_throw_range_error(env, NULL, "Invalid zstdDecompressDict arguments");
        return NULL;
    }
    if (!g_zstd.available || !g_zstd.dctx || !g_zstd.ddict) {
        napi_throw_error(env, NULL, "Native libzstd dictionary not initialized");
        return NULL;
    }
    void *out_data = NULL;
    napi_value out_buf = NULL;
    if (napi_create_buffer(env, expected_len, &out_data, &out_buf) != napi_ok) return NULL;
    size_t n = g_zstd.decompress_ddict(g_zstd.dctx, out_data, expected_len, src, src_len, g_zstd.ddict);
    if (g_zstd.is_error(n) || n != expected_len) {
        napi_throw_error(env, NULL, "Native libzstd decompress failed or length mismatch");
        return NULL;
    }
    return out_buf;
}
#endif

static napi_value init_module(napi_env env, napi_value exports) {
    napi_property_descriptor props[] = {
        { "lz4CompressBlock", NULL, fn_lz4_compress_block, NULL, NULL, NULL, napi_default_method, NULL },
        { "lz4CompressBlockInto", NULL, fn_lz4_compress_block_into, NULL, NULL, NULL, napi_default_method, NULL },
        { "lz4DecompressBlock", NULL, fn_lz4_decompress_block, NULL, NULL, NULL, napi_default_method, NULL },
        { "createLz4StreamEncoder", NULL, fn_create_stream_encoder, NULL, NULL, NULL, napi_default_method, NULL },
        { "streamCompress", NULL, fn_stream_compress, NULL, NULL, NULL, napi_default_method, NULL },
        { "streamCompressInto", NULL, fn_stream_compress_into, NULL, NULL, NULL, napi_default_method, NULL },
        { "streamRecordUncompressed", NULL, fn_stream_record_uncompressed, NULL, NULL, NULL, napi_default_method, NULL },
        { "createLz4StreamDecoder", NULL, fn_create_stream_decoder, NULL, NULL, NULL, napi_default_method, NULL },
        { "streamDecompress", NULL, fn_stream_decompress, NULL, NULL, NULL, napi_default_method, NULL },
        { "streamAppendHistory", NULL, fn_stream_append_history, NULL, NULL, NULL, napi_default_method, NULL },
#if !defined(_WIN32)
        { "mmapShared", NULL, fn_mmap_shared, NULL, NULL, NULL, napi_default_method, NULL },
        { "mmapFd", NULL, fn_mmap_fd, NULL, NULL, NULL, napi_default_method, NULL },
        { "createMemfdShm", NULL, fn_create_memfd_shm, NULL, NULL, NULL, napi_default_method, NULL },
        { "sendFdsOverUnix", NULL, fn_send_fds_over_unix, NULL, NULL, NULL, napi_default_method, NULL },
        { "recvFdsOverUnix", NULL, fn_recv_fds_over_unix, NULL, NULL, NULL, napi_default_method, NULL },
        { "closeFd", NULL, fn_close_fd, NULL, NULL, NULL, napi_default_method, NULL },
        { "createEventFd", NULL, fn_create_eventfd, NULL, NULL, NULL, napi_default_method, NULL },
        { "signalEventFd", NULL, fn_signal_eventfd, NULL, NULL, NULL, napi_default_method, NULL },
        { "ioUringAvailable", NULL, fn_io_uring_available, NULL, NULL, NULL, napi_default_method, NULL },
        { "createShmWatcher", NULL, fn_create_shm_watcher, NULL, NULL, NULL, napi_default_method, NULL },
        { "stopShmWatcher", NULL, fn_stop_shm_watcher, NULL, NULL, NULL, napi_default_method, NULL },
        { "shmWriteFrame", NULL, fn_shm_write_frame, NULL, NULL, NULL, napi_default_method, NULL },
        { "shmReadFrameInto", NULL, fn_shm_read_frame_into, NULL, NULL, NULL, napi_default_method, NULL },
        { "encodeTerminalFrameInto", NULL, fn_encode_terminal_frame_into, NULL, NULL, NULL, napi_default_method, NULL },
        { "zstdInitDict", NULL, fn_zstd_init_dict, NULL, NULL, NULL, napi_default_method, NULL },
        { "zstdCompressDictInto", NULL, fn_zstd_compress_dict_into, NULL, NULL, NULL, napi_default_method, NULL },
        { "zstdDecompressDict", NULL, fn_zstd_decompress_dict, NULL, NULL, NULL, napi_default_method, NULL },
#endif
    };
    napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init_module)
