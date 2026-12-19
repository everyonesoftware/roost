# Run from an elevated, no-profile Windows PowerShell session. Use only trusted release packages.
[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [Parameter(ParameterSetName = 'Install')][switch] $Install,
    [Parameter(Mandatory, ParameterSetName = 'Uninstall')][switch] $Uninstall,
    [Parameter(ParameterSetName = 'Install')][ValidateRange(1, 65535)][int] $Port = 8080,
    [Parameter(ParameterSetName = 'Install')][ValidateNotNullOrEmpty()][string] $Snapshot,
    [Parameter(ParameterSetName = 'Install')][string[]] $Origins = @(),
    [Parameter(ParameterSetName = 'Install')][switch] $UseExplorerDesktop,
    [Parameter(ParameterSetName = 'Install')][switch] $ShowFinish,
    [string] $SetupExecutable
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

function Assert-RoostDesktopSid([string] $Sid) {
    if ($Sid -cnotmatch '\AS-1-(?:5-21|12-1)(?:-(?:0|[1-9][0-9]{0,9})){4}\z' -or
        [Security.Principal.SecurityIdentifier]::new($Sid).Value -cne $Sid) {
        throw 'Expected the SID of an individual Windows desktop account.'
    }
}

function Get-RoostLayout([string] $DesktopOwnerSid) {
    $code = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), 'Roost Service')
    $state = [IO.Path]::Combine([Environment]::GetFolderPath('CommonApplicationData'), 'Roost Service')
    $data = [IO.Path]::Combine($state, 'data')
    $image = '"{0}\RoostService.exe" --name Roost --data-dir "{1}"' -f $code, $data
    if ($DesktopOwnerSid) {
        Assert-RoostDesktopSid $DesktopOwnerSid
        $image += ' --desktop-owner-sid ' + $DesktopOwnerSid
    }
    return @{
        Code = $code; State = $state; Data = $data
        Settings = [IO.Path]::Combine($data, 'settings.json')
        Database = [IO.Path]::Combine($data, 'roost.sqlite')
        Image = $image; DesktopOwnerSid = $DesktopOwnerSid
        Tray = [IO.Path]::Combine($code, 'RoostTray.exe')
    }
}

function Get-RoostDirectorySddl([string] $Role, [string] $Sid, [string] $DesktopOwnerSid) {
    $admin = '(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
    switch ($Role) {
        Code  {
            $desktopRead = if ($DesktopOwnerSid) { "(A;OICI;FRFX;;;$DesktopOwnerSid)" } else { '' }
            return "O:BAD:P$admin(A;OICI;FRFX;;;$Sid)$desktopRead"
        }
        State { return "O:BAD:P$admin(A;;FRFX;;;$Sid)" }
        Data  { return "O:${Sid}D:P$admin(A;OICI;FA;;;$Sid)" }
        Removal { return "O:BAD:P$admin" }
        UninstallCache { return "O:BAD:P$admin(A;OICI;FRFX;;;BU)" }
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
using System.Diagnostics;
using System.Text;

public static class RoostInstallerNative {
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Luid { public uint LowPart; public int HighPart; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Privileges { public uint Count; public Luid Id; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public ushort ShowWindow, ReservedSize;
        public IntPtr ReservedBytes, StandardInput, StandardOutput, StandardError;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateDirectory(string path, ref SecurityAttributes security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string image, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string workingDirectory,
        ref StartupInfo startup, out ProcessInfo process);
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
    private static extern bool QueryServiceStatus(IntPtr service, out ServiceStatus status);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool DeleteService(IntPtr service);
    [DllImport("user32.dll")]
    private static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")]
    private static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")]
    private static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder data, int size, out int needed);
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint process);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(IntPtr token, int kind, out uint value, int size, out int needed);

    public static void StartCacheCleanup(string encodedCommand) {
        var system = Environment.SystemDirectory;
        var windows = System.IO.Path.GetDirectoryName(system);
        var powershell = System.IO.Path.Combine(system, @"WindowsPowerShell\v1.0");
        var image = System.IO.Path.Combine(powershell, "powershell.exe");
        var args = new StringBuilder("\"" + image + "\" -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encodedCommand);
        var environment = Marshal.StringToHGlobalUni("PATH=" + system + "\0PSModulePath=" + System.IO.Path.Combine(powershell, "Modules") +
            "\0SystemRoot=" + windows + "\0WINDIR=" + windows + "\0\0");
        try {
            var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)) };
            ProcessInfo process;
            // No inherited handles: in particular, the Go launcher's output
            // pipe must reach EOF before the cached EXE can exit and unlock.
            if (!CreateProcess(image, args, IntPtr.Zero, IntPtr.Zero, false, 0x08000400, environment, system, ref startup, out process))
                throw new Win32Exception(Marshal.GetLastWin32Error()); // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT
            CloseHandle(process.Thread);
            CloseHandle(process.Process);
        } finally { Marshal.FreeHGlobal(environment); }
    }

    public sealed class DesktopOwner {
        public string Sid;
        public uint Session;
    }

    private static bool HasObjectName(IntPtr handle, string expected) {
        var name = new StringBuilder(256);
        int needed;
        return handle != IntPtr.Zero && GetUserObjectInformation(handle, 2, name, name.Capacity * 2, out needed) &&
            String.Equals(name.ToString(), expected, StringComparison.OrdinalIgnoreCase);
    }

    public static DesktopOwner ReadExplorerDesktop() {
        // The Shell desktop window selects the taskbar-owning Explorer. Extra
        // File Explorer windows/processes and other sessions are irrelevant.
        if (!HasObjectName(GetProcessWindowStation(), "WinSta0") ||
            !HasObjectName(GetThreadDesktop(GetCurrentThreadId()), "Default")) return null;
        var shell = GetShellWindow();
        uint pid, confirmed;
        if (shell == IntPtr.Zero || GetWindowThreadProcessId(shell, out pid) == 0 || pid == 0) return null;
        var process = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (process == IntPtr.Zero) return null;
        try {
            var image = new StringBuilder(32768);
            int size = image.Capacity;
            string expected = System.IO.Path.Combine(System.IO.Path.GetDirectoryName(Environment.SystemDirectory), "explorer.exe");
            if (!QueryFullProcessImageName(process, 0, image, ref size) ||
                !String.Equals(image.ToString(), expected, StringComparison.OrdinalIgnoreCase)) return null;
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) return null; // TOKEN_QUERY
            try {
                uint session, elevated;
                int needed;
                if (!GetTokenInformation(token, 12, out session, 4, out needed) || // TokenSessionId
                    !GetTokenInformation(token, 20, out elevated, 4, out needed) || // TokenElevation
                    session == 0 || elevated != 0) return null;
                using (var self = Process.GetCurrentProcess()) {
                    if (session != self.SessionId) return null;
                }
                using (var identity = new WindowsIdentity(token)) {
                    var sid = identity.User;
                    if (sid == null || shell != GetShellWindow() ||
                        GetWindowThreadProcessId(shell, out confirmed) == 0 || confirmed != pid) return null;
                    return new DesktopOwner { Sid = sid.Value, Session = session };
                }
            } finally { CloseHandle(token); }
        } finally { CloseHandle(process); }
    }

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

    public static uint[] ReadStartupStatus() {
        var manager = OpenSCManager(null, null, 1); // SC_MANAGER_CONNECT
        if (manager == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var service = OpenService(manager, "Roost", 4); // SERVICE_QUERY_STATUS
            if (service == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            try {
                ServiceStatus status;
                if (!QueryServiceStatus(service, out status)) throw new Win32Exception(Marshal.GetLastWin32Error());
                return new uint[] { status.State, status.ExitCode, status.SpecificCode };
            } finally { CloseServiceHandle(service); }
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

function Open-RoostInstalledAppsRoot([bool] $Writable) {
    $machine = [Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine', 'Registry64')
    try { return $machine.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', $Writable) }
    finally { $machine.Dispose() }
}

function Assert-RoostUninstallCache([string] $Directory, [string] $Executable) {
    $sddl = Get-RoostDirectorySddl UninstallCache
    Assert-RoostDirectoryAcl $Directory $sddl
    Assert-RoostPath $Executable $false
    $sections = [Security.AccessControl.AccessControlSections]'Access, Owner'
    $acl = [IO.File]::GetAccessControl($Executable, $sections)
    Assert-RoostAcl $Executable $acl ([Security.AccessControl.RawSecurityDescriptor]::new($sddl)) -Inherited -Directory $false
}

function Get-RoostCachedExecutablePattern($Layout) {
    return [regex]::Escape([IO.Path]::GetDirectoryName($Layout.Code) + '\') + 'Roost Uninstall-[0-9a-f]{32}\\RoostUninstall\.exe'
}

function Register-RoostInstalledApps($Layout, [string] $Source) {
    Assert-RoostPath $Source $false
    $root = Open-RoostInstalledAppsRoot $true
    try {
        $existing = $root.OpenSubKey('RoostService')
        if ($existing) { $existing.Dispose(); throw 'A Roost Service Installed Apps entry already exists.' }
        # Do not reuse a path scheduled for deletion by an earlier uninstall.
        # This must be reachable before UAC; the data root is not accessible
        # to ordinary users and is deliberately left that way.
        $directory = [IO.Path]::Combine([IO.Path]::GetDirectoryName($Layout.Code), 'Roost Uninstall-' + [Guid]::NewGuid().ToString('N'))
        $executable = [IO.Path]::Combine($directory, 'RoostUninstall.exe')
        $created = $false
        $key = $null
        try {
            New-RoostDirectory $directory (Get-RoostDirectorySddl UninstallCache) $false
            $created = $true
            Copy-RoostFile $Source $executable
            Assert-RoostUninstallCache $directory $executable
            $key = $root.CreateSubKey('RoostService')
            $command = '"{0}" --uninstall' -f $executable
            $key.SetValue('UninstallString', $command, 'String')
            $key.SetValue('InstallLocation', $Layout.Code, 'String')
            $key.SetValue('Publisher', 'Everyone Software', 'String')
            $key.SetValue('NoModify', 1, 'DWord')
            $key.SetValue('NoRepair', 1, 'DWord')
            $key.SetValue('DisplayName', 'Roost Service', 'String')
            if ($key.GetValue('UninstallString') -cne $command -or $key.GetValue('DisplayName') -cne 'Roost Service') {
                throw 'Windows did not persist the Roost Service Installed Apps entry.'
            }
        } catch {
            if ($key) { $key.Dispose(); $key = $null; $root.DeleteSubKey('RoostService', $false) }
            if ($created) {
                [IO.File]::Delete($executable)
                [IO.Directory]::Delete($directory)
            }
            throw
        } finally { if ($key) { $key.Dispose() } }
    } finally { $root.Dispose() }
}

function Start-RoostUninstallCacheCleanup([string] $Directory, [string] $Executable) {
    # The native image may still be mapped by both the elevated and the
    # original launcher. Release them before trying to remove their cache.
    # This worker has just one target, no user-supplied script, and no recursion.
    if ([IO.Path]::GetDirectoryName($Executable) -cne $Directory -or
        [IO.Path]::GetFileName($Executable) -cne 'RoostUninstall.exe') { throw 'Unexpected uninstall cache target.' }
    $target = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Executable))
    $cleanup = @'
$ErrorActionPreference = 'Stop'
$path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__TARGET__'))
$dir = [IO.Path]::GetDirectoryName($path)
$clock = [Diagnostics.Stopwatch]::StartNew()
do {
    try { $attrs = [IO.File]::GetAttributes($dir) }
    catch [IO.DirectoryNotFoundException], [IO.FileNotFoundException] { exit 0 }
    if (($attrs -band 0x450) -ne 0x10) { exit 1 }
    try {
        try { $attrs = [IO.File]::GetAttributes($path) }
        catch [IO.FileNotFoundException] { $attrs = 0 }
        if ($attrs -band 0x450) { exit 1 }
        [IO.File]::Delete($path)
        [IO.Directory]::Delete($dir)
        exit 0
    } catch [IO.DirectoryNotFoundException] { exit 0 }
    catch [IO.IOException], [UnauthorizedAccessException] { [Threading.Thread]::Sleep(150) }
    catch { exit 1 }
} while ($clock.Elapsed.TotalSeconds -lt 20)
exit 1
'@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($cleanup.Replace('__TARGET__', $target)))
    Initialize-RoostNative
    [RoostInstallerNative]::StartCacheCleanup($encoded)
}

function Remove-RoostUninstallCache([string] $Directory, [string] $Executable) {
    try {
        [IO.File]::Delete($Executable)
        [IO.Directory]::Delete($Directory)
    } catch [IO.IOException], [UnauthorizedAccessException] {
        Start-RoostUninstallCacheCleanup $Directory $Executable
    }
}

function Remove-RoostInstalledApps($Layout, [string] $Sid) {
    $root = Open-RoostInstalledAppsRoot $true
    try {
        $key = $root.OpenSubKey('RoostService')
        if (-not $key) { return }
        try {
            $match = [regex]::Match([string]$key.GetValue('UninstallString'), ('\A"(' + (Get-RoostCachedExecutablePattern $Layout) + ')" --uninstall\z'))
            if (-not $match.Success -or $key.GetValue('InstallLocation') -cne $Layout.Code -or
                $key.GetValue('DisplayName') -cne 'Roost Service' -or $key.GetValue('Publisher') -cne 'Everyone Software') {
                throw 'The Installed Apps entry named Roost Service does not belong to this installation.'
            }
        } finally { $key.Dispose() }
        $executable = $match.Groups[1].Value
        $directory = [IO.Path]::GetDirectoryName($executable)
        Assert-RoostDirectoryAcl $Layout.State (Get-RoostDirectorySddl State $Sid)
        Assert-RoostUninstallCache $directory $executable
        # Keep the command fully usable until service removal is committed.
        $root.DeleteSubKey('RoostService', $false)
        Remove-RoostUninstallCache $directory $executable
    } finally { $root.Dispose() }
}

function Assert-RoostServiceRegistration($Registration, [string] $Image) {
    if ($null -eq $Registration -or $Registration.Image -cne $Image -or
        $Registration.Account -ine 'NT SERVICE\Roost' -or $Registration.Type -ne 0x10) {
        throw 'The SCM registration named Roost is not this distribution. No existing service will be replaced or removed.'
    }
}

function Get-RoostStartingStatus {
    $values = [RoostInstallerNative]::ReadStartupStatus()
    return @{ State = $values[0]; ExitCode = $values[1]; SpecificCode = $values[2] }
}

function Wait-RoostServiceRunning {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $status = Get-RoostStartingStatus
        if ($status.State -eq 4) { return } # SERVICE_RUNNING
        # On failed startup the host can shut down the child in STOP_PENDING
        # before SCM publishes the final exit code with SERVICE_STOPPED.
        if ($status.State -notin @(2, 3) -or $clock.Elapsed.TotalSeconds -ge 45) {
            [Console]::Error.WriteLine(('ROOST_START_STATUS:{0}:{1}:{2}' -f $status.State, $status.ExitCode, $status.SpecificCode))
            throw ('Roost startup did not reach Running (SCM state {0}, Win32 exit {1}, service exit {2}).' -f
                $status.State, $status.ExitCode, $status.SpecificCode)
        }
        Start-Sleep -Milliseconds 200
    } while ($true)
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

function Get-RoostExplorerDesktop {
    Initialize-RoostNative
    return [RoostInstallerNative]::ReadExplorerDesktop()
}

function Resolve-RoostDesktopOwner([bool] $UseExplorer) {
    if ($UseExplorer) {
        $desktop = Get-RoostExplorerDesktop
        if (-not $desktop) { throw 'Could not identify one unprivileged Explorer desktop in this Windows session.' }
        Assert-RoostDesktopSid $desktop.Sid
        Assert-RoostLimitedTasks $desktop.Sid
        return $desktop
    }
    # The advanced script is quiet by default. The native setup can only take
    # this path if its already-elevated operator explicitly selects it. It
    # registers tasks but never runs the tray on this headless install path.
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $sid = $identity.User.Value } finally { $identity.Dispose() }
    Assert-RoostDesktopSid $sid
    return @{ Sid = $sid; Session = 0 }
}

function Assert-RoostLimitedTasks([string] $Sid) {
    # Task Scheduler ignores LeastPrivilege with UAC off or for built-in Administrator.
    $enabled = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System')
    try {
        if ($null -eq $enabled -or $enabled.GetValue('EnableLUA', 1) -ne 1 -or $Sid -match '^S-1-5-21-.*-500$') {
            throw 'Roost requires UAC and an account that supports limited scheduled tasks.'
        }
    } finally { if ($enabled) { $enabled.Dispose() } }
}

function Get-RoostTrayTaskName([bool] $Open) {
    if ($Open) { return 'Roost Open Dashboard' }
    return 'Roost Tray'
}

function New-RoostTrayTaskXml($Layout, [bool] $Open) {
    $sid = $Layout.DesktopOwnerSid
    Assert-RoostDesktopSid $sid
    $name = Get-RoostTrayTaskName $Open
    $trigger = if (-not $Open) { "<Triggers><LogonTrigger><UserId>$sid</UserId></LogonTrigger></Triggers>" } else { '' }
    $arguments = if ($Open) { '<Arguments>--open</Arguments>' } else { '' }
    $exe = [Security.SecurityElement]::Escape($Layout.Tray)
    $working = [Security.SecurityElement]::Escape($Layout.Code)
    # Task Scheduler recognizes expansions inside Exec fields, even when no
    # argument is being passed to RunEx. Do not register a path with one.
    if ($exe -match '\$\(' -or $working -match '\$\(' -or $exe.Contains('%') -or $working.Contains('%')) {
        throw 'Roost tray requires a literal executable path without expansion markers.'
    }
    return @"
<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task" version="1.2">
  <RegistrationInfo><Description>Roost Service desktop companion</Description><URI>\$name</URI></RegistrationInfo>
  $trigger
  <Principals><Principal id="DesktopOwner"><UserId>$sid</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>
  <Actions Context="DesktopOwner"><Exec><Command>$exe</Command>$arguments<WorkingDirectory>$working</WorkingDirectory></Exec></Actions>
</Task>
"@
}

function Get-RoostTaskFolder {
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    return $scheduler.GetFolder('\')
}

function Get-RoostTrayTask($Folder, [bool] $Open) {
    try { return $Folder.GetTask((Get-RoostTrayTaskName $Open)) }
    catch { if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw } } # ERROR_FILE_NOT_FOUND
}

function ConvertTo-RoostTaskSid([string] $Identity) {
    # Readback can normalize the SID into a DOMAIN\name, or vice versa.
    if ($Identity -cmatch '^S-1-') { return [Security.Principal.SecurityIdentifier]::new($Identity).Value }
    return [Security.Principal.NTAccount]::new($Identity).Translate([Security.Principal.SecurityIdentifier]).Value
}

function Assert-RoostTrayTask($Task, $Layout, [bool] $Open) {
    $sddl = [Security.AccessControl.RawSecurityDescriptor]::new($Task.GetSecurityDescriptor(5)) # OWNER|DACL
    $trusted = @('S-1-5-18', 'S-1-5-32-544')
    if ($sddl.Owner.Value -notin $trusted -or $null -eq $sddl.DiscretionaryAcl -or $sddl.DiscretionaryAcl.Count -eq 0) {
        throw 'Refusing unexpected owner or ACL on a Roost tray task.'
    }
    foreach ($ace in $sddl.DiscretionaryAcl) {
        if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.AceType -ne 'AccessAllowed' -or $ace.SecurityIdentifier.Value -notin $trusted) {
            throw 'Refusing unexpected owner or ACL on a Roost tray task.'
        }
    }
    $spec = ([xml]$Task.Xml).DocumentElement
    $exec = $spec.Actions.Exec
    $principal = $spec.Principals.Principal
    $expectedArgs = if ($Open) { '--open' } else { '' }
    if ($spec.RegistrationInfo.Description -cne 'Roost Service desktop companion' -or
        $spec.RegistrationInfo.URI -cne ('\' + (Get-RoostTrayTaskName $Open)) -or
        $spec.Principals.SelectNodes('*').Count -ne 1 -or $principal.LogonType -cne 'InteractiveToken' -or
        [string]$principal.RunLevel -cnotin @('', 'LeastPrivilege') -or
        (ConvertTo-RoostTaskSid $principal.UserId) -cne $Layout.DesktopOwnerSid -or
        $spec.Actions.SelectNodes('*').Count -ne 1 -or $exec.Command -cne $Layout.Tray -or
        [string]$exec.Arguments -cne $expectedArgs -or $exec.WorkingDirectory -cne $Layout.Code -or
        $spec.Settings.MultipleInstancesPolicy -cne 'Parallel' -or $spec.Settings.ExecutionTimeLimit -cne 'PT0S' -or
        ($Open -and $spec.Triggers -and $spec.Triggers.SelectNodes('*').Count -ne 0) -or
        (-not $Open -and (-not $spec.Triggers -or $spec.Triggers.SelectNodes('*').Count -ne 1 -or
            $spec.Triggers.LogonTrigger.Enabled -ceq 'false' -or
            (ConvertTo-RoostTaskSid $spec.Triggers.LogonTrigger.UserId) -cne $Layout.DesktopOwnerSid))) {
        throw 'The scheduled task does not belong to this Roost installation.'
    }
}

function Remove-RoostTrayTasks($Folder, $Layout, [bool[]] $Modes) {
    $owned = @(foreach ($open in $Modes) {
        $task = Get-RoostTrayTask $Folder $open
        if ($task) {
            Assert-RoostTrayTask $task $Layout $open
            @{ Task = $task; Open = $open }
        }
    })
    # Disable both before stopping, so neither a simultaneous logon nor the
    # finish screen can start another instance during removal.
    foreach ($entry in $owned) { $entry.Task.Enabled = $false }
    foreach ($entry in $owned) {
        try { $entry.Task.Stop(0) }
        catch { if ($_.Exception.GetBaseException().HResult -ne -2147216629) { throw } } # SCHED_E_TASK_NOT_RUNNING
        for ($i = 0; $i -lt 20 -and $entry.Task.GetInstances(0).Count -ne 0; $i++) { Start-Sleep -Milliseconds 250 }
        if ($entry.Task.GetInstances(0).Count -ne 0) { throw 'The Roost tray did not stop; retry uninstallation.' }
        $Folder.DeleteTask((Get-RoostTrayTaskName $entry.Open), 0)
        if (Get-RoostTrayTask $Folder $entry.Open) { throw 'The Roost tray task was not removed.' }
    }
}

function Invoke-RoostTrayTask($Layout, $Desktop, [bool] $Open) {
    if ($Desktop.Session -eq 0) { return }
    $current = Get-RoostExplorerDesktop
    if (-not $current -or $current.Session -ne $Desktop.Session -or $current.Sid -cne $Desktop.Sid) {
        throw 'The selected Explorer desktop is no longer available.'
    }
    Assert-RoostLimitedTasks $Desktop.Sid
    $task = Get-RoostTrayTask (Get-RoostTaskFolder) $Open
    Assert-RoostTrayTask $task $Layout $Open
    if (-not $task.Enabled) { throw 'The Roost tray task is disabled.' }
    # TASK_RUN_USE_SESSION_ID | TASK_RUN_USER_SID: do not run as the caller,
    # or as whichever user happens to occupy a reused session ID.
    [void]$task.RunEx($null, 12, [int]$Desktop.Session, $Desktop.Sid)
}

function Show-RoostFinish($Layout, $Desktop) {
    Add-Type -AssemblyName 'System.Windows.Forms, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089'
    $form = [Windows.Forms.Form]::new()
    try {
        $form.Text = 'Roost Service Setup'
        $form.StartPosition = 'CenterScreen'
        $form.FormBorderStyle = 'FixedDialog'
        $form.AutoSize = $true
        $form.AutoSizeMode = 'GrowAndShrink'
        $form.MaximizeBox = $false
        $form.MinimizeBox = $false
        $form.TopMost = $true
        $layoutPanel = [Windows.Forms.FlowLayoutPanel]::new()
        $layoutPanel.AutoSize = $true
        $layoutPanel.FlowDirection = 'TopDown'
        $layoutPanel.Padding = [Windows.Forms.Padding]::new(16)
        $label = [Windows.Forms.Label]::new()
        $label.AutoSize = $true
        $label.Text = 'Roost is installed. Open the dashboard now, or use the Roost tray icon later.'
        $buttons = [Windows.Forms.FlowLayoutPanel]::new()
        $buttons.AutoSize = $true
        $open = [Windows.Forms.Button]::new()
        $open.AutoSize = $true
        $open.Text = 'Open Roost'
        $open.DialogResult = 'Yes'
        $close = [Windows.Forms.Button]::new()
        $close.AutoSize = $true
        $close.Text = 'Close'
        $close.DialogResult = 'Cancel'
        $buttons.Controls.Add($open)
        $buttons.Controls.Add($close)
        $layoutPanel.Controls.Add($label)
        $layoutPanel.Controls.Add($buttons)
        $form.Controls.Add($layoutPanel)
        $form.AcceptButton = $close
        $form.CancelButton = $close
        $form.ActiveControl = $close
        if ($form.ShowDialog() -eq 'Yes') {
            try { Invoke-RoostTrayTask $Layout $Desktop $true }
            catch { [void][Windows.Forms.MessageBox]::Show('Could not open Roost on this desktop. Use the Roost tray icon after signing in again.', 'Roost Service Setup', 'OK', 'Warning') }
        }
    } finally { $form.Dispose() }
}

function Install-Roost($Layout, [string] $Package, [int] $Port, [bool] $PortSpecified, [string] $Snapshot, [string[]] $Origins, [bool] $OriginsSpecified, [string] $SourceExecutable) {
    if ($null -ne (Get-RoostServiceRegistration)) { throw 'Roost is already registered. This is a fresh installer, not an upgrade.' }
    foreach ($parent in @([IO.Path]::GetDirectoryName($Layout.Code), [IO.Path]::GetDirectoryName($Layout.State))) { Assert-RoostPath $parent $true }
    if ((Get-RoostAttributes $Layout.Code) -ne -1) { throw 'The fixed Roost Service program directory already exists; refusing to replace it.' }
    Assert-RoostPath $Package $true
    foreach ($file in 'RoostService.exe', 'RoostTray.exe', 'runtime\node.exe', 'backend\service.mjs', 'service-install.ps1') {
        Assert-RoostPath ([IO.Path]::Combine($Package, $file)) $false
    }
    foreach ($directory in 'runtime', 'backend') { Assert-RoostTree ([IO.Path]::Combine($Package, $directory)) }

    $sid = Get-RoostServiceSid
    $codeAcl = Get-RoostDirectorySddl Code $sid $Layout.DesktopOwnerSid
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
    Assert-RoostDesktopSid $Layout.DesktopOwnerSid
    $taskFolder = Get-RoostTaskFolder
    $taskModes = @($true, $false) # Register on-demand first; the logon task is last.
    foreach ($open in $taskModes) {
        if (Get-RoostTrayTask $taskFolder $open) { throw 'A Roost tray task name is already in use.' }
    }
    $registeredTasks = @()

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
        foreach ($file in 'RoostService.exe', 'RoostTray.exe', 'service-install.ps1') {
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
        Wait-RoostServiceRunning
        foreach ($open in $taskModes) {
            $xml = New-RoostTrayTaskXml $Layout $open
            # TASK_CREATE | TASK_DONT_ADD_PRINCIPAL_ACE, TASK_LOGON_INTERACTIVE_TOKEN.
            # No principal ACE, no credentials, no replacement of an existing task.
            [void]$taskFolder.RegisterTask((Get-RoostTrayTaskName $open), $xml, 18,
                $Layout.DesktopOwnerSid, $null, 3, 'O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)')
            $registeredTasks += $open
            $persistedTask = Get-RoostTrayTask $taskFolder $open
            Assert-RoostTrayTask $persistedTask $Layout $open
            if (-not $persistedTask.Enabled) { throw 'The Roost tray task is disabled after registration.' }
        }
        if ($SourceExecutable) { Register-RoostInstalledApps $Layout $SourceExecutable }
    } catch {
        if ($registered) {
            try {
                $removal = Start-RoostRemoval $Layout $sid $settingsCreated
                Remove-RoostTrayTasks $taskFolder $Layout $registeredTasks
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
    Write-Host 'Roost is installed and running.'
}

function Get-RoostRemovalMarker($Layout, [bool] $RemoveSettings) {
    $name = if ($RemoveSettings) { '.rollback-settings-pending' } else { '.uninstall-pending' }
    if ($Layout.DesktopOwnerSid) { $name += '-' + $Layout.DesktopOwnerSid }
    return [IO.Path]::Combine($Layout.State, $name)
}

function Get-RoostPendingRemoval($Layout) {
    $markers = @(foreach ($removeSettings in @($false, $true)) {
        $name = if ($removeSettings) { '.rollback-settings-pending' } else { '.uninstall-pending' }
        foreach ($marker in [IO.Directory]::EnumerateFileSystemEntries($Layout.State, "$name*")) {
            $leaf = [IO.Path]::GetFileName($marker)
            if ($leaf -ceq $name) { $owner = '' }
            elseif ($leaf.StartsWith($name + '-', [StringComparison]::Ordinal)) {
                $owner = $leaf.Substring($name.Length + 1)
                Assert-RoostDesktopSid $owner
            } else { throw 'Unexpected Roost removal marker name.' }
            @{ Marker = $marker; RemoveSettings = $removeSettings; DesktopOwnerSid = $owner }
        }
    })
    if ($markers.Count -gt 1) { throw 'Conflicting Roost removal markers; no files were removed.' }
    if ($markers.Count -eq 1) { return $markers[0] }
}

function Assert-RoostRemoval($Layout, [string] $Sid, $Removal) {
    if ([string]$Removal.DesktopOwnerSid -cne [string]$Layout.DesktopOwnerSid -or
        $Removal.Marker -cne (Get-RoostRemovalMarker $Layout $Removal.RemoveSettings)) { throw 'Unexpected Roost removal owner.' }
    Assert-RoostDirectoryAcl $Layout.State (Get-RoostDirectorySddl State $Sid)
    Assert-RoostDirectoryAcl $Removal.Marker (Get-RoostDirectorySddl Removal $Sid)
    if ([IO.Directory]::GetFileSystemEntries($Removal.Marker).Length -ne 0) { throw 'Unexpected contents in the Roost uninstall marker.' }
}

function Start-RoostRemoval($Layout, [string] $Sid, [bool] $RemoveSettings) {
    Assert-RoostServiceRegistration (Get-RoostServiceRegistration) $Layout.Image
    Assert-RoostCodeTree $Layout.Code (Get-RoostDirectorySddl Code $Sid $Layout.DesktopOwnerSid)
    Assert-RoostDirectoryAcl $Layout.State (Get-RoostDirectorySddl State $Sid)
    if (Get-RoostPendingRemoval $Layout) { throw 'Roost removal was already recorded.' }
    $marker = Get-RoostRemovalMarker $Layout $RemoveSettings
    Initialize-RoostNative
    New-RoostDirectory $marker (Get-RoostDirectorySddl Removal $Sid) $false
    $removal = @{ Marker = $marker; RemoveSettings = $RemoveSettings; DesktopOwnerSid = $Layout.DesktopOwnerSid }
    Assert-RoostRemoval $Layout $Sid $removal
    return $removal
}

function Complete-RoostRemoval($Layout, [string] $Sid, $Removal) {
    Assert-RoostRemoval $Layout $Sid $Removal
    if ($null -ne (Get-RoostServiceRegistration)) { throw 'Roost is still registered; no program files were removed.' }
    $codeExists = (Get-RoostAttributes $Layout.Code) -ne -1
    if ($codeExists) { Assert-RoostCodeTree $Layout.Code (Get-RoostDirectorySddl Code $Sid $Layout.DesktopOwnerSid) }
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
        Remove-RoostInstalledApps $Layout $sid
        Write-Host 'Roost is not installed. Data was retained.'
        return
    }

    if ($null -ne $registration) {
        # Legacy packages have the exact unsuffixed ImagePath and no tray tasks.
        if ($registration.Image -cmatch ('\A' + [regex]::Escape($fixed.Image) + ' --desktop-owner-sid (S-[0-9-]+)\z')) {
            $Layout = Get-RoostLayout $Matches[1]
        }
        Assert-RoostServiceRegistration $registration $Layout.Image
        if (-not $codeExists) { throw 'Roost program directory is missing; refusing to remove the registration.' }
        Assert-RoostCodeTree $Layout.Code (Get-RoostDirectorySddl Code $sid $Layout.DesktopOwnerSid)
        if (-not $removal) { $removal = Start-RoostRemoval $Layout $sid $false }
        Assert-RoostRemoval $Layout $sid $removal
        if ($Layout.DesktopOwnerSid) { Remove-RoostTrayTasks (Get-RoostTaskFolder) $Layout @($false, $true) }
        Remove-RoostService $Layout.Image
    } elseif ($removal.DesktopOwnerSid) {
        $Layout = Get-RoostLayout $removal.DesktopOwnerSid
    }
    Complete-RoostRemoval $Layout $sid $removal
    Remove-RoostInstalledApps $Layout $sid
    Write-Host 'Roost service and program files were removed. The household database was retained.'
}

function Enter-RoostOperation($Layout) {
    # Program Files stays present throughout setup and is shared across desktop
    # sessions. Create a new, exclusive handle; the kernel removes it on exit.
    $parent = [IO.Path]::GetDirectoryName($Layout.Code)
    Assert-RoostPath $parent $true
    $path = [IO.Path]::Combine($parent, '.roost-service-setup.lock')
    try {
        return [IO.FileStream]::new($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite,
            [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
    }
    catch [IO.IOException], [UnauthorizedAccessException] {
        throw 'Another Roost Setup operation may be running, or the setup lock could not be opened. Close other Roost installers and retry.'
    }
}

function Confirm-RoostSetupExecutable($Layout, [string] $SetupExecutable, [bool] $Uninstall) {
    if ($SetupExecutable -and $SetupExecutable -match ('\A' + (Get-RoostCachedExecutablePattern $layout) + '\z')) {
        $root = Open-RoostInstalledAppsRoot $false
        try {
            $entry = $root.OpenSubKey('RoostService')
            try {
                if (-not $Uninstall -or -not $entry -or $entry.GetValue('UninstallString') -cne ('"{0}" --uninstall' -f $SetupExecutable)) {
                    throw 'This cached Setup executable is not the active Roost uninstaller.'
                }
            } finally { if ($entry) { $entry.Dispose() } }
        } finally { $root.Dispose() }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    Assert-RoostAdministrator
    $layout = Get-RoostLayout
    $operation = Enter-RoostOperation $layout
    try {
        Confirm-RoostSetupExecutable $layout $SetupExecutable ([bool]$Uninstall)
        if ($Uninstall) { Uninstall-Roost $layout; return }
        if ($ShowFinish -and -not $UseExplorerDesktop) { throw 'The finish screen requires the Explorer desktop.' }
        $desktop = Resolve-RoostDesktopOwner ([bool]$UseExplorerDesktop)
        $layout = Get-RoostLayout $desktop.Sid
        Install-Roost $layout $PSScriptRoot $Port ($PSBoundParameters.ContainsKey('Port')) $Snapshot $Origins ($PSBoundParameters.ContainsKey('Origins')) $SetupExecutable
    } finally { $operation.Dispose() }
    try { Invoke-RoostTrayTask $layout $desktop $false }
    catch { Write-Host 'Roost tray will start at the next sign-in.' }
    if ($ShowFinish) {
        try { Show-RoostFinish $layout $desktop }
        catch { Write-Host 'Roost finish screen was unavailable.' }
    }
}
