import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { json, jsonBody, Problem } from './http.js';
import { forgetMysaDevice } from './home.js';
import { MysaPairingFailure, type MysaAdapter, type MysaCandidate, type MysaEndpoint, type MysaPairing, type MysaReading } from './mysa.js';
import { deviceReadLog, type RecordOperationalLog } from './operational-logs.js';
import type { StateObservation } from './state-automation-home.js';

const prefix = '/api/v1/integrations/mysa/';
const physical = /^mysa\.[a-f0-9]{32}$/;
const scanLife = 5 * 60_000;
const retryLife = 60_000;
const maxDevices = 4;
const idFor = (endpoint: MysaEndpoint) => 'mysa.' + createHash('sha256').update(endpoint.id.toUpperCase()).digest('hex').slice(0, 32);
const equalEndpoint = (a: MysaEndpoint, b: MysaEndpoint) => a.id === b.id && a.address === b.address && a.port === b.port && a.featureFlags === b.featureFlags;
const validName = (name: string) => !!name && Buffer.byteLength(name) <= 120 && !/[\p{Cc}\p{Cs}]/u.test(name);
const genericName = 'Mysa thermostat';
const compactId = (value: string) => value.replace(/[:\s-]/g,'').toUpperCase();
const containsId = (value: string, candidate: MysaCandidate) => compactId(value).includes(compactId(candidate.endpoint.id));
function discoveryName(candidate: MysaCandidate) {
  const name = candidate.name.trim();
  // Keep the advertised name, not a label derived from the HomeKit accessory ID.
  return validName(name) && !containsId(name,candidate) && !/^mysa$/i.test(name) ? name : genericName;
}
const pendingName = (name:string | undefined, candidate?:MysaCandidate) =>
  name && !/^Mysa thermostat · [0-9A-F]{6}$/.test(name) ? name : candidate ? discoveryName(candidate) : genericName;
const discoveryModel = (candidate:MysaCandidate) => candidate.model && validName(candidate.model) && !containsId(candidate.model,candidate)
  ? candidate.model : 'HomeKit';
type Profile = { id: number; role: string };
function observation(reading: MysaReading) {
  return {temperature_c:reading.temperatureC,humidity_percent:reading.humidityPercent,setpoint_c:reading.setpointC,
    current_mode:reading.currentMode,target_mode:reading.targetMode,display_units:reading.displayUnits,
    heating_threshold_c:reading.heatingThresholdC,cooling_threshold_c:reading.coolingThresholdC,
    target_humidity_percent:reading.targetHumidityPercent,fault:reading.fault,reported_model:reading.model,
    firmware_version:reading.firmwareVersion,hardware_revision:reading.hardwareRevision,reachable:true,last_seen_at:new Date().toISOString()};
}
export type MysaDevice = { id: string; name: string; provider: 'mysa'; kind: 'thermostat'; model: string;
  simulated: false; room: string; reachable: boolean } & Partial<Omit<ReturnType<typeof observation>,'reachable'>>;
type Binding = {endpoint: MysaEndpoint; pairing: MysaPairing};
type Receipt = {device: MysaDevice; binding: Binding};
type Phase = 'pairing' | 'paired' | 'unpairing' | 'unpaired';
type Scan = {id: string; session: string; expires: number; candidates: Map<string, MysaCandidate>};

const unpack = (body: unknown) => JSON.parse(body instanceof Uint8Array ? Buffer.from(body).toString() : String(body));
const privateSession = (req:Request) => createHash('sha256').update([req.headers.get('authorization'), req.headers.get('x-roost-session-context'), req.headers.get('cookie')].join('\n')).digest('hex');

export function mysaHome(db: DatabaseSync, adapter: MysaAdapter, { blocked, localOrigin, pollMs = 60_000, recordLog, observe }: {
  blocked: () => boolean; localOrigin: string; pollMs?: number; recordLog: RecordOperationalLog; observe?: StateObservation;
}) {
  const readLog = deviceReadLog('mysa',recordLog);
  const logPairing = (stage:string,outcome:string) => {
    const detail = `stage=${stage} outcome=${outcome}`;
    recordLog('mysa-pairing',detail);
    console.warn(`[Roost Mysa] ${detail}`);
  };
  // The SQLite file and its sidecars are verified as private by prepareDatabase.
  // Pairing keys are never stored in the public device record or logged.
  db.exec(`CREATE TABLE IF NOT EXISTS mysa_bindings (id TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS mysa_attempts (id TEXT PRIMARY KEY, phase TEXT NOT NULL, body BLOB) WITHOUT ROWID;`);
  const columns = db.prepare('PRAGMA table_info(mysa_attempts)').all();
  // Preserve unresolved attempts from the earlier id-only journal.
  if (!columns.some(column=>column.name === 'phase')) db.exec("ALTER TABLE mysa_attempts ADD COLUMN phase TEXT NOT NULL DEFAULT 'pairing'");
  if (!columns.some(column=>column.name === 'body')) db.exec('ALTER TABLE mysa_attempts ADD COLUMN body BLOB');
  const binding = db.prepare('SELECT body FROM mysa_bindings WHERE id=?');
  const all = db.prepare('SELECT id,body FROM mysa_bindings');
  const attempt = db.prepare('INSERT INTO mysa_attempts(id,phase,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET phase=excluded.phase,body=excluded.body');
  const savedAttempt = db.prepare('SELECT phase,body FROM mysa_attempts WHERE id=?');
  const confirmedAttempts = db.prepare("SELECT id FROM mysa_attempts WHERE phase IN ('paired','unpaired')");
  const pendingPairs = db.prepare("SELECT id,phase,body FROM mysa_attempts WHERE phase IN ('pairing','paired') ORDER BY id");
  const clearAttempt = db.prepare('DELETE FROM mysa_attempts WHERE id=?');
  const putBinding = db.prepare('INSERT INTO mysa_bindings(id,body) VALUES(?,?)');
  const deviceRow = db.prepare("SELECT body FROM records WHERE kind='device' AND id=?");
  const putDevice = db.prepare("INSERT INTO records(kind,id,body) VALUES('device',?,?)");
  const updateDevice = db.prepare("UPDATE records SET body=? WHERE kind='device' AND id=?");
  const scans = new Map<number, Scan>();
  const discovery = new Set<number>();
  const operations = new Set<string>();
  const retryUnpair = new Map<string,{session:string; expires:number}>();
  const active = new Set<Promise<unknown>>();
  const controller = new AbortController();
  let poll: Promise<void> | undefined;
  let epoch = 0;
  const getDevice = (id:string): MysaDevice | undefined => {
    const row = deviceRow.get(id);
    return row ? unpack(row.body) : undefined;
  };
  const getBinding = (id:string): Binding | undefined => {
    const row = binding.get(id);
    return row ? unpack(row.body) : undefined;
  };
  const stopped = () => controller.signal.aborted || blocked();
  const journal = (id:string,phase:Phase,body:unknown=null) => attempt.run(id,phase,body === null ? null : JSON.stringify(body));
  function finishConfirmed(id:string): MysaDevice | undefined {
    const receipt = savedAttempt.get(id);
    if (receipt?.phase === 'unpaired') {
      forgetMysaDevice(db,id);
      observe?.(id,'mysa');
      retryUnpair.delete(id);
      for (const [owner,scan] of scans) if (scan.candidates.has(id)) scans.delete(owner);
    } else if (receipt?.phase === 'paired') {
      const {device,binding:credentials}:Receipt = unpack(receipt.body);
      db.exec('BEGIN');
      try {
        putBinding.run(id,JSON.stringify(credentials));
        putDevice.run(id,JSON.stringify(device));
        clearAttempt.run(id);
        db.exec('COMMIT');
      } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
      return device;
    }
  }
  function finishRemoval(id:string) {
    try { finishConfirmed(id); }
    catch { return 'unpaired_pending_cleanup'; }
    return 'removed';
  }
  const track = <T>(job: Promise<T>) => {
    active.add(job);
    void job.then(() => active.delete(job), () => active.delete(job));
    return job;
  };
  const markUnconfirmed = (id:string) => {
    const device = getDevice(id);
    if (device?.reachable) updateDevice.run(JSON.stringify({...device,reachable:false}), id);
    return device;
  };
  for (const row of all.all()) markUnconfirmed(String(row.id));
  async function read(id: string, saved: Binding, atEpoch: number) {
    let reading: MysaReading | undefined;
    try {
      reading = await adapter.read(saved.endpoint, saved.pairing, controller.signal);
    } catch { /* No confirmed observation. */ }
    if (stopped() || atEpoch !== epoch || operations.has(id) || !binding.get(id)) return;
    if (!reading || !Number.isFinite(reading.temperatureC) ||
        (reading.humidityPercent !== null &&
          (!Number.isFinite(reading.humidityPercent) || reading.humidityPercent < 0 || reading.humidityPercent > 100))) {
      if (markUnconfirmed(id)) readLog.failed(id,reading ? 'mysa-sensor' : 'unconfirmed');
      observe?.(id,'mysa');
      return;
    }
    const device = getDevice(id);
    if (device) {
      const next = observation(reading);
      updateDevice.run(JSON.stringify({...device,...next}),id);
      readLog.confirmed(id);
      observe?.(id,'mysa',next,{known:device});
    }
  }
  function pollNow() {
    if (stopped() || poll) return;
    const atEpoch = epoch;
    poll = (async () => {
      for (const row of confirmedAttempts.all()) {
        const id = String(row.id);
        if (!operations.has(id)) {
          try { finishConfirmed(id); }
          catch { recordLog('mysa-finalize'); console.error('Roost could not finalize a confirmed Mysa operation'); }
        }
      }
      for (const row of all.all()) {
        const id = String(row.id);
        if (stopped() || atEpoch !== epoch) return;
        const phase = savedAttempt.get(id)?.phase;
        if (!operations.has(id) && phase !== 'unpairing' && phase !== 'unpaired') await read(id, unpack(row.body), atEpoch);
      }
    })().catch(() => { recordLog('mysa-poll'); console.error('Roost could not update Mysa observations'); }).finally(() => { poll = undefined; });
  }
  const timer = setInterval(pollNow,pollMs).unref();
  queueMicrotask(pollNow);
  const requireOwner = (profile: Profile) => {
    if (profile.role !== 'owner') throw new Problem(403,'Only the owner can discover, pair, or unpair Mysa thermostats');
    if (stopped()) throw new Problem(503,'Roost is not available for Mysa operations');
  };
  const isPrivateRequest = (req: Request) => {
    const url = new URL(req.url);
    return req.headers.get('origin') === url.origin && (url.protocol === 'https:' || url.origin === localOrigin);
  };
  const requirePrivateWrite = (req: Request) => {
    if (!isPrivateRequest(req)) {
      throw new Problem(403,'Pair or unpair Mysa from the direct Roost listener or configured HTTPS dashboard');
    }
  };

  async function routes(req: Request, path: string, profile: Profile, recheck: () => Promise<Profile>, extendDeadline: () => void): Promise<Response | null> {
    const kind = path.startsWith(prefix) ? path.slice(prefix.length) : '';
    const match = /^\/api\/v1\/devices\/([^/]+)$/.exec(path);
    let target: string | undefined;
    if (match && req.method === 'DELETE') {
      try { target = decodeURIComponent(match[1]); } catch { throw new Problem(400,'Invalid path'); }
    }
    const removing = target !== undefined && physical.test(target);
    if (kind !== 'discover' && kind !== 'import' && kind !== 'recovery' && !removing) return null;
    requireOwner(profile);
    if (!removing && req.method !== 'POST') return new Response(null,{status:405,headers:{Allow:'POST'}});
    const verifyOwner = async () => {
      const current = await recheck();
      if (current.id !== profile.id) throw new Problem(403,'The owner session changed');
      requireOwner(current);
    };
    const session = privateSession(req);
    if (kind === 'recovery') {
      requirePrivateWrite(req);
      const {id,action} = await jsonBody(req,['id','action']);
      if (typeof id !== 'string' || !physical.test(id) || (action !== 'status' && action !== 'check' && action !== 'forget' && action !== 'save')) {
        throw new Problem(422,'Choose a Mysa recovery action');
      }
      await verifyOwner();
      const phase = savedAttempt.get(id)?.phase;
      if (action === 'status' && phase === 'paired') return json({status:'paired_pending_save'});
      if (action === 'save') {
        if (operations.has(id)) throw new Problem(409,'This Mysa operation is in progress');
        if (phase === 'paired') {
          try { return json({status:'added',device:finishConfirmed(id)}); }
          catch { return json({status:'paired_pending_save'}); }
        }
        const device = getDevice(id);
        if (!phase && device && getBinding(id)) return json({status:'added',device});
        throw new Problem(409,'No confirmed Mysa pairing to save');
      }
      const saved = getBinding(id);
      if (!saved || !getDevice(id)) return json({status:'removed'});
      if (action === 'status') return json({status:phase === 'unpaired' ? 'unpaired_pending_cleanup' : phase === 'unpairing' ? 'unconfirmed' : 'normal'});
      if (operations.has(id)) throw new Problem(409,'This Mysa operation is in progress');
      if (phase === 'unpaired' && action === 'check') return json({status:finishRemoval(id)});
      if (phase !== 'unpairing') throw new Problem(409,'No unconfirmed Mysa removal to recover');
      retryUnpair.delete(id);
      if (action === 'forget') {
        epoch++;
        forgetMysaDevice(db,id);
        observe?.(id,'mysa');
        for (const [owner,scan] of scans) if (scan.candidates.has(id)) scans.delete(owner);
        return json({status:'forgotten'});
      }
      extendDeadline();
      operations.add(id);
      try {
        try { await adapter.read(saved.endpoint,saved.pairing,controller.signal); }
        catch { return json({status:'unconfirmed'}); }
        await verifyOwner();
        retryUnpair.set(id,{session,expires:Date.now()+retryLife});
        return json({status:'still_paired'});
      } finally { operations.delete(id); }
    }
    if (removing) {
      requirePrivateWrite(req);
      if (req.body) throw new Problem(400,'Device removal does not accept a body');
      const id = target!;
      const saved = getBinding(id);
      if (!saved || !getDevice(id)) throw new Problem(404,'Mysa thermostat not found');
      if (operations.has(id)) throw new Problem(409,'This Mysa operation is in progress');
      extendDeadline();
      operations.add(id);
      epoch++;
      try {
        await verifyOwner();
        const phase = savedAttempt.get(id)?.phase;
        if (phase === 'unpairing') {
          const retry = retryUnpair.get(id);
          if (retry?.session !== session || retry.expires <= Date.now()) throw new Problem(409,'Check the Mysa connection before retrying unpairing');
          retryUnpair.delete(id);
        }
        if (phase !== 'unpaired') {
          journal(id,'unpairing');
          markUnconfirmed(id);
          observe?.(id,'mysa');
          const confirm = () => journal(id,'unpaired');
          try { await adapter.unpair(saved.endpoint,saved.pairing,confirm); confirm(); }
          catch {
            if (savedAttempt.get(id)?.phase !== 'unpaired') {
              recordLog('mysa-unpair');
              throw new Problem(502,'HomeKit did not confirm unpairing. Roost kept the connection and its keys.');
            }
          }
        }
        const status = finishRemoval(id);
        return status === 'removed' ? json({id}) : json({id,status},202);
      } finally { operations.delete(id); }
    }
    if (kind === 'discover') {
      const {network_ids} = await jsonBody(req,['network_ids']);
      if (network_ids !== undefined && (!Array.isArray(network_ids) || network_ids.length > 16 ||
          network_ids.some(id => typeof id !== 'string' || id.length > 128) || new Set(network_ids).size !== network_ids.length)) {
        throw new Problem(422,'Choose networks from Roost’s network list');
      }
      if (discovery.has(profile.id) || operations.size) throw new Problem(409,'Another Mysa operation is in progress');
      for (const [id, scan] of scans) if (scan.expires < Date.now()) scans.delete(id);
      scans.delete(profile.id);
      discovery.add(profile.id);
      try {
        let found: MysaCandidate[] = [];
        let scanError: string | undefined;
        try { found = await adapter.discover(network_ids as string[] | undefined); }
        catch { recordLog('mysa-scan'); scanError = 'Could not scan for Mysa on the selected local networks'; }
        await verifyOwner();
        const candidates = new Map<string,MysaCandidate>();
        const conflicts = new Set<string>();
        for (const candidate of found.slice(0,128)) {
          const id = idFor(candidate.endpoint), previous = candidates.get(id);
          if (previous && (!equalEndpoint(previous.endpoint,candidate.endpoint) || previous.availableToPair !== candidate.availableToPair)) conflicts.add(id);
          candidates.set(id,candidate);
        }
        for (const id of candidates.keys()) if (conflicts.has(id) || binding.get(id)) candidates.delete(id);
        const pending = new Map(pendingPairs.all().flatMap(row=>{
          const id = String(row.id);
          const save = row.phase === 'paired';
          // An uncertain attempt can annotate a fresh result, but only a confirmed receipt can stand on its own.
          if (binding.get(id) || (!save && !candidates.has(id))) return [];
          const receipt = row.body ? unpack(row.body) : null;
          const name = (save ? receipt?.device?.name : receipt?.name) ?? '';
          return [[id, {name:save && validName(name) ? name : pendingName(validName(name) ? name : undefined,candidates.get(id)),
            flags:save ? {pairing_pending_save:true} : {pairing_unconfirmed:true}}] as const];
        }));
        const showLocalIp = isPrivateRequest(req);
        const devices = [...candidates].map(([id,candidate]) => ({id,
          name:pending.get(id)?.name ?? discoveryName(candidate), model:discoveryModel(candidate), kind:'thermostat',
          ...(showLocalIp && {local_ip:candidate.endpoint.address}),
          added:false, pairable:candidate.availableToPair && !pending.get(id)?.flags.pairing_pending_save,
          ...pending.get(id)?.flags}));
        for (const [id,{name,flags}] of pending) {
          if (!candidates.has(id)) devices.push({id,name,model:'HomeKit',kind:'thermostat',added:false,pairable:false,...flags});
        }
        if (scanError && ![...pending.values()].some(({flags})=>flags.pairing_pending_save)) throw new Problem(503,scanError);
        const scan = {id:randomUUID(), candidates, expires:Date.now()+scanLife, session};
        scans.set(profile.id,scan);
        return json({scan_id:scan.id,devices,...(scanError && {scan_error:scanError})});
      } finally { discovery.delete(profile.id); }
    }
    requirePrivateWrite(req);
    const {scan_id, devices} = await jsonBody(req,['scan_id','devices']);
    if (!Array.isArray(devices) || devices.length < 1 || devices.length > maxDevices) throw new Problem(422,'Select one to four Mysa thermostats');
    const picks = devices.map((pick:unknown) => {
      if (!pick || typeof pick !== 'object') throw new Problem(422,'Invalid Mysa selection');
      const {id,pin,room,name,...extra} = pick as Record<string,unknown>;
      if (typeof id !== 'string' || !physical.test(id) || typeof pin !== 'string' || (room !== undefined && room !== 'Unassigned') || Object.keys(extra).length) {
        throw new Problem(422,'Select a discovered Mysa and enter its setup code');
      }
      const code = /^\d{8}$/.test(pin) ? pin.replace(/^(\d{3})(\d{2})(\d{3})$/,'$1-$2-$3') : pin;
      if (!/^\d{3}-\d{2}-\d{3}$/.test(code)) throw new Problem(422,'Enter the eight-digit HomeKit setup code for every selection');
      const label = typeof name === 'string' ? name.trim() : undefined;
      if (name !== undefined && (!label || !validName(label))) throw new Problem(422,'Use a device name up to 120 UTF-8 bytes without control characters');
      return {id,code,label};
    });
    if (new Set(picks.map(pick=>pick.id)).size !== picks.length) throw new Problem(422,'Each Mysa can only be selected once');
    const scan = scans.get(profile.id);
    if (!scan || scan.id !== scan_id || scan.session !== session || scan.expires < Date.now() ||
        picks.some(({id})=>!scan.candidates.get(id)?.availableToPair || binding.get(id) || operations.has(id) || savedAttempt.get(id)?.phase === 'paired')) {
      throw new Problem(409,'Check for available Mysa thermostats again');
    }
    scans.delete(profile.id);
    extendDeadline();
    for (const {id} of picks) operations.add(id);
    const added = await Promise.all(picks.map(async ({id,code,label}):Promise<MysaDevice | 'pending_save' | null> => {
      const selected = scan.candidates.get(id)!;
      const attemptId = randomUUID().slice(0,8), started = performance.now();
      let observations = 0;
      const trace = (event:string) => {
        recordLog('mysa-pairing-trace',`attempt=${attemptId} elapsed=${Math.round(performance.now()-started)}ms ${event}`);
      };
      const failed = (step:string,outcome:string) => {
        trace(`step=${step} event=${outcome}`);
        logPairing(step,outcome);
      };
      let stage = 'discovery-recheck';
      try {
        trace(`step=${stage} event=phase`);
        const current = await adapter.verify(selected);
        if (!current?.availableToPair || !equalEndpoint(current.endpoint,selected.endpoint) || scans.has(profile.id)) {
          failed(stage,'not-confirmed');
          return null;
        }
        stage = 'owner-recheck';
        await verifyOwner();
        if (scans.has(profile.id) || discovery.has(profile.id)) { failed(stage,'not-confirmed'); return null; }
        stage = 'local-journal';
        const previous = savedAttempt.get(id);
        const priorName = previous?.phase === 'pairing' && previous.body ? unpack(previous.body)?.name : undefined;
        const device: MysaDevice = {id, name:label ?? pendingName(validName(priorName ?? '') ? priorName : undefined,selected),
          provider:'mysa', kind:'thermostat', model:discoveryModel(current),
          simulated:false, room:'Unassigned', reachable:false};
        journal(id,'pairing',{name:device.name});
        const confirm = (pairing:MysaPairing) => {
          journal(id,'paired',{device,binding:{endpoint:selected.endpoint,pairing}} satisfies Receipt);
          trace('step=local-journal event=saved');
        };
        try {
          trace('step=worker-start event=phase');
          const pairing = await adapter.pair(selected.endpoint,code,confirm,event=>{ if (observations++ < 40) trace(event); });
          if (savedAttempt.get(id)?.phase !== 'paired') confirm(pairing);
        } catch (error) {
          if (savedAttempt.get(id)?.phase !== 'paired') {
            const failure = error instanceof MysaPairingFailure ? error : new MysaPairingFailure('pairing','failed');
            failed(failure.stage,failure.outcome);
            return null;
          }
        }
        stage = 'local-save';
        const saved = finishConfirmed(id);
        if (saved) trace(`step=${stage} event=saved`);
        return saved ?? null;
      } catch {
        failed(stage,'failed');
        return savedAttempt.get(id)?.phase === 'paired' ? 'pending_save' : null;
      }
      finally { operations.delete(id); }
    }));
    const confirmed = added.filter(device=>device !== null && device !== 'pending_save');
    const unconfirmed = picks.filter(({id})=>savedAttempt.get(id)?.phase === 'pairing').map(({id})=>id);
    const pending_save = picks.filter((_,index)=>added[index] === 'pending_save').map(({id})=>id);
    pollNow();
    return confirmed.length || pending_save.length ? json({devices:confirmed,...(unconfirmed.length && {unconfirmed}),
      ...(pending_save.length && {pending_save})},confirmed.length ? 201 : 202) : json({
      error:unconfirmed.length ? 'Pairing not confirmed. Scan again before retrying.' : 'No Mysa was added. Check for available thermostats again.',unconfirmed,
    },409);
  }

  return {
    route: (req:Request,path:string,profile:Profile,recheck:()=>Promise<Profile>,extendDeadline:()=>void) => track(routes(req,path,profile,recheck,extendDeadline)),
    suspend() { epoch++; scans.clear(); retryUnpair.clear(); },
    async stop() { controller.abort(); clearInterval(timer); await Promise.allSettled(active); await poll; },
  };
}
