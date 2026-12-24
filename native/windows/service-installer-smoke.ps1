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
. (Join-Path $PSScriptRoot 'service-installer-history.ps1')
$history = @(Get-RoostHistoricalSetup)
$historyDir = Join-Path $Work 'historical-setup'
if ([version]$Version -le [version]$history[-1].Version) { throw 'The candidate must be newer than both historical releases.' }
foreach ($asset in $history) {
    $file = Join-Path $historyDir "Roost-$($asset.Version)-win-x64-Service-Setup.exe"
    if ((Get-Item -LiteralPath $file).Length -ne $asset.Size -or
        (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine $asset.SHA256) {
        throw "Unverified historical Setup v$($asset.Version)."
    }
    $asset | Add-Member -NotePropertyName File -NotePropertyValue $file
}
$log = Join-Path $Evidence 'service-installer-lifecycle.txt'
$lifecycleClock = [Diagnostics.Stopwatch]::StartNew()
function Record([string] $Message) {
    $Message = '[{0,6} ms] {1}' -f $lifecycleClock.ElapsedMilliseconds, $Message
    Write-Host $Message
    Add-Content -LiteralPath $log -Value $Message -Encoding utf8
}
function Get-SetupTimeoutMs([string] $Operation) {
    # The fault fixture stages a full upgrade, then restores and starts the
    # predecessor. The production SCM waits and the 8-minute matrix cap stay
    # unchanged. A successful hosted rollback has already taken 83 seconds.
    if ($Operation -ceq 'startup-rollback') { return 150000 }
    return 90000
}
function Get-SetupTimeoutState {
    $service = Get-Service -Name Roost -ErrorAction SilentlyContinue
    try { $status = if ($service) { [string]$service.Status } else { 'not found' } }
    finally { if ($service) { $service.Dispose() } }
    $workspace = $program + '.update'
    $next = Join-Path $workspace 'next'
    $staged = [IO.Directory]::Exists($next)
    $stagedHold = [IO.File]::Exists((Join-Path $next '.upgrade-hold'))
    $snapshot = [IO.File]::Exists((Join-Path $workspace 'database.before'))
    $swapped = [IO.Directory]::Exists((Join-Path $workspace 'previous'))
    $committed = [IO.File]::Exists((Join-Path $workspace 'committed'))
    $proof = [IO.File]::Exists((Join-Path $data '.rollback-probe-proof'))
    return "SCM state=$status; staged=$staged; staged hold=$stagedHold; database snapshot=$snapshot; previous=$swapped; committed=$committed; rollback proof=$proof"
}
function Get-SetupCopyProgress([Diagnostics.Stopwatch] $Clock, [long] $Deadline) {
    $workspace = $program + '.update'
    $next = Join-Path $workspace 'next'
    try {
        foreach ($path in $workspace, $next) {
            if (-not [IO.Directory]::Exists($path) -or ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) { return }
        }
        if ([IO.File]::Exists((Join-Path $next '.upgrade-hold'))) { return @{ Finished = $true; Files = 0 } }
        $options = [IO.EnumerationOptions]::new()
        $options.AttributesToSkip = [IO.FileAttributes]::ReparsePoint
        $options.IgnoreInaccessible = $false
        $options.RecurseSubdirectories = $true
        $count = 0
        foreach ($file in [IO.Directory]::EnumerateFiles($next, '*', $options)) {
            if ($Clock.ElapsedMilliseconds -ge $Deadline) { return }
            $count++
        }
        return @{ Finished = $false; Files = $count }
    } catch [IO.IOException] { return }
      catch [UnauthorizedAccessException] { return }
}
function Wait-SetupProcess([Diagnostics.Process] $Process, [string] $Operation, [int] $TimeoutMs,
    [int] $HardLimitMs = 165000, [int] $ProgressWindowMs = 25000) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $stdout = $Process.StandardOutput.ReadToEndAsync()
    $stderr = $Process.StandardError.ReadToEndAsync()
    $deadline = $TimeoutMs
    $observedFiles = -1
    $copyFinished = $false
    if ($Operation -cin @('upgrade-from-0.1.36', 'upgrade-from-0.1.39')) {
        # Quiet Setup doesn't emit progress. Sample only near the usual deadline.
        # Each new output file proves Setup got past the preceding synchronous copy.
        $exited = $Process.WaitForExit([Math]::Max(0, $TimeoutMs - $ProgressWindowMs))
        $interval = [int][Math]::Min(5000, $ProgressWindowMs / 4)
        while (-not $exited -and $clock.ElapsedMilliseconds -lt $deadline) {
            $progress = if (-not $copyFinished) { Get-SetupCopyProgress $clock $deadline }
            # Do not reap a late exit as a success if enumeration consumed the budget.
            if ($clock.ElapsedMilliseconds -ge $deadline) { break }
            if ($progress) {
                $elapsed = $clock.ElapsedMilliseconds
                if ($progress.Finished) {
                    $copyFinished = $true
                    # Grant one bounded validation/restart window only if copying
                    # had already earned time. The process and all smoke checks
                    # must still succeed; reaching this marker is not success.
                    if ($deadline -gt $TimeoutMs -and $elapsed -lt $deadline) {
                        $deadline = [Math]::Min($HardLimitMs, [Math]::Max($deadline, $elapsed + 2 * $ProgressWindowMs))
                    }
                } elseif ($progress.Files -gt $observedFiles) {
                    if ($observedFiles -ge 0 -and $elapsed -lt $deadline) {
                        $deadline = [Math]::Min($HardLimitMs, [Math]::Max($deadline, $elapsed + $ProgressWindowMs))
                    }
                    $observedFiles = $progress.Files
                }
            }
            $remaining = $deadline - $clock.ElapsedMilliseconds
            if ($remaining -le 0) { break }
            $wait = if ($copyFinished) { $remaining } else { [Math]::Min($interval, $remaining) }
            $exited = $Process.WaitForExit([int]$wait)
        }
    } else {
        $exited = $Process.WaitForExit($deadline)
    }
    $snapshot = ''
    if (-not $exited) {
        try { $snapshot = Get-SetupTimeoutState }
        catch { $snapshot = 'SCM and rollback state unavailable' }
        try { $Process.Kill($true) }
        catch { if (-not $Process.HasExited) { $snapshot += '; process-tree termination failed' } }
        [void]$Process.WaitForExit(5000)
    }
    # A descendant can inherit a redirected handle after the launcher exits.
    # Do not let draining a pipe bypass the smoke test's deadline.
    $drained = [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($stdout, $stderr), 5000)
    $outText = if ($stdout.IsCompletedSuccessfully) { $stdout.Result } else { '[stdout did not close]' }
    $errText = if ($stderr.IsCompletedSuccessfully) { $stderr.Result } else { '[stderr did not close]' }
    $outcome = if (-not $exited) { "Timed out after $deadline ms; $snapshot" }
        elseif (-not $drained) { 'Setup exited but its output pipes did not close' }
        else { "Exit: $($Process.ExitCode)" }
    $report = "$outcome`nElapsed: $($clock.ElapsedMilliseconds) ms; deadline: $deadline ms; observed staged files: $observedFiles; observed copy finish: $copyFinished`nstdout:`n$outText`nstderr:`n$errText"
    Set-Content -LiteralPath (Join-Path $Evidence "setup-$Operation.log") -Value $report -Encoding utf8
    if (-not $exited) { throw "Setup EXE $Operation timed out after $deadline ms ($snapshot)." }
    if (-not $drained) { throw "Setup EXE $Operation left its output pipes open." }
    return $report
}
function Invoke-Installer([string] $Operation, [string[]] $Arguments, [string] $Executable = $Setup, [string] $Hash = $SetupHash, [string] $ExpectedFailure = '') {
    if ((Get-FileHash -LiteralPath $Executable -Algorithm SHA256).Hash -ine $Hash) {
        throw 'Pinned Setup EXE changed before invocation.'
    }
    $start = [Diagnostics.ProcessStartInfo]::new($Executable)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.ArgumentList.Add('--quiet')
    foreach ($arg in $Arguments) { $start.ArgumentList.Add($arg) }
    Record "Running $([IO.Path]::GetFileName($Executable)) for $Operation (--quiet $($Arguments -join ' '))."
    $process = [Diagnostics.Process]::Start($start)
    try {
        $report = Wait-SetupProcess $process $Operation (Get-SetupTimeoutMs $Operation)
        $exitCode = $process.ExitCode
        if ($ExpectedFailure) {
            if ($exitCode -eq 0 -or -not $report.Contains($ExpectedFailure)) { throw "Setup EXE $Operation did not report the expected failure." }
        } elseif ($exitCode -ne 0) { throw "Setup EXE $Operation failed ($exitCode). See setup-$Operation.log." }
    } finally { $process.Dispose() }
    if ((Get-FileHash -LiteralPath $Executable -Algorithm SHA256).Hash -ine $Hash) {
        throw 'Pinned Setup EXE changed during invocation.'
    }
    Record "Completed $Operation."
}
function Assert-UninstallCacheRetired([string] $Launcher) {
    $directory = [IO.Path]::GetDirectoryName($Launcher)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (Test-Path -LiteralPath $directory) {
        if ($clock.Elapsed.TotalSeconds -ge 25) { throw 'The native uninstaller cache was not removed after the launcher exited.' }
        Start-Sleep -Milliseconds 150
    }
}

function Get-InstalledAppsLauncher([string] $ExpectedHash) {
    $entry = Get-ItemProperty -LiteralPath $installedAppsPath
    $prefix = [regex]::Escape(([IO.Path]::GetDirectoryName($program) + '\'))
    $command = [regex]::Match($entry.UninstallString, ('\A"(' + $prefix + 'Roost Uninstall-[0-9a-f]{32}\\RoostUninstall\.exe)" --uninstall\z'))
    if ($entry.DisplayName -cne 'Roost Service' -or $entry.InstallLocation -cne $program -or
        -not $command.Success) { throw 'Unexpected machine-wide Installed Apps registration.' }
    $launcher = $command.Groups[1].Value
    if ((Get-FileHash -LiteralPath $launcher).Hash -ine $ExpectedHash) { throw 'Installed Apps did not cache the exact native Setup EXE.' }
    return $launcher
}

function Invoke-InstalledAppsUninstall {
    $launcher = Get-InstalledAppsLauncher $SetupHash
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
        $logonUser = $taskXml.SelectSingleNode("*[local-name()='Triggers']/*[local-name()='LogonTrigger']/*[local-name()='UserId']")
        $isOpen = $name -eq 'Roost Open Dashboard'
        if ($user -cne $desktopOwner -or $principal.LogonType -cne 'InteractiveToken' -or
            ($runLevel -and $runLevel.InnerText -cne 'LeastPrivilege') -or $actions.Count -ne 1 -or
            $actions[0].Execute -ine $trayExe -or $task.State -eq 'Disabled' -or
            ($isOpen -and ($actions[0].Arguments -cne '--open' -or $triggerCount -ne 0)) -or
            (-not $isOpen -and ($actions[0].Arguments -or $triggerCount -ne 1 -or $logonTriggerCount -ne 1 -or -not $logonUser))) {
            throw 'The installed tray tasks do not target the selected interactive account and executable.'
        }
        if (-not $isOpen) {
            $triggerUser = $logonUser.InnerText
            if ($triggerUser -notlike 'S-1-*') {
                $triggerUser = [Security.Principal.NTAccount]::new($triggerUser).Translate([Security.Principal.SecurityIdentifier]).Value
            }
            if ($triggerUser -cne $desktopOwner) { throw 'The tray logon trigger targets the wrong desktop user.' }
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
function Invoke-Api([string] $Path, [int] $Status, [hashtable] $Body, [hashtable] $Headers = @{}, [int] $TimeoutSec = 5) {
    $options = @{ Uri = $baseUrl + $Path; Headers = $Headers; TimeoutSec = $TimeoutSec; NoProxy = $true;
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
function New-OwnerSession($Credentials) {
    $signIn = Invoke-Api '/api/v1/auth/sign-in' 200 $Credentials
    $token = @($signIn.Headers['X-Roost-Session'])
    if ($token.Count -ne 1 -or -not $token[0] -or $signIn.Headers.ContainsKey('Set-Cookie')) {
        throw 'Local sign-in did not return a memory-only bearer session.'
    }
    return [string]$token[0]
}
function Assert-OwnerSession($Credentials, [string] $Token) {
    if (-not $Token) { $Token = New-OwnerSession $Credentials }
    $session = (Invoke-Api '/api/v1/auth/session' 200 $null @{ Authorization = 'Bearer ' + $Token }).Content | ConvertFrom-Json
    if ($session.username -cne $Credentials.username -or $session.role -cne 'owner') {
        throw 'The authenticated session did not identify the expected owner.'
    }
    return $session.id
}

function Assert-Release([string] $ExpectedVersion) {
    $health = (Invoke-Api '/healthz' 200).Content | ConvertFrom-Json
    $page = (Invoke-Api '/' 200).Content
    if ($health.status -cne 'ok' -or -not $page.Contains('<meta name="roost-version" content="' + $ExpectedVersion + '">')) {
        throw "The SCM-hosted backend is not serving v$ExpectedVersion."
    }
}

function Assert-FixtureDevice([string] $Token) {
    $content = (Invoke-Api '/api/v1/devices' 200 $null @{ Authorization = 'Bearer ' + $Token }).Content
    $devices = ConvertFrom-Json -InputObject $content -NoEnumerate
    if ($devices -isnot [array] -or @($devices | Where-Object {
        $_.id -ceq 'upgrade-fixture' -and $_.name -ceq 'Update fixture' -and
        $_.provider -ceq 'mysa' -and $_.kind -ceq 'thermostat' -and $_.simulated -eq $true
    }).Count -ne 1) {
        throw 'The fixture device was not retained.'
    }
}

function New-RollbackFixture {
    # Build a disposable, deliberately failing Setup from the same launcher.
    # The production package never contains this fixture or a failure switch.
    $fixture = Join-Path $Work 'rollback-payload'
    Copy-Item -LiteralPath $extract -Destination $fixture -Recurse
    @'
import { DatabaseSync } from 'node:sqlite';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dbPath = join(process.argv[2], 'roost.sqlite');
const db = new DatabaseSync(dbPath);
// Commit the schema change to the main file before switching to WAL, so
// deleting the sidecars alone cannot undo the candidate's changes.
try { db.exec('CREATE TABLE roost_rollback_probe (value INTEGER)'); } finally { db.close(); }
const interrupted = new DatabaseSync(dbPath);
if (!interrupted.prepare("SELECT 1 FROM sqlite_schema WHERE name='roost_rollback_probe'").get() ||
    interrupted.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') {
  throw new Error('Rollback fixture did not commit schema and enable WAL');
}
interrupted.exec('PRAGMA wal_autocheckpoint=0');
const deleted = interrupted.prepare('DELETE FROM records WHERE kind=? AND id=?').run('device', 'upgrade-fixture');
if (deleted.changes !== 1 || statSync(dbPath + '-wal').size <= 32 || statSync(dbPath + '-shm').size === 0) {
  throw new Error('Rollback fixture did not commit a device deletion to WAL');
}
writeFileSync(join(process.argv[2], '.rollback-probe-proof'), 'schema committed; device deletion in WAL; WAL and SHM present', { flag: 'wx' });
// Exit without closing SQLite, which would checkpoint and remove the sidecars.
process.exit(23);
'@ | Set-Content -LiteralPath (Join-Path $fixture 'backend/service.mjs') -Encoding utf8
    $zip = Join-Path $Work 'rollback.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($fixture, $zip)
    $exe = Join-Path $Work 'Rollback-Fixture.exe'
    $out = [IO.File]::Open($exe, 'CreateNew', 'Write', 'None')
    try {
        foreach ($part in (Join-Path $Work 'setuphost.exe'), $zip) {
            $inputFile = [IO.File]::OpenRead($part)
            try { $inputFile.CopyTo($out) } finally { $inputFile.Dispose() }
        }
        $footer = [IO.BinaryWriter]::new($out, [Text.Encoding]::ASCII, $true)
        try { $footer.Write([uint64](Get-Item -LiteralPath $zip).Length); $footer.Write([Text.Encoding]::ASCII.GetBytes('ROOSTSERVICEZIP1')) }
        finally { $footer.Dispose() }
    } finally { $out.Dispose() }
    return $exe
}

function Assert-RollbackDatabase {
    foreach ($suffix in '-journal', '-wal', '-shm') {
        if (Test-Path -LiteralPath ($database + $suffix)) { throw 'Failed update left a SQLite sidecar in the data directory.' }
    }
    $probeDb = @'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[1], { readOnly: true });
try {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='roost_rollback_probe'").get()) {
    throw new Error('Failed update left its committed schema change in the household database');
  }
  if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' ||
      db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
    throw new Error('Failed update did not restore a clean rollback-journal database');
  }
} finally { db.close(); }
'@
    & $Node --input-type=module -e $probeDb $database
    if ($LASTEXITCODE -ne 0) { throw 'Failed update did not restore the SQLite backup.' }
}

function Assert-Uninstalled($Previous) {
    if ((Test-Path -LiteralPath $servicePath) -or (Get-Service -Name Roost -ErrorAction SilentlyContinue) -or
        (Test-Path -LiteralPath $program) -or (Test-Path -LiteralPath $installedAppsPath)) {
        throw 'Uninstall retained the service, program files, or Installed Apps registration.'
    }
    if (@(Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -In $taskNames).Count) { throw 'Uninstall retained the tray tasks.' }
    Assert-ListenerGone $Previous
    if ((Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash -cne $settingsHash) { throw 'Uninstall changed the retained settings.' }
}

function Invoke-Upgrade($From, $Previous) {
    $priorToken = New-OwnerSession $credentials
    if ((Assert-OwnerSession $credentials $priorToken) -ne $ownerId) { throw 'Historical Setup changed the owner.' }
    # Keep an SCM handle open across Setup. DeleteService followed by recreation
    # cannot pass while this handle is open (the service stays marked for deletion).
    $controller = [System.ServiceProcess.ServiceController]::new('Roost')
    try {
        $handle = $controller.ServiceHandle
        try {
            if ($handle.IsInvalid) { throw 'Could not pin the pre-upgrade SCM service.' }
            Invoke-Installer "upgrade-from-$($From.Version)" @('--desktop-owner-current-user')
        } finally { $handle.Dispose() }
    } finally { $controller.Dispose() }
    $running = Assert-RunningService
    if ($running.HostId -eq $Previous.HostId -or $running.WorkerId -eq $Previous.WorkerId -or
        (Get-Process -Id $Previous.HostId -ErrorAction SilentlyContinue) -or
        (Get-Process -Id $Previous.WorkerId -ErrorAction SilentlyContinue)) {
        throw 'The candidate did not replace the historical host and worker cleanly.'
    }
    Assert-Release $Version
    Assert-TrayTasks
    foreach ($file in @('RoostService.exe', 'RoostTray.exe', 'service-install.ps1', 'runtime/node.exe', 'backend/service.mjs', 'backend/web/accounts.js', 'backend/web/accounts.html')) {
        if ((Get-FileHash -LiteralPath (Join-Path $program $file) -Algorithm SHA256).Hash -cne
            (Get-FileHash -LiteralPath (Join-Path $extract $file) -Algorithm SHA256).Hash) { throw "Installed file differs from tested ZIP: $file" }
    }
    $setupStatus = (Invoke-Api '/api/v1/auth/setup' 200).Content | ConvertFrom-Json
    if ($setupStatus.needs_setup -ne $false -or (Test-Path -LiteralPath $pending) -or (Test-Path -LiteralPath $desktopGrant) -or
        (Assert-OwnerSession $credentials $priorToken) -ne $ownerId -or (Assert-OwnerSession $credentials) -ne $ownerId -or
        (Invoke-DesktopHandoff) -cne ($baseUrl + '/') -or
        (Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash -cne $settingsHash) {
        throw 'Upgrade did not preserve the original settings, owner, live session or desktop handoff.'
    }
    [void](Get-InstalledAppsLauncher $SetupHash)
    Assert-FixtureDevice $priorToken
    Record "Upgrade v$($From.Version) -> v$Version preserved the SCM registration, loopback port, tray binding, settings, device, owner and existing session. Candidate binaries and active uninstaller verified."
    return $running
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
$candidateMayBeActive = $false
try {
    Record "Candidate Setup EXE SHA-256: $SetupHash"
    Record "Verified canonical embedded service ZIP SHA-256: $ArchiveHash"
    $oldest = $history[0]
    Invoke-Installer "install-$($oldest.Version)" @('--desktop-owner-current-user', '--port', [string]$port) $oldest.File $oldest.SHA256
    $sid = $sid.Translate([Security.Principal.SecurityIdentifier]).Value
    $first = Assert-RunningService
    Assert-TrayTasks
    Assert-Release $oldest.Version
    if (Test-Path -LiteralPath $installedAppsPath) { throw 'The v0.1.36 fixture should predate Installed Apps registration.' }
    Record 'Known historical service, automatic SCM startup, virtual account, IPv4 loopback and limited tray tasks verified.'

    $status = (Invoke-Api '/api/v1/auth/setup' 200).Content | ConvertFrom-Json
    if ($status.needs_setup -ne $true -or $status.setup_code_required -ne $true -or @($status.PSObject.Properties).Count -ne 2) {
        throw 'The installed backend did not serve the expected protected setup status.'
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
    $priorToken = New-OwnerSession $credentials
    [void](Invoke-Api '/api/v1/devices' 201 @{ id='upgrade-fixture'; name='Update fixture'; provider='mysa'; kind='thermostat' } @{ Authorization = 'Bearer ' + $priorToken })
    Assert-FixtureDevice $priorToken
    $fault = New-RollbackFixture
    $faultHash = (Get-FileHash -LiteralPath $fault).Hash
    Invoke-Installer 'startup-rollback' @('--desktop-owner-current-user') $fault $faultHash 'the previous version is running and household data was retained'
    $proof = Join-Path $data '.rollback-probe-proof'
    if (-not [IO.File]::Exists($proof) -or
        [IO.File]::ReadAllText($proof) -cne 'schema committed; device deletion in WAL; WAL and SHM present') {
        throw 'The faulty candidate did not commit both mutations and leave SQLite sidecars before rollback.'
    }
    [IO.File]::Delete($proof)
    Assert-RollbackDatabase
    $second = Assert-RunningService
    Assert-Release $oldest.Version
    Assert-TrayTasks
    Assert-FixtureDevice $priorToken
    if ((Assert-OwnerSession $credentials $priorToken) -ne $ownerId -or
        (Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash -cne $settingsHash -or
        (Test-Path -LiteralPath ($program + '.update'))) {
        throw 'Failed update did not restore the original service and owner state.'
    }
    # The compatible Installed Apps launcher is published before the swap
    # and deliberately retained even when the older program is restored.
    $rollbackLauncher = Get-InstalledAppsLauncher $faultHash
    Record 'Failed candidate committed a schema change and a device deletion, then exited with WAL and SHM present. Rollback restored a clean database, the original device, owner and session.'
    $candidateMayBeActive = $true
    $upgraded = Invoke-Upgrade $oldest $second
    # This endpoint belongs to the candidate, not either historical installer.
    $zigbeePath = '/api/v1/settings/zigbee/coordinators'
    [void](Invoke-Api $zigbeePath 401)
    $zigbee = (Invoke-Api $zigbeePath 200 $null @{ Authorization = 'Bearer ' + $priorToken } 9).Content | ConvertFrom-Json
    if ($zigbee.supported -ne $true -or $zigbee.coordinators -isnot [array] -or $zigbee.coordinators.Count -ne 0) {
        throw 'Installed service did not report an empty Windows Zigbee inventory on the disposable runner.'
    }
    $staleZigbee = @{ test_id = '00000000-0000-4000-8000-000000000000' }
    foreach ($zigbeeTestPath in @('/api/v1/settings/zigbee/test-connection', '/api/v1/settings/zigbee/check-network')) {
        [void](Invoke-Api $zigbeeTestPath 401 $staleZigbee)
        [void](Invoke-Api $zigbeeTestPath 409 $staleZigbee @{ Authorization = 'Bearer ' + $priorToken })
    }
    Record 'Owner-only Zigbee inventory ran under the installed Windows service account.'
    Assert-UninstallCacheRetired $rollbackLauncher
    Invoke-InstalledAppsUninstall
    Assert-Uninstalled $upgraded
    $candidateMayBeActive = $false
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

    # SCM, code, tasks, listener and uninstaller are absent. Reuse only the
    # retained data, so the second historical install cannot be an accidental
    # downgrade of the first candidate install. Require its exact version.
    $newest = $history[1]
    Invoke-Installer "install-$($newest.Version)" @('--desktop-owner-current-user') $newest.File $newest.SHA256
    $reinstalled = Assert-RunningService
    Assert-Release $newest.Version
    Assert-TrayTasks
    $historicalCache = Get-InstalledAppsLauncher $newest.SHA256
    if ((Get-FileHash -LiteralPath $settings -Algorithm SHA256).Hash -cne $settingsHash -or
        (Invoke-DesktopHandoff) -cne ($baseUrl + '/')) {
        throw 'The second historical Setup did not reuse the original owner binding and settings.'
    }
    # Recreate the first interruption point of the published v0.1.39
    # registration sequence, retaining its actual protected cached launcher.
    foreach ($name in 'InstallLocation', 'Publisher', 'NoModify', 'NoRepair', 'DisplayName') {
        Remove-ItemProperty -LiteralPath $installedAppsPath -Name $name
    }
    $candidateMayBeActive = $true
    $upgraded = Invoke-Upgrade $newest $reinstalled
    $fallbackCache = Get-InstalledAppsLauncher $SetupHash
    if ($historicalCache -ine $fallbackCache) { Assert-UninstallCacheRetired $historicalCache }
    Invoke-Installer 'candidate-uninstall-fallback' @('--uninstall')
    Assert-Uninstalled $upgraded
    Assert-UninstallCacheRetired $fallbackCache
    $candidateMayBeActive = $false
    & $Node --input-type=module -e $dbCheck $database $ownerId
    if ($LASTEXITCODE -ne 0) { throw 'Candidate fallback did not retain a readable, intact database with the original owner.' }
    Record 'Update repaired the interrupted v0.1.39 Installed Apps entry. The candidate command-line fallback removed the replacement entry and cache; retained data verified.'
} finally {
    # Never run a historical fallback over an unknown or newer install. Only
    # clean up a verified candidate registration; GitHub destroys this VM.
    if ($candidateMayBeActive -and (Test-Path -LiteralPath $installedAppsPath)) {
        try {
            [void](Get-InstalledAppsLauncher $SetupHash)
            Invoke-Installer 'candidate-cleanup' @('--uninstall')
        } catch { Write-Warning 'Candidate cleanup was not verified; the disposable hosted runner will be destroyed.' }
    }
}
