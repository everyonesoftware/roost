// RoostTray is the interactive companion to the installed Windows service.
package main

import (
	"context"
	"os"
	"sync/atomic"

	"golang.org/x/sys/windows"

	"roost.local/windows/handoff"
	"roost.local/windows/tray"
)

func main() { os.Exit(run(os.Args[1:])) }

func run(args []string) int {
	openOnStart := len(args) == 1 && args[0] == "--open"
	if len(args) != 0 && !openOnStart {
		return 2
	}
	if err := windows.SetDefaultDllDirectories(windows.LOAD_LIBRARY_SEARCH_SYSTEM32); err != nil {
		return 1
	}
	// The service and setup never start a browser using an elevated token.
	token := windows.GetCurrentProcessToken()
	if token.IsElevated() {
		return 1
	}
	user, err := token.GetTokenUser()
	if err != nil {
		return 1
	}
	// Local scopes the mutex to this Windows session. Different users, including
	// sessions on the same computer, don't share a notification icon.
	name := windows.StringToUTF16Ptr(`Local\Roost.Service.Tray.` + user.User.Sid.String())
	instance, err := windows.CreateMutex(nil, false, name)
	if instance == 0 {
		tray.ReportError("Couldn't start the Roost tray. Try opening Roost again.")
		return 1
	}
	defer windows.CloseHandle(instance)
	if err == windows.ERROR_ALREADY_EXISTS {
		// The installer's Open button can be used when startup already created
		// the icon. Don't create a second icon; use the same protected opener.
		if openOnStart && !openDashboard(context.Background()) {
			return 1
		}
		return 0
	}
	if err != nil {
		return 1
	}

	ctx, quitTray := context.WithCancel(context.Background())
	defer quitTray()
	var opening atomic.Bool
	open := func() {
		if opening.CompareAndSwap(false, true) {
			go func() {
				defer opening.Store(false)
				openDashboard(ctx)
			}()
		}
	}
	if err := tray.RunService(ctx, open, quitTray, openOnStart); err != nil {
		tray.ReportError("Couldn't show the Roost tray icon. Try opening Roost again.")
		return 1
	}
	return 0
}

func openDashboard(ctx context.Context) bool {
	address, err := handoff.BrowserURL()
	if ctx.Err() != nil {
		return false
	}
	if err != nil {
		tray.ReportError("Couldn't connect to the Roost service. Make sure it's running and you're signed into the Windows account selected during setup.")
		return false
	}
	if err := tray.OpenDashboard(address); err != nil {
		tray.ReportError("Couldn't open Roost in your default browser. Check your Windows default browser and try again.")
		return false
	}
	return true
}
