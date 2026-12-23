$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$PSNativeCommandUseErrorActionPreference = $true

if (-not $IsWindows) { throw 'Roost Windows packaging requires native Windows.' }
$workspace = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$version = $env:RELEASE_VERSION
$sha = $env:GITHUB_SHA
if ($version -cnotmatch '\A0\.1\.[1-9][0-9]{0,4}\z' -or [int]($version.Split('.')[2]) -gt 65534 -or
    $sha -cnotmatch '\A[0-9a-f]{40}\z') { throw 'Invalid release version or source SHA.' }
if ((git -C $workspace rev-parse HEAD).Trim() -cne $sha -or
    (git -C $workspace rev-parse --is-shallow-repository).Trim() -cne 'false' -or
    $version -cne ('0.1.' + (git -C $workspace rev-list --count $sha).Trim())) {
    throw 'Release version must be derived from the exact HEAD SHA with full history.'
}

$actions = $env:GITHUB_ACTIONS -ceq 'true'
$hosted = $actions -and $env:RUNNER_ENVIRONMENT -ceq 'github-hosted' -and $env:RUNNER_OS -ceq 'Windows'
if ($actions -and -not $hosted) { throw 'Service release requires a disposable GitHub-hosted Windows runner.' }
if ($hosted) {
    if ((Resolve-Path $env:GITHUB_WORKSPACE).Path -ine $workspace) { throw 'Wrong hosted checkout.' }
    if (git -C $workspace status --porcelain --untracked-files=all) {
        throw 'Hosted packaging inputs must match the committed source.'
    }
}
function OutputPath([string] $value) {
    if (-not $value) { throw 'Both RELEASE_ARTIFACT_DIR and RELEASE_EVIDENCE_DIR are required.' }
    if ($hosted -and $value -cnotmatch '\A[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)*\z') {
        throw 'Hosted output paths must be workspace-relative.'
    }
    return [IO.Path]::GetFullPath($value, $workspace).TrimEnd([IO.Path]::DirectorySeparatorChar)
}
$artifacts = OutputPath $env:RELEASE_ARTIFACT_DIR
$evidence = OutputPath $env:RELEASE_EVIDENCE_DIR
if (($artifacts + '\').StartsWith($evidence + '\', [StringComparison]::OrdinalIgnoreCase) -or
    ($evidence + '\').StartsWith($artifacts + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Artifact and evidence directories must be separate.'
}
foreach ($destination in @($artifacts, $evidence)) {
    if (Test-Path -LiteralPath $destination) { throw "Refusing to overwrite $destination" }
}
if (-not $env:RUNNER_TEMP) { throw 'RUNNER_TEMP must point to a disposable build scratch directory.' }
$work = Join-Path (Resolve-Path $env:RUNNER_TEMP).Path ('roost-package-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $work, $evidence | Out-Null

function ResolveGo {
    $minimum = [version]'1.26.12'
    if ($env:ROOST_GO -and $hosted) { throw 'Hosted builds must resolve Go from the runner or verified download.' }
    $candidate = if ($env:ROOST_GO) { Get-Command $env:ROOST_GO -CommandType Application } else { Get-Command go.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if ($candidate) {
        $reported = & $candidate.Source version
        if ($reported -cmatch '\Ago version go([0-9]+\.[0-9]+\.[0-9]+) windows/amd64\z' -and [version]$Matches[1] -ge $minimum) {
            return $candidate.Source
        }
        if ($env:ROOST_GO) { throw 'ROOST_GO must point to Go 1.26.12 or newer (Windows AMD64).' }
    }
    $file = 'go1.26.12.windows-amd64.zip'
    $archive = Join-Path $work $file
    $expected = '9c7ccefaccc9865cc5493fb02f6eddc053d45acbc6e86f30ab6c400613d7fcf4'
    Invoke-WebRequest -Uri "https://go.dev/dl/$file" -OutFile $archive -TimeoutSec 180
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) { throw 'Go archive SHA-256 mismatch.' }
    Expand-Archive -LiteralPath $archive -DestinationPath $work
    return Join-Path $work 'go/bin/go.exe'
}

function ResolveNode {
    $current = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($current) {
        $reported = & $current.Source -p 'process.platform + " " + process.arch + " " + process.version'
        if ($reported -cmatch '\Awin32 x64 v24\.([0-9]+)\.[0-9]+\z' -and [int]$Matches[1] -ge 15 -and
            (Test-Path -LiteralPath (Join-Path (Split-Path $current.Source) 'LICENSE') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path (Split-Path $current.Source) 'node_modules/npm/bin/npm-cli.js') -PathType Leaf)) {
            return $current.Source
        }
    }
    if (-not $hosted) { throw 'Use the Windows x64 Node.js 24.15+ (24.x) distribution with its LICENSE and npm.' }
    # The pinned shared Windows workflow does not provision Node. Do not trust
    # an unpinned download or silently use a different major from the image.
    $release = 'node-v24.24.0-win-x64'
    $archive = Join-Path $work "$release.zip"
    $expected = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v24.24.0/$release.zip" -OutFile $archive -TimeoutSec 180
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $expected) { throw 'Node archive SHA-256 mismatch.' }
    Expand-Archive -LiteralPath $archive -DestinationPath $work
    return Join-Path $work "$release/node.exe"
}

try {
    $env:GOTOOLCHAIN = 'local'
    $env:ROOST_GO = ResolveGo
    $env:ROOST_BUILD_VERSION = $version
    $node = ResolveNode
    $nodeDir = Split-Path $node
    $env:PATH = "$nodeDir;$env:PATH"
    $npm = Join-Path $nodeDir 'node_modules/npm/bin/npm-cli.js'
    $env:npm_execpath = $npm
    & $node --version | Tee-Object -FilePath (Join-Path $evidence 'node-version.txt')
    & $env:ROOST_GO version | Tee-Object -FilePath (Join-Path $evidence 'go-version.txt')
    # Windows storage tests reject 8.3 path aliases. Use an owned normal-name
    # temp directory for both backend and Go test processes on the runner.
    $oldTemp, $oldTmp, $oldRoostTemp = $env:TEMP, $env:TMP, $env:ROOST_TEST_TMP
    $testTemp = Join-Path $work 't'
    New-Item -ItemType Directory $testTemp | Out-Null
    Push-Location -LiteralPath $workspace
    try {
        $env:TEMP = $env:TMP = $env:ROOST_TEST_TMP = $testTemp
        if ($hosted) { & $node $npm ci --ignore-scripts }
        & $node $npm test
        & $node $npm audit --omit=dev
        & $node --test --test-name-pattern='hosted Setup watchdog' (Join-Path $PSScriptRoot 'service-install.test.mjs')
    } finally {
        $env:TEMP, $env:TMP, $env:ROOST_TEST_TMP = $oldTemp, $oldTmp, $oldRoostTemp
        Pop-Location
    }
    $payload = Join-Path $work 'payload'
    & $node (Join-Path $PSScriptRoot 'build-service.mjs') $payload
    try {
        $env:TEMP = $env:TMP = $testTemp
        # Run packages serially; the SCM fixtures have short child startup
        # deadlines, and other packages also spawn native processes.
        & $env:ROOST_GO -C $PSScriptRoot test -p 1 -count=1 ./servicehost ./setuphost ./handoff ./tray ./trayapp
    } finally {
        $env:TEMP, $env:TMP = $oldTemp, $oldTmp
    }
    & $env:ROOST_GO -C $PSScriptRoot vet ./servicehost ./setuphost ./handoff ./tray ./trayapp

    $candidateDir = Join-Path $work 'candidate'
    New-Item -ItemType Directory $candidateDir | Out-Null
    $archive = Join-Path $work 'service.zip'
    $stub = Join-Path $work 'setuphost.exe'
    $candidate = Join-Path $candidateDir "Roost-$version-win-x64-Service-Setup.exe"
    $oldGoOS, $oldGoArch, $oldCgo = $env:GOOS, $env:GOARCH, $env:CGO_ENABLED
    try {
        $env:GOOS = 'windows'; $env:GOARCH = 'amd64'; $env:CGO_ENABLED = '0'
        & $env:ROOST_GO -C $PSScriptRoot build -trimpath -ldflags '-H=windowsgui' -o $stub ./setuphost
    } finally {
        $env:GOOS, $env:GOARCH, $env:CGO_ENABLED = $oldGoOS, $oldGoArch, $oldCgo
    }
    # Preserve the canonical ZIP byte-for-byte, including hidden dependencies.
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, $archive)
    $archiveHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    $output = [IO.File]::Open($candidate, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        foreach ($part in @($stub, $archive)) {
            $inputFile = [IO.File]::OpenRead($part)
            try { $inputFile.CopyTo($output) } finally { $inputFile.Dispose() }
        }
        # BinaryWriter emits UInt64 in little endian on every platform.
        $footer = [IO.BinaryWriter]::new($output, [Text.Encoding]::ASCII, $true)
        try {
            $footer.Write([uint64](Get-Item -LiteralPath $archive).Length)
            $footer.Write([Text.Encoding]::ASCII.GetBytes('ROOSTSERVICEZIP1'))
        } finally { $footer.Dispose() }
    } finally { $output.Dispose() }
    $candidateHash = (Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash.ToLowerInvariant()
    $embedded = Join-Path $work 'embedded-service.zip'
    $validator = Join-Path $PSScriptRoot 'service-release.mjs'
    & $node $validator --extract-embedded-zip $candidate $version $embedded
    if ((Get-FileHash -LiteralPath $embedded -Algorithm SHA256).Hash -ine $archiveHash) {
        throw 'The embedded service ZIP differs from the canonical package.'
    }
    # Exercise the actual setuphost parser on the real release bytes without modifying SCM.
    $check = [Diagnostics.ProcessStartInfo]::new($candidate)
    $check.UseShellExecute = $false
    $check.RedirectStandardOutput = $true
    $check.RedirectStandardError = $true
    $check.ArgumentList.Add('--check-archive')
    $checkProcess = [Diagnostics.Process]::Start($check)
    try {
        $stdout = $checkProcess.StandardOutput.ReadToEndAsync()
        $stderr = $checkProcess.StandardError.ReadToEndAsync()
        if (-not $checkProcess.WaitForExit(60000)) { $checkProcess.Kill($true); throw 'Setup archive check exceeded one minute.' }
        $checkExit = $checkProcess.ExitCode
        "Candidate SHA-256: $candidateHash`nEmbedded ZIP SHA-256: $archiveHash`nExit: $checkExit`nstdout:`n$($stdout.GetAwaiter().GetResult())`nstderr:`n$($stderr.GetAwaiter().GetResult())" |
            Set-Content -LiteralPath (Join-Path $evidence 'setup-archive-check.log') -Encoding utf8
        if ($checkExit -ne 0) { throw "Setup archive check failed ($checkExit). See setup-archive-check.log." }
    } finally { $checkProcess.Dispose() }
    $extracted = Join-Path $work 'extracted'
    [IO.Compression.ZipFile]::ExtractToDirectory($embedded, $extracted)
    $env:ROOST_SERVICE_PACKAGE = $extracted
    $env:ROOST_TEST_TEMP = $testTemp
    & $node --test (Join-Path $PSScriptRoot 'service.test.mjs') |
        Tee-Object -FilePath (Join-Path $evidence 'service-console.log')

    $lifecycle = 'local-pack-only'
    if ($hosted) {
        . (Join-Path $PSScriptRoot 'service-installer-history.ps1')
        Save-RoostHistoricalSetup (Join-Path $work 'historical-setup') $evidence
        $handoffProbe = Join-Path $work 'tray-handoff.test.exe'
        & $env:ROOST_GO -C $PSScriptRoot test -c -o $handoffProbe ./trayapp
        # This matrix runs two historical installs, two upgrades, an injected
        # rollback, and two uninstalls. Keep the outer deadline separate from
        # the smoke script's existing per-invocation deadlines.
        $lifecycleLimitMs = 480000
        $pwsh = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
        $pwsh.UseShellExecute = $false
        [void]$pwsh.Environment.Remove('GH_TOKEN')
        [void]$pwsh.Environment.Remove('GITHUB_TOKEN')
        foreach ($arg in @('-NoProfile', '-NonInteractive', '-File', (Join-Path $PSScriptRoot 'service-installer-smoke.ps1'),
                $candidate, $work, $evidence, $version, $candidateHash, $archiveHash, $node, $handoffProbe)) {
            $pwsh.ArgumentList.Add($arg)
        }
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $smoke = [Diagnostics.Process]::Start($pwsh)
        try {
            if (-not $smoke.WaitForExit($lifecycleLimitMs)) { $smoke.Kill($true); throw "Hosted service lifecycle exceeded $lifecycleLimitMs ms." }
            if ($smoke.ExitCode -ne 0) { throw "Hosted service lifecycle failed ($($smoke.ExitCode))." }
        } finally {
            $smoke.Dispose()
            "Hosted lifecycle wall time: $($clock.ElapsedMilliseconds) ms (limit $lifecycleLimitMs ms)." |
                Add-Content -LiteralPath (Join-Path $evidence 'service-installer-lifecycle.txt') -Encoding utf8
        }
        $lifecycle = 'github-hosted-windows-service-setup-exe-install-use-uninstall'
    } else {
        Write-Warning 'Local packaging only: the SCM service was not installed or removed; these artifacts cannot be published.'
    }
    if ((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -ine $candidateHash) { throw 'Candidate Setup EXE changed after validation.' }
    & $node $validator $candidateDir $version $sha $lifecycle
    Copy-Item -LiteralPath $candidateDir -Destination $artifacts -Recurse
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
