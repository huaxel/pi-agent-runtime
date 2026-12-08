# Verifying a release

Run `npm ci --ignore-scripts`, `npm run check`, and `npm test` from a clean
checkout. Run the subprocess tests on Linux, macOS, and Windows before
releasing a change to process supervision.

Use `npm pack` to build the installable archive. For a published version,
compare the archive's SHA-512 digest (base64) with the `dist.integrity` value
reported by `npm view @juanbenjumea/pi-agent-runtime@VERSION dist.integrity`.

To check adapter registration, pass trusted Claude, Vibe, and agy source
checkouts to `scripts/check-consumer-packs.sh`, in that order. The script runs
package build scripts. Use `--from-registry` to check the published runtime;
set `PI_RUNTIME_PI_SDK_DIR` if Pi's installed SDK is not found automatically.
This check uses an isolated Pi profile and does not send model prompts.
