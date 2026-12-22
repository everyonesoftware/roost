import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { json, jsonBody, Problem } from './http.js';

const path = '/api/v1/automations';
const keys = ['device_ids', 'enabled', 'virtual_device_name'];
const pollInterval = 5_000;
const cloudPollInterval = 15_000;
const operationWidth = 4;
type Session = {id: number; role: string};
type Guard = () => void | Promise<void>;
type Automation = {id: string; device_ids: string[]; enabled: boolean; virtual_device_name: string | null; virtual_device_id: string | null};
type PowerDevice = {id: string; provider: 'kasa' | 'smartthings'; lane: string; on: boolean; reachable: boolean};
type Snapshot = {values: Map<string, boolean>; observedAt: string; epoch: number};
type Options = {
  operate: (device: PowerDevice, on: boolean | undefined, guard: Guard, observation: boolean, expected?: boolean) => Promise<{on: boolean}>;
  smartThingsEpoch: () => number;
  smartThingsConnected: () => boolean;
  blocked: () => boolean;
};

function read<T>(body: SQLOutputValue | undefined): T | undefined {
  if (typeof body === 'string') return JSON.parse(body) as T;
  if (body instanceof Uint8Array) return JSON.parse(Buffer.from(body).toString('utf8')) as T;
}

export function automationHome(db: DatabaseSync, options: Options) {
  const records = db.prepare("SELECT body FROM records WHERE kind='automation' ORDER BY id");
  const record = db.prepare("SELECT body FROM records WHERE kind='automation' AND id=?");
  const deviceRecord = db.prepare("SELECT body FROM records WHERE kind='device' AND id=?");
  const binding = db.prepare('SELECT body FROM records WHERE kind=? AND id=?');
  const upsert = db.prepare("INSERT INTO records(kind,id,body) VALUES('automation',?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body");
  const remove = db.prepare("DELETE FROM records WHERE kind='automation' AND id=?");
  const list = () => records.all().map(row => read<Automation>(row.body)!);
  const busy = new Set<string>();
  const standalone = new Set<string>();
  const controls = new Set<Promise<Response>>();
  const snapshots = new Map<string, Snapshot>();
  const lastPoll = new Map<string, number>();
  const outages = new Map<string, number>();
  let suspension = 0;
  let stopped = false;
  let polling: Promise<void> | undefined;

  function eligible(id: string): PowerDevice | undefined {
    const row = read<Record<string, unknown>>(deviceRecord.get(id)?.body);
    if (row?.id !== id || row.simulated !== false || typeof row.on !== 'boolean' ||
      !['switch', 'plug', 'light'].includes(String(row.kind))) return;
    const provider = row.provider;
    if (provider !== 'kasa' && provider !== 'smartthings') return;
    const target = read<{address?: string}>(binding.get(`${provider}-binding`, id)?.body);
    if (!target || (provider === 'kasa' && !target.address)) return;
    return {id, provider, lane:target.address ? `kasa:${target.address}` : id, on:row.on, reachable:row.reachable !== false};
  }
  function members(rule: Automation) {
    return rule.device_ids.map(id => {
      const device = eligible(id);
      if (!device) throw new Problem(422, 'A member is no longer an enrolled on/off device');
      return device;
    });
  }
  function epoch(devices: PowerDevice[]) {
    return devices.some(d => d.provider === 'smartthings') ? options.smartThingsEpoch() : -1;
  }
  function snapshot(rule: Automation, values: Map<string, boolean>, generation: number) {
    snapshots.set(rule.id, {values, observedAt:new Date().toISOString(), epoch:generation});
  }
  function guard() {
    if (stopped || options.blocked()) throw new Problem(503, 'Roost is unavailable');
  }
  function invalidate(id?: string) {
    if (id === undefined) {
      suspension++;
      snapshots.clear();
      lastPoll.clear();
    } else {
      outages.set(id,(outages.get(id) ?? 0) + 1);
      for (const [rule,state] of snapshots) if (state.values.has(id)) snapshots.delete(rule);
    }
  }
  // Called inside the enrollment removal transaction. Reset the live baseline only after commit.
  function pruneDevice(id: string) {
    const rule = list().find(item => item.device_ids.includes(id));
    if (standalone.has(id) || (rule && busy.has(rule.id))) throw new Problem(409, 'A synchronization or power operation is in progress. Try again.');
    if (rule) {
      const device_ids = rule.device_ids.filter(deviceId => deviceId !== id);
      if (device_ids.length < 2) remove.run(rule.id);
      else upsert.run(rule.id, Buffer.from(JSON.stringify({...rule, device_ids})));
    }
    return () => {
      outages.delete(id);
      if (rule) {
        snapshots.delete(rule.id);
        lastPoll.delete(rule.id);
      }
    };
  }
  function operationGuard(devices: PowerDevice[], generation: number, recheck?: Guard): Guard {
    return async () => {
      if (recheck) await recheck();
      guard();
      if (generation !== epoch(devices)) throw new Problem(409, 'The SmartThings connection changed. Try again.');
    };
  }
  function virtual(rule: Automation) {
    const state = rule.enabled ? snapshots.get(rule.id) : undefined;
    const devices = rule.device_ids.map(eligible).filter(device => device !== undefined);
    const usesSmartThings = devices.some(device => device.provider === 'smartthings');
    const reachable = !!state && devices.length === rule.device_ids.length && (!usesSmartThings || options.smartThingsConnected()) &&
      devices.every(device => device.reachable && state.values.get(device.id) === device.on) && state.epoch === epoch(devices);
    const states = reachable ? new Set(state.values.values()) : new Set<boolean>();
    const on = states.size === 1 ? state?.values.get(rule.device_ids[0]) : undefined;
    return {id:rule.virtual_device_id!, name:rule.virtual_device_name!, provider:'roost', kind:'switch', virtual:true,
      simulated:false, room:'Unassigned', reachable, ...(on !== undefined && {on}), ...(state && {last_seen_at:state.observedAt})};
  }
  function virtualDevices() { return list().filter(rule => rule.virtual_device_id).map(virtual); }

  function changeVirtualDevice(id: string, name: string | null) {
    const rule = list().find(item => item.virtual_device_id === id);
    if (!rule) throw new Problem(404, 'Device not found');
    if (busy.has(rule.id)) throw new Problem(409, 'The synchronization group is busy. Try again.');
    const updated = {...rule, virtual_device_name:name, virtual_device_id:name === null ? null : id};
    upsert.run(rule.id, Buffer.from(JSON.stringify(updated)));
    return name === null ? {id} : virtual(updated);
  }

  async function mapBatch<R>(items: readonly PowerDevice[], run: (item: PowerDevice) => Promise<R>) {
    const results: PromiseSettledResult<R>[] = [];
    for (let i = 0; i < items.length; i += operationWidth) {
      // Multiple enrolled outlets can share one TCP endpoint; never ask its
      // per-address control gate to run two operations at once.
      const lanes = new Map<string, Promise<unknown>>();
      results.push(...await Promise.allSettled(items.slice(i, i + operationWidth).map(device => {
        const next = (lanes.get(device.lane) ?? Promise.resolve()).catch(() => {}).then(() => run(device));
        lanes.set(device.lane,next);
        return next;
      })));
    }
    return results;
  }

  async function pollGroup(rule: Automation) {
    if (busy.has(rule.id) || stopped || options.blocked()) return;
    busy.add(rule.id);
    try {
      const devices = members(rule);
      const generation = epoch(devices);
      const now = Date.now();
      if (generation !== -1 && now - (lastPoll.get(rule.id) ?? 0) < cloudPollInterval - 100) return;
      lastPoll.set(rule.id,now);
      const hold = suspension;
      const health = devices.map(device => outages.get(device.id));
      const ready = operationGuard(devices, generation);
      const check = async () => {
        await ready();
        if (hold !== suspension || devices.some((device,i) => health[i] !== outages.get(device.id))) {
          throw new Problem(503, 'A device became unavailable during synchronization');
        }
      };
      const before = devices.every(device => device.reachable) ? snapshots.get(rule.id) : undefined;
      const sample = async () => {
        const results = await mapBatch(devices, async device => [device.id, (await options.operate(device, undefined, check, true)).on] as const);
        await check();
        if (results.some(result => result.status === 'rejected')) throw new Problem(503, 'Could not sample the group');
        return new Map(results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []));
      };
      const values = await sample();
      // Start/restart/edit/reconnect establish a baseline without any writes.
      const changed = new Set(before?.epoch === generation ? [...values].filter(([id,on]) => before.values.get(id) !== on).map(([,on]) => on) : []);
      // Opposite changes in the same sample are ambiguous. Do not elect a winner.
      if (changed.size !== 1) { snapshot(rule, values, generation); return; }
      const on = changed.has(true);
      const targets = devices.filter(device => values.get(device.id) !== on);
      if (targets.length) {
        // Reads aren't atomic. Discard a round that changed while it was sampled,
        // and compare the target again at its own adapter's write boundary.
        const latest = await sample();
        if (devices.some(({id}) => latest.get(id) !== values.get(id))) {
          snapshots.delete(rule.id);
          return;
        }
      }
      const results = await mapBatch(targets, device => options.operate(device, on, check, false, values.get(device.id)));
      await check();
      if (results.some(result => result.status === 'rejected')) snapshots.delete(rule.id);
      else {
        for (const {id} of targets) values.set(id,on);
        snapshot(rule, values, generation);
      }
    } catch (error) {
      snapshots.delete(rule.id);
      if (!(error instanceof Problem)) throw error;
    } finally { busy.delete(rule.id); }
  }

  function poll() {
    if (stopped || options.blocked() || polling) return;
    // Serialize polls across groups; take each current record just before use.
    return polling = (async () => {
      for (const {id} of list()) {
        if (stopped || options.blocked()) break;
        const rule = read<Automation>(record.get(id)?.body);
        if (rule?.enabled) await pollGroup(rule);
      }
    })().catch(() => console.error('Roost could not check synchronization groups')).finally(() => { polling = undefined; });
  }
  const timer = setInterval(poll,pollInterval).unref();
  async function stop() {
    stopped = true;
    clearInterval(timer);
    await Promise.allSettled([polling, ...controls]);
  }

  async function track(work: Promise<Response>) {
    controls.add(work);
    try { return await work; }
    finally { controls.delete(work); }
  }

  async function control(rule: Automation, id: string, rawOn: unknown, recheck: Guard) {
    if (typeof rawOn !== 'boolean') throw new Problem(422, 'Use a boolean power setting');
    if (!rule.enabled || busy.has(rule.id)) throw new Problem(409, 'This synchronization group is paused or busy');
    busy.add(rule.id);
    try {
      const devices = members(rule);
      const generation = epoch(devices);
      const check = operationGuard(devices, generation, recheck);
      await check();
      const source = devices.find(device => device.id === id);
      // If initiating from a member, confirm that member before operating any peers.
      const confirmed = source ? await options.operate(source, rawOn, check, false) : undefined;
      const targets = devices.filter(device => device !== source);
      const results = await mapBatch(targets, device => options.operate(device, rawOn, check, false));
      await check();
      if (results.some(result => result.status === 'rejected')) {
        throw new Problem(503, 'Roost could not confirm all devices. Some devices may have changed.');
      }
      snapshot(rule, new Map(devices.map(device => [device.id, rawOn])), generation);
      if (!source) return json(virtual(rule));
      // The source was confirmed before its peers. Read its current name in
      // case the owner renamed it while we were waiting for peer readbacks.
      const row = read<{name: string}>(deviceRecord.get(source.id)?.body);
      return json(row ? {...confirmed, name:row.name} : confirmed);
    } catch (error) {
      snapshots.delete(rule.id);
      throw error;
    } finally { busy.delete(rule.id); }
  }

  async function route(req: Request, pathname: string, session: Session, recheck: () => Promise<Session>) {
    const detail = /^\/api\/v1\/automations\/(sync\.[a-f0-9-]{36})$/.exec(pathname);
    const authorize: Guard = async () => {
      if ((await recheck()).id !== session.id) throw new Problem(401, 'Your sign-in changed. Try again.');
    };
    if (pathname === path || detail) {
      if (pathname === path && (req.method === 'GET' || req.method === 'HEAD')) {
        const response = json(list());
        return req.method === 'HEAD' ? new Response(null, {headers:response.headers}) : response;
      }
      const method = detail ? 'PUT' : 'POST';
      if (req.method !== method) return new Response(null, {status:405,headers:{Allow:detail ? method : 'GET, HEAD, POST'}});
      if (session.role !== 'owner') throw new Problem(403, 'Only the owner can manage automations');
      const {device_ids, enabled, virtual_device_name} = await jsonBody(req, keys);
      const ids = device_ids as unknown[];
      if (!Array.isArray(ids) || ids.length < 2 || ids.some(id => typeof id !== 'string' || !eligible(id)) || new Set(ids).size !== ids.length) {
        throw new Problem(422, 'Select at least two distinct enrolled on/off devices');
      }
      const name = typeof virtual_device_name === 'string' ? virtual_device_name.trim() : null;
      if (typeof enabled !== 'boolean' || (virtual_device_name !== null && (!name || name.length > 64 || /[\u0000-\u001f\u007f]/u.test(name)))) {
        throw new Problem(422, 'Provide an enabled state and a valid virtual device name or null');
      }
      const current = await recheck();
      if (current.id !== session.id || current.role !== 'owner') throw new Problem(403, 'Only the owner can manage automations');
      guard();
      const rules = list();
      if (ids.some(id => !eligible(id as string))) throw new Problem(422, 'Select at least two distinct enrolled on/off devices');
      const existing = detail && rules.find(rule => rule.id === detail[1]);
      if (detail && !existing) throw new Problem(404, 'Automation not found');
      if ((existing && busy.has(existing.id)) || [...ids as string[], ...(existing ? existing.device_ids : [])].some(id => standalone.has(id))) {
        throw new Problem(409, 'The synchronization group is busy. Try again.');
      }
      if (rules.some(rule => rule.id !== (existing && existing.id) && rule.device_ids.some(id => ids.includes(id)))) {
        throw new Problem(409, 'A device can belong to only one synchronization group');
      }
      const id = existing ? existing.id : `sync.${randomUUID()}`;
      const rule: Automation = {id, device_ids:ids as string[], enabled, virtual_device_name:name,
        virtual_device_id:name ? `virtual.${id.slice(5)}` : null};
      upsert.run(id,Buffer.from(JSON.stringify(rule)));
      snapshots.delete(id);
      lastPoll.delete(id);
      return json(rule, existing ? 200 : 201);
    }
    const match = /^\/api\/v1\/devices\/([^/]+)(\/refresh)?$/.exec(pathname);
    if (!match) return null;
    let id: string;
    try { id = decodeURIComponent(match[1]); }
    catch { throw new Problem(400, 'Invalid path'); }
    if (id.startsWith('virtual.')) {
      const rule = list().find(item => item.virtual_device_id === id);
      if (!rule) throw new Problem(404, 'Device not found');
      if (match[2] || req.method !== 'PATCH') return new Response(null, {status:405,headers:{Allow:match[2] ? 'PATCH' : 'PATCH, DELETE'}});
    } else if (match[2] || req.method !== 'PATCH' || !eligible(id)) return null;
    const {on} = await jsonBody(req, ['on']);
    if (typeof on !== 'boolean') throw new Problem(422, 'Use a boolean power setting');
    await authorize();
    guard();
    const rule = list().find(item => item.virtual_device_id === id || (item.enabled && item.device_ids.includes(id)));
    if (rule) return track(control(rule,id,on,authorize));
    const device = eligible(id);
    if (!device) throw new Problem(404, 'Device not found');
    if (standalone.has(id)) throw new Problem(409, 'A device operation is already in progress');
    standalone.add(id);
    const check = operationGuard([device],epoch([device]),authorize);
    try { return await track(options.operate(device,on,check,false).then(value => json(value))); }
    finally { standalone.delete(id); }
  }
  return {route, stop, virtualDevices, invalidate, poll, pruneDevice, changeVirtualDevice};
}
