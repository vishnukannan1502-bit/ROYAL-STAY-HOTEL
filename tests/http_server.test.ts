import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseEngine } from '../src/engine.ts';
import { createDbServer } from '../src/server.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('HTTP Web Studio API', () => {
  it('serves Studio UI, seeds sample DB, executes queries, and handles transactions over HTTP', async () => {
    const dir = makeTempDir('strata-http-');
    const engine = new DatabaseEngine(dir, 'webdb');
    const server = createDbServer(engine);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlResp = await fetch(`${baseUrl}/`);
      assert.equal(htmlResp.status, 200);
      const html = await htmlResp.text();
      assert.ok(html.includes('StrataDB Studio'));

      const seedResp = await fetch(`${baseUrl}/api/seed`, { method: 'POST' });
      const seedData = (await seedResp.json()) as { ok: boolean; seeded: boolean };
      assert.equal(seedData.ok, true);
      assert.equal(seedData.seeded, true);

      const queryResp = await fetch(`${baseUrl}/api/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sql: `SELECT c.name, COUNT(*) AS orders FROM orders o JOIN customers c ON o.customer_id = c.id GROUP BY c.name ORDER BY orders DESC;`,
        }),
      });
      const queryData = (await queryResp.json()) as {
        ok: boolean;
        results: Array<{ rows: Array<{ name: string; orders: number }> }>;
      };
      assert.equal(queryData.ok, true);
      assert.equal(queryData.results[0].rows[0].name, 'Alice Vance');
      assert.equal(queryData.results[0].rows[0].orders, 2);

      const txBegin = await fetch(`${baseUrl}/api/tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'BEGIN' }),
      });
      assert.equal(txBegin.status, 200);

      const txRollback = await fetch(`${baseUrl}/api/tx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'ROLLBACK' }),
      });
      assert.equal(txRollback.status, 200);

      const badResp = await fetch(`${baseUrl}/api/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT * FROM nonexistent;' }),
      });
      assert.equal(badResp.status, 400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      engine.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
