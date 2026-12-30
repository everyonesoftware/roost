// Node 24, Windows, from this checkout. No arguments: USB inventory only.
// --resume restarts Zigbee and resumes saved settings; may interrupt a controller.
// --resume --joined EUI64 also reads an ALREADY joined PetSafe APA11-113808.
// Use 16 hex digits in conventional display order, not a setup code.
import * as radio from '../services/server/zigbee.ts';

// Compile a diagnostic-only copy of the Windows worker. Keep the serial,
// version and network identity checks, omit pairing, formation and door I/O.
function preflightWorker() {
  const source = radio.zigbeeWindowsSupport;
  const start = source.indexOf('    if (operation == "pair")');
  const end = source.indexOf('  public static Report InspectVersion(');
  if (start < 0 || end <= start) throw new Error('Unexpected worker layout');
  // Drop the confirmed network replacement branch too; preflight never changes a network.
  const script = source.slice(0,start).replace(/ +if \(replaceNetwork &&[\s\S]*?(?= +if \(report\.stage != "network_checked")/,'').replace('public sealed class Report {',
    'public sealed class Report { public int? children, neighbors;') + `
    report.stage = "unconfirmed";
    // EZSP v4 getCurrentSecurityState: status, 16-bit flags, TC address. No keys.
    byte[] security = link.Command(0x69,Empty,11);
    if (CommandOk(security)) report.stage = (security[1] & 0x84) == 0x84 ? "hashed_link_keys" : "not_reported_as_hashed";
    // Local table counts only. Do not return addresses or scan other networks.
    byte[] family = link.Command(0x29,Empty,11);
    if (family != null) report.children = family[0];
    byte[] neighbors = link.Command(0x7A,Empty,1);
    if (neighbors != null) report.neighbors = neighbors[0];
  }
  private static void FormNetwork(DeviceLink link, Report report, byte[] ignored) { throw new InvalidOperationException(); }
` + source.slice(end) + `
$r = [RoostSerialInventory]::Probe($env:ROOST_ZIGBEE_INSTANCE,$env:ROOST_ZIGBEE_PORT,$false,$false,'preflight',$env:ROOST_PETSAFE_NETWORK,'',0)
ConvertTo-Json -Compress -InputObject @{security=$r.stage;children=$r.children;neighbors=$r.neighbors}
`;
  if (/link\.Command\(0x(?:20|22|68)|link\.Command\(0x55,(?!\s*new byte\[\] \{0,3\})|PetSafeDevice\(link/.test(script)) throw new Error('Unexpected worker operations');
  return script;
}

export async function check(args, api = radio) {
  const [resume, joined, address] = args;
  const preflight = args.length === 2 && joined === '--preflight';
  if (args.length && (resume !== '--resume' || (args.length !== 1 && !preflight &&
      !(args.length === 3 && joined === '--joined' && /^[a-f\d]{16}$/i.test(address))))) {
    throw new Error('Usage: node scripts/check-dog-door.mjs [--resume [--preflight | --joined EUI64]]');
  }
  const {coordinators} = await api.createZigbeeDiscovery()();
  const [target] = coordinators;
  if (coordinators.length !== 1 || !target.port || !target.instanceId) {
    throw new Error('Expected one available HUSBZB-1 Zigbee interface.');
  }
  const report = {radio: target.model, port: target.port, door: 'not tested'};
  if (!resume) return report;
  const probe = await api.testZigbeeConnection(target, true, false);
  const {stage, ezsp_version, stack_version, network_identity: network} = probe;
  Object.assign(report, {stage, ezsp_version, stack: stack_version?.toString(16),
    network: probe.network_state ?? 'unknown', pairing: 'not attempted'});
  if (stage !== 'network_checked' || probe.network_state !== 'saved' || !network ||
      ezsp_version !== 4 || stack_version !== 0x5410) return report;
  if (preflight) {
    const status = JSON.parse(await api.runZigbeeWindows(preflightWorker(), {
      ROOST_ZIGBEE_INSTANCE:target.instanceId, ROOST_ZIGBEE_PORT:target.port, ROOST_PETSAFE_NETWORK:network,
    }, 15000));
    report.security = ['hashed_link_keys','not_reported_as_hashed'].includes(status?.security) ? status.security : 'unconfirmed';
    const count = n => Number.isInteger(n) && n >= 0 && n < 255 ? n : 'unknown';
    report.directChildren = count(status?.children);
    report.neighbors = count(status?.neighbors);
    return report;
  }
  if (!address) return report;

  const ieee = address.toLowerCase().match(/../g).reverse().join('');
  const result = await api.runPetSafeZigbee(target, {kind:'read', network, ieee, endpoint:12}, async () => {});
  report.door = 'read unconfirmed';
  report.readStage = result.stage;
  if (result.stage === 'read_verified' && result.network === network && result.ieee === ieee &&
      result.endpoint === 12 && (result.lockState || result.batteryVolts)) {
    Object.assign(report, {door:'PetSafe responded', lock:result.lockState, batteryVolts:result.batteryVolts});
  }
  return report;
}

if (import.meta.main) {
  try {
    const report = await check(process.argv.slice(2));
    console.log(JSON.stringify(report, null, 2));
    if (process.argv[3] === '--preflight') process.exitCode = !report.security || report.security === 'unconfirmed' ? 2 : 0;
    else if (process.argv.length > 3 && report.door !== 'PetSafe responded') process.exitCode = 2;
    else if (process.argv.length > 2 && report.stage !== 'network_checked') process.exitCode = 1;
  } catch (error) {
    console.error(/^(Usage:|Expected one)/.test(error.message) ? error.message : 'Zigbee check failed.');
    process.exitCode = 1;
  }
}
