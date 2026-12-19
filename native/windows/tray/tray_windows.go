// Package tray provides the Roost notification-area icon on Windows.
package tray

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"runtime"
	"sync"
	"syscall"
	"unsafe"

	win "golang.org/x/sys/windows"
)

const (
	windowClass   = "Roost.Windows.Tray"
	iconID        = 1
	wmClose       = 0x0010
	wmCommand     = 0x0111
	wmTimer       = 0x0113
	wmContext     = 0x007b // WM_CONTEXTMENU
	wmNull        = 0x0000
	wmNotify      = 0x8001 // private WM_APP messages
	wmStop        = 0x8002
	ninSelect     = 0x0400
	ninKeySelect  = 0x0401
	nimAdd        = 0
	nimDelete     = 2
	nimSetFocus   = 3
	nimSetVersion = 4
	openItem      = 1
	quitItem      = 2
	iconRetry     = 1
	iconRetryMS   = 1500
)

var (
	user32                = syscall.NewLazyDLL("user32.dll")
	shell32               = syscall.NewLazyDLL("shell32.dll")
	getModuleHandle       = syscall.NewLazyDLL("kernel32.dll").NewProc("GetModuleHandleW")
	registerClass         = user32.NewProc("RegisterClassExW")
	unregisterClass       = user32.NewProc("UnregisterClassW")
	createWindow          = user32.NewProc("CreateWindowExW")
	destroyWindow         = user32.NewProc("DestroyWindow")
	defWindowProc         = user32.NewProc("DefWindowProcW")
	registerWindowMessage = user32.NewProc("RegisterWindowMessageW")
	getMessage            = user32.NewProc("GetMessageW")
	translateMessage      = user32.NewProc("TranslateMessage")
	dispatchMessage       = user32.NewProc("DispatchMessageW")
	postMessage           = user32.NewProc("PostMessageW")
	setTimer              = user32.NewProc("SetTimer")
	killTimer             = user32.NewProc("KillTimer")
	createIcon            = user32.NewProc("CreateIcon")
	destroyIcon           = user32.NewProc("DestroyIcon")
	createPopupMenu       = user32.NewProc("CreatePopupMenu")
	appendMenu            = user32.NewProc("AppendMenuW")
	destroyMenu           = user32.NewProc("DestroyMenu")
	endMenu               = user32.NewProc("EndMenu")
	setForegroundWindow   = user32.NewProc("SetForegroundWindow")
	setThreadDPI          = user32.NewProc("SetThreadDpiAwarenessContext")
	getSystemMetrics      = user32.NewProc("GetSystemMetrics")
	trackPopupMenu        = user32.NewProc("TrackPopupMenuEx")
	getCursorPos          = user32.NewProc("GetCursorPos")
	getWindow             = user32.NewProc("GetWindow")
	messageBox            = user32.NewProc("MessageBoxW")
	notifyIcon            = shell32.NewProc("Shell_NotifyIconW")
	notifyIconGetRect     = shell32.NewProc("Shell_NotifyIconGetRect")
	shellExecute          = shell32.NewProc("ShellExecuteW")
	windowCallback        = syscall.NewCallback(windowProc)
	windows               sync.Map // HWND -> *notificationArea; callbacks always run on the owner thread
)

type point struct{ x, y int32 }
type rect struct{ left, top, right, bottom int32 }
type winMessage struct {
	window         uintptr
	message        uint32
	wParam, lParam uintptr
	time           uint32
	point          point
	private        uint32
}
type winClass struct {
	size, style                        uint32
	windowProc                         uintptr
	classExtra, windowExtra            int32
	instance, icon, cursor, background uintptr
	menuName, className                *uint16
	smallIcon                          uintptr
}
type notificationData struct {
	size                       uint32
	window                     uintptr
	id, flags, callbackMessage uint32
	icon                       uintptr
	tip                        [128]uint16
	state, stateMask           uint32
	info                       [256]uint16
	version                    uint32
	infoTitle                  [64]uint16
	infoFlags                  uint32
	guid                       [16]byte
	balloonIcon                uintptr
}
type notificationIdentifier struct {
	size   uint32
	window uintptr
	id     uint32
	guid   [16]byte
}

type notificationArea struct {
	ctx                               context.Context
	openBrowser                       func(uintptr) error
	attachIcon                        func(*notificationArea) error
	service                           bool
	requestStop                       func()
	data                              notificationData
	taskbarCreated                    uint32
	menu                              uintptr
	added, stopping, busy, confirming bool
	err                               error
}

// Run owns a single Roost tray icon and blocks until ctx is cancelled or a
// native operation fails. requestStop should initiate caller shutdown without
// waiting for Run itself; it is called only after the user confirms Quit.
func Run(ctx context.Context, browserURL string, requestStop func()) error {
	if ctx.Err() != nil {
		return nil
	}
	if _, err := browserAddress(browserURL); err != nil {
		return err
	}
	return run(ctx, func(owner uintptr) error { return openURL(owner, browserURL) }, requestStop, false, false, (*notificationArea).add)
}

// RunService owns only the tray process; the caller's callback must never stop SCM.
// openDashboard is shared by icon activation, the menu, and installer handoff.
func RunService(ctx context.Context, openDashboard func(), quitTray func(), openOnStart bool) error {
	if openDashboard == nil {
		return errors.New("Roost tray requires a dashboard opener")
	}
	return run(ctx, func(uintptr) error { openDashboard(); return nil }, quitTray, true, openOnStart, (*notificationArea).add)
}

// OpenDashboard opens a resolved address using the interactive user's default browser.
func OpenDashboard(browserURL string) error { return openURL(0, browserURL) }

func browserAddress(browserURL string) (*uint16, error) {
	parsed, err := url.Parse(browserURL)
	if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return nil, errors.New("Roost tray requires an HTTP or HTTPS browser URL")
	}
	address, err := syscall.UTF16PtrFromString(browserURL)
	if err != nil {
		return nil, errors.New("could not encode Roost browser address")
	}
	return address, nil
}

func run(ctx context.Context, openBrowser func(uintptr) error, requestStop func(), service, openOnStart bool, attachIcon func(*notificationArea) error) error {
	if ctx.Err() != nil {
		return nil
	}
	if requestStop == nil {
		return errors.New("Roost tray requires a shutdown callback")
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// Use Explorer's physical notification coordinates on mixed-DPI monitors.
	// Limit the change to our native UI thread, not the caller's process.
	if setThreadDPI.Find() == nil {
		if previous, _, _ := setThreadDPI.Call(^uintptr(3) /* PER_MONITOR_AWARE_V2 = -4 */); previous != 0 {
			defer setThreadDPI.Call(previous)
		}
	}

	instance, _, callErr := getModuleHandle.Call(0)
	if instance == 0 {
		return winError("get Roost module handle", callErr)
	}
	className := wide(windowClass)
	wc := winClass{size: uint32(unsafe.Sizeof(winClass{})), windowProc: windowCallback, instance: instance, className: className}
	if ok, _, e := registerClass.Call(uintptr(unsafe.Pointer(&wc))); ok == 0 {
		return winError("register Roost tray window class", e)
	}
	defer unregisterClass.Call(uintptr(unsafe.Pointer(className)), instance)

	// A hidden top-level window (not a message-only window) receives Explorer's
	// TaskbarCreated broadcast so it can restore the icon after Explorer restarts.
	hwnd, _, callErr := createWindow.Call(0, uintptr(unsafe.Pointer(className)), 0, 0, 0, 0, 0, 0, 0, 0, instance, 0)
	if hwnd == 0 {
		return winError("create Roost tray owner", callErr)
	}
	defer destroyWindow.Call(hwnd)
	name := wide("TaskbarCreated")
	taskbarCreated, _, callErr := registerWindowMessage.Call(uintptr(unsafe.Pointer(name)))
	if taskbarCreated == 0 {
		return winError("register Explorer restart notification", callErr)
	}
	icon, err := houseIcon(instance)
	if err != nil {
		return err
	}
	defer destroyIcon.Call(icon)
	menu, err := popupMenu(service)
	if err != nil {
		return err
	}
	defer destroyMenu.Call(menu)

	s := &notificationArea{ctx: ctx, openBrowser: openBrowser, attachIcon: attachIcon, requestStop: requestStop, taskbarCreated: uint32(taskbarCreated), menu: menu, service: service}
	s.data = notificationData{
		size: uint32(unsafe.Sizeof(notificationData{})), window: hwnd, id: iconID,
		flags:           0x01 | 0x02 | 0x04 | 0x80,        // NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP
		callbackMessage: wmNotify, icon: icon, version: 4, // NOTIFYICON_VERSION_4
	}
	copy(s.data.tip[:], syscall.StringToUTF16("Roost"))
	windows.Store(hwnd, s)
	defer windows.Delete(hwnd)
	defer func() {
		killTimer.Call(hwnd, iconRetry)
		if s.added {
			s.notify(nimDelete)
		}
	}()
	if ctx.Err() != nil {
		return nil
	}
	if err := s.refreshIcon(); err != nil {
		return err
	}
	if openOnStart {
		s.open()
	}

	posted := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(posted)
		postMessage.Call(hwnd, wmStop, 0, 0)
	})
	defer func() {
		if !stop() {
			<-posted // don't post to a destroyed or recycled HWND
		}
	}()

	for ctx.Err() == nil && s.err == nil {
		var m winMessage
		r, _, e := getMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		switch int32(r) {
		case -1:
			return winError("read Roost tray message", e)
		case 0:
			if ctx.Err() == nil {
				return errors.New("Roost tray message loop quit unexpectedly")
			}
			return nil
		}
		translateMessage.Call(uintptr(unsafe.Pointer(&m)))
		dispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
	}
	return s.err
}

func (s *notificationArea) notify(op uintptr) bool {
	r, _, _ := notifyIcon.Call(op, uintptr(unsafe.Pointer(&s.data)))
	return r != 0
}

func (s *notificationArea) add() error {
	s.added = s.notify(nimAdd)
	if !s.added {
		return errors.New("register Roost icon with Windows Explorer (Shell_NotifyIconW NIM_ADD failed)")
	}
	if !s.notify(nimSetVersion) {
		s.notify(nimDelete)
		s.added = false
		return errors.New("enable keyboard notifications for Roost icon (Shell_NotifyIconW NIM_SETVERSION failed)")
	}
	return nil
}

func (s *notificationArea) refreshIcon() error {
	hwnd := s.data.window
	if err := s.attachIcon(s); err != nil {
		if !s.service {
			return err
		}
		// At sign-in the desktop can be present before Explorer accepts icons.
		if id, _, callErr := setTimer.Call(hwnd, iconRetry, iconRetryMS, 0); id == 0 {
			return winError("schedule Roost tray registration retry", callErr)
		}
	} else {
		killTimer.Call(hwnd, iconRetry)
	}
	return nil
}

func windowProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	if value, ok := windows.Load(hwnd); ok {
		s := value.(*notificationArea)
		switch msg {
		case wmClose:
			return 0 // shutdown belongs to the caller, not this hidden owner
		case wmStop:
			if s.ctx.Err() != nil {
				s.closePopup()
			}
			return 0
		case wmNotify:
			if uint16(lParam>>16) == iconID && !s.busy && !s.stopping && s.ctx.Err() == nil && s.err == nil {
				switch uint16(lParam) {
				case ninSelect, ninKeySelect:
					s.open()
				case wmContext:
					s.showMenu(wParam)
				}
			}
			return 0
		case s.taskbarCreated:
			if s.ctx.Err() == nil && s.err == nil {
				s.err = s.refreshIcon()
				if s.err != nil {
					s.closePopup()
				}
			}
			return 0
		case wmTimer:
			if wParam == iconRetry {
				if !s.added && s.ctx.Err() == nil && s.err == nil {
					s.err = s.refreshIcon()
				}
				return 0
			}
		}
	}
	r, _, _ := defWindowProc.Call(hwnd, uintptr(msg), wParam, lParam)
	return r
}

func (s *notificationArea) closePopup() {
	if s.confirming {
		// MessageBox owns a temporary enabled popup on this thread.
		hwnd := s.data.window
		if popup, _, _ := getWindow.Call(hwnd, 6 /* GW_ENABLEDPOPUP */); popup != 0 && popup != hwnd {
			postMessage.Call(popup, wmCommand, 2 /* IDCANCEL */, 0)
		}
	} else if s.busy {
		endMenu.Call()
	}
}

func popupMenu(service bool) (uintptr, error) {
	menu, _, e := createPopupMenu.Call()
	if menu == 0 {
		return 0, winError("create Roost popup menu", e)
	}
	openLabel, quitLabel := "Roost", "Quit Roost…"
	if service {
		openLabel, quitLabel = "Open Roost", "Quit tray"
	}
	for _, entry := range []struct {
		id   uintptr
		text string
	}{{openItem, openLabel}, {quitItem, quitLabel}} {
		text := wide(entry.text)
		if ok, _, e := appendMenu.Call(menu, 0 /* MF_STRING */, entry.id, uintptr(unsafe.Pointer(text))); ok == 0 {
			destroyMenu.Call(menu)
			return 0, winError("append Roost popup menu item", e)
		}
	}
	return menu, nil
}

func (s *notificationArea) showMenu(anchor uintptr) {
	s.busy = true
	defer func() { s.busy = false }()
	hwnd := s.data.window
	p := point{int32(int16(anchor)), int32(int16(anchor >> 16))}
	if p == (point{-1, -1}) || p == (point{}) {
		id := notificationIdentifier{size: uint32(unsafe.Sizeof(notificationIdentifier{})), window: hwnd, id: iconID}
		var bounds rect
		if hr, _, _ := notifyIconGetRect.Call(uintptr(unsafe.Pointer(&id)), uintptr(unsafe.Pointer(&bounds))); int32(hr) >= 0 {
			p = point{(bounds.left + bounds.right) / 2, bounds.top}
		} else {
			getCursorPos.Call(uintptr(unsafe.Pointer(&p)))
		}
	}
	// Windows requires the owner in the foreground for outside-click dismissal,
	// followed by a benign posted message so the next invocation works correctly.
	setForegroundWindow.Call(hwnd)
	flags := uintptr(0x0020 | 0x0080 | 0x0100 | 0x0002) // TPM_BOTTOMALIGN | TPM_NONOTIFY | TPM_RETURNCMD | TPM_RIGHTBUTTON
	if rightAligned, _, _ := getSystemMetrics.Call(40 /* SM_MENUDROPALIGNMENT */); rightAligned != 0 {
		flags |= 0x0008 // TPM_RIGHTALIGN
	}
	item, _, _ := trackPopupMenu.Call(s.menu, flags, uintptr(p.x), uintptr(p.y), hwnd, 0)
	postMessage.Call(hwnd, wmNull, 0, 0)
	if s.ctx.Err() != nil || s.err != nil {
		return
	}
	switch item {
	case openItem:
		s.open()
	case quitItem:
		if s.service {
			s.stopping = true
			s.requestStop()
			return
		}
		s.confirming = true
		result, err := showMessage(hwnd, "Quit Roost?", 0x0001|0x0020|0x0100|0x10000) // OKCANCEL | ICONQUESTION | DEFBUTTON2 | SETFOREGROUND
		s.confirming = false
		if err != nil && s.err == nil {
			s.err = err
		}
		if result == 1 && s.ctx.Err() == nil && s.err == nil { // IDOK
			s.stopping = true
			s.requestStop()
		} else if s.ctx.Err() == nil && s.err == nil {
			s.notify(nimSetFocus)
		}
	default:
		s.notify(nimSetFocus) // Escape or outside click: return focus to the notification area
	}
}

func (s *notificationArea) open() {
	s.err = s.openBrowser(s.data.window)
}

func openURL(owner uintptr, browserURL string) error {
	address, err := browserAddress(browserURL)
	if err != nil {
		return err
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := win.CoInitializeEx(0, win.COINIT_APARTMENTTHREADED|win.COINIT_DISABLE_OLE1DDE); err != nil && err != syscall.Errno(1) {
		return errors.New("could not initialize the Windows browser launcher")
	}
	defer win.CoUninitialize()
	verb := wide("open")
	r, _, _ := shellExecute.Call(owner, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(address)), 0, 0, 1 /* SW_SHOWNORMAL */)
	if r <= 32 {
		return fmt.Errorf("open Roost in the default browser: ShellExecuteW returned %d", r)
	}
	return nil
}

// ReportError displays a native startup error when there is no tray yet.
func ReportError(message string) {
	_, _ = showMessage(0, message, 0x0010|0x10000) // MB_ICONERROR | MB_SETFOREGROUND
}

func showMessage(owner uintptr, message string, flags uintptr) (uintptr, error) {
	text, err := syscall.UTF16PtrFromString(message)
	if err != nil {
		text = wide("An unexpected Roost error occurred.")
	}
	title := wide("Roost")
	result, _, callErr := messageBox.Call(owner, uintptr(unsafe.Pointer(text)), uintptr(unsafe.Pointer(title)), flags)
	if result == 0 {
		return 0, winError("show Roost dialog", callErr)
	}
	return result, nil
}

func wide(s string) *uint16 { return syscall.StringToUTF16Ptr(s) }

func winError(operation string, err error) error {
	if err == nil || err == syscall.Errno(0) {
		return errors.New(operation + " failed")
	}
	return fmt.Errorf("%s: %w", operation, err)
}

// Rasterized by hand from the web i-home path at 16 pixels: preserve the
// pitched roof, two walls and recessed door, with no thin antialiased SVG
// strokes that can disappear at notification-area size. The dark backplate
// keeps the house legible on light and dark taskbars.
var house = [...]string{
	"................",
	"...##########...",
	"..############..",
	".######++######.",
	".#####++++#####.",
	".####++##++####.",
	".###++####++###.",
	".##+++####+++##.",
	".####+####+####.",
	".####++++++####.",
	".####++##++####.",
	".####++##++####.",
	".####++++++####.",
	"..############..",
	"...##########...",
	"................",
}

func houseIcon(instance uintptr) (uintptr, error) {
	// CreateIcon takes top-down 32-bit BGRA XOR pixels and a word-aligned
	// monochrome AND mask. Supply both for alpha and legacy shell rendering.
	const size = 16
	var pixels [size * size]uint32
	var mask [size * 2]byte
	for y, row := range house {
		for x, pixel := range row {
			switch pixel {
			case '#':
				pixels[y*size+x] = 0xff203d33
			case '+':
				pixels[y*size+x] = 0xffe5f4e7
			default:
				mask[y*2+x/8] |= 0x80 >> uint(x%8)
			}
		}
	}
	h, _, e := createIcon.Call(instance, size, size, 1, 32, uintptr(unsafe.Pointer(&mask[0])), uintptr(unsafe.Pointer(&pixels[0])))
	if h == 0 {
		return 0, winError("create Roost house icon", e)
	}
	return h, nil
}
