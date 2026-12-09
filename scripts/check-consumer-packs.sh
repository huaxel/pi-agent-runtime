#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'TEXT'
Usage: check-consumer-packs.sh [--from-registry] [--adapter ADAPTER] CHECKOUT [CHECKOUT...]
  Combined rehearsal: CLAUDE_WORKTREE VIBE_WORKTREE AGY_WORKTREE
  Single consumer:    --from-registry --adapter agy AGY_WORKTREE
Adapters: claude, vibe, agy
TEXT
}

from_registry=false
adapter=
adapter_count=0
while [[ $# -gt 0 ]]; do
  case $1 in
    --from-registry)
      from_registry=true
      shift
      ;;
    --adapter)
      if [[ $# -lt 2 ]]; then
        echo 'Expected --adapter to name one of: claude vibe agy' >&2
        exit 2
      fi
      # An empty operand is an invalid adapter, not an absent option. Without
      # this it would read as the combined form and reach the toolchain.
      if [[ -z $2 ]]; then
        echo 'Expected --adapter to name one of: claude vibe agy (received an empty operand)' >&2
        exit 2
      fi
      # Consuming a flag as the operand would silently hide the option.
      if [[ $2 == -* ]]; then
        echo "Expected --adapter to name one of: claude vibe agy (received $2, not an adapter)" >&2
        exit 2
      fi
      adapter_count=$((adapter_count + 1))
      if [[ $adapter_count -gt 1 ]]; then
        echo "Expected at most one --adapter, found $adapter and $2" >&2
        exit 2
      fi
      adapter=$2
      shift 2
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage
      exit 2
      ;;
    *)
      break
      ;;
  esac
done

# One mapping drives installation and registration so an adapter cannot drift
# between the package that is packed and the provider that must register.
adapter_names=(claude vibe agy)
adapter_packages=(@earendil-works/pi-claude-code @juanbenjumea/pi-vibe-acp @juanbenjumea/pi-agy)
adapter_providers=(claude-code vibe antigravity)

selected=("${!adapter_names[@]}")
if [[ -n $adapter ]]; then
  if ! $from_registry; then
    echo "--adapter rehearses one consumer against the published runtime; add --from-registry." >&2
    exit 2
  fi
  selected=()
  for index in "${!adapter_names[@]}"; do
    if [[ ${adapter_names[index]} == "$adapter" ]]; then
      selected=("$index")
    fi
  done
  if [[ ${#selected[@]} -eq 0 ]]; then
    echo "Unknown adapter: $adapter (expected one of: ${adapter_names[*]})" >&2
    exit 2
  fi
fi

if [[ $# -ne ${#selected[@]} ]]; then
  usage
  exit 2
fi

runtime=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
version=$(node -p 'require(process.argv[1]).version' "$runtime/package.json")

# Reject a bad rehearsal input before the toolchain, packing, or the network.
paths=()
for candidate in "$@"; do
  if [[ ! -d $candidate ]]; then
    echo "Expected a checkout directory at $candidate" >&2
    exit 2
  fi
  paths+=("$(cd -- "$candidate" && pwd -P)")
done
for index in "${!paths[@]}"; do
  source=${paths[index]}
  slot=${selected[index]}
  package=${adapter_packages[slot]}
  manifest=$source/package.json
  if [[ ! -f $manifest ]]; then
    echo "Expected $source to contain package.json" >&2
    exit 2
  fi
  name=$(node -p 'require(process.argv[1]).name ?? ""' "$manifest")
  if [[ $name != "$package" ]]; then
    echo "Expected $source to provide $package for adapter ${adapter_names[slot]}, found ${name:-<unnamed>}" >&2
    exit 1
  fi
  if $from_registry; then
    pin=$(node -p 'require(process.argv[1]).dependencies?.["@juanbenjumea/pi-agent-runtime"] ?? ""' "$manifest")
    if [[ $pin != "$version" ]]; then
      echo "Expected $source to pin the runtime to $version, found ${pin:-<none>}" >&2
      exit 1
    fi
  fi
done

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

packages=()
registrations=()
for slot in "${selected[@]}"; do
  packages+=("${adapter_packages[slot]}")
  registrations+=("${adapter_packages[slot]}=${adapter_providers[slot]}")
done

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

for source in "${paths[@]}"; do
  if $from_registry; then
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
# Registry mode names the root runtime explicitly so its resolution cannot
# depend on whether npm happens to hoist a consumer's copy.
install_args=("${archives[@]}")
if $from_registry; then
  install_args=("@juanbenjumea/pi-agent-runtime@$version" "${archives[@]}")
fi
npm install "${npm_flags[@]}" --ignore-scripts --legacy-peer-deps --no-audit --no-fund "${install_args[@]}"
node --input-type=module - "$version" "${packages[@]}" <<'JS'
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const pkg = '@juanbenjumea/pi-agent-runtime';
const expectedVersion = process.argv[2];
const app = createRequire(pathToFileURL(resolve('package.json')));
const target = app.resolve(pkg);
function owner(file) {
  let dir = dirname(file);
  for (;;) {
    const candidate = resolve(dir, 'package.json');
    if (existsSync(candidate)) {
      const manifest = JSON.parse(readFileSync(candidate, 'utf8'));
      if (manifest.name === pkg) return manifest;
    }
    const parent = dirname(dir);
    assert.notEqual(parent, dir, `no ${pkg} manifest owns ${file}`);
    dir = parent;
  }
}
assert.equal(owner(target).version, expectedVersion, `${pkg} must resolve the target build`);
for (const name of process.argv.slice(3)) {
  const consumer = createRequire(pathToFileURL(resolve('node_modules', name, 'package.json')));
  assert.equal(consumer.resolve(pkg), target);
  console.log(`${name}: resolves ${pkg}@${expectedVersion} from the shared install`);
}
JS

export PI_CODING_AGENT_DIR="$scratch/profile"
export PI_CODING_AGENT_SESSION_DIR="$scratch/profile/sessions"
# Ask Pi's loader whether the installed extensions registered. Catalogs may
# be empty in a new profile and model discovery is not part of this test.
node --input-type=module - "$loader" "${registrations[@]}" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { loadExtensions } = await import(pathToFileURL(resolve(process.argv[2])));
const expected = new Map(process.argv.slice(3).map((pair) => {
  const separator = pair.lastIndexOf('=');
  assert.ok(separator > 0, `expected PACKAGE=PROVIDER, got ${pair}`);
  return [pair.slice(0, separator), pair.slice(separator + 1)];
}));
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
