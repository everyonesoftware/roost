# Run in an elevated, no-profile Windows PowerShell session to open local Roost.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

function Get-RoostOpenUrl([ValidateRange(1, 65535)][int] $Port, [string] $PendingPath, [string] $Sid) {
    $url = "http://127.0.0.1:${Port}/"
    if ((Get-RoostAttributes $PendingPath) -eq -1) { return $url }
    try {
        if ($Sid) { Assert-RoostPrivateFile $PendingPath $Sid }
        else { Assert-RoostPath $PendingPath $false }
    }
    catch { if ((Get-RoostAttributes $PendingPath) -eq -1) { return $url }; throw }
    try { $file = [IO.File]::Open($PendingPath, 'Open', 'Read', 'Read, Delete') }
    catch [IO.FileNotFoundException] { return $url } # another browser just claimed ownership
    try {
        $bytes = [byte[]]::new(65)
        if ($file.Length -ne 65 -or $file.Read($bytes, 0, 65) -ne 65) { throw 'Pending owner setup file has an invalid format.' }
        $grant = [Text.Encoding]::ASCII.GetString($bytes)
        if ($grant -cnotmatch '\A[0-9a-f]{64}\n\z') { throw 'Pending owner setup file has an invalid format.' }
        return $url + '#roost-setup=' + $grant.Substring(0, 64)
    } finally { $file.Dispose() }
}

function Assert-RoostListener($Layout, [int] $Port, [string] $Sid) {
    # A process other than Roost could occupy a stopped service's port. Do not open it.
    $system = [Environment]::SystemDirectory
    $modules = [IO.Path]::Combine($system, 'WindowsPowerShell\v1.0\Modules')
    Microsoft.PowerShell.Core\Import-Module ([IO.Path]::Combine($modules, 'CimCmdlets\CimCmdlets.psd1'))
    Microsoft.PowerShell.Core\Import-Module ([IO.Path]::Combine($modules, 'NetTCPIP\NetTCPIP.psd1'))
    try {
        $service = CimCmdlets\Get-CimInstance -ClassName Win32_Service -Filter "Name='Roost'"
        if (-not $service -or $service.State -ne 'Running' -or -not $service.ProcessId) { throw 'Service not running.' }
        $listener = @(NetTCPIP\Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $Port -State Listen)
        if ($listener.Count -ne 1 -or -not $listener[0].OwningProcess) { throw 'Roost listener not found.' }
        $process = CimCmdlets\Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId={0}' -f [uint32]$listener[0].OwningProcess)
        $owner = CimCmdlets\Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
        if ($process.ParentProcessId -ne $service.ProcessId -or
            $process.ExecutablePath -ine [IO.Path]::Combine($Layout.Code, 'runtime\node.exe') -or
            $owner.ReturnValue -ne 0 -or $owner.Sid -ne $Sid) { throw 'Unexpected Roost listener identity.' }
    } catch { throw 'The installed Roost service does not own the configured loopback listener. No URL was opened.' }
}

if ($MyInvocation.InvocationName -ne '.') {
    . ([IO.Path]::Combine($PSScriptRoot, 'service-install.ps1'))
    Assert-RoostAdministrator
    $layout = Get-RoostLayout
    Assert-RoostServiceRegistration (Get-RoostServiceRegistration) $layout.Image
    $sid = Get-RoostServiceSid
    Assert-RoostDirectoryAcl $layout.State (Get-RoostDirectorySddl State $sid)
    Assert-RoostDirectoryAcl $layout.Data (Get-RoostDirectorySddl Data $sid)
    Assert-RoostPrivateFile $layout.Settings $sid
    $port = Get-RoostSettingsPort $layout.Settings
    $url = Get-RoostOpenUrl $port ([IO.Path]::Combine($layout.Data, 'pending-owner-setup')) $sid
    Assert-RoostListener $layout $port $sid
    try {
        # Pass the fragment directly to the registered browser, without a shell command line or console output.
        $start = [Diagnostics.ProcessStartInfo]::new($url)
        $start.UseShellExecute = $true
        $browser = [Diagnostics.Process]::Start($start)
        if ($browser) { $browser.Dispose() }
    } catch { throw 'Could not open the default browser for Roost.' }
}
