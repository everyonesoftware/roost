param(
    [Parameter(Mandatory)] [string] $Setup,
    [Parameter(Mandatory)] [string] $Work,
    [Parameter(Mandatory)] [string] $Evidence,
    [Parameter(Mandatory)] [string] $Version,
    [Parameter(Mandatory)] [string] $SetupHash,
    [Parameter(Mandatory)] [string] $ArchiveHash,
    [Parameter(Mandatory)] [string] $Node,
    [Parameter(Mandatory)] [string] $HandoffProbe
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows -or -not [Environment]::Is64BitProcess -or
    $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:RUNNER_OS -cne 'Windows' -or -not $env:RUNNER_TEMP) {
    throw 'The SCM lifecycle smoke runs only on a disposable GitHub-hosted Windows runner.'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $desktopOwner = $identity.User.Value
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'The hosted SCM lifecycle requires an already elevated runner; no UAC fallback.'
    }
} finally { $identity.Dispose() }

$Work = (Resolve-Path -LiteralPath $Work).Path
$Setup = (Resolve-Path -LiteralPath $Setup).Path
$Evidence = (Resolve-Path -LiteralPath $Evidence).Path
$temp = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).Path.TrimEnd('\')
if ((Split-Path $Work -Parent) -ine $temp -or (Split-Path $Work -Leaf) -cnotmatch '\Aroost-package-[0-9a-f]{32}\z' -or
    $Version -cnotmatch '\A0\.1\.[1-9][0-9]{0,4}\z' -or
    $Setup -ine (Join-Path $Work "candidate/Roost-$Version-win-x64-Service-Setup.exe") -or
    $ArchiveHash -cnotmatch '\A[0-9a-f]{64}\z' -or $SetupHash -cnotmatch '\A[0-9a-f]{64}\z' -or
    (Get-FileHash -LiteralPath $Setup -Algorithm SHA256).Hash -ine $SetupHash) {
    throw 'Installer smoke requires an owned scratch directory and the exact candidate Setup EXE.'
}

$servicePath = 'HKLM:\SYSTEM\CurrentControlSet\Services\Roost'
$installedAppsPath = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\RoostService'
$program = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Roost Service'
$state = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'Roost Service'
$data = Join-Path $state 'data'
$database = Join-Path $data 'roost.sqlite'
$settings = Join-Path $data 'settings.json'
$pending = Join-Path $data 'pending-owner-setup'
$desktopGrant = Join-Path $data 'desktop-owner-grant.json'
$hostExe = Join-Path $program 'RoostService.exe'
$trayExe = Join-Path $program 'RoostTray.exe'
$nodeExe = Join-Path $program 'runtime/node.exe'
$image = '"{0}" --name Roost --data-dir "{1}" --desktop-owner-sid {2}' -f $hostExe, $data, $desktopOwner
$extract = Join-Path $Work 'install-input'
# Do not rely on Test-Path alone: reject reparse entries even when the target is unavailable.
foreach ($path in @($program, $state, $extract)) {
    try { [void][IO.File]::GetAttributes($path); throw "Refusing pre-existing lifecycle path: $path" }
    catch [IO.FileNotFoundException] { }
    catch [IO.DirectoryNotFoundException] { }
}
if ((Test-Path -LiteralPath $servicePath) -or (Get-Service -Name Roost -ErrorAction SilentlyContinue)) {
    throw 'Refusing pre-existing Roost service registration.'
}
if (Test-Path -LiteralPath $installedAppsPath) { throw 'Refusing a pre-existing Roost Service Installed Apps entry.' }
$taskNames = @('Roost Tray', 'Roost Open Dashboard')
if (@(Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -In $taskNames).Count) {
    throw 'Refusing pre-existing Roost tasks.'
}

$browser = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft/Edge/Application/msedge.exe'),
    (Join-Path $env:ProgramFiles 'Google/Chrome/Application/chrome.exe')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $browser) { throw 'A native Chromium browser is required for installed owner setup.' }
# Read the actual EXE overlay independently; this tree is only a comparison
# reference. Lifecycle operations must never run the extracted script directly.
$embedded = Join-Path $Work 'smoke-embedded.zip'
& $Node (Join-Path $PSScriptRoot 'service-release.mjs') --extract-embedded-zip $Setup $Version $embedded
if ((Get-FileHash -LiteralPath $embedded -Algorithm SHA256).Hash -ine $ArchiveHash) {
    throw 'Setup EXE did not contain the exact canonical service ZIP.'
}
[IO.Compression.ZipFile]::ExtractToDirectory($embedded, $extract)
$log = Join-Path $Evidence 'service-installer-lifecycle.txt'
function Record([string] $Message) {
    Write-Host $Message
    Add-Content -LiteralPath $log -Value $Message -Encoding utf8
}
function Invoke-Installer([string] $Operation, [string[]] $Arguments) {
    if ((Get-FileHash -LiteralPath $Setup -Algorithm SHA256).Hash -ine $SetupHash) {
        throw 'Candidate Setup EXE changed before invocation.'
    }
    $start = [Diagnostics.ProcessStartInfo]::new($Setup)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.ArgumentList.Add('--quiet')
    foreach ($arg in $Arguments) { $start.ArgumentList.Add($arg) }
    Record "Running exact Setup EXE for $Operation (--quiet $($Arguments -join ' '))."
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(90000)) { $process.Kill($true); throw "Setup EXE $Operation timed out." }
        $exitCode = $process.ExitCode
        $report = "Exit: $exitCode`nstdout:`n$($stdout.GetAwaiter().GetResult())`nstderr:`n$($stderr.GetAwaiter().GetResult())"
        Set-Content -LiteralPath (Join-Path $Evidence "setup-$Operation.log") -Value $report -Encoding utf8
        if ($exitCode -ne 0) { throw "Setup EXE $Operation failed ($exitCode). See setup-$Operation.log." }
    } finally { $process.Dispose() }
    if ((Get-FileHash -LiteralPath $Setup -Algorithm SHA256).Hash -ine $SetupHash) {
        throw 'Candidate Setup EXE changed during invocation.'
    }
}
function Read-RoostPendingDeletes([Microsoft.Win32.RegistryKey] $Session) {
    # Read the native REG_MULTI_SZ bytes: a null destination is meaningful
    # (delete rather than rename), including when it is the last record.
    Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class RoostPendingOperations {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    public static extern int RegQueryValueEx(SafeRegistryHandle key, string name,
        System.IntPtr reserved, out uint type, byte[] data, ref uint size);
}
'@
    $deletes = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($name in 'PendingFileRenameOperations', 'PendingFileRenameOperations2') {
        [uint32]$kind = 0
        [uint32]$size = 0
        $status = [RoostPendingOperations]::RegQueryValueEx($session.Handle, $name, [IntPtr]::Zero, [ref]$kind, $null, [ref]$size)
        if ($status -eq 2) { continue } # ERROR_FILE_NOT_FOUND
        if ($status -ne 0 -or $kind -ne 7 -or $size -gt 1MB) { throw 'Unable to read the Windows pending file operations queue.' }
        $bytes = [byte[]]::new($size)
        if ([RoostPendingOperations]::RegQueryValueEx($session.Handle, $name, [IntPtr]::Zero, [ref]$kind, $bytes, [ref]$size) -ne 0) {
            throw 'The Windows pending file operations queue changed while being read.'
        }
        $fields = [Text.Encoding]::Unicode.GetString($bytes, 0, $size).Split([char]0)
        for ($i = 0; $i + 1 -lt $fields.Length -and $fields[$i]; $i += 2) {
            if (-not $fields[$i + 1]) { [void]$deletes.Add(($fields[$i] -replace '^(?:\\\?\?\\|\\\\\?\\)', '')) }
        }
    }
    return ,$deletes
}

function Assert-UninstallCacheRetired([string] $Launcher) {
    $directory = [IO.Path]::GetDirectoryName($Launcher)
    if (-not (Test-Path -LiteralPath $directory)) { return }
    $session = Get-Item -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager'
    try { $deletes = Read-RoostPendingDeletes $session }
    finally { $session.Dispose() }
    foreach ($path in $Launcher, $directory) {
        if ((Test-Path -LiteralPath $path) -and -not $deletes.Contains($path)) {
            throw ('The {0} was neither removed nor queued for removal at reboot.' -f [IO.Path]::GetFileName($path))
        }
    }
}

function Invoke-InstalledAppsUninstall {
    $entry = Get-ItemProperty -LiteralPath $installedAppsPath
    $prefix = [regex]::Escape(([IO.Path]::GetDirectoryName($program) + '\'))
    $command = [regex]::Match($entry.UninstallString, ('\A"(' + $prefix + 'Roost Uninstall-[0-9a-f]{32}\\RoostUninstall\.exe)" --uninstall\z'))
    if ($entry.DisplayName -cne 'Roost Service' -or $entry.InstallLocation -cne $program -or
        -not $command.Success) { throw 'Unexpected machine-wide Installed Apps registration.' }
    $launcher = $command.Groups[1].Value
    if ((Get-FileHash -LiteralPath $launcher).Hash -ine $SetupHash) { throw 'Installed Apps did not cache the exact native Setup EXE.' }
    $start = [Diagnostics.ProcessStartInfo]::new($launcher, '--uninstall')
    $start.UseShellExecute = $true
    $parked = Join-Path $Work 'parked-setup.bin'
    [IO.File]::Move($Setup, $parked)
    try {
        $process = [Diagnostics.Process]::Start($start)
        try {
            if (-not $process.WaitForExit(90000)) { $process.Kill($true); throw 'Installed Apps uninstall timed out.' }
            if ($process.ExitCode -ne 0) { throw "Installed Apps uninstall failed ($($process.ExitCode))." }
        } finally { $process.Dispose() }
    } finally { [IO.File]::Move($parked, $Setup) }
    Assert-UninstallCacheRetired $launcher
}

function Get-Listeners {
    # Enumerate first so no match is distinct from a failed provider query.
    Get-NetTCPConnection -State Listen -ErrorAction Stop
}
function Invoke-DesktopHandoff {
    $start = [Diagnostics.ProcessStartInfo]::new($HandoffProbe)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.Environment['ROOST_TEST_INSTALLED_HANDOFF'] = '1'
    $start.ArgumentList.Add('-test.run=^TestInstalledBrowserHandoff$')
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(15000)) { $process.Kill($true); throw 'The installed service handoff timed out.' }
        if ($process.ExitCode -ne 0) { throw 'The installed service did not authorize the configured desktop account.' }
        $output = $stdout.GetAwaiter().GetResult()
        [void]$stderr.GetAwaiter().GetResult()
        $matches = [regex]::Matches($output, '(?m)^ROOST_BROWSER_HANDOFF=(http://127\.0\.0\.1:[1-9][0-9]{0,4}/(?:#roost-setup=[0-9a-f]{64})?)\r?$')
        if ($matches.Count -ne 1) { throw 'The desktop handoff did not return one valid local URL.' }
        return $matches[0].Groups[1].Value
    } finally { $process.Dispose() }
}
function Assert-TrayTasks {
    foreach ($name in $taskNames) {
        $task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop
        $taskXml = ([xml](Export-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop)).DocumentElement
        $principal = $taskXml.Principals.Principal
        $user = if ($principal.UserId -like 'S-1-*') { $principal.UserId } else {
            [Security.Principal.NTAccount]::new($principal.UserId).Translate([Security.Principal.SecurityIdentifier]).Value
        }
        $actions = @($task.Actions)
        $triggerCount = $taskXml.SelectNodes("*[local-name()='Triggers']/*").Count
        $logonTriggerCount = $taskXml.SelectNodes("*[local-name()='Triggers']/*[local-name()='LogonTrigger']").Count
        $runLevel = $principal.SelectSingleNode("*[local-name()='RunLevel']")
        $isOpen = $name -eq 'Roost Open Dashboard'
        if ($user -cne $desktopOwner -or $principal.LogonType -cne 'InteractiveToken' -or
            ($runLevel -and $runLevel.InnerText -cne 'LeastPrivilege') -or $actions.Count -ne 1 -or
            $actions[0].Execute -ine $trayExe -or $task.State -eq 'Disabled' -or
            ($isOpen -and ($actions[0].Arguments -cne '--open' -or $triggerCount -ne 0)) -or
            (-not $isOpen -and ($actions[0].Arguments -or $triggerCount -ne 1 -or $logonTriggerCount -ne 1))) {
            throw 'The installed tray tasks do not target the selected interactive account and executable.'
        }
    }
}
function Assert-RunningService {
    $configuration = Get-ItemProperty -LiteralPath $servicePath
    $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='Roost'"
    if (-not $service -or $service.State -ne 'Running' -or $service.StartMode -ne 'Auto' -or
        $service.StartName -ine 'NT SERVICE\Roost' -or $configuration.ObjectName -ine 'NT SERVICE\Roost' -or
        $configuration.Type -ne 0x10 -or $configuration.ImagePath -cne $image -or $configuration.Start -ne 2 -or
        -not $service.ProcessId) { throw 'SCM readback did not confirm the expected running automatic virtual-account service.' }
    $allListeners = @(Get-Listeners)
    $listeners = @($allListeners | Where-Object LocalPort -EQ $port)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -cne '127.0.0.1') {
        throw 'Roost did not bind the expected IPv4 loopback listener exclusively.'
    }
    $workerId = [uint32]$listeners[0].OwningProcess
    if (@($allListeners | Where-Object { $_.OwningProcess -eq $workerId -or $_.OwningProcess -eq $service.ProcessId }).Count -ne 1) {
        throw 'The service process tree opened an unexpected additional listener.'
    }
    $worker = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$workerId"
    $hostProcess = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId={0}' -f [uint32]$service.ProcessId)
    if (-not $worker -or -not $hostProcess -or $worker.ParentProcessId -ne $service.ProcessId -or
        $worker.ExecutablePath -ine $nodeExe -or $hostProcess.ExecutablePath -ine $hostExe) {
        throw 'The installed SCM executable and bundled Node worker did not own the listener.'
    }
    foreach ($process in @($hostProcess, $worker)) {
        $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
        if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $sid) { throw 'The service process did not run as its virtual account.' }
    }
    return @{ HostId = $service.ProcessId; WorkerId = $workerId }
}
function Assert-ListenerGone($Previous) {
    if (@(Get-Listeners | Where-Object LocalPort -EQ $port).Count -ne 0 -or
        (Get-Process -Id $Previous.HostId -ErrorAction SilentlyContinue) -or
        (Get-Process -Id $Previous.WorkerId -ErrorAction SilentlyContinue)) {
        throw 'A service process or its listener survived SCM shutdown.'
    }
}
function Invoke-Api([string] $Path, [int] $Status, [hashtable] $Body, [hashtable] $Headers = @{}) {
    $options = @{ Uri = $baseUrl + $Path; Headers = $Headers; TimeoutSec = 5; NoProxy = $true;
        MaximumRedirection = 0; SkipHttpErrorCheck = $true }
    if ($null -ne $Body) {
        $options.Method = 'Post'; $options.ContentType = 'application/json'; $options.Body = $Body | ConvertTo-Json -Compress
    }
    $response = Invoke-WebRequest @options
    if ([int]$response.StatusCode -ne $Status) {
        throw "Unexpected status at ${Path}: got $($response.StatusCode), expected $Status."
    }
    return $response
}
function Assert-OwnerSession($Credentials) {
    $signIn = Invoke-Api '/api/v1/auth/sign-in' 200 $Credentials
    $token = @($signIn.Headers['X-Roost-Session'])
    if ($token.Count -ne 1 -or -not $token[0] -or $signIn.Headers.ContainsKey('Set-Cookie')) {
        throw 'Local sign-in did not return a memory-only bearer session.'
    }
    $session = (Invoke-Api '/api/v1/auth/session' 200 $null @{ Authorization = 'Bearer ' + $token[0] }).Content | ConvertFrom-Json
    if ($session.username -cne $Credentials.username -or $session.role -cne 'owner') {
        throw 'The authenticated session did not identify the expected owner.'
    }
    return $session.id
}

# Let Winsock choose an unoccupied non-default port. Release it just before install;
# verify the resulting listener by SCM PID, installed binary and owner, not by port alone.
$socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$socket.Start()
$port = $socket.LocalEndpoint.Port
$socket.Stop()
$baseUrl = "http://127.0.0.1:$port"
$credentials = @{ username = 'service-smoke-owner'; password = [Guid]::NewGuid().ToString('N') }
$sid = [Security.Principal.NTAccount]::new('NT SERVICE', 'Roost')
$attempted = $false
$removed = $false
try {
    Record "Candidate Setup EXE SHA-256: $SetupHash"
    Record "Verified canonical embedded service ZIP SHA-256: $ArchiveHash"
    $attempted = $true
    Invoke-Installer 'install' @('--desktop-owner-current-user', '--port', [string]$port)
    $sid = $sid.Translate([Security.Principal.SecurityIdentifier]).Value
    $first = Assert-RunningService
    Assert-TrayTasks
    foreach ($file in @('RoostService.exe', 'RoostTray.exe', 'service-install.ps1', 'runtime/node.exe', 'backend/service.mjs', 'backend/web/accounts.js', 'backend/web/accounts.html')) {
        if ((Get-FileHash -LiteralPath (Join-Path $program $file) -Algorithm SHA256).Hash -cne
            (Get-FileHash -LiteralPath (Join-Path $extract $file) -Algorithm SHA256).Hash) { throw "Installed file differs from tested ZIP: $file" }
    }
    Record 'Installed and running: automatic SCM startup, service identity, packaged binaries, IPv4 loopback and limited tray tasks verified.'

    $health = (Invoke-Api '/healthz' 200).Content | ConvertFrom-Json
    $page = (Invoke-Api '/' 200).Content
    $status = (Invoke-Api '/api/v1/auth/setup' 200).Content | ConvertFrom-Json
    if ($health.status -cne 'ok' -or -not $page.Contains('<meta name="roost-version" content="' + $Version + '">') -or
        $status.needs_setup -ne $true -or $status.setup_code_required -ne $true -or @($status.PSObject.Properties).Count -ne 2) {
        throw 'The installed backend did not serve the expected release and protected setup status.'
    }
    [void](Invoke-Api '/healthz' 403 $null @{ Host = 'not-roost.invalid'; 'X-Forwarded-Host' = "127.0.0.1:$port" })
    [void](Invoke-Api '/healthz' 403 $null @{ Origin = 'https://not-roost.invalid' })
    [void](Invoke-Api '/api/v1/dashboard' 401 $null @{ 'X-Forwarded-User' = $credentials.username })
    $localOrigin = @{ Origin = $baseUrl }
    [void](Invoke-Api '/api/v1/auth/setup' 403 $credentials $localOrigin)
    [void](Invoke-Api '/api/v1/auth/setup' 403 ($credentials + @{ setup_code = '0' * 64 }) $localOrigin)
    $open = Invoke-DesktopHandoff
    $prefix = $baseUrl + '/#roost-setup='
    if (-not $open.StartsWith($prefix, [StringComparison]::Ordinal)) { throw 'The installed desktop handoff did not open owner setup on the configured port.' }
    $grant = $open.Substring($prefix.Length)
    [void](Invoke-Api '/api/v1/auth/setup' 403 ($credentials + @{ setup_code = $grant }))
    # Exercise the browser flow using the same local pipe client as RoostTray.exe.
    # Pass the grant and synthetic password in memory and via stdin, never in evidence.
    $fixture = @{
        helper = (Join-Path $PSScriptRoot 'browser-smoke.mjs'); browser = $browser;
        profile = (Join-Path $Work 'service-browser'); origin = $baseUrl;
        grant = $grant; credentials = $credentials
    } | ConvertTo-Json -Compress
    $browserCheck = @'
import { pathToFileURL } from 'node:url';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const f = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const { createOwnerInBrowser } = await import(pathToFileURL(f.helper));
await createOwnerInBrowser(f.browser, f.profile, f.origin, f.grant, f.credentials, 'Windows tray');
'@
    $fixture | & $Node --input-type=module -e $browserCheck
    if ($LASTEXITCODE -ne 0) { throw "Installed browser setup failed ($LASTEXITCODE)." }
    if ((Test-Path -LiteralPath $pending) -or (Test-Path -LiteralPath $desktopGrant)) { throw 'Consumed owner grant was not removed.' }
    if ((Invoke-DesktopHandoff) -cne ($baseUrl + '/')) { throw 'Claimed Roost should open at the plain dashboard address.' }
    [void](Invoke-Api '/api/v1/auth/setup' 409 ($credentials + @{ setup_code = $grant }) $localOrigin)
    $ownerId = Assert-OwnerSession $credentials
    if (-not $ownerId) { throw 'The initialized owner has no stable public ID.' }
    Record 'Installed browser owner setup, unauthorized and spoofed request rejection, one-time grant, and bearer sign-in verified.'

    Stop-Service -Name Roost
    Assert-ListenerGone $first
    Start-Service -Name Roost
    $second = Assert-RunningService
    if ($second.HostId -eq $first.HostId -or $second.WorkerId -eq $first.WorkerId -or
        (Test-Path -LiteralPath $pending) -or (Assert-OwnerSession $credentials) -ne $ownerId -or
        (Invoke-DesktopHandoff) -cne ($baseUrl + '/')) {
        throw 'SCM restart did not preserve the original owner with a fresh process tree.'
    }
    $afterRestart = (Invoke-Api '/api/v1/auth/setup' 200).Content | ConvertFrom-Json
    if ($afterRestart.needs_setup -ne $false) { throw 'Restart incorrectly reopened owner setup.' }
    Record 'SCM stop/start and persistent owner sign-in verified.'

    if (-not (Test-Path -LiteralPath $database -PathType Leaf) -or -not (Test-Path -LiteralPath $settings -PathType Leaf)) {
        throw 'Installed service did not create data and settings in the expected paths.'
    }
    $dbLink = Get-Item -LiteralPath $database
    if (($dbLink.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected database reparse point.' }
    $settingsHash = (Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash
    Invoke-InstalledAppsUninstall
    $removed = $true
    if ((Test-Path -LiteralPath $servicePath) -or (Get-Service -Name Roost -ErrorAction SilentlyContinue) -or
        (Test-Path -LiteralPath $program) -or (Test-Path -LiteralPath $installedAppsPath)) {
        throw 'Uninstall retained the service, program files, or Installed Apps registration.'
    }
    if (@(Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -In $taskNames).Count) { throw 'Uninstall retained the tray tasks.' }
    Assert-ListenerGone $second
    if ((Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash -cne $settingsHash) { throw 'Uninstall changed the retained settings.' }
    $dbCheck = @'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1], { readOnly: true });
try {
  const row = db.prepare('SELECT u.name, p.id FROM roost_public_ids p JOIN "user" u ON p.user_id=u.id WHERE p.id = ?').get(Number(process.argv[2]));
  if (!row || row.name !== 'service-smoke-owner' || db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') process.exitCode = 1;
} finally { db.close(); }
'@
    & $Node --input-type=module -e $dbCheck $database $ownerId
    if ($LASTEXITCODE -ne 0) { throw 'Uninstall did not retain a readable, intact database with the original owner.' }
    Record 'The Installed Apps command removed the service, tray tasks, program files and entry without the downloaded Setup EXE.'
    $removed = $false
    Invoke-Installer 'reinstall' @('--desktop-owner-current-user')
    $reinstalled = Assert-RunningService
    if ((Assert-OwnerSession $credentials) -ne $ownerId -or (Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash -cne $settingsHash) {
        throw 'Reinstall did not reuse the original owner and settings.'
    }
    $fallbackEntry = Get-ItemPropertyValue -LiteralPath $installedAppsPath -Name UninstallString
    $fallbackCache = [regex]::Match($fallbackEntry, '^"([^"]+)" --uninstall$').Groups[1].Value
    Invoke-Installer 'uninstall-fallback' @('--uninstall')
    Assert-ListenerGone $reinstalled
    if (-not $fallbackCache -or (Test-Path -LiteralPath $installedAppsPath) -or (Test-Path -LiteralPath $fallbackCache)) {
        throw 'Setup uninstall left the Installed Apps registration or its unused cache.'
    }
    $removed = $true
    Record 'Reinstall preserved the original owner and settings; the command-line fallback also removed the Installed Apps entry.'
} finally {
    # Do not attempt cleanup before the actual readbacks, or ever delete the data tree.
    if ($attempted -and -not $removed) {
        try { Invoke-Installer 'cleanup' @('--uninstall') }
        catch { Write-Warning 'Service cleanup did not complete; the disposable hosted runner will be destroyed.' }
    }
}
