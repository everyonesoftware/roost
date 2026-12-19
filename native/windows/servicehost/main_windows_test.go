package main

import (
	"bufio"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestInstalledDesktopHandoffRequiresAnExplicitUser(t *testing.T) {
	dir := t.TempDir()
	for _, tc := range []struct {
		name string
		args []string
		ok   bool
	}{
		{"no owner", nil, false},
		{"system is not a desktop owner", []string{"--desktop-owner-sid", "S-1-5-18"}, false},
		{"invalid owner", []string{"--desktop-owner-sid", "not-a-sid"}, false},
		{"designated user", []string{"--desktop-owner-sid", "S-1-5-21-100-200-300-1001"}, true},
		{"console needs no owner", []string{"--console"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			opts := parseOptions(append([]string{"--data-dir", dir}, tc.args...))
			if (opts.failure == nil) != tc.ok {
				t.Errorf("accepted = %t; want %t", opts.failure == nil, tc.ok)
			}
		})
	}
}

func fixtureBundle(t *testing.T, source string) (string, string) {
	t.Helper()
	node, err := exec.LookPath("node.exe")
	if err != nil {
		t.Skip("Node is required for the disposable service fixture")
	}
	root := filepath.Join(t.TempDir(), "service bundle")
	for _, sub := range []string{"runtime", "backend", "fixture data"} {
		if err := os.MkdirAll(filepath.Join(root, sub), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	bundledNode := filepath.Join(root, "runtime", "node.exe")
	// Use separate bytes: Windows can block removing a hardlink while an
	// unrelated process is still running the shared Node executable.
	raw, err := os.ReadFile(node)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bundledNode, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "backend", "service.mjs"), []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	return root, filepath.Join(root, "fixture data")
}

func startConsole(t *testing.T, root, data string) (*exec.Cmd, io.WriteCloser, *bufio.Reader, *strings.Builder) {
	t.Helper()
	host := filepath.Join(root, "RoostService.exe")
	build := exec.Command(filepath.Join(runtime.GOROOT(), "bin", "go.exe"), "build", "-o", host, ".")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build host: %v\n%s", err, output)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, host, "--name", "RoostFixture", "--data-dir", data, "--console")
	cmd.Dir = t.TempDir() // The sibling layout must not depend on the working directory.
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancel()
		if cmd.ProcessState == nil {
			_ = cmd.Wait()
		}
	})
	return cmd, stdin, bufio.NewReader(stdout), &stderr
}

func TestConsoleGracefulEOF(t *testing.T) {
	t.Setenv("NODE_OPTIONS", "--require=C:/nonexistent-roost-test-preload.cjs")
	t.Setenv("NODE_PATH", "fixture-node-path")
	root, data := fixtureBundle(t, `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.length !== 3) process.exit(99);
if (process.env.NODE_OPTIONS || process.env.NODE_PATH ||
    process.env.TEMP !== process.argv[2] || process.env.TMP !== process.argv[2]) process.exit(98);
process.stdin.on('end', () => writeFileSync(join(process.argv[2], 'stopped'), 'EOF'));
process.stdin.resume();
process.stdout.write('ROOST_READY\n');
process.stdout.write('fixture-private-stdout\n');
process.stderr.write('fixture-private-stderr\n');
`)
	cmd, stdin, out, stderr := startConsole(t, root, data)
	if line, err := out.ReadString('\n'); err != nil || line != "ROOST_READY\n" {
		t.Fatalf("readiness = %q, %v", line, err)
	}
	if err := stdin.Close(); err != nil {
		t.Fatal(err)
	}
	extra, _ := io.ReadAll(out)
	if err := cmd.Wait(); err != nil {
		t.Fatalf("graceful stop: %v (%s)", err, stderr.String())
	}
	if len(extra) != 0 || stderr.Len() != 0 {
		t.Fatal("child output escaped the host")
	}
	if marker, err := os.ReadFile(filepath.Join(data, "stopped")); err != nil || string(marker) != "EOF" {
		t.Fatalf("child did not observe EOF: %q, %v", marker, err)
	}
}

func TestHostKillTerminatesBackendTree(t *testing.T) {
	root, data := fixtureBundle(t, `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
leaf.once('spawn', () => {
  writeFileSync(join(process.argv[2], 'pids'), process.pid + ' ' + leaf.pid);
  process.stdout.write('ROOST_READY\n');
});
setInterval(() => {}, 10000);
`)
	cmd, _, out, _ := startConsole(t, root, data)
	if line, err := out.ReadString('\n'); err != nil || line != readyLine {
		t.Fatalf("readiness = %q, %v", line, err)
	}
	pids, err := os.ReadFile(filepath.Join(data, "pids"))
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Fields(string(pids))
	if len(parts) != 2 {
		t.Fatalf("wanted backend and descendant PIDs, got %q", pids)
	}
	var processes []windows.Handle
	for _, part := range parts {
		pid, err := strconv.ParseUint(part, 10, 32)
		if err != nil {
			t.Fatal(err)
		}
		p, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_TERMINATE, false, uint32(pid))
		if err != nil {
			t.Fatal(err)
		}
		processes = append(processes, p)
		t.Cleanup(func() {
			// Clean up the two known disposable processes even if the job test fails.
			_ = windows.TerminateProcess(p, 1)
			_ = windows.CloseHandle(p)
		})
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil {
		t.Fatal("hard-killed host returned success")
	}
	for i, p := range processes {
		if status, err := windows.WaitForSingleObject(p, 2000); status != windows.WAIT_OBJECT_0 || err != nil {
			t.Errorf("process %d survived host kill: wait status %#x, %v", i, status, err)
		}
	}
}

func TestConsoleRejectsReadyOnSecondLineWithoutLeaks(t *testing.T) {
	root, data := fixtureBundle(t, `
process.stdout.write('fixture-private-first-line\nROOST_READY\n');
process.stderr.write('fixture-private-stderr\n');
process.stdin.resume();
`)
	cmd, _, out, stderr := startConsole(t, root, data)
	if output, _ := io.ReadAll(out); len(output) != 0 {
		t.Fatal("host exposed non-readiness stdout")
	}
	if err := cmd.Wait(); err == nil || stderr.String() != "RoostService: backend did not send the expected readiness line\n" {
		t.Fatal("expected a nonzero exit with a fixed readiness diagnostic")
	}
}
