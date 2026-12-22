import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { operationalLogs } from './operational-logs.js';

test('operational logs keep only the newest 500 events and never store free-form details', () => {
  using db = new DatabaseSync(':memory:');
  const {record,list} = operationalLogs(db);
  record('server-start');
  for (let i = 0; i < 498; i++) record('request-failure');
  record('mysa-pairing','stage=pair-setup-finish outcome=worker-exit');
  record('mysa-pairing','stage=pair-setup-start outcome=failed\nfixture confidential text');
  const rows = list();
  assert.equal(rows.length,500);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operational_logs').get()?.n,500);
  assert.equal(rows.at(-1)?.event,'request-failure');
  assert.equal(rows[0]?.event,'mysa-pairing');
  assert.equal(rows[0]?.detail,null);
  assert.equal(db.prepare('SELECT detail FROM operational_logs ORDER BY id DESC LIMIT 1').get()?.detail,null);
  assert.equal(rows[1]?.detail,'stage=pair-setup-finish outcome=worker-exit');
});
