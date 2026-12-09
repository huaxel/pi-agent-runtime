import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-consumer-packs.sh", import.meta.url));
const runtimeVersion = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

// The script relies on arrays, [[ ]], and pipefail, so a plain `sh` cannot run
// it. Probe bash alone and let these tests skip when only sh is present.
function detectBash() {
  const probe = spawnSync("bash", ["-c", "exit 0"], { stdio: "ignore", timeout: 5_000, killSignal: "SIGKILL" });
  return !probe.error && probe.status === 0 ? "bash" : null;
}
const bash = detectBash();
const skip = bash
  ? false
  : "requires bash for arrays, [[ ]], and pipefail; on Windows run under Git Bash or WSL";

// Every rejection case must be decided from the arguments and the supplied
// manifests. Stub the toolchain so an accidental `pi`, `npm`, or `tar` call is
// a recorded failure instead of a network or build.
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "pi-consumer-packs-"));
  const bin = join(root, "bin");
  const marker = join(root, "invoked.log");
  mkdirSync(bin);
  writeFileSync(marker, "");
  for (const name of ["pi", "npm", "tar", "cmp"]) {
    const stub = join(bin, name);
    writeFileSync(stub, `#!/bin/sh\nprintf '%s %s\\n' "${name}" "$*" >> "${marker}"\nexit 0\n`);
    chmodSync(stub, 0o755);
  }
  return {
    root,
    marker,
    checkout(name, dependencies) {
      const dir = join(root, `${name.replaceAll("/", "-").replaceAll("@", "")}-checkout`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name, version: "0.0.0", dependencies }, null, 2),
      );
      return dir;
    },
    run(...args) {
      assert.ok(bash, "these cases need bash");
      return spawnSync(bash, [script, ...args], {
        encoding: "utf8",
        timeout: 60_000,
        killSignal: "SIGKILL",
        env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
      });
    },
    invocations() {
      return readFileSync(marker, "utf8").trim();
    },
    artifacts(dir) {
      return readdirSync(dir).filter((entry) => entry !== "package.json");
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function rejects(t, { args, status, stderr }) {
  const box = sandbox();
  try {
    const result = box.run(...args(box));
    assert.ifError(result.error);
    assert.equal(result.status, status, `expected exit ${status}, got ${result.status}: ${result.stderr}`);
    for (const pattern of stderr) assert.match(result.stderr, pattern);
    assert.equal(box.invocations(), "", "a rejected rehearsal must not invoke the toolchain");
  } finally {
    box.dispose();
  }
}

test("no arguments prints usage without touching the toolchain", { skip }, (t) => {
  rejects(t, { args: () => [], status: 2, stderr: [/Usage:/u] });
});

test("an unknown adapter is rejected", { skip }, (t) => {
  rejects(t, {
    args: (box) => ["--from-registry", "--adapter", "bogus", box.checkout("@juanbenjumea/pi-agy", {})],
    status: 2,
    stderr: [/Unknown adapter: bogus/u, /claude vibe agy/u],
  });
});

test("--adapter requires --from-registry", { skip }, (t) => {
  rejects(t, {
    args: (box) => ["--adapter", "agy", box.checkout("@juanbenjumea/pi-agy", {})],
    status: 2,
    stderr: [/--from-registry/u],
  });
});

test("an empty --adapter operand is rejected even when three checkouts follow", { skip }, (t) => {
  // The three positional paths are valid and pinned, so an empty operand would
  // otherwise be read as the combined form and reach the toolchain.
  const pin = { "@juanbenjumea/pi-agent-runtime": runtimeVersion };
  rejects(t, {
    args: (box) => [
      "--from-registry", "--adapter", "",
      box.checkout("@earendil-works/pi-claude-code", pin),
      box.checkout("@juanbenjumea/pi-vibe-acp", pin),
      box.checkout("@juanbenjumea/pi-agy", pin),
    ],
    status: 2,
    stderr: [/Expected --adapter to name one of: claude vibe agy/u, /empty/u],
  });
});

test("a second --adapter is rejected instead of silently overriding the first", { skip }, (t) => {
  const pin = { "@juanbenjumea/pi-agent-runtime": runtimeVersion };
  rejects(t, {
    args: (box) => [
      "--from-registry", "--adapter", "agy", "--adapter", "vibe",
      box.checkout("@juanbenjumea/pi-agy", pin),
    ],
    status: 2,
    stderr: [/Expected at most one --adapter, found agy and vibe/u],
  });
});

test("an option cannot be consumed as the --adapter operand", { skip }, (t) => {
  const pin = { "@juanbenjumea/pi-agent-runtime": runtimeVersion };
  rejects(t, {
    args: (box) => [
      "--adapter", "--from-registry",
      box.checkout("@juanbenjumea/pi-agy", pin),
    ],
    status: 2,
    stderr: [/Expected --adapter to name one of: claude vibe agy \(received --from-registry/u],
  });
});

test("a single adapter form requires exactly one checkout", { skip }, (t) => {
  rejects(t, { args: () => ["--from-registry", "--adapter", "agy"], status: 2, stderr: [/Usage:/u] });
  rejects(t, {
    args: (box) => [
      "--from-registry", "--adapter", "agy",
      box.checkout("@juanbenjumea/pi-agy", {}), box.checkout("@juanbenjumea/pi-agy", {}),
    ],
    status: 2,
    stderr: [/Usage:/u],
  });
});

test("a missing checkout path is rejected before preflight", { skip }, (t) => {
  const box = sandbox();
  const missing = join(box.root, "absent");
  try {
    const result = box.run("--from-registry", "--adapter", "agy", missing);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Expected a checkout directory at/u);
    assert.equal(box.invocations(), "");
    assert.equal(existsSync(missing), false);
  } finally {
    box.dispose();
  }
});

test("the combined form still requires three checkouts", { skip }, (t) => {
  rejects(t, {
    args: (box) => ["--from-registry", box.checkout("@earendil-works/pi-claude-code", {})],
    status: 2,
    stderr: [/Usage:/u],
  });
});

test("a recognized package name with the wrong exact pin fails preflight", { skip }, (t) => {
  const box = sandbox();
  try {
    const checkout = box.checkout("@juanbenjumea/pi-agy", { "@juanbenjumea/pi-agent-runtime": "0.0.0" });
    const result = box.run("--from-registry", "--adapter", "agy", checkout);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`pin the runtime to ${runtimeVersion.replaceAll(".", "\\.")}`, "u"));
    assert.match(result.stderr, /found 0\.0\.0/u);
    assert.equal(box.invocations(), "", "the pin is checked before packing or installing");
    assert.deepEqual(box.artifacts(checkout), [], "a rejected candidate is never packed");
  } finally {
    box.dispose();
  }
});

test("a selected adapter with the wrong package name fails preflight", { skip }, (t) => {
  const box = sandbox();
  try {
    const checkout = box.checkout("@juanbenjumea/pi-vibe-acp", { "@juanbenjumea/pi-agent-runtime": runtimeVersion });
    const result = box.run("--from-registry", "--adapter", "agy", checkout);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /to provide @juanbenjumea\/pi-agy for adapter agy/u);
    assert.match(result.stderr, /found @juanbenjumea\/pi-vibe-acp/u);
    assert.equal(box.invocations(), "");
  } finally {
    box.dispose();
  }
});

test("the combined form maps positional checkouts to adapters in order", { skip }, (t) => {
  const box = sandbox();
  try {
    const pin = { "@juanbenjumea/pi-agent-runtime": runtimeVersion };
    const result = box.run(
      "--from-registry",
      box.checkout("@earendil-works/pi-claude-code", pin),
      box.checkout("@juanbenjumea/pi-agy", pin),
      box.checkout("@juanbenjumea/pi-vibe-acp", pin),
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /to provide @juanbenjumea\/pi-vibe-acp for adapter vibe/u);
    assert.match(result.stderr, /found @juanbenjumea\/pi-agy/u);
    assert.equal(box.invocations(), "");
  } finally {
    box.dispose();
  }
});
