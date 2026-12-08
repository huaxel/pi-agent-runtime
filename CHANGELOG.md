# Changelog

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
