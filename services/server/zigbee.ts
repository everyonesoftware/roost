import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const zigbeeCoordinatorsPath = '/api/v1/settings/zigbee/coordinators';
export const zigbeeTestPath = '/api/v1/settings/zigbee/test-connection';
export const zigbeeNetworkPath = '/api/v1/settings/zigbee/check-network';
export const zigbeeCreatePath = '/api/v1/settings/zigbee/create-network';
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
  formation_blocked:'no_response', formation_unconfirmed:'no_response', formation_verified:'responded',
  worker_timeout:undefined, worker_failed:undefined,
} as const;
type ProbeStage = keyof typeof probeOutcomes;
const formationSteps = ['configure_stack','set_join_policy','set_security','form_network','wait_network_up',
  'close_joining','verify_parameters','complete','leave_network'] as const;
const trustCenterDecisions = ['allow_joins','preconfigured_key_joins','rejoins_only',
  'reject_unsecured_joins_and_rejoins','allow_joins_rejoins_have_link_key','ignore_trust_center_rejoins'] as const;
export type ZigbeeSecuritySnapshot = {
  state: {status:'unavailable'} | {status:'verified';trust_center:'centralized'|'distributed';link_key_present:boolean;hashed_link_key:boolean};
  trust_center_policy: {status:'unavailable'|'unrecognized'} | {status:'verified';decision:typeof trustCenterDecisions[number]};
};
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
  formation_step?: typeof formationSteps[number];
  security?: ZigbeeSecuritySnapshot;
  /** Private coordinator metadata: use only with the exact ZigbeeTarget. */
  network_identity?: string;
};
export type ZigbeeTest = (target: ZigbeeTarget, checkNetwork?: boolean, createNetwork?: boolean, authorizeFormation?: () => Promise<void>, replaceNetwork?: boolean) => Promise<ZigbeeProbe>;
export type PetSafeZigbeeCommand = {kind:'pair';network:string} |
  {kind:'read'|'lock'|'unlock';network:string;ieee:string;endpoint:number};
export type PetSafeZigbeeResult = {
  stage:string;network?:string;ieee?:string;endpoint?:number;batteryVolts?:number;
  lockState?:'locked'|'unlocked'|'not_fully_locked';joinOpened?:boolean;joinClosed?:boolean;
  joinTrace?:string;
};

export function zigbeeTestReport(port: string, result: ZigbeeProbe, checkNetwork: boolean) {
  const {stage, elapsed_ms, win32_error, bytes_written, bytes_read, first_byte_ms,
    rejected_frames, read_limit, ash_frame, ash_version, ash_code, ezsp_version, stack_version, version_bytes_read, network_bytes_read} = result;
  return {port,outcome:probeOutcomes[stage],details:{stage,elapsed_ms,win32_error,bytes_written,bytes_read,
    first_byte_ms,rejected_frames,read_limit,ash_frame,ash_version,ash_code,ezsp_version,stack_version,version_bytes_read,
    ...(checkNetwork && {network_bytes_read,formation_step:result.formation_step,network_state: ['network_checked','formation_verified','formation_blocked'].includes(stage) && ezsp_version === 4 &&
      (result.network_state === 'saved' || result.network_state === 'none') ? result.network_state : 'unknown'}),
    ...(checkNetwork && stage === 'network_checked' && ezsp_version === 4 && result.network_state === 'saved' && result.security && {
      security: {
        state:result.security.state.status === 'verified' ? {status:'verified',trust_center:result.security.state.trust_center,
          link_key_present:result.security.state.link_key_present,hashed_link_key:result.security.state.hashed_link_key} : {status:'unavailable'},
        trust_center_policy:result.security.trust_center_policy.status === 'verified' ? {status:'verified',decision:result.security.trust_center_policy.decision} :
          {status:result.security.trust_center_policy.status},
      },
    })}};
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
using System.Collections.Generic;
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
    public string stage, read_limit, ash_frame, network_state, network_identity, ieee, lockState, formation_step;
    public int? endpoint;
    public double? batteryVolts;
    public bool? joinOpened, joinClosed;
    public long elapsed_ms;
    public int? win32_error, bytes_read, first_byte_ms, rejected_frames, ash_version, ash_code, ezsp_version, stack_version, version_bytes_read, network_bytes_read;
    public uint? bytes_written;
    public SecuritySnapshot security;
    public string link_fault, join_trace, child_slots, radio_step;
    public int? radio_status;
    public int? channel;

    public void WindowsFailure() { win32_error = Marshal.GetLastWin32Error(); }
  }

  public sealed class SecuritySnapshot {
    public string state = "unavailable", policy = "unavailable";
    public bool? distributed, link_key_present, hashed_link_key;
    public int? decision;
  }

  public static Report Probe(string instance, string port, bool checkNetwork, bool createNetwork,
      string petSafe = null, string network = null, string ieee = null, int endpoint = 0, bool replaceNetwork = false) {
    var elapsed = Stopwatch.StartNew();
    var report = new Report { stage = "check_port" };
    try { Probe(instance, port, report, checkNetwork, createNetwork, petSafe, network, ieee, endpoint, replaceNetwork); }
    finally { report.elapsed_ms = elapsed.ElapsedMilliseconds; }
    return report;
  }

  private static void Probe(string instance, string port, Report report, bool checkNetwork, bool createNetwork,
      string petSafe, string network, string ieee, int endpoint, bool replaceNetwork) {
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
      Func<byte[],bool> send = data => {
        bool sent = WriteFile(handle, data, (uint)data.Length, out written, IntPtr.Zero);
        if (!sent) report.WindowsFailure();
        return sent && written == data.Length;
      };
      Func<bool> authorize = () => {
        Console.WriteLine("ROOST_ZIGBEE_FORMATION_GATE");
        Console.Out.Flush();
        return Console.ReadLine() == "proceed";
      };
      int sequence = new Random().Next(1, 256);
      if (String.IsNullOrEmpty(petSafe)) ConfirmVersion(next, send, report, sequence, checkNetwork, createNetwork, null, authorize, true, replaceNetwork);
      else PetSafe(next, send, report, sequence, petSafe, network, ieee, endpoint, authorize, null);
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

  private static void ConfirmVersion(Func<int> next, Func<byte[],bool> write, Report report, int sequence, bool checkNetwork, bool createNetwork = false, byte[] fixtureIdentity = null, Func<bool> authorize = null, bool readIdentity = false, bool replaceNetwork = false) {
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
    report.stage = "network_read";
    report.network_bytes_read = 0;
    var link = new DeviceLink(() => {
      int b = next();
      if (b >= 0) report.network_bytes_read++;
      return b;
    }, write, sequence, report);
    // The network uses the public joining key, so refuse joins and unsecured
    // rejoins before it starts. The radio keeps running after this process ends.
    if (!CommandOk(link.Command(0x55, new byte[] {0,3}, 1))) { report.stage = "network_unconfirmed"; return; }
    // The radio rejects stack settings once a saved network is running, so a
    // request that may form one has to set them before resuming.
    if (createNetwork && !ConfigureStack(link)) {
      report.stage = "formation_unconfirmed";
      report.formation_step = "configure_stack";
      return;
    }
    // EZSP v4 networkInitExtended (0x70), zero options: only resume saved
    // settings; no orphan scan, rejoin request, network formation or permit-join.
    byte[] resume = link.Command(0x70, new byte[] {0,0}, 1);
    report.stage = link.Fault == "write_failed" ? "network_write" : link.Fault == "ack_write_failed" ? "network_ack" :
      link.InvalidCommand ? "network_rejected" : "network_unconfirmed";
    if (resume != null || link.InvalidCommand) {
      report.network_state = resume == null ? "unknown" : resume[0] == 0 ? "saved" : resume[0] == 0x93 ? "none" : "unknown";
      if (report.network_state != "unknown") report.stage = "network_checked";
    }
    if (readIdentity && report.stage == "network_checked" && report.network_state == "saved") {
      report.network_identity = CoordinatorNetwork(link.Command(0x28, new byte[0], 22));
      if (!createNetwork && report.network_identity != null) report.security = ReadSecuritySnapshot(link);
    }
    if (!createNetwork) return;
    if (replaceNetwork && report.stage == "network_checked" && report.network_state == "saved") {
      if (authorize == null || !authorize()) { report.stage = "formation_blocked"; return; }
      // Explicitly confirmed by the owner: erase the saved network, then form.
      report.stage = "formation_unconfirmed";
      report.formation_step = "leave_network";
      report.network_state = report.network_identity = null;
      if (!CommandOk(link.Command(0x20, Empty, 1))) return;
      var leaving = Stopwatch.StartNew();
      while (true) {
        byte[] state = link.Command(0x18, Empty, 1);
        if (state == null) return;
        if (state[0] == 0) break;
        if (leaving.ElapsedMilliseconds >= 2400) return;
        System.Threading.Thread.Sleep(150);
      }
      FormNetwork(link, report, fixtureIdentity);
      return;
    }
    if (report.stage != "network_checked" || report.network_state != "none") {
      if (report.stage == "network_checked") {
        if (report.network_state == "none") report.network_state = null;
        report.stage = "formation_blocked";
      }
      return;
    }
    if (authorize == null || !authorize()) { report.stage = "formation_blocked"; report.network_state = null; return; }
    FormNetwork(link, report, fixtureIdentity);
  }

  private static SecuritySnapshot ReadSecuritySnapshot(DeviceLink link) {
    var snapshot = new SecuritySnapshot();
    byte[] state = link.Command(0x69, Empty, 11); // Status, security bits, TC EUI64. No key data.
    if (CommandOk(state)) {
      int flags = U16(state, 1);
      snapshot.state = "verified";
      snapshot.distributed = (flags & 2) != 0;
      snapshot.link_key_present = (flags & 0x10) != 0;
      snapshot.hashed_link_key = (flags & 0x84) == 0x84;
    }
    byte[] policy = link.Command(0x56, new byte[] {0}, 2);
    if (CommandOk(policy)) {
      snapshot.policy = policy[1] <= 5 ? "verified" : "unrecognized";
      if (snapshot.policy == "verified") snapshot.decision = policy[1];
    }
    return snapshot;
  }

  private static bool CommandOk(byte[] reply) { return reply != null && reply[0] == 0; }

  // Stack profile 2 and security level 5 do not survive the radio reset.
  private static bool ConfigureStack(DeviceLink link) {
    return CommandOk(link.Command(0x53, new byte[] {0x0C,2,0}, 1)) &&
      CommandOk(link.Command(0x53, new byte[] {0x0D,5,0}, 1));
  }

  // The door is a battery-powered child, so a coordinator with no room for one
  // cannot admit it. Otherwise leave the firmware's settings alone.
  private static bool ConfigureChildren(DeviceLink link, Report report) {
    string before = ChildSlots(link), after = before;
    if (before == "0") {
      if (link.Command(0x53, new byte[] {0x11,4,0}, 1) == null) return false;
      after = ChildSlots(link);
    }
    report.child_slots = before + ">" + after;
    return true;
  }

  // Remember the latest bring-up step and the radio's status byte for the log.
  private static byte[] Step(Report report, string step, byte[] reply) {
    report.radio_step = step;
    report.radio_status = reply == null ? (int?)null : reply[0];
    return reply;
  }

  private static void TraceFailedStep(DeviceLink link, Report report, string operation) {
    if (operation != "pair") return;
    report.join_trace = "step=" + report.radio_step +
      " status=" + (report.radio_status.HasValue ? report.radio_status.ToString() : "none") +
      " fault=" + (link.Fault ?? "none") + " child_slots=" + (report.child_slots ?? "unknown>unknown");
  }

  private static string ChildSlots(DeviceLink link) {
    byte[] value = link.Command(0x52, new byte[] {0x11}, 3);
    return CommandOk(value) ? U16(value,1).ToString() : "unknown";
  }

  private static string Hex(byte[] data, int offset, int length) {
    return BitConverter.ToString(data, offset, length).Replace("-", "").ToLowerInvariant();
  }

  private static string CoordinatorNetwork(byte[] data) {
    if (!CommandOk(data) || data[1] != 1 || data[13] < 11 || data[13] > 26) return null;
    string id = Hex(data, 2, 8);
    return id == "0000000000000000" || id == "ffffffffffffffff" ? null : id;
  }

  // What the radio announced while joining was open: counts and status codes only,
  // never addresses or payloads.
  private sealed class JoinTrace {
    public long windowMs;
    public string fault;
    private int children;
    private readonly SortedDictionary<int,int> callbacks = new SortedDictionary<int,int>();
    private readonly SortedDictionary<int,int> joins = new SortedDictionary<int,int>();
    private static void Count(SortedDictionary<int,int> counts, int key) {
      int seen;
      counts.TryGetValue(key, out seen);
      if (seen > 0 || counts.Count < 12) counts[key] = Math.Min(seen + 1, 999);
    }
    public void Add(byte[] f) {
      Count(callbacks, f[2]);
      // trustCenterJoinHandler: device update status and the join decision.
      if (f[2] == 0x24 && f.Length == 17) Count(joins, (f[13] << 8) | f[14]);
      // childJoinHandler: a device became a direct child of the coordinator.
      if (f[2] == 0x23 && f.Length > 4 && f[4] == 1) children = Math.Min(children + 1, 999);
    }
    public string Text(int? channel, string childSlots) {
      var joined = new List<string>();
      foreach (var j in joins) joined.Add((j.Key >> 8) + ":" + (j.Key & 255) + "x" + j.Value);
      var seen = new List<string>();
      foreach (var c in callbacks) seen.Add(c.Key.ToString("x2") + "x" + c.Value);
      return "channel=" + (channel ?? 0) + " child_slots=" + childSlots + " window=" + windowMs + "ms fault=" + (fault ?? "none") +
        " joins=" + (joined.Count == 0 ? "none" : String.Join(",", joined.ToArray())) +
        " children=" + children +
        " callbacks=" + (seen.Count == 0 ? "none" : String.Join(",", seen.ToArray()));
    }
  }

  // ASH's modulo-8 frmNum orders DATA in one direction. ackNum acknowledges
  // DATA in the other direction, on either a standalone ACK or an NCP DATA
  // frame. It is not an EZSP response field. The EZSP v4 envelope uses its
  // own 8-bit sequence, frame-control bits and command ID.
  private sealed class DeviceLink {
    private readonly Func<int> next;
    private readonly Func<byte[],bool> write;
    private readonly Report report;
    private readonly Stopwatch lifetime = Stopwatch.StartNew();
    private int transmit = 1, receive = 1, ack = 1, sequence;
    private readonly int limit;
    private readonly LinkedList<KeyValuePair<int,byte[]>> events = new LinkedList<KeyValuePair<int,byte[]>>();
    private const int EventLimit = 32;
    public int EventNumber { get; private set; }
    public string Fault { get { return report.link_fault; } private set { report.link_fault = value; } }
    public bool InvalidCommand { get; private set; }
    private bool pending;
    private readonly byte[] frame = new byte[131];
    private int count;
    private bool escaping, discard;
    public DeviceLink(Func<int> next, Func<byte[],bool> write, int sequence, Report report, int limit = 22000) {
      this.next = next; this.write = write; this.sequence = sequence; this.report = report; this.limit = limit;
    }
    private bool Acknowledge() {
      if (write(Encode(new byte[] {(byte)(0x80 | receive)}))) return true;
      Fault = "ack_write_failed";
      return false;
    }
    private byte[] Read(Stopwatch window, int ms, bool stopOnAck) {
      for (int i = 0; Fault == null && i < 2048 && window.ElapsedMilliseconds < ms && lifetime.ElapsedMilliseconds < limit; ++i) {
        int b = next();
        if (b == -2) continue;
        if (b < 0) { Fault = "disconnected"; return null; }
        if (b == 0x1A) { count = 0; escaping = discard = false; continue; }
        if (b == 0x7E) {
          int n = count;
          bool checkedFrame = !escaping && !discard && n >= 3 && HasCrc(frame,n);
          count = 0; escaping = discard = false;
          if (!checkedFrame) continue;
          int control = frame[0], peerAck = control & 7;
          if (control == 0xC1 || control == 0xC2) { Fault = "ash_reset_or_error"; return null; }
          bool dataFrame = (control & 0x80) == 0 && n >= 6;
          bool ackFrame = n == 3 && (control & 0xE0) == 0x80;
          bool nakFrame = n == 3 && (control & 0xE0) == 0xA0;
          if (!dataFrame && !ackFrame && !nakFrame) continue;
          int previousAck = ack;
          if (peerAck != transmit && peerAck != previousAck) { Fault = "ash_invalid_ack"; return null; }
          // Advance the send window even if this DATA is a duplicate or out of order.
          ack = peerAck;
          if (nakFrame && ack != transmit) { Fault = "ash_not_acknowledged"; return null; }
          if (!dataFrame) { if (stopOnAck && ack == transmit) return null; continue; }
          int peerSeq = control >> 4;
          if (peerSeq == receive) {
            receive = (receive + 1) & 7;
            if (!Acknowledge()) return null;
            Randomize(frame,n-2);
            var data = new byte[n-3];
            Array.Copy(frame,1,data,0,data.Length);
            return data;
          }
          if ((control & 8) != 0 && peerSeq == ((receive + 7) & 7)) Acknowledge();
          else { Fault = "ash_out_of_sequence"; return null; }
          continue;
        }
        if (discard || b == 0x11 || b == 0x13) continue;
        if (b == 0x18) { discard = true; continue; }
        if (escaping) { b ^= 0x20; escaping = false; }
        else if (b == 0x7D) { escaping = true; continue; }
        if (count == frame.Length) discard = true;
        else frame[count++] = (byte)b;
      }
      return null;
    }
    private byte[] Dispatch(Stopwatch window, int ms, bool stopOnAck = false) {
      var frame = Read(window, ms, stopOnAck);
      if (frame == null) return null;
      byte control = frame[1];
      if ((control & 0x80) == 0) return frame;
      // Overflow/truncation means we cannot claim a complete event history.
      if ((control & 3) != 0) { Fault = "ezsp_frame_fault"; return null; }
      if ((control & 0x18) == 0) return frame;
      if (events.Count == EventLimit) { Fault = "event_queue_overflow"; return null; }
      events.AddLast(new KeyValuePair<int,byte[]>(++EventNumber, frame));
      return frame; // The caller distinguishes the response envelope; the callback stays queued.
    }

    public byte[] Command(byte id, byte[] payload, int length) {
      if (Fault != null || pending || lifetime.ElapsedMilliseconds >= limit) return null;
      pending = true;
      try { return Send(id, payload, length); }
      finally { pending = false; }
    }

    private byte[] Send(byte id, byte[] payload, int length) {
      InvalidCommand = false;
      // Keep at most one unacknowledged host DATA frame. A previous EZSP
      // response does not advance the ASH send window on its own.
      var ackWindow = Stopwatch.StartNew();
      while (ack != transmit && Fault == null && Dispatch(ackWindow, 1000, true) != null) { }
      if (Fault != null) return null;
      if (ack != transmit) { Fault = "ash_not_acknowledged"; return null; }
      sequence = (sequence + 1) & 255;
      var data = new byte[4 + payload.Length];
      data[0] = (byte)((transmit << 4) | receive);
      data[1] = (byte)sequence;
      data[3] = id;
      Array.Copy(payload,0,data,4,payload.Length);
      Randomize(data,data.Length);
      transmit = (transmit + 1) & 7;
      byte[] encoded = Encode(data);
      Array.Clear(data, 0, data.Length);
      try { if (!write(encoded)) { Fault = "write_failed"; return null; } }
      finally { Array.Clear(encoded, 0, encoded.Length); }
      var window = Stopwatch.StartNew();
      for (int i = 0; i < 48; ++i) {
        var reply = Dispatch(window,1000);
        if (reply == null) break;
        if (reply[0] != sequence || (reply[1] & 0xFB) != 0x80) continue;
        if (reply[2] == 0x58 && reply.Length == 4) { InvalidCommand = true; return null; }
        if (reply[2] != id || reply.Length != 3 + length) continue;
        var result = new byte[length];
        Array.Copy(reply,3,result,0,length);
        return result;
      }
      // Never reuse a possibly outstanding ASH sequence for a different write.
      if (Fault == null) Fault = "command_timeout";
      return null;
    }
    public byte[] Wait(Func<byte[],byte[]> match, int ms, int after) {
      var window = Stopwatch.StartNew();
      for (int i = 0; Fault == null && i < 128; ++i) {
        for (var entry = events.First; entry != null; entry = entry.Next) {
          if (entry.Value.Key <= after) continue;
          after = entry.Value.Key;
          var payload = match(entry.Value.Value);
          if (payload != null) { events.Remove(entry); return payload; }
        }
        if (Dispatch(window,ms) == null) break;
      }
      return null;
    }
    public void Clear() { events.Clear(); }
    // trustCenterJoinHandler (0x24): a new, unsecured join that was given the
    // network key under the preconfigured link key. Anything else is ignored.
    public byte[] WaitForJoin(int ms, JoinTrace trace) {
      var window = Stopwatch.StartNew();
      while (Fault == null) {
        while (events.First != null) {
          var f = events.First.Value.Value;
          events.RemoveFirst();
          trace.Add(f);
          if (f.Length == 17 && f[2] == 0x24 && f[13] == 1 && f[14] == 0) return f;
        }
        if (window.ElapsedMilliseconds >= ms || lifetime.ElapsedMilliseconds >= limit) break;
        Dispatch(window,ms);
      }
      return null;
    }
    // Events that arrived while the window was closing.
    public void Drain(JoinTrace trace) {
      foreach (var entry in events) trace.Add(entry.Value);
      events.Clear();
    }
  }

  private static readonly byte[] Empty = new byte[0];

  private static int U16(byte[] bytes, int i) { return bytes[i] | (bytes[i+1] << 8); }

  private static void PetSafe(Func<int> next, Func<byte[],bool> write, Report report, int seq, string operation,
      string network, string ieee, int endpoint, Func<bool> authorize, int? fixtureTsn, int windowMs = 60000) {
    if (report.stage != "reset_ack") return;
    bool sent = true;
    ConfirmVersion(next,frame => sent = write(frame),report,seq,false);
    if (!sent || report.stage != "version_verified" || report.ezsp_version != 4 || report.stack_version != 0x5410) {
      report.stage = "coordinator_unsupported"; return;
    }
    var link = new DeviceLink(next,write,seq,report,operation == "pair" ? 100000 : 22000);
    report.stage = "endpoint_unavailable";
    if (!ConfigureStack(link) || !ConfigureChildren(link,report)) return;
    // HA endpoint 1, client clusters Basic, Power Configuration and Door Lock.
    if (!CommandOk(link.Command(0x02,new byte[] {1,4,1,0,0,0,0,3,0,0,1,0,1,1},1))) return;
    report.stage = "network_unconfirmed";
    if (!CommandOk(Step(report,"set_policy",link.Command(0x55,new byte[] {0,3},1))) ||
        !CommandOk(Step(report,"resume",link.Command(0x70,new byte[] {0,0},1)))) {
      TraceFailedStep(link,report,operation); return;
    }
    var settling = Stopwatch.StartNew();
    while (true) {
      var state = Step(report,"wait_up",link.Command(0x18,Empty,1));
      if (state != null && state[0] == 2) break;
      if (state == null || state[0] > 2 || settling.ElapsedMilliseconds >= 2000) {
        TraceFailedStep(link,report,operation); return;
      }
      System.Threading.Thread.Sleep(100);
    }
    byte[] parameters = Step(report,"parameters",link.Command(0x28,Empty,22));
    string actual = CoordinatorNetwork(parameters);
    if (actual == null) { TraceFailedStep(link,report,operation); return; }
    report.channel = parameters[13];
    if (actual != network) { report.stage = "network_mismatch"; return; }
    report.network_identity = actual;
    if (operation == "pair") {
      PairDoor(link,write,report,authorize,fixtureTsn,windowMs);
      return;
    }
    if (endpoint != 12 || (operation != "read" && operation != "lock" && operation != "unlock")) {
      report.stage = "invalid_target"; return;
    }
    PetSafeDevice(link,report,operation,ieee,(byte)endpoint,authorize,fixtureTsn);
  }

  public static Report InspectPetSafe(Stream incoming, Stream sent, int sequence, string operation,
      string network, string ieee, int endpoint, bool allow, int windowMs = 60000) {
    var report = InspectReply(incoming);
    PetSafe(incoming.ReadByte,frame => { sent.Write(frame,0,frame.Length); return true; },
      report,sequence,operation,network,ieee,endpoint,() => allow,0x60,windowMs);
    return report;
  }

  private static byte[] Exchange(DeviceLink link, int node, int profile, int cluster, byte endpoint, int options,
      byte tsn, byte[] payload, int responseCluster, Func<byte[],bool> matches, bool protectedReply = false) {
    var tx = new byte[16 + payload.Length];
    tx[1] = (byte)node; tx[2] = (byte)(node >> 8);
    tx[3] = (byte)profile; tx[4] = (byte)(profile >> 8);
    tx[5] = (byte)cluster; tx[6] = (byte)(cluster >> 8);
    tx[7] = (byte)(profile == 0 ? 0 : 1); tx[8] = endpoint;
    tx[9] = (byte)options; tx[10] = (byte)(options >> 8);
    tx[14] = tsn; tx[15] = (byte)payload.Length;
    Array.Copy(payload,0,tx,16,payload.Length);
    Func<byte[],byte[]> predicate = f => {
      if (f.Length < 23 || f[2] != 0x45 || (f[3] != 0 && f[3] != 1) || U16(f,4) != profile ||
          U16(f,6) != responseCluster || f[8] != endpoint || f[9] != tx[7] || U16(f,17) != node ||
          (protectedReply && (f[10] & 0x20) == 0) || f.Length != 22 + f[21]) return null;
      var result = new byte[f[21]];
      Array.Copy(f,22,result,0,result.Length);
      return matches(result) ? result : null;
    };
    int after = link.EventNumber;
    if (!CommandOk(link.Command(0x34,tx,2))) return null;
    return link.Wait(predicate,3500,after);
  }

  private static bool Mapping(DeviceLink link, int node, string ieee) {
    byte[] reverse = link.Command(0x61,new byte[] {(byte)node,(byte)(node >> 8)},9);
    return CommandOk(reverse) && Hex(reverse,1,8) == ieee;
  }

  private const int Ha = 0x0104, DoorLock = 0x0101;
  // APS link-key encryption + retry + route discovery + destination EUI64. No
  // network-only fallback if the NCP cannot protect a ZCL request for this IEEE.
  private const int ProtectedDirect = 0x0960;

  private static byte[] ReadAttributes(DeviceLink link, int node, byte endpoint, int cluster, byte tsn, byte[] attributes) {
    var request = new byte[3 + attributes.Length];
    request[0] = 0x10; request[1] = tsn;
    Array.Copy(attributes,0,request,3,attributes.Length);
    return Exchange(link,node,Ha,cluster,endpoint,ProtectedDirect,tsn,request,cluster,
      p => p.Length >= 6 && (p[0] & 0xEF) == 8 && p[1] == tsn && p[2] == 1,true);
  }

  private static bool DoorFingerprint(byte[] response) {
    if (response == null) return false;
    bool manufacturer = false, model = false;
    for (int i = 3; i < response.Length;) {
      if (i + 5 > response.Length || response[i+2] != 0 || response[i+3] != 0x42) return false;
      int attribute = U16(response,i), size = response[i+4];
      if (size == 255 || i + 5 + size > response.Length) return false;
      string value = System.Text.Encoding.UTF8.GetString(response,i+5,size);
      if (attribute == 4 && !manufacturer && value == "PetSafe") manufacturer = true;
      else if (attribute == 5 && !model && value == "APA11-113808") model = true;
      else return false;
      i += 5 + size;
    }
    return manufacturer && model;
  }

  private static int ReadSingle(DeviceLink link, int node, byte endpoint, int cluster, byte tsn, byte attribute, byte type) {
    byte[] reply = ReadAttributes(link,node,endpoint,cluster,tsn,new byte[] {attribute,0});
    return reply != null && reply.Length == 8 && U16(reply,3) == attribute && reply[5] == 0 && reply[6] == type ? reply[7] : -1;
  }

  private static void PetSafeDevice(DeviceLink link, Report report, string operation, string ieee, byte endpoint,
      Func<bool> authorize, int? fixtureTsn) {
    report.stage = "device_unconfirmed";
    byte[] address = new byte[8];
    for (int i = 0; i < 8; ++i) {
      if (ieee == null || ieee.Length != 16 || !Byte.TryParse(ieee.Substring(i*2,2),
          System.Globalization.NumberStyles.HexNumber,System.Globalization.CultureInfo.InvariantCulture,out address[i])) return;
    }
    var transaction = new byte[1];
    if (fixtureTsn.HasValue) transaction[0] = (byte)fixtureTsn.Value;
    else using (var random = System.Security.Cryptography.RandomNumberGenerator.Create()) random.GetBytes(transaction);
    byte tsn = transaction[0];
    byte[] candidate = link.Command(0x60,address,2);
    if (candidate == null) return;
    int node = U16(candidate,0);
    if (node == 0 || node >= 0xFFF8) return;
    byte lookupTsn = tsn++;
    // The NCP table only supplies a candidate. A fresh IEEE_address_rsp from
    // that short address must repeat both addresses before any ZCL traffic.
    if (Exchange(link,node,0,1,0,0x0140,lookupTsn,new byte[] {lookupTsn,(byte)node,(byte)(node >> 8),0,0},0x8001,
        p => p.Length == 12 && p[0] == lookupTsn && p[1] == 0 && Hex(p,2,8) == ieee && U16(p,10) == node) == null) return;
    if (!Mapping(link,node,ieee)) { report.stage = "identity_mismatch"; return; }
    var fingerprint = ReadAttributes(link,node,endpoint,0,tsn++,new byte[] {4,0,5,0});
    if (fingerprint == null) return;
    if (!DoorFingerprint(fingerprint)) {
      report.stage = "identity_mismatch"; return;
    }
    if (authorize == null || !authorize()) { report.stage = "authorization_denied"; return; }
    bool control = operation != "read";
    bool acknowledged = false;
    byte command = (byte)(operation == "unlock" ? 1 : 0);
    if (control) {
      if (!Mapping(link,node,ieee)) { report.stage = "identity_mismatch"; return; }
      report.stage = "command_unconfirmed";
      byte commandTsn = tsn++;
      // No PIN, mode change, retry of the ZCL command, or implicit actuation.
      var reply = Exchange(link,node,Ha,DoorLock,endpoint,ProtectedDirect,commandTsn,new byte[] {0x11,commandTsn,command},DoorLock,
        p => p.Length == 4 && (p[0] & 0xEF) == 9 && p[1] == commandTsn && p[2] == command,true);
      acknowledged = reply != null && reply[3] == 0;
    }
    int battery = control ? -1 : ReadSingle(link,node,endpoint,1,tsn++,0x20,0x20);
    int lockState = ReadSingle(link,node,endpoint,DoorLock,tsn++,0,0x30);
    bool batteryKnown = battery > 0 && battery < 255;
    bool lockKnown = lockState >= 0 && lockState <= 2;
    if (!batteryKnown && !lockKnown) return;
    if (!Mapping(link,node,ieee)) { if (!control) report.stage = "identity_mismatch"; return; }
    report.ieee = ieee; report.endpoint = endpoint;
    if (batteryKnown) report.batteryVolts = battery / 10.0;
    if (lockKnown) report.lockState = lockState == 1 ? "locked" : lockState == 2 ? "unlocked" : "not_fully_locked";
    if (!control) report.stage = "read_verified";
    else if (acknowledged && lockState == (command == 0 ? 1 : 2)) report.stage = "command_verified";
  }

  // The well-known Zigbee HA trust center link key. It is public by design.
  private static readonly byte[] JoiningKey = System.Text.Encoding.ASCII.GetBytes("ZigBeeAlliance09");

  private static bool CloseJoining(DeviceLink link) {
    bool closed = CommandOk(link.Command(0x22,new byte[] {0},1));
    bool denying = CommandOk(link.Command(0x55,new byte[] {0,3},1));
    byte[] policy = link.Command(0x56,new byte[] {0},2);
    return closed && denying && CommandOk(policy) && policy[1] == 3;
  }

  private static void PairDoor(DeviceLink link, Func<byte[],bool> write, Report report, Func<bool> authorize,
      int? fixtureTsn, int windowMs) {
    report.stage = "join_close_unconfirmed";
    if (!CloseJoining(link)) return;
    report.joinClosed = true;
    // getKey(TRUST_CENTER_LINK_KEY). A network formed with any other key cannot
    // admit this door. The key is compared here and never reported.
    report.stage = "network_unconfirmed";
    byte[] key = Step(report,"join_key",link.Command(0x6A,new byte[] {1},37));
    if (!CommandOk(key)) { TraceFailedStep(link,report,"pair"); return; }
    bool standard = true;
    for (int i = 0; i < JoiningKey.Length; ++i) standard &= key[4+i] == JoiningKey[i];
    Array.Clear(key,0,key.Length);
    if (!standard) { report.stage = "network_key_unsupported"; return; }
    if (authorize == null || !authorize()) { report.stage = "authorization_denied"; return; }
    report.joinClosed = null;
    link.Clear();
    byte[] joined = null;
    var trace = new JoinTrace();
    try {
      // The radio also expires the permit itself if this process is stopped.
      if (CommandOk(link.Command(0x55,new byte[] {0,1},1)) && CommandOk(link.Command(0x22,new byte[] {60},1))) {
        report.joinOpened = true;
        var window = Stopwatch.StartNew();
        joined = link.WaitForJoin(windowMs, trace);
        trace.windowMs = window.ElapsedMilliseconds;
        trace.fault = link.Fault;
      }
    } finally {
      if (CloseJoining(link)) report.joinClosed = true;
      // Resetting the radio stops the network, which is the remaining way to
      // shut the window when the commands above are not confirmed.
      else write(new byte[] {0x1A,0xC0,0x38,0xBC,0x7E});
      if (report.joinOpened == true) {
        link.Drain(trace);
        report.join_trace = trace.Text(report.channel, report.child_slots);
      }
    }
    if (report.joinClosed != true) { report.stage = "join_not_closed"; return; }
    if (report.joinOpened != true) { report.stage = "join_unconfirmed"; return; }
    if (joined == null) { report.stage = link.Fault == null ? "no_device" : "join_unconfirmed"; return; }
    string ieee = Hex(joined,5,8);
    // A newly joined sleepy door can miss the first request. Reads are safe to repeat.
    for (int attempt = 0; attempt < 3; ++attempt) {
      if (!fixtureTsn.HasValue) System.Threading.Thread.Sleep(2000);
      link.Clear();
      PetSafeDevice(link,report,"read",ieee,12,() => true,fixtureTsn);
      if (report.stage != "device_unconfirmed") break;
    }
    if (report.stage == "read_verified") report.stage = report.lockState == null ? "read_unconfirmed" : "paired";
  }

  private static void FormNetwork(DeviceLink link, Report report, byte[] fixtureIdentity) {
    report.stage = "formation_unconfirmed";
    report.network_state = null;
    // A centralized network with a random network key and the public Zigbee
    // joining key, which the door needs. Joining stays closed in this operation.
    byte[] security = new byte[43], parameters = new byte[20];
    using (var random = System.Security.Cryptography.RandomNumberGenerator.Create()) {
      byte[] keys = new byte[16];
      random.GetBytes(keys);
      Array.Copy(JoiningKey, 0, security, 2, JoiningKey.Length);
      Array.Copy(keys, 0, security, 18, keys.Length);
      Array.Clear(keys, 0, keys.Length);
      random.GetBytes(parameters);
    }
    if (fixtureIdentity != null) Array.Copy(fixtureIdentity, parameters, 10);
    security[0] = 0x04; security[1] = 0x0B; // Global TC link key, both keys present, encrypted key transport.
    parameters[9] &= 0x7F; // Avoid reserved PAN IDs.
    parameters[10] = 5;
    parameters[11] = 15;
    Array.Clear(parameters, 12, 8);
    parameters[17] = 0x80; // Channel 15 in the little-endian channel mask.
    bool securityReady;
    try {
      report.formation_step = "set_join_policy";
      if (!CommandOk(link.Command(0x55, new byte[] {0,3}, 1))) return;
      report.formation_step = "set_security";
      securityReady = CommandOk(link.Command(0x68, security, 1));
    }
    finally { Array.Clear(security, 0, security.Length); }
    if (!securityReady) return;
    report.formation_step = "form_network";
    if (!CommandOk(link.Command(0x1E, parameters, 1))) return;
    report.formation_step = "wait_network_up";
    // formNetwork's synchronous success can precede the NETWORK_UP callback.
    // Poll read-only state a few times; never replay formation.
    bool up = false;
    var settling = Stopwatch.StartNew();
    while (settling.ElapsedMilliseconds < 2400) {
      byte[] state = link.Command(0x18, new byte[0], 1);
      if (state == null) return;
      if (state[0] == 2) { up = true; break; }
      if (state[0] > 1) return;
      System.Threading.Thread.Sleep(150);
    }
    if (!up) return;
    report.formation_step = "close_joining";
    if (!CommandOk(link.Command(0x22, new byte[] {0}, 1))) return;
    report.formation_step = "verify_parameters";
    byte[] actual = link.Command(0x28, new byte[0], 22);
    if (!CommandOk(actual) || actual[1] != 1 || actual[13] != parameters[11]) return;
    for (int i = 0; i < 10; ++i) if (actual[i + 2] != parameters[i]) return;
    report.network_identity = CoordinatorNetwork(actual);
    report.network_state = "saved";
    report.stage = "formation_verified";
    report.formation_step = "complete";
  }

  public static Report InspectVersion(Stream stream, Stream sent, int sequence, bool checkNetwork, bool failVersionAck, byte[] formationFixtureIdentity, bool allowFormation, bool replaceNetwork = false) {
    var report = InspectReply(stream);
    ConfirmVersion(stream.ReadByte, frame => {
      sent.Write(frame, 0, frame.Length);
      return !failVersionAck || frame[0] != 0x81;
    }, report, sequence, checkNetwork, formationFixtureIdentity != null, formationFixtureIdentity, () => allowFormation, false, replaceNetwork);
    return report;
  }

  public static Report InspectSecurity(Stream stream, Stream sent, int sequence) {
    var report = InspectReply(stream);
    ConfirmVersion(stream.ReadByte, frame => { sent.Write(frame, 0, frame.Length); return true; },
      report, sequence, true, readIdentity: true);
    return report;
  }

  public static int[] InspectEvents(Stream stream, Stream sent, int sequence) {
    // Fixture starts immediately after the Version exchange, like DeviceLink.
    var link = new DeviceLink(stream.ReadByte, frame => { sent.Write(frame, 0, frame.Length); return true; }, sequence, new Report());
    if (!CommandOk(link.Command(0x69, Empty, 11)) || !CommandOk(link.Command(0x56, new byte[] {0}, 2))) return null;
    var result = new int[3];
    for (int i = 0; i < result.Length; i++) {
      var callback = link.Wait(frame => frame[2] == 0x19 && frame.Length == 4 ? frame : null, 1000, 0);
      if (callback == null) return null;
      result[i] = callback[3];
    }
    return result;
  }

  private static void ReadReply(Func<int> next, Report report, int sequence = -1) {
    var elapsed = Stopwatch.StartNew();
    int count = 0, attempts = 0;
    bool version = sequence >= 0;
    int deadline = version ? 1500 : 2800;
    var frame = new byte[version ? 10 : 5];
    report.stage = version ? "version_read" : "read_reply";
    if (version) report.version_bytes_read = 0;
    else report.bytes_read = report.rejected_frames = 0;
    bool escaping = false, invalid = false;
    for (; attempts < 512 && elapsed.ElapsedMilliseconds < deadline; attempts++) {
      int b = next();
      if (b == -2) continue;
      if (b < 0) {
        if (report.win32_error.HasValue) return;
        break; // End of an in-memory fixture; live idle reads return -2.
      }
      if (version) report.version_bytes_read++;
      else {
        report.bytes_read++;
        if (!report.first_byte_ms.HasValue) report.first_byte_ms = (int)elapsed.ElapsedMilliseconds;
      }
      if (b == 0x7E || b == 0x1A) {
        if (version && b == 0x7E && !escaping && !invalid && count == frame.Length &&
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
    report.stage = version ? "version_unconfirmed" : report.bytes_read == 0 ? "no_bytes" : "unexpected_reply";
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
ConvertTo-Json -Depth 4 -Compress -InputObject ([RoostSerialInventory]::Probe($id, $port, ($env:ROOST_ZIGBEE_NETWORK -cin @('check','create','replace')), ($env:ROOST_ZIGBEE_NETWORK -cin @('create','replace')), '', '', '', 0, ($env:ROOST_ZIGBEE_NETWORK -ceq 'replace')))
`;

const petSafeCommand = zigbeeWindowsSupport + String.raw`
$id = $env:ROOST_ZIGBEE_INSTANCE
$port = $env:ROOST_ZIGBEE_PORT
$op = $env:ROOST_PETSAFE_OPERATION
$net = $env:ROOST_PETSAFE_NETWORK
$ieee = $env:ROOST_PETSAFE_IEEE
$ep = $env:ROOST_PETSAFE_ENDPOINT
if ($id -notmatch '^USB\\VID_10C4&PID_8A2A&MI_01\\[^\\]+$' -or $port -cnotmatch '^COM[1-9][0-9]{0,4}$' -or
    $net -cnotmatch '^[0-9a-f]{16}$' -or $op -cnotin @('pair','read','lock','unlock') -or
    ($op -cne 'pair' -and ($ieee -cnotmatch '^[0-9a-f]{16}$' -or $ep -cne '12'))) { throw 'Invalid PetSafe target' }
ConvertTo-Json -Compress -InputObject ([RoostSerialInventory]::Probe($id, $port, $false, $false, $op, $net, $ieee, [int]$ep))
`;

const formationGate = 'ROOST_ZIGBEE_FORMATION_GATE';

export async function runZigbeeWindows(command: string, env?: Record<string, string>, timeout = 7_000, authorizeFormation?: () => Promise<void>): Promise<string> {
  const windows = process.env.SystemRoot;
  if (!windows) throw new Error('Missing system directory');
  const executable = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Preserve the general command budget. The fixed, bundled Zigbee source
  // may exceed it, but its per-operation/fixture suffix is independently bounded.
  const maxCommand = command.startsWith(zigbeeWindowsSupport) ? zigbeeWindowsSupport.length + 16_000 : 32_000;
  if (command.length > maxCommand) throw new Error('Zigbee Windows command is too long');
  // Keep the fixed bootstrap on the command line; the bundled script outgrew Windows' argv limit.
  const bootstrap = "& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))))";
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(bootstrap, 'utf16le').toString('base64')];
  const child = promisify(execFile)(executable, args,
    {windowsHide:true, timeout, maxBuffer:64 * 1024, ...(env && {env:{...process.env,...env}})});
  child.child.stdin?.on('error', () => {}); // Process failure is reported by execFile.
  const source = Buffer.from(command, 'utf16le').toString('base64')+'\n';
  if (authorizeFormation) {
    let pending = '', answered = false;
    child.child.stdout?.setEncoding('utf8').on('data',(chunk: string) => {
      if (answered) return;
      pending += chunk;
      const end = pending.indexOf('\n');
      if (end < 0 && pending.length <= formationGate.length + 1) return;
      answered = true;
      if (end < 0 || pending.slice(0,end).trimEnd() !== formationGate) { child.child.stdin?.end(); return; }
      let settled = false;
      const answer = (allowed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        child.child.stdin?.end(allowed ? 'proceed\n' : 'deny\n');
      };
      const deadline = setTimeout(() => answer(false), 1_500);
      deadline.unref();
      void Promise.resolve().then(authorizeFormation).then(() => answer(true), () => answer(false));
    });
    child.child.stdin?.write(source);
  } else child.child.stdin?.end(source);
  const {stdout} = await child;
  const text = stdout.trim();
  return authorizeFormation ? text.replace(/^ROOST_ZIGBEE_FORMATION_GATE\r?\n/,'') : text;
}

const wireIdentity = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value) &&
  value !== '0000000000000000' && value !== 'ffffffffffffffff';

export function zigbeeSecuritySnapshot(value: unknown): ZigbeeSecuritySnapshot | undefined {
  if (!value || typeof value !== 'object') return;
  const raw = value as Record<string,unknown>;
  const {state, policy, distributed, link_key_present, hashed_link_key, decision} = raw;
  const label = typeof decision === 'number' && Number.isInteger(decision) ? trustCenterDecisions[decision] : undefined;
  return {
    state:state === 'verified' && typeof distributed === 'boolean' && typeof link_key_present === 'boolean' && typeof hashed_link_key === 'boolean' ?
      {status:'verified',trust_center:distributed ? 'distributed' : 'centralized',link_key_present,hashed_link_key} : {status:'unavailable'},
    trust_center_policy:policy === 'verified' && label ? {status:'verified',decision:label} :
      {status:policy === 'unrecognized' || policy === 'verified' ? 'unrecognized' : 'unavailable'},
  };
}

const petSafeStages = new Set(['coordinator_unsupported','endpoint_unavailable','network_unconfirmed','network_mismatch',
  'join_close_unconfirmed','network_key_unsupported','authorization_denied','invalid_target','device_unconfirmed',
  'identity_mismatch','paired','no_device','join_unconfirmed','join_not_closed','read_unconfirmed','read_verified','command_unconfirmed','command_verified']);

export async function runPetSafeZigbee(target: ZigbeeTarget, command: PetSafeZigbeeCommand,
  authorize: () => Promise<void>): Promise<PetSafeZigbeeResult> {
  if (process.platform !== 'win32') return {stage:'coordinator_unsupported'};
  if (!zigbeeInstance.test(target.instanceId) || !comPort.test(target.port) || !wireIdentity(command.network) ||
      !['pair','read','lock','unlock'].includes(command.kind) ||
      (command.kind !== 'pair' && (!wireIdentity(command.ieee) || command.endpoint !== 12))) return {stage:'invalid_target'};
  try {
    const report = JSON.parse(await runZigbeeWindows(petSafeCommand,{
      ROOST_ZIGBEE_INSTANCE:target.instanceId,ROOST_ZIGBEE_PORT:target.port,ROOST_PETSAFE_OPERATION:command.kind,
      ROOST_PETSAFE_NETWORK:command.network,ROOST_PETSAFE_IEEE:command.kind === 'pair' ? '' : command.ieee,
      ROOST_PETSAFE_ENDPOINT:command.kind === 'pair' ? '0' : String(command.endpoint),
    },command.kind === 'pair' ? 110_000 : 34_000,authorize));
    const result: PetSafeZigbeeResult = {stage:petSafeStages.has(report.stage) || Object.hasOwn(probeOutcomes,report.stage) ? report.stage : 'worker_failed'};
    // The log that receives this accepts only the worker's fixed trace grammar.
    if (command.kind === 'pair' && typeof report.join_trace === 'string') result.joinTrace = report.join_trace;
    if (report.network_identity !== command.network) return result;
    result.network = command.network;
    if (command.kind === 'pair') {
      if (report.joinOpened === true) result.joinOpened = true;
      if (report.joinClosed === true) result.joinClosed = true;
    }
    if (command.kind === 'pair' ? result.stage === 'paired' && wireIdentity(report.ieee) && report.endpoint === 12 :
        report.ieee === command.ieee && report.endpoint === command.endpoint) {
      result.ieee = report.ieee;
      result.endpoint = report.endpoint;
      if (Number.isFinite(report.batteryVolts) && report.batteryVolts > 0 && report.batteryVolts <= 25.4) result.batteryVolts = report.batteryVolts;
      if (['locked','unlocked','not_fully_locked'].includes(report.lockState)) result.lockState = report.lockState;
    }
    return result;
  } catch (error) {
    return {stage:typeof error === 'object' && error !== null && 'killed' in error && error.killed === true ? 'worker_timeout' : 'worker_failed'};
  }
}

async function windowsInventory(): Promise<unknown> {
  return JSON.parse(await runZigbeeWindows(inventoryCommand));
}

export const testZigbeeConnection: ZigbeeTest = async ({port, instanceId}, checkNetwork = false, createNetwork = false, authorizeFormation, replaceNetwork = false) => {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  if (process.platform !== 'win32' || !zigbeeInstance.test(instanceId) || !comPort.test(port)) return {stage:'check_port',elapsed_ms:elapsed()};
  try {
    const report = JSON.parse(await runZigbeeWindows(testCommand,{ROOST_ZIGBEE_PORT:port, ROOST_ZIGBEE_INSTANCE:instanceId,
      ROOST_ZIGBEE_NETWORK:checkNetwork ? (createNetwork ? (replaceNetwork ? 'replace' : 'create') : 'check') : 'skip'},createNetwork ? 18_000 : 9_000,authorizeFormation));
    if (!report || typeof report.stage !== 'string' || !Object.hasOwn(probeOutcomes,report.stage) ||
        !Number.isSafeInteger(report.elapsed_ms) || report.elapsed_ms < 0) throw new Error('Invalid Zigbee test response');
    // Forward only bounded numerical counters and known status labels, never worker output or exceptions.
    const result: ZigbeeProbe = {stage:report.stage,elapsed_ms:report.elapsed_ms};
    const limits = {win32_error:0x7fffffff,bytes_written:5,bytes_read:512,first_byte_ms:7000,rejected_frames:512,ash_version:255,ash_code:255,
      ezsp_version:255,stack_version:65535,version_bytes_read:512,network_bytes_read:4096} as const;
    for (const field of Object.keys(limits) as (keyof typeof limits)[]) {
      const value = report[field];
      if (Number.isSafeInteger(value) && value >= 0 && value <= limits[field]) result[field] = value;
    }
    if (report.read_limit === 'attempts' || report.read_limit === 'deadline') result.read_limit = report.read_limit;
    if (report.ash_frame === 'RSTACK' || report.ash_frame === 'ERROR') result.ash_frame = report.ash_frame;
    if (createNetwork && (result.stage === 'formation_unconfirmed' || result.stage === 'formation_verified') &&
        formationSteps.includes(report.formation_step)) result.formation_step = report.formation_step;
    if (checkNetwork && (report.network_state === 'saved' || report.network_state === 'none')) result.network_state = report.network_state;
    if (checkNetwork && result.network_state === 'saved' && result.ezsp_version === 4 && wireIdentity(report.network_identity) &&
        (result.stage === 'network_checked' || result.stage === 'formation_verified' || result.stage === 'formation_blocked')) result.network_identity = report.network_identity;
    if (checkNetwork && !createNetwork && result.stage === 'network_checked' && result.network_identity) result.security = zigbeeSecuritySnapshot(report.security);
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
