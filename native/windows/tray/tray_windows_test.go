package tray

import (
	"context"
	"errors"
	"os"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

func TestRunDoesNotStartAfterCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := Run(ctx, "http://127.0.0.1:12345/", func() { t.Error("requested stop") }); err != nil {
		t.Fatalf("cancelled Run returned %v", err)
	}
}

func TestRunRejectsNonBrowserURL(t *testing.T) {
	if err := Run(context.Background(), "file:///example", func() { t.Error("requested stop") }); err == nil {
		t.Fatal("Run accepted a file URL")
	}
}

func TestServiceMenuNamesIndependentTrayQuit(t *testing.T) {
	menu, err := popupMenu(true)
	if err != nil {
		t.Fatal(err)
	}
	defer destroyMenu.Call(menu)
	getString := user32.NewProc("GetMenuStringW")
	for command, want := range map[uintptr]string{openItem: "Open Roost", quitItem: "Quit tray"} {
		var text [64]uint16
		getString.Call(menu, command, uintptr(unsafe.Pointer(&text[0])), uintptr(len(text)), 0)
		if got := syscall.UTF16ToString(text[:]); got != want {
			t.Errorf("menu command %d = %q, want %q", command, got, want)
		}
	}
}

func TestHouseIconHasRoofAboveWalls(t *testing.T) {
	icon, err := houseIcon(0)
	if err != nil {
		t.Fatal(err)
	}
	defer destroyIcon.Call(icon)
	gdi := syscall.NewLazyDLL("gdi32.dll")
	screen, _, _ := user32.NewProc("GetDC").Call(0)
	if screen == 0 {
		t.Fatal("GetDC failed")
	}
	defer user32.NewProc("ReleaseDC").Call(0, screen)
	dc, _, _ := gdi.NewProc("CreateCompatibleDC").Call(screen)
	if dc == 0 {
		t.Fatal("CreateCompatibleDC failed")
	}
	defer gdi.NewProc("DeleteDC").Call(dc)
	bitmap, _, _ := gdi.NewProc("CreateCompatibleBitmap").Call(screen, 16, 16)
	if bitmap == 0 {
		t.Fatal("CreateCompatibleBitmap failed")
	}
	defer gdi.NewProc("DeleteObject").Call(bitmap)
	selectObject := gdi.NewProc("SelectObject")
	old, _, _ := selectObject.Call(dc, bitmap)
	defer selectObject.Call(dc, old)
	draw := user32.NewProc("DrawIconEx")
	if ok, _, e := draw.Call(dc, 0, 0, icon, 16, 16, 0, 0, 3 /* DI_NORMAL */); ok == 0 {
		t.Fatalf("draw icon: %v", e)
	}
	get := gdi.NewProc("GetPixel")
	roof, _, _ := get.Call(dc, 7, 4)
	inside, _, _ := get.Call(dc, 7, 11)
	if roof != 0xe7f4e5 || inside != 0x333d20 {
		t.Fatalf("roof pixel = %#06x, house interior pixel = %#06x; want pale roof above dark interior", roof, inside)
	}
}

// Requires the interactive Explorer desktop, not a headless CI/session-0 service.
func TestExplorerIconLifecycle(t *testing.T) {
	if os.Getenv("ROOST_TRAY_DESKTOP_TEST") != "1" {
		t.Skip("set ROOST_TRAY_DESKTOP_TEST=1 on an interactive Windows desktop")
	}
	for _, exit := range []string{"menu-open", "dialog-open", "quit-confirmed"} {
		t.Run(exit, func(t *testing.T) { exerciseExplorerIcon(t, exit) })
	}
	t.Run("service-opens-and-quits-tray-only", func(t *testing.T) { exerciseExplorerIcon(t, "service") })
	t.Run("service-waits-for-explorer-at-logon", func(t *testing.T) { exerciseExplorerIcon(t, "service-retry") })
}

func exerciseExplorerIcon(t *testing.T, exit string) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	requested := make(chan struct{}, 1)
	opened := make(chan struct{}, 3)
	request := func() {
		select {
		case requested <- struct{}{}:
		default:
			t.Error("duplicate request to stop")
		}
	}
	go func() {
		switch exit {
		case "service":
			done <- RunService(ctx, func() { opened <- struct{}{} }, request, true)
		case "service-retry":
			attempt := 0
			attach := func(s *notificationArea) error {
				attempt++
				if attempt == 1 {
					return errors.New("Explorer not ready yet at logon")
				}
				return s.add()
			}
			done <- run(ctx, func(uintptr) error { return nil }, request, true, false, attach)
		default:
			done <- Run(ctx, "http://127.0.0.1:12345/", request)
		}
	}()

	user := syscall.NewLazyDLL("user32.dll")
	class, _ := syscall.UTF16PtrFromString("Roost.Windows.Tray")
	find := user.NewProc("FindWindowExW")
	getThread := user.NewProc("GetWindowThreadProcessId")
	owner := func() uintptr {
		for w := uintptr(0); ; {
			w, _, _ = find.Call(0, w, uintptr(unsafe.Pointer(class)), 0)
			if w == 0 {
				return 0
			}
			var pid uint32
			getThread.Call(w, uintptr(unsafe.Pointer(&pid)))
			if int(pid) == os.Getpid() {
				return w
			}
		}
	}
	visible := user.NewProc("IsWindowVisible")
	getRect := syscall.NewLazyDLL("shell32.dll").NewProc("Shell_NotifyIconGetRect")
	type iconIdentifier struct {
		Size   uint32
		Window uintptr
		ID     uint32
		GUID   [16]byte
	}
	var id iconIdentifier
	id.Size = uint32(unsafe.Sizeof(id))
	id.ID = 1
	var rect [4]int32
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case err := <-done:
			t.Fatalf("Run exited before Explorer registered a tray icon: %v", err)
		default:
		}
		id.Window = owner()
		if id.Window != 0 {
			hr, _, _ := getRect.Call(uintptr(unsafe.Pointer(&id)), uintptr(unsafe.Pointer(&rect)))
			if int32(hr) >= 0 && rect[2] > rect[0] && rect[3] > rect[1] {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if rect[2] <= rect[0] || rect[3] <= rect[1] {
		t.Fatal("Explorer did not report a real Roost icon rectangle")
	}
	if v, _, _ := visible.Call(id.Window); v != 0 {
		t.Fatal("tray owner window is visible")
	}
	post := user.NewProc("PostMessageW")
	thread, _, _ := getThread.Call(id.Window, 0)
	assertOpened := func() {
		t.Helper()
		select {
		case <-opened:
		case <-time.After(3 * time.Second):
			t.Fatal("tray did not request the dashboard handoff")
		}
	}
	if exit == "service" {
		assertOpened() // installer --open
		if ok, _, err := post.Call(id.Window, wmNotify, 0, 1<<16|ninKeySelect); ok == 0 {
			t.Fatalf("post keyboard activation: %v", err)
		}
		assertOpened()
	}
	if exit == "service-retry" {
		// A valid Explorer rectangle after the forced initial failure proves
		// that the still-running process retried and installed the icon.
		cancel()
		select {
		case err := <-done:
			if err != nil || owner() != 0 {
				t.Fatalf("retrying tray did not stop cleanly: %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("retrying tray did not stop")
		}
		return
	}
	openMenu := func() uintptr {
		t.Helper()
		if ok, _, e := post.Call(id.Window, 0x8001, 0, (1<<16)|0x007b); ok == 0 {
			t.Fatalf("post WM_CONTEXTMENU: %v", e)
		}
		return findThreadWindow(t, thread, "#32768")
	}
	// Send the shell's v4 context notification, then read the actual Win32
	// popup menu rather than duplicating the app's list of commands in a mock.
	threadMenu := openMenu()
	send := user.NewProc("SendMessageW")
	menu, _, _ := send.Call(threadMenu, 0x01e1 /* MN_GETHMENU */, 0, 0)
	getCount := user.NewProc("GetMenuItemCount")
	if count, _, _ := getCount.Call(menu); count != 2 {
		t.Fatalf("native menu item count = %d, want 2", count)
	}
	getString := user.NewProc("GetMenuStringW")
	labels := []string{"Roost", "Quit Roost…"}
	if exit == "service" {
		labels = []string{"Open Roost", "Quit tray"}
	}
	for i, want := range labels {
		var text [64]uint16
		getString.Call(menu, uintptr(i), uintptr(unsafe.Pointer(&text[0])), uintptr(len(text)), 0x400 /* MF_BYPOSITION */)
		if got := syscall.UTF16ToString(text[:]); got != want {
			t.Errorf("native menu item %d = %q, want %q", i, got, want)
		}
	}
	choose := func(popup uintptr, keys ...uintptr) {
		t.Helper()
		for _, key := range keys {
			if ok, _, err := post.Call(popup, 0x0100 /* WM_KEYDOWN */, key, 1); ok == 0 {
				t.Fatalf("post key %#x: %v", key, err)
			}
		}
	}
	quitFromMenu := func(popup uintptr) uintptr {
		t.Helper()
		choose(popup, 0x28, 0x28, 0x0d) // Down, Down, Enter
		confirm := findThreadWindow(t, thread, "#32770")
		if focused, _, _ := send.Call(confirm, 0x0400 /* DM_GETDEFID */, 0, 0); uint16(focused) != 2 {
			t.Fatalf("confirmation default ID = %d, want Cancel", uint16(focused))
		}
		return confirm
	}
	if exit == "service" {
		choose(threadMenu, 0x28, 0x0d)
		assertOpened()
		choose(openMenu(), 0x28, 0x28, 0x0d)
		select {
		case <-requested:
		case <-time.After(3 * time.Second):
			t.Fatal("Quit tray did not request companion shutdown")
		}
	} else if exit != "menu-open" {
		confirm := quitFromMenu(threadMenu)
		if exit == "quit-confirmed" {
			send.Call(confirm, 0x0111 /* WM_COMMAND */, 2 /* IDCANCEL */, 0)
			confirm = quitFromMenu(openMenu())
			select {
			case <-requested:
				t.Fatal("Cancel requested caller shutdown")
			default:
			}
			send.Call(confirm, 0x0111 /* WM_COMMAND */, 1 /* IDOK */, 0)
			select {
			case <-requested:
			case <-time.After(3 * time.Second):
				t.Fatal("confirmed Quit did not call requestStop")
			}
			select {
			case err := <-done:
				t.Fatalf("Run exited before caller cancelled: %v", err)
			default:
			}
		}
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run blocked after context cancellation")
	}
	if owner() != 0 {
		t.Fatal("tray window leaked")
	}
	if hr, _, _ := getRect.Call(uintptr(unsafe.Pointer(&id)), uintptr(unsafe.Pointer(&rect))); int32(hr) >= 0 {
		t.Fatal("Explorer still reports the icon after cancellation")
	}
}

func findThreadWindow(t *testing.T, thread uintptr, class string) uintptr {
	t.Helper()
	user := syscall.NewLazyDLL("user32.dll")
	find := user.NewProc("FindWindowExW")
	getThread := user.NewProc("GetWindowThreadProcessId")
	visible := user.NewProc("IsWindowVisible")
	name := syscall.StringToUTF16Ptr(class)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		var w uintptr
		for {
			w, _, _ = find.Call(0, w, uintptr(unsafe.Pointer(name)), 0)
			if w == 0 {
				break
			}
			if tid, _, _ := getThread.Call(w, 0); tid == thread {
				if v, _, _ := visible.Call(w); v != 0 {
					return w
				}
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("no visible %s window on tray thread", class)
	return 0
}
