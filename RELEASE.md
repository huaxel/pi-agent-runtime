# Verifying a release

Run `npm ci --ignore-scripts`, `npm run check`, and `npm test` from a clean
checkout. Run the subprocess tests on Linux, macOS, and Windows before
releasing a change to process supervision.

Use the publish workflow's Node/npm toolchain (currently Node `24.22.3`
and npm `11.19.1`) to run `npm pack --json` and obtain the archive's
`integrity` value. Another npm version can produce a different archive hash
from identical package files. Dispatch the **Publish runtime to npm next** workflow on
`main` with the reviewed package version and integrity. It runs the checks,
packs the archive, and refuses to publish if the archive differs. It then
publishes to `next` only and verifies the registry integrity and tag.

The npm Trusted Publisher must be configured for `huaxel/pi-agent-runtime`,
workflow `publish.yml`, with permission for `npm publish`. GitHub's hosted
runner uses OIDC; no npm token secret is needed. The first successful OIDC
publish validates a new trust configuration. If verification fails after
publishing, check the registry before retrying: npm versions cannot be
republished. Promoting `next` to `latest` is a separate release decision.

To check adapter registration, pass trusted Claude, Vibe, and agy source
checkouts to `scripts/check-consumer-packs.sh`, in that order. The script runs
package build scripts. Use `--from-registry` to check the published runtime;
set `PI_RUNTIME_PI_SDK_DIR` if Pi's installed SDK is not found automatically.
This check uses an isolated Pi profile and does not send model prompts.
