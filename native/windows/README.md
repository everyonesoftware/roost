# Roost for Windows

For a Docker replacement that starts before sign-in and supports physical Kasa devices, see the [Windows service package](SERVICE.md). The per-user Roost Preview described below is not that service.

`Roost.exe` is a Windows x64 background app with a native notification-area icon. It bundles the Go HTTP server, SQLite and the existing Roost web interface; Node.js is needed only for the build script and smoke test, not to run the executable.

1. Download the Windows x64 Velopack installer from the [latest release](https://github.com/everyonesoftware/roost/releases/latest). After installation, open **Roost** from the Start menu. If the icon is hidden, check the notification-area overflow (`^`). You can also run a locally built `Roost.exe` without an installer.
2. Left-click the Roost house icon to open the web interface. Right-click for **Roost** or **Quit Roost…**. Closing the browser does not stop the server.
3. Create a fresh preview owner account on first launch. Open the browser from the tray to authorize this step; there is no code to enter. Quit from the notification area and confirm to stop the listener and close SQLite.

The Windows app uses an OS-assigned IPv4 loopback port and a separate database at `%APPDATA%\Roost Preview\roost-preview.sqlite`. It does not use or migrate the current Roost database. It is not a replacement for the deployed server: physical Kasa devices, remote access, and remembered HTTPS sign-in are not available. Simulated devices can be exercised through the API. The installer adds a Start menu shortcut and a Windows uninstall entry. It does not configure startup or in-app automatic updates.

## Build and verify

From the checkout root with Go 1.26+ and Node.js available:

```powershell
node native/windows/build.mjs
$env:ROOST_PREVIEW_EXE = (Resolve-Path native/windows/out/Roost.exe).Path
node --test native/windows/preview.test.mjs
Push-Location native/windows
go test ./...
go vet ./...
$env:ROOST_TRAY_DESKTOP_TEST = '1'
go test -count=1 -v ./tray
Remove-Item Env:ROOST_TRAY_DESKTOP_TEST
Pop-Location
```

Pass an output path to the build script to override `native/windows/out/Roost.exe`, or set `ROOST_GO` to an exact compiler path. Set `ROOST_TEST_BROWSER` to a Chromium executable to exercise tray-authorized owner setup in the browser smoke test. The desktop tray test requires an interactive Explorer session. See [server/README.md](server/README.md) for storage and API details.
