import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DaikinNetworkSelection, DaikinReadFailure, type DaikinAdapter, type DaikinEndpoint, type DaikinReading } from './daikin.js';
import { json, jsonBody, Problem } from './http.js';
import { isKasaAddress, maxKasaNetworks } from './kasa.js';
import { deviceReadLog, type RecordOperationalLog } from './operational-logs.js';
import type { StateObservation } from './state-automation-home.js';

const prefix = '/api/v1/integrations/daikin/';
const physicalId = /^daikin\.[a-f0-9]{32}$/;
const lifetime = 120_000;
const maxSelection = 16;
const maxInventory = 128;
const model = 'Daikin heat pump';
const idFor = (key: string) => 'daikin.' + createHash('sha256').update(key).digest('hex').slice(0,32);
const encode = (body: unknown) => Buffer.from(JSON.stringify(body));
const parse = <T>(body: unknown): T => JSON.parse(Buffer.from(body as Uint8Array).toString('utf8')) as T;
const stale = () => new Problem(409,'The selection is no longer available. Scan again and review your devices.');
const ownerOnly = () => new Problem(403,'Only the owner can add devices');
const networkSelection = () => new Problem(422,'Select current local networks from this server');
const maintenance = () => new Problem(503,'Roost is in maintenance');
const methodNotAllowed = (allow: string) => new Response(null,{status:405,headers:{Allow:allow}});
type Session = {id:number; role:string};
type Binding = {key:string; address:string; enrollment:string};
type Device = DaikinReading & {id:string; name:string; room:string; model:string; provider:'daikin'; kind:'thermostat'; simulated:false; reachable:boolean; last_seen_at:string};

function label({name,key,address}: DaikinEndpoint) {
  const value = name.trim();
  return value && Buffer.byteLength(value) <= 120 && !/[\p{Cc}\p{Cs}]/u.test(value) &&
    !value.includes(address) && !value.replace(/[:-]/g,'').toUpperCase().includes(key.toUpperCase()) ? value : model;
}

function observation(live: DaikinReading) {
  const {temperature_c,outdoor_temperature_c,setpoint_c,power_on,reported_mode,fan_setting,swing_mode,humidity_percent,
    target_humidity_percent,compressor_frequency_hz,diagnostic_code,filter_dirty,holiday_mode,adapter_led,advanced_mode,
    firmware_version,reported_model,today_runtime_minutes,wifi_signal_dbm,energy_today_kwh,energy_yesterday_kwh,energy_last_7_days_kwh} = live;
  // Undefined clears previously observed optional fields; JSON omits those keys.
  return {temperature_c,outdoor_temperature_c,setpoint_c,power_on,reported_mode,fan_setting,swing_mode,humidity_percent,
    target_humidity_percent,compressor_frequency_hz,diagnostic_code,filter_dirty,holiday_mode,adapter_led,advanced_mode,
    firmware_version,reported_model,today_runtime_minutes,wifi_signal_dbm,energy_today_kwh,energy_yesterday_kwh,energy_last_7_days_kwh,
    reachable:true,last_seen_at:new Date().toISOString()};
}

export function daikinHome(db: DatabaseSync, adapter: DaikinAdapter, blocked: () => boolean, pollMs = 60_000, recordLog?: RecordOperationalLog, observe?: StateObservation) {
  const readLog = deviceReadLog('daikin',recordLog);
  const bindings = db.prepare("SELECT id,body FROM records WHERE kind='daikin-binding' ORDER BY id");
  const binding = db.prepare("SELECT body FROM records WHERE kind='daikin-binding' AND id=?");
  const row = db.prepare("SELECT body FROM records WHERE kind='device' AND id=?");
  const insert = db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?)');
  const update = db.prepare("UPDATE records SET body=? WHERE kind='device' AND id=?");
  let review: {id:string; owner:number; expires:number; candidates:Map<string,DaikinEndpoint>} | undefined;
  let scanning = false, importing = false, stopped = false, needsStale = true;
  let cycle: Promise<void> | undefined;
  let activity = new AbortController();
  function suspend() {
    activity.abort();
    activity = new AbortController();
    review = undefined;
    needsStale = true;
  }
  function device(id: string) {
    const result = row.get(id);
    if (!result) return;
    const current = parse<Device>(result.body);
    if (current.id === id && current.provider === 'daikin' && current.simulated === false) return current;
  }
  function markStale() {
    if (!needsStale || stopped || blocked()) return;
    for (const {id} of bindings.all()) {
      const current = device(String(id));
      if (current?.reachable) update.run(encode({...current,reachable:false}),id);
    }
    needsStale = false;
  }
  markStale();
  async function poll() {
    if (stopped || blocked()) return;
    markStale();
    const signal = activity.signal;
    const queue = bindings.all().values();
    async function worker() {
      for (const entry of queue) {
        if (stopped || signal.aborted || blocked()) return;
        const id = String(entry.id);
        const target = parse<Binding>(entry.body);
        const currentBinding = () => {
          const current = binding.get(id);
          return current && parse<Binding>(current.body).enrollment === target.enrollment;
        };
        if (!currentBinding()) continue;
        let next: ReturnType<typeof observation> | undefined;
        let reason: Parameters<typeof readLog.failed>[1] = 'identity';
        try {
          const live = await adapter.read(target.address,target.key,signal);
          if (live.key === target.key && live.address === target.address) next = observation(live);
        } catch (error) {
          reason = error instanceof DaikinReadFailure ? error.stage === 'mismatch' ? 'identity' : `daikin-${error.stage}` : 'unconfirmed';
        }
        if (stopped || signal.aborted || blocked() || !currentBinding()) continue;
        const current = device(id);
        if (!current) continue;
        if (next || current.reachable) update.run(encode({...current,...(next ?? {reachable:false})}),id);
        if (next) readLog.confirmed(id);
        else readLog.failed(id,reason);
        observe?.(id,'daikin',next,{known:current});
      }
    }
    await Promise.allSettled(Array.from({length:4},worker)).then(results=>{
      if (results.some(result=>result.status === 'rejected')) throw new Error('Daikin poll failed');
    });
  }
  const timer = setInterval(() => {
    cycle ??= poll().catch(()=>{ recordLog?.('daikin-poll'); console.error('Roost could not update Daikin observations'); }).finally(()=>{cycle=undefined;});
  },pollMs).unref();
  async function stop() {
    stopped = true;
    suspend();
    clearInterval(timer);
    await cycle;
  }
  function prepareRemoval(id: string) {
    if (!binding.get(id)) throw new Problem(404,'Device not found');
    return () => { review?.candidates.delete(id); };
  }
  function guard(signal?: AbortSignal) {
    if (stopped || blocked() || signal?.aborted) throw maintenance();
  }

  async function route(req: Request, path: string, session: Session, recheck: () => Promise<Session>) {
    if (!path.startsWith(prefix)) {
      const match = /^\/api\/v1\/devices\/([^/]+)(\/refresh)?$/.exec(path);
      if (!match) return null;
      let id: string;
      try { id = decodeURIComponent(match[1]); } catch { return null; }
      if (!physicalId.test(id)) return null;
      if (match[2] || !binding.get(id) || !device(id)) throw new Problem(404,'Device not found');
      // DELETE is handled by the shared owner-only metadata/removal route.
      return req.method === 'DELETE' ? null : methodNotAllowed('DELETE');
    }
    const action = path.slice(prefix.length);
    if (!['discover','import','networks'].includes(action)) return null;
    if (session.role !== 'owner') throw ownerOnly();
    if (action === 'networks') {
      if (req.method !== 'GET') return methodNotAllowed('GET');
      return json({networks:adapter.listNetworks().map(({id,name,subnet})=>({id,name,subnet}))});
    }
    if (req.method !== 'POST') return methodNotAllowed('POST');
    guard();
    const signal = activity.signal;
    async function confirmOwner() {
      const current = await recheck();
      if (current.id !== session.id || current.role !== 'owner') throw ownerOnly();
      guard(signal);
    }
    if (action === 'discover') {
      const {network_ids,address} = await jsonBody(req,['network_ids','address']);
      if (address !== undefined && (!isKasaAddress(address) || network_ids !== undefined)) {
        throw new Problem(422,'Enter one private IPv4 address or choose local networks');
      }
      let ids: string[] | undefined;
      if (network_ids !== undefined) {
        const eligible = new Set(adapter.listNetworks().map(({id})=>id));
        if (!Array.isArray(network_ids) || !network_ids.length || network_ids.length > maxKasaNetworks ||
          new Set(network_ids).size !== network_ids.length || network_ids.some(id=>typeof id !== 'string' || !eligible.has(id))) throw networkSelection();
        ids = network_ids;
      }
      if (scanning) throw new Problem(409,'A Daikin scan is already in progress');
      scanning = true;
      review = undefined;
      try {
        await confirmOwner();
        let found: DaikinEndpoint[];
        if (typeof address === 'string') {
          try { found = [await adapter.read(address,undefined,signal)]; }
          catch { found = []; }
        } else {
          try { found = await adapter.discover(ids,signal); }
          catch (error) {
            guard(signal);
            if (error instanceof DaikinNetworkSelection) throw networkSelection();
            throw new Problem(503,'Daikin discovery could not run on the selected networks');
          }
        }
        await confirmOwner();
        const seen = new Map<string,DaikinEndpoint>();
        const addresses = new Map<string,string>();
        const conflicts = new Set<string>();
        for (const candidate of found.slice(0,maxInventory)) {
          const id = idFor(candidate.key);
          const other = addresses.get(candidate.address);
          if (other && other !== id) { conflicts.add(other); conflicts.add(id); }
          if (seen.has(id) && seen.get(id)?.address !== candidate.address) conflicts.add(id);
          seen.set(id,candidate);
          addresses.set(candidate.address,id);
        }
        for (const id of conflicts) seen.delete(id);
        review = {id:randomUUID(),owner:session.id,expires:Date.now()+lifetime,candidates:seen};
        return json({scan_id:review.id,expires_in_seconds:lifetime/1000,devices:[...seen].map(([id,target])=>({
          id,name:label(target),kind:'thermostat',model,local_ip:target.address,added:!!binding.get(id),
        }))});
      } finally { scanning = false; }
    }

    const {scan_id,devices} = await jsonBody(req,['scan_id','devices']);
    if (!Array.isArray(devices) || !devices.length || devices.length > maxSelection) throw new Problem(422,'Select between 1 and 16 devices');
    const snapshot = review;
    if (!snapshot || snapshot.id !== scan_id || snapshot.owner !== session.id || snapshot.expires <= Date.now()) throw stale();
    if (importing) throw new Problem(409,'A Daikin enrollment is already in progress');
    const selected = new Set<string>();
    const items = devices.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key=>key!=='id' && key!=='room')) {
        throw new Problem(422,'Each selection must have an ID and room');
      }
      const {id,room} = item as {id?:unknown; room?:unknown};
      if (typeof id !== 'string' || selected.has(id) || typeof room !== 'string' || Buffer.byteLength(room.trim()) > 120 || /[\p{Cc}\p{Cs}]/u.test(room.trim())) {
        throw new Problem(422,'Use unique devices and rooms up to 120 bytes');
      }
      const candidate = snapshot.candidates.get(id);
      if (!candidate || row.get(id) || binding.get(id)) throw stale();
      selected.add(id);
      return {id,room:room.trim() || 'Unassigned',candidate};
    });
    importing = true;
    try {
      await confirmOwner();
      if (review !== snapshot || snapshot.expires <= Date.now()) throw stale();
      const deadline = AbortSignal.any([signal,AbortSignal.timeout(8_000)]);
      const live = await Promise.allSettled(items.map(({candidate})=>adapter.read(candidate.address,candidate.key,deadline)));
      await confirmOwner();
      if (review !== snapshot || snapshot.expires <= Date.now()) throw stale();
      if (deadline.aborted) throw new Problem(503,'Roost could not confirm the selected Daikin devices');
      const records = items.map(({id,room,candidate},index) => {
        const result = live[index];
        if (result.status !== 'fulfilled') throw new Problem(503,'Roost could not confirm the selected Daikin devices');
        if (result.value.key !== candidate.key || result.value.address !== candidate.address || row.get(id) || binding.get(id)) throw stale();
        const target: Binding = {key:candidate.key,address:candidate.address,enrollment:randomUUID()};
        const entry: Device = {id,room,name:label(candidate),model,kind:'thermostat',provider:'daikin',simulated:false,...observation(result.value)};
        return {entry,target};
      });
      if (bindings.all().length + records.length > maxInventory) throw new Problem(422,'Roost has reached the Daikin device limit');
      db.exec('BEGIN');
      try {
        for (const {entry,target} of records) {
          insert.run('daikin-binding',entry.id,encode(target));
          insert.run('device',entry.id,encode(entry));
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      return json({devices:records.map(({entry})=>entry)},201);
    } finally { importing = false; }
  }
  return {route,prepareRemoval,stop,suspend};
}
