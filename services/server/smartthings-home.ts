import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { json, jsonBody, Problem } from './http.js';
import { object, smartThingsClient, SmartThingsError } from './smartthings.js';

const prefix = '/api/v1/integrations/smartthings';
const lifetime = 24 * 60 * 60 * 1000;
const deadline = 7_000;
const scanLifetime = 120_000;
const selectionLimit = 16;
const tokenPattern = /^[A-Za-z0-9._~+/-]{16,512}={0,2}$/;
// A dot separates real devices from the historical simulation ID grammar.
const idPattern = /^smartthings\.[a-f0-9]{32}$/;
const roostId = (uuid: string) => 'smartthings.' + createHash('sha256').update(uuid).digest('hex').slice(0, 32);
type Session = {id: number; role: string};
type Recheck = () => Promise<Session>;
type Grant = {token: string; controller: AbortController; expires: number; timer?: NodeJS.Timeout; retryAt?: number};
type Scan = {id: string; owner: number; expires: number; devices: Map<string, string>};
const notConnected = () => new Problem(503, 'Connect SmartThings with a valid personal access token and try again.');
const unavailable = () => new Problem(503, 'SmartThings is unavailable. Check the connection and try again.');
const unconfirmed = () => new Problem(503, 'Roost could not confirm the SmartThings device state. Refresh before trying again.');
const changed = () => new Problem(409, 'The SmartThings connection changed. Try again.');
const stale = () => new Problem(409, 'The selection is no longer available. Scan again and review your devices.');
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

function owner(session: Session) {
  if (session.role !== 'owner') throw new Problem(403, 'Only the owner can manage SmartThings');
}

export function smartThingsHome(db: DatabaseSync, outbound: typeof fetch, listenerPort: number, blocked: () => boolean, unavailableDevice?: (id: string) => void) {
  const binding = db.prepare("SELECT body FROM records WHERE kind='smartthings-binding' AND id=?");
  const device = db.prepare("SELECT body FROM records WHERE kind='device' AND id=?");
  const insert = db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?)');
  const update = db.prepare("UPDATE records SET body=? WHERE kind='device' AND id=?");
  const pending = new Set<string>();
  const samples = new Map<string, {on: boolean; updatedAt: number}>();
  let connection: Grant | undefined;
  let provisioning: Grant | undefined;
  let snapshot: Scan | undefined;
  let scanning = false, importing = false, stopped = false, disconnectVersion = 0;
  let connectionEpoch = 0;

  function dispose(grant: Grant | undefined) {
    if (!grant) return;
    grant.token = '';
    clearTimeout(grant.timer);
    grant.controller.abort();
  }
  function disconnect() {
    const old = connection;
    connection = undefined;
    snapshot = undefined;
    connectionEpoch++;
    samples.clear();
    dispose(old);
  }
  function active() {
    if (connection && connection.expires <= Date.now()) disconnect();
    return connection;
  }
  function currentGrant() {
    const grant = active();
    if (!grant) throw notConnected();
    return grant;
  }
  function stop() {
    stopped = true;
    dispose(provisioning);
    provisioning = undefined;
    disconnect();
  }
  function client(grant: Grant) {
    return smartThingsClient(outbound, grant.token, AbortSignal.any([grant.controller.signal, AbortSignal.timeout(deadline)]));
  }
  function sameGrant(grant: Grant) {
    if (active() !== grant || stopped) throw changed();
    if (blocked()) throw new Problem(503, 'Roost is in maintenance');
  }
  async function authorize(session: Session, recheck: Recheck, requireOwner: boolean) {
    const current = await recheck();
    if (requireOwner) owner(current);
    if (current.id !== session.id) throw new Problem(401, 'Your sign-in changed. Try again.');
    if (stopped || blocked()) throw new Problem(503, 'Roost is unavailable');
  }
  async function upstream<T>(grant: Grant, action: () => Promise<T>, fallback: () => Problem): Promise<T> {
    sameGrant(grant);
    const rateLimited = () => new Problem(503, 'SmartThings is rate limited. Try again later.');
    if ((grant.retryAt ?? 0) > Date.now()) throw rateLimited();
    try { return await action(); }
    catch (err) {
      sameGrant(grant);
      if (!(err instanceof SmartThingsError)) throw err;
      if (err.status === 401) { disconnect(); throw notConnected(); }
      if (err.status === 403) throw new Problem(503, 'SmartThings denied the requested device permission. Check the token scopes.');
      if (err.status === 429) {
        const cooldown = Math.min(15 * 60_000, Math.max(60_000, err.resetMs ?? 0));
        grant.retryAt = Math.max(grant.retryAt ?? 0, Date.now() + cooldown);
        throw rateLimited();
      }
      throw fallback();
    }
  }
  function provisioningOrigin(req: Request) {
    const url = new URL(req.url);
    return url.protocol === 'https:' || (url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost') && Number(url.port || '80') === listenerPort);
  }

  async function manage(req: Request, session: Session, recheck: Recheck) {
    if (req.method === 'GET') return json({connected: !!active()});
    if (req.method === 'DELETE') {
      await authorize(session, recheck, true);
      disconnectVersion++;
      dispose(provisioning);
      provisioning = undefined;
      disconnect();
      return json({connected:false});
    }
    if (req.method !== 'POST') return new Response(null, {status:405, headers:{Allow:'GET, POST, DELETE'}});
    if (!provisioningOrigin(req)) throw new Problem(403, 'Use HTTPS or the local Roost listener to enter a SmartThings token');
    const version = disconnectVersion;
    const {token} = await jsonBody(req, ['token']);
    if (typeof token !== 'string' || token.length > 512 || !tokenPattern.test(token)) {
      throw new Problem(422, 'Enter a valid SmartThings personal access token');
    }
    await authorize(session, recheck, true);
    if (version !== disconnectVersion || provisioning) throw changed();
    const candidate: Grant = {token, controller:new AbortController(), expires:Date.now()+lifetime};
    provisioning = candidate;
    try {
      try { await client(candidate).validate(); }
      catch (err) {
        if (candidate !== provisioning) throw changed();
        if (err instanceof SmartThingsError && (err.status === 401 || err.status === 403)) {
          throw new Problem(422, 'SmartThings rejected the token or its device read permission');
        }
        throw unavailable();
      }
      await authorize(session, recheck, true);
      if (candidate !== provisioning) throw changed();
      disconnect();
      connection = candidate;
      candidate.timer = setTimeout(() => { if (connection === candidate) disconnect(); }, Math.max(0,candidate.expires-Date.now())).unref();
      return json({connected:true});
    } finally {
      if (provisioning === candidate) provisioning = undefined;
      if (connection !== candidate) dispose(candidate);
    }
  }

  async function discover(req: Request, session: Session, recheck: Recheck) {
    await jsonBody(req, []);
    await authorize(session, recheck, true);
    const grant = currentGrant();
    if (scanning) throw new Problem(409, 'A SmartThings scan is already in progress');
    scanning = true;
    snapshot = undefined;
    try {
      const found = await upstream(grant, () => client(grant).list(), unavailable);
      await authorize(session, recheck, true);
      sameGrant(grant);
      const choices = found.map(({uuid, name, model}) => {
        const id = roostId(uuid);
        return {uuid, item:{id, name, model, kind:'switch', added:!!binding.get(id)}};
      });
      snapshot = {id:randomUUID(), owner:session.id, expires:Date.now()+scanLifetime, devices:new Map(choices.map(({uuid,item}) => [item.id, uuid]))};
      return json({scan_id:snapshot.id, devices:choices.map(({item}) => item), expires_in_seconds:scanLifetime/1000});
    } finally { scanning = false; }
  }

  async function enroll(req: Request, session: Session, recheck: Recheck) {
    const {scan_id, devices} = await jsonBody(req, ['scan_id', 'devices']);
    if (!Array.isArray(devices) || devices.length < 1 || devices.length > selectionLimit) throw new Problem(422, 'Select between 1 and 16 devices');
    await authorize(session, recheck, true);
    const grant = currentGrant(), review = snapshot;
    if (!review || review.id !== scan_id || review.expires <= Date.now() || review.owner !== session.id) throw stale();
    if (importing) throw new Problem(409, 'A SmartThings import is already in progress');
    const selected = new Set<string>();
    const items = (devices as unknown[]).map(value => {
      const item = object(value);
      if (!item || Object.keys(item).some(key => key !== 'id' && key !== 'room')) throw new Problem(422, 'Each selection must have an ID and room');
      const {id, room} = item;
      if (typeof id !== 'string' || typeof room !== 'string' || !room.trim() || Buffer.byteLength(room.trim()) > 80 || /[\u0000-\u001f\u007f]/u.test(room.trim()) || room.includes(grant.token) || selected.has(id)) {
        throw new Problem(422, 'Use unique devices and nonempty rooms up to 80 bytes');
      }
      selected.add(id);
      const uuid = review.devices.get(id);
      if (!uuid || binding.get(id) || device.get(id)) throw stale();
      return {id, uuid, room:room.trim()};
    });
    importing = true;
    try {
      const api = client(grant);
      const saved = [];
      for (let offset = 0; offset < items.length; offset += 4) {
        const batch = await Promise.allSettled(items.slice(offset, offset+4).map(async ({id, uuid, room}) => {
          const {name, model} = await upstream(grant, () => api.identity(uuid), unconfirmed);
          const {on} = await upstream(grant, () => api.state(uuid), unconfirmed);
          return {uuid, row:{id, name, model, room, kind:'switch', provider:'smartthings', simulated:false, on, reachable:true, last_seen_at:new Date().toISOString()}};
        }));
        for (const result of batch) {
          if (result.status === 'rejected') throw result.reason;
          saved.push(result.value);
        }
      }
      await authorize(session, recheck, true);
      sameGrant(grant);
      if (review !== snapshot || review.expires <= Date.now() || items.some(({id}) => binding.get(id) || device.get(id))) throw stale();
      db.exec('BEGIN');
      try {
        for (const {uuid, row} of saved) {
          insert.run('smartthings-binding', row.id, encode({uuid}));
          insert.run('device', row.id, encode(row));
        }
        db.exec('COMMIT');
      } catch (err) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw err;
      }
      return json({devices:saved.map(({row}) => row)}, 201);
    } finally { importing = false; }
  }

  function record(body: unknown) {
    return body instanceof Uint8Array ? object(JSON.parse(Buffer.from(body).toString('utf8'))) : undefined;
  }

  function enrolledRecord(id: string, target: string) {
    const row = record(device.get(id)?.body);
    if (!row || row.id !== id || row.simulated !== false || row.provider !== 'smartthings' || row.kind !== 'switch' || record(binding.get(id)?.body)?.uuid !== target) {
      throw new Problem(404, 'Device not found');
    }
    return row;
  }

  async function control(req: Request, id: string, refresh: boolean, session: Session, recheck: Recheck) {
    const method = refresh ? 'POST' : 'PATCH';
    if (req.method !== method) return new Response(null, {status:405, headers:{Allow:!refresh && binding.get(id) ? 'PATCH, DELETE' : method}});
    const on = refresh ? undefined : (await jsonBody(req, ['on'])).on;
    if (!refresh && typeof on !== 'boolean') throw new Problem(422, 'Use a boolean power setting');
    return json(await operate(id, on as boolean | undefined, () => authorize(session, recheck, false)));
  }

  async function operate(id: string, on: boolean | undefined, guard: () => void | Promise<void>, observation = false, expected?: boolean) {
    await guard();
    const target = record(binding.get(id)?.body)?.uuid;
    if (typeof target !== 'string' || roostId(target) !== id) throw new Problem(404, 'Device not found');
    enrolledRecord(id, target);
    const grant = currentGrant();
    if (pending.has(id) || pending.size >= 8) throw new Problem(409, 'A device operation is already in progress');
    pending.add(id);
    try {
      const api = client(grant);
      if (!observation || typeof on === 'boolean') await upstream(grant, () => api.identity(target), unconfirmed);
      let sentAt: number | undefined;
      if (typeof on === 'boolean') {
        if (expected !== undefined) {
          const current = await upstream(grant, () => api.state(target), unconfirmed);
          const last = samples.get(id);
          if (current.on !== expected || current.updatedAt === undefined || current.updatedAt > Date.now() ||
            (last && current.updatedAt < last.updatedAt)) throw new Problem(409, 'Device state changed during synchronization');
        }
        // No asynchronous gap between the last permission/generation check
        // and dispatch, and exactly one command even if its result is uncertain.
        await guard();
        enrolledRecord(id, target);
        sentAt = Date.now();
        await upstream(grant, () => api.command(target, on), unconfirmed);
      }
      let live = await upstream(grant, () => api.state(target), unconfirmed);
      // A matching cached value is not evidence that the command took effect.
      const confirms = () => sentAt === undefined || (live.on === on && live.updatedAt !== undefined && live.updatedAt >= sentAt && live.updatedAt <= Date.now());
      if (sentAt !== undefined) {
        for (let attempt = 1; !confirms() && attempt < 5; attempt++) {
          await upstream(grant, async () => {
            try { await wait(450, undefined, {signal:api.signal}); }
            catch { throw new SmartThingsError(); }
          }, unconfirmed);
          live = await upstream(grant, () => api.state(target), unconfirmed);
        }
      }
      await guard();
      sameGrant(grant);
      if (api.signal.aborted || !confirms()) throw unconfirmed();
      const last = samples.get(id);
      const stamp = live.updatedAt;
      if (observation && (stamp === undefined || stamp > Date.now() ||
        (last && (stamp < last.updatedAt || (stamp === last.updatedAt && live.on !== last.on))))) throw unconfirmed();
      if (stamp !== undefined && stamp <= Date.now() && (!last || stamp > last.updatedAt || (typeof on === 'boolean' && stamp === last.updatedAt))) {
        samples.set(id, {on:live.on, updatedAt:stamp});
      }
      const row = enrolledRecord(id, target);
      const confirmed = {...row, on:live.on, reachable:true, last_seen_at:new Date().toISOString()};
      update.run(encode(confirmed), id);
      return confirmed;
    } catch (error) {
      if (error instanceof Problem && error.status === 503) unavailableDevice?.(id);
      throw error;
    } finally { pending.delete(id); }
  }

  async function route(req: Request, path: string, session: Session, recheck: Recheck) {
    if (path === `${prefix}/connection`) { owner(session); return manage(req, session, recheck); }
    if (path === `${prefix}/discover` || path === `${prefix}/import`) {
      owner(session);
      if (req.method !== 'POST') return new Response(null, {status:405, headers:{Allow:'POST'}});
      return path === `${prefix}/discover` ? discover(req, session, recheck) : enroll(req, session, recheck);
    }
    const match = /^\/api\/v1\/devices\/([^/]+)(\/refresh)?$/.exec(path);
    if (!match) return null;
    let id: string;
    try { id = decodeURIComponent(match[1]); }
    catch { throw new Problem(400, 'Invalid path'); }
    return idPattern.test(id) ? control(req, id, !!match[2], session, recheck) : null;
  }
  function prepareRemoval(id: string) {
    if (pending.has(id)) throw new Problem(409, 'A device operation is already in progress. Try again.');
    return () => { samples.delete(id); snapshot?.devices.delete(id); };
  }

  function containsToken(name: string) {
    const grant = active();
    return !!grant && name.includes(grant.token);
  }

  return {route, stop, operate, prepareRemoval, containsToken, connected: () => !!active(), epoch: () => { active(); return connectionEpoch; }};
}
