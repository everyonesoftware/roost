# Run from an elevated, no-profile Windows PowerShell session. Use only trusted release packages.
[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [Parameter(ParameterSetName = 'Install')][switch] $Install,
    [Parameter(Mandatory, ParameterSetName = 'Uninstall')][switch] $Uninstall,
    [Parameter(ParameterSetName = 'Install')][ValidateRange(1, 65535)][int] $Port = 8080,
    [Parameter(ParameterSetName = 'Install')][ValidateNotNullOrEmpty()][string] $Snapshot,
    [Parameter(ParameterSetName = 'Install')][string[]] $Origins = @()
)

$ErrorActionPreference = 'Stop'

function Assert-RoostAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'Run from an elevated Windows PowerShell session.'
        }
    } finally { $identity.Dispose() }
    if ($PSVersionTable.PSEdition -ne 'Desktop' -or -not [Environment]::Is64BitProcess) {
        throw 'Use 64-bit Windows PowerShell 5.1.'
    }
}

function Get-RoostAttributes([string] $Path) {
    try { [int][IO.File]::GetAttributes($Path) }
    catch [IO.FileNotFoundException] { -1 }
    catch [IO.DirectoryNotFoundException] { -1 }
}

function Assert-RoostPath([string] $Path, [bool] $Directory) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path.Substring(2) -match '[:*?"<>|\x00-\x1f]') {
        throw 'Expected an ordinary absolute local Windows path.'
    }
    if ([IO.Path]::GetFullPath($Path) -cne $Path -or $Path -match '[. ](?:\\|$)') {
        throw 'Expected a canonical local Windows path.'
    }
    $root = [IO.Path]::GetPathRoot($Path)
    $drive = [IO.DriveInfo]::new($root)
    if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') {
        throw 'Roost requires a local fixed NTFS volume.'
    }
    $expected = if ($Directory) { 0x10 } else { 0 }
    for ($item = $Path; $item; $item = [IO.Path]::GetDirectoryName($item)) {
        $attributes = Get-RoostAttributes $item
        if ($attributes -eq -1 -or ($attributes -band 0x450) -ne $expected) {
            throw "Unexpected file, directory or reparse point: $item"
        }
        $expected = 0x10
    }
}

function Assert-RoostNoSidecars([string] $Path) {
    foreach ($suffix in '-journal', '-wal', '-shm') {
        if ((Get-RoostAttributes ($Path + $suffix)) -ne -1) {
            throw 'A standalone SQLite snapshot must not have a WAL, SHM, or journal sidecar.'
        }
    }
}

function Open-RoostSnapshot([string] $Path) {
    Assert-RoostPath $Path $false
    Assert-RoostNoSidecars $Path
    # Deny writers and deletion, including while streaming the copy. The operator must
    # supply a clean backup, not an in-use database or a file that needs WAL recovery.
    $source = [IO.File]::Open($Path, 'Open', 'Read', 'Read')
    try {
        $header = [byte[]]::new(100)
        $count = $source.Read($header, 0, $header.Length)
        $pageSize = 256 * [int]$header[16] + $header[17]
        if ($pageSize -eq 1) { $pageSize = 65536 }
        if ($count -ne 100 -or [Text.Encoding]::ASCII.GetString($header, 0, 15) -cne 'SQLite format 3' -or
            $header[15] -ne 0 -or $header[18] -ne 1 -or $header[19] -ne 1 -or $pageSize -lt 512 -or
            ($pageSize -band ($pageSize - 1)) -ne 0 -or $source.Length % $pageSize -ne 0) {
            throw 'Expected a clean standalone SQLite 3 rollback-journal snapshot.'
        }
        Assert-RoostNoSidecars $Path
        $source.Position = 0
        return $source
    } catch { $source.Dispose(); throw }
}

function Invoke-RoostSc([string[]] $Arguments) {
    Initialize-RoostNative
    try { [RoostInstallerNative]::ChangeService($Arguments[0]) }
    catch [ComponentModel.Win32Exception] { throw "SCM operation '$($Arguments[0])' failed ($($_.Exception.NativeErrorCode))." }
}

function Get-RoostServiceSid {
    # Windows assigns this deterministic SID to the fixed service name Roost.
    # Do not depend on localized sc.exe output being available without a console.
    return 'S-1-5-80-2425682715-1072981093-2906792451-3910400017-925126350'
}

function Get-RoostLayout {
    $code = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), 'Roost Service')
    $state = [IO.Path]::Combine([Environment]::GetFolderPath('CommonApplicationData'), 'Roost Service')
    $data = [IO.Path]::Combine($state, 'data')
    return @{
        Code = $code; State = $state; Data = $data
        Settings = [IO.Path]::Combine($data, 'settings.json')
        Database = [IO.Path]::Combine($data, 'roost.sqlite')
        Image = '"{0}\RoostService.exe" --name Roost --data-dir "{1}"' -f $code, $data
    }
}

function Get-RoostDirectorySddl([string] $Role, [string] $Sid) {
    $admin = '(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
    switch ($Role) {
        Code  { return "O:BAD:P$admin(A;OICI;FRFX;;;$Sid)" }
        State { return "O:BAD:P$admin(A;;FRFX;;;$Sid)" }
        Data  { return "O:${Sid}D:P$admin(A;OICI;FA;;;$Sid)" }
        Removal { return "O:BAD:P$admin" }
        default { throw 'Invalid Roost directory role.' }
    }
}

function Assert-RoostDirectoryAcl([string] $Path, [string] $Sddl) {
    Assert-RoostPath $Path $true
    $sections = [Security.AccessControl.AccessControlSections]'Access, Owner'
    Assert-RoostAcl $Path ([IO.Directory]::GetAccessControl($Path, $sections)) ([Security.AccessControl.RawSecurityDescriptor]::new($Sddl))
}

function Assert-RoostAcl([string] $Path, $Acl, $Expected, [switch] $Inherited, [bool] $Directory) {
    $actual = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $control = if ($Inherited) { 4 } else { 0x1004 }
    if ($actual.Owner -ne $expected.Owner -or ($actual.ControlFlags -band 0x1004) -ne $control -or
        $null -eq $actual.DiscretionaryAcl -or $actual.DiscretionaryAcl.Count -ne $expected.DiscretionaryAcl.Count) {
        throw "Refusing unexpected owner or ACL at $Path. No existing data permissions will be changed."
    }
    foreach ($rule in $expected.DiscretionaryAcl) {
        $flags = if ($Inherited) { if ($Directory) { 19 } else { 16 } } else { $rule.AceFlags }
        $found = @($actual.DiscretionaryAcl | Where-Object {
            $_ -is [Security.AccessControl.CommonAce] -and $_.AceType -eq $rule.AceType -and
            $_.AceFlags -eq $flags -and $_.AccessMask -eq $rule.AccessMask -and
            $_.SecurityIdentifier -eq $rule.SecurityIdentifier
        })
        if ($found.Count -ne 1) { throw "Refusing unexpected access rule at $Path." }
    }
}

function Initialize-RoostNative {
    if ('RoostInstallerNative' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class RoostInstallerNative {
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Luid { public uint LowPart; public int HighPart; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Privileges { public uint Count; public Luid Id; public uint Attributes; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectory(string path, ref SecurityAttributes security);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LookupPrivilegeValue(string system, string name, out Luid luid);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref Privileges requested,
        int size, out Privileges previous, out int length);
    [DllImport("advapi32.dll", EntryPoint = "AdjustTokenPrivileges", SetLastError = true)]
    private static extern bool RestoreTokenPrivileges(IntPtr token, bool disableAll, ref Privileges requested,
        int size, IntPtr previous, IntPtr length);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenSCManager(string machine, string database, uint access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateService(IntPtr manager, string name, string display, uint access,
        uint type, uint start, uint error, string image, string group, IntPtr tag, string dependencies,
        string account, string password);
    [DllImport("advapi32.dll")]
    private static extern bool CloseServiceHandle(IntPtr handle);
    [StructLayout(LayoutKind.Sequential)]
    private struct ServiceStatus { public uint Type, State, Accepted, ExitCode, SpecificCode, Checkpoint, WaitHint; }
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenService(IntPtr manager, string name, uint access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ChangeServiceConfig(IntPtr service, uint type, uint start, uint error,
        string image, string group, IntPtr tag, string dependencies, string account, string password, string displayName);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool StartService(IntPtr service, uint count, IntPtr args);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool ControlService(IntPtr service, uint control, out ServiceStatus status);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool DeleteService(IntPtr service);

    public static void CreatePrivateDirectory(string path, byte[] descriptor, bool assignVirtualOwner) {
        using (var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query | TokenAccessLevels.AdjustPrivileges)) {
            var previous = new Privileges();
            if (assignVirtualOwner) {
                var requested = new Privileges { Count = 1, Attributes = 2 };
                if (!LookupPrivilegeValue(null, "SeRestorePrivilege", out requested.Id))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                int length;
                if (!AdjustTokenPrivileges(identity.Token, false, ref requested, Marshal.SizeOf(typeof(Privileges)), out previous, out length))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                int error = Marshal.GetLastWin32Error();
                if (error != 0) throw new Win32Exception(error);
            }
            var pin = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
            try {
                var attributes = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = pin.AddrOfPinnedObject() };
                if (!CreateDirectory(path, ref attributes)) throw new Win32Exception(Marshal.GetLastWin32Error());
            } finally {
                pin.Free();
                if (assignVirtualOwner && !RestoreTokenPrivileges(identity.Token, false, ref previous, 0, IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        }
    }

    public static void RegisterDisabledService(string image) {
        var manager = OpenSCManager(null, null, 0x0002);
        if (manager == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var service = CreateService(manager, "Roost", "Roost Service", 0x0001, 0x10, 4, 1,
                image, null, IntPtr.Zero, null, @"NT SERVICE\Roost", null);
            if (service == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            CloseServiceHandle(service);
        } finally { CloseServiceHandle(manager); }
    }

    public static void ChangeService(string operation) {
        uint access;
        switch (operation) {
            case "config": access = 0x0002; break;
            case "start": access = 0x0010; break;
            case "stop": access = 0x0020; break;
            case "delete": access = 0x10000; break;
            default: throw new ArgumentException("Unexpected SCM operation.");
        }
        var manager = OpenSCManager(null, null, 0x0001);
        if (manager == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var service = OpenService(manager, "Roost", access);
            if (service == IntPtr.Zero) {
                int error = Marshal.GetLastWin32Error();
                if (operation == "delete" && (error == 1060 || error == 1072)) return;
                throw new Win32Exception(error);
            }
            try {
                bool ok;
                switch (operation) {
                    case "config":
                        ok = ChangeServiceConfig(service, uint.MaxValue, 2, uint.MaxValue, null, null, IntPtr.Zero, null, null, null, null);
                        break;
                    case "start": ok = StartService(service, 0, IntPtr.Zero); break;
                    case "stop": ServiceStatus status; ok = ControlService(service, 1, out status); break;
                    default: ok = DeleteService(service); break;
                }
                if (!ok) {
                    int error = Marshal.GetLastWin32Error();
                    if (operation == "stop" && error == 1062 || operation == "delete" && error == 1072) return;
                    throw new Win32Exception(error);
                }
            } finally { CloseServiceHandle(service); }
        } finally { CloseServiceHandle(manager); }
    }
}
'@
}

function New-RoostDirectory([string] $Path, [string] $Sddl, [bool] $VirtualOwner) {
    Assert-RoostPath ([IO.Path]::GetDirectoryName($Path)) $true
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($Sddl)
    $bytes = [byte[]]::new($descriptor.BinaryLength)
    $descriptor.GetBinaryForm($bytes, 0)
    [RoostInstallerNative]::CreatePrivateDirectory($Path, $bytes, $VirtualOwner)
}

function Assert-RoostTree([string] $Root) {
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($Root)) {
        $attributes = Get-RoostAttributes $entry
        if ($attributes -eq -1 -or ($attributes -band 0x440)) { throw "Unexpected reparse point or device: $entry" }
        if ($attributes -band 0x10) { Assert-RoostTree $entry }
    }
}

function Assert-RoostCodeTree([string] $Root, [string] $Sddl) {
    Assert-RoostDirectoryAcl $Root $Sddl
    Assert-RoostCodeChildren $Root ([Security.AccessControl.RawSecurityDescriptor]::new($Sddl))
}

function Assert-RoostCodeChildren([string] $Root, $Expected) {
    $sections = [Security.AccessControl.AccessControlSections]'Access, Owner'
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($Root)) {
        $attributes = Get-RoostAttributes $entry
        if ($attributes -eq -1 -or ($attributes -band 0x440)) { throw "Unexpected reparse point or device: $entry" }
        $directory = [bool]($attributes -band 0x10)
        $acl = if ($directory) { [IO.Directory]::GetAccessControl($entry, $sections) } else { [IO.File]::GetAccessControl($entry, $sections) }
        Assert-RoostAcl $entry $acl $Expected -Inherited -Directory $directory
        if ($directory) { Assert-RoostCodeChildren $entry $Expected }
    }
}

function Set-RoostProgramOwner([string] $Path, [bool] $Directory) {
    $owner = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    if ($Directory) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetOwner($owner)
        [IO.Directory]::SetAccessControl($Path, $acl)
    } else {
        $acl = [Security.AccessControl.FileSecurity]::new()
        $acl.SetOwner($owner)
        [IO.File]::SetAccessControl($Path, $acl)
    }
}

function Copy-RoostTree([string] $Source, [string] $Destination) {
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($Source)) {
        $attributes = Get-RoostAttributes $entry
        if ($attributes -eq -1 -or ($attributes -band 0x440)) { throw "Unexpected reparse point or device: $entry" }
        $target = [IO.Path]::Combine($Destination, [IO.Path]::GetFileName($entry))
        if ($attributes -band 0x10) {
            [void][IO.Directory]::CreateDirectory($target)
            Set-RoostProgramOwner $target $true
            Copy-RoostTree $entry $target
        } else { Copy-RoostFile $entry $target }
    }
}

function Copy-RoostFile([string] $Source, [string] $Destination) {
    # Copy bytes, not the source descriptor, hard links, or alternate streams.
    $inputFile = [IO.File]::Open($Source, 'Open', 'Read', 'Read')
    try {
        $outputFile = [IO.File]::Open($Destination, 'CreateNew', 'Write', 'None')
        try { $inputFile.CopyTo($outputFile) } finally { $outputFile.Dispose() }
    } finally { $inputFile.Dispose() }
    Set-RoostProgramOwner $Destination $false
}

function Assert-RoostPrivateFile([string] $Path, [string] $Sid) {
    Assert-RoostPath $Path $false
    $sections = [Security.AccessControl.AccessControlSections]'Access, Owner'
    $acl = [IO.File]::GetAccessControl($Path, $sections)
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $trusted = @($Sid, 'S-1-5-18', 'S-1-5-32-544')
    if ($trusted -notcontains $descriptor.Owner.Value -or ($descriptor.ControlFlags -band 0x1004) -ne 4 -or
        $null -eq $descriptor.DiscretionaryAcl -or $descriptor.DiscretionaryAcl.Count -ne 3) {
        throw "Roost data files must inherit the protected data directory ACL: $Path"
    }
    $seen = @{}
    foreach ($rule in $descriptor.DiscretionaryAcl) {
        if ($rule -isnot [Security.AccessControl.CommonAce] -or $rule.AceType -ne 0 -or
            $rule.AceFlags -ne 16 -or $rule.AccessMask -ne 0x1f01ff -or
            $trusted -notcontains $rule.SecurityIdentifier.Value -or $seen.ContainsKey($rule.SecurityIdentifier.Value)) {
            throw "Unexpected Roost data file access rule: $Path"
        }
        $seen[$rule.SecurityIdentifier.Value] = $true
    }
}

function Publish-RoostFile([string] $Path, [IO.Stream] $Source, [string] $Sid) {
    $temporary = [IO.Path]::Combine([IO.Path]::GetDirectoryName($Path), '.roost-install-' + [Guid]::NewGuid())
    $outputFile = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
    try {
        try { $Source.CopyTo($outputFile); $outputFile.Flush($true) } finally { $outputFile.Dispose() }
        if ($Sid) {
            # Windows' default owner can be the individual elevated user, who isn't
            # a permitted database owner. Set only the owner on the unpublished file.
            $ownerOnly = [Security.AccessControl.FileSecurity]::new()
            $ownerOnly.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
            [IO.File]::SetAccessControl($temporary, $ownerOnly)
            Assert-RoostPrivateFile $temporary $Sid
        }
        [IO.File]::Move($temporary, $Path) # atomic on the same volume; never replaces an existing file
    } finally { [IO.File]::Delete($temporary) }
}

function Get-RoostSettingsPort([string] $Path) {
    Assert-RoostPath $Path $false
    try {
        $settings = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($Path))
    } catch { throw 'Roost settings.json is not valid JSON.' }
    if ($settings -isnot [PSCustomObject]) { throw 'Roost settings.json must contain a JSON object.' }
    if (@($settings.PSObject.Properties | Where-Object Name -CEQ 'port').Count -eq 0) { return 8080 }
    if (($settings.port -isnot [int] -and $settings.port -isnot [long]) -or
        $settings.port -lt 1 -or $settings.port -gt 65535) { throw 'Roost settings.json must contain an integer port from 1 to 65535.' }
    return [int]$settings.port
}

function Resolve-RoostOrigins([int] $Port, [string[]] $Origins) {
    $label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
    $pattern = '\Ahttps?://(?:' + $label + '(?:\.' + $label + ')*|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?/?\z'
    $local = [uri]"http://127.0.0.1:${Port}/"
    $schemes = @{}
    $schemes[$local.Authority] = $local.Scheme
    foreach ($entry in $Origins) {
        $origin = $null
        if ($entry -notmatch $pattern -or -not [uri]::TryCreate($entry, 'Absolute', [ref]$origin) -or $origin.Port -eq 0) {
            throw 'Each origin must be an HTTP or HTTPS origin with no credentials, wildcard, path, query or fragment.'
        }
        if ($schemes.ContainsKey($origin.Authority) -and $schemes[$origin.Authority] -ne $origin.Scheme) {
            throw 'Origins with the same host and port cannot use different schemes.'
        }
        $schemes[$origin.Authority] = $origin.Scheme
        $origin.GetLeftPart([UriPartial]::Authority)
    }
}

function Write-RoostSettings([string] $Path, [int] $Port, [string] $Sid, [string[]] $Origins = @()) {
    $json = Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject @{ port = $Port; origins = $Origins } -Compress
    $config = [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes($json + "`n"))
    try { Publish-RoostFile $Path $config $Sid } finally { $config.Dispose() }
}

function Get-RoostServiceRegistration {
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Services\Roost')
    if ($null -eq $key) { return $null }
    try { return @{ Image = $key.GetValue('ImagePath', $null, 'DoNotExpandEnvironmentNames'); Account = $key.GetValue('ObjectName'); Start = $key.GetValue('Start'); Type = $key.GetValue('Type') } }
    finally { $key.Dispose() }
}

function Assert-RoostServiceRegistration($Registration, [string] $Image) {
    if ($null -eq $Registration -or $Registration.Image -cne $Image -or
        $Registration.Account -ine 'NT SERVICE\Roost' -or $Registration.Type -ne 0x10) {
        throw 'The SCM registration named Roost is not this distribution. No existing service will be replaced or removed.'
    }
}

function Remove-RoostService([string] $Image) {
    Assert-RoostServiceRegistration (Get-RoostServiceRegistration) $Image
    $service = Microsoft.PowerShell.Management\Get-Service -Name Roost
    try {
        if ($service.Status -ne 'Stopped') {
            if ($service.Status -ne 'StopPending') { [void](Invoke-RoostSc @('stop', 'Roost')) }
            $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(45))
        }
    } finally { $service.Dispose() }
    [void](Invoke-RoostSc @('delete', 'Roost'))
    for ($i = 0; $i -lt 40; $i++) {
        if ($null -eq (Get-RoostServiceRegistration)) { return }
        Start-Sleep -Milliseconds 250
    }
    throw 'Roost is marked for deletion but still registered. Close Services Manager and retry after Windows releases it; code and data were not deleted.'
}

function Install-Roost($Layout, [string] $Package, [int] $Port, [bool] $PortSpecified, [string] $Snapshot, [string[]] $Origins, [bool] $OriginsSpecified) {
    if ($null -ne (Get-RoostServiceRegistration)) { throw 'Roost is already registered. This is a fresh installer, not an upgrade.' }
    foreach ($parent in @([IO.Path]::GetDirectoryName($Layout.Code), [IO.Path]::GetDirectoryName($Layout.State))) { Assert-RoostPath $parent $true }
    if ((Get-RoostAttributes $Layout.Code) -ne -1) { throw 'The fixed Roost Service program directory already exists; refusing to replace it.' }
    Assert-RoostPath $Package $true
    foreach ($file in 'RoostService.exe', 'runtime\node.exe', 'backend\service.mjs', 'service-install.ps1', 'service-open.ps1') {
        Assert-RoostPath ([IO.Path]::Combine($Package, $file)) $false
    }
    foreach ($directory in 'runtime', 'backend') { Assert-RoostTree ([IO.Path]::Combine($Package, $directory)) }

    $sid = Get-RoostServiceSid
    $codeAcl = Get-RoostDirectorySddl Code $sid
    $stateAcl = Get-RoostDirectorySddl State $sid
    $dataAcl = Get-RoostDirectorySddl Data $sid
    $stateExists = (Get-RoostAttributes $Layout.State) -ne -1
    if ($stateExists) {
        Assert-RoostDirectoryAcl $Layout.State $stateAcl
        if (Get-RoostPendingRemoval $Layout) { throw 'Resume Roost uninstallation before installing again.' }
    }
    $dataExists = (Get-RoostAttributes $Layout.Data) -ne -1
    if ($dataExists) { Assert-RoostDirectoryAcl $Layout.Data $dataAcl }
    $settingsExist = (Get-RoostAttributes $Layout.Settings) -ne -1
    if ($settingsExist) {
        Assert-RoostPrivateFile $Layout.Settings $sid
        $savedPort = Get-RoostSettingsPort $Layout.Settings
        if ($PortSpecified -and $Port -ne $savedPort) { throw 'Existing settings.json has a different port; refusing to overwrite it.' }
        if ($OriginsSpecified) { throw 'Existing settings.json was retained. Edit it explicitly while Roost is stopped to change its origins.' }
    }
    $validatedOrigins = @(Resolve-RoostOrigins $Port $Origins)

    $source = $null
    $codeCreated = $false
    $registered = $false
    $settingsCreated = $false
    $removal = $null
    try {
        if ($Snapshot) {
            if ((Get-RoostAttributes $Layout.Database) -ne -1) { throw 'An existing roost.sqlite will not be replaced.' }
            Assert-RoostNoSidecars $Layout.Database
            $source = Open-RoostSnapshot $Snapshot
        }
        Initialize-RoostNative
        New-RoostDirectory $Layout.Code $codeAcl $false
        $codeCreated = $true
        Assert-RoostDirectoryAcl $Layout.Code $codeAcl
        if (-not $stateExists) { New-RoostDirectory $Layout.State $stateAcl $false }
        Assert-RoostDirectoryAcl $Layout.State $stateAcl
        foreach ($directory in 'runtime', 'backend') {
            $target = [IO.Path]::Combine($Layout.Code, $directory)
            [void][IO.Directory]::CreateDirectory($target)
            Set-RoostProgramOwner $target $true
            Copy-RoostTree ([IO.Path]::Combine($Package, $directory)) $target
        }
        foreach ($file in 'RoostService.exe', 'service-install.ps1', 'service-open.ps1') {
            Copy-RoostFile ([IO.Path]::Combine($Package, $file)) ([IO.Path]::Combine($Layout.Code, $file))
        }
        Assert-RoostCodeTree $Layout.Code $codeAcl
        # Register only after the code tree is complete. Leave it disabled until
        # the virtual account can own the data directory and setup is finished.
        [RoostInstallerNative]::RegisterDisabledService($Layout.Image)
        $registered = $true
        Assert-RoostServiceRegistration (Get-RoostServiceRegistration) $Layout.Image
        if (-not $dataExists) { New-RoostDirectory $Layout.Data $dataAcl $true }
        Assert-RoostDirectoryAcl $Layout.Data $dataAcl
        if ($source) {
            Assert-RoostNoSidecars $Snapshot
            Publish-RoostFile $Layout.Database $source $sid
        }
        if (-not $settingsExist) {
            Write-RoostSettings $Layout.Settings $Port $sid $validatedOrigins
            $settingsCreated = $true
        }

        [void](Invoke-RoostSc @('config', 'Roost', 'start=', 'auto'))
        if ((Get-RoostServiceRegistration).Start -ne 2) { throw 'SCM did not persist automatic startup.' }
        [void](Invoke-RoostSc @('start', 'Roost'))
        $service = Microsoft.PowerShell.Management\Get-Service -Name Roost
        try { $service.WaitForStatus('Running', [TimeSpan]::FromSeconds(45)) } finally { $service.Dispose() }
    } catch {
        if ($registered) {
            try {
                $removal = Start-RoostRemoval $Layout $sid $settingsCreated
                Remove-RoostService $Layout.Image
                $registered = $false
            } catch { $codeCreated = $false; Write-Warning 'Could not finish rolling back Roost registration. Retry with -Uninstall. Program files and settings were retained.' }
        }
        if ($removal -and -not $registered) {
            try {
                Complete-RoostRemoval $Layout $sid $removal
            } catch { Write-Warning 'Could not finish rollback. Retry with -Uninstall; the database was retained.' }
        } elseif ($codeCreated) {
            try {
                Assert-RoostDirectoryAcl $Layout.Code $codeAcl
                Assert-RoostTree $Layout.Code
                [IO.Directory]::Delete($Layout.Code, $true)
            } catch { Write-Warning 'Could not roll back Roost program files. Data was retained.' }
        }
        throw
    } finally { if ($source) { $source.Dispose() } }
    Write-Host 'Roost is installed and running. Run service-open.ps1 from an elevated Windows PowerShell session to open Roost.'
}

function Get-RoostRemovalMarker($Layout, [bool] $RemoveSettings) {
    $name = if ($RemoveSettings) { '.rollback-settings-pending' } else { '.uninstall-pending' }
    return [IO.Path]::Combine($Layout.State, $name)
}

function Get-RoostPendingRemoval($Layout) {
    $markers = @(foreach ($removeSettings in @($false, $true)) {
        $marker = Get-RoostRemovalMarker $Layout $removeSettings
        if ((Get-RoostAttributes $marker) -ne -1) { @{ Marker = $marker; RemoveSettings = $removeSettings } }
    })
    if ($markers.Count -gt 1) { throw 'Conflicting Roost removal markers; no files were removed.' }
    if ($markers.Count -eq 1) { return $markers[0] }
}

function Assert-RoostRemoval($Layout, [string] $Sid, $Removal) {
    Assert-RoostDirectoryAcl $Layout.State (Get-RoostDirectorySddl State $Sid)
    Assert-RoostDirectoryAcl $Removal.Marker (Get-RoostDirectorySddl Removal $Sid)
    if ([IO.Directory]::GetFileSystemEntries($Removal.Marker).Length -ne 0) { throw 'Unexpected contents in the Roost uninstall marker.' }
}

function Start-RoostRemoval($Layout, [string] $Sid, [bool] $RemoveSettings) {
    Assert-RoostServiceRegistration (Get-RoostServiceRegistration) $Layout.Image
    Assert-RoostCodeTree $Layout.Code (Get-RoostDirectorySddl Code $Sid)
    Assert-RoostDirectoryAcl $Layout.State (Get-RoostDirectorySddl State $Sid)
    if (Get-RoostPendingRemoval $Layout) { throw 'Roost removal was already recorded.' }
    $marker = Get-RoostRemovalMarker $Layout $RemoveSettings
    Initialize-RoostNative
    New-RoostDirectory $marker (Get-RoostDirectorySddl Removal $Sid) $false
    $removal = @{ Marker = $marker; RemoveSettings = $RemoveSettings }
    Assert-RoostRemoval $Layout $Sid $removal
    return $removal
}

function Complete-RoostRemoval($Layout, [string] $Sid, $Removal) {
    Assert-RoostRemoval $Layout $Sid $Removal
    if ($null -ne (Get-RoostServiceRegistration)) { throw 'Roost is still registered; no program files were removed.' }
    $codeExists = (Get-RoostAttributes $Layout.Code) -ne -1
    if ($codeExists) { Assert-RoostCodeTree $Layout.Code (Get-RoostDirectorySddl Code $Sid) }
    if ($Removal.RemoveSettings -and (Get-RoostAttributes $Layout.Settings) -ne -1) {
        Assert-RoostDirectoryAcl $Layout.Data (Get-RoostDirectorySddl Data $Sid)
        Assert-RoostPrivateFile $Layout.Settings $Sid
        [IO.File]::Delete($Layout.Settings)
    }
    if ($codeExists) { [IO.Directory]::Delete($Layout.Code, $true) }
    if ((Get-RoostAttributes $Layout.Code) -ne -1) { throw 'The Roost program directory could not be removed.' }
    [IO.Directory]::Delete($Removal.Marker)
}

function Uninstall-Roost($Layout) {
    $fixed = Get-RoostLayout
    if ($Layout.Code -cne $fixed.Code -or $Layout.State -cne $fixed.State -or
        $Layout.Data -cne $fixed.Data -or $Layout.Settings -cne $fixed.Settings -or $Layout.Image -cne $fixed.Image) {
        throw 'Uninstallation requires the fixed Roost service paths.'
    }
    $registration = Get-RoostServiceRegistration
    $codeExists = (Get-RoostAttributes $Layout.Code) -ne -1
    $sid = Get-RoostServiceSid
    $removal = $null
    if ((Get-RoostAttributes $Layout.State) -ne -1) {
        Assert-RoostDirectoryAcl $Layout.State (Get-RoostDirectorySddl State $sid)
        $removal = Get-RoostPendingRemoval $Layout
    }
    if ($null -eq $registration -and -not $removal) {
        if ($codeExists) { throw 'No Roost SCM registration exists; refusing to delete an unverified program directory.' }
        Write-Host 'Roost is not installed. Data was retained.'
        return
    }

    if ($null -ne $registration) {
        Assert-RoostServiceRegistration $registration $Layout.Image
        if (-not $codeExists) { throw 'Roost program directory is missing; refusing to remove the registration.' }
        Assert-RoostCodeTree $Layout.Code (Get-RoostDirectorySddl Code $sid)
        if (-not $removal) { $removal = Start-RoostRemoval $Layout $sid $false }
        Assert-RoostRemoval $Layout $sid $removal
        Remove-RoostService $Layout.Image
    }
    Complete-RoostRemoval $Layout $sid $removal
    Write-Host 'Roost service and program files were removed. The household database was retained.'
}

if ($MyInvocation.InvocationName -ne '.') {
    Assert-RoostAdministrator
    $layout = Get-RoostLayout
    if ($Uninstall) { Uninstall-Roost $layout }
    else { Install-Roost $layout $PSScriptRoot $Port ($PSBoundParameters.ContainsKey('Port')) $Snapshot $Origins ($PSBoundParameters.ContainsKey('Origins')) }
}
