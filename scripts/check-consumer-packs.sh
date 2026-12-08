#!/usr/bin/env bash
set -euo pipefail

from_registry=false
if [[ ${1:-} == --from-registry ]]; then
  from_registry=true
  shift
fi
if [[ $# != 3 ]]; then
  echo "Usage: $0 [--from-registry] CLAUDE_WORKTREE VIBE_WORKTREE AGY_WORKTREE" >&2
  exit 2
fi

runtime=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
version=$(node -p 'require(process.argv[1]).version' "$runtime/package.json")
pi_home=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
pi_version=$(pi --version)
pi_sdk=${PI_RUNTIME_PI_SDK_DIR:-$pi_home/install/releases/$pi_version/node_modules/@earendil-works/pi-coding-agent}
loader="$pi_sdk/dist/core/extensions/loader.js"
if [[ ! -f $loader ]]; then
  echo 'Set PI_RUNTIME_PI_SDK_DIR to the installed Pi npm package directory.' >&2
  exit 2
fi
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/first" "$scratch/second" "$scratch/app" "$scratch/profile"

pack() {
  (cd -- "$1" && npm pack --silent --pack-destination "$2")
}

if $from_registry; then
  archives=()
  npm_flags=(--prefer-online --cache "$scratch/cache" --registry=https://registry.npmjs.org/)
else
  archive=$(pack "$runtime" "$scratch/first")
  pack "$runtime" "$scratch/second" >/dev/null
  cmp "$scratch/first/$archive" "$scratch/second/$archive"
  printf 'Runtime archive is byte-identical across two builds: %s\n' "$archive"
  archives=("$scratch/first/$archive")
  npm_flags=(--offline)
fi

for candidate in "$@"; do
  source=$(cd -- "$candidate" && pwd -P)
  if $from_registry; then
    pin=$(node -p 'require(process.argv[1]).dependencies?.["@juanbenjumea/pi-agent-runtime"] ?? ""' "$source/package.json")
    if [[ $pin != "$version" ]]; then
      echo "Expected $source to pin the runtime to $version" >&2
      exit 1
    fi
    archives+=("$scratch/$(pack "$source" "$scratch")")
    continue
  fi
  stage=$(mktemp -d -p "$scratch" stage.XXXXXX)
  original=$(pack "$source" "$stage")
  mkdir "$stage/unpacked"
  tar -xzf "$stage/$original" -C "$stage/unpacked"
  # Rehearse the manifest that will be shipped after npm publication. The
  # unpublished dependency isn't added to the working checkouts or lockfiles.
  node --input-type=module - "$stage/unpacked/package/package.json" "$version" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const [, , file, version] = process.argv;
const pkg = JSON.parse(readFileSync(file, 'utf8'));
pkg.dependencies = { ...pkg.dependencies, '@juanbenjumea/pi-agent-runtime': version };
writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
JS
  candidate_archive=$(pack "$stage/unpacked/package" "$scratch")
  archives+=("$scratch/$candidate_archive")
done

cd -- "$scratch/app"
printf '{"private":true,"type":"module"}\n' > package.json
# Pi provides peer packages; the rehearsal must not get those from npm.
npm install "${npm_flags[@]}" --ignore-scripts --legacy-peer-deps --no-audit --no-fund "${archives[@]}"
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const pkg = '@juanbenjumea/pi-agent-runtime';
const app = createRequire(pathToFileURL(resolve('package.json')));
const target = app.resolve(pkg);
for (const name of ['@earendil-works/pi-claude-code', '@juanbenjumea/pi-vibe-acp', '@juanbenjumea/pi-agy']) {
  const consumer = createRequire(pathToFileURL(resolve('node_modules', name, 'package.json')));
  assert.equal(consumer.resolve(pkg), target);
  console.log(`${name}: resolves the shared runtime from the local install`);
}
JS

export PI_CODING_AGENT_DIR="$scratch/profile"
export PI_CODING_AGENT_SESSION_DIR="$scratch/profile/sessions"
# Ask Pi's loader whether the installed extensions registered. Catalogs may
# be empty in a new profile and model discovery is not part of this test.
node --input-type=module - "$loader" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { loadExtensions } = await import(pathToFileURL(resolve(process.argv[2])));
const expected = new Map([
  ['@earendil-works/pi-claude-code', 'claude-code'],
  ['@juanbenjumea/pi-vibe-acp', 'vibe'],
  ['@juanbenjumea/pi-agy', 'antigravity'],
]);
for (const [name, id] of expected) {
  const dir = resolve('node_modules', name);
  const manifest = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
  const result = await loadExtensions(manifest.pi.extensions.map((entry) => resolve(dir, entry)), process.cwd());
  assert.deepEqual(result.errors, []);
  const registrations = result.runtime.pendingNativeProviderRegistrations;
  assert.ok(registrations.some(({ provider }) => provider.id === id), `${id} must register in Pi`);
  console.log(`${id}: registered in an isolated Pi profile`);
}
JS
