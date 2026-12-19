package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

type scmFixture struct {
	requests chan svc.ChangeRequest
	statuses chan svc.Status
	exit     chan uint32
}

func startSCMHandler(t *testing.T, root, data string, timeouts limits) *scmFixture {
	t.Helper()
	f := &scmFixture{make(chan svc.ChangeRequest), make(chan svc.Status), make(chan uint32, 1)}
	h := serviceHost{root, options{dataDir: data}, timeouts}
	go func() {
		defer close(f.statuses)
		_, code := h.Execute(nil, f.requests, f.statuses)
		f.exit <- code
		close(f.exit)
	}()
	t.Cleanup(func() {
		close(f.requests)
		// Drain statuses as SCM would, so an assertion failure still stops the fixture.
		deadline := time.After(20 * time.Second)
		for {
			select {
			case _, ok := <-f.statuses:
				if !ok {
					return
				}
			case <-deadline:
				t.Error("fixture handler did not shut down")
				return
			}
		}
	})
	return f
}

func (f *scmFixture) status(t *testing.T, state svc.State, minCheckpoint uint32) svc.Status {
	t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case s, ok := <-f.statuses:
			if !ok {
				t.Fatalf("handler stopped before sending state %v checkpoint >= %d", state, minCheckpoint)
			}
			if s.State == state && s.CheckPoint >= minCheckpoint {
				return s
			}
		case <-deadline:
			t.Fatalf("did not receive state %v checkpoint >= %d", state, minCheckpoint)
		}
	}
}

func (f *scmFixture) send(t *testing.T, command svc.Cmd) {
	t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case f.requests <- svc.ChangeRequest{Cmd: command}:
			return
		case _, ok := <-f.statuses:
			if !ok {
				t.Fatalf("handler stopped before command %v", command)
			}
		case <-deadline:
			t.Fatalf("handler did not accept command %v", command)
		}
	}
}

func (f *scmFixture) assertExit(t *testing.T, want windows.Errno) {
	t.Helper()
	deadline := time.After(20 * time.Second)
	statuses := f.statuses
	for {
		select {
		case got := <-f.exit:
			if got != uint32(want) {
				t.Fatalf("SCM exit code = %d, want %d", got, want)
			}
			return
		case s, ok := <-statuses:
			if !ok {
				statuses = nil
			} else if s.State == svc.Running {
				t.Fatal("unexpected service readiness")
			}
		case <-deadline:
			t.Fatal("handler did not exit")
		}
	}
}

func TestSCMHandlerCheckpointsInterrogateAndShutdown(t *testing.T) {
	root, data := fixtureBundle(t, `
import { existsSync } from 'node:fs';
import { join } from 'node:path';
function gate(name, pass) {
  const timer = setInterval(() => {
    if (!existsSync(join(process.argv[2], name))) return;
    clearInterval(timer);
    pass();
  }, 10);
}
process.stdin.on('end', () => gate('allow-stop', () => {}));
process.stdin.resume();
gate('allow-start', () => process.stdout.write('ROOST_READY\n'));
`)
	f := startSCMHandler(t, root, data, limits{12 * time.Second, 5 * time.Second, 50 * time.Millisecond})
	if s := f.status(t, svc.StartPending, 2); s.Accepts != 0 || s.WaitHint == 0 {
		t.Fatalf("bad startup status: %+v", s)
	}
	if err := os.WriteFile(filepath.Join(data, "allow-start"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	running := f.status(t, svc.Running, 0)
	if running.Accepts != svc.AcceptStop|svc.AcceptShutdown || running.CheckPoint != 0 || running.WaitHint != 0 {
		t.Fatalf("bad running status: %+v", running)
	}
	f.send(t, svc.Interrogate)
	if got := f.status(t, svc.Running, 0); got != running {
		t.Fatalf("interrogate returned %+v, previously %+v", got, running)
	}
	f.send(t, svc.Shutdown)
	if s := f.status(t, svc.StopPending, 2); s.Accepts != 0 || s.WaitHint == 0 {
		t.Fatalf("bad shutdown status: %+v", s)
	}
	if err := os.WriteFile(filepath.Join(data, "allow-stop"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	f.assertExit(t, windows.NO_ERROR)
}

func TestSCMStartupTimeoutClosesBackendStdin(t *testing.T) {
	root, data := fixtureBundle(t, `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
process.stdout.write('ROOST_READY'); // No terminating newline.
process.stdin.on('end', () => writeFileSync(join(process.argv[2], 'timed-out'), 'EOF'));
process.stdin.resume();
`)
	// Allow cold Node startup before timing out the intentionally incomplete line.
	f := startSCMHandler(t, root, data, limits{10 * time.Second, 5 * time.Second, 50 * time.Millisecond})
	f.status(t, svc.StartPending, 2)
	f.assertExit(t, windows.ERROR_SERVICE_REQUEST_TIMEOUT)
	if got, err := os.ReadFile(filepath.Join(data, "timed-out")); err != nil || string(got) != "EOF" {
		t.Fatalf("startup timeout did not close backend stdin: %q, %v", got, err)
	}
}

func TestSCMStopTimeoutTerminatesBackend(t *testing.T) {
	root, data := fixtureBundle(t, `
process.stdout.write('ROOST_READY\n');
setInterval(() => {}, 10000);
`)
	f := startSCMHandler(t, root, data, limits{12 * time.Second, 200 * time.Millisecond, 50 * time.Millisecond})
	f.status(t, svc.Running, 0)
	f.send(t, svc.Stop)
	f.status(t, svc.StopPending, 2)
	f.assertExit(t, windows.ERROR_TIMEOUT)
}

func TestSCMUnexpectedCleanExitReturnsFailure(t *testing.T) {
	root, data := fixtureBundle(t, `
import { existsSync } from 'node:fs';
import { join } from 'node:path';
process.stdout.write('ROOST_READY\n');
setInterval(() => {
  if (existsSync(join(process.argv[2], 'exit-now'))) process.exit(0);
}, 10);
`)
	f := startSCMHandler(t, root, data, limits{12 * time.Second, 5 * time.Second, 50 * time.Millisecond})
	f.status(t, svc.Running, 0)
	if err := os.WriteFile(filepath.Join(data, "exit-now"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	f.assertExit(t, windows.ERROR_PROCESS_ABORTED)
}

func TestSCMBackendExitBeforeReadinessReturnsFailure(t *testing.T) {
	root, data := fixtureBundle(t, `process.exit(0);`)
	f := startSCMHandler(t, root, data, limits{12 * time.Second, 5 * time.Second, 50 * time.Millisecond})
	f.assertExit(t, windows.ERROR_APP_INIT_FAILURE)
}

func TestDataDirRequiredAndAbsolute(t *testing.T) {
	for _, args := range [][]string{nil, {"--data-dir", "relative"}, {"--data-dir", `\rooted-but-no-drive`}, {"--data-dir", `C:relative`}} {
		o := parseOptions(args)
		if o.name != "Roost" || o.failure == nil || o.failure.code != windows.ERROR_INVALID_PARAMETER {
			t.Fatalf("expected default name and invalid-data-dir error for %q", args)
		}
	}
	abs := t.TempDir()
	if o := parseOptions([]string{"--name", "Roost Fixture", "--data-dir", abs, "--desktop-owner-sid", "S-1-5-21-100-200-300-1001"}); o.failure != nil || o.name != "Roost Fixture" || o.dataDir != abs {
		t.Fatal("valid options were rejected or changed")
	}
}
