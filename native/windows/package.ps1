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
if ($actions -and -not $hosted) { throw 'Installer release requires a disposable GitHub-hosted Windows runner.' }
if ($hosted) {
    if ((Resolve-Path $env:GITHUB_WORKSPACE).Path -ine $workspace) { throw 'Wrong hosted checkout.' }
    if (git -C $workspace status --porcelain --untracked-files=all -- native/windows services/server/web) {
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

try {
    $env:GOTOOLCHAIN = 'local'
    $env:ROOST_GO = ResolveGo
    $env:ROOST_BUILD_VERSION = $version
    & $env:ROOST_GO version | Tee-Object -FilePath (Join-Path $evidence 'go-version.txt')
    $exe = Join-Path $work 'native/Roost.exe'
    node (Join-Path $PSScriptRoot 'build.mjs') $exe
    # The hosted user's default TEMP may contain an 8.3 alias; exercise the
    # storage boundary against ordinary paths without weakening its checks.
    $oldTemp, $oldTmp = $env:TEMP, $env:TMP
    $testTemp = Join-Path $work 't'
    New-Item -ItemType Directory $testTemp | Out-Null
    try {
        $env:TEMP = $env:TMP = $testTemp
        & $env:ROOST_GO -C $PSScriptRoot test -count=1 ./...
    } finally {
        $env:TEMP, $env:TMP = $oldTemp, $oldTmp
    }
    & $env:ROOST_GO -C $PSScriptRoot vet ./...

    # Use only NuGet.org; ignore package sources from machine/user configuration.
    $nuget = Join-Path $work 'nuget.config'
    '<configuration><packageSources><clear/><add key="nuget.org" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>' | Set-Content -LiteralPath $nuget -Encoding utf8
    $tools = Join-Path $work 'tools'
    dotnet tool install vpk --version 1.2.161 --tool-path $tools --configfile $nuget
    $vpk = Join-Path $tools 'vpk.exe'
    $raw = Join-Path $work 'raw'
    & $vpk pack --packId Roost --packTitle Roost --packAuthors EveryoneSoftware --packVersion $version `
        --packDir (Split-Path $exe) --mainExe Roost.exe --runtime win-x64 --channel win-x64 `
        --outputDir $raw --delta None --noPortable --skipVeloAppCheck --shortcuts StartMenu --instLocation PerUser |
        Tee-Object -FilePath (Join-Path $evidence 'velopack-pack.log')

    $setup = "Roost-$version-win-x64-Setup.exe"
    $candidateDir = Join-Path $work 'candidate'
    New-Item -ItemType Directory $candidateDir | Out-Null
    Copy-Item -LiteralPath (Join-Path $raw 'Roost-win-x64-Setup.exe') -Destination (Join-Path $candidateDir $setup)
    foreach ($name in @("Roost-$version-win-x64-full.nupkg", 'releases.win-x64.json', 'RELEASES-win-x64')) {
        Copy-Item -LiteralPath (Join-Path $raw $name) -Destination $candidateDir
    }
    $lifecycle = 'local-pack-only'
    if ($hosted) {
        # A separate process gives the entire disposable native lifecycle a hard time limit.
        $pwsh = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
        $pwsh.UseShellExecute = $false
        foreach ($arg in @('-NoProfile', '-NonInteractive', '-File', (Join-Path $PSScriptRoot 'installer-smoke.ps1'),
                (Join-Path $candidateDir $setup), $work, $evidence, $version, (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash)) {
            $pwsh.ArgumentList.Add($arg)
        }
        $smoke = [Diagnostics.Process]::Start($pwsh)
        try {
            if (-not $smoke.WaitForExit(300000)) { $smoke.Kill($true); throw 'Hosted installer lifecycle exceeded five minutes.' }
            if ($smoke.ExitCode -ne 0) { throw "Hosted installer lifecycle failed ($($smoke.ExitCode))." }
        } finally { $smoke.Dispose() }
        $lifecycle = 'github-hosted-windows-install-use-uninstall'
    } else {
        Write-Warning 'Local packaging only: Setup and uninstaller were not run; these artifacts cannot be published.'
    }
    node (Join-Path $PSScriptRoot 'release-assets.mjs') $candidateDir $version $sha $exe $lifecycle
    $env:ROOST_TEST_RELEASE_ARTIFACTS = $candidateDir
    $env:ROOST_TEST_RELEASE_TMP = $work
    node --test (Join-Path $PSScriptRoot 'prepare-release.test.mjs')
    Copy-Item -LiteralPath $candidateDir -Destination $artifacts -Recurse
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
