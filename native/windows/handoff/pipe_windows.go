// Package handoff opens the private local Roost browser handoff.
package handoff

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"runtime"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	serviceName = "Roost"
	serviceSID  = "S-1-5-80-2425682715-1072981093-2906792451-3910400017-925126350"
	pipeName    = `\\.\pipe\Roost.BrowserHandoff.v1`

	// FILE_APPEND_DATA aliases FILE_CREATE_PIPE_INSTANCE. Never give it (or
	// GENERIC_WRITE, which includes it) to clients.
	clientAccess = windows.FILE_READ_DATA | windows.FILE_WRITE_DATA | windows.FILE_READ_ATTRIBUTES | windows.SYNCHRONIZE
	requestByte  = 1
	ioTimeoutMS  = 2000
	codeOffset   = 2 + 4 // Little-endian port and listener PID.
	replySize    = codeOffset + codeLength
)

var errUnavailable = errors.New("Roost browser handoff is unavailable")

// Broker owns a single non-inheritable pipe instance for the ready worker's lifetime.
type Broker struct {
	stop windows.Handle
	done chan struct{}
	once sync.Once
}

// Start starts the production broker. Only call it after the worker is ready
// and has verified the private data directory. ownerSID comes from SCM ImagePath;
// workerPID comes from the successful CreateProcess of the bundled backend.
func Start(dataDir, ownerSID string, workerPID uint32, childDone <-chan struct{}) (*Broker, error) {
	owner, err := windows.StringToSid(ownerSID)
	if err != nil || !owner.IsValid() {
		return nil, windows.ERROR_INVALID_SID
	}
	service, err := windows.StringToSid(serviceSID)
	if err != nil {
		return nil, windows.ERROR_INVALID_SID
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || !service.Equals(user.User.Sid) {
		return nil, windows.ERROR_INVALID_OWNER
	}
	return startForWorker(pipeName, dataDir, service, owner, workerPID, childDone)
}

func startForWorker(name, dataDir string, service, owner *windows.SID, pid uint32, childDone <-chan struct{}) (*Broker, error) {
	port, err := loopbackPort(pid)
	if err != nil {
		return nil, windows.ERROR_INVALID_DATA
	}
	return start(name, dataDir, service, owner, port, pid, childDone)
}

func start(name, dataDir string, service, owner *windows.SID, port uint16, pid uint32, childDone <-chan struct{}) (*Broker, error) {
	sddl := fmt.Sprintf("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;%s)(A;;0x%x;;;%s)", service, clientAccess, owner)
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, err
	}
	stop, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return nil, err
	}
	sa := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	pipe, err := windows.CreateNamedPipe(windows.StringToUTF16Ptr(name),
		windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE|windows.FILE_FLAG_OVERLAPPED,
		windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS,
		1, replySize, 1, ioTimeoutMS, &sa)
	if err != nil {
		_ = windows.CloseHandle(stop)
		return nil, err
	}
	b := &Broker{stop: stop, done: make(chan struct{})}
	go b.serve(pipe, owner, port, pid, grantStore{dir: dataDir}, childDone)
	return b, nil
}

// Done closes if the broker exits, including when Close is called.
func (b *Broker) Done() <-chan struct{} { return b.done }

// Close interrupts outstanding pipe I/O and waits until the pipe is closed.
func (b *Broker) Close() {
	b.once.Do(func() {
		_ = windows.SetEvent(b.stop)
		<-b.done
		_ = windows.CloseHandle(b.stop)
	})
}

func (b *Broker) serve(pipe windows.Handle, owner *windows.SID, port uint16, pid uint32, grants grantStore, childDone <-chan struct{}) {
	defer close(b.done)
	defer windows.CloseHandle(pipe)
	alive := func() bool {
		select {
		case <-childDone:
			return false
		default:
		}
		state, err := windows.WaitForSingleObject(b.stop, 0)
		return err == nil && state == uint32(windows.WAIT_TIMEOUT)
	}
	for alive() {
		_, err := pipeIO(pipe, b.stop, windows.INFINITE, func(o *windows.Overlapped, _ *uint32) error {
			return windows.ConnectNamedPipe(pipe, o)
		})
		switch err {
		case nil, windows.ERROR_PIPE_CONNECTED:
			b.reply(pipe, owner, port, pid, &grants, alive)
		case windows.ERROR_NO_DATA:
			// The client connected and closed before ConnectNamedPipe ran.
		default:
			return
		}
		if err := windows.DisconnectNamedPipe(pipe); err != nil && err != windows.ERROR_PIPE_NOT_CONNECTED {
			return
		}
	}
}

func (b *Broker) reply(pipe windows.Handle, owner *windows.SID, port uint16, pid uint32, grants *grantStore, alive func() bool) {
	request := make([]byte, 1)
	if n, err := pipeRead(pipe, b.stop, request); err != nil || n != 1 || request[0] != requestByte || !isOwner(pipe, owner) || !alive() || !ownsLoopbackPort(port, pid) {
		return
	}
	code, err := grants.code(time.Now())
	if err != nil || !ownsLoopbackPort(port, pid) || !alive() {
		return
	}
	response := make([]byte, replySize)
	binary.LittleEndian.PutUint16(response, port)
	binary.LittleEndian.PutUint32(response[2:], pid)
	copy(response[codeOffset:], code)
	if n, err := pipeWrite(pipe, b.stop, response); err == nil && n == replySize {
		// DisconnectNamedPipe drops unconsumed bytes. Normally the client
		// reads the entire response and closes; bound the wait for that EOF.
		_, _ = pipeRead(pipe, b.stop, request)
	}
}

var impersonateNamedPipeClient = windows.NewLazySystemDLL("advapi32.dll").NewProc("ImpersonateNamedPipeClient")

func isOwner(pipe windows.Handle, owner *windows.SID) bool {
	// Windows attaches the effective client identity to the last pipe read.
	// Inspect it on one OS thread and revert before touching the service data.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if ok, _, _ := impersonateNamedPipeClient.Call(uintptr(pipe)); ok == 0 {
		return false
	}
	defer func() {
		if windows.RevertToSelf() != nil {
			panic("Roost could not revert pipe client identification")
		}
	}()
	thread, _ := windows.GetCurrentThread()
	var token windows.Token
	if windows.OpenThreadToken(thread, windows.TOKEN_QUERY, true, &token) != nil {
		return false
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	return err == nil && owner.Equals(user.User.Sid)
}

// BrowserURL returns an IPv4 loopback URL from the running SCM Roost service.
// The caller must not log the result: it may contain an initial setup grant.
func BrowserURL() (string, error) { return browserURL(pipeName, runningServicePID) }

func runningServicePID() (uint32, error) {
	// svc/mgr.Connect and OpenService request all access; a tray should need
	// only the default local authenticated user's connect and status rights.
	mgr, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return 0, err
	}
	defer windows.CloseServiceHandle(mgr)
	svc, err := windows.OpenService(mgr, windows.StringToUTF16Ptr(serviceName), windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return 0, err
	}
	defer windows.CloseServiceHandle(svc)
	var status windows.SERVICE_STATUS_PROCESS
	var needed uint32
	if err := windows.QueryServiceStatusEx(svc, windows.SC_STATUS_PROCESS_INFO,
		(*byte)(unsafe.Pointer(&status)), uint32(unsafe.Sizeof(status)), &needed); err != nil {
		return 0, err
	}
	if status.ServiceType != windows.SERVICE_WIN32_OWN_PROCESS || status.CurrentState != windows.SERVICE_RUNNING || status.ProcessId == 0 {
		return 0, errUnavailable
	}
	return status.ProcessId, nil
}

func browserURL(name string, runningPID func() (uint32, error)) (string, error) {
	pipe, err := openClient(name)
	if err != nil {
		return "", errUnavailable
	}
	defer windows.CloseHandle(pipe)
	var pid uint32
	if windows.GetNamedPipeServerProcessId(pipe, &pid) != nil || pid == 0 {
		return "", errUnavailable
	}
	verify := func() bool {
		running, err := runningPID()
		return err == nil && pid == running
	}
	if !verify() {
		return "", errUnavailable
	}
	if n, err := pipeWrite(pipe, 0, []byte{requestByte}); err != nil || n != 1 {
		return "", errUnavailable
	}
	reply := make([]byte, replySize)
	for total := uint32(0); total < replySize; {
		n, err := pipeRead(pipe, 0, reply[total:])
		if err != nil || n == 0 {
			return "", errUnavailable
		}
		total += n
	}
	if !verify() {
		return "", errUnavailable
	}
	port := binary.LittleEndian.Uint16(reply)
	if !ownsLoopbackPort(port, binary.LittleEndian.Uint32(reply[2:])) {
		return "", errUnavailable
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/", port)
	if code := string(reply[codeOffset:]); validCode(code) {
		url += "#roost-setup=" + code
	} else if !bytes.Equal(reply[codeOffset:], make([]byte, codeLength)) {
		return "", errUnavailable
	}
	return url, nil
}

func openClient(name string) (windows.Handle, error) {
	path := windows.StringToUTF16Ptr(name)
	deadline := time.Now().Add(time.Second)
	for {
		pipe, err := windows.CreateFile(path, clientAccess, 0, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION, 0)
		if err != windows.ERROR_PIPE_BUSY || !time.Now().Before(deadline) {
			return pipe, err
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func pipeRead(pipe, stop windows.Handle, buf []byte) (uint32, error) {
	var pin runtime.Pinner
	pin.Pin(&buf[0])
	defer pin.Unpin()
	return pipeIO(pipe, stop, ioTimeoutMS, func(o *windows.Overlapped, n *uint32) error {
		return windows.ReadFile(pipe, buf, n, o)
	})
}

func pipeWrite(pipe, stop windows.Handle, buf []byte) (uint32, error) {
	var pin runtime.Pinner
	pin.Pin(&buf[0])
	defer pin.Unpin()
	return pipeIO(pipe, stop, ioTimeoutMS, func(o *windows.Overlapped, n *uint32) error {
		return windows.WriteFile(pipe, buf, n, o)
	})
}

func pipeIO(pipe, stop windows.Handle, timeout uint32, start func(*windows.Overlapped, *uint32) error) (uint32, error) {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(event)
	o := &windows.Overlapped{HEvent: event}
	var pin runtime.Pinner
	pin.Pin(o)
	defer pin.Unpin()
	var n uint32
	if err := start(o, &n); err != windows.ERROR_IO_PENDING {
		return n, err
	}
	var state uint32
	if stop != 0 {
		state, err = windows.WaitForMultipleObjects([]windows.Handle{event, stop}, false, timeout)
	} else {
		state, err = windows.WaitForSingleObject(event, timeout)
	}
	if err != nil || state != windows.WAIT_OBJECT_0 {
		_ = windows.CancelIoEx(pipe, o)
		// Do not release any Windows-owned buffers before cancellation settles.
		_ = windows.GetOverlappedResult(pipe, o, &n, true)
		return 0, errUnavailable
	}
	err = windows.GetOverlappedResult(pipe, o, &n, false)
	return n, err
}
