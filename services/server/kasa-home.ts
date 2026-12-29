import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { clearInterval, setInterval } from 'node:timers';
import type { DeviceHistory } from './home.js';
import { json, jsonBody, Problem } from './http.js';
import { deviceReadLog, type RecordOperationalLog } from './operational-logs.js';
import { isKasaAddress, KasaNetworkSelection, KasaTcpCapacity, maxKasaNetworks, type KasaAdapter, type KasaCandidate } from './kasa.js';
import type { StateObservation } from './state-automation-home.js';

const lifetime = 120_000;
const selectionLimit = 16;
const inventoryLimit = 128;
const pollInterval = 5_000;
const pollConcurrency = 16; // Leave the other half of the TCP slots for interactive reads and writes.
const discoverPath = '/api/v1/integrations/kasa/discover';
const networksPath = '/api/v1/integrations/kasa/networks';
const importPath = '/api/v1/integrations/kasa/import';
// The dot is outside the public simulation ID grammar, including older stored rows.
const idPattern = /^kasa\.[a-f0-9]{32}$/;
const stale = () => new Problem(409, 'The selection is no longer available. Scan again and review your devices.');
const unavailableNetwork = () => new Problem(422, 'Select current Kasa networks from this server');
const discoveryUnavailable = () => new Problem(503, 'Kasa discovery could not run on the server network');
const offline = () => new Problem(503, 'Roost could not confirm the device state. Check that the device is reachable and refresh before trying again.');
const deviceId = (key: string) => 'kasa.' + createHash('sha256').update(key).digest('hex').slice(0, 32);
type Binding = { key: string; address: string };
type Connection = { id: string; name: string; model: string; kind: 'switch'; provider: 'kasa'; room: string; simulated: false; on: boolean; last_seen_at: string; outlet?: number; reachable?: boolean };
type Session = { id: number; role: string };

export function kasaHome(db: DatabaseSync, adapter: KasaAdapter, history: DeviceHistory, maintenanceActive?: () => boolean, unavailable?: (id: string) => void, recordLog?: RecordOperationalLog, observe?: StateObservation) {
  const readLog = deviceReadLog('kasa',recordLog);
  const binding = db.prepare("SELECT body FROM records WHERE kind='kasa-binding' AND id=?");
  const bindings = db.prepare("SELECT id,body FROM records WHERE kind='kasa-binding'");
  const homeDevice = db.prepare("SELECT body FROM records WHERE kind='device' AND id=?");
  const insert = db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?)');
  let snapshot: { id: string; owner: number; expires: number; candidates: Map<string, KasaCandidate> } | undefined;
  let scanning = false;
  let importing = false;
  const pending = new Set<string>();
  const activeReads = new Map<string, { superseded: boolean }>();
  let stopped = false;
  let monitoringRevision = 0;
  let polling: Promise<void> | undefined;
  const parse = <T>(body: unknown): T => JSON.parse(Buffer.from(body as Uint8Array).toString('utf8')) as T;
  const encode = (data: unknown) => Buffer.from(JSON.stringify(data));

  // End the old interval at the last observation before recording new state.
  // Run at startup and after a hold, never write history during the hold itself.
  function breakMonitoringHistory() {
    db.exec('BEGIN');
    try {
      for (const {id} of bindings.all()) {
        const row = homeDevice.get(String(id));
        if (!row) continue;
        const device = parse<Connection>(row.body);
        if (device.provider !== 'kasa' || device.simulated !== false || device.reachable === false) continue;
        const lastSeen = Date.parse(device.last_seen_at);
        history.update({...device, reachable:false}, null, Number.isFinite(lastSeen) ? Math.min(lastSeen, Date.now()) : undefined);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  if (!maintenanceActive?.()) breakMonitoringHistory();
  function suspend() {
    monitoringRevision++;
    for (const ticket of activeReads.values()) ticket.superseded = true;
  }
  function prepareRemoval(id: string) {
    const row = binding.get(id);
    if (!row) throw new Problem(404, 'Device not found');
    const {address} = parse<Binding>(row.body);
    if (pending.has(address)) throw new Problem(409, 'A device operation is already in progress. Try again.');
    return () => {
      const read = activeReads.get(address);
      if (read) read.superseded = true;
      snapshot?.candidates.delete(id);
    };
  }

  async function poll() {
    if (maintenanceActive?.()) return;
    const groups = new Map<string, {id: string; key: string}[]>();
    for (const row of bindings.all()) {
      const {address, key} = parse<Binding>(row.body);
      const group = groups.get(address) ?? [];
      group.push({id: String(row.id), key});
      groups.set(address, group);
    }
    const queue = groups.entries();
    async function worker() {
      while (!stopped && !maintenanceActive?.()) {
        const next = queue.next();
        if (next.done) return;
        const [address, group] = next.value;
        const targets = group.filter(({id,key}) => {
          const row = binding.get(id);
          if (!row) return false;
          const current = parse<Binding>(row.body);
          return current.address === address && current.key === key;
        });
        if (!targets.length || pending.has(address)) continue;
        const ticket = {superseded: false};
        activeReads.set(address, ticket);
        let live: KasaCandidate[] | undefined;
        try { live = await (adapter.readAll?.(address) ?? adapter.read(address).then(device => [device])); }
        catch (error) {
          if (error instanceof KasaTcpCapacity) continue;
        }
        finally { activeReads.delete(address); }
        if (stopped || ticket.superseded || maintenanceActive?.()) continue;
        const at = Date.now();
        for (const target of targets) {
          const row = homeDevice.get(target.id);
          if (!row) continue;
          const device = parse<Connection>(row.body);
          const verified = live?.find(item => item.key === target.key && item.address === address);
          if (verified) {
            history.update({...device, on: verified.on, reachable: true, last_seen_at: new Date(at).toISOString()}, verified.on, at);
            readLog.confirmed(target.id);
            observe?.(target.id,'kasa',{on:verified.on});
          } else {
            if (device.reachable !== false) {
              history.update({...device, reachable: false}, null, at);
              unavailable?.(target.id);
            }
            readLog.failed(target.id,live?.length ? 'identity' : 'unconfirmed');
            observe?.(target.id,'kasa');
          }
        }
      }
    }
    const workers = await Promise.allSettled(Array.from({length: Math.min(groups.size, pollConcurrency)}, () => worker()));
    if (workers.some(result => result.status === 'rejected')) throw new Error('Kasa poll worker failed');
  }
  const timer = setInterval(() => {
    polling ??= poll().catch(() => { recordLog?.('kasa-poll'); console.error('Roost could not poll enrolled Kasa devices'); }).finally(() => { polling = undefined; });
  }, pollInterval).unref();
  async function stop() {
    stopped = true;
    clearInterval(timer);
    await polling;
  }

  function owner(session: Session) {
    if (session.role !== 'owner') throw new Problem(403, 'Only the owner can add devices');
  }

  async function route(req: Request, path: string, session: Session, recheck: () => Promise<Session>) {
    if (path === networksPath) {
      owner(session);
      if (req.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
      try {
        const networks = (adapter.listNetworks?.() ?? []).map(({id, name, subnet}) => ({id, name, subnet}));
        return json({networks});
      } catch { throw discoveryUnavailable(); }
    }
    if (path === discoverPath || path === importPath) {
      owner(session);
      if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      if (path === discoverPath) {
        const { address, network_ids } = await jsonBody(req, ['address', 'network_ids']);
        if (address !== undefined && !isKasaAddress(address)) throw new Problem(422, 'Enter a private IPv4 device address');
        let networkIds: string[] | undefined;
        if (network_ids !== undefined) {
          if (address !== undefined) throw new Problem(422, 'Choose a device address or networks, not both');
          if (!Array.isArray(network_ids) || !network_ids.length || network_ids.length > maxKasaNetworks ||
            network_ids.some(id => typeof id !== 'string' || !id.length || id.length > 128) || new Set(network_ids).size !== network_ids.length) {
            throw unavailableNetwork();
          }
          networkIds = network_ids;
        }
        if (scanning) throw new Problem(409, 'A Kasa discovery is already in progress');
        scanning = true;
        try {
          let candidates: KasaCandidate[];
          try {
            if (networkIds !== undefined) {
              const eligible = new Set(adapter.listNetworks?.().map(({id}) => id));
              if (networkIds.some(id => !eligible.has(id))) throw new KasaNetworkSelection();
              candidates = await adapter.discover(undefined, networkIds);
            } else candidates = await adapter.discover(address as string | undefined);
          } catch (error) {
            if (error instanceof KasaNetworkSelection) throw unavailableNetwork();
            throw discoveryUnavailable();
          }
          owner(await recheck());
          const seen = new Map<string, KasaCandidate>();
          const conflicts = new Set<string>();
          for (const candidate of candidates.slice(0, inventoryLimit)) {
            const id = deviceId(candidate.key);
            if (seen.has(id) && seen.get(id)?.address !== candidate.address) conflicts.add(id);
            seen.set(id, candidate);
          }
          for (const id of conflicts) seen.delete(id);
          snapshot = { id: randomUUID(), owner: session.id, expires: Date.now() + lifetime, candidates: seen };
          return json({ scan_id: snapshot.id, devices: [...seen].map(([id, c]) => ({ id, name: c.name, model: c.model, kind: c.kind, added: !!binding.get(id), ...(c.parentKey && {group_id: deviceId(c.parentKey), outlet: c.outlet, on: c.on}) })), expires_in_seconds: lifetime / 1000 });
        } finally { scanning = false; }
      }
      const { scan_id, devices } = await jsonBody(req, ['scan_id', 'devices']);
      if (!Array.isArray(devices) || devices.length < 1 || devices.length > selectionLimit) {
        throw new Problem(422, 'Select between 1 and 16 devices');
      }
      const review = snapshot;
      if (!review || review.id !== scan_id || review.expires <= Date.now() || review.owner !== session.id) throw stale();
      if (importing) throw new Problem(409, 'A Kasa import is already in progress');
      const selected = new Set<string>();
      const items = devices.map((item: unknown) => {
        if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => key !== 'id' && key !== 'room')) {
          throw new Problem(422, 'Each selection must have an ID and room');
        }
        const { id, room } = item as {id?: unknown; room?: unknown};
        if (typeof id !== 'string' || typeof room !== 'string' || !room.trim() || Buffer.byteLength(room.trim()) > 80 || /[\u0000-\u001f\u007f]/u.test(room.trim()) || selected.has(id)) {
          throw new Problem(422, 'Use unique devices and nonempty rooms up to 80 bytes');
        }
        selected.add(id);
        const candidate = review.candidates.get(id);
        if (!candidate || homeDevice.get(id)) throw stale();
        return { id, room: room.trim(), candidate };
      });
      importing = true;
      try {
        // Reconfirm every selected device without operating it. Wait for the entire
        // bounded batch even if one read fails before releasing the import gate.
        const confirmed = await Promise.allSettled(items.map(({ candidate }) => adapter.read(candidate.address, candidate.key)));
        owner(await recheck());
        if (review !== snapshot || review.expires <= Date.now()) throw stale();
        const saved = items.map(({ id, candidate, room }, index) => {
          const result = confirmed[index];
          if (result.status !== 'fulfilled') throw offline();
          const live = result.value;
          if (live.key !== candidate.key || live.address !== candidate.address || homeDevice.get(id)) throw stale();
          const device: Connection = { id, name: live.name, model: live.model, kind: live.kind, room, provider: 'kasa', simulated: false, on: live.on, reachable: true, last_seen_at: new Date().toISOString(), ...(live.outlet && {outlet: live.outlet}) };
          return { device, binding: { key: live.key, address: live.address } };
        });
        db.exec('BEGIN');
        try {
          for (const item of saved) {
            insert.run('kasa-binding', item.device.id, encode(item.binding));
            insert.run('device', item.device.id, encode(item.device));
            history.record(item.device.id, item.device.on, Date.parse(item.device.last_seen_at));
          }
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
        return json({ devices: saved.map(item => item.device) }, 201);
      } finally { importing = false; }
    }

    const match = /^\/api\/v1\/devices\/([^/]+)(\/refresh)?$/.exec(path);
    if (!match) return null;
    let id: string;
    try { id = decodeURIComponent(match[1]); }
    catch { throw new Problem(400, 'Invalid path'); }
    if (!idPattern.test(id)) return null;
    if (!binding.get(id)) return null;
    const refresh = !!match[2];
    const method = refresh ? 'POST' : 'PATCH';
    if (req.method !== method) return new Response(null, { status: 405, headers: { Allow: refresh ? method : 'PATCH, DELETE' } });
    const on = !refresh ? (await jsonBody(req, ['on'])).on : undefined;
    if (!refresh && typeof on !== 'boolean') throw new Problem(422, 'Use a boolean power setting');
    return json(await operate(id, on as boolean | undefined, async () => { await recheck(); }));
  }

  async function operate(id: string, on: boolean | undefined, guard: () => void | Promise<void>, expected?: boolean) {
    let observedRevision: number | undefined;
    async function check() {
      await guard();
      if (stopped || maintenanceActive?.() || (observedRevision !== undefined && observedRevision !== monitoringRevision)) throw new Problem(503, 'Roost is unavailable');
    }
    await check();
    observedRevision = monitoringRevision;
    const current = binding.get(id);
    if (!current || !idPattern.test(id)) throw new Problem(404, 'Device not found');
    const target = parse<Binding>(current.body);
    if (pending.has(target.address) || pending.size >= selectionLimit) throw new Problem(409, 'A device operation is already in progress');
    if (!homeDevice.get(id)) throw new Problem(404, 'Device not found');
    pending.add(target.address);
    const background = activeReads.get(target.address);
    if (background) background.superseded = true;
    function markUnconfirmed() {
      const row = homeDevice.get(id);
      if (row) history.update({...parse<Connection>(row.body), reachable:false}, null);
      unavailable?.(id);
      observe?.(id,'kasa');
    }
    try {
      let live: KasaCandidate;
      async function beforeWrite(current: boolean) {
        await check();
        if (expected !== undefined && current !== expected) throw new Problem(409, 'Device state changed during synchronization');
      }
      try { live = typeof on === 'boolean' ? await adapter.power(target.address, target.key, on, beforeWrite) : await adapter.read(target.address, target.key); }
      catch (error) {
        if (error instanceof Problem) throw error;
        // A failed targeted read also breaks the group baseline, even if the
        // background reader succeeds before the next automation round.
        if (!(error instanceof KasaTcpCapacity)) {
          await check();
          markUnconfirmed();
        }
        throw offline();
      }
      await check();
      if (target.key !== live.key || target.address !== live.address) {
        markUnconfirmed();
        throw offline();
      }
      // An owner may edit metadata while the device is responding.
      const row = homeDevice.get(id);
      if (!row) throw new Problem(404, 'Device not found');
      const at = Date.now();
      const confirmed = { ...parse<Connection>(row.body), on: live.on, reachable: true, last_seen_at: new Date(at).toISOString() };
      history.update(confirmed, live.on, at);
      // Only reads create triggers; power readback confirms the originating command.
      observe?.(id,'kasa',{on:live.on},{commandReadback:on !== undefined});
      if (typeof on === 'boolean' && live.on !== on) throw new Problem(503, 'The device did not report the requested power state.');
      return confirmed;
    } finally { pending.delete(target.address); }
  }
  return { route, stop, operate, prepareRemoval, suspend, resume:breakMonitoringHistory };
}
