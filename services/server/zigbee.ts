import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const zigbeeCoordinatorsPath = '/api/v1/settings/zigbee/coordinators';
export const zigbeeTestPath = '/api/v1/settings/zigbee/test-connection';
const model = 'Nortek HUSBZB-1';
const maxCoordinators = 32;
const zigbeeInstance = /^USB\\VID_10C4&PID_8A2A&MI_01\\[^\\]+$/i;
const comPort = /^COM[1-9][0-9]{0,4}$/;
export type ZigbeeTarget = {port: string; instanceId: string};
export type ZigbeeTestOutcome = 'responded' | 'port_unavailable' | 'no_response' | 'changed';
export type ZigbeeTest = (target: ZigbeeTarget) => Promise<ZigbeeTestOutcome>;
export type ZigbeeDiscovery = () => Promise<{
  supported: boolean;
  coordinators: {model: typeof model; port: string | null; instanceId?: string}[];
}>;

// The CP210x dual-radio stick uses interface 1 for Zigbee and interface 0
// for Z-Wave. Windows may enumerate the interface even without a COM driver.
export const zigbeeWindowsSupport = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Import-Module (Join-Path $PSHOME 'Modules\PnpDevice\PnpDevice.psd1')
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

public static class RoostSerialInventory {
  private const uint NoSuchDevNode = 0x0D, NoSuchRegistryKey = 0x2E;
  private const uint CurrentDevice = 0, KeyRead = 0x20019, OpenExisting = 1, HardwareKey = 0;
  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint CM_Locate_DevNodeW(out uint node, string instance, uint flags);
  [DllImport("cfgmgr32.dll", ExactSpelling = true)]
  private static extern uint CM_Open_DevNode_Key(uint node, uint access, uint profile, uint disposition, out IntPtr key, uint flags);
  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint CM_Get_Device_Interface_List_SizeW(out uint chars, ref Guid kind, string instance, uint flags);
  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern uint CM_Get_Device_Interface_ListW(ref Guid kind, string instance, IntPtr buffer, uint chars, uint flags);

  [StructLayout(LayoutKind.Sequential)]
  private struct Dcb {
    public uint length, baud, flags;
    public ushort reserved, xonLimit, xoffLimit;
    public byte dataBits, parity, stopBits, xon, xoff, error, eof, evt;
    public ushort reserved1;
  }
  [StructLayout(LayoutKind.Sequential)]
  private struct Timeouts {
    public uint readInterval, readMultiplier, readConstant, writeMultiplier, writeConstant;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", ExactSpelling = true)]
  private static extern bool GetCommState(SafeFileHandle handle, ref Dcb dcb);
  [DllImport("kernel32.dll", ExactSpelling = true)]
  private static extern bool SetCommState(SafeFileHandle handle, ref Dcb dcb);
  [DllImport("kernel32.dll", ExactSpelling = true)]
  private static extern bool SetCommTimeouts(SafeFileHandle handle, ref Timeouts timeouts);
  [DllImport("kernel32.dll", ExactSpelling = true)]
  private static extern bool PurgeComm(SafeFileHandle handle, uint flags);
  [DllImport("kernel32.dll", ExactSpelling = true)]
  private static extern bool WriteFile(SafeFileHandle handle, byte[] data, uint count, out uint written, IntPtr overlapped);
  [DllImport("kernel32.dll", ExactSpelling = true)]
  private static extern bool ReadFile(SafeFileHandle handle, out byte data, uint count, out uint read, IntPtr overlapped);

  public static string ReadPortName(string instance) {
    uint node;
    uint status = CM_Locate_DevNodeW(out node, instance, CurrentDevice);
    if (status == NoSuchDevNode) return null;
    if (status != 0) throw new InvalidOperationException("Could not locate the USB device");
    IntPtr handle;
    status = CM_Open_DevNode_Key(node, KeyRead, 0, OpenExisting, out handle, HardwareKey);
    if (status == NoSuchRegistryKey || status == NoSuchDevNode) return null;
    if (status != 0) throw new InvalidOperationException("Could not read the USB device hardware key");
    using (var safeHandle = new SafeRegistryHandle(handle, true))
    using (var key = RegistryKey.FromHandle(safeHandle)) {
      return key.GetValue("PortName", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
    }
  }

  public static string ResolveComInterface(string instance) {
    var kind = new Guid("86E0D1E0-8089-11D0-9CE4-08003E301F73"); // GUID_DEVINTERFACE_COMPORT
    const uint presentOnly = 0, bufferSmall = 0x1A;
    for (int attempt = 0; attempt < 2; attempt++) {
      uint chars;
      if (CM_Get_Device_Interface_List_SizeW(out chars, ref kind, instance, presentOnly) != 0 || chars <= 1 || chars > 4096) return null;
      IntPtr buffer = Marshal.AllocHGlobal((int)chars * 2);
      try {
        uint status = CM_Get_Device_Interface_ListW(ref kind, instance, buffer, chars, presentOnly);
        if (status == bufferSmall) continue;
        if (status != 0) return null;
        var list = Marshal.PtrToStringUni(buffer, (int)chars);
        int end = list.IndexOf('\0');
        // Accept exactly one path in the terminated multi-string.
        return end > 0 && end + 1 < list.Length && list[end + 1] == '\0' && list.StartsWith(@"\\?\", StringComparison.Ordinal)
          ? list.Substring(0, end) : null;
      } finally { Marshal.FreeHGlobal(buffer); }
    }
    return null;
  }

  public static string Probe(string instance, string port) {
    if (!String.Equals(ReadPortName(instance), port, StringComparison.OrdinalIgnoreCase)) return "changed";
    // COM numbers can collide. Open this devnode's active Windows interface,
    // not its COM alias. Request no sharing and never reopen.
    string path = ResolveComInterface(instance);
    if (path == null) return "port_unavailable";
    const uint genericReadWrite = 0xC0000000, openExisting = 3;
    using (var handle = CreateFileW(path, genericReadWrite, 0, IntPtr.Zero, openExisting, 0, IntPtr.Zero)) {
      if (handle.IsInvalid) return "port_unavailable";
      if (!String.Equals(ReadPortName(instance), port, StringComparison.OrdinalIgnoreCase) ||
          !String.Equals(ResolveComInterface(instance), path, StringComparison.OrdinalIgnoreCase)) return "changed";
      var dcb = new Dcb { length = (uint)Marshal.SizeOf(typeof(Dcb)) };
      if (!GetCommState(handle, ref dcb)) return "port_unavailable";
      // Factory HUSBZB-1: 57600 8N1, binary, XON/XOFF, no RTS/CTS or DTR/DSR.
      dcb.baud = 57600;
      dcb.dataBits = 8;
      dcb.parity = dcb.stopBits = 0;
      dcb.flags = 1 | (1 << 8) | (1 << 9); // fBinary, fOutX, fInX
      dcb.xon = 0x11;
      dcb.xoff = 0x13;
      var timeouts = new Timeouts { readInterval = uint.MaxValue, readMultiplier = uint.MaxValue, readConstant = 150, writeConstant = 350 };
      if (!SetCommState(handle, ref dcb) || !SetCommTimeouts(handle, ref timeouts) || !PurgeComm(handle, 8)) return "port_unavailable";
      // ASH CANCEL + RST, and nothing else: no EZSP/network commands.
      byte[] reset = { 0x1A, 0xC0, 0x38, 0xBC, 0x7E };
      uint written;
      if (!WriteFile(handle, reset, (uint)reset.Length, out written, IntPtr.Zero) || written != reset.Length) return "no_response";
      return ReadResetAck(() => {
        byte b;
        uint read;
        return ReadFile(handle, out b, 1, out read, IntPtr.Zero) ? (read == 0 ? -2 : b) : -1;
      }) ? "responded" : "no_response";
    }
  }

  // ASH v2 RSTACK with software-reset reason and its CRC, after unescaping.
  private static readonly byte[] SoftwareResetAck = { 0xC1, 0x02, 0x0B, 0x0A, 0x52 };

  public static bool ReadResetAck(Stream stream) { return ReadResetAck(stream.ReadByte); }

  private static bool ReadResetAck(Func<int> next) {
    var elapsed = Stopwatch.StartNew();
    int count = 0;
    bool escaping = false, invalid = false;
    for (int read = 0; read < 512 && elapsed.ElapsedMilliseconds < 2800; read++) {
      int b = next();
      if (b == -2) continue;
      if (b < 0) return false;
      if (b == 0x7E || b == 0x1A) {
        if (b == 0x7E && !escaping && !invalid && count == SoftwareResetAck.Length) return true;
        count = 0;
        escaping = invalid = false;
        continue;
      }
      if (invalid || b == 0x11 || b == 0x13) continue;
      if (b == 0x18) { invalid = true; continue; }
      if (escaping) { b ^= 0x20; escaping = false; }
      else if (b == 0x7D) { escaping = true; continue; }
      if (count >= SoftwareResetAck.Length || b != SoftwareResetAck[count++]) invalid = true;
    }
    return false;
  }
}
'@
`;

const inventoryCommand = zigbeeWindowsSupport + String.raw`
$devices = @(PnpDevice\Get-PnpDevice -PresentOnly | Where-Object {
  $_.InstanceId -match '^USB\\VID_10C4&PID_8A2A&MI_01\\[^\\]+$'
} | Select-Object -First 33 | ForEach-Object {
  $id = $_.InstanceId
  $port = $null
  if ($_.Status -eq 'OK') {
    # The driver stores its assigned PortName in this interface's hardware key.
    # FriendlyName is editable, and its suffix can name the wrong radio.
    $port = [RoostSerialInventory]::ReadPortName($id)
  }
  [pscustomobject]@{ InstanceId = $id; PortName = $port; Status = $_.Status }
})
ConvertTo-Json -InputObject $devices -Compress
`;

// Only ASH CANCEL + RST is transmitted. No EZSP configuration, network, or
// pairing commands are sent. The explicit test briefly restarts the Zigbee NCP.
const testCommand = zigbeeWindowsSupport + String.raw`
$id = $env:ROOST_ZIGBEE_INSTANCE
$port = $env:ROOST_ZIGBEE_PORT
if ($id -notmatch '^USB\\VID_10C4&PID_8A2A&MI_01\\[^\\]+$' -or $port -cnotmatch '^COM[1-9][0-9]{0,4}$') { throw 'Invalid Zigbee target' }
[RoostSerialInventory]::Probe($id, $port)
`;

export async function runZigbeeWindows(command: string, env?: Record<string, string>): Promise<string> {
  const windows = process.env.SystemRoot;
  if (!windows) throw new Error('Missing system directory');
  const {stdout} = await promisify(execFile)(join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    {windowsHide:true, timeout:7_000, maxBuffer:64 * 1024, ...(env && {env:{...process.env,...env}})});
  return stdout.trim();
}

async function windowsInventory(): Promise<unknown> {
  return JSON.parse(await runZigbeeWindows(inventoryCommand));
}

export const testZigbeeConnection: ZigbeeTest = async ({port, instanceId}) => {
  if (process.platform !== 'win32' || !zigbeeInstance.test(instanceId) || !comPort.test(port)) return 'changed';
  const result = await runZigbeeWindows(testCommand,{ROOST_ZIGBEE_PORT:port, ROOST_ZIGBEE_INSTANCE:instanceId});
  if (result === 'responded' || result === 'port_unavailable' || result === 'no_response' || result === 'changed') return result;
  throw new Error('Invalid Zigbee test response');
};

export function createZigbeeDiscovery(platform = process.platform, inventory = windowsInventory): ZigbeeDiscovery {
  return async () => {
    if (platform !== 'win32') return {supported:false, coordinators:[]};
    const rows = await inventory();
    if (!Array.isArray(rows) || rows.length > maxCoordinators) throw new Error('Invalid Windows USB inventory');
    const ports = new Map<string, string | null>();
    for (const row of rows) {
      if (typeof row?.InstanceId !== 'string' || !zigbeeInstance.test(row.InstanceId)) continue;
      const id = row.InstanceId.toUpperCase();
      const name = typeof row.PortName === 'string' ? row.PortName.toUpperCase() : '';
      const port = row.Status === 'OK' && comPort.test(name) ? name : null;
      ports.set(id, ports.has(id) && ports.get(id) !== port ? null : port);
    }
    const values = [...ports.values()];
    const order = (port: string | null) => port === null ? Infinity : Number(port.slice(3));
    const coordinators = [...ports].map(([instanceId,port]) => port !== null && values.indexOf(port) === values.lastIndexOf(port)
      ? {model, port, instanceId} as const : {model, port:null} as const).sort((a,b) => order(a.port) - order(b.port));
    return {supported:true, coordinators};
  };
}
