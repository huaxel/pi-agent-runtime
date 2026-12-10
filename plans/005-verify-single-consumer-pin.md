# Plan 005: Verify one published runtime pin without coordinating all adapters

> **Executor instructions:** Work in an isolated checkout and keep both existing
> three-adapter forms working. Do not publish or update another repository's
> working tree for this plan. Update the plan index when the agreed gates pass.
>
> **Drift check:** `git diff --stat d906cd1..HEAD -- scripts/check-consumer-packs.sh tests/consumer-packs.test.mjs RELEASE.md README.md`.
> Changes on the bounded-reader branch to release documentation alone do not
> supersede this plan; rebase the documentation wording and preserve its
> toolchain guidance. Stop if the script already changed its invocation contract.

## Status

- **Priority:** P2 · **Effort:** S · **Risk:** LOW (pack rehearsal only; don't weaken the existing all-adapter assertions)
- **Depends on:** none
- **Category:** dx / release verification
- **Planned at:** `d906cd1`, 2026-12-08

## Why this matters

Each adapter pins the runtime exactly (`README.md:65–72`). Claude can be first to adopt the bounded reader without Vibe and agy bumping in lockstep. The current published-package rehearsal exits unless all three trusted checkouts already match the runtime checkout's version. Add a registry-only single-adapter mode that proves the selected adapter actually resolves the published runtime and registers in Pi, while retaining the combined rehearsal for coordinated changes.

## Current state

- `scripts/check-consumer-packs.sh:4–12` consumes optional `--from-registry`, requires `# == 3`, and assumes paths are Claude, Vibe, agy in that order. Lines 14–23 obtain the target version from runtime `package.json` and locate the Pi SDK loader.
- Lines 44–53 check each registry rehearsal input's exact pin before packing it. Lines 55–69 rewrite temporary candidate manifests only in non-registry rehearsal. Lines 72–88 install into a scratch app and use `createRequire` to compare each adapter's resolution with the app's runtime.
- Lines 90–115 load extensions in an isolated Pi profile and assert the corresponding registration: `@earendil-works/pi-claude-code` → `claude-code`, `@juanbenjumea/pi-vibe-acp` → `vibe`, `@juanbenjumea/pi-agy` → `antigravity`.
- `RELEASE.md` documents only the all-three form. Follow the existing Bash `set -euo pipefail`, quoted path / array arguments, `mktemp -d` scratch tree, and Node core assertions. Do not replace npm with a different manager or change how adapter code runs in the isolated Pi profile.

## Commands you will need

| Purpose | Command | Expected result |
|---|---|---|
| Syntax | `bash -n scripts/check-consumer-packs.sh` | Exit 0 |
| Focused tests | `node --test tests/consumer-packs.test.mjs` | Exit 0; usage and preflight cases verified |
| Build and gate | `npm ci --ignore-scripts && npm run check && npm test && npm pack --dry-run && git diff --check` | Exit 0; platform-only skips allowed |
| Single registry rehearsal | `bash scripts/check-consumer-packs.sh --from-registry --adapter agy "$AGY_STAGE"` | Exact published runtime resolves and `antigravity` registers; no other providers needed |
| Combined local rehearsal | `bash scripts/check-consumer-packs.sh "$CLAUDE" "$VIBE" "$AGY"` | Reproducible runtime pack and all three adapters register |

The two rehearsal commands require trusted adapter source checkouts and an installed compatible Pi SDK. If its loader is not in the default path, set `PI_RUNTIME_PI_SDK_DIR` to the installed `@earendil-works/pi-coding-agent` directory containing `dist/core/extensions/loader.js`. Do not use CI as permission to install or publish someone else's repository.

## Scope and Git workflow

In scope: `scripts/check-consumer-packs.sh`, new `tests/consumer-packs.test.mjs`, `RELEASE.md`, the verification wording in `README.md`, and the index status row. Out of scope: production package source, pin changes in real adapters, OIDC/CI workflow changes, version bumps, npm publication, automatic upgrades. Use an isolated branch such as `advisor/005-verify-single-consumer-pin`. No commit or push without authorization.

## Steps and test plan

1. Add deterministic `node:test` cases invoking the Bash script via `spawnSync`; use temporary directories and always remove fixtures, not a real adapter checkout. A new accepted form is exactly `--from-registry --adapter <claude|vibe|agy> <checkout>`. Cover unknown adapter, missing path, extra path, `--adapter` without registry, and a fixture with a recognized package name but wrong exact pin. For the latter, create only a temporary `package.json` with the selected name and a different runtime version. The script should report the failed preflight **before** invoking `pi`, packing, or installing. **Verify:** at least the new preflight assertion is red against the original script; no registry calls are made. Where Bash is unavailable (e.g. bare Windows without Git Bash), skip the test with an explicit reason, not a silent pass.
2. Parse the new form with an explicit allowlist. Construct the selected package/provider list from a single mapping in the Bash script and use that list in both Node subprocesses (e.g. pass package/ID pairs as separate arguments after `-`; do not inject shell values into JS). Validate every supplied manifest and exact registry pin before SDK discovery, packing, or installing. Validate each selected manifest name against its selected adapter, not merely its dependency. Keep the existing three positional checkouts and their default order when `--adapter` is absent, in both modes. Keep the local candidate archive and repeat-build comparison as before. In registry mode add the explicit root npm spec `@juanbenjumea/pi-agent-runtime@$version` to the same scratch `npm install` alongside the selected archive(s), so the root resolution doesn't depend on hoisting. Assert the installed manifest version equals the checkout's version and the selected consumer resolves that exact package instance. `loadExtensions` must check only expected registrations for the selected package(s); any load errors still fail. **Verify:** `bash -n ...` and the focused tests exit 0. Add a manifest-name mismatch case; it should fail with the expected name and no toolchain invocation.
3. Verify both modes with trusted sources. If no adapter has already adopted the checkout's **published** version, copy the chosen trusted source to a disposable directory using `git archive` from that adapter's known revision, and update only that extracted manifest's runtime dependency to the target version for the registry rehearsal. For example, use the known-good agy tree at `08b6d5c` if available. Do not patch actual adapter worktrees; do not substitute a local runtime tarball for a claimed registry test. Record when a disposable manifest was used. Run the combined non-registry rehearsal with trusted Claude, Vibe, and agy worktrees. Document the single-adapter form and when to prefer it. **Verify:** the single rehearsal resolves a published runtime and registers only the chosen provider; the combined rehearsal proves byte-identical packs and registers all three. If the current runtime version is an unpublished candidate, report the registry rehearsal blocked on publication rather than publishing as part of this plan.
4. Run the full gate and review the diff. **Verify:** exit 0 and only in-scope paths changed.

## Done criteria

- [ ] Focused tests enforce argument and exact-pin preflight, without network or build calls on rejected inputs.
- [ ] A single known adapter can resolve the actual published target build and register in isolation; if no published target is available, mark that check BLOCKED, not DONE.
- [ ] Both original CLI forms still accept three checkout paths; combined local registration remains green.
- [ ] Gate passes, no real adapter or release state changed, index updated.

## STOP conditions and maintenance

Stop if there is no compatible Pi SDK to prove registration, a trusted adapter's package name/ID has changed, or permission to access the necessary trusted fixtures is unavailable. Do not loosen the package-instance or registration assertion to work around an installation error. Keep package names and Pi provider IDs in one mapping so future adapters cannot drift between installation and registration checks. Preserve the separation between candidate-only packing and registry verification.
