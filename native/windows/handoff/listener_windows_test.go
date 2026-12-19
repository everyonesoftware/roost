package handoff

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestRunningLoopbackListenerIdentity(t *testing.T) {
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	port := uint16(listener.Addr().(*net.TCPAddr).Port)
	pid := uint32(os.Getpid())
	if got, err := loopbackPort(pid); err != nil || got != port {
		t.Fatalf("running worker port = %d, want %d (%v)", got, port, err)
	}
	if !ownsLoopbackPort(port, pid) || ownsLoopbackPort(port, pid+1) {
		t.Fatal("listener check did not bind the exact port to the exact owner PID")
	}
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if ownsLoopbackPort(port, pid) {
		t.Fatal("closed listener still verified")
	}
}

func TestBrowserHandoffUsesExactWorkerWithTwoProcessesInJob(t *testing.T) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = windows.CloseHandle(job) })
	workerPID, port := launchJobFixture(t, job, "worker")
	helperPID, _ := launchJobFixture(t, job, "helper")
	name, dir, sid := fixture(t)
	if broker, err := startForWorker(name, dir, sid, sid, helperPID, nil); err == nil {
		broker.Close()
		t.Fatal("a different process in the same job redirected the handoff")
	}
	broker, err := startForWorker(name, dir, sid, sid, workerPID, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	if url, err := browserURL(name, currentPID); err != nil || url != fmt.Sprintf("http://127.0.0.1:%d/", port) {
		t.Fatalf("worker handoff returned the wrong result: %v", err)
	}
}

func launchJobFixture(t *testing.T, job windows.Handle, role string) (uint32, uint16) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestJobWorkerHelper$")
	cmd.Env = append(os.Environ(), "ROOST_HANDOFF_JOB_TEST="+role)
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = input.Close(); _ = cmd.Process.Kill(); _ = cmd.Wait() })
	pid := uint32(cmd.Process.Pid)
	h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(h)
	if err := windows.AssignProcessToJobObject(job, h); err != nil {
		t.Fatal(err)
	}
	var port uint16
	if _, err := fmt.Fscan(output, &port); err != nil {
		t.Fatalf("fixture process did not signal readiness: %v", err)
	}
	return pid, port
}

func TestJobWorkerHelper(t *testing.T) {
	switch os.Getenv("ROOST_HANDOFF_JOB_TEST") {
	case "worker":
		_, port := listenerFixture(t)
		fmt.Println(port)
	case "helper":
		fmt.Println(0)
	default:
		t.Skip("worker subprocess only")
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}
