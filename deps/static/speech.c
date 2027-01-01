// The functions of libhexu-paseo-sherpa for a static speech worker. See programs.c.
#include <sys/stat.h>

#define SHERPA(F) \
  F(sx_last_error) \
  F(sx_config_new) \
  F(sx_config_free) \
  F(sx_config_set_string) \
  F(sx_config_set_number) \
  F(sx_vad_create) \
  F(sx_vad_destroy) \
  F(sx_vad_accept_waveform) \
  F(sx_vad_is_detected) \
  F(sx_vad_is_empty) \
  F(sx_vad_flush) \
  F(sx_vad_reset) \
  F(sx_cb_create) \
  F(sx_cb_destroy) \
  F(sx_cb_push) \
  F(sx_cb_get) \
  F(sx_cb_pop) \
  F(sx_cb_size) \
  F(sx_cb_head) \
  F(sx_cb_reset) \
  F(sx_asr_create) \
  F(sx_asr_destroy) \
  F(sx_asr_stream_create) \
  F(sx_asr_stream_destroy) \
  F(sx_asr_stream_set_option) \
  F(sx_asr_accept_waveform) \
  F(sx_asr_decode) \
  F(sx_asr_result_json) \
  F(sx_online_asr_create) \
  F(sx_online_asr_destroy) \
  F(sx_online_asr_stream_create) \
  F(sx_online_asr_stream_destroy) \
  F(sx_online_asr_stream_set_option) \
  F(sx_online_asr_accept_waveform) \
  F(sx_online_asr_input_finished) \
  F(sx_online_asr_is_ready) \
  F(sx_online_asr_decode) \
  F(sx_online_asr_result_json) \
  F(sx_tts_create) \
  F(sx_tts_destroy) \
  F(sx_tts_sample_rate) \
  F(sx_tts_num_speakers) \
  F(sx_tts_job_length) \
  F(sx_tts_job_sample_rate) \
  F(sx_tts_job_copy) \
  F(sx_tts_job_error) \
  F(sx_tts_job_release) \
  F(sx_tts_generate_start) \
  F(sx_tts_job_status)

#define DECLARE(name) extern void name(void);
SHERPA(DECLARE)

const struct { const char *library, *name; void (*function)(void); } porf_ffi_linked[] = {
#define ROW(name) { "libhexu-paseo-sherpa.so", #name, name },
  SHERPA(ROW)
#undef ROW
#define ROW(name) { "libpaseo-sherpa.so", #name, name },
  SHERPA(ROW)
  { 0 },
};
