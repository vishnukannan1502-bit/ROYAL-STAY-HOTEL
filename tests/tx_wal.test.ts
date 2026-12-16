import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseEngine } from '../src/engine.ts';
import { WriteAheadLog } from '../src/tx/wal.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Transactions, WAL & Crash Recovery', () => {
  it('supports BEGIN / COMMIT / ROLLBACK and atomic autocommit failure rollback', () => {
    const dir = makeTempDir('strata-tx-');
    const db = new DatabaseEngine(dir, 'txdb');

    db.execute(`CREATE TABLE accounts (id INT PRIMARY KEY, owner TEXT UNIQUE NOT NULL, balance FLOAT NOT NULL);`);
    db.execute(`INSERT INTO accounts VALUES (1, 'Alice', 500), (2, 'Bob', 300);`);

    assert.throws(
      () => db.execute(`INSERT INTO accounts VALUES (3, 'Charlie', 100), (4, 'Alice', 999);`),
      /UNIQUE constraint failed/
    );
    const [afterAtomicFail] = db.execute(`SELECT COUNT(*) AS cnt FROM accounts;`);
    assert.equal(afterAtomicFail.rows[0].cnt, 2);

    db.execute(`BEGIN;`);
    db.execute(`UPDATE accounts SET balance = balance - 200 WHERE id = 1;`);
    db.execute(`DELETE FROM accounts WHERE id = 2;`);
    db.execute(`INSERT INTO accounts VALUES (3, 'Charlie', 400);`);
    db.execute(`ROLLBACK;`);

    const [afterRollback] = db.execute(`SELECT id, owner, balance FROM accounts ORDER BY id ASC;`);
    assert.deepEqual(afterRollback.rows, [
      { id: 1, owner: 'Alice', balance: 500 },
      { id: 2, owner: 'Bob', balance: 300 },
    ]);

    db.execute(`BEGIN;`);
    db.execute(`UPDATE accounts SET balance = balance - 100 WHERE id = 1;`);
    db.execute(`UPDATE accounts SET balance = balance + 100 WHERE id = 2;`);
    db.execute(`COMMIT;`);
    db.close();

    const dbReopened = new DatabaseEngine(dir, 'txdb');
    const [persisted] = dbReopened.execute(`SELECT id, balance FROM accounts ORDER BY id ASC;`);
    assert.deepEqual(persisted.rows, [
      { id: 1, balance: 400 },
      { id: 2, balance: 400 },
    ]);
    dbReopened.close();

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('recovers committed transactions and discards uncommitted WAL tail on simulated crash', () => {
    const dir = makeTempDir('strata-wal-');
    const db = new DatabaseEngine(dir, 'waldb');
    db.execute(`CREATE TABLE items (id INT PRIMARY KEY, label TEXT NOT NULL);`);
    db.execute(`INSERT INTO items VALUES (1, 'initial');`);
    db.close();

    const walPath = path.join(dir, 'waldb', 'wal.log');
    const wal = new WriteAheadLog(walPath);
    wal.append({ txId: 99, type: 'BEGIN' });
    wal.append({
      txId: 99,
      type: 'INSERT',
      tableName: 'items',
      rid: { pageId: 999, slotId: 0 },
      afterRow: { id: 2, label: 'committed-in-wal' },
    });
    wal.append({ txId: 99, type: 'COMMIT' }, true);
    wal.append({ txId: 100, type: 'BEGIN' });
    wal.append({
      txId: 100,
      type: 'INSERT',
      tableName: 'items',
      rid: { pageId: 999, slotId: 1 },
      afterRow: { id: 3, label: 'uncommitted-crash' },
    });
    wal.close();

    const recoveredDb = new DatabaseEngine(dir, 'waldb');
    const [res] = recoveredDb.execute(`SELECT id, label FROM items ORDER BY id ASC;`);
    assert.deepEqual(res.rows, [
      { id: 1, label: 'initial' },
      { id: 2, label: 'committed-in-wal' },
    ]);
    recoveredDb.close();

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
