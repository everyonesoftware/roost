import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { json, jsonBody, Problem } from './http.js';
import { clockInstant, localDay, offsetDay, solarInstants, solarKinds } from './schedule-solar.js';
import type { SolarEvent } from './schedule-solar.js';

const collection = '/api/v1/schedules';
const locationPath = '/api/v1/settings/schedule-location';
const detailPath = /^\/api\/v1\/schedules\/(schedule\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const scheduleFields = ['name','device_id','repeat','enabled','rules'];
const locationFields = ['name','latitude','longitude','time_zone'];
const solar = new Set<string>(solarKinds);
const emptyEvents = Object.fromEntries(solarKinds.map(kind => [kind,null]));
// tzdb also has a small set of unqualified names. ICU alone is not sufficient:
// it accepts abbreviations such as PST and CST that are not tzdb identifiers.
const unqualifiedZones = new Set(('UTC GMT CET CST6CDT CUBA EET EGYPT EIRE EST EST5EDT FACTORY GB GB-EIRE GMT+0 GMT-0 GMT0 GREENWICH ' +
  'HONGKONG HST ICELAND IRAN ISRAEL JAMAICA JAPAN KWAJALEIN LIBYA MET MST MST7MDT NAVAJO NZ NZ-CHAT POLAND PORTUGAL PRC PST8PDT ROC ROK ' +
  'SINGAPORE TURKEY UCT UNIVERSAL W-SU WET ZULU').split(' '));
const dispatchWindow = 5_000;
const defaultInterval = 1_000;

type Session = {id: number; role: string};
type Guard = () => void | Promise<void>;
type Repeat = 'daily' | 'weekdays' | 'weekends';
type Trigger = {kind: 'time'; time: string} | {kind: SolarEvent};
type Rule = {on: boolean; triggers: Trigger[]};
type Plan = {name: string; device_id: string; repeat: Repeat; enabled: boolean; rules: Rule[]};
type Schedule = Plan & {id: string; revision: number; saved_at: number};
type Location = ({name: string; latitude: number; longitude: number} | {name: null; latitude: null; longitude: null}) & {time_zone: string};
type Settings = {location: Location; revision: number; saved_at: number};
type Action = {at: string; kind: Trigger['kind']; on: boolean};
type Outcome = Action & {outcome: 'confirmed' | 'unconfirmed'};
type Candidate = {key: string; at: number; action: Action};

export type ScheduleHomeOptions = {
  eligible: (id: string) => boolean;
  // Call guard immediately before actuation and return fresh {on} readback.
  operate: (id: string, on: boolean, guard: Guard) => Promise<unknown>;
  blocked: () => boolean;
  now?: () => number;
  pollMs?: number;
  recordLog?: (event: 'schedule-poll') => void;
};

function read<T>(body: SQLOutputValue | undefined): T | undefined {
  if (typeof body === 'string') return JSON.parse(body) as T;
  if (body instanceof Uint8Array) return JSON.parse(Buffer.from(body).toString('utf8')) as T;
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function nameField(value: unknown) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) return;
  const name = value.trim();
  return name && name.length <= 64 ? name : undefined;
}
function parsePlan({name: rawName, device_id, repeat, enabled, rules}: Record<string, unknown>): Plan {
  const name = nameField(rawName);
  if (!name || typeof device_id !== 'string' || !device_id || typeof enabled !== 'boolean' ||
    (repeat !== 'daily' && repeat !== 'weekdays' && repeat !== 'weekends') || !Array.isArray(rules) || !rules.length) {
    throw new Problem(422,'Provide a name, device, repeat setting, and at least one rule');
  }
  const states = new Map<string, boolean>();
  const parsedRules = rules.map((rule: unknown): Rule => {
    if (!object(rule) || Object.keys(rule).length !== 2 || typeof rule.on !== 'boolean' || !Array.isArray(rule.triggers) || !rule.triggers.length) {
      throw new Problem(422,'Each rule must specify an on/off state and at least one trigger');
    }
    const on = rule.on;
    const triggers = rule.triggers.map((trigger: unknown): Trigger => {
      if (!object(trigger)) throw new Problem(422,'Invalid schedule trigger');
      let parsed: Trigger;
      if (trigger.kind === 'time' && Object.keys(trigger).length === 2 && typeof trigger.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(trigger.time)) {
        parsed = {kind:'time',time:trigger.time};
      } else if (typeof trigger.kind === 'string' && solar.has(trigger.kind) && Object.keys(trigger).length === 1) {
        parsed = {kind:trigger.kind as SolarEvent};
      } else throw new Problem(422,'Use a valid HH:MM time or choose a solar event');
      const key = triggerKey(parsed);
      if (states.has(key) && states.get(key) !== on) throw new Problem(422,'A trigger cannot both turn the device on and turn it off');
      states.set(key,on);
      return parsed;
    });
    return {on,triggers};
  });
  return {name,device_id,repeat,enabled,rules:parsedRules};
}
function parseLocation({name: rawName, latitude, longitude, time_zone}: Record<string, unknown>): Location {
  if (typeof time_zone !== 'string' || time_zone.length > 128 ||
    !(unqualifiedZones.has(time_zone.toUpperCase()) || /^(?!SystemV\/)[A-Za-z]+(?:\/[A-Za-z0-9_+.-]+)+$/i.test(time_zone))) {
    throw new Problem(422,'Choose a named IANA time zone');
  }
  try { new Intl.DateTimeFormat('en',{timeZone:time_zone}); }
  catch { throw new Problem(422,'Choose a named IANA time zone'); }
  if (rawName === null && latitude === null && longitude === null) return {name:null,latitude:null,longitude:null,time_zone};
  const name = nameField(rawName);
  if (!name || typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
    typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180) {
    throw new Problem(422,'Provide a name and valid coordinates, or leave all three location fields empty');
  }
  return {name,latitude,longitude,time_zone};
}
function triggerKey(trigger: Trigger) { return trigger.kind === 'time' ? `time-${trigger.time}` : trigger.kind; }
function hasSolar(plan: Plan) { return plan.rules.some(rule => rule.triggers.some(trigger => trigger.kind !== 'time')); }
function repeatsOn(repeat: Repeat, day: string) {
  const weekday = new Date(`${day}T00:00Z`).getUTCDay();
  const weekend = weekday === 0 || weekday === 6;
  return repeat === 'daily' || (repeat === 'weekends') === weekend;
}

export function scheduleHome(db: DatabaseSync, options: ScheduleHomeOptions) {
  const now = options.now ?? Date.now;
  // Removing a target disables its schedules in the same transaction, even if
  // the same physical ID is enrolled again before the worker's next poll.
  db.exec(`CREATE TRIGGER IF NOT EXISTS pause_schedule_for_removed_device AFTER DELETE ON records WHEN OLD.kind='device' BEGIN
    UPDATE records SET body=json_set(CAST(body AS TEXT),'$.enabled',json('false'),
      '$.revision',json_extract(CAST(body AS TEXT),'$.revision')+1)
    WHERE kind='schedule' AND json_extract(CAST(body AS TEXT),'$.device_id')=OLD.id;
  END;`);
  const select = db.prepare('SELECT body FROM records WHERE kind=? AND id=?');
  const schedules = db.prepare("SELECT body FROM records WHERE kind='schedule' ORDER BY id");
  const upsert = db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body');
  const claim = db.prepare("INSERT INTO records(kind,id,body) VALUES('schedule-occurrence',?,?) ON CONFLICT(kind,id) DO NOTHING");
  const get = <T>(kind: string, id: string) => read<T>(select.get(kind,id)?.body);
  const put = (kind: string, id: string, value: unknown) => upsert.run(kind,id,JSON.stringify(value));
  const list = () => schedules.all().map(row => read<Schedule>(row.body)!);
  const settings = () => get<Settings>('schedule-location','home');
  const saved = (id: string) => get<Schedule>('schedule',id);
  const last = (id: string) => get<{key: string; outcome: Outcome}>('schedule-last',id);

  function transaction<T>(work: () => T) {
    db.exec('SAVEPOINT schedule_write');
    try {
      const result = work();
      db.exec('RELEASE schedule_write');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO schedule_write; RELEASE schedule_write');
      throw error;
    }
  }

  function cache<T>(limit: number) {
    const entries = new Map<string,T>();
    return (key: string, compute: () => T) => {
      if (entries.has(key)) return entries.get(key)!;
      if (entries.size === limit) entries.delete(entries.keys().next().value!);
      const result = compute();
      entries.set(key,result);
      return result;
    };
  }
  const cachedSolar = cache<ReturnType<typeof solarInstants>>(400);
  const cachedTime = cache<number | null>(4096);
  function sun(day: string, location: Location) {
    if (location.latitude === null) return emptyEvents;
    return cachedSolar(JSON.stringify([day,location.latitude,location.longitude,location.time_zone]),() => solarInstants(day,location));
  }
  function candidates(schedule: Schedule, location: Location, day: string) {
    if (!repeatsOn(schedule.repeat,day)) return [];
    const result = new Map<string,Candidate>();
    for (const {on,triggers} of schedule.rules) for (const trigger of triggers) {
      const key = `${schedule.id}/${day}/${triggerKey(trigger)}`;
      if (result.has(key)) continue;
      const at = trigger.kind === 'time'
        ? cachedTime(`${location.time_zone}/${day}/${trigger.time}`,() => clockInstant(day,trigger.time,location.time_zone))
        : sun(day,location)[trigger.kind];
      if (at !== null) result.set(key,{key,at,action:{at:new Date(at).toISOString(),kind:trigger.kind,on}});
    }
    return [...result.values()].sort((a,b) => a.at - b.at);
  }
  function next(schedule: Schedule, config: Settings, at: number): Action | null {
    const today = localDay(at,config.location.time_zone);
    const after = Math.max(at,schedule.saved_at,config.saved_at);
    // Half-year polar gaps can be much longer than an ordinary weekly repeat.
    for (let i = 0; i <= 370; i++) {
      const upcoming = candidates(schedule,config.location,offsetDay(today,i))
        .find(item => item.at > after && !get('schedule-occurrence',item.key));
      if (upcoming) return upcoming.action;
    }
    return null;
  }
  function enabled(schedule: Schedule, config: Settings | undefined): config is Settings {
    return !!config && schedule.enabled && options.eligible(schedule.device_id) && (config.location.latitude !== null || !hasSolar(schedule));
  }
  function row(schedule: Schedule, config: Settings | undefined, at: number) {
    const {id,name,device_id,repeat,rules} = schedule;
    const active = enabled(schedule,config);
    return {id,name,device_id,repeat,enabled:active,rules,next:active ? next(schedule,config,at) : null,last:last(id)?.outcome ?? null};
  }
  function locationRow(config: Settings | undefined) {
    if (!config) return {location:null,day:null,events:emptyEvents};
    const {location} = config;
    const day = localDay(now(),location.time_zone);
    const events = Object.fromEntries(Object.entries(sun(day,location)).map(([kind,at]) => [kind, at === null ? null : new Date(at).toISOString()]));
    return {location,day,events};
  }
  function respond(req: Request, data: unknown, timeZone?: string) {
    const response = json(data);
    if (timeZone) response.headers.set('X-Roost-Schedule-Time-Zone',timeZone);
    return req.method === 'HEAD' ? new Response(null,{headers:response.headers}) : response;
  }

  let stopped = false;
  let observedAt = options.blocked() ? null : now();
  let cursor = observedAt;
  let continuity = 0;
  let pending: Promise<void> | undefined;
  function suspend() {
    if (observedAt !== null) continuity++;
    cursor = observedAt = null;
  }
  function unavailable() {
    if (stopped) return true;
    if (!options.blocked()) return false;
    suspend();
    return true;
  }

  async function route(req: Request, pathname: string, session: Session, recheck: () => Promise<Session>): Promise<Response | null> {
    const detail = detailPath.exec(pathname);
    const isLocation = pathname === locationPath;
    if (!detail && !isLocation && pathname !== collection) return null;
    const method = detail || isLocation ? 'PUT' : 'POST';
    const readMethod = req.method === 'GET' || req.method === 'HEAD';
    if (!readMethod && req.method !== method) return new Response(null,{status:405,headers:{Allow:`GET, HEAD, ${method}`}});
    const requireOwner = () => { throw new Problem(403,isLocation ? 'Only the owner can manage the schedule location' : 'Only the owner can manage schedules'); };
    if ((isLocation || !readMethod) && session.role !== 'owner') requireOwner();
    if (readMethod) {
      const config = settings();
      if (isLocation) return respond(req,locationRow(config));
      const at = now();
      if (!detail) return respond(req,list().map(item => row(item,config,at)),config?.location.time_zone);
      const item = saved(detail[1]);
      if (!item) throw new Problem(404,'Schedule not found');
      return respond(req,row(item,config,at),config?.location.time_zone);
    }
    const body = await jsonBody(req,isLocation ? locationFields : scheduleFields);
    const current = await recheck();
    if (current.id !== session.id || current.role !== 'owner') requireOwner();
    if (unavailable()) throw new Problem(503,'Roost is unavailable');
    const config = settings();
    const at = now();
    if (isLocation) {
      const location = parseLocation(body);
      const updated = {location,revision:(config?.revision ?? 0) + 1,saved_at:at};
      transaction(() => {
        put('schedule-location','home',updated);
        if (location.latitude === null) for (const plan of list()) {
          if (plan.enabled && hasSolar(plan)) put('schedule',plan.id,{...plan,enabled:false,revision:plan.revision + 1,saved_at:at});
        }
      });
      return json(locationRow(updated));
    }
    const plan = parsePlan(body);
    const previous = detail ? saved(detail[1]) : undefined;
    if (detail && !previous) throw new Problem(404,'Schedule not found');
    if (!options.eligible(plan.device_id) && (plan.enabled || previous?.device_id !== plan.device_id)) {
      throw new Problem(422,'Select an enrolled Kasa on/off device');
    }
    if (plan.enabled && !config) throw new Problem(422,'Save a schedule time zone before enabling a schedule');
    if (plan.enabled && config?.location.latitude === null && hasSolar(plan)) throw new Problem(422,'Save a schedule location for solar triggers');
    const id = previous?.id ?? `schedule.${randomUUID()}`;
    const updated = {...plan,id,revision:(previous?.revision ?? 0) + 1,saved_at:at};
    put('schedule',id,updated);
    return json(row(updated,config,at),previous ? 200 : 201);
  }

  async function execute(schedule: Schedule, config: Settings, item: Candidate, epoch: number) {
    const check = () => {
      const time = now();
      if (unavailable() || epoch !== continuity || time < item.at || time - item.at > dispatchWindow ||
        saved(schedule.id)?.revision !== schedule.revision || settings()?.revision !== config.revision || !options.eligible(schedule.device_id)) {
        throw new Problem(409,'The scheduled action is no longer current');
      }
    };
    try { check(); }
    catch (error) { if (error instanceof Problem) return; throw error; }
    const outcome: Outcome = {...item.action,outcome:'unconfirmed'};
    const isNewLast = () => {
      const previous = last(schedule.id)?.outcome;
      return !previous || previous.at <= outcome.at;
    };
    const reserved = transaction(() => {
      if (!claim.run(item.key,JSON.stringify(outcome)).changes) return false;
      if (isNewLast()) put('schedule-last',schedule.id,{key:item.key,outcome});
      return true;
    });
    if (!reserved) return;
    let guarded = false;
    const guard = () => { guarded = false; check(); guarded = true; };
    let result: unknown;
    try { result = await options.operate(schedule.device_id,item.action.on,guard); }
    catch { return; } // Never retry an operation that may already have written.
    if (!guarded || !object(result) || result.on !== item.action.on) return;
    outcome.outcome = 'confirmed';
    transaction(() => {
      put('schedule-occurrence',item.key,outcome);
      if (last(schedule.id)?.key === item.key) put('schedule-last',schedule.id,{key:item.key,outcome});
    });
  }

  async function sweep(from: number, to: number, epoch: number) {
    if (epoch !== continuity || unavailable()) return;
    const config = settings();
    if (!config) return;
    const days = new Set([localDay(from,config.location.time_zone),localDay(to,config.location.time_zone)]);
    const due: {schedule: Schedule; item: Candidate}[] = [];
    for (const schedule of list()) {
      if (!enabled(schedule,config)) continue;
      const after = Math.max(from,schedule.saved_at,config.saved_at);
      for (const day of days) for (const item of candidates(schedule,config.location,day)) {
        if (item.at > after && item.at <= to) due.push({schedule,item});
      }
    }
    due.sort((a,b) => a.item.at - b.item.at);
    for (const {schedule,item} of due) await execute(schedule,config,item,epoch);
  }
  function poll(): Promise<void> {
    if (unavailable()) return pending ?? Promise.resolve();
    const previous = observedAt;
    const to = observedAt = now();
    if (previous === null || to < previous || to - previous > dispatchWindow) {
      continuity++;
      cursor = to;
    }
    // Keep observing while an operation waits for I/O; discard only the stale
    // part of the backlog, not a newer occurrence seen in continuous polling.
    if (pending) return pending;
    const from = Math.max(cursor ?? to,to - dispatchWindow - 1);
    cursor = to;
    if (from === to) return Promise.resolve();
    const epoch = continuity;
    // Publish the in-flight promise before any transport code can start.
    return pending = Promise.resolve().then(() => sweep(from,to,epoch)).catch(() => {
      options.recordLog?.('schedule-poll');
      console.error('Roost could not check scheduled actions');
    }).finally(() => { pending = undefined; });
  }
  const timer = setInterval(poll,options.pollMs ?? defaultInterval).unref();
  async function stop() {
    stopped = true;
    clearInterval(timer);
    await pending;
  }
  return {route, stop, poll, suspend};
}
