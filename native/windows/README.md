# Roost for Windows

The only supported Windows distribution is the [Roost Windows service](SERVICE.md). It starts before sign-in and supports physical Kasa devices.

## Historical preview (development only)

The old `Roost.exe` tray app is kept in source for development and historical tests, not as a release download. It runs a simulated home with separate data at `%APPDATA%\Roost Preview\roost-preview.sqlite`. It does not support physical Kasa devices, remote access, or automatic startup.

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
