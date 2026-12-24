import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const zigbeeCoordinatorsPath = '/api/v1/settings/zigbee/coordinators';
export const zigbeeTestPath = '/api/v1/settings/zigbee/test-connection';
export const zigbeeNetworkPath = '/api/v1/settings/zigbee/check-network';
const model = 'Nortek HUSBZB-1';
const maxCoordinators = 32;
const zigbeeInstance = /^USB\\VID_10C4&PID_8A2A&MI_01\\[^\\]+$/i;
const comPort = /^COM[1-9][0-9]{0,4}$/;
export type ZigbeeTarget = {port: string; instanceId: string};
const probeOutcomes = {
  check_port:'changed', resolve_interface:'port_unavailable', open_port:'port_unavailable', recheck_port:'changed',
  get_settings:'port_unavailable', set_settings:'port_unavailable', set_timeouts:'port_unavailable', clear_input:'port_unavailable',
  write_reset:'no_response', read_reply:'no_response', no_bytes:'no_response', unexpected_reply:'no_response',
  reset_ack:'no_response', version_write:'no_response', version_read:'no_response', version_unconfirmed:'no_response',
  version_verified:'responded', network_checked:'responded', network_unsupported:'no_response',
  network_write:'no_response', network_read:'no_response', network_unconfirmed:'no_response', network_rejected:'no_response', network_ack:'no_response',
  worker_timeout:undefined, worker_failed:undefined,
} as const;
type ProbeStage = keyof typeof probeOutcomes;
export type ZigbeeProbe = {
  stage: ProbeStage;
  elapsed_ms: number;
  win32_error?: number;
  bytes_written?: number;
  bytes_read?: number;
  first_byte_ms?: number;
  rejected_frames?: number;
  read_limit?: 'deadline' | 'attempts';
  ash_frame?: 'RSTACK' | 'ERROR';
  ash_version?: number;
  ash_code?: number;
  ezsp_version?: number;
  stack_version?: number;
  version_bytes_read?: number;
  network_bytes_read?: number;
  network_state?: 'saved' | 'none' | 'unknown';
};
export type ZigbeeTest = (target: ZigbeeTarget, checkNetwork?: boolean) => Promise<ZigbeeProbe>;

export function zigbeeTestReport(port: string, result: ZigbeeProbe, checkNetwork: boolean) {
  const {stage, elapsed_ms, win32_error, bytes_written, bytes_read, first_byte_ms,
    rejected_frames, read_limit, ash_frame, ash_version, ash_code, ezsp_version, stack_version, version_bytes_read, network_bytes_read} = result;
  return {port,outcome:probeOutcomes[stage],details:{stage,elapsed_ms,win32_error,bytes_written,bytes_read,
    first_byte_ms,rejected_frames,read_limit,ash_frame,ash_version,ash_code,ezsp_version,stack_version,version_bytes_read,
    ...(checkNetwork && {network_bytes_read,network_state: stage === 'network_checked' && ezsp_version === 4 &&
      (result.network_state === 'saved' || result.network_state === 'none') ? result.network_state : 'unknown'})}};
}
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
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
  private static extern bool GetCommState(SafeFileHandle handle, ref Dcb dcb);
  [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
  private static extern bool SetCommState(SafeFileHandle handle, ref Dcb dcb);
  [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
  private static extern bool SetCommTimeouts(SafeFileHandle handle, ref Timeouts timeouts);
  [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
  private static extern bool PurgeComm(SafeFileHandle handle, uint flags);
  [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
  private static extern bool WriteFile(SafeFileHandle handle, byte[] data, uint count, out uint written, IntPtr overlapped);
  [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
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

  public sealed class Report {
    public string stage, read_limit, ash_frame, network_state;
    public long elapsed_ms;
    public int? win32_error, bytes_read, first_byte_ms, rejected_frames, ash_version, ash_code, ezsp_version, stack_version, version_bytes_read, network_bytes_read;
    public uint? bytes_written;

    public void WindowsFailure() { win32_error = Marshal.GetLastWin32Error(); }
  }

  public static Report Probe(string instance, string port, bool checkNetwork) {
    var elapsed = Stopwatch.StartNew();
    var report = new Report { stage = "check_port" };
    try { Probe(instance, port, report, checkNetwork); }
    finally { report.elapsed_ms = elapsed.ElapsedMilliseconds; }
    return report;
  }

  private static void Probe(string instance, string port, Report report, bool checkNetwork) {
    if (!String.Equals(ReadPortName(instance), port, StringComparison.OrdinalIgnoreCase)) return;
    // COM numbers can collide. Open this devnode's active Windows interface,
    // not its COM alias. Request no sharing and never reopen.
    report.stage = "resolve_interface";
    string path = ResolveComInterface(instance);
    if (path == null) return;
    const uint genericReadWrite = 0xC0000000, openExisting = 3;
    report.stage = "open_port";
    using (var handle = CreateFileW(path, genericReadWrite, 0, IntPtr.Zero, openExisting, 0, IntPtr.Zero)) {
      if (handle.IsInvalid) { report.WindowsFailure(); return; }
      report.stage = "recheck_port";
      if (!String.Equals(ReadPortName(instance), port, StringComparison.OrdinalIgnoreCase) ||
          !String.Equals(ResolveComInterface(instance), path, StringComparison.OrdinalIgnoreCase)) return;
      var dcb = new Dcb { length = (uint)Marshal.SizeOf(typeof(Dcb)) };
      report.stage = "get_settings";
      if (!GetCommState(handle, ref dcb)) { report.WindowsFailure(); return; }
      // Factory HUSBZB-1: 57600 8N1, binary, XON/XOFF, no RTS/CTS or DTR/DSR.
      dcb.baud = 57600;
      dcb.dataBits = 8;
      dcb.parity = dcb.stopBits = 0;
      dcb.flags = 1 | (1 << 8) | (1 << 9); // fBinary, fOutX, fInX
      dcb.xon = 0x11;
      dcb.xoff = 0x13;
      var timeouts = new Timeouts { readInterval = uint.MaxValue, readMultiplier = uint.MaxValue, readConstant = 150, writeConstant = 350 };
      report.stage = "set_settings";
      if (!SetCommState(handle, ref dcb)) { report.WindowsFailure(); return; }
      report.stage = "set_timeouts";
      if (!SetCommTimeouts(handle, ref timeouts)) { report.WindowsFailure(); return; }
      report.stage = "clear_input";
      if (!PurgeComm(handle, 8)) { report.WindowsFailure(); return; }
      // Start ASH and verify the firmware version before any optional network check.
      byte[] reset = { 0x1A, 0xC0, 0x38, 0xBC, 0x7E };
      uint written;
      report.stage = "write_reset";
      bool complete = WriteFile(handle, reset, (uint)reset.Length, out written, IntPtr.Zero);
      if (!complete) report.WindowsFailure();
      report.bytes_written = written;
      if (!complete || written != reset.Length) return;
      Func<int> next = () => {
        byte b;
        uint read;
        if (ReadFile(handle, out b, 1, out read, IntPtr.Zero)) return read == 0 ? -2 : b;
        report.WindowsFailure();
        return -1;
      };
      ReadReply(next, report);
      ConfirmVersion(next, data => {
        bool sent = WriteFile(handle, data, (uint)data.Length, out written, IntPtr.Zero);
        if (!sent) report.WindowsFailure();
        return sent && written == data.Length;
      }, report, new Random().Next(1, 256), checkNetwork);
    }
  }

  public static Report InspectReply(Stream stream) {
    var report = new Report();
    ReadReply(stream.ReadByte, report);
    return report;
  }

  private static int Crc(byte[] frame, int length) {
    int crc = 0xFFFF;
    for (int i = 0; i < length; i++) {
      crc ^= frame[i] << 8;
      for (int bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) != 0 ? 0x1021 : 0)) & 0xFFFF;
    }
    return crc;
  }

  private static bool HasCrc(byte[] frame, int length) {
    return Crc(frame, length - 2) == ((frame[length - 2] << 8) | frame[length - 1]);
  }

  // ASH DATA whitening, not encryption. The control byte is not whitened.
  private static void Randomize(byte[] frame, int end) {
    int value = 0x42;
    for (int i = 1; i < end; i++) {
      frame[i] ^= (byte)value;
      value = (value >> 1) ^ ((value & 1) == 0 ? 0 : 0xB8);
    }
  }

  private static byte[] Encode(byte[] body) {
    int crc = Crc(body, body.Length);
    using (var stream = new MemoryStream()) {
      foreach (byte b in body) Stuff(stream, b);
      Stuff(stream, (byte)(crc >> 8));
      Stuff(stream, (byte)crc);
      stream.WriteByte(0x7E);
      return stream.ToArray();
    }
  }

  private static void Stuff(Stream stream, byte b) {
    if (b == 0x7E || b == 0x7D || b == 0x11 || b == 0x13 || b == 0x18 || b == 0x1A) {
      stream.WriteByte(0x7D);
      b ^= 0x20;
    }
    stream.WriteByte(b);
  }

  private static void ConfirmVersion(Func<int> next, Func<byte[],bool> write, Report report, int sequence, bool checkNetwork) {
    if (report.stage != "reset_ack") return;
    // Legacy EZSP version request (frame ID 0), sequence-bound to this attempt.
    byte[] request = { 0, (byte)sequence, 0, 0, 4 };
    Randomize(request, request.Length);
    report.stage = "version_write";
    if (!write(Encode(request))) return;
    ReadReply(next, report, sequence);
    if (report.stage != "version_verified") return;
    bool acknowledged = write(Encode(new byte[] {0x81}));
    if (!checkNetwork) return;
    if (report.ezsp_version != 4) { report.stage = "network_unsupported"; return; }
    if (!acknowledged) { report.stage = "network_ack"; return; }
    report.stage = "network_write";
    int networkSequence = (sequence + 1) & 0xFF;
    // EZSP v4 networkInitExtended (0x70), zero options: only resume saved
    // settings; no orphan scan, rejoin request, network formation or permit-join.
    byte[] requestNetwork = { 0x11, (byte)networkSequence, 0, 0x70, 0, 0 };
    Randomize(requestNetwork, requestNetwork.Length);
    if (!write(Encode(requestNetwork))) return;
    ReadReply(next, report, networkSequence, write);
  }

  public static Report InspectVersion(Stream stream, Stream sent, int sequence, bool checkNetwork, bool failVersionAck) {
    var report = InspectReply(stream);
    ConfirmVersion(stream.ReadByte, frame => {
      sent.Write(frame, 0, frame.Length);
      return !failVersionAck || frame[0] != 0x81;
    }, report, sequence, checkNetwork);
    return report;
  }

  private static void ReadReply(Func<int> next, Report report, int sequence = -1, Func<byte[],bool> sendAck = null) {
    var elapsed = Stopwatch.StartNew();
    int count = 0, attempts = 0;
    bool version = sequence >= 0;
    bool network = sendAck != null;
    int receiveSequence = 1; // The successfully acknowledged Version response was DATA frame 0.
    int deadline = version ? 1500 : 2800;
    var frame = new byte[network ? 131 : version ? 10 : 5]; // ASH allows up to 128 DATA bytes.
    report.stage = network ? "network_read" : version ? "version_read" : "read_reply";
    if (network) report.network_bytes_read = 0;
    else if (version) report.version_bytes_read = 0;
    else report.bytes_read = report.rejected_frames = 0;
    bool escaping = false, invalid = false;
    for (; attempts < 512 && elapsed.ElapsedMilliseconds < deadline; attempts++) {
      int b = next();
      if (b == -2) continue;
      if (b < 0) {
        if (report.win32_error.HasValue) return;
        break; // End of an in-memory fixture; live idle reads return -2.
      }
      if (network) report.network_bytes_read++;
      else if (version) report.version_bytes_read++;
      else {
        report.bytes_read++;
        if (!report.first_byte_ms.HasValue) report.first_byte_ms = (int)elapsed.ElapsedMilliseconds;
      }
      if (b == 0x7E || b == 0x1A) {
        if (network && b == 0x7E && !escaping && !invalid && count >= 6 &&
            (frame[0] & 0x80) == 0 && HasCrc(frame, count)) {
          int remoteAck = frame[0] & 7;
          int remoteFrame = frame[0] >> 4;
          // Advance the ASH transport independently of the EZSP exchange. A callback
          // can arrive before the command reply and must never decide network state.
          if ((remoteAck == 1 || remoteAck == 2) && remoteFrame == receiveSequence) {
            receiveSequence = (receiveSequence + 1) & 7;
            Randomize(frame, count - 2);
            bool matches = remoteAck == 2 && count == 7 && frame[1] == sequence && (frame[2] & 0xFB) == 0x80;
            if (matches && (frame[3] == 0x70 || frame[3] == 0x58)) {
              report.network_state = frame[3] == 0x58 ? "unknown" : frame[4] == 0 ? "saved" : frame[4] == 0x93 ? "none" : "unknown";
              report.stage = frame[3] == 0x58 ? "network_rejected" : report.network_state == "unknown" ? "network_unconfirmed" : "network_checked";
              sendAck(Encode(new byte[] {(byte)(0x80 | receiveSequence)}));
              return;
            }
            if (!sendAck(Encode(new byte[] {(byte)(0x80 | receiveSequence)}))) { report.stage = "network_ack"; return; }
          } else if ((remoteAck == 1 || remoteAck == 2) && (frame[0] & 8) != 0 && remoteFrame == ((receiveSequence + 7) & 7)) {
            if (!sendAck(Encode(new byte[] {(byte)(0x80 | receiveSequence)}))) { report.stage = "network_ack"; return; }
          }
        }
        if (!network && version && b == 0x7E && !escaping && !invalid && count == frame.Length &&
            (frame[0] & 0xF7) == 1 && HasCrc(frame, count)) {
          Randomize(frame, count - 2);
          // Only callback-pending (bit 2) may accompany this synchronous legacy response.
          if (frame[1] == sequence && (frame[2] & 0xFB) == 0x80 && frame[3] == 0 && frame[4] >= 4 && frame[5] == 2) {
            report.ezsp_version = frame[4];
            report.stack_version = frame[6] | (frame[7] << 8);
            report.stage = "version_verified";
            return;
          }
        }
        if (!version && b == 0x7E && !escaping && !invalid && count == frame.Length &&
            (frame[0] == 0xC1 || frame[0] == 0xC2) && HasCrc(frame, count)) {
          report.ash_frame = frame[0] == 0xC1 ? "RSTACK" : "ERROR";
          // UG101 lists known reset codes and the NCP maximum ACK timeout.
          // Do not export unknown bytes from an otherwise well-formed frame.
          report.ash_version = frame[1] == 2 ? (int?)2 : null;
          switch (frame[2]) {
            case 0: case 1: case 2: case 3: case 6: case 9: case 11: case 0x51:
              report.ash_code = report.ash_version.HasValue ? (int?)frame[2] : null; break;
            default: report.ash_code = null; break;
          }
          if (frame[0] == 0xC1 && frame[1] == 2 && (frame[2] == 2 || frame[2] == 11)) {
            report.stage = "reset_ack";
            return;
          }
        }
        if (!version && (count != 0 || escaping || invalid)) report.rejected_frames++;
        count = 0;
        escaping = invalid = false;
        continue;
      }
      if (invalid || b == 0x11 || b == 0x13) continue;
      if (b == 0x18) { invalid = true; continue; }
      if (escaping) { b ^= 0x20; escaping = false; }
      else if (b == 0x7D) { escaping = true; continue; }
      if (count >= frame.Length) invalid = true;
      else frame[count++] = (byte)b;
    }
    if (!version && (count != 0 || escaping || invalid)) report.rejected_frames++;
    report.stage = network ? "network_unconfirmed" : version ? "version_unconfirmed" : report.bytes_read == 0 ? "no_bytes" : "unexpected_reply";
    if (attempts == 512) report.read_limit = "attempts";
    else if (elapsed.ElapsedMilliseconds >= deadline) report.read_limit = "deadline";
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

// Keep connection testing and the opt-in saved-network resume separate.
const testCommand = zigbeeWindowsSupport + String.raw`
$id = $env:ROOST_ZIGBEE_INSTANCE
$port = $env:ROOST_ZIGBEE_PORT
if ($id -notmatch '^USB\\VID_10C4&PID_8A2A&MI_01\\[^\\]+$' -or $port -cnotmatch '^COM[1-9][0-9]{0,4}$') { throw 'Invalid Zigbee target' }
ConvertTo-Json -Compress -InputObject ([RoostSerialInventory]::Probe($id, $port, ($env:ROOST_ZIGBEE_NETWORK -ceq 'check')))
`;

export async function runZigbeeWindows(command: string, env?: Record<string, string>): Promise<string> {
  const windows = process.env.SystemRoot;
  if (!windows) throw new Error('Missing system directory');
  const executable = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (command.length > 32000) throw new Error('Zigbee Windows command is too long');
  // Keep the fixed bootstrap on the command line; the bundled script outgrew Windows' argv limit.
  const bootstrap = "& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))))";
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64')];
  const child = promisify(execFile)(executable, args,
    {windowsHide:true, timeout:env ? 9_000 : 7_000, maxBuffer:64 * 1024, ...(env && {env:{...process.env,...env}})});
  child.child.stdin?.on('error', () => {}); // Process failure is reported by execFile.
  child.child.stdin?.end(Buffer.from(command, 'utf16le').toString('base64'));
  const {stdout} = await child;
  return stdout.trim();
}

async function windowsInventory(): Promise<unknown> {
  return JSON.parse(await runZigbeeWindows(inventoryCommand));
}

export const testZigbeeConnection: ZigbeeTest = async ({port, instanceId}, checkNetwork = false) => {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  if (process.platform !== 'win32' || !zigbeeInstance.test(instanceId) || !comPort.test(port)) return {stage:'check_port',elapsed_ms:elapsed()};
  try {
    const report = JSON.parse(await runZigbeeWindows(testCommand,{ROOST_ZIGBEE_PORT:port, ROOST_ZIGBEE_INSTANCE:instanceId,
      ROOST_ZIGBEE_NETWORK:checkNetwork ? 'check' : 'skip'}));
    if (!report || typeof report.stage !== 'string' || !Object.hasOwn(probeOutcomes,report.stage) ||
        !Number.isSafeInteger(report.elapsed_ms) || report.elapsed_ms < 0) throw new Error('Invalid Zigbee test response');
    // Forward only bounded numerical counters and known status labels, never worker output or exceptions.
    const result: ZigbeeProbe = {stage:report.stage,elapsed_ms:report.elapsed_ms};
    const limits = {win32_error:0x7fffffff,bytes_written:5,bytes_read:512,first_byte_ms:7000,rejected_frames:512,ash_version:255,ash_code:255,
      ezsp_version:255,stack_version:65535,version_bytes_read:512,network_bytes_read:512} as const;
    for (const field of Object.keys(limits) as (keyof typeof limits)[]) {
      const value = report[field];
      if (Number.isSafeInteger(value) && value >= 0 && value <= limits[field]) result[field] = value;
    }
    if (report.read_limit === 'attempts' || report.read_limit === 'deadline') result.read_limit = report.read_limit;
    if (report.ash_frame === 'RSTACK' || report.ash_frame === 'ERROR') result.ash_frame = report.ash_frame;
    if (checkNetwork && (report.network_state === 'saved' || report.network_state === 'none')) result.network_state = report.network_state;
    return result;
  } catch (error) {
    return {stage:typeof error === 'object' && error !== null && 'killed' in error && error.killed === true ? 'worker_timeout' : 'worker_failed', elapsed_ms:elapsed()};
  }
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
