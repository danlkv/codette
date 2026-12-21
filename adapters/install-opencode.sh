#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# OpenCode PR 56849. The released CLI speaks ACP v1. Keep this checkout
# and runtime private to Codette so it cannot replace a user's opencode.
set -euo pipefail
node -e 'if (!process.getBuiltinModule?.("node:sqlite")?.DatabaseSync) throw Error("Use Node 22.13 or newer")'
rev=8fa7bd6a69108f64a7089dd9d7c36533d61fe4fe
sha=1aaa1ec4de90cfe77b25a21da824828d38e88d00ed7715a2c09add244bf1419e
base=${1:-${XDG_DATA_HOME:-$HOME/.local/share}/codette-agents/opencode-acp-v2}
mkdir -p "$base"
cd "$base"
if [[ ! -x "$rev/bun" ]]; then
  tmp=$(mktemp -d "$PWD/.install.XXXXXXXX")
  trap 'rm -rf -- "$tmp"' EXIT
  curl -fLsS "https://codeload.github.com/anomalyco/opencode/tar.gz/$rev" -o "$tmp/src.tgz"
  node -e 'const hash = require("node:crypto").createHash("sha256")
    require("node:fs").createReadStream(process.argv[1]).on("data", b => hash.update(b))
      .on("end", () => { if (hash.digest("hex") !== process.argv[2]) throw Error("OpenCode archive checksum mismatch") })' "$tmp/src.tgz" "$sha"
  mkdir "$tmp/src"
  tar -xzf "$tmp/src.tgz" --strip-components=1 -C "$tmp/src"
  rm "$tmp/src.tgz"
  platform=$(node -p 'process.platform+"-"+(process.arch==="arm64"?"aarch64":process.arch)')
  npm install --prefix "$tmp/runtime" --ignore-scripts --no-audit --no-fund "@oven/bun-$platform@1.4.2"
  ln -s "runtime/node_modules/@oven/bun-$platform/bin/bun" "$tmp/bun"
  (cd "$tmp/src" && "$tmp/bun" install --filter @opencode/cli --frozen-lockfile --ignore-scripts)
  mv "$tmp" "$rev"
fi
cat > "$rev/opencode" <<'LAUNCH'
#!/usr/bin/env bash
set -eu
export OPENCODE_DB="${CODETTE_OPENCODE_DB:-${XDG_DATA_HOME:-$HOME/.local/share}/codette-agents/opencode.db}"
mkdir -p "$(dirname "$OPENCODE_DB")"
dir=$(cd "$(dirname "$0")" && pwd)
cd "$dir/src/packages/cli"
export OPENCODE_EXPERIMENTAL_ACP_V2=1 OPENCODE_DISABLE_AUTOUPDATE=true
exec "$dir/bun" run src/index.ts "$@"
LAUNCH
chmod +x "$rev/opencode"
ln -sfn "$rev" current
printf 'Installed %s/current/opencode\n' "$PWD"
