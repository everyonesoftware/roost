package handoff

import (
	"io"
	"net"
	"os"
	"os/exec"
	"testing"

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

func TestWorkerPIDFromPrivateJob(t *testing.T) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(job)
	if _, err := workerPID(job); err == nil {
		t.Fatal("an empty job identified a worker")
	}
	child := exec.Command(os.Args[0], "-test.run=^TestJobWorkerHelper$")
	child.Env = append(os.Environ(), "ROOST_HANDOFF_JOB_TEST=1")
	stdin, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = child.Process.Kill(); _ = child.Wait() }()
	pid := uint32(child.Process.Pid)
	h, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(h)
	if err := windows.AssignProcessToJobObject(job, h); err != nil {
		t.Fatal(err)
	}
	if got, err := workerPID(job); err != nil || got != pid {
		t.Fatalf("worker PID = %d, want %d (%v)", got, pid, err)
	}
}

func TestJobWorkerHelper(t *testing.T) {
	if os.Getenv("ROOST_HANDOFF_JOB_TEST") != "1" {
		t.Skip("worker subprocess only")
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}
