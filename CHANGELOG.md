# Changelog

## Unreleased

## 0.5.1

- Keep an escalated bridge call alive when the agent's MCP session closes.
  `closeSession` dropped the call's escalation record along with the session, so
  an agent that recycled its Streamable HTTP session mid-turn lost the callId it
  was holding and every later poll answered "no escalated bridge call" while the
  host tool was still running. Escalated records now outlive the session that
  produced them, and records, parks, and owners are capped together at 16 with
  the oldest evicted (waking any waiting poll) so an agent that never collects
  cannot pin sessions or grow memory without bound.
- Emit `bridge.session.close` and `bridge.escalation.evict` debug events (and
  `dropped: true` on dropped polls) via `onDebug` so bridge teardown decisions
  are visible in adapter logs.

## 0.5.0

- Add the `@juanbenjumea/pi-agent-runtime/mcp` subpath: the shared Streamable
  HTTP MCP server slice (`McpServer`, `StreamableHTTPServerTransport`), bridge
  tool projection helpers (`projectBridgeTools`,
  `normalizeBridgeInputSchema`, `bridgeToolsFingerprint`, `POLL_TOOL_NAME`,
  `READ_RESULT_TOOL_NAME`), and the hardened loopback bridge core
  (`startMcpBridge`, `isBridgeInputWithinBudget`) with session management,
  park/escalate/poll delivery, optional result paging, and request budgets.
- Extend `@juanbenjumea/pi-agent-runtime/acp` with standard ACP pieces needed
  by adapters without forking `AcpClient`: `AcpContentBlock` (`text`/`image`)
  prompt content, `supportsImagePrompt`, `AcpMcpServer` for `session/new` and
  `session/load`, `authenticate(methodId, meta?)`, `capabilities._meta`,
  `AcpAgentCapabilities`, `AcpPromptCapabilities`, and extension hooks
  (`onNotification`, public `touchActivity`, exported `AcpRequestOptions`).
- Add `resolveCommand`, `parseAgentVersion`, and `detectAgentVersion` to `./acp`
  (cached `--version` probe with abort cancellation), plus `readEnvVar` on the
  main entrypoint for case-insensitive Windows environment lookup.
- Add transcript sync and reuse primitives (`anchorOf`, `decideReuse`,
  `ConversationSync`, `TranscriptAnchor`, `ReuseDecision`) implementing Plan
  006. Note: adopting `anchorOf` changes the fingerprint byte format relative to
  adapter-local implementations, so existing persisted anchors invalidate once
  and degrade safely to a full prompt.

## 0.4.0

- Add the `@juanbenjumea/pi-agent-runtime/acp` subpath: a newline-delimited
  JSON-RPC 2.0 `AcpClient` for stdio ACP agents, with initialize/authenticate,
  session new/load/prompt/cancel/close, config options and modes, streaming
  `session/update` events, permission requests, deferred client tools,
  inactivity/hard timeouts, and abort-with-grace. Protocol types are included;
  the implementation is shared by ACP adapters instead of living in one of them.

## 0.3.0

- Add `killProcessTree` and `signalProcessTree`, the process-group teardown an
  adapter that owns its launch needs: POSIX group `SIGTERM` with an optional
  grace before `SIGKILL`, Windows `taskkill /T /F` with a direct-child fallback,
  and silent best effort on an already-exited worker. `stop()` now uses the same
  implementation instead of its own copy.
- Add `IdleReaper`, the warm-worker idle clock: re-arms while the token still
  owns work, ignores a timer armed for a replaced token, and takes no worker
  state so the caller decides what closing means.
- Add `evictLeastRecent` for a capped pool: chooses the least recently used
  entry that may be evicted, so a full pool closes an idle worker instead of
  rejecting the next one.
- Add `canonicalJson`, `digest` and `textFingerprint` for launch profiles and
  persisted sync records. Key order is by UTF-16 code unit rather than locale,
  so identical settings hash identically on every machine.

## 0.2.0

- Add `readFrames` and `FrameTooLargeError` for reading byte-bounded UTF-8
  lines from unencoded worker stdout. Adapters still own JSON parsing and
  worker teardown.

## 0.1.1

- A forced stop now interrupts an in-progress graceful wait. All callers share
  the first forced call's deadline, even when a descendant holds stdio open.
- `attachAgentStdio` now rejects pre-encoded or object-mode stderr before
  installing listeners. Piped stderr from `spawn` already meets the requirement.
- The initialize-only smoke check reports success only after worker shutdown.

## 0.1.0

- Initial shared subprocess lifecycle and stdio helpers for Pi agent adapters.
