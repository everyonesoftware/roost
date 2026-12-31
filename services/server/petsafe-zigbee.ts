import type { DatabaseSync } from 'node:sqlite';
import { Problem, json, jsonBody } from './http.js';
import type { ZigbeeTarget } from './zigbee.js';
import type { DoorReport } from './zigbee-herdsman.js';
import type { RecordOperationalLog } from './operational-logs.js';

export const petSafePath = '/api/v1/settings/zigbee/petsafe';
export const petSafeReportingPath = `${petSafePath}/reporting`;
export const petSafeExistingPath = `${petSafePath}/existing`;
export const petSafePaths = [petSafePath, `${petSafePath}/pair`, `${petSafePath}/read`, `${petSafePath}/control`, petSafeReportingPath, petSafeExistingPath];
type LockState = 'locked' | 'unlocked' | 'not_fully_locked';
type Probe = {stage:string;network?:string;ieee?:string;endpoint?:number;batteryVolts?:number;lockState?:LockState;joinOpened?:boolean;joinClosed?:boolean;joinTrace?:string};
type Command = {kind:'pair';network:string} | ({network:string;ieee:string;endpoint:number} &
  ({kind:'read'|'lock'|'unlock'} | {kind:'configure_reporting'}));
export type PetSafeTransport = (target: ZigbeeTarget, command: Command, authorize: () => Promise<void>) => Promise<Probe>;
type Binding = {network:string;target:ZigbeeTarget};
type Observation = {battery_volts?:number;lock_state?:LockState;seen_at?:string};
type Door = Binding & {ieee:string;endpoint:number;observation:Observation};
const address = /^(?!0{16}$|f{16}$)[0-9a-f]{16}$/;
const instance = /^USB\\VID_10C4&PID_8A2A&MI_01\\[^\\]+$/i;
const com = /^COM[1-9][0-9]{0,4}$/;
const stable = (value: unknown): value is string => typeof value === 'string' && address.test(value);
// Match the APA11-113808 signature and the native worker's endpoint restriction.
const endpointValid = (value: unknown): value is 12 => value === 12;
const stages = new Set(['paired','read','controlled','no_device','join_unconfirmed','join_not_closed','identity_unconfirmed',
  'read_unconfirmed','control_unconfirmed','network_mismatch','network_key_unsupported','identity_mismatch','device_unconfirmed',
  'authorization_denied','changed','unsupported','worker_timeout','worker_failed','blocked']);

export function petSafeSettings(db: DatabaseSync, transport: PetSafeTransport, now = Date.now, herdsmanTarget?: ZigbeeTarget,
  verifyExisting?: (ieee: string, authorize: () => Promise<void>) => Promise<DoorReport | undefined>,
  record?: RecordOperationalLog) {
  const read = db.prepare("SELECT body FROM records WHERE kind='zigbee-petsafe' AND id=?");
  const save = db.prepare("INSERT INTO records(kind,id,body) VALUES ('zigbee-petsafe',?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body");
  const load = (key: string): unknown => {
    const value = read.get(key)?.body;
    if (typeof value !== 'string' && !(value instanceof Uint8Array)) return null;
    return JSON.parse(typeof value === 'string' ? value : Buffer.from(value).toString('utf8'));
  };
  const put = (key: string, value: Binding | Door) => save.run(key,JSON.stringify(value));
  const bindingValid = (value: unknown): value is Binding => {
    const b = value as Partial<Binding> | null;
    return !!b && stable(b.network) && typeof b.target?.port === 'string' && com.test(b.target.port) &&
      typeof b.target.instanceId === 'string' && b.target.instanceId.length <= 512 && (instance.test(b.target.instanceId) ||
        !!herdsmanTarget && herdsmanTarget.port === b.target.port && herdsmanTarget.instanceId === b.target.instanceId);
  };
  const door = (): Door | null => {
    const value = load('door');
    const d = value as Partial<Door> | null;
    return bindingValid(value) && d && stable(d.ieee) && endpointValid(d.endpoint) && d.observation ? d as Door : null;
  };
  const registeredNetwork = () => {
    const value = load('network');
    return bindingValid(value) ? value : null;
  };
  const canPair = (target: ZigbeeTarget, network: unknown) => {
    const registered = registeredNetwork();
    return !!registered && registered.network === network && registered.target.instanceId === target.instanceId && !door();
  };
  const recordNetwork = (target: ZigbeeTarget, network: unknown, replaced = false) => {
    const value = {target,network};
    if (!bindingValid(value)) return;
    // Only a confirmed replacement erases the old network, and its door with it.
    if (replaced) db.prepare("DELETE FROM records WHERE kind='zigbee-petsafe' AND id IN ('network','door')").run();
    // Otherwise keep the binding to an established network or a previously paired door.
    if (!registeredNetwork() && !door()) put('network',value);
  };
  function observation(result: Pick<Probe,'batteryVolts'|'lockState'>, seenAt: number): Observation | null {
    const value: Observation = {};
    if (typeof result.batteryVolts === 'number' && result.batteryVolts > 0 && result.batteryVolts <= 25.4) value.battery_volts = result.batteryVolts;
    if (result.lockState === 'locked' || result.lockState === 'unlocked' || result.lockState === 'not_fully_locked') value.lock_state = result.lockState;
    if (!Object.keys(value).length) return null;
    value.seen_at = new Date(seenAt).toISOString();
    return value;
  }
  let busy = false, controlReadAt: number | undefined;
  function mergeObservation(previous: Observation | undefined, reading: Observation): Observation {
    // A battery-only sample must not make a cached lock position look fresh.
    return {...previous,...reading,...(previous?.lock_state && !reading.lock_state && {seen_at:previous.seen_at})};
  }
  function receiveReport(result: DoorReport) {
    const saved = door();
    if (!saved || saved.network !== result.network || saved.ieee !== result.ieee || saved.endpoint !== result.endpoint ||
        saved.target.instanceId !== result.target.instanceId || saved.target.port !== result.target.port) return;
    const reading = observation(result,now());
    if (reading) {
      if (reading.lock_state) controlReadAt = undefined;
      put('door',{...saved,observation:mergeObservation(saved.observation,reading)});
    }
  }
  async function route(req: Request, path: string, guard: () => Promise<void>, findTarget: (id:string)=>ZigbeeTarget|undefined): Promise<Response> {
    const status = path === petSafePath;
    const method = status ? 'GET' : 'POST';
    await guard();
    if(req.method !== method) return new Response(null,{status:405,headers:{Allow:method,'Cache-Control':'no-store'}});
    const saved = door();
    if (status) return json({device:saved?.observation ?? null,...(herdsmanTarget && {reports:true})});
    if (busy) throw new Problem(429,'A PetSafe operation is already running');
    busy = true;
    try {
      if (path === petSafeExistingPath) {
        if (!herdsmanTarget || !verifyExisting || load('door')) throw new Problem(409,'Cannot add an already-joined PetSafe in this configuration');
        const {ieee,confirm} = await jsonBody(req,['ieee','confirm']);
        if (typeof ieee !== 'string' || confirm !== true || !/^(?:[0-9a-f]{2}:){7}[0-9a-f]{2}$|^(?:0x)?[0-9a-f]{16}$/i.test(ieee)) {
          throw new Problem(422,'Confirm the already-joined door and enter its Zigbee IEEE address');
        }
        const address = ieee.toLowerCase().replace(/^0x/,'').replaceAll(':','');
        if (!stable(address)) throw new Problem(422,'Enter a valid Zigbee IEEE address');
        const verified = await verifyExisting(address,guard);
        await guard();
        if (!verified || verified.ieee !== address || verified.endpoint !== 12 || !bindingValid(verified) ||
            verified.target.port !== herdsmanTarget.port || verified.target.instanceId !== herdsmanTarget.instanceId) return json({outcome:'unconfirmed',device:null});
        const reading = observation(verified,now());
        if (!reading?.lock_state) return json({outcome:'unconfirmed',device:null});
        put('door',{target:verified.target,network:verified.network,ieee:verified.ieee,endpoint:12,observation:reading});
        return json({outcome:'enrolled',device:reading});
      }
      const pair = path === `${petSafePath}/pair`, control = path === `${petSafePath}/control`, reporting = path === petSafeReportingPath;
      if (!pair && !control && !reporting && path !== `${petSafePath}/read`) throw new Problem(404,'Not found');
      if (reporting && !herdsmanTarget) throw new Problem(409,'PetSafe reporting configuration is not available');
      const {test_id,confirm,action} = await jsonBody(req,pair ? ['test_id','confirm'] : control ? ['action','confirm'] : reporting ? ['confirm'] : []);
      let target: ZigbeeTarget, command: Command;
      if (pair) {
        if (confirm !== true || typeof test_id !== 'string') throw new Problem(422,'Confirm pairing for a scanned coordinator');
        const scanned = findTarget(test_id), network = registeredNetwork();
        if (!scanned || !network || !canPair(scanned,network.network)) throw new Problem(409,'A fresh scan of the Roost-created network is required');
        target = scanned;
        command = {kind:'pair',network:network.network};
      } else {
        if (!saved) throw new Problem(409,'Pair the PetSafe door before checking it');
        if (control && (confirm !== true || (action !== 'lock' && action !== 'unlock'))) throw new Problem(422,'Confirm the exact door action');
        if (control && (controlReadAt === undefined || now() - controlReadAt > 60_000 || now() < controlReadAt)) throw new Problem(409,'Read the current lock position before attempting control');
        if (reporting && confirm !== true) throw new Problem(422,'Confirm PetSafe reporting setup');
        target = saved.target;
        command = {kind:reporting ? 'configure_reporting' : control ? action as 'lock'|'unlock' : 'read',network:saved.network,ieee:saved.ieee,endpoint:saved.endpoint};
      }
      await guard();
      controlReadAt = undefined;
      let result: Probe;
      try { result = await transport(target,command,guard); }
      catch { result = {stage:'worker_failed'}; }
      if (pair) record?.('petsafe-pairing',`stage=${result.stage}${result.joinTrace ? ` ${result.joinTrace}` : ''}`);
      if (reporting) {
        await guard();
        return json({outcome:result.stage === 'reporting_configured' ? 'configured' : 'unconfirmed'});
      }
      const stage = stages.has(result.stage) ? result.stage : 'unconfirmed';
      const seenAt = now(), reading = observation(result,seenAt);
      const identityMatches = result.network === command.network && stable(result.ieee) && endpointValid(result.endpoint) &&
        (command.kind === 'pair' || result.ieee === command.ieee && result.endpoint === command.endpoint);
      const pairing = pair ? {
        identity_verified: identityMatches && stage === 'paired',
        lock_state_read: identityMatches && stage === 'paired' && reading?.lock_state !== undefined,
        join_opened: result.joinOpened === true,
        join_closed: result.joinClosed === true,
      } : undefined;
      const confirmed = identityMatches && reading !== null && (pairing ? pairing.lock_state_read && pairing.join_opened && pairing.join_closed :
        control ? stage === 'controlled' && reading.lock_state === (action === 'lock' ? 'locked' : 'unlocked') : stage === 'read');
      // A verified observation is still useful when it cannot confirm actuation.
      const readbackVerified = control && identityMatches && !!reading?.lock_state &&
        (stage === 'controlled' || stage === 'control_unconfirmed');
      if (confirmed || readbackVerified) {
        put('door',{target,network:command.network,ieee:result.ieee!,endpoint:result.endpoint!,observation:mergeObservation(door()?.observation,reading)});
        if (command.kind === 'read' && reading.lock_state) controlReadAt = seenAt;
      }
      // Reauthorize disclosure after the device operation, even if it already completed.
      await guard();
      return json({outcome:confirmed ? 'confirmed' : 'unconfirmed',stage,device:door()?.observation ?? null,
        ...(control && {readback_verified:readbackVerified}),
        ...(pairing && {join_closed:pairing.join_closed,pairing})});
    } finally { busy = false; }
  }
  return {canPair,recordNetwork,route,receiveReport};
}
