# Changelog

## 0.1.1

- A forced stop now interrupts an in-progress graceful wait. All callers share
  the first forced call's deadline, even when a descendant holds stdio open.
- `attachAgentStdio` now rejects pre-encoded or object-mode stderr before
  installing listeners. Piped stderr from `spawn` already meets the requirement.
- The initialize-only smoke check reports success only after worker shutdown.

## 0.1.0

- Initial shared subprocess lifecycle and stdio helpers for Pi agent adapters.
