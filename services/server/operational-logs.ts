import type { DatabaseSync } from 'node:sqlite';

const catalog = {
  'server-start': {level:'info', source:'Server', message:'Roost started'},
  'request-failure': {level:'error', source:'Server', message:'An internal request failed'},
  'history-prune': {level:'error', source:'Server', message:'Could not prune device history'},
  'owner-setup-cleanup': {level:'error', source:'Server', message:'Could not clean up desktop owner setup'},
  'kasa-poll': {level:'error', source:'Kasa', message:'Could not poll enrolled devices'},
  'kasa-read-failed': {level:'warning', source:'Kasa', message:'Device read failed'},
  'kasa-read-recovered': {level:'info', source:'Kasa', message:'Device read recovered'},
  'automation-poll': {level:'error', source:'Automations', message:'Could not check synchronization groups'},
  'schedule-poll': {level:'error', source:'Automations', message:'Could not check scheduled actions'},
  'mysa-scan': {level:'warning', source:'Mysa', message:'Could not scan for thermostats'},
  'mysa-pairing': {level:'warning', source:'Mysa', message:'Pairing could not finish'},
  'mysa-pairing-trace': {level:'info', source:'Mysa', message:'Pairing trace'},
  'mysa-poll': {level:'error', source:'Mysa', message:'Could not update thermostat observations'},
  'mysa-finalize': {level:'error', source:'Mysa', message:'Could not finalize a confirmed HomeKit operation'},
  'mysa-unpair': {level:'warning', source:'Mysa', message:'HomeKit did not confirm unpairing'},
  'mysa-read-failed': {level:'warning', source:'Mysa', message:'Device read failed'},
  'mysa-read-recovered': {level:'info', source:'Mysa', message:'Device read recovered'},
  'daikin-poll': {level:'error', source:'Daikin', message:'Could not update heat pump observations'},
  'daikin-read-failed': {level:'warning', source:'Daikin', message:'Device read failed'},
  'daikin-read-recovered': {level:'info', source:'Daikin', message:'Device read recovered'},
  'petsafe-pairing': {level:'info', source:'Zigbee', message:'PetSafe pairing attempt'},
} as const;

const limit = 500;
const pairingDetail = /^stage=(?:pairing|transport-recheck|worker-start|setup-code-check|pair-setup-start|pair-setup-finish|pairing-receipt|local-journal|discovery-recheck|owner-recheck|local-save) outcome=(?:failed|timeout|worker-exit|not-confirmed)$/;
const tracePrefix = /^attempt=[\da-f]{8} elapsed=\d{1,6}ms step=(?:pairing|transport-recheck|worker-start|setup-code-check|pair-setup-start|pair-setup-finish|pairing-receipt|local-journal|discovery-recheck|owner-recheck|local-save) /;
const traceEvent = /^event=(?:phase|observer-unavailable|method-standard|method-with-auth|request-start|tcp-connect|tcp-peer-end|tcp-close|request-written|response-bytes|http-parse-error|http-complete|saved|failed|timeout|worker-exit|not-confirmed|tcp-error code=(?:ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EACCES|EADDRNOTAVAIL|EPIPE|other)|http-headers status=(?:0|[1-9]\d\d) framing=(?:none|content-length|transfer-encoding))$/;
const petSafeDetail = new RegExp('^stage=[a-z_]{1,40}(?: step=[a-z_]{1,20} status=(?:none|\\d{1,3}) fault=[a-z_]{1,30} ' +
  'child_slots=(?:unknown|\\d{1,5})>(?:unknown|\\d{1,5})| channel=\\d{1,2} ' +
  'child_slots=(?:unknown|\\d{1,5})>(?:unknown|\\d{1,5}) window=\\d{1,6}ms ' +
  'fault=[a-z_]{1,30} joins=(?:none|[\\d:x,]{1,150}) children=\\d{1,3} ' +
  'callbacks=(?:none|[\\da-fx,]{1,100}))?$');
export type RecordOperationalLog = (event: keyof typeof catalog, detail?: string) => void;
export const logsPath = '/api/v1/settings/logs';
const readReasons = {
  unconfirmed:'Read could not be confirmed',
  identity:'Identity did not match',
  'daikin-identity':'Could not verify adapter identity response',
  'daikin-sensor':'Could not verify sensor response',
  'daikin-control':'Could not verify control status response',
  'mysa-sensor':'Invalid sensor reading',
} as const;
type ReadReason = keyof typeof readReasons;
type Provider = 'kasa' | 'mysa' | 'daikin';
const readEvent = /^(kasa|mysa|daikin)-read-(failed|recovered)$/;
const readDetail = /^Device ((kasa|mysa|daikin)\.[a-f0-9]{32})(?: · (.+))?$/;

export function deviceReadLog(provider: Provider, record?: RecordOperationalLog) {
  return {
    failed(id: string, reason: ReadReason = 'unconfirmed') {
      record?.(`${provider}-read-failed`, `Device ${id} · ${readReasons[reason]}`);
    },
    confirmed(id: string) {
      record?.(`${provider}-read-recovered`, `Device ${id}`);
    },
  };
}

export function operationalLogs(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS operational_logs (
    id INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL, event TEXT NOT NULL, detail TEXT
  );
  CREATE TRIGGER IF NOT EXISTS bound_operational_logs AFTER INSERT ON operational_logs BEGIN
    DELETE FROM operational_logs WHERE id < (SELECT id FROM operational_logs ORDER BY id DESC LIMIT 1 OFFSET ${limit - 1});
  END;
  CREATE TABLE IF NOT EXISTS device_read_outages (device_id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS clear_removed_device_outage AFTER DELETE ON records WHEN OLD.kind='device' BEGIN
    DELETE FROM device_read_outages WHERE device_id=OLD.id;
  END;`);
  const insert = db.prepare('INSERT INTO operational_logs(occurred_at,event,detail) VALUES(?,?,?)');
  const latest = db.prepare('SELECT occurred_at,event,detail FROM operational_logs ORDER BY id DESC LIMIT ?');
  const outage = db.prepare('SELECT 1 FROM device_read_outages WHERE device_id=?');
  const openOutage = db.prepare('INSERT OR IGNORE INTO device_read_outages(device_id) VALUES(?)');
  const closeOutage = db.prepare('DELETE FROM device_read_outages WHERE device_id=?');
  // Never collect console output, raw exceptions, request metadata, or provider payloads.
  function safeDetail(event: string, detail: unknown) {
    if (typeof detail !== 'string' || /[\r\n]/.test(detail)) return null;
    if (event === 'mysa-pairing' && pairingDetail.test(detail)) return detail;
    if (event === 'mysa-pairing-trace' && tracePrefix.test(detail) && traceEvent.test(detail.replace(tracePrefix,''))) return detail;
    if (event === 'petsafe-pairing' && petSafeDetail.test(detail)) return detail;
    const read = readEvent.exec(event);
    if (read) {
      const entry = readDetail.exec(detail);
      if (entry?.[2] === read[1] && (read[2] === 'failed'
        ? Object.values(readReasons).some(reason=>reason === entry[3]) : entry[3] === undefined)) return detail;
    }
    return null;
  }
  const record: RecordOperationalLog = (event, detail) => {
    if (!Object.hasOwn(catalog,event)) return;
    const safe = safeDetail(event,detail);
    const read = readEvent.exec(event);
    if ((event === 'mysa-pairing-trace' || read) && safe === null) return;
    try {
      if (!read) {
        insert.run(new Date().toISOString(),event,safe);
        return;
      }
      const id = readDetail.exec(safe!)![1];
      const failed = read[2] === 'failed';
      if (Boolean(outage.get(id)) === failed) return;
      // Keep deduplication durable and independent of the bounded log history.
      db.exec('SAVEPOINT read_log_transition');
      try {
        const changed = (failed ? openOutage : closeOutage).run(id).changes;
        if (changed) insert.run(new Date().toISOString(),event,safe);
        db.exec('RELEASE read_log_transition');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK TO read_log_transition; RELEASE read_log_transition');
        throw error;
      }
    }
    catch { /* A log write must not alter the result of the operation being recorded. */ }
  };
  return {record, list: () => latest.all(limit).flatMap(({occurred_at,event,detail}) => {
    if (typeof event !== 'string' || !Object.hasOwn(catalog,event)) return [];
    return [{occurred_at,event,...catalog[event as keyof typeof catalog],detail:safeDetail(event,detail)}];
  })};
}
