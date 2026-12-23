# Roost Windows Service

This package runs the same Roost server as the Docker deployment, with the same SQLite database format, web dashboard, and Kasa integration. The Windows Service Control Manager starts it at boot. Nothing depends on a browser, tray process, signed-in user, Docker, or a machine-wide Node.js installation.

Use **`Roost-<version>-win-x64-Service-Setup.exe`** and its `.sha256` sidecar. It installs both the Windows service and its tray companion. The older `win-x64-Setup.exe` (without `-Service-` in its name) installs the discontinued simulation-only preview. If that preview is still running, quit it from its tray icon and optionally remove it using Windows **Installed apps**. Your service database is separate from preview data and from Docker until you explicitly import a snapshot.

The service binds to IPv4 loopback only. It does not install a firewall rule, configure a private HTTPS proxy, or publish the dashboard to the internet.

## Build a local candidate

On Windows x64, use Node.js 24.15 or later in the 24.x line and Go 1.26 or later. From the checkout root:

```powershell
npm ci
node native/windows/build-service.mjs
```

The package is written to the new directory `native/windows/out/service`. Pass a different, not-yet-existing directory as the first argument to build again without replacing it. `ROOST_GO` can point at a specific Go compiler. Keep the whole package together; the service host uses the bundled runtime and web assets.

## Operate and verify

Run the service setup executable from the Windows account you want to use for first-time Roost setup, and approve the Windows administrator prompt. Click **Open Roost** on the finish screen or click the **Roost** tray icon. Either opens your default browser. On an unclaimed database, the tray requests an expiring, one-time setup grant for that Windows account and opens **Create owner account**. If you opened the dashboard directly before claiming it, open it again from the tray. There is no command or setup code to enter.

The installer starts the `Roost` service immediately under the dedicated `NT SERVICE\Roost` account. The tray runs without administrator rights when the selected Windows user signs in. **Quit tray** hides the tray without stopping the service. After owner setup, you can use the tray or bookmark the dashboard and sign in normally. If you imported a database that already has an owner, sign in with that Roost account.

The default local dashboard is `http://127.0.0.1:8080/`. Run setup with `--port 18080`, for example, if port 8080 is occupied.

Program files live under `%ProgramFiles%\Roost Service`. The restricted database and `settings.json` live under `%ProgramData%\Roost Service\data`. To change the listener port or fixed `origins` in `settings.json`, stop `Roost`, edit the file in place as an administrator without replacing it, and restart `Roost`.

Sign in as the Roost owner and open **Settings → Logs** to read recent application events. No Windows administrator access is needed. Roost stores the latest 500 events in its private database rather than forwarding backend output. If the service itself cannot start, use the Windows **System** event log for Service Control Manager failures.

To update a running Roost Service installation from 0.1.36 or later with the Windows tray configured, run the newer Setup EXE on the service's host and choose **Update Roost**. Do not uninstall first. The service restarts briefly; your owner account, devices, settings, port, and Windows tray account are kept. Setup refuses downgrades and does not change the settings of an existing installation. If Setup says recovery is pending, run the same installer again. Do not run an older installer with `--uninstall` or remove any Roost files while recovery is pending. This is a manual update, not an automatic updater.

To remove the service, choose **Settings → Apps → Installed apps → Roost Service → Uninstall**, then approve the administrator prompt. You don’t need the downloaded setup EXE. Uninstall removes the service, tray tasks, and program files but keeps the household database and settings. You don’t need to restart before reinstalling. If your older service install (such as 0.1.36) has no **Roost Service** entry, run its setup EXE with `--uninstall`. The old **Roost** desktop app entry is separate.

As the owner, open **Add devices** and select **TP-Link Kasa** in **Integrations** to start discovery. First set up hardware in the Kasa app and keep it on a LAN reachable from the Windows machine. Leave **Local networks to scan** on **Automatic**, select specific networks, or use **Enter an IP address** for a known private address. Only supported legacy plugs and switches are eligible; do not weaken the device's security or assume a brand or model string alone guarantees compatibility. Once imported, the dashboard shows confirmed readback for power and updates reachability from background polling.

Use **Settings → Zigbee → Scan for coordinators** to find the Zigbee COM port of a Nortek HUSBZB-1 plugged into the service host. Scanning does not open the port. **Test connection** opens the selected port exclusively, briefly restarts the Zigbee radio to check for a reply, and releases the port. It does not configure a network, pair devices, or touch Z-Wave.

To access Roost from another device, configure your private HTTPS proxy separately to forward to the loopback listener and preserve the original `Host` and `Origin`. On the service host, sign in as the owner and add the exact proxy URL (for example `https://roost.example.com:8443`) under **Settings → Access → Allowed URLs**. It takes effect immediately. Any URLs already in `settings.json` remain fixed and are shown separately. Never expose the service directly or publicly.

## Moving an existing Docker deployment

Make a consistent standalone SQLite backup while writes are stopped (or use SQLite's online backup facility); never copy only the main file out of an active WAL database. Supply a rollback-journal-format snapshot with no WAL, SHM, or journal sidecars. Keep the source and an independent backup untouched. For this advanced install, build the unpacked service package using the instructions above and run its `service-install.ps1 -Install -Snapshot 'C:\Backups\roost.sqlite'` from an elevated Windows PowerShell session. The unpacked script does not register an Installed Apps entry; remove that install with `service-install.ps1 -Uninstall` or the release Setup EXE’s `--uninstall`. Seed a **new** service database; do not overwrite an installed database. Do not point Docker and Windows at the same file or operate both backends against the same devices during cutover.

Before redirecting or retiring the old instance, verify sign-in and existing devices, the private dashboard from another device, and real Kasa discovery and confirmed readback on a noncritical plug. Reboot the Windows host and verify the dashboard from the other device **before anyone signs in**. Uninstall does not delete the household database. Keep the old instance and backup available until these checks pass.
