// hexu-paseo-transcribe: runs speech to text with a precompiled libtranscribe, opened at run time so that
// building needs only its header. A program of its own, as the static Linux speech worker cannot load one.
//   hexu-paseo-transcribe <library-dir> <version> <model.gguf> <auto|gpu|cpu>
// Each reply is "ok <bytes>\n" or "err <bytes>\n" and that many bytes. The first says whether the model
// loaded. Then each request is "run <samples> <language or -> <CPU threads>\n" and the samples as 32-bit floats.
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#else
#include <dlfcn.h>
#include <unistd.h>
#endif
#include "transcribe.h"

#define TX_SYMBOLS(X)                                                                        \
  X(transcribe_status_string) X(transcribe_version) X(transcribe_init_backends)              \
  X(transcribe_device_count) X(transcribe_device_get) X(transcribe_device_info_init)         \
  X(transcribe_device_get_info) X(transcribe_model_load_params_init)                         \
  X(transcribe_model_load_file) X(transcribe_model_free) X(transcribe_session_params_init)   \
  X(transcribe_session_init) X(transcribe_session_free) X(transcribe_run_params_init)        \
  X(transcribe_run) X(transcribe_full_text)

namespace {
#define TX_DECLARE(name) decltype(&::name) p_##name = nullptr;
TX_SYMBOLS(TX_DECLARE)
std::string last_error;

struct Model {
  transcribe_model *model = nullptr;
};

bool fail(const std::string &message) {
  last_error = message;
  return false;
}

bool check(transcribe_status status, const char *what) {
  return status == TRANSCRIBE_OK ? true : fail(std::string(what) + ": " + p_transcribe_status_string(status));
}

bool find_gpu(transcribe_device_t *out) {
  for (auto wanted : {TRANSCRIBE_DEVICE_TYPE_GPU, TRANSCRIBE_DEVICE_TYPE_IGPU}) {
    for (int i = 0; i < p_transcribe_device_count(); i++) {
      transcribe_device_info info;
      p_transcribe_device_info_init(&info);
      auto device = p_transcribe_device_get(i);
      if (p_transcribe_device_get_info(device, &info) == TRANSCRIBE_OK && info.device_type == wanted) {
        *out = device;
        return true;
      }
    }
  }
  return false;
}

/** Loads libtranscribe and its ggml backends from `dir`. `version` must match, as the ABI may change. */
bool open_library(const std::string &dir, const char *version) {
#ifdef _WIN32
  std::string path = dir + "\\transcribe.dll";
  HMODULE library = LoadLibraryExA(path.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
  if (!library) return fail("cannot load " + path);
#define TX_LOAD(name) \
  if (!(p_##name = reinterpret_cast<decltype(p_##name)>(GetProcAddress(library, #name)))) return fail("missing " #name);
#else
#ifdef __APPLE__
  std::string path = dir + "/libtranscribe.dylib";
#else
  std::string path = dir + "/libtranscribe.so";
#endif
  void *library = dlopen(path.c_str(), RTLD_NOW | RTLD_GLOBAL);
  if (!library) return fail(dlerror());
#define TX_LOAD(name) \
  if (!(p_##name = reinterpret_cast<decltype(p_##name)>(dlsym(library, #name)))) return fail("missing " #name);
#endif
  TX_SYMBOLS(TX_LOAD)
  if (std::strcmp(p_transcribe_version(), version) != 0) {
    return fail(std::string("libtranscribe is ") + p_transcribe_version() + ", expected " + version);
  }
  return check(p_transcribe_init_backends(dir.c_str()), "backends");
}

bool load_model(const char *path, const std::string &device, Model *out) {
  transcribe_model_load_params params;
  p_transcribe_model_load_params_init(&params);
  if (device == "cpu") params.backend = TRANSCRIBE_BACKEND_CPU;
  if (device == "gpu") find_gpu(&params.device);
  return check(p_transcribe_model_load_file(path, &params, &out->model), "load model");
}

/** `threads` counts the CPU threads. 0 is the default of the library. */
bool transcribe(Model *model, const std::vector<float> &pcm, const char *language, int threads, std::string *text) {
  transcribe_session_params options;
  p_transcribe_session_params_init(&options);
  options.n_threads = threads;
  transcribe_session *session = nullptr;
  if (!check(p_transcribe_session_init(model->model, &options, &session), "session")) return false;
  transcribe_run_params params;
  p_transcribe_run_params_init(&params);
  if (std::strcmp(language, "-") != 0) params.language = language;
  bool ok = check(p_transcribe_run(session, pcm.data(), static_cast<int>(pcm.size()), &params), "transcribe");
  if (ok) *text = p_transcribe_full_text(session);
  p_transcribe_session_free(session);
  return ok;
}

void reply(FILE *out, bool ok, const std::string &body) {
  std::fprintf(out, "%s %zu\n", ok ? "ok" : "err", body.size());
  std::fwrite(body.data(), 1, body.size(), out);
  std::fflush(out);
}
}  // namespace

int main(int argc, char **argv) {
  // Replies keep the real stdout. Anything a backend prints there goes to stderr instead.
#ifdef _WIN32
  FILE *out = _fdopen(_dup(1), "wb");
  _dup2(2, 1);
  _setmode(0, _O_BINARY);
#else
  FILE *out = fdopen(dup(1), "wb");
  dup2(2, 1);
#endif
  Model model;
  if (argc != 5 || !open_library(argv[1], argv[2]) || !load_model(argv[3], argv[4], &model)) {
    reply(out, false, argc == 5 ? last_error : "usage: hexu-paseo-transcribe <library-dir> <version> <model> <device>");
    return 1;
  }
  reply(out, true, "");
  int samples = 0;
  int threads = 0;
  char language[16];
  while (std::scanf("run %d %15s %d", &samples, language, &threads) == 3 && std::getchar() == '\n' && samples >= 0) {
    std::vector<float> pcm(samples);
    if (std::fread(pcm.data(), sizeof(float), pcm.size(), stdin) != pcm.size()) break;
    std::string text;
    bool ok = transcribe(&model, pcm, language, threads, &text);
    reply(out, ok, ok ? text : last_error);
  }
  p_transcribe_model_free(model.model);
  return 0;
}
