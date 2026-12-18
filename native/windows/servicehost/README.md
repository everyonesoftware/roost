# Windows service host

Build from `native/windows` with `go build -o <bundle>/RoostService.exe ./servicehost` (Windows amd64). Place the bundled `runtime/node.exe` and `backend/service.mjs` beside the executable, in those subdirectories. The host passes the required absolute `--data-dir` unchanged as the backend script's only argument. SCM mode is the default; `--name` is the SCM service name and defaults to `Roost`.

For a disposable foreground run, add `--console` and keep stdin open until the host emits `ROOST_READY`. Stop with stdin EOF or Ctrl+C. The first backend stdout line must be exactly `ROOST_READY\n`; the host never forwards other backend output. Startup has a 30-second deadline and shutdown allows 10 seconds after closing backend stdin. On timeout or host death, the Windows Job terminates the remaining backend process tree. Console errors contain only fixed messages; SCM failures report a nonzero Win32 code to the System event log.

Run `go test ./servicehost -v` on Windows with Node available on `PATH`. The tests use disposable bundle and data directories and do not register an SCM service. They exercise the real console executable and child process tree, and drive the SCM handler through the same status and request channels that SCM uses.
