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
	progressPost       = progressUser32.NewProc("PostMessageW")
	progressGetLong    = progressUser32.NewProc("GetWindowLongPtrW")
	progressSetLong    = progressUser32.NewProc("SetWindowLongPtrW")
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
	scale := func(value int32) int32 { return (client.right*value + setupWidth/2) / setupWidth }
	top := scale(316)
	return progressRect{scale(24), top, client.right - scale(24), top + max(4, scale(5))}
}

const (
	setupWidth, setupHeight = 480, 464
	setupRows               = 10
	acceptButton            = 101
	declineButton           = 102
	cancelCommand           = 2            // IDCANCEL, also sent for Escape and the close box.
	clickMessage            = 0x8001       // WM_APP + 1
	userData                = ^uintptr(20) // GWLP_USERDATA; nonzero while work is running.
)

var progressWndProc = windows.NewCallback(func(window uintptr, message uint32, wParam, lParam uintptr) uintptr {
	switch message {
	case 0x0010: // WM_CLOSE: only ever answers a question; it cannot interrupt an install.
		progressPost.Call(window, clickMessage, cancelCommand, 0)
		return 0
	case 0x0111: // WM_COMMAND
		if wParam>>16 == 0 { // BN_CLICKED
			progressPost.Call(window, clickMessage, wParam&0xffff, 0)
		}
		return 0
	case 0x000f: // WM_PAINT
		var paint progressPaint
		dc, _, _ := progressBegin.Call(window, uintptr(unsafe.Pointer(&paint)))
		busy, _, _ := progressGetLong.Call(window, userData)
		if dc != 0 && busy != 0 {
			track := progressTrack(window)
			progressFill.Call(dc, uintptr(unsafe.Pointer(&track)), 16) // COLOR_BTNFACE + 1
			segment := track
			width := track.right - track.left
			phase := time.Now().UnixMilli() % 2400
			if phase > 1200 {
				phase = 2400 - phase
			}
			var animate uint32
			// SPI_GETCLIENTAREAANIMATION
			ok, _, _ := progressParameters.Call(0x1042, 0, uintptr(unsafe.Pointer(&animate)), 0)
			if ok != 0 && animate == 0 {
				phase = 0
			}
			segment.left += int32(int64(width-width/4) * phase / 1200)
			segment.right = segment.left + width/4
			progressFill.Call(dc, uintptr(unsafe.Pointer(&segment)), 14) // COLOR_HIGHLIGHT + 1
		}
		progressEnd.Call(window, uintptr(unsafe.Pointer(&paint)))
		return 0
	case 0x0138: // WM_CTLCOLORSTATIC: match the window, including in high contrast.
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

type progressMessage struct {
	window         uintptr
	message        uint32
	wParam, lParam uintptr
	time           uint32
	x, y           int32
	private        uint32
}

// setupView is everything the window shows. A view with a reply channel waits
// for a button; any other view is work in progress.
type setupView struct {
	heading, detail string
	rows            []string
	current         int
	accept, decline string // Button labels; an empty accept leaves only decline.
	acceptDefault   bool
	reply           chan bool
}

// setupProgress is Setup's only window. Its methods are safe on a nil pointer,
// which quiet installs use.
type setupProgress struct {
	updates    chan setupView
	stop, done chan struct{}
	model      setupModel
}

func newSetupProgress(uninstall bool) *setupProgress {
	return &setupProgress{make(chan setupView), make(chan struct{}), make(chan struct{}),
		newSetupModel(uninstall)}
}

func startSetupProgress(uninstall bool) *setupProgress {
	p := newSetupProgress(uninstall)
	ready := make(chan struct{})
	go p.run(p.view(""), ready)
	<-ready
	return p
}

func (p *setupProgress) view(detail string) setupView {
	rows, current := p.model.rows(false, false)
	return setupView{heading: p.model.heading(), detail: detail, rows: rows, current: current}
}

// send reports whether the window received the view.
func (p *setupProgress) send(view setupView) bool {
	select {
	case p.updates <- view:
		return true
	case <-p.done:
		return false
	}
}

func (p *setupProgress) stage(id string) {
	if p != nil && p.model.stage(id) {
		p.send(p.view(""))
	}
}

func (p *setupProgress) detail(text string) {
	if p != nil {
		p.send(p.view(text))
	}
}

// wait shows a view with buttons and blocks until one is chosen.
func (p *setupProgress) wait(view setupView) (accepted, shown bool) {
	view.reply = make(chan bool, 1)
	if !p.send(view) {
		return false, false
	}
	select {
	case accepted = <-view.reply:
		return accepted, true
	case <-p.done:
		return false, false
	}
}

func (p *setupProgress) ask(question setupQuestion) bool {
	if p == nil {
		return false
	}
	update := question.acceptAnswer == "yes"
	if update {
		p.model.stage("confirm")
	} else {
		p.model.stage("finish")
	}
	view := p.view(question.detail)
	if !update {
		view.rows, _ = p.model.rows(false, true)
	}
	view.heading = question.heading
	view.accept, view.decline = question.accept, question.decline
	view.acceptDefault = question.acceptDefault
	accepted, _ := p.wait(view)
	p.send(p.view(""))
	return accepted
}

// report shows the outcome until it is closed. It reports false when there is no
// window to show it in.
func (p *setupProgress) report(message string, failed bool) bool {
	if p == nil {
		return false
	}
	view := p.view(message)
	view.rows, _ = p.model.rows(failed, !failed)
	view.heading, view.decline = "Roost is installed", "Close"
	if failed {
		view.heading = "Setup didn't finish"
	}
	_, shown := p.wait(view)
	return shown
}

func (p *setupProgress) close() {
	if p != nil {
		close(p.stop)
		<-p.done
	}
}

func (p *setupProgress) run(initial setupView, ready chan<- struct{}) {
	p.runAtScale(initial, ready, 0)
}

func (p *setupProgress) runAtScale(initial setupView, ready chan<- struct{}, dpi uintptr) {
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
	const style = 0x02C80000 // WS_CLIPCHILDREN | WS_CAPTION | WS_SYSMENU
	frame := progressRect{right: int32(scale(setupWidth)), bottom: int32(scale(setupHeight))}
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
	headingFont, statusFont, activeFont := font(22, 600), font(15, 400), font(15, 700)
	defer func() {
		progressDestroy.Call(window)
		deleteObject := progressGDI.NewProc("DeleteObject")
		if headingFont != 0 {
			deleteObject.Call(headingFont)
		}
		if statusFont != 0 {
			deleteObject.Call(statusFont)
		}
		if activeFont != 0 {
			deleteObject.Call(activeFont)
		}
	}()
	child := func(class, text string, style, x, y, width, height, id, font uintptr) uintptr {
		handle, _, _ := progressCreate.Call(0,
			uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(class))),
			uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(text))), style,
			scale(x), scale(y), scale(width), scale(height), window, id, instance, 0)
		if handle != 0 && font != 0 {
			progressSend.Call(handle, 0x30, font, 0) // WM_SETFONT
		}
		return handle
	}
	const labelStyle = 0x50000080  // WS_CHILD | WS_VISIBLE | SS_NOPREFIX | SS_LEFT
	const buttonStyle = 0x40010000 // WS_CHILD | WS_TABSTOP, shown only when asking
	heading := child("STATIC", "", labelStyle, 24, 20, 432, 30, 0, headingFont)
	var rows [setupRows]uintptr
	for i := range rows {
		rows[i] = child("STATIC", "", labelStyle, 24, 64+uintptr(i)*24, 432, 22, 0, statusFont)
	}
	detail := child("STATIC", "", labelStyle, 24, 334, 432, 72, 0, statusFont)
	accept := child("BUTTON", "", buttonStyle, 232, 416, 108, 32, acceptButton, statusFont)
	decline := child("BUTTON", "", buttonStyle, 348, 416, 108, 32, declineButton, statusFont)
	if heading == 0 || detail == 0 || accept == 0 || decline == 0 {
		close(ready)
		return
	}
	setText := func(handle uintptr, text string) {
		progressSetText.Call(handle, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(text))))
	}
	var reply chan bool
	show := func(view setupView) {
		reply = view.reply
		setText(heading, view.heading)
		for i, row := range rows {
			text, font := "", statusFont
			if i < len(view.rows) {
				text = view.rows[i]
				if i == view.current {
					font = activeFont
				}
			}
			progressSend.Call(row, 0x30, font, 0)
			setText(row, text)
		}
		setText(detail, view.detail)
		busy := uintptr(1)
		closeState := uintptr(1) // MF_GRAYED
		if reply != nil {
			busy, closeState = 0, 0
		}
		progressSetLong.Call(window, userData, busy)
		menu, _, _ := progressUser32.NewProc("GetSystemMenu").Call(window, 0)
		progressUser32.NewProc("EnableMenuItem").Call(menu, 0xf060, closeState) // SC_CLOSE
		for _, button := range []struct {
			handle    uintptr
			text      string
			isDefault bool
		}{{accept, view.accept, view.acceptDefault}, {decline, view.decline, !view.acceptDefault}} {
			setText(button.handle, button.text)
			visibility, style := uintptr(0), uintptr(0) // SW_HIDE, BS_PUSHBUTTON
			if reply != nil && button.text != "" {
				visibility = 5 // SW_SHOW
				if button.isDefault {
					style = 1 // BS_DEFPUSHBUTTON
				}
			}
			progressSend.Call(button.handle, 0x00f4, style, 1) // BM_SETSTYLE
			progressUser32.NewProc("ShowWindow").Call(button.handle, visibility)
		}
		progressRedraw.Call(window, 0, 1)
		if reply != nil {
			progressUser32.NewProc("SetForegroundWindow").Call(window)
			focus := decline
			if view.acceptDefault {
				focus = accept
			}
			progressUser32.NewProc("SetFocus").Call(focus)
		}
	}
	show(initial)
	progressUser32.NewProc("ShowWindow").Call(window, 4) // SW_SHOWNOACTIVATE
	progressUpdate.Call(window)
	close(ready)
	isDialog := progressUser32.NewProc("IsDialogMessageW")
	focused := progressUser32.NewProc("GetFocus")
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	pump := func() {
		var msg progressMessage
		for {
			ok, _, _ := progressPeek.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1) // PM_REMOVE
			if ok == 0 {
				break
			}
			if msg.message == clickMessage {
				if reply != nil {
					reply <- msg.wParam == acceptButton
					reply = nil
				}
				continue
			}
			// Enter presses the focused button, as it would in a dialog box.
			if msg.message == 0x0100 && msg.wParam == 0x0d { // WM_KEYDOWN, VK_RETURN
				if focus, _, _ := focused.Call(); focus == accept || focus == decline {
					progressSend.Call(focus, 0x00f5, 0, 0) // BM_CLICK
					continue
				}
			}
			if handled, _, _ := isDialog.Call(window, uintptr(unsafe.Pointer(&msg))); handled == 0 {
				progressUser32.NewProc("TranslateMessage").Call(uintptr(unsafe.Pointer(&msg)))
				progressDispatch.Call(uintptr(unsafe.Pointer(&msg)))
			}
		}
	}
	for {
		select {
		case <-p.stop:
			return
		case view := <-p.updates:
			// Discard earlier clicks so they cannot answer a new question.
			pump()
			show(view)
		case <-ticker.C:
			pump()
			if reply == nil {
				track := progressTrack(window)
				progressRedraw.Call(window, uintptr(unsafe.Pointer(&track)), 0)
			}
		}
	}
}
