# Verifying a release

Release notes in `CHANGELOG.md` should stay around 2-3 rows (about 200 words).
Run `npm run check:release-notes`, and enable the tracked pre-push hook once per
clone with `git config core.hooksPath .githooks`.

Run `npm ci --ignore-scripts`, `npm run check`, and `npm test` from a clean
checkout. Run the subprocess tests on Linux, macOS, and Windows before
releasing a change to process supervision.

Use the same official Linux x64 Node distribution as the publish runner
(currently Node `24.22.3` with npm `11.19.1`) to run `npm pack --json` and
obtain the archive's `integrity` value. Different npm versions or Node builds
can produce different compressed bytes from identical package files. Dispatch
**Publish runtime to npm next** on `main` with the reviewed version and
integrity. The workflow refuses to publish if the archive differs. It uploads
once to `next`, then checks registry integrity and the tag in a separate,
read-only step that polls for up to 10 minutes.

The npm Trusted Publisher must be configured for `huaxel/pi-agent-runtime`,
workflow `publish.yml`, with permission for `npm publish`. GitHub's hosted
runner uses OIDC; no npm token secret is needed. The first successful OIDC
publish validates a new trust configuration. If the upload step succeeds but
verification fails, do not rerun the publish. Check
`npm view @juanbenjumea/pi-agent-runtime@<version> dist.integrity --prefer-online`
against the reviewed checksum and check
`npm view @juanbenjumea/pi-agent-runtime dist-tags.next --prefer-online`.
Promoting `next` to `latest` is a separate release decision.

To check adapter registration, pass trusted Claude, Vibe, and agy source
checkouts to `scripts/check-consumer-packs.sh`, in that order. The script runs
package build scripts. Use `--from-registry` to check the published runtime;
set `PI_RUNTIME_PI_SDK_DIR` if Pi's installed SDK is not found automatically.
This check uses an isolated Pi profile and does not send model prompts.

One adapter can adopt a published runtime without the others bumping in
lockstep: `--from-registry --adapter agy AGY_WORKTREE` packs only that
checkout, installs the published runtime at the root, and asserts that the
selected provider registers in an isolated Pi profile. It proves the expected
provider is registered; it does not prove that no other provider can register.
The checkout must already pin the target version and provide the package mapped
to the selected adapter. To rehearse before an adapter's bump lands,
`git archive` its known revision into a temporary directory and rewrite only
that extracted manifest's runtime dependency; never edit another repository's
working tree. Prefer the three-checkout form when the whole set moves together,
because it also proves the packs are reproducible.

Both forms exit non-zero before invoking `pi`, packing, or installing whenever
an argument, a package name, or an exact pin is wrong. Only a wrong argument
count and an unknown option print the usage line; every other rejection prints a
specific diagnostic instead. An empty `--adapter` operand and a repeated
`--adapter` are rejected up front rather than falling back to the combined form
or overriding the first value.
