//go:build windows && amd64

package main

import (
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	progressUser32   = windows.NewLazySystemDLL("user32.dll")
	progressCreate   = progressUser32.NewProc("CreateWindowExW")
	progressDestroy  = progressUser32.NewProc("DestroyWindow")
	progressSetText  = progressUser32.NewProc("SetWindowTextW")
	progressMetrics  = progressUser32.NewProc("GetSystemMetrics")
	progressPeek     = progressUser32.NewProc("PeekMessageW")
	progressDispatch = progressUser32.NewProc("DispatchMessageW")
	progressUpdate   = progressUser32.NewProc("UpdateWindow")
)

type progressMessage struct {
	window         uintptr
	message        uint32
	wParam, lParam uintptr
	time           uint32
	x, y           int32
	private        uint32
}

type setupProgress struct {
	updates    chan string
	stop, done chan struct{}
}

func startSetupProgress(initial string) *setupProgress {
	p := &setupProgress{make(chan string), make(chan struct{}), make(chan struct{})}
	ready := make(chan struct{})
	go p.run(initial, ready)
	<-ready
	return p
}

func (p *setupProgress) update(text string) {
	if p != nil {
		select {
		case p.updates <- text:
		case <-p.done:
		}
	}
}

func (p *setupProgress) close() {
	if p != nil {
		close(p.stop)
		<-p.done
	}
}

func (p *setupProgress) run(initial string, ready chan<- struct{}) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(p.done)
	class := windows.StringToUTF16Ptr("STATIC")
	const width, height = 440, 124
	screenX, _, _ := progressMetrics.Call(0) // SM_CXSCREEN
	screenY, _, _ := progressMetrics.Call(1) // SM_CYSCREEN
	window, _, _ := progressCreate.Call(0, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Roost Service Setup"))),
		0x10C00000, (max(screenX, width)-width)/2, (max(screenY, height)-height)/2, width, height, 0, 0, 0, 0) // WS_VISIBLE | WS_CAPTION
	if window == 0 {
		close(ready)
		return
	}
	defer progressDestroy.Call(window)
	label, _, _ := progressCreate.Call(0, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(initial))),
		0x50000201, 12, 8, width-34, 68, window, 0, 0, 0) // WS_CHILD | WS_VISIBLE | SS_CENTERIMAGE | SS_CENTER
	if label == 0 {
		close(ready)
		return
	}
	progressUpdate.Call(window)
	progressUpdate.Call(label)
	close(ready)
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-p.stop:
			return
		case text := <-p.updates:
			progressSetText.Call(label, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(text))))
		case <-ticker.C:
			var msg progressMessage
			for {
				ok, _, _ := progressPeek.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1) // PM_REMOVE
				if ok == 0 {
					break
				}
				// This window reports progress; closing it must not be mistaken for cancelling Setup.
				if msg.message != 0x0010 && !(msg.message == 0x0112 && msg.wParam&0xfff0 == 0xf060) {
					progressDispatch.Call(uintptr(unsafe.Pointer(&msg)))
				}
			}
		}
	}
}
