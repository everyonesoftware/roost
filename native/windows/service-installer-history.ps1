# Exact public release assets, verified against GitHub asset metadata and the
# published .sha256 sidecars. Never substitute a build, a latest URL or a PAT.
function Get-RoostHistoricalSetup {
    [pscustomobject]@{ Version = '0.1.36'; Size = 49348390; SHA256 = 'b7399137c09ee6a039531a7e05b475741baacaa78fde59e61d31e4caa4c3acd0' }
    [pscustomobject]@{ Version = '0.1.39'; Size = 49351647; SHA256 = 'e24f1fa333cf2291c4ebb4b16a0afb2088ddb330e16c86dcc098c03dd4687542' }
}

function Save-RoostHistoricalSetup([string] $Directory, [string] $Evidence) {
    New-Item -ItemType Directory -Path $Directory | Out-Null
    # The trusted Windows job exposes a read-only GH_TOKEN to the caller build.
    # Both release assets are public, so these GETs need no credentials at all.
    $assets = @(Get-RoostHistoricalSetup)
    $results = @($assets | ForEach-Object -ThrottleLimit 2 -Parallel {
        $ErrorActionPreference = 'Stop'
        $asset = $_
        $name = "Roost-$($asset.Version)-win-x64-Service-Setup.exe"
        $uri = "https://github.com/everyonesoftware/roost/releases/download/v$($asset.Version)/$name"
        $file = Join-Path $using:Directory $name
        try {
            Invoke-WebRequest -Uri $uri -OutFile $file -MaximumRedirection 3 -TimeoutSec 90
            if ((Get-Item -LiteralPath $file).Length -ne $asset.Size -or
                (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine $asset.SHA256) {
                throw 'Release asset does not match its pinned size and SHA-256.'
            }
            [pscustomobject]@{ Version = $asset.Version; Evidence = "$uri $($asset.Size) bytes SHA-256 $($asset.SHA256)"; Failure = $null }
        } catch {
            [pscustomobject]@{ Version = $asset.Version; Evidence = $null; Failure = $_.Exception.Message }
        }
    })
    if (($results.Version | Sort-Object) -join ',' -cne ($assets.Version -join ',')) {
        throw 'Historical Setup downloads did not return one result per pinned release.'
    }
    foreach ($result in $results) {
        if ($result.Failure) { throw "Could not verify historical Setup v$($result.Version): $($result.Failure)" }
    }
    $results.Evidence | Sort-Object | Set-Content -LiteralPath (Join-Path $Evidence 'service-installer-history.txt') -Encoding utf8
}
