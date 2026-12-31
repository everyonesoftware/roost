# Windows x64 Roost Service Setup host

Build the console stub from `native/windows` with `GOOS=windows`, `GOARCH=amd64`, and `go build -trimpath -o <scratch>/RoostSetupStub.exe ./setuphost`. The release assembler appends the canonical service ZIP **unchanged**, the ZIP's unsigned little-endian 64-bit byte count, then the 16 ASCII bytes `ROOSTSERVICEZIP1`, with nothing after them. The stub alone is not an installer. Build/release verification must compare the entire embedded ZIP to the canonical ZIP and verify release checksums; local ZIP structure and CRC checks do not authenticate an unsigned artifact.

| Arguments | Behavior |
| --- | --- |
| None | Fresh install or in-place update through the embedded `service-install.ps1 -Install`. |
| `--port 1-65535` | Optional decimal loopback port for a fresh install. |
| `--uninstall` | Runs the embedded `service-install.ps1 -Uninstall`; retains household data. Keep the release Setup EXE for this command. |
| `--quiet` | Requires an already elevated caller for install/uninstall. No UAC prompt, progress window, PowerShell window, or result dialog; writes fixed or allowlisted diagnostics to stdout/stderr. |
| `--check-archive` | Non-elevated, read-only ZIP metadata, paths, member size and CRC checks. Never extracts or runs the payload. |
| `--help` | Non-elevated command help, including in a raw stub. |

Interactive install/uninstall uses one window from validation through cleanup: a checklist of steps, the update confirmation, the **Open Roost** choice, and any failure. Windows shows its own UAC consent prompt during elevation (`ShellExecuteExW` with `runas`); the elevated installer takes over the window. The checklist follows stages the script announces, not estimated percentages. The script writes `ROOST_SETUP_STAGE:<id>` and `ROOST_SETUP_ASK:<question>` lines to standard output and reads the answer from standard input. The host accepts only the fixed questions in `steps.go`, and a missing answer declines. Closing the window declines a question and is ignored while work is running. The parent waits for the elevated child and returns its exit code. CI must invoke the console-subsystem binary from an already elevated process and redirect stdout/stderr. The host uses `2` for argument errors, `3` for package failure, `4` for workspace failure, `5` for process start failure, and `6` for wait or missing confirmation. A non-elevated quiet call returns Windows error `740`, and canceled UAC returns `1223`. A PowerShell child that exits nonzero retains its actual exit code, accompanied by a setup diagnostic. Raw PowerShell output is never replayed.

Run `go test ./setuphost` on x64 Windows. Tests exercise hostile and valid ZIPs, canonical-path refusal, actual Windows PowerShell with a harmless fixture, and (only if the runner is already elevated) creation and cleanup of a disposable, ACL-protected Program Files workspace. They do not start, stop, register, or delete a service. A packaged EXE can be safely checked on a developer machine with `--check-archive`; exercise the real install/uninstall lifecycle only on an isolated elevated runner.
