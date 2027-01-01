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
# Rust programs that bundled plugins run, as <program>:<crate folder>. They ship beside hexu-server.
PLUGIN_HELPERS := hexu-parquet:parquet/writer hexu-agent-freeze:agent-freeze/server
PLUGIN_HELPER_MANIFESTS = $(wildcard $(foreach helper,$(PLUGIN_HELPERS),$(PLUGINS_DIR)/$(lastword $(subst :, ,$(helper)))/Cargo.toml))

define sha256_beside
	cd "$(DIST_DIR)" && $(SHA256SUM) "$(notdir $(1))" > "$(notdir $(1)).sha256"
endef

dist: porffor-dist
porffor-dist: porffor-cli porffor-supervisor porffor-worker
	$(MAKE) porffor-package
	$(if $(MUSL_LIBS),tail -n +1 "$(PORFFOR_DIR)/LICENSE" "$(MUSL_LIBS)/licenses"/* | sed 's|^==> .*/|==> |' > "$(DIST_DIR)/licenses-$(HOST_NAME).txt" && $(NODE) "$(ROOT)/scripts/single-licenses.ts" "$(SINGLE_RUST_TARGET)" $(PLUGIN_HELPER_MANIFESTS) >> "$(DIST_DIR)/licenses-$(HOST_NAME).txt")

gateway:
	mkdir -p "$(BUILD_DIR)/porffor"
	CARGO_TARGET_DIR="$(LAUNCHER_TARGET_DIR)" $(SINGLE_RUST_ENV) $(CARGO) build --release --locked \
	  --bin hexu-server --bin hexu-paseo-wasm --manifest-path "$(ROOT_NATIVE)/Cargo.toml" --target "$(SINGLE_RUST_TARGET)"
	cp "$(LAUNCHER_TARGET_DIR)/$(SINGLE_RUST_TARGET)/release/hexu-server$(EXE)" "$(BUILD_DIR)/porffor/"
	cp "$(LAUNCHER_TARGET_DIR)/$(SINGLE_RUST_TARGET)/release/hexu-paseo-wasm$(EXE)" "$(BUILD_DIR)/porffor/"

porffor-package: $(if $(PORFFOR_PREPARED_CORE),gateway,porffor-web-ui)
	@mkdir -p "$(DIST_DIR)"
	@set -eu; \
	  stage=$$(mktemp -d "$(DIST_DIR)/.porffor-package.XXXXXX"); \
	  trap 'rm -rf "$$stage"' EXIT; \
	  dest="$$stage/files"; \
	  mkdir -p "$$dest"; \
	  $(if $(PORFFOR_PREPARED_CORE),\
	  cp -P -R "$(PORFFOR_PREPARED_CORE)/." "$$dest"/; \
	  rm -f "$$dest/licenses-native.txt" "$$dest/esbuild-api.cjs"; \
	  cp "$(BUILD_DIR)/porffor/hexu-server$(EXE)" "$$dest/"; \
	  $(if $(EXE),cp "$$dest/hexu-server.exe" "$$dest/paseo.exe",ln -s hexu-server "$$dest/paseo");, \
	  $(call copy_porffor_assets,$$dest) \
	  cp -R "$(PORFFOR_WEB_UI_DIR)" "$$dest/web-ui"; \
	  cp -R "$(BUILD_DIR)/porffor/plugin-runtime" "$$dest/"; \
	  cp -P $(addprefix "$(BUILD_DIR)/porffor/",hexu-server$(EXE) paseo$(EXE) hexu-paseo$(EXE) hexu-paseo-daemon$(EXE) hexu-paseo-worker$(EXE) hexu-paseo-terminal-worker$(EXE) $(PORFFOR_PTY_LIB) $(PORFFOR_SPEECH_FILES)) "$$dest/"; \
	  $(if $(MUSL_LIBS),cp -R "$(MUSL_LIBS)/licenses" "$$dest/"; cp "$(GLIBC_LIBS)/licenses"/* "$$dest/licenses/"; cp "$(PORFFOR_DIR)/LICENSE" "$$dest/licenses/porffor-LICENSE";)) \
	  cp "$(BUILD_DIR)/porffor/hexu-paseo-wasm$(EXE)" "$$dest/"; \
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
	  runtime_native=$$($(if $(EXE),cygpath -m "$$dest/plugin-runtime",printf '%s' "$$dest/plugin-runtime")); \
	  $(NODE) "$(ROOT_NATIVE)/scripts/stage-plugin-ui-compiler.ts" "$$runtime_native"; \
	  if [ -d "$(PLUGINS_DIR)" ]; then \
	    dest_native=$$($(if $(EXE),cygpath -m "$$dest",printf '%s' "$$dest")); \
	    plugins_native=$$($(if $(EXE),cygpath -m "$(PLUGINS_DIR)",printf '%s' "$(PLUGINS_DIR)")); \
	    $(NODE) "$(ROOT_NATIVE)/scripts/stage-bundled-plugins.ts" "$$plugins_native" "$$dest_native/plugins"; \
	    $(PORF_ENV) HEXU_PASEO_DIR="$(PASEO_NATIVE)" PORF_ENTRY="$(PORFFOR_DIR_NATIVE)/runtime/index.js" PORFFOR_JOBS="$(PORFFOR_JOBS)" $(NODE) "$(ROOT_NATIVE)/scripts/precompile-bundled-plugins.ts" "$$dest_native" "$$plugins_native"; \
	    for helper in $(PLUGIN_HELPERS); do \
	      manifest="$$plugins_native/$${helper#*:}/Cargo.toml"; \
	      if [ ! -f "$$manifest" ]; then continue; fi; \
	      CARGO_PROFILE_RELEASE_STRIP=true CARGO_TARGET_DIR="$(LAUNCHER_TARGET_DIR)" $(SINGLE_RUST_ENV) $(CARGO) build --release --locked \
	        --manifest-path "$$manifest" --target "$(SINGLE_RUST_TARGET)"; \
	      cp "$(LAUNCHER_TARGET_DIR)/$(SINGLE_RUST_TARGET)/release/$${helper%%:*}$(EXE)" "$$dest/"; \
	    done; \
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
	$(if $(and $(MUSL_LIBS),$(PORFFOR_PREPARED_CORE)),cp "$(PORFFOR_PREPARED_CORE)/licenses-native.txt" "$(DIST_DIR)/licenses-$(HOST_NAME).txt" && $(NODE) "$(ROOT)/scripts/single-licenses.ts" "$(SINGLE_RUST_TARGET)" $(PLUGIN_HELPER_MANIFESTS) >> "$(DIST_DIR)/licenses-$(HOST_NAME).txt")
