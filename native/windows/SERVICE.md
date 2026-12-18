# Roost Windows Service

This package runs the same Roost server as the Docker deployment, with the same SQLite database format, web dashboard, and Kasa integration. The Windows Service Control Manager starts it at boot. Nothing depends on a browser, tray process, signed-in user, Docker, or a machine-wide Node.js installation.

Use the release asset named `Roost-<version>-win-x64-Service.zip` and its `.sha256` sidecar. The `Setup.exe` on older releases installs the discontinued simulation-only preview, not the Windows service. There is no automatic upgrade from the old tray app. Quit it from its tray icon and optionally remove it using Windows **Installed apps**. Your service database is separate from preview data and from Docker until you explicitly import a snapshot.

The service binds to IPv4 loopback only. It does not install a firewall rule, configure a private HTTPS proxy, or publish the dashboard to the internet.

## Build a local candidate

On Windows x64, use Node.js 24.15 or later in the 24.x line and Go 1.26 or later. From the checkout root:

```powershell
npm ci
node native/windows/build-service.mjs
```

The package is written to the new directory `native/windows/out/service`. Pass a different, not-yet-existing directory as the first argument to build again without replacing it. `ROOST_GO` can point at a specific Go compiler. Keep the whole package together; the service host uses the bundled runtime and web assets.

## Operate and verify

Extract the complete package into a trusted directory. In an elevated **64-bit Windows PowerShell 5.1** session opened in that directory, run:

```powershell
.\service-install.ps1 -Install
.\service-open.ps1
```

The installer registers the automatic `Roost` service under the dedicated `NT SERVICE\Roost` account and starts it immediately. The default local dashboard is `http://127.0.0.1:8080/`. Use `-Port 18080`, for example, if port 8080 is taken. On an unclaimed database, `service-open.ps1` opens the dashboard with a one-time owner grant; you do not need to copy a setup code. While the database is unclaimed, the service replaces the grant at each start. A grant from the source server or an earlier service run will not work. If you imported a database that already has an owner, just sign in with your existing Roost account.

Program files live under `%ProgramFiles%\Roost Service`. The restricted database and `settings.json` live under `%ProgramData%\Roost Service\data`. To change the port or origins after installation, stop `Roost`, edit `settings.json` in place as an administrator without replacing the file, and restart `Roost`. From the trusted extraction, `.\service-install.ps1 -Uninstall` removes the service and program files, not the data.

Choose **Add devices → TP-Link Kasa** as the owner. First set up hardware in the Kasa app and keep it on a LAN reachable from the Windows machine. Try **Scan local network**, or **Enter an IP address** for a known private address. Only supported legacy plugs and switches are eligible; do not weaken the device's security or assume a brand or model string alone guarantees compatibility. Once imported, the dashboard shows confirmed readback for power and updates reachability from background polling.

To access Roost from another device, configure your private HTTPS proxy separately to forward to the loopback listener and configure its exact external origin, for example `-Origins @('https://roost.example.com:8443')` with `-Install`. Preserve the original `Host` and `Origin`. A permitted origin is not itself a network listener or authentication. Never expose the service directly or publicly.

## Moving an existing Docker deployment

Make a consistent standalone SQLite backup while writes are stopped (or use SQLite's online backup facility); never copy only the main file out of an active WAL database. Supply a rollback-journal-format snapshot with no WAL, SHM, or journal sidecars. Keep the source and an independent backup untouched. Use `-Snapshot 'C:\Backups\roost.sqlite'` with `-Install` to seed the **new** service's data, not to overwrite an installed database. Do not point Docker and Windows at the same file or operate both backends against the same devices during cutover.

Before redirecting or retiring the old instance, verify sign-in and existing devices, the private dashboard from another device, and real Kasa discovery and confirmed readback on a noncritical plug. Reboot the Windows host and verify the dashboard from the other device **before anyone signs in**. Uninstall does not delete the household database. Keep the old instance and backup available until these checks pass.
