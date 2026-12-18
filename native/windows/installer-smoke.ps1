param(
    [Parameter(Mandatory)] [string] $Setup,
    [Parameter(Mandatory)] [string] $Work,
    [Parameter(Mandatory)] [string] $Evidence,
    [Parameter(Mandatory)] [string] $Version,
    [Parameter(Mandatory)] [string] $NativeHash
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$PSNativeCommandUseErrorActionPreference = $true
if (-not $IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:RUNNER_OS -cne 'Windows' -or -not $env:RUNNER_TEMP) {
    throw 'Setup changes per-user shortcuts and uninstall registration even with a custom path. This smoke runs only on a disposable GitHub-hosted Windows runner.'
}
$Work = (Resolve-Path -LiteralPath $Work).Path
$Setup = (Resolve-Path -LiteralPath $Setup).Path
$temp = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).Path.TrimEnd('\') + '\'
if (-not $Work.StartsWith($temp, [StringComparison]::OrdinalIgnoreCase) -or
    (Split-Path $Work -Leaf) -cnotmatch '\Aroost-package-[0-9a-f]{32}\z' -or
    $Setup -ine (Join-Path $Work "candidate/Roost-$Version-win-x64-Setup.exe")) {
    throw 'Installer smoke requires an owned scratch directory and exact candidate.'
}
$install = Join-Path $Work 'disposable-install'
$rootExe = Join-Path $install 'Roost.exe'
$app = Join-Path $install 'current/Roost.exe'
$update = Join-Path $install 'Update.exe'
$registration = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\Roost'
$key = "HKCU:\$registration"
$programs = [Environment]::GetFolderPath('Programs')
if (-not $programs) { throw 'Windows user Programs folder is unavailable.' }
$shortcut = Join-Path $programs 'EveryoneSoftware/Roost.lnk'
foreach ($path in @($install, $shortcut, (Join-Path $env:LOCALAPPDATA 'Roost'))) {
    if (Test-Path -LiteralPath $path) { throw "Refusing to run Setup with pre-existing path: $path" }
}
foreach ($hive in @('CurrentUser', 'LocalMachine')) {
    foreach ($view in @('Registry32', 'Registry64')) {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        try {
            $existing = $base.OpenSubKey($registration)
            if ($existing) { $existing.Dispose(); throw "Refusing to run Setup with existing $hive/$view Roost registration." }
        } finally { $base.Dispose() }
    }
}

$browser = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft/Edge/Application/msedge.exe'),
    (Join-Path $env:ProgramFiles 'Google/Chrome/Application/chrome.exe')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $browser) { throw 'A native Chromium browser is required for installed-use smoke.' }

function RunTimed([string] $Exe, [string[]] $Arguments, [int] $Milliseconds) {
    $info = [Diagnostics.ProcessStartInfo]::new($Exe)
    $info.UseShellExecute = $false
    $info.WorkingDirectory = $Work
    foreach ($arg in $Arguments) { $info.ArgumentList.Add($arg) }
    $child = [Diagnostics.Process]::Start($info)
    try {
        if (-not $child.WaitForExit($Milliseconds)) { $child.Kill($true); throw "$(Split-Path $Exe -Leaf) timed out." }
        if ($child.ExitCode -ne 0) { throw "$(Split-Path $Exe -Leaf) exited $($child.ExitCode)." }
    } finally { $child.Dispose() }
}

function CheckHook([string] $Log, [string] $Hook) {
    $text = Get-Content -LiteralPath $Log -Raw
    if ($text -cnotmatch "Running $Hook hook[^\r\n]*\r?\n[^\r\n]*Hook executed successfully") {
        # Velopack can log additional process diagnostics between start and exit.
        if ($text -cnotmatch "(?s)Running $Hook hook.*?Hook executed successfully") { throw "Pinned Velopack did not confirm $Hook success." }
    }
}

$setupLog = Join-Path $Evidence 'installer-setup.log'
$removeLog = Join-Path $Evidence 'installer-uninstall.log'
RunTimed $Setup @('--silent', '--verbose', '--installto', $install, '--log', $setupLog) 60000
CheckHook $setupLog '--veloapp-install'
if (-not (Test-Path -LiteralPath $app -PathType Leaf) -or -not (Test-Path -LiteralPath $update -PathType Leaf) -or
    (Get-FileHash -LiteralPath $app -Algorithm SHA256).Hash -ine $NativeHash) { throw 'Installed executable or updater failed readback.' }
$entry = Get-ItemProperty -LiteralPath $key
if ($entry.DisplayVersion -cne $Version -or $entry.InstallLocation -ine $install -or $entry.DisplayName -cne 'Roost' -or
    $entry.QuietUninstallString -ine "`"$update`" --uninstall --silent") { throw 'Uninstall registration does not match the isolated app.' }
if (-not (Test-Path -LiteralPath $shortcut -PathType Leaf)) { throw 'Start menu shortcut is missing.' }
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut)
if ($link.TargetPath -ine $app) { throw 'Start menu shortcut points to an unexpected executable.' }

$env:ROOST_PREVIEW_EXE = $app
$env:ROOST_PREVIEW_TEST_TMP = $Work
$env:ROOST_BUILD_VERSION = $Version
$env:ROOST_TEST_BROWSER = $browser
node --test (Join-Path $PSScriptRoot 'preview.test.mjs') |
    Tee-Object -FilePath (Join-Path $Evidence 'installer-use.log')

RunTimed $update @('--uninstall', '--silent', '--verbose', '--log', $removeLog) 90000
CheckHook $removeLog '--veloapp-uninstall'
# Update.exe spawns a delayed self-delete process. Do not clean up first and mask a failure.
for ($i = 0; $i -lt 60 -and (Test-Path -LiteralPath $install); $i++) { Start-Sleep -Milliseconds 500 }
foreach ($path in @($install, $app, $rootExe, $update, $key, $shortcut)) {
    if (Test-Path -LiteralPath $path) { throw "Uninstall left behind $path" }
}
'Installed application, browser owner setup, graceful shutdown and uninstall verified.' |
    Set-Content -LiteralPath (Join-Path $Evidence 'installer-lifecycle.txt') -Encoding utf8
