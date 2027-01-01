#!/bin/bash
# Builds libraries of deps/static/sources.sha256 as static archives, for programs that need no
# library of the system.
#
# Usage: CC=<compiler> scripts/static-libs.sh <folder> <library>...
set -euo pipefail
shopt -s inherit_errexit
root=$(cd "$(dirname "$0")/.." && pwd)
prefix=$1
shift
work=$prefix.work
sources=$(dirname "$prefix")/sources
rm -rf "$prefix" "$work"
mkdir -p "$prefix/lib/pkgconfig" "$prefix/include" "$prefix/licenses" "$work" "$sources"
prefix=$(cd "$prefix" && pwd)
export CC=${CC:-cc} CFLAGS="-O2 -ffunction-sections -fdata-sections -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident"
export CXXFLAGS="$CFLAGS"
jobs=${JOBS:-4}

# Downloads the one source whose address contains the text. Prints its path.
source_file() {
  local sum url file part
  read -r sum url < <(grep -- "$1" "$root/deps/static/sources.sha256")
  file=$sources/$sum
  part=$file.$BASHPID
  if ! printf '%s  %s\n' "$sum" "$file" | sha256sum -c --status >/dev/null 2>&1; then
    curl -fsSL --retry 3 "$url" -o "$part"
    printf '%s  %s\n' "$sum" "$part" | sha256sum -c --quiet >&2
    mv "$part" "$file"
  fi
  printf '%s\n' "$file"
}

unpack() {
  local archive
  archive=$(source_file "$2")
  mkdir "$work/$1"
  tar -xf "$archive" -C "$work/$1" --strip-components=1
  cd "$work/$1"
  for license in LICENSE* COPYING; do
    if [ -f "$license" ]; then cp "$license" "$prefix/licenses/$1-$license"; fi
  done
}

with_cmake() {
  cmake -S . -B out -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTING=OFF \
    -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib "$@"
  cmake --build out -j "$jobs" --target install
}

build() {
  if [ "$1" = sherpa-onnx ]; then
    unpack "$1" "linux-$(uname -m | sed s/x86_64/x64/)-static-lib"
    cp lib/*.a "$prefix/lib/"
    cp "$(source_file sherpa-onnx/v)" "$prefix/licenses/sherpa-onnx-LICENSE"
    cat "$(source_file onnxruntime/v.*LICENSE)" "$(source_file ThirdPartyNotices)" > "$prefix/licenses/onnxruntime-LICENSE"
    return
  fi
  if [ "$1" = licenses ]; then # of what Porffor and Zig add by themselves
    local zig
    zig=$("${ZIG:-zig}" env | sed -n 's/.*lib_dir = "\(.*\)".*/\1/p')
    cp "$zig/libc/musl/COPYRIGHT" "$prefix/licenses/musl-COPYRIGHT"
    cp "$zig/libcxx/LICENSE.TXT" "$prefix/licenses/libcxx-LICENSE.txt"
    cp "$(source_file ada-url/)" "$prefix/licenses/ada-LICENSE"
    cp "$(source_file uNetworking/)" "$prefix/licenses/uWebSockets-LICENSE"
    return
  fi
  unpack "$1" "/$1[/-]"
  case $1 in
    libuv)
      patch -p1 < "$root/deps/static/libuv-spawn-chdir.patch"
      with_cmake -DLIBUV_BUILD_SHARED=OFF -DLIBUV_BUILD_TESTS=OFF
      # Its own file is libuv-static.pc and names the archive as -l:libuv.a, which makes Zig link
      # the whole program dynamically.
      printf 'prefix=${pcfiledir}/../..\nName: libuv\nDescription: static libuv\nVersion: 1\nLibs: -L${prefix}/lib -luv -lpthread -ldl\nCflags: -I${prefix}/include\n' \
        > "$prefix/lib/pkgconfig/libuv.pc"
      ;;
    brotli) with_cmake -DBROTLI_DISABLE_TESTS=ON ;;
    zstd) make -j "$jobs" -C lib install-static install-pc install-includes PREFIX="$prefix" ;;
    zlib)
      ./configure --static --prefix="$prefix"
      make -j "$jobs" install
      ;;
    sqlite)
      # shellcheck disable=SC2086
      $CC $CFLAGS -DSQLITE_THREADSAFE=1 -c sqlite3.c -o sqlite3.o
      ar rcs "$prefix/lib/libsqlite3.a" sqlite3.o
      cp sqlite3.h "$prefix/include/"
      ;;
    openssl)
      # Certificates come from /etc/ssl, as with the OpenSSL of most distributions.
      ./Configure "linux-$(uname -m)" no-shared no-tests no-docs no-apps no-module no-dso \
        --prefix="$prefix" --libdir=lib --openssldir=/etc/ssl \
        -ffunction-sections -fdata-sections -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-ident
      make -j "$jobs" build_libs
      make install_dev
      ;;
  esac
}

pids=()
for library; do
  (build "$library") > "$work/$library.log" 2>&1 &
  pids+=("$!:$library")
done
failed=
for entry in "${pids[@]}"; do
  if ! wait "${entry%%:*}"; then
    failed=1
    echo "static-libs: ${entry#*:} failed:" >&2
    tail -n 30 "$work/${entry#*:}.log" >&2
  fi
done
if [ -n "$failed" ]; then exit 1; fi
for pc in "$prefix"/lib/pkgconfig/*.pc; do
  if [ -f "$pc" ]; then
    sed -i "s|$prefix|\${pcfiledir}/../..|g" "$pc"
  fi
done
rm -rf "$work"
