import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { deviceReadLog, operationalLogs } from './operational-logs.js';

test('operational logs keep only the newest 500 events and never store free-form details', () => {
  using db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID');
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

test('outage transitions are atomic and survive eviction from the operational log', () => {
  using db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID');
  const {record,list} = operationalLogs(db);
  const id = `daikin.${'a'.repeat(32)}`;
  const reads = deviceReadLog('daikin',record);
  db.exec(`CREATE TRIGGER reject_read_event BEFORE INSERT ON operational_logs BEGIN SELECT RAISE(ABORT,'fixture'); END`);
  reads.failed(id);
  assert.equal(db.isTransaction,false);
  assert.deepEqual(list(),[]);
  db.exec('DROP TRIGGER reject_read_event');
  reads.failed(id);
  assert.equal(list()[0]?.event,'daikin-read-failed');
  for (let i = 0; i < 500; i++) record('request-failure');
  record('daikin-read-recovered',`Device ${id} · private upstream text`);
  assert.ok(list().every(row=>row.event === 'request-failure'));
  reads.failed(id);
  assert.ok(list().every(row=>row.event === 'request-failure'));
  reads.confirmed(id);
  assert.equal(list()[0]?.event,'daikin-read-recovered');
});

test('PetSafe pairing logs keep the join trace and drop anything else', () => {
  using db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID');
  const {record,list} = operationalLogs(db);
  const detail = 'stage=no_device channel=15 child_slots=6>32 window=60012ms fault=none joins=3:2x1 children=1 ' +
    'callbacks=23x1,24x1';
  record('petsafe-pairing',detail);
  assert.equal(list()[0]?.detail,detail);
  const failed = 'stage=network_unconfirmed step=resume status=147 fault=none child_slots=6>6';
  record('petsafe-pairing',failed);
  assert.equal(list()[0]?.detail,failed);
  record('petsafe-pairing','stage=worker_timeout');
  assert.equal(list()[0]?.detail,'stage=worker_timeout');
  record('petsafe-pairing','stage=no_device ieee=1112131415161718');
  assert.equal(list()[0]?.detail,null);
});
