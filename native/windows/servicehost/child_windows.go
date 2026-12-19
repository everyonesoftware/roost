package main

import (
	"bufio"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ProcThreadAttributeValue(ProcThreadAttributeJobList, FALSE, TRUE, FALSE).
// This assigns the job as part of CreateProcess (Windows 10 / Server 2016+).
// Starting the child and assigning it later leaves an orphan window on host kill.
const procThreadAttributeJobList = 0x0002000d

type child struct {
	stdin *os.File
	job   windows.Handle
	pid   uint32 // Assigned by CreateProcess to the exact bundled Node worker.
	ready chan bool
	done  chan struct{}
	clean bool // Written before done closes.
}

func (c *child) close() {
	_ = c.stdin.Close()
	_ = windows.CloseHandle(c.job) // Kills any remaining processes in the job.
	// Reap the backend, but don't hold SCM indefinitely if Windows is still
	// cancelling I/O for a terminated process.
	select {
	case <-c.done:
	case <-time.After(2 * time.Second):
	}
}

func launchChild(root, dataDir string) (*child, *failure) {
	node := filepath.Join(root, "runtime", "node.exe")
	entry := filepath.Join(root, "backend", "service.mjs")
	for _, file := range []struct{ path, message string }{
		{node, "bundled Node executable is missing or inaccessible"},
		{entry, "bundled backend entry is missing or inaccessible"},
	} {
		info, err := os.Stat(file.path)
		if err != nil || !info.Mode().IsRegular() {
			return nil, launchFailure(windows.ERROR_FILE_NOT_FOUND, file.message, err)
		}
	}

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not create the backend job", err)
	}
	keepJob := false
	defer func() {
		if !keepJob {
			_ = windows.CloseHandle(job)
		}
	}()
	var jobLimits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	jobLimits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&jobLimits)), uint32(unsafe.Sizeof(jobLimits))); err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not configure the backend job", err)
	}

	var childIn, hostIn, hostOut, childOut, childErr windows.Handle
	defer func() {
		for _, handle := range []windows.Handle{childIn, hostIn, hostOut, childOut, childErr} {
			if handle != 0 && handle != windows.InvalidHandle {
				_ = windows.CloseHandle(handle)
			}
		}
	}()
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), InheritHandle: 1}
	if err := windows.CreatePipe(&childIn, &hostIn, &sa, 0); err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not create the backend input pipe", err)
	}
	if err := windows.CreatePipe(&hostOut, &childOut, &sa, 0); err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not create the backend output pipe", err)
	}
	for _, handle := range []windows.Handle{hostIn, hostOut} {
		if err := windows.SetHandleInformation(handle, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
			return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not isolate the host pipe handles", err)
		}
	}
	childErr, err = windows.CreateFile(windows.StringToUTF16Ptr("NUL"), windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, &sa, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not open the backend error sink", err)
	}

	attrs, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not allocate backend process attributes", err)
	}
	defer attrs.Delete()
	handles := [...]windows.Handle{childIn, childOut, childErr}
	if err := attrs.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles), unsafe.Sizeof(handles)); err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not restrict backend handle inheritance", err)
	}
	jobs := [...]windows.Handle{job}
	if err := attrs.Update(procThreadAttributeJobList, unsafe.Pointer(&jobs), unsafe.Sizeof(jobs)); err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not attach the backend to the job", err)
	}
	info := windows.StartupInfoEx{
		StartupInfo: windows.StartupInfo{
			Cb: uint32(unsafe.Sizeof(windows.StartupInfoEx{})), Flags: windows.STARTF_USESTDHANDLES,
			StdInput: childIn, StdOutput: childOut, StdErr: childErr,
		},
		ProcThreadAttributeList: attrs.List(),
	}
	commandLine, err := windows.UTF16PtrFromString(windows.ComposeCommandLine([]string{node, entry, dataDir}))
	if err != nil {
		return nil, launchFailure(windows.ERROR_INVALID_PARAMETER, "invalid backend process arguments", err)
	}
	var process windows.ProcessInformation
	environment := childEnvironment(dataDir)
	if err := windows.CreateProcess(windows.StringToUTF16Ptr(node), commandLine, nil, nil, true,
		windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_NO_WINDOW|windows.CREATE_UNICODE_ENVIRONMENT,
		&environment[0], windows.StringToUTF16Ptr(root),
		&info.StartupInfo, &process); err != nil {
		return nil, launchFailure(windows.ERROR_GEN_FAILURE, "could not start bundled Node in the backend job", err)
	}
	_ = windows.CloseHandle(process.Thread)
	c := &child{
		stdin: os.NewFile(uintptr(hostIn), "backend stdin"), job: job, pid: process.ProcessId,
		ready: make(chan bool, 1), done: make(chan struct{}),
	}
	stdout := os.NewFile(uintptr(hostOut), "backend stdout")
	hostIn, hostOut, keepJob = 0, 0, true
	go c.readOutput(stdout)
	go func() {
		defer windows.CloseHandle(process.Process)
		state, err := windows.WaitForSingleObject(process.Process, windows.INFINITE)
		var code uint32
		c.clean = err == nil && state == windows.WAIT_OBJECT_0 &&
			windows.GetExitCodeProcess(process.Process, &code) == nil && code == 0
		// Publish the exit before letting Windows reuse this process ID.
		close(c.done)
	}()
	return c, nil
}

func childEnvironment(dataDir string) []uint16 {
	var entries []string
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(name) {
		case "NODE_OPTIONS", "NODE_PATH", "TEMP", "TMP":
			continue
		}
		entries = append(entries, entry)
	}
	entries = append(entries, "TEMP="+dataDir, "TMP="+dataDir)
	sort.Slice(entries, func(i, j int) bool { return strings.ToUpper(entries[i]) < strings.ToUpper(entries[j]) })
	return utf16.Encode([]rune(strings.Join(entries, "\x00") + "\x00\x00"))
}

func (c *child) readOutput(stdout *os.File) {
	defer stdout.Close()
	reader := bufio.NewReaderSize(stdout, 32)
	line, err := reader.ReadSlice('\n')
	if len(line) != 0 || !errors.Is(err, io.EOF) {
		c.ready <- err == nil && string(line) == readyLine
	}
	_, _ = io.Copy(io.Discard, reader)
}

func launchFailure(fallback windows.Errno, message string, err error) *failure {
	var code windows.Errno
	if !errors.As(err, &code) || code == 0 {
		code = fallback
	}
	return &failure{code, message}
}
