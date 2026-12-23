import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const zigbeeCoordinatorsPath = '/api/v1/settings/zigbee/coordinators';
const model = 'Nortek HUSBZB-1';
const maxCoordinators = 32;
export type ZigbeeDiscovery = () => Promise<{
  supported: boolean;
  coordinators: {model: typeof model; port: string | null}[];
}>;

// The CP210x dual-radio stick uses interface 1 for Zigbee and interface 0
// for Z-Wave. Windows may enumerate the interface even without a COM driver.
const inventoryCommand = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Import-Module (Join-Path $PSHOME 'Modules\PnpDevice\PnpDevice.psd1')
Add-Type -TypeDefinition @'
using System;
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
}
'@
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

async function windowsInventory(): Promise<unknown> {
  const windows = process.env.SystemRoot;
  if (!windows) throw new Error('Missing system directory');
  const {stdout} = await promisify(execFile)(join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(inventoryCommand, 'utf16le').toString('base64')],
    {windowsHide:true, timeout:7_000, maxBuffer:64 * 1024});
  return JSON.parse(stdout);
}

export function createZigbeeDiscovery(platform = process.platform, inventory = windowsInventory): ZigbeeDiscovery {
  return async () => {
    if (platform !== 'win32') return {supported:false, coordinators:[]};
    const rows = await inventory();
    if (!Array.isArray(rows) || rows.length > maxCoordinators) throw new Error('Invalid Windows USB inventory');
    const ports = new Map<string, string | null>();
    for (const row of rows) {
      if (typeof row?.InstanceId !== 'string' || !/^USB\\VID_10C4&PID_8A2A&MI_01\\[^\\]+$/i.test(row.InstanceId)) continue;
      const id = row.InstanceId.toUpperCase();
      const port = row.Status === 'OK' && typeof row.PortName === 'string' && /^COM[1-9][0-9]{0,4}$/i.test(row.PortName)
        ? row.PortName.toUpperCase() : null;
      ports.set(id, ports.has(id) && ports.get(id) !== port ? null : port);
    }
    const values = [...ports.values()];
    const unique = values.map(port => port !== null && values.indexOf(port) === values.lastIndexOf(port) ? port : null);
    const order = (port: string | null) => port === null ? Infinity : Number(port.slice(3));
    const coordinators = unique.sort((a, b) => order(a) - order(b)).map(port => ({model, port} as const));
    return {supported:true, coordinators};
  };
}
