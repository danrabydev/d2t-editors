#!/usr/bin/env bash
# Installs a pinned d2 release into $RUNNER_TEMP/d2-bin, verifies its checksum, and exports D2_BIN.
set -euo pipefail

version="${D2_VERSION:?D2_VERSION is required}"
case "${RUNNER_OS:?}-${RUNNER_ARCH:?}" in
  Linux-X64) asset="linux-amd64" ;;
  Linux-ARM64) asset="linux-arm64" ;;
  macOS-X64) asset="macos-amd64" ;;
  macOS-ARM64) asset="macos-arm64" ;;
  Windows-X64) asset="windows-amd64" ;;
  *) echo "unsupported runner ${RUNNER_OS}-${RUNNER_ARCH}" >&2; exit 1 ;;
esac

base="https://github.com/terrastruct/d2/releases/download/v${version}"
tarball="d2-v${version}-${asset}.tar.gz"
work="${RUNNER_TEMP}/d2-download"
dest="${RUNNER_TEMP}/d2-bin"
mkdir -p "$work" "$dest"
curl -fsSL --retry 3 -o "$work/$tarball" "$base/$tarball"
curl -fsSL --retry 3 -o "$work/SHA256SUMS" "$base/SHA256SUMS"

expected="$(grep " ${tarball}\$" "$work/SHA256SUMS" | awk '{print $1}')"
# Hash from inside the directory: sha256sum prefixes a backslash to the line when the path has one (Windows).
if command -v sha256sum >/dev/null 2>&1; then actual="$(cd "$work" && sha256sum "$tarball" | awk '{print $1}')"; else actual="$(cd "$work" && shasum -a 256 "$tarball" | awk '{print $1}')"; fi
actual="${actual#\\}"
if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
  echo "checksum mismatch for $tarball: expected '$expected', got '$actual'" >&2
  exit 1
fi

# Relative names: GNU tar reads "D:\..." as a remote host.
(cd "$work" && tar -xzf "$tarball")
exe="d2"; [ "${RUNNER_OS}" = "Windows" ] && exe="d2.exe"
found="$(find "$work" -type f -name "$exe" | head -n 1)"
[ -n "$found" ] || { echo "no $exe in $tarball" >&2; exit 1; }
cp "$found" "$dest/$exe"
chmod +x "$dest/$exe"
"$dest/$exe" --version
if [ "${RUNNER_OS}" = "Windows" ]; then echo "D2_BIN=$(cygpath -w "$dest/$exe")" >> "$GITHUB_ENV"; else echo "D2_BIN=$dest/$exe" >> "$GITHUB_ENV"; fi
