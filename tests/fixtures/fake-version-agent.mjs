const delay = Number(process.env.FAKE_VERSION_DELAY_MS ?? 0);
const output = process.env.FAKE_VERSION_OUTPUT ?? "fake-agent v3.2.5";
setTimeout(() => process.stdout.write(output), delay);
