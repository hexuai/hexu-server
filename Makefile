# hexu-server: native background service and Porffor AOT packaging.
.DEFAULT_GOAL := porffor-cli

ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
PASEO ?= $(abspath $(or $(HEXU_PASEO_DIR),$(ROOT)/../hexu-paseo))
PLUGINS_DIR ?= $(abspath $(or $(HEXU_PLUGINS_DIR),$(ROOT)/../hexu/plugins))
export HEXU_PASEO_DIR := $(PASEO)
PORFFOR_PATCH_DIR := $(ROOT)/porffor/patches
NODE_MOD_PATCH_DIR := $(ROOT)/porffor/node-modules-patches
BUILD_DIR := $(ROOT)/builds
DIST_DIR := $(ROOT)/dist

PORFFOR_REPO ?= https://github.com/CanadaHonk/porffor.git
PORFFOR_REVISION := $(shell cat "$(ROOT)/porffor-revision")
PORFFOR_KEY := $(shell cat "$(ROOT)/porffor-revision" "$(PORFFOR_PATCH_DIR)"/*.patch | git hash-object --stdin | cut -c1-12)
PORFFOR_DIR ?= $(ROOT)/.scratch/porffor/$(PORFFOR_KEY)
PORF ?= $(PORF_ENV) $(NODE) --max-old-space-size=8192 $(if $(EXE),,--stack-size=4096) --experimental-import-text $(PORFFOR_DIR)/runtime/index.js
PORFFOR_JOBS ?= 4
PORFFOR_OPT ?= -Oz -s -j=$(PORFFOR_JOBS)
PORFFOR_SUPERVISOR_OPT ?= -Os -s -j=$(PORFFOR_JOBS)
PORFFOR_WORKER_OPT ?= -O2 -s -j=$(PORFFOR_JOBS) --compress-data
NPM ?= npm
NODE ?= node
ZIG ?= zig
CARGO ?= cargo
LAUNCHER_TARGET_DIR ?= $(BUILD_DIR_NATIVE)/launcher-target
PYTHON ?= python3
SHA256SUM := $(if $(shell command -v sha256sum 2>/dev/null),sha256sum,shasum -a 256)

UNAME_S := $(shell uname -s)
UNAME_M := $(shell uname -m)
ifeq ($(UNAME_S),Linux)
  ifeq ($(UNAME_M),x86_64)
    HOST_TARGET := x86_64-linux-gnu
    HOST_NAME := linux-x64
  else ifeq ($(UNAME_M),aarch64)
    HOST_TARGET := aarch64-linux-gnu
    HOST_NAME := linux-arm64
  else ifeq ($(UNAME_M),arm64)
    HOST_TARGET := aarch64-linux-gnu
    HOST_NAME := linux-arm64
  endif
else ifeq ($(UNAME_S),Darwin)
  ifeq ($(UNAME_M),arm64)
    HOST_TARGET := aarch64-apple-darwin
    HOST_NAME := darwin-arm64
  else ifeq ($(UNAME_M),x86_64)
    HOST_TARGET := x86_64-apple-darwin
    HOST_NAME := darwin-x64
  endif
else ifneq ($(filter Windows_NT MINGW% MSYS%,$(UNAME_S)),)
  HOST_TARGET := x86_64-windows-gnu
  HOST_NAME := windows-x64
  EXE := .exe
endif
EXE ?=
ROOT_NATIVE := $(if $(EXE),$(shell cygpath -m "$(ROOT)"),$(ROOT))
PASEO_NATIVE := $(if $(EXE),$(shell cygpath -m "$(PASEO)"),$(PASEO))
DIST_DIR_NATIVE := $(if $(EXE),$(shell cygpath -m "$(DIST_DIR)"),$(DIST_DIR))
BUILD_DIR_NATIVE := $(if $(EXE),$(shell cygpath -m "$(BUILD_DIR)"),$(BUILD_DIR))
PORFFOR_DIR_NATIVE := $(if $(EXE),$(shell cygpath -m "$(PORFFOR_DIR)"),$(PORFFOR_DIR))

ifndef HOST_TARGET
  $(error unsupported host $(UNAME_S)/$(UNAME_M); set HOST_TARGET and HOST_NAME)
endif

ifeq ($(UNAME_S),Linux)
  STATIC_KEY := $(shell cat "$(ROOT)/deps/static/sources.sha256" "$(ROOT)/scripts/static-libs.sh" "$(ROOT)"/deps/static/*.patch | git hash-object --stdin | cut -c1-12)
  MUSL_TARGET := $(HOST_TARGET:-gnu=-musl)
  MUSL_LIBS := $(BUILD_DIR)/static/$(MUSL_TARGET)-$(STATIC_KEY)
  LINKED_LIB := $(MUSL_LIBS)/lib/libporf-linked.a
  MUSL_CC := ZIG="$(ZIG)" ZIG_TARGET="$(MUSL_TARGET)" "$(ROOT)/scripts/zig-cc.sh"
  PORF_ENV = PKG_CONFIG_PATH= PKG_CONFIG_LIBDIR="$(MUSL_LIBS)/lib/pkgconfig" ZIG="$(ZIG)" ZIG_TARGET="$(MUSL_TARGET)" \
    CC="$(ROOT)/scripts/zig-cc.sh" CXX="$(ROOT)/scripts/zig-cc.sh c++" CC_FLAGS=-DPORF_FFI_LINKED \
    CC_LIBS="-static -L$(MUSL_LIBS)/lib -lporf-linked -lsqlite3"

$(MUSL_LIBS)/.ready:
	ZIG="$(ZIG)" ZIG_TARGET="$(MUSL_TARGET)" CC="$(ROOT)/scripts/zig-cc.sh" \
	  "$(ROOT)/scripts/static-libs.sh" "$(MUSL_LIBS)" libuv openssl zlib brotli zstd sqlite licenses
	touch "$@"

$(LINKED_LIB): $(ROOT)/deps/static/programs.c $(ROOT)/deps/static/sqlite-checkpoint.c $(ROOT)/deps/pty/pty.c $(MUSL_LIBS)/.ready
	rm -rf "$@" "$(@D)/linked"
	mkdir -p "$(@D)/linked"
	cd "$(@D)/linked" && $(MUSL_CC) -std=c11 -Os -Wall -Wextra -ffunction-sections -fdata-sections -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident -I"$(MUSL_LIBS)/include" -c "$(ROOT)/deps/static/programs.c" "$(ROOT)/deps/static/sqlite-checkpoint.c" "$(ROOT)/deps/pty/pty.c"
	ar rcs "$@" "$(@D)"/linked/*.o
endif

.PHONY: help host daemon dist porffor-dist porffor-package porffor-compiler porffor-latest porffor-smoke patches backend-build clean

help:
	@echo "host binary:  hexu-server-$(HOST_NAME)$(EXE) ($(HOST_TARGET))"
	@echo "output dir:   $(BUILD_DIR)"
	@echo
	@echo "make porffor-compiler   fetch, patch, and precompile pinned Porffor"
	@echo "make porffor-smoke      run native Porffor compiler/runtime smoke checks"
	@echo "make porffor-deps       install backend npm dependencies in $(PASEO)"
	@echo "make porffor-cli        compile hexu-server CLI entrypoint"
	@echo "make daemon             compile supervisor, daemon worker, terminal and speech workers"
	@echo "make dist               package self-extracting hexu-server-$(HOST_NAME)$(EXE) in $(DIST_DIR)"
	@echo "make clean              delete build and dist outputs"

porffor-compiler: $(PORFFOR_DIR)/.ready $(LINKED_LIB)
$(PORFFOR_DIR)/.ready:
	git init -q "$(PORFFOR_DIR)"
	git -C "$(PORFFOR_DIR)" config core.autocrlf false
	git -C "$(PORFFOR_DIR)" fetch -q --depth=1 $(PORFFOR_REPO) $(PORFFOR_REVISION)
	git -C "$(PORFFOR_DIR)" checkout -q --force --detach $(PORFFOR_REVISION)
	@set -e; for patch in "$(PORFFOR_PATCH_DIR)"/*.patch; do git -C "$(PORFFOR_DIR)" apply "$$patch"; done
	cd "$(PORFFOR_DIR)" && $(NODE) --experimental-import-text compiler/precompile.js
	touch "$@"

porffor-latest:
	@set -eu; line=$$(git ls-remote --tags $(PORFFOR_REPO) 'alpha-*' | sed 's|refs/tags/||' | sort -k2 -V | tail -1); \
	  test -n "$$line"; echo "latest Porffor release: $$line"; \
	  printf '%s\n' "$$line" | cut -f1 > "$(ROOT)/porffor-revision"
	$(MAKE) porffor-smoke

porffor-smoke: porffor-regexp-check porffor-event-loop-delay-check porffor-signal-check \
  porffor-async-return-check porffor-call-return-type-check porffor-sqlite-check porffor-web-stream-check porffor-stdio-check \
  porffor-fs-watch-check porffor-readline-check porffor-child-process-check porffor-generator-gc-check \
  porffor-gc-pause-check porffor-node-parity-check

host: porffor-cli
daemon: porffor-supervisor porffor-worker

$(PASEO)/package.json:
	@echo "Missing hexu-paseo checkout at $(PASEO). Clone maci0/hexu-paseo beside hexu-server or set HEXU_PASEO_DIR." >&2
	@exit 1

define apply_node_mod_patches
	@set -e; for patch in "$(1)"/*.patch; do \
	  if ! git -C "$(PASEO)" apply --reverse --check "$$patch" 2>/dev/null; then \
	    git -C "$(PASEO)" apply "$$patch"; \
	  fi; \
	done
endef

patches:
	$(call apply_node_mod_patches,$(NODE_MOD_PATCH_DIR))

backend-build: $(PASEO)/package.json
	cd $(PASEO) && { $(NPM) run build --workspace=@getpaseo/protocol & protocol=$$!; \
	  $(NPM) run build --workspace=@getpaseo/relay & relay=$$!; \
	  $(NPM) run build --workspace=@getpaseo/highlight & highlight=$$!; \
	  wait $$protocol && wait $$relay && wait $$highlight; }
	cd $(PASEO) && $(NPM) run build:only --workspace=@getpaseo/client
	cd $(PASEO) && $(NPM) run build --workspace=@getpaseo/plugin
	cd $(PASEO) && $(NPM) run build --workspace=@getpaseo/server
	cd "$(PASEO)" && $(NPM) run postinstall

.PHONY: porffor-deps porffor-patches porffor-build porffor-cli porffor-supervisor porffor-worker
porffor-deps: $(PASEO)/package.json
	cd "$(PASEO)" && $(NPM) ci --allow-remote=root --include-workspace-root --ignore-scripts --no-audit --no-fund \
	  --workspace=@getpaseo/app --workspace=@getpaseo/builtin-plugins --workspace=@getpaseo/cli --workspace=@getpaseo/client \
	  --workspace=@getpaseo/highlight --workspace=@getpaseo/plugin \
	  --workspace=@getpaseo/protocol --workspace=@getpaseo/relay \
	  --workspace=@getpaseo/server

porffor-patches: $(PASEO)/package.json patches
porffor-build: porffor-compiler porffor-patches
	$(if $(PASEO_IS_BUILT),,$(MAKE) backend-build)

.PHONY: gateway-sources gateway
gateway-sources: porffor-build
	$(NODE) "$(ROOT_NATIVE)/scripts/stage-gateway.ts" "$(PASEO_NATIVE)"

gateway:
	mkdir -p "$(BUILD_DIR)/porffor"
	CARGO_TARGET_DIR="$(LAUNCHER_TARGET_DIR)" $(SINGLE_RUST_ENV) $(CARGO) build --release --locked \
	  --bin hexu-server --manifest-path "$(ROOT_NATIVE)/Cargo.toml" --target "$(SINGLE_RUST_TARGET)"
	cp "$(LAUNCHER_TARGET_DIR)/$(SINGLE_RUST_TARGET)/release/hexu-server$(EXE)" "$(BUILD_DIR)/porffor/"

porffor-cli: gateway-sources gateway
	mkdir -p "$(BUILD_DIR)/porffor"
	cd "$(PASEO)" && $(PORF) native $(PORFFOR_OPT) "$(BUILD_DIR_NATIVE)/gateway/packages/cli/src/index.ts" -o "$(BUILD_DIR)/porffor/hexu-paseo$(EXE)"
	cd "$(BUILD_DIR)/porffor" && $(if $(EXE),cp hexu-server.exe paseo.exe,ln -sf hexu-server paseo)
	cp "$(PASEO)/packages/server/package.json" "$(BUILD_DIR)/porffor/"

porffor-supervisor: gateway-sources
	mkdir -p "$(BUILD_DIR)/porffor"
	cd "$(PASEO)" && $(PORF) native $(PORFFOR_SUPERVISOR_OPT) "$(BUILD_DIR_NATIVE)/gateway/packages/server/scripts/supervisor-entrypoint.ts" -o "$(BUILD_DIR)/porffor/hexu-paseo-daemon$(EXE)"

PORFFOR_TERMINAL_ALIASES := "--alias:node-pty=$(ROOT_NATIVE)/porffor/smoke/pty.mjs" \
  "--alias:@xterm/headless=$(BUILD_DIR_NATIVE)/porffor/xterm/headless.js" \
  "--alias:@xterm/addon-serialize=$(BUILD_DIR_NATIVE)/porffor/xterm/addon-serialize.js" \
  "--alias:@xterm/addon-unicode-graphemes=$(BUILD_DIR_NATIVE)/porffor/xterm/addon-unicode-graphemes.js"
ifeq ($(UNAME_S),Darwin)
  PORFFOR_PTY_LIB := libhexu-paseo-pty.dylib
  PORFFOR_PTY_LINK := -dynamiclib
  PORFFOR_PTY_FLAGS := -pthread -fPIC
else ifneq ($(EXE),)
  PORFFOR_PTY_LIB := libhexu-paseo-pty.dll
  PORFFOR_PTY_LINK := -shared
  PORFFOR_PTY_FLAGS :=
endif

ifdef PORFFOR_PTY_LIB
PORFFOR_PTY_FILE := $(BUILD_DIR)/porffor/$(PORFFOR_PTY_LIB)
$(PORFFOR_PTY_FILE): $(ROOT)/deps/pty/pty.c
	mkdir -p "$(BUILD_DIR)/porffor"
	$(CC) -std=c11 -O2 -Wall -Wextra $(PORFFOR_PTY_FLAGS) $(PORFFOR_PTY_LINK) "$<" -o "$@"
endif

.PHONY: porffor-xterm porffor-terminal-worker porffor-terminal-check porffor-pty-check porffor-xterm-check
porffor-xterm:
	$(NODE) "$(PASEO)/node_modules/typescript/bin/tsc" -p "$(ROOT)/deps/xterm/tsconfig.json" --noEmit false --outDir "$(BUILD_DIR)/porffor/xterm"

porffor-pty-check: porffor-compiler $(PORFFOR_PTY_FILE)
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/pty-smoke.mjs" -o "$(BUILD_DIR)/porffor/pty-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/pty-smoke$(EXE)"

porffor-terminal-worker: porffor-build porffor-xterm $(PORFFOR_PTY_FILE)
	cd "$(PASEO)" && $(PORF) native $(PORFFOR_OPT) --compress-data $(PORFFOR_TERMINAL_ALIASES) packages/server/src/terminal/terminal-worker-process.ts -o "$(BUILD_DIR)/porffor/hexu-paseo-terminal-worker$(EXE)"
	cp -R "$(PASEO)/packages/server/src/terminal/shell-integration" "$(BUILD_DIR)/porffor/"

porffor-terminal-check: porffor-terminal-worker
	cd "$(PASEO)" && $(NODE) --import tsx "$(ROOT)/scripts/porffor-terminal-check.mjs" "$(BUILD_DIR)/porffor/hexu-paseo-terminal-worker$(EXE)"

porffor-xterm-check: porffor-compiler porffor-xterm
	$(PORF) native $(PORFFOR_OPT) $(PORFFOR_TERMINAL_ALIASES) "$(ROOT)/porffor/smoke/xterm-smoke.mjs" -o "$(BUILD_DIR)/porffor/xterm-smoke$(EXE)"
	cd "$(PASEO)" && $(NODE) --import "$(ROOT)/porffor/smoke/xterm-npm.mjs" "$(ROOT)/porffor/smoke/xterm-smoke.mjs" > "$(BUILD_DIR)/porffor/xterm-smoke.expected"
	"$(BUILD_DIR)/porffor/xterm-smoke$(EXE)" > "$(BUILD_DIR)/porffor/xterm-smoke.actual"
	diff "$(BUILD_DIR)/porffor/xterm-smoke.expected" "$(BUILD_DIR)/porffor/xterm-smoke.actual"

SHERPA_INCLUDE := $(BUILD_DIR)/porffor/sherpa-include
SHERPA_HEADER := $(SHERPA_INCLUDE)/sherpa-onnx/c-api/c-api.h
SHERPA_HEADER_SHA256 := 584fab7e0a2e5efc2655fcf181f5949bf2fb506fbec0994c042cdf57b3ed277b
ifeq ($(UNAME_S),Darwin)
  SHERPA_PLATFORM_PKG := $(PASEO)/node_modules/sherpa-onnx-$(HOST_NAME)
  PORFFOR_SPEECH_LIB := libhexu-paseo-sherpa.dylib
  PORFFOR_SPEECH_LINK := -fPIC -dynamiclib -Wl,-rpath,@loader_path -Wl,-dead_strip -Wl,-x -pthread
  PORFFOR_SPEECH_LINK_LIBS := -L"$(SHERPA_PLATFORM_PKG)" -lsherpa-onnx-c-api
  PORFFOR_SPEECH_GLOBS := libsherpa-onnx-c-api.dylib libonnxruntime*.dylib
else ifneq ($(EXE),)
  SHERPA_PLATFORM_PKG := $(PASEO)/node_modules/sherpa-onnx-win-x64
  PORFFOR_SPEECH_LIB := libhexu-paseo-sherpa.dll
  PORFFOR_SPEECH_LINK := -shared -Wl,--export-all-symbols -Wl,--gc-sections -s
  PORFFOR_SPEECH_LINK_LIBS := "$(SHERPA_PLATFORM_PKG)/sherpa-onnx-c-api.dll"
  PORFFOR_SPEECH_GLOBS := sherpa-onnx-c-api.dll onnxruntime.dll onnxruntime_providers_shared.dll
endif
PORFFOR_TRANSCRIBE_DIR := $(BUILD_DIR)/porffor/transcribe-release
PORFFOR_SPEECH_FILES := hexu-paseo-speech-worker$(EXE) $(PORFFOR_SPEECH_LIB) $(PORFFOR_SPEECH_GLOBS) hexu-paseo-transcribe$(EXE) transcribe.json
ifeq ($(UNAME_S),Linux)
  TRANSCRIBE_CXX := ZIG="$(ZIG)" ZIG_TARGET="$(HOST_TARGET).2.28" "$(ROOT)/scripts/zig-cc.sh" c++
  TRANSCRIBE_LINK := -Wl,--gc-sections -Wl,--as-needed -s -ldl
else ifeq ($(UNAME_S),Darwin)
  TRANSCRIBE_CXX := $(CXX)
  TRANSCRIBE_LINK := -Wl,-dead_strip -Wl,-x
else
  TRANSCRIBE_CXX := $(CXX)
  TRANSCRIBE_LINK := $(if $(EXE),-static -Wl,--gc-sections -s)
endif
PORFFOR_SPEECH_ALIAS := "--alias:./sherpa-onnx-node-loader.js=$(ROOT_NATIVE)/deps/sherpa/porffor.ts" \
  "--alias:transcribe-cpp=$(ROOT_NATIVE)/deps/transcribe/porffor.ts"
PORFFOR_SPEECH_ENTRY := packages/server/src/server/speech/providers/local/worker-process.ts

define copy_speech_assets
	mkdir -p "$(BUILD_DIR)/porffor/assets"
	cp "$(PASEO)/packages/server/src/server/speech/providers/local/sherpa/assets/silero_vad.onnx" "$(BUILD_DIR)/porffor/assets/"
endef

$(SHERPA_HEADER):
	mkdir -p "$(@D)"
	@set -eu; tmp=$$(mktemp "$(@D)/c-api.h.XXXXXX"); trap 'rm -f "$$tmp"' EXIT; \
	  curl -fsSL --retry 5 https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v2.0.4/sherpa-onnx/c-api/c-api.h -o "$$tmp"; \
	  printf '%s  %s\n' "$(SHERPA_HEADER_SHA256)" "$$tmp" | $(SHA256SUM) -c -; \
	  mv "$$tmp" "$@"

.PHONY: porffor-transcribe porffor-speech-worker porffor-plugin-runtime
porffor-transcribe:
	mkdir -p "$(BUILD_DIR)/porffor"
	$(NODE) "$(ROOT)/scripts/transcribe-release.ts" $(HOST_NAME) "$(PORFFOR_TRANSCRIBE_DIR)"
	cp "$(PORFFOR_TRANSCRIBE_DIR)/transcribe.json" "$(BUILD_DIR)/porffor/"
	$(TRANSCRIBE_CXX) -std=c++17 -Oz -fno-exceptions -fno-rtti -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident -ffunction-sections -fdata-sections -fvisibility=hidden -g0 -I"$(PORFFOR_TRANSCRIBE_DIR)/include" "$(ROOT)/deps/transcribe/main.cc" \
	  $(TRANSCRIBE_LINK) -o "$(BUILD_DIR)/porffor/hexu-paseo-transcribe$(EXE)"

porffor-speech-worker: porffor-transcribe
ifeq ($(UNAME_S),Linux)
GLIBC_LIBS := $(BUILD_DIR)/static/$(HOST_TARGET)-$(STATIC_KEY)
$(GLIBC_LIBS)/.ready:
	CC="$(CC)" "$(ROOT)/scripts/static-libs.sh" "$(GLIBC_LIBS)" libuv openssl zlib brotli zstd sherpa-onnx
	touch "$@"

porffor-speech-worker: PORF_ENV = PKG_CONFIG_PATH= PKG_CONFIG_LIBDIR="$(GLIBC_LIBS)/lib/pkgconfig" \
  HOST_CC="$(CC)" HOST_CXX="$(CXX)" CC="$(ROOT)/scripts/zig-cc.sh" CXX="$(ROOT)/scripts/zig-cc.sh c++" CC_FLAGS=-DPORF_FFI_LINKED \
  CC_LIBS="-static -Wl,--start-group $(GLIBC_LIBS)/speech.o $(GLIBC_LIBS)/sherpa_shim.o $(GLIBC_LIBS)/lib/*.a -Wl,--end-group -lstdc++ -lm"
porffor-speech-worker: porffor-build $(SHERPA_HEADER) $(GLIBC_LIBS)/.ready
	$(CC) -Os -ffunction-sections -fdata-sections -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident -fvisibility=hidden -c "$(ROOT)/deps/static/speech.c" -o "$(GLIBC_LIBS)/speech.o"
	$(CXX) -std=c++17 -Os -ffunction-sections -fdata-sections -fno-ident -fvisibility=hidden -I"$(SHERPA_INCLUDE)" -c "$(ROOT)/deps/sherpa/sherpa_shim.cc" -o "$(GLIBC_LIBS)/sherpa_shim.o"
	cd "$(PASEO)" && $(PORF) native $(PORFFOR_OPT) --compress-data $(PORFFOR_SPEECH_ALIAS) $(PORFFOR_SPEECH_ENTRY) -o "$(BUILD_DIR)/porffor/hexu-paseo-speech-worker"
	$(copy_speech_assets)
else
porffor-speech-worker: porffor-build $(SHERPA_HEADER)
	$(CXX) -std=c++17 -Os -ffunction-sections -fdata-sections -fno-ident $(PORFFOR_SPEECH_LINK) -I"$(SHERPA_INCLUDE)" "$(ROOT)/deps/sherpa/sherpa_shim.cc" \
	  $(PORFFOR_SPEECH_LINK_LIBS) -o "$(BUILD_DIR)/porffor/$(PORFFOR_SPEECH_LIB)"
	cp -P $(addprefix "$(SHERPA_PLATFORM_PKG)"/,$(PORFFOR_SPEECH_GLOBS)) "$(BUILD_DIR)/porffor/"
	cd "$(PASEO)" && $(PORF) native $(PORFFOR_OPT) --compress-data $(PORFFOR_SPEECH_ALIAS) $(PORFFOR_SPEECH_ENTRY) -o "$(BUILD_DIR)/porffor/hexu-paseo-speech-worker$(EXE)"
	$(copy_speech_assets)
endif

define copy_porffor_assets
mkdir -p "$(1)/assets" "$(1)/opencode/v2"; \
cp -R "$(SERVER_DIST)/builtin-plugins" "$(SERVER_DIST)/skills" "$(SERVER_DIST)/terminal/shell-integration" "$(1)/"; \
cp "$(SERVER_DIST)/server/speech/providers/local/sherpa/assets/silero_vad.onnx" "$(1)/assets/"; \
cp "$(OPENCODE_DIST)/bridge-plugin.bundle.mjs" "$(1)/opencode/"; \
cp "$(OPENCODE_DIST)/v2/bridge-plugin.bundle.mjs" "$(OPENCODE_DIST)/v2/state.mjs" "$(1)/opencode/v2/"; \
cp "$(PASEO)/LICENSE" "$(PASEO)/packages/server/package.json" "$(1)/";
endef

.PHONY: porffor-daemon-worker
porffor-daemon-worker: gateway-sources porffor-xterm
	cd "$(PASEO)" && $(PORF) native $(PORFFOR_WORKER_OPT) $(PORFFOR_TERMINAL_ALIASES) "$(BUILD_DIR_NATIVE)/gateway/packages/server/src/server/daemon-worker.ts" -o "$(BUILD_DIR)/porffor/hexu-paseo-worker$(EXE)"
	@set -eu; $(call copy_porffor_assets,$(BUILD_DIR)/porffor)

porffor-worker: porffor-terminal-worker porffor-speech-worker porffor-daemon-worker
	$(MAKE) porffor-plugin-runtime PASEO_IS_BUILT=1
	@if [ -n "$(EXE)" ]; then \
	  for dll in "$$(dirname "$$(command -v clang || command -v gcc)")/libsqlite3-0.dll" /clang64/bin/libsqlite3-0.dll /ucrt64/bin/libsqlite3-0.dll /mingw64/bin/libsqlite3-0.dll; do \
	    if [ -f "$$dll" ]; then cp "$$dll" "$(BUILD_DIR)/porffor/libsqlite3-0.dll"; break; fi; \
	  done; \
	fi

PLUGIN_RUNTIME := $(BUILD_DIR)/porffor/plugin-runtime
PLUGIN_RUNTIME_NATIVE := $(BUILD_DIR_NATIVE)/porffor/plugin-runtime
PORFFOR_DEPS_NATIVE := $(if $(EXE),$(shell cygpath -m "$(USERPROFILE)"),$(HOME))/.cache/porffor/deps

.PHONY: porffor-plugin-runtime porffor-plugin-sdk porffor-plugin-shard
porffor-plugin-sdk:
	mkdir -p "$(PORFFOR_DEPS_NATIVE)"
	$(NODE) "$(PASEO)/packages/server/scripts/build-plugin-runtime.mjs" --outdir "$(PLUGIN_RUNTIME_NATIVE)" \
	  --porffor-deps "$(PORFFOR_DEPS_NATIVE)" --revision "$(PORFFOR_KEY)"

porffor-plugin-runtime: porffor-build
	mkdir -p "$(BUILD_DIR)/runtime-bin"
	cd "$(PASEO)" && $(PORF) native $(PORFFOR_OPT) --compress-data packages/server/src/server/plugins/compiler-worker-native.ts -o "$(BUILD_DIR)/runtime-bin/hexu-paseo-plugin-compiler$(EXE)"
	cd "$(PORFFOR_DIR)" && $(PORF) native -O2 -s -j=$(PORFFOR_JOBS) --compress-data runtime/index.js -o "$(BUILD_DIR)/runtime-bin/porf$(EXE)"
	$(MAKE) porffor-plugin-sdk
	cp "$(BUILD_DIR)/runtime-bin/"* "$(PLUGIN_RUNTIME)/"

porffor-plugin-shard: porffor-build
	test -n "$$HEXU_PLUGIN_SHARD"
	$(MAKE) porffor-plugin-sdk
	$(NODE) "$(ROOT_NATIVE)/scripts/stage-bundled-plugins.ts" "$(if $(EXE),$(shell cygpath -m "$(PLUGINS_DIR)"),$(PLUGINS_DIR))" "$(BUILD_DIR_NATIVE)/porffor/plugins"
	$(PORF_ENV) HEXU_PASEO_DIR="$(PASEO_NATIVE)" PORF_ENTRY="$(PORFFOR_DIR_NATIVE)/runtime/index.js" PORFFOR_JOBS="$(PORFFOR_JOBS)" $(NODE) "$(ROOT_NATIVE)/scripts/precompile-bundled-plugins.ts" "$(BUILD_DIR_NATIVE)/porffor"

# Smoke checks
.PHONY: porffor-regexp-check porffor-node-parity-check porffor-bcrypt-check porffor-event-loop-delay-check \
  porffor-web-stream-check porffor-stdio-check porffor-signal-check porffor-fs-watch-check \
  porffor-readline-check porffor-child-process-check porffor-generator-gc-check porffor-gc-pause-check \
  porffor-async-return-check porffor-call-return-type-check porffor-sqlite-check

PORFFOR_TEST_RUNTIME_PATH ?= $(if $(EXE),$(PATH),/usr/bin:/bin)

porffor-regexp-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/regexp-smoke.mjs" -o "$(BUILD_DIR)/porffor/regexp-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/regexp-smoke$(EXE)"

porffor-node-parity-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/node-parity/main.mjs" -o "$(BUILD_DIR)/porffor/node-parity$(EXE)"
	$(NODE) "$(ROOT)/porffor/smoke/node-parity/main.mjs" > "$(BUILD_DIR)/porffor/node-parity.expected"
	"$(BUILD_DIR)/porffor/node-parity$(EXE)" > "$(BUILD_DIR)/porffor/node-parity.actual"
	diff "$(BUILD_DIR)/porffor/node-parity.expected" "$(BUILD_DIR)/porffor/node-parity.actual"

porffor-bcrypt-check: porffor-compiler porffor-patches
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "--alias:bcryptjs=$(PASEO)/node_modules/bcryptjs/index.js" "$(ROOT)/porffor/smoke/bcrypt-smoke.mjs" -o "$(BUILD_DIR)/porffor/bcrypt-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/bcrypt-smoke$(EXE)"

porffor-event-loop-delay-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/event-loop-delay-smoke.mjs" -o "$(BUILD_DIR)/porffor/event-loop-delay-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/event-loop-delay-smoke$(EXE)"

porffor-web-stream-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/scripts/porffor-web-stream-check.mjs" -o "$(BUILD_DIR)/porffor/web-stream-check$(EXE)"
	PATH="$(PORFFOR_TEST_RUNTIME_PATH)" "$(BUILD_DIR)/porffor/web-stream-check$(EXE)"

porffor-stdio-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/scripts/porffor-stdio-check.mjs" -o "$(BUILD_DIR)/porffor/stdio-check$(EXE)"
	$(PYTHON) -c 'import os, subprocess, sys; reader, writer = os.pipe(); os.close(reader); subprocess.run([sys.argv[1]], stdout=writer, check=True); os.close(writer)' "$(BUILD_DIR)/porffor/stdio-check$(EXE)"

porffor-signal-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/signal-smoke.mjs" -o "$(BUILD_DIR)/porffor/signal-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/signal-smoke$(EXE)"

porffor-fs-watch-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/fs-watch-smoke.mjs" -o "$(BUILD_DIR)/porffor/fs-watch-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/fs-watch-smoke$(EXE)"

porffor-readline-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/readline-smoke.mjs" -o "$(BUILD_DIR)/porffor/readline-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/readline-smoke$(EXE)"

porffor-child-process-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/child-process-smoke.mjs" -o "$(BUILD_DIR)/porffor/child-process-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/child-process-smoke$(EXE)"

porffor-generator-gc-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/generator-gc-smoke.mjs" -o "$(BUILD_DIR)/porffor/generator-gc-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/generator-gc-smoke$(EXE)"

porffor-gc-pause-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/porffor/smoke/gc-pause-smoke.mjs" -o "$(BUILD_DIR)/porffor/gc-pause-smoke$(EXE)"
	"$(BUILD_DIR)/porffor/gc-pause-smoke$(EXE)" 40 2000 200
	"$(BUILD_DIR)/porffor/gc-pause-smoke$(EXE)" 60 1500 1000

porffor-async-return-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/scripts/porffor-async-return-check.ts" -o "$(BUILD_DIR)/porffor/async-return-check$(EXE)"
	"$(BUILD_DIR)/porffor/async-return-check$(EXE)"

porffor-call-return-type-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/scripts/porffor-call-return-type-check.ts" -o "$(BUILD_DIR)/porffor/call-return-type-check$(EXE)"
	"$(BUILD_DIR)/porffor/call-return-type-check$(EXE)"

porffor-sqlite-check: porffor-compiler
	mkdir -p "$(BUILD_DIR)/porffor"
	$(PORF) native $(PORFFOR_OPT) "$(ROOT)/scripts/porffor-sqlite-check.mjs" -o "$(BUILD_DIR)/porffor/sqlite-check$(EXE)"
	@set -eu; dir=$$(mktemp -d); trap 'rm -rf "$$dir"' EXIT; \
	  PATH="$(PORFFOR_TEST_RUNTIME_PATH)" "$(BUILD_DIR)/porffor/sqlite-check$(EXE)" "$$dir/database.db"

PORFFOR_WEB_UI_BUILT := $(PASEO)/packages/server/dist/server/web-ui
PORFFOR_WEB_UI_DIR ?= $(PORFFOR_WEB_UI_BUILT)

.PHONY: porffor-web-ui
porffor-web-ui: $(PASEO)/package.json
ifeq ($(PORFFOR_WEB_UI_DIR),$(PORFFOR_WEB_UI_BUILT))
	cd "$(PASEO)" && $(NPM) run postinstall
	cd "$(PASEO)" && $(NPM) run build:daemon-web-ui
endif
	test -f "$(PORFFOR_WEB_UI_DIR)/index.html"

ifeq ($(UNAME_S),Linux)
  SINGLE_RUST_TARGET := $(subst -linux-,-unknown-linux-,$(MUSL_TARGET))
  SINGLE_RUST_ENV := ZIG="$(ZIG)" ZIG_TARGET="$(MUSL_TARGET)" \
    CC_$(subst -,_,$(SINGLE_RUST_TARGET))="$(ROOT)/scripts/zig-cc.sh"
else ifneq ($(EXE),)
  SINGLE_RUST_TARGET := x86_64-pc-windows-msvc
  SINGLE_RUST_ENV := env -u CC -u CXX CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS="-C target-feature=+crt-static"
else
  SINGLE_RUST_TARGET := $(HOST_TARGET)
  SINGLE_RUST_ENV := MACOSX_DEPLOYMENT_TARGET=13.0
endif

PACKAGE_LEVEL ?= 19

define sha256_beside
	cd "$(DIST_DIR)" && $(SHA256SUM) "$(notdir $(1))" > "$(notdir $(1)).sha256"
endef

dist: porffor-dist
porffor-dist: porffor-cli porffor-supervisor porffor-worker
	$(MAKE) porffor-package
	$(if $(MUSL_LIBS),tail -n +1 "$(PORFFOR_DIR)/LICENSE" "$(MUSL_LIBS)/licenses"/* | sed 's|^==> .*/|==> |' > "$(DIST_DIR)/licenses-$(HOST_NAME).txt" && $(NODE) "$(ROOT)/scripts/single-licenses.ts" "$(SINGLE_RUST_TARGET)" >> "$(DIST_DIR)/licenses-$(HOST_NAME).txt")

# Release CI builds these payload parts on independent Linux runners.
RELEASE_CORE_PART := $(BUILD_DIR)/release-core
.PHONY: release-core-cli release-core-worker release-core-sidecars release-core-runtime
release-core-cli: porffor-cli porffor-web-ui
	mkdir -p "$(RELEASE_CORE_PART)" "$(DIST_DIR)"
	cp -P $(addprefix "$(BUILD_DIR)/porffor/",hexu-server paseo hexu-paseo) "$(RELEASE_CORE_PART)/"
	cp -R "$(PORFFOR_WEB_UI_DIR)" "$(RELEASE_CORE_PART)/web-ui"
	tail -n +1 "$(PORFFOR_DIR)/LICENSE" "$(MUSL_LIBS)/licenses"/* | sed 's|^==> .*/|==> |' > "$(DIST_DIR)/licenses-$(HOST_NAME).txt"
	$(NODE) "$(ROOT)/scripts/single-licenses.ts" "$(SINGLE_RUST_TARGET)" >> "$(DIST_DIR)/licenses-$(HOST_NAME).txt"
	mkdir -p "$(RELEASE_CORE_PART)/licenses"
	cp "$(MUSL_LIBS)/licenses/"* "$(RELEASE_CORE_PART)/licenses/"
	cp "$(PORFFOR_DIR)/LICENSE" "$(RELEASE_CORE_PART)/licenses/porffor-LICENSE"

release-core-worker: porffor-daemon-worker
	mkdir -p "$(RELEASE_CORE_PART)"
	cp -R $(addprefix "$(BUILD_DIR)/porffor/",assets builtin-plugins skills shell-integration opencode LICENSE package.json hexu-paseo-worker) "$(RELEASE_CORE_PART)/"

release-core-sidecars: porffor-supervisor porffor-terminal-worker porffor-speech-worker
	mkdir -p "$(RELEASE_CORE_PART)/licenses"
	cp $(addprefix "$(BUILD_DIR)/porffor/",hexu-paseo-daemon hexu-paseo-terminal-worker $(PORFFOR_SPEECH_FILES)) "$(RELEASE_CORE_PART)/"
	cp "$(GLIBC_LIBS)/licenses/"* "$(RELEASE_CORE_PART)/licenses/"

release-core-runtime: porffor-plugin-runtime
	mkdir -p "$(RELEASE_CORE_PART)"
	cp -P -R "$(PLUGIN_RUNTIME)" "$(RELEASE_CORE_PART)/"

porffor-package: $(if $(PORFFOR_PREPARED_CORE),,porffor-web-ui)
	@mkdir -p "$(DIST_DIR)"
	@set -eu; \
	  stage=$$(mktemp -d "$(DIST_DIR)/.porffor-package.XXXXXX"); \
	  trap 'rm -rf "$$stage"' EXIT; \
	  dest="$$stage/files"; \
	  mkdir -p "$$dest"; \
	  $(if $(PORFFOR_PREPARED_CORE),cp -P -R "$(PORFFOR_PREPARED_CORE)/." "$$dest"/;, \
	  $(call copy_porffor_assets,$$dest) \
	  cp -R "$(PORFFOR_WEB_UI_DIR)" "$$dest/web-ui"; \
	  cp -R "$(BUILD_DIR)/porffor/plugin-runtime" "$$dest/"; \
	  cp -P $(addprefix "$(BUILD_DIR)/porffor/",hexu-server$(EXE) paseo$(EXE) hexu-paseo$(EXE) hexu-paseo-daemon$(EXE) hexu-paseo-worker$(EXE) hexu-paseo-terminal-worker$(EXE) $(PORFFOR_PTY_LIB) $(PORFFOR_SPEECH_FILES)) "$$dest/"; \
	  if [ -n "$(EXE)" ]; then \
	    clang_bin=$$(dirname "$$(command -v clang)"); \
	    cp "$$clang_bin/libc++.dll" "$$clang_bin/libunwind.dll" "$$clang_bin/libz-1.dll" "$$dest/"; \
	    cp "$$dest/libc++.dll" "$$dest/libunwind.dll" "$$dest/plugin-runtime/"; \
	    licenses="$$clang_bin/../share/licenses"; \
	    libcxx_license="$$licenses/libc++-runtime/LICENSE"; \
	    if [ ! -f "$$libcxx_license" ]; then libcxx_license="$$licenses/libc++/LICENSE"; fi; \
	    mkdir -p "$$dest/licenses"; \
	    cp "$$libcxx_license" "$$dest/licenses/libc++-LICENSE"; \
	    cp "$$licenses/libunwind/LICENSE" "$$dest/licenses/libunwind-LICENSE"; \
	    cp "$$licenses/zlib/LICENSE" "$$dest/licenses/zlib-LICENSE"; \
	    if [ -f "$(BUILD_DIR)/porffor/libsqlite3-0.dll" ]; then cp "$(BUILD_DIR)/porffor/libsqlite3-0.dll" "$$dest/"; fi; \
	  fi; \
	  $(if $(MUSL_LIBS),cp -R "$(MUSL_LIBS)/licenses" "$$dest/"; cp "$(GLIBC_LIBS)/licenses"/* "$$dest/licenses/"; cp "$(PORFFOR_DIR)/LICENSE" "$$dest/licenses/porffor-LICENSE";)) \
	  if [ -d "$(PLUGINS_DIR)" ]; then \
	    dest_native=$$($(if $(EXE),cygpath -m "$$dest",printf '%s' "$$dest")); \
	    plugins_native=$$($(if $(EXE),cygpath -m "$(PLUGINS_DIR)",printf '%s' "$(PLUGINS_DIR)")); \
	    $(NODE) "$(ROOT_NATIVE)/scripts/stage-bundled-plugins.ts" "$$plugins_native" "$$dest_native/plugins"; \
	    $(PORF_ENV) HEXU_PASEO_DIR="$(PASEO_NATIVE)" PORF_ENTRY="$(PORFFOR_DIR_NATIVE)/runtime/index.js" PORFFOR_JOBS="$(PORFFOR_JOBS)" $(NODE) "$(ROOT_NATIVE)/scripts/precompile-bundled-plugins.ts" "$$dest_native" "$$plugins_native"; \
	  fi; \
	  tar -C "$$dest" -cf - . | zstd -q -$(PACKAGE_LEVEL) --long=23 -T$(PORFFOR_JOBS) -o "$$stage/payload"; \
	  $(SHA256SUM) < "$$stage/payload" | cut -c1-16 > "$$stage/payload-id"; \
	  cd "$$stage"; \
	  payload_dir=$$($(if $(EXE),cygpath -am .,pwd)); \
	  HEXU_SERVER_PAYLOAD="$$payload_dir/payload" HEXU_SERVER_PAYLOAD_ID="$$payload_dir/payload-id" \
	    CARGO_TARGET_DIR="$(LAUNCHER_TARGET_DIR)" $(SINGLE_RUST_ENV) $(CARGO) build --release --locked \
	    --bin hexu-server-launcher --manifest-path "$(ROOT_NATIVE)/Cargo.toml" --target "$(SINGLE_RUST_TARGET)"; \
	  cp "$(LAUNCHER_TARGET_DIR)/$(SINGLE_RUST_TARGET)/release/hexu-server-launcher$(EXE)" "$(DIST_DIR_NATIVE)/hexu-server-$(HOST_NAME)$(EXE)"
	$(call sha256_beside,hexu-server-$(HOST_NAME)$(EXE))

SERVER_DIST := $(PASEO)/packages/server/dist/server
OPENCODE_DIST := $(SERVER_DIST)/server/agent/providers/opencode

clean:
	rm -rf "$(BUILD_DIR)" "$(DIST_DIR)"
