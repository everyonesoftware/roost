//go:build windows && amd64

package main

import (
	"runtime"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	progressUser32     = windows.NewLazySystemDLL("user32.dll")
	progressCreate     = progressUser32.NewProc("CreateWindowExW")
	progressDestroy    = progressUser32.NewProc("DestroyWindow")
	progressSetText    = progressUser32.NewProc("SetWindowTextW")
	progressMetrics    = progressUser32.NewProc("GetSystemMetrics")
	progressPeek       = progressUser32.NewProc("PeekMessageW")
	progressDispatch   = progressUser32.NewProc("DispatchMessageW")
	progressUpdate     = progressUser32.NewProc("UpdateWindow")
	progressSend       = progressUser32.NewProc("SendMessageW")
	progressClient     = progressUser32.NewProc("GetClientRect")
	progressRedraw     = progressUser32.NewProc("InvalidateRect")
	progressBegin      = progressUser32.NewProc("BeginPaint")
	progressEnd        = progressUser32.NewProc("EndPaint")
	progressFill       = progressUser32.NewProc("FillRect")
	progressDefault    = progressUser32.NewProc("DefWindowProcW")
	progressGDI        = windows.NewLazySystemDLL("gdi32.dll")
	progressTextColor  = progressGDI.NewProc("SetTextColor")
	progressBackground = progressGDI.NewProc("SetBkColor")
	progressColor      = progressUser32.NewProc("GetSysColor")
	progressParameters = progressUser32.NewProc("SystemParametersInfoW")
	progressClass      = windows.StringToUTF16Ptr("RoostSetupProgressWindow")
	progressRegister   sync.Once
	progressAtom       uintptr
)

type progressRect struct{ left, top, right, bottom int32 }
type progressWindowClass struct {
	size, style                                               uint32
	procedure                                                 uintptr
	classBytes, windowBytes                                   int32
	instance, icon, cursor, background, menu, name, smallIcon uintptr
}
type progressPaint struct {
	dc              uintptr
	erase           int32
	paint           progressRect
	restore, update int32
	reserved        [32]byte
}

func progressTrack(window uintptr) progressRect {
	var client progressRect
	progressClient.Call(window, uintptr(unsafe.Pointer(&client)))
	inset := (client.right*24 + 220) / 440
	bottom := client.bottom - inset
	return progressRect{inset, bottom - max(4, (client.right*5+220)/440), client.right - inset, bottom}
}

var progressWndProc = windows.NewCallback(func(window uintptr, message uint32, wParam, lParam uintptr) uintptr {
	switch message {
	case 0x0010: // WM_CLOSE: this progress display cannot cancel Setup.
		return 0
	case 0x000f: // WM_PAINT
		var paint progressPaint
		dc, _, _ := progressBegin.Call(window, uintptr(unsafe.Pointer(&paint)))
		if dc != 0 {
			track := progressTrack(window)
			progressFill.Call(dc, uintptr(unsafe.Pointer(&track)), 16) // COLOR_BTNFACE + 1
			segment := track
			width := track.right - track.left
			phase := time.Now().UnixMilli() % 2400
			if phase > 1200 {
				phase = 2400 - phase
			}
			var animate uint32
			ok, _, _ := progressParameters.Call(0x1042, 0, uintptr(unsafe.Pointer(&animate)), 0) // SPI_GETCLIENTAREAANIMATION
			if ok != 0 && animate == 0 {
				phase = 0
			}
			segment.left += int32(int64(width-width/4) * phase / 1200)
			segment.right = segment.left + width/4
			progressFill.Call(dc, uintptr(unsafe.Pointer(&segment)), 14) // COLOR_HIGHLIGHT + 1
		}
		progressEnd.Call(window, uintptr(unsafe.Pointer(&paint)))
		return 0
	case 0x0138: // WM_CTLCOLORSTATIC: match the text background to the window, including high contrast.
		foreground, _, _ := progressColor.Call(8) // COLOR_WINDOWTEXT
		background, _, _ := progressColor.Call(5) // COLOR_WINDOW
		progressTextColor.Call(wParam, foreground)
		progressBackground.Call(wParam, background)
		brush, _, _ := progressUser32.NewProc("GetSysColorBrush").Call(5)
		return brush
	}
	result, _, _ := progressDefault.Call(window, uintptr(message), wParam, lParam)
	return result
})

func progressHeading(text string) string {
	switch text {
	case "Installing and starting the Roost service…":
		return "Installing Roost"
	case "Preparing the update and protecting household data…", "Updating files and restarting the Roost service…":
		return "Updating Roost"
	case "Restoring the previous Roost installation…":
		return "Restoring the previous version"
	case "Removing the Roost service and keeping household data…":
		return "Uninstalling Roost"
	case "Roost is running. Finishing setup…", "Cleaning up temporary installer files…", "Setup finished. See the result dialog.":
		return "Finishing setup"
	default:
		return "Preparing Roost"
	}
}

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
	p.runAtScale(initial, ready, 0)
}

func (p *setupProgress) runAtScale(initial string, ready chan<- struct{}, dpi uintptr) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(p.done)
	setDPI := progressUser32.NewProc("SetThreadDpiAwarenessContext")
	if setDPI.Find() == nil {
		previous, _, _ := setDPI.Call(^uintptr(1)) // DPI_AWARENESS_CONTEXT_SYSTEM_AWARE
		if previous != 0 {
			defer setDPI.Call(previous)
		}
	}
	frameDPI := uintptr(96)
	getDPI := progressUser32.NewProc("GetDpiForSystem")
	if getDPI.Find() == nil {
		if reported, _, _ := getDPI.Call(); reported != 0 {
			frameDPI = reported
		}
	}
	if dpi == 0 {
		dpi = frameDPI
	}
	scale := func(value uintptr) uintptr { return (value*dpi + 48) / 96 }
	instance, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetModuleHandleW").Call(0)
	progressRegister.Do(func() {
		cursor, _, _ := progressUser32.NewProc("LoadCursorW").Call(0, 32512) // IDC_ARROW
		class := progressWindowClass{procedure: progressWndProc, instance: instance, cursor: cursor,
			background: 6, name: uintptr(unsafe.Pointer(progressClass))} // COLOR_WINDOW + 1
		class.size = uint32(unsafe.Sizeof(class))
		progressAtom, _, _ = progressUser32.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&class)))
	})
	if progressAtom == 0 {
		close(ready)
		return
	}
	const style = 0x02C00000 // WS_CLIPCHILDREN | WS_CAPTION
	frame := progressRect{right: int32(scale(440)), bottom: int32(scale(137))}
	adjust := progressUser32.NewProc("AdjustWindowRectExForDpi")
	if adjust.Find() == nil {
		adjust.Call(uintptr(unsafe.Pointer(&frame)), style, 0, 0, frameDPI)
	} else {
		progressUser32.NewProc("AdjustWindowRectEx").Call(uintptr(unsafe.Pointer(&frame)), style, 0, 0)
	}
	width, height := uintptr(frame.right-frame.left), uintptr(frame.bottom-frame.top)
	screenX, _, _ := progressMetrics.Call(0) // SM_CXSCREEN
	screenY, _, _ := progressMetrics.Call(1) // SM_CYSCREEN
	window, _, _ := progressCreate.Call(0, progressAtom, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Roost Service Setup"))),
		style, (max(screenX, width)-width)/2, (max(screenY, height)-height)/2, width, height, 0, 0, instance, 0)
	if window == 0 {
		close(ready)
		return
	}
	font := func(size, weight uintptr) uintptr {
		handle, _, _ := progressGDI.NewProc("CreateFontW").Call(-scale(size), 0, 0, 0, weight, 0, 0, 0, 1, 0, 0, 5, 0,
			uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("Segoe UI"))))
		return handle
	}
	headingFont, statusFont := font(22, 600), font(15, 400)
	defer func() {
		progressDestroy.Call(window)
		deleteObject := progressGDI.NewProc("DeleteObject")
		if headingFont != 0 {
			deleteObject.Call(headingFont)
		}
		if statusFont != 0 {
			deleteObject.Call(statusFont)
		}
	}()
	label := func(text string, y, height, font uintptr) uintptr {
		child, _, _ := progressCreate.Call(0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr("STATIC"))),
			uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(text))), 0x50000080, scale(24), scale(y), scale(392), scale(height), window, 0, instance, 0) // WS_CHILD | WS_VISIBLE | SS_NOPREFIX | SS_LEFT
		if child != 0 && font != 0 {
			progressSend.Call(child, 0x30, font, 0)
		} // WM_SETFONT
		return child
	}
	heading := label(progressHeading(initial), 22, 30, headingFont)
	status := label(initial, 60, 42, statusFont)
	if heading == 0 || status == 0 {
		close(ready)
		return
	}
	progressUser32.NewProc("ShowWindow").Call(window, 4) // SW_SHOWNOACTIVATE
	progressUpdate.Call(window)
	progressUpdate.Call(heading)
	progressUpdate.Call(status)
	close(ready)
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-p.stop:
			return
		case text := <-p.updates:
			progressSetText.Call(heading, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(progressHeading(text)))))
			if text == "Restoring the previous Roost installation…" {
				text = "Setup is restoring your files and household data."
			}
			progressSetText.Call(status, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(text))))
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
			track := progressTrack(window)
			progressRedraw.Call(window, uintptr(unsafe.Pointer(&track)), 0)
		}
	}
}
