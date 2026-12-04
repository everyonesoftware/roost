import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, statfsSync, type Stats } from 'node:fs';
import { dirname, join, parse, resolve, sep } from 'node:path';

const sidecars = ['-journal', '-wal', '-shm'];

function validateWindowsPath(path: string): void {
  const drive = /^[a-z]:[\\/]/i.exec(path);
  const tail = drive ? path.slice(drive[0].length) : path;
  if ((!drive && /^[\\/]/.test(path)) || /[\u0000-\u001f<>:"|*]/.test(tail)) {
    throw new Error('database path must be an ordinary local Windows filesystem path');
  }
  for (const part of tail.split(/[\\/]/)) {
    if (part === '.' || part === '..') continue;
    const stem = part.split('.', 1)[0].trimEnd();
    if (/[ .]$/.test(part) || /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])$/i.test(stem)) {
      throw new Error('database path must not contain aliases or Windows device names');
    }
  }
}

// Fail closed on unknown types, including network and FUSE mounts.
const localLinuxFilesystems = new Set([
  0xef53, // ext2/3/4
  0x58465342, // XFS
  0x9123683e, // Btrfs
  0x01021994, // tmpfs
  0x794c7630, // OverlayFS
  0x2fc12fc1, // ZFS
  0xf2f52010, // F2FS
  0x24051905, // UBIFS
  0x858458f6, // ramfs
]);

function requireLocalLinux(path: string): void {
  if (!localLinuxFilesystems.has(statfsSync(path).type >>> 0)) {
    throw new Error(`database path is not on a supported local filesystem (${path})`);
  }
}

function requirePrivateLinux(path: string, stat: Stats): void {
  if (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(`database storage must be private and owned by the current user (${path})`);
  }
}

function verifyLinuxFile(path: string, stat: Stats): void {
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(`database files must be regular files without links (${path})`);
  }
  requireLocalLinux(path);
  requirePrivateLinux(path, stat);
}

function prepareLinux(db: string, dir: string): void {
  const root = parse(dir).root;
  requireLocalLinux(root);
  let ancestor = root;
  for (const part of dirname(dir).slice(root.length).split(sep).filter(Boolean)) {
    ancestor = join(ancestor, part);
    if (!lstatSync(ancestor).isDirectory()) {
      throw new Error(`database parent must be a directory, not a link (${ancestor})`);
    }
    requireLocalLinux(ancestor);
  }
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`database directory must not be a link (${dir})`);
  requireLocalLinux(dir);
  requirePrivateLinux(dir, stat);

  const main = lstatSync(db, { throwIfNoEntry: false });
  if (main) verifyLinuxFile(db, main);
  for (const suffix of sidecars) {
    const path = db + suffix;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat) verifyLinuxFile(path, stat);
  }
  if (!main) {
    closeSync(openSync(db, 'wx', 0o600));
    verifyLinuxFile(db, lstatSync(db));
  }
}

// Supply a protected descriptor atomically to CreateDirectoryW, which never
// creates ancestors. The Windows PowerShell/.NET Framework script is fixed;
// the operator's database path is passed separately as environment data.
const windowsScript = String.raw`
$ErrorActionPreference = 'Stop'
trap { [Console]::WriteLine('Roost storage: ' + $_.Exception.Message); exit 1 }
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class RoostStorageNative {
    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes {
        public int Length;
        public IntPtr Descriptor;
        public int Inherit;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateDirectoryW(string path, ref SecurityAttributes security);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint QueryDosDeviceW(string drive, StringBuilder target, int capacity);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint GetLongPathNameW(string path, StringBuilder target, int capacity);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
    [DllImport("kernel32.dll")]
    private static extern uint GetFileType(SafeFileHandle handle);

    public static string DriveTarget(string drive) {
        var target = new StringBuilder(4096);
        if (QueryDosDeviceW(drive, target, target.Capacity) == 0)
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return target.ToString();
    }

    public static void VerifyLongName(string path) {
        var target = new StringBuilder(260);
        uint length = GetLongPathNameW(path, target, target.Capacity);
        if (length == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (length >= target.Capacity || !String.Equals(path, target.ToString(), StringComparison.OrdinalIgnoreCase))
            throw new System.IO.IOException("database path must not use a short name: " + path);
    }

    public static void CreatePrivateDirectory(string path, byte[] descriptor) {
        var pin = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
        try {
            var security = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)),
                Descriptor = pin.AddrOfPinnedObject() };
            if (!CreateDirectoryW(path, ref security)) {
                int error = Marshal.GetLastWin32Error();
                if (error != 183) throw new Win32Exception(error); // already exists: verify below
            }
        } finally { pin.Free(); }
    }

    public static void VerifyDiskFile(string path) {
        // READ_ATTRIBUTES, share read/write/delete, OPEN_EXISTING, OPEN_REPARSE_POINT
        using (var file = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
            if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            FileInfo info;
            if (!GetFileInformationByHandle(file, out info))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            // Disk file, one link, no Directory / Device / ReparsePoint.
            if (GetFileType(file) != 1 || info.Links != 1 || (info.Attributes & 0x450) != 0)
                throw new System.IO.IOException("database files must be regular files without links: " + path);
        }
        VerifyLongName(path);
    }
}
'@

function Get-Attributes([string] $path) {
    try { [int][IO.File]::GetAttributes($path) }
    catch [IO.FileNotFoundException] { -1 }
}

function Check-Directory([string] $path) {
    $attributes = Get-Attributes $path
    if ($attributes -eq -1 -or ($attributes -band 0x450) -ne 0x10) {
        throw "database directory must be a directory without reparse points: $path"
    }
    [RoostStorageNative]::VerifyLongName($path)
}

function Check-ACL([string] $path, [bool] $directory) {
    $sections = [System.Security.AccessControl.AccessControlSections]'Access, Owner'
    if ($directory) { $acl = [IO.Directory]::GetAccessControl($path, $sections) }
    else { $acl = [IO.File]::GetAccessControl($path, $sections) }
    $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    # DACL must be present (not NULL); only the directory DACL may be protected.
    if (-not $raw.Owner -or $trusted -notcontains $raw.Owner.Value -or
        ($directory -and $raw.Owner.Value -ne $sid) -or
        ($raw.ControlFlags -band 0x1004) -ne $(if ($directory) { 0x1004 } else { 4 }) -or
        $null -eq $raw.DiscretionaryAcl) {
        throw "database storage has an unexpected owner or DACL: $path"
    }
    $expectedFlags = $(if ($directory) { 3 } else { 16 }) # OI|CI for directories, inherited for files
    $seen = @{}
    foreach ($ace in $raw.DiscretionaryAcl) {
        if ($ace.AceType -ne 0 -or $ace.AceFlags -ne $expectedFlags -or
            $ace.AccessMask -ne 0x1f01ff -or $trusted -notcontains $ace.SecurityIdentifier.Value) {
            throw "database storage access must be restricted to the current user, SYSTEM and Administrators: $path"
        }
        $seen[$ace.SecurityIdentifier.Value] = $true
    }
    foreach ($principal in $trusted) {
        if (-not $seen.ContainsKey($principal)) { throw "database storage is missing expected access rules: $path" }
    }
}

$db = $env:ROOST_DB_PATH
$dir = [IO.Path]::GetDirectoryName($db)
$root = [IO.Path]::GetPathRoot($dir)
$drive = [IO.DriveInfo]::new($root)
if ([RoostStorageNative]::DriveTarget($root.Substring(0, 2)) -notmatch '^\\Device\\HarddiskVolume[0-9]+$' -or
    $drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') {
    throw 'database path requires a local fixed NTFS drive (not mapped or substituted)'
}
$ancestors = [System.Collections.Generic.Stack[string]]::new()
for ($parent = [IO.Path]::GetDirectoryName($dir); $parent; $parent = [IO.Path]::GetDirectoryName($parent)) {
    $ancestors.Push($parent)
}
while ($ancestors.Count) { Check-Directory $ancestors.Pop() }

$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($sid, 'S-1-5-18', 'S-1-5-32-544')
$sddl = "O:" + $sid + "D:P(A;OICI;FA;;;" + $sid + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
$descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($sddl)
$binary = [byte[]]::new($descriptor.BinaryLength)
$descriptor.GetBinaryForm($binary, 0)
[RoostStorageNative]::CreatePrivateDirectory($dir, $binary)
Check-Directory $dir
Check-ACL $dir $true

$missingMain = $false
foreach ($suffix in @('', '-journal', '-wal', '-shm')) {
    $path = $db + $suffix
    $attributes = Get-Attributes $path
    if ($attributes -eq -1) {
        if ($suffix -eq '') { $missingMain = $true }
        continue
    }
    if (($attributes -band 0x450) -ne 0) { throw "database files must be regular files without links: $path" }
    [RoostStorageNative]::VerifyDiskFile($path)
    Check-ACL $path $false
}
if ($missingMain) {
    [IO.File]::Open($db, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None).Dispose()
    [RoostStorageNative]::VerifyDiskFile($db)
    Check-ACL $db $false
}
`;

function prepareWindows(db: string): void {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error('cannot verify Windows database storage without SystemRoot');
  try {
    execFileSync(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsScript, 'utf16le').toString('base64')],
      { env: { ...process.env, ROOST_DB_PATH: db }, timeout: 30_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: Buffer };
    const message = failure.stdout?.toString().match(/^Roost storage: (.+)$/m)?.[1].trim();
    throw new Error(`could not verify private Windows database storage: ${message || failure.code || 'ACL or file validation failed'}`);
  }
}

/** Prepare the exact path to pass to DatabaseSync. The parent is operator-trusted;
 * path checks cannot protect against its concurrent replacement. */
export function prepareDatabase(path: string): string {
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    throw new Error('private database storage is supported only on Windows and Linux');
  }
  const windows = process.platform === 'win32';
  if (!path || /[?\0\uD800-\uDFFF]/u.test(path) || /^file:/i.test(path) || path === ':memory:' ||
    (windows ? /(?:^|[\\/])\.{1,2}$|[\\/]$/ : /(?:^|\/)\.{1,2}$|\/$/).test(path)) {
    throw new Error('database path must be an unambiguous filesystem filename (no SQLite URI, ? or NUL)');
  }
  if (windows) validateWindowsPath(path);
  const db = resolve(path);
  const dir = dirname(db);
  if (dir === parse(db).root) throw new Error('database path must be inside a private child directory');
  if (windows) {
    validateWindowsPath(db);
    // Windows PowerShell's .NET Framework APIs must agree on the Win32 paths.
    if (db.length + '-journal'.length >= 260 || dir.length >= 248) throw new Error('Windows database path is too long');
    prepareWindows(db);
  } else {
    prepareLinux(db, dir);
  }
  return db;
}
