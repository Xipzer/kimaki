#!/usr/bin/env bash
# From kimaki/: bash scripts/check-workspace-board.sh /abs/opencode-2.2.7 [local-vocorum-source]
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
binary=${1:?Pass an absolute OpenCode 2.2.6 or 2.2.7 test binary}
source=${2:-}
[[ $binary == /* && -x $binary ]]
[[ -z $source || ( $source == /* && -f $source/src/workspace-board.ts && -f $source/tests/helpers.ts ) ]]
tmp=$(mktemp -d "${TMPDIR:-/tmp}/board-gate.XXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/home" "$tmp/tmp"
clean=(env -i "PATH=$PATH" "HOME=$tmp/home" "TMPDIR=$tmp/tmp" "LANG=C.UTF-8" "CI=1" "GIT_CONFIG_NOSYSTEM=1" "KIMAKI_TEST_OPENCODE_BIN=$binary" KIMAKI_TEST_WORKERS=1 KIMAKI_STRADA_ENABLED=0 "VOCORUM_KIMAKI_DIRS=$tmp/no-peers" VOCORUM_SYSTEMCTL=/bin/false "VOCORUM_BOARD_TEST_SOURCE=$source")
version=$("${clean[@]}" "$binary" --version)
version=${version#opencode v}
case "$version" in 2.2.6|2.2.7) ;; *) echo 'Requires OpenCode 2.2.6 or 2.2.7.' >&2; exit 1;; esac
echo "OpenCode $version; disposable loopback peers"
"${clean[@]}" ./node_modules/.bin/tsc
"${clean[@]}" ./node_modules/.bin/vitest run src/board-document.test.ts src/workspace-board.e2e.test.ts src/hub-queues.gate.e2e.test.ts
