#!/bin/sh
# DodoMux installer: downloads a verified release into ~/.dodomux and creates
# the `dodo` command. It never needs root, npm, a compiler, or a system Node.js.
#
#   curl -fsSL https://github.com/Pixel-Chase/dodomux/releases/latest/download/install.sh | sh
#
# Re-running it upgrades in place (tmux sessions are never touched).
#
# Environment overrides:
#   DODOMUX_VERSION           install this exact version instead of the latest release
#   DODOMUX_INSTALL_ROOT      install root (default ~/.dodomux)
#   DODOMUX_BIN_DIR           where the `dodo` launcher goes (default ~/.local/bin)
#   DODOMUX_NODE              use this Node.js 24 binary instead of the private runtime
#   DODOMUX_REPOSITORY, DODOMUX_RELEASE_BASE_URL, DODOMUX_NODE_BASE_URL   mirrors (https://, loopback http:// or file://)
set -eu
umask 077

REPOSITORY="${DODOMUX_REPOSITORY:-https://github.com/Pixel-Chase/dodomux}"
INSTALL_ROOT="${DODOMUX_INSTALL_ROOT:-$HOME/.dodomux}"
BIN_DIR="${DODOMUX_BIN_DIR:-$HOME/.local/bin}"
NODE_VERSION="24.23.0"
MIN_GLIBC_MAJOR=2
MIN_GLIBC_MINOR=35
LAUNCHER_MARKER="# dodomux-launcher"

log() {
  printf '%s\n' "[dodomux] $*" >&2
}

fail() {
  printf '%s\n' "[dodomux] ERROR: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

# Single-quotes a value for safe embedding in a generated shell script.
sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

valid_version() {
  value=$1
  case "$value" in
    ''|*[!0-9.]*) return 1 ;;
  esac
  old_ifs=$IFS
  IFS=.
  set -- $value
  IFS=$old_ifs
  [ "$#" -eq 3 ] && [ -n "$1" ] && [ -n "$2" ] && [ -n "$3" ]
}

node_is_supported() {
  candidate=$1
  version=$("$candidate" -p "process.versions.node" 2>/dev/null) || return 1
  old_ifs=$IFS
  IFS=.
  set -- $version
  IFS=$old_ifs
  [ "${1:-}" = 24 ] || return 1
  minor=${2:-0}
  patch=${3:-0}
  [ "$minor" -gt 23 ] || { [ "$minor" -eq 23 ] && [ "$patch" -ge 0 ]; }
}

check_glibc() {
  version=$(getconf GNU_LIBC_VERSION 2>/dev/null) || fail "glibc is required (musl-based systems such as Alpine are not supported)"
  version=${version#glibc }
  major=${version%%.*}
  minor=${version#*.}
  minor=${minor%%.*}
  case "$major$minor" in *[!0-9]*|'') fail "could not read the glibc version ($version)" ;; esac
  if [ "$major" -lt "$MIN_GLIBC_MAJOR" ] || { [ "$major" -eq "$MIN_GLIBC_MAJOR" ] && [ "$minor" -lt "$MIN_GLIBC_MINOR" ]; }; then
    fail "glibc $MIN_GLIBC_MAJOR.$MIN_GLIBC_MINOR or newer is required (found $version, e.g. Ubuntu 22.04+ / Debian 12+)"
  fi
}

# Downloads never travel in plaintext over a network: the default sources are
# HTTPS, redirects may only lead to HTTPS, and a base-URL override is accepted
# only when it is HTTPS, a loopback http:// address, or a file:// path (the
# last two exist for local mirrors and tests). Every transfer has a bounded wait.
allowed_base_url() {
  case "$1" in
    https://*) return 0 ;;
    file:///*) return 0 ;;
    http://127.0.0.1/*|http://127.0.0.1:*|http://localhost/*|http://localhost:*|http://\[::1\]/*|http://\[::1\]:*) return 0 ;;
    *) return 1 ;;
  esac
}
require_allowed_base_url() {
  allowed_base_url "$1" || fail "$2 must be an https:// URL (loopback http:// and file:// are accepted for local mirrors)"
}
# curl_fetch URL [curl options...]: the protocol allowed for the transfer is the
# URL's own scheme, so an https source cannot be downgraded and a loopback
# override cannot be redirected off the machine.
curl_fetch() {
  url=$1
  shift
  case "$url" in
    https://*) proto='=https' ;;
    http://*) proto='=http,https' ;;
    file://*) proto='=file' ;;
    *) fail "unsupported download URL scheme" ;;
  esac
  curl -fSL --proto "$proto" --proto-redir '=https' "$@" "$url"
}

verify_checksum() {
  checksum_file=$1
  payload=$2
  expected=''
  while read -r digest filename; do
    filename=${filename#\*}
    if [ "$filename" = "$(basename "$payload")" ]; then
      expected=$digest
      break
    fi
  done < "$checksum_file"
  [ "${#expected}" -eq 64 ] || fail "invalid checksum file for $(basename "$payload")"
  case "$expected" in *[!0-9a-fA-F]*) fail "invalid SHA-256 digest" ;; esac
  actual=$(sha256sum "$payload")
  actual=${actual%% *}
  [ "$actual" = "$expected" ] || fail "checksum verification failed for $(basename "$payload")"
}

read_managed_root_metadata() {
  metadata=$(LC_ALL=C stat -c '%F|%u|%d|%i|%a' -- "$INSTALL_ROOT") || fail "could not inspect managed root"
  old_ifs=$IFS
  IFS='|'
  read root_type root_uid root_device root_inode root_mode <<EOF
$metadata
EOF
  IFS=$old_ifs
  [ "$root_type" = directory ] || fail "managed root must be an ordinary directory"
  [ "$root_uid" = "$(id -u)" ] || fail "managed root must be owned by the effective user"
}

ensure_managed_root() {
  # `stat` and the test builtins resolve a trailing "/" or "/." through a symlink, so a
  # managed root given as "link/" or "link/." is inspected as the link TARGET and slips
  # past the ordinary-directory check below. Normalize before any inspection; reordering
  # this loop after read_managed_root_metadata silently reopens the symlink escape.
  while [ "$INSTALL_ROOT" != / ]; do
    case $INSTALL_ROOT in
      */.) INSTALL_ROOT=${INSTALL_ROOT%/.} ;;
      */) INSTALL_ROOT=${INSTALL_ROOT%/} ;;
      *) break ;;
    esac
    [ -n "$INSTALL_ROOT" ] || INSTALL_ROOT=/
  done

  if [ -e "$INSTALL_ROOT" ] || [ -L "$INSTALL_ROOT" ]; then
    read_managed_root_metadata
  else
    mkdir -p -m 700 "$INSTALL_ROOT" || fail "could not create managed root"
    read_managed_root_metadata
  fi

  expected_device=$root_device
  expected_inode=$root_inode
  chmod 700 "$INSTALL_ROOT" || fail "could not secure managed root permissions"
  read_managed_root_metadata
  [ "$root_device" = "$expected_device" ] && [ "$root_inode" = "$expected_inode" ] ||
    fail "managed root was replaced while securing it"
  [ "$root_mode" = 700 ] || fail "managed root permissions are not 0700"
}

# The release bundles native modules compiled for Node.js 24, so DodoMux always
# runs on its own pinned runtime: switching the system Node (nvm, fnm, apt) can
# never break it.
install_node() {
  node_root="$INSTALL_ROOT/runtime/node-v$NODE_VERSION"
  if [ -x "$node_root/bin/node" ]; then
    printf '%s\n' "$node_root/bin/node"
    return
  fi

  node_archive="node-v$NODE_VERSION-linux-x64.tar.xz"
  node_base="${DODOMUX_NODE_BASE_URL:-https://nodejs.org/dist/v$NODE_VERSION}"
  require_allowed_base_url "$node_base" DODOMUX_NODE_BASE_URL
  node_stage="$TEMP_DIR/node"
  mkdir -p "$node_stage" "$INSTALL_ROOT/runtime"
  log "Installing a private Node.js $NODE_VERSION runtime (the system Node.js is left untouched)"
  curl_fetch "$node_base/$node_archive" --progress-bar --max-time 900 -o "$TEMP_DIR/$node_archive"
  curl_fetch "$node_base/SHASUMS256.txt" -s --max-time 60 -o "$TEMP_DIR/SHASUMS256.txt"
  verify_checksum "$TEMP_DIR/SHASUMS256.txt" "$TEMP_DIR/$node_archive"
  tar -xJf "$TEMP_DIR/$node_archive" -C "$node_stage"
  [ -x "$node_stage/node-v$NODE_VERSION-linux-x64/bin/node" ] || fail "downloaded Node.js runtime is incomplete"
  mv "$node_stage/node-v$NODE_VERSION-linux-x64" "$node_root"
  printf '%s\n' "$node_root/bin/node"
}

write_launcher() {
  launcher="$BIN_DIR/dodo"
  if [ -e "$launcher" ] || [ -L "$launcher" ]; then
    if [ -L "$launcher" ] || ! grep -q "^$LAUNCHER_MARKER" "$launcher" 2>/dev/null; then
      fail "$launcher already exists and was not created by DodoMux; move it away or set DODOMUX_BIN_DIR"
    fi
  fi
  mkdir -p "$BIN_DIR"
  launcher_tmp="$BIN_DIR/.dodo.$$"
  {
    printf '%s\n' '#!/bin/sh'
    printf '%s\n' "$LAUNCHER_MARKER (created by install.sh; \`dodo uninstall\` removes it)"
    printf 'DODOMUX_INSTALL_ROOT=%s\n' "$(sh_quote "$INSTALL_ROOT")"
    printf '%s\n' 'export DODOMUX_INSTALL_ROOT'
    printf 'exec %s "$DODOMUX_INSTALL_ROOT/current/scripts/dodo-runtime.mjs" "$@"\n' "$(sh_quote "$NODE_BIN")"
  } > "$launcher_tmp"
  chmod 755 "$launcher_tmp"
  mv -f "$launcher_tmp" "$launcher"
}

activate_release() {
  link_tmp="$INSTALL_ROOT/.current.$$"
  rm -f "$link_tmp"
  ln -s "releases/$VERSION" "$link_tmp"
  mv -T -f "$link_tmp" "$INSTALL_ROOT/current" 2>/dev/null || {
    rm -f "$link_tmp"
    fail "could not switch $INSTALL_ROOT/current to $VERSION"
  }
}

require_command curl
require_command tar
require_command sha256sum
require_command stat
require_command id
require_command chmod
require_command sed
require_command grep

[ "$#" -eq 0 ] || fail "install.sh takes no arguments; use DODOMUX_VERSION=x.y.z to pin a version"
[ "$(uname -s)" = Linux ] || fail "only Linux is supported (Windows users: install inside WSL2)"
[ "$(uname -m)" = x86_64 ] || fail "only Linux x86_64 is supported"
check_glibc
ensure_managed_root

TEMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/dodomux-install.XXXXXX")
stage=''
# A failed extraction must not leave releases/.install-* behind: the next run
# would refuse the half-written directory as an incomplete release.
trap 'rm -rf "$TEMP_DIR"; [ -z "$stage" ] || rm -rf "$stage"' EXIT HUP INT TERM

if [ -n "${DODOMUX_VERSION:-}" ]; then
  VERSION=${DODOMUX_VERSION#v}
else
  log "Resolving the latest DodoMux release"
  require_allowed_base_url "$REPOSITORY" DODOMUX_REPOSITORY
  latest_url=$(curl_fetch "$REPOSITORY/releases/latest" -s --max-time 60 -o /dev/null -w '%{url_effective}')
  tag=${latest_url%/}
  tag=${tag##*/}
  VERSION=${tag#v}
fi
valid_version "$VERSION" || fail "could not resolve a valid DodoMux release version"

if [ -n "${DODOMUX_NODE:-}" ]; then
  NODE_BIN=$DODOMUX_NODE
  node_is_supported "$NODE_BIN" || fail "DODOMUX_NODE must be Node.js 24.23.0 or newer within 24.x"
else
  NODE_BIN=$(install_node)
fi
[ -x "$NODE_BIN" ] || fail "Node.js runtime is not executable: $NODE_BIN"

RELEASE_DIR="$INSTALL_ROOT/releases/$VERSION"
if [ -f "$RELEASE_DIR/scripts/dodo-runtime.mjs" ]; then
  log "Reusing verified DodoMux $VERSION payload"
else
  [ ! -e "$RELEASE_DIR" ] || fail "$RELEASE_DIR exists but is not a complete release"
  artifact="dodomux-server-$VERSION-linux-x64-node24.tar.gz"
  release_base="${DODOMUX_RELEASE_BASE_URL:-$REPOSITORY/releases/download}/v$VERSION"
  require_allowed_base_url "$release_base" DODOMUX_RELEASE_BASE_URL
  archive="$TEMP_DIR/$artifact"
  checksum="$archive.sha256"
  stage="$INSTALL_ROOT/releases/.install-$VERSION-$$"

  log "Downloading DodoMux $VERSION"
  curl_fetch "$release_base/$artifact" --progress-bar --max-time 900 -o "$archive"
  curl_fetch "$release_base/$artifact.sha256" -s --max-time 60 -o "$checksum"
  verify_checksum "$checksum" "$archive"

  mkdir -p "$INSTALL_ROOT/releases" "$stage"
  tar -xzf "$archive" -C "$stage" --no-same-owner --no-same-permissions
  [ -f "$stage/scripts/dodo-runtime.mjs" ] || fail "release archive is missing the runtime entry point"
  mv "$stage" "$RELEASE_DIR"
  stage=''
fi

activate_release
write_launcher
log "DodoMux $VERSION is installed in $INSTALL_ROOT (command: $BIN_DIR/dodo)"

command -v tmux >/dev/null 2>&1 || log "WARNING: tmux is not installed; DodoMux manages agent sessions that run in tmux (e.g. sudo apt install tmux)"

unit="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/dodomux.service"
if [ -f "$unit" ]; then
  log "Updating the dodomux.service user service"
  # stdin may be this very script (curl | sh): never let a child read from it.
  "$BIN_DIR/dodo" service install </dev/null >&2 || log "WARNING: could not restart dodomux.service; run \`dodo service install\` and check \`dodo service logs\`"
  printf '\nDodoMux %s is running. Check it with: dodo doctor\n' "$VERSION"
else
  printf '\nNext: run %s to configure your HTTPS address, then %s and %s.\n' '`dodo setup`' '`dodo doctor`' '`dodo pair`'
fi

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) printf '\n%s is not on your PATH yet. Add this line to ~/.bashrc or ~/.zshrc:\n  export PATH="%s:$PATH"\n' "$BIN_DIR" "$BIN_DIR" ;;
esac
