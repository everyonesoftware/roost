import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { json, jsonBody, Problem } from './http.js';

const providers = [
  { id: 'kasa', name: 'TP-Link Kasa' },
  { id: 'daikin', name: 'Daikin' },
  { id: 'mysa', name: 'Mysa' },
  { id: 'samsung', name: 'Samsung' },
  { id: 'eufy', name: 'Eufy' },
  { id: 'zigbee', name: 'Generic Zigbee' },
];

type Fields = Record<string, unknown>;
type Settings = { mode?: string; setpoint_f?: number; on?: boolean };
type Device = Settings & {
  id: string; name: string; provider: string; kind: string; simulated: boolean;
};
type Section = { id: string; name: string; device_ids: string[] };
type Dashboard = { sections: Section[] };
type Action = Settings & { device_id: string };
type Scene = { id: string; name: string; actions: Action[] };
type RecordKind = 'device' | 'dashboard' | 'scene' | 'automation';
const retiredDeviceId = /^smartthings\.[a-f0-9]{32}$/;

const identifier = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const settingsKeys = ['mode', 'setpoint_f', 'on'];
const actionKeys = ['device_id', ...settingsKeys];
const invalid = (message: string) => new Problem(422, message);
const malformed = () => new Problem(400, 'Expected one valid JSON object');
const notFound = () => new Problem(404, 'Record not found');

function readJson<T>(body: SQLOutputValue): T {
  if (typeof body !== 'string' && !(body instanceof Uint8Array)) {
    throw new Error('Invalid record body type');
  }
  return JSON.parse(typeof body === 'string' ? body : Buffer.from(body).toString('utf8')) as T;
}

function read<T>(db: DatabaseSync, kind: RecordKind, id: string): T | undefined {
  const row = db.prepare('SELECT body FROM records WHERE kind=? AND id=?').get(kind, id);
  return row ? readJson<T>(row.body) : undefined;
}

function list(db: DatabaseSync, kind: RecordKind): unknown[] {
  return db.prepare('SELECT body FROM records WHERE kind=? ORDER BY id').all(kind)
    .map((row) => readJson(row.body));
}

function save(db: DatabaseSync, kind: RecordKind, id: string, value: unknown, insertOnly = false): void {
  const sql = 'INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) ';
  const { changes } = db.prepare(sql + (insertOnly ? 'DO NOTHING' : 'DO UPDATE SET body=excluded.body'))
    .run(kind, id, Buffer.from(JSON.stringify(value)));
  if (insertOnly && !changes) throw new Problem(409, 'ID already exists');
}

function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function unpinDevices(db: DatabaseSync, ids: ReadonlySet<string>) {
  const dashboard = read<Dashboard>(db, 'dashboard', 'home');
  if (dashboard?.sections.some(section => section.device_ids.some(id => ids.has(id)))) {
    for (const section of dashboard.sections) section.device_ids = section.device_ids.filter(id => !ids.has(id));
    save(db, 'dashboard', 'home', dashboard);
  }
}

// Called only after the enrolled Mysa acknowledges removal of our controller.
export function forgetMysaDevice(db: DatabaseSync, id: string) {
  transaction(db, () => {
    unpinDevices(db, new Set([id]));
    db.prepare('DELETE FROM mysa_bindings WHERE id=?').run(id);
    db.prepare("DELETE FROM records WHERE kind='device' AND id=?").run(id);
    db.prepare('DELETE FROM mysa_attempts WHERE id=?').run(id);
  });
}

// Run before starting providers or serving the home API. The device-delete
// trigger removes its history in the same transaction as its other references.
export function retireSmartThings(db: DatabaseSync) {
  transaction(db, () => {
    const retired = new Set<string>();
    const kasa = new Set<string>();
    for (const row of db.prepare("SELECT id,body FROM records WHERE kind='device'").all()) {
      const device = readJson<Device>(row.body);
      if (device.simulated !== false) continue;
      if (device.provider === 'smartthings') retired.add(String(row.id));
      if (device.provider === 'kasa') kasa.add(String(row.id));
    }
    if (!retired.size) return;
    unpinDevices(db, retired);
    const remove = db.prepare('DELETE FROM records WHERE kind=? AND id=?');
    for (const row of db.prepare("SELECT id,body FROM records WHERE kind='automation'").all()) {
      const rule = readJson<{device_ids: string[]}>(row.body);
      if (!rule.device_ids.some(id => retired.has(id))) continue;
      const device_ids = rule.device_ids.filter(id => kasa.has(id));
      if (device_ids.length < 2) remove.run('automation', String(row.id));
      else save(db, 'automation', String(row.id), {...rule, device_ids});
    }
    for (const id of retired) {
      remove.run('smartthings-binding', id);
      remove.run('device', id);
    }
  });
}

const dayMs = 86_400_000;
const historyLimit = 1024;

export function deviceHistory(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_state_history (
      sequence INTEGER PRIMARY KEY, device_id TEXT NOT NULL, at_ms INTEGER NOT NULL, state INTEGER CHECK(state IN (0,1))
    );
    CREATE INDEX IF NOT EXISTS device_history_timeline ON device_state_history(device_id, at_ms, sequence);
    CREATE INDEX IF NOT EXISTS device_history_retention ON device_state_history(at_ms);
    CREATE TRIGGER IF NOT EXISTS discard_device_history AFTER DELETE ON records WHEN OLD.kind='device' BEGIN
      DELETE FROM device_state_history WHERE device_id=OLD.id;
    END;
  `);
  const latest = db.prepare('SELECT at_ms, state FROM device_state_history WHERE device_id=? ORDER BY at_ms DESC, sequence DESC LIMIT 1');
  const append = db.prepare('INSERT INTO device_state_history(device_id, at_ms, state) VALUES(?,?,?)');
  const update = db.prepare("UPDATE records SET body=? WHERE kind='device' AND id=?");
  const prior = db.prepare('SELECT state FROM device_state_history WHERE device_id=? AND at_ms<? ORDER BY at_ms DESC, sequence DESC LIMIT 1');
  const range = db.prepare('SELECT at_ms, state FROM device_state_history WHERE device_id=? AND at_ms BETWEEN ? AND ? ORDER BY at_ms DESC, sequence DESC LIMIT ?');
  const sweep = db.prepare(`DELETE FROM device_state_history AS event WHERE at_ms<? AND sequence != (
    SELECT sequence FROM device_state_history WHERE device_id=event.device_id AND at_ms<? ORDER BY at_ms DESC, sequence DESC LIMIT 1
  )`);

  function record(id: string, on: boolean | null, at = Date.now()) {
    const last = latest.get(id);
    const state = on === null ? null : Number(on);
    if (state !== (last?.state ?? null)) append.run(id, Math.max(at, Number(last?.at_ms ?? at)), state);
  }

  return {
    record,
    // Only guarded, identity-checked provider observations use this writer.
    // Keep the device's current row and its transition in the same commit.
    update<T extends {id: string}>(device: T, on: boolean | null, at?: number) {
      const write = () => {
        if (update.run(Buffer.from(JSON.stringify(device)), device.id).changes) record(device.id, on, at);
      };
      if (db.isTransaction) write();
      else transaction(db, write);
    },
    prune() {
      const cutoff = Date.now() - 8 * dayMs;
      // Keep one older observed state to establish a quiet device's baseline.
      sweep.run(cutoff, cutoff);
    },
    read(id: string, days: number) {
      const to = Date.now(), from = to - days * dayMs;
      const rows = range.all(id, from, to, historyLimit + 1);
      const truncated = rows.length > historyLimit;
      if (truncated) rows.pop();
      const iso = (at: number) => new Date(at).toISOString();
      const asState = (state: SQLOutputValue | undefined) => state == null ? null : state === 1;
      return {id, from:iso(from), to:iso(to), initial:truncated ? null : asState(prior.get(id, from)?.state),
        events:rows.reverse().map(row => ({at:iso(Number(row.at_ms)), on:asState(row.state)})), truncated};
    },
  };
}

export type DeviceHistory = ReturnType<typeof deviceHistory>;

function nestedObject(value: unknown, keys: readonly string[]): Fields {
  if (value === null) return {};
  if (typeof value !== 'object' || value === undefined || Array.isArray(value)) throw malformed();
  if (Object.keys(value).some((key) => !keys.includes(key))) throw malformed();
  return value as Fields;
}

function string(value: unknown): string {
  if (value == null) return '';
  if (typeof value !== 'string') throw malformed();
  return value;
}

function array(value: unknown): unknown[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw malformed();
  return value;
}

function trimmedName(value: unknown): string {
  return string(value).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
}

function validName(name: string): boolean {
  return name.length > 0 && Buffer.byteLength(name) <= 120;
}

function parseSettings({ mode, setpoint_f, on }: Fields): Settings {
  const settings: Settings = {};
  if (mode != null) settings.mode = string(mode);
  if (setpoint_f != null) {
    if (typeof setpoint_f !== 'number' || !Number.isInteger(setpoint_f) ||
      setpoint_f < -(2 ** 63) || setpoint_f >= 2 ** 63) throw malformed();
    settings.setpoint_f = setpoint_f;
  }
  if (on != null) {
    if (typeof on !== 'boolean') throw malformed();
    settings.on = on;
  }
  return settings;
}

function apply(device: Device, settings: Settings): Device {
  const { mode, setpoint_f, on } = settings;
  if (mode === undefined && setpoint_f === undefined && on === undefined) {
    throw invalid('At least one setting is required');
  }
  if (mode !== undefined) {
    if (device.kind !== 'thermostat') throw invalid('Mode requires a thermostat');
    if (!['heat', 'cool', 'auto', 'off'].includes(mode)) throw invalid('Mode must be heat, cool, auto, or off');
  }
  if (setpoint_f !== undefined && (device.kind !== 'thermostat' || setpoint_f < 45 || setpoint_f > 90)) {
    throw invalid('Thermostat setpoint must be 45 through 90 °F');
  }
  if (on !== undefined && device.kind === 'thermostat') {
    throw invalid('Use thermostat mode instead of a power setting');
  }
  return { ...device, ...settings };
}

function referencedDevice(db: DatabaseSync, id: string): Device {
  const device = read<Device>(db, 'device', id);
  if (!device) throw invalid('Unknown device: ' + id);
  return device;
}

function newDevice(fields: Fields): Device {
  const id = string(fields.id);
  const name = trimmedName(fields.name);
  const provider = string(fields.provider);
  const kind = string(fields.kind);
  if (!identifier.test(id) || !validName(name) || !providers.some((p) => p.id === provider)) {
    throw invalid('Valid ID, name, and provider are required');
  }
  const device: Device = { id, name, provider, kind, simulated: true };
  switch (kind) {
    case 'thermostat': return { ...device, mode: 'off', setpoint_f: 68 };
    case 'light':
    case 'switch':
    case 'lock': return { ...device, on: kind === 'lock' };
    default: throw invalid('Kind must be thermostat, light, switch, or lock');
  }
}

function updateDashboard(db: DatabaseSync, fields: Fields): Dashboard {
  const sections = array(fields.sections).map((value): Section => {
    const { id, name, device_ids } = nestedObject(value, ['id', 'name', 'device_ids']);
    return { id: string(id), name: trimmedName(name), device_ids: array(device_ids).map(string) };
  });
  const seen = new Set<string>();
  for (const { id, name, device_ids } of sections) {
    if (!identifier.test(id) || !validName(name) || seen.has(id)) {
      throw invalid('Sections need unique IDs and nonempty names');
    }
    seen.add(id);
    const pinned = new Set<string>();
    for (const deviceId of device_ids) {
      if (pinned.has(deviceId)) throw invalid('A device can only appear once per section');
      pinned.add(deviceId);
      referencedDevice(db, deviceId);
    }
  }
  const dashboard = { sections };
  save(db, 'dashboard', 'home', dashboard);
  return dashboard;
}

function updateScene(db: DatabaseSync, id: string, fields: Fields): Scene {
  const name = trimmedName(fields.name);
  const actions = array(fields.actions).map((value): Action => {
    const action = nestedObject(value, actionKeys);
    return { device_id: string(action.device_id), ...parseSettings(action) };
  });
  if (!identifier.test(id) || !validName(name) || actions.length < 1 || actions.length > 100) {
    throw invalid('A valid ID, name, and 1–100 actions are required');
  }
  const seen = new Set<string>();
  for (const { device_id, ...settings } of actions) {
    if (seen.has(device_id)) throw invalid('Combine all settings for each device in a single action');
    seen.add(device_id);
    const device = referencedDevice(db, device_id);
    if (!device.simulated) throw invalid('Scenes do not control physical devices yet');
    apply(device, settings);
  }
  const scene = { id, name, actions };
  save(db, 'scene', id, scene);
  return scene;
}

function runScene(db: DatabaseSync, id: string): { scene_id: string; devices: Device[] } {
  return transaction(db, () => {
    const scene = read<Scene>(db, 'scene', id);
    if (!scene) throw notFound();
    const devices = scene.actions.map(({ device_id, ...settings }) => {
      const target = referencedDevice(db, device_id);
      if (!target.simulated) throw invalid('Scenes do not control physical devices yet');
      const device = apply(target, settings);
      save(db, 'device', device.id, device);
      return device;
    });
    return { scene_id: scene.id, devices };
  });
}

function decodeId(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new Problem(400, 'Invalid path');
  }
}

function enrolledDevice(db: DatabaseSync, id: string, climate: 'none' | 'daikin' | 'all' = 'none'): Device {
  const device = read<Device>(db, 'device', id);
  if (climate === 'all' && device?.id === id && device.simulated === false && device.provider === 'mysa' &&
      db.prepare('SELECT 1 FROM mysa_bindings WHERE id=?').get(id)) return device;
  if (climate !== 'none' && device?.id === id && device.simulated === false && device.provider === 'daikin' && device.kind === 'thermostat' &&
      db.prepare("SELECT 1 FROM records WHERE kind='daikin-binding' AND id=?").get(id)) return device;
  if (device?.id !== id || device.simulated !== false || device.provider !== 'kasa' || device.kind !== 'switch' ||
    !db.prepare("SELECT 1 FROM records WHERE kind='kasa-binding' AND id=?").get(id)) throw notFound();
  return device;
}

function deviceName(raw: unknown, virtual: boolean) {
  const name = virtual ? string(raw).trim() : trimmedName(raw);
  if ((!virtual ? !validName(name) : !name || name.length > 64) || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw invalid(`Use a device name between 1 and ${virtual ? '64 characters' : '120 bytes'} without control characters`);
  }
  return name;
}

const metadataKeys = ['name', 'room', 'icon'] as const;
const deviceIcons = ['default', 'switch', 'plug', 'bulb', 'tree'];

export async function routeDeviceManagement(db: DatabaseSync, req: Request, path: string, session: {id: number; role: string}, options: {
  recheck: () => Promise<{id: number; role: string}>;
  blocked: () => boolean;
  prepareRemoval: (id: string, provider: string) => () => void;
  pruneAutomation: (id: string) => () => void;
  changeVirtualDevice: (id: string, name: string | null) => unknown;
  history: DeviceHistory;
}): Promise<Response | null> {
  const match = /^\/api\/v1\/devices\/([^/]+)(\/name|\/metadata|\/history|\/refresh)?$/.exec(path);
  if (!match) return null;
  const id = decodeId(match[1]);
  // Do not let a former physical ID fall through to the simulated PATCH route
  // (or answer based on role). Decode it the same way as the device routes.
  if (retiredDeviceId.test(id)) throw notFound();
  if (match[2] === '/refresh' || (!match[2] && req.method !== 'DELETE')) return null;
  if (match[2] === '/history') {
    enrolledDevice(db, id);
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response(null, {status:405, headers:{Allow:'GET, HEAD'}});
    const values = new URL(req.url).searchParams.getAll('days');
    const days = values[0] ?? '1';
    if (values.length > 1 || (days !== '1' && days !== '7')) throw invalid('History days must be 1 or 7');
    return json(options.history.read(id, Number(days)));
  }
  const rename = match[2] === '/name';
  const metadata = match[2] === '/metadata';
  if (rename && req.method !== 'PUT') return new Response(null, {status:405, headers:{Allow:'PUT'}});
  const ownerOnly = () => new Problem(403, metadata ? 'Only the owner can edit device details' : 'Only the owner can rename or remove devices');
  const recheckOwner = async () => {
    const current = await options.recheck();
    if (current.id !== session.id || current.role !== 'owner') throw ownerOnly();
    if (options.blocked()) throw new Problem(503, 'Roost is in maintenance');
  };
  if (metadata) {
    const device = enrolledDevice(db, id, 'all');
    if (req.method === 'GET' || req.method === 'HEAD') return json(device);
    if (req.method !== 'PUT') return new Response(null, {status:405, headers:{Allow:'GET, HEAD, PUT'}});
    if (session.role !== 'owner') throw ownerOnly();
    const fields = await jsonBody(req, metadataKeys);
    if (metadataKeys.some(key => !Object.hasOwn(fields, key))) throw malformed();
    const name = deviceName(fields.name, false);
    const room = trimmedName(fields.room) || 'Unassigned';
    const {icon} = fields;
    if (typeof fields.room !== 'string' || Buffer.byteLength(room) > 120 || /[\p{Cc}\p{Cs}]/u.test(room)) {
      throw invalid('Use a room up to 120 bytes without control characters');
    }
    if (typeof icon !== 'string' || !deviceIcons.includes(icon)) throw invalid('Choose a supported device icon');
    await recheckOwner();
    const updated = {...enrolledDevice(db, id, 'all'), name, room, icon};
    save(db, 'device', id, updated);
    return json(updated);
  }
  if (session.role !== 'owner') throw ownerOnly();
  const virtual = id.startsWith('virtual.');
  const name = rename ? deviceName((await jsonBody(req, ['name'])).name, virtual) : '';
  if (!rename && req.body) throw new Problem(400, 'Device removal does not accept a request body');
  await recheckOwner();
  if (virtual) return json(options.changeVirtualDevice(id, rename ? name : null));

  const device = enrolledDevice(db, id, rename ? 'all' : 'daikin');
  if (rename) {
    const updated = {...device, name};
    save(db, 'device', id, updated);
    return json(updated);
  }

  const cleanupProvider = options.prepareRemoval(id,device.provider);
  const cleanupAutomation = transaction(db, () => {
    const cleanup = options.pruneAutomation(id);
    unpinDevices(db, new Set([id]));
    const remove = db.prepare('DELETE FROM records WHERE kind=? AND id=?');
    remove.run(device.provider === 'daikin' ? 'daikin-binding' : 'kasa-binding', id);
    remove.run('device', id);
    return cleanup;
  });
  cleanupProvider();
  cleanupAutomation();
  return json({id});
}

export async function routeHome(db: DatabaseSync, req: Request, virtualDevices: () => unknown[] = () => []): Promise<Response | null> {
  const path = new URL(req.url).pathname;
  const { method } = req;
  const get = method === 'GET' || method === 'HEAD';
  const respond = (body: unknown, status = 200) => {
    const response = json(body, status);
    return method === 'HEAD' ? new Response(null, { status, headers: response.headers }) : response;
  };
  if (get && path === '/api/v1/integrations') return respond({ mode: 'simulation', providers });
  if (get && path === '/api/v1/devices') return respond([...list(db, 'device'), ...virtualDevices()]);
  if (method === 'POST' && path === '/api/v1/devices') {
    const device = newDevice(await jsonBody(req, ['id', 'name', 'provider', 'kind']));
    save(db, 'device', device.id, device, true);
    return respond(device, 201);
  }
  const deviceMatch = /^\/api\/v1\/devices\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && deviceMatch) {
    const id = decodeId(deviceMatch[1]);
    const settings = parseSettings(await jsonBody(req, settingsKeys));
    return respond(transaction(db, () => {
      const device = read<Device>(db, 'device', id);
      if (!device) throw notFound();
      if (!device.simulated) throw new Problem(503, 'Device connection is unavailable');
      const updated = apply(device, settings);
      save(db, 'device', device.id, updated);
      return updated;
    }));
  }
  if (get && path === '/api/v1/dashboard') {
    return respond(read<Dashboard>(db, 'dashboard', 'home') ?? { sections: [] });
  }
  if (method === 'PUT' && path === '/api/v1/dashboard') {
    return respond(updateDashboard(db, await jsonBody(req, ['sections'])));
  }
  if (get && path === '/api/v1/scenes') return respond(list(db, 'scene'));
  const sceneMatch = /^\/api\/v1\/scenes\/([^/]+)$/.exec(path);
  if (method === 'PUT' && sceneMatch) {
    return respond(updateScene(db, decodeId(sceneMatch[1]), await jsonBody(req, ['name', 'actions'])));
  }
  const runMatch = /^\/api\/v1\/scenes\/([^/]+)\/run$/.exec(path);
  if (method === 'POST' && runMatch) return respond(runScene(db, decodeId(runMatch[1])));

  let allow: string | undefined;
  if (path === '/api/v1/integrations' || path === '/api/v1/scenes') allow = 'GET, HEAD';
  else if (path === '/api/v1/devices') allow = 'GET, HEAD, POST';
  else if (path === '/api/v1/dashboard') allow = 'GET, HEAD, PUT';
  else if (deviceMatch) allow = 'PATCH';
  else if (sceneMatch) allow = 'PUT';
  else if (runMatch) allow = 'POST';
  if (!allow) return null;
  return new Response(method === 'HEAD' ? null : 'Method Not Allowed\n', {
    status: 405, headers: { allow, 'content-type': 'text/plain; charset=utf-8' },
  });
}
