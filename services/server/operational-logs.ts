import type { DatabaseSync } from 'node:sqlite';

const catalog = {
  'server-start': {level:'info', source:'Server', message:'Roost started'},
  'request-failure': {level:'error', source:'Server', message:'An internal request failed'},
  'history-prune': {level:'error', source:'Server', message:'Could not prune device history'},
  'owner-setup-cleanup': {level:'error', source:'Server', message:'Could not clean up desktop owner setup'},
  'kasa-poll': {level:'error', source:'Kasa', message:'Could not poll enrolled devices'},
  'automation-poll': {level:'error', source:'Automations', message:'Could not check synchronization groups'},
  'mysa-scan': {level:'warning', source:'Mysa', message:'Could not scan for thermostats'},
  'mysa-pairing': {level:'warning', source:'Mysa', message:'Pairing could not finish'},
  'mysa-poll': {level:'error', source:'Mysa', message:'Could not update thermostat observations'},
  'mysa-finalize': {level:'error', source:'Mysa', message:'Could not finalize a confirmed HomeKit operation'},
  'mysa-unpair': {level:'warning', source:'Mysa', message:'HomeKit did not confirm unpairing'},
} as const;

const limit = 500;
const pairingDetail = /^stage=(?:pairing|transport-recheck|worker-start|setup-code-check|pair-setup-start|pair-setup-finish|pairing-receipt|local-journal|discovery-recheck|owner-recheck|local-save) outcome=(?:failed|timeout|worker-exit|not-confirmed)$/;
export type RecordOperationalLog = (event: keyof typeof catalog, detail?: string) => void;
export const logsPath = '/api/v1/settings/logs';

export function operationalLogs(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS operational_logs (
    id INTEGER PRIMARY KEY, occurred_at TEXT NOT NULL, event TEXT NOT NULL, detail TEXT
  );
  CREATE TRIGGER IF NOT EXISTS bound_operational_logs AFTER INSERT ON operational_logs BEGIN
    DELETE FROM operational_logs WHERE id < (SELECT id FROM operational_logs ORDER BY id DESC LIMIT 1 OFFSET ${limit - 1});
  END;`);
  const insert = db.prepare('INSERT INTO operational_logs(occurred_at,event,detail) VALUES(?,?,?)');
  const latest = db.prepare('SELECT occurred_at,event,detail FROM operational_logs ORDER BY id DESC LIMIT ?');
  // Never collect console output, raw exceptions, request metadata, or provider payloads.
  function safeDetail(event: string, detail: unknown) {
    return event === 'mysa-pairing' && typeof detail === 'string' && pairingDetail.test(detail) && !/[\r\n]/.test(detail) ? detail : null;
  }
  const record: RecordOperationalLog = (event, detail) => {
    if (!Object.hasOwn(catalog,event)) return;
    try { insert.run(new Date().toISOString(),event,safeDetail(event,detail)); }
    catch { /* A log write must not alter the result of the operation being recorded. */ }
  };
  return {record, list: () => latest.all(limit).flatMap(({occurred_at,event,detail}) => {
    if (typeof event !== 'string' || !Object.hasOwn(catalog,event)) return [];
    return [{occurred_at,event,...catalog[event as keyof typeof catalog],detail:safeDetail(event,detail)}];
  })};
}
