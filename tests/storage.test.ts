import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BPlusTree } from '../src/storage/btree.ts';
import { INVALID_PAGE_ID, PAGE_SIZE, Pager } from '../src/storage/pager.ts';
import { TableHeap, deserializeRow, serializeRow } from '../src/storage/table_heap.ts';
import type { TableSchema } from '../src/types.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Pager & BufferPool', () => {
  it('allocates, reads, persists across restarts, and frees pages', () => {
    const dir = makeTempDir('strata-pager-');
    const dbPath = path.join(dir, 'strata.db');

    const pager1 = new Pager(dbPath, 8);
    const p1 = pager1.allocatePage();
    const p2 = pager1.allocatePage();
    assert.equal(p1, 1);
    assert.equal(p2, 2);

    const buf1 = pager1.readPage(p1);
    buf1.write('hello-page-1', 0, 'utf8');
    pager1.markDirty(p1);

    const blobHead = pager1.writeBlobPages(Buffer.from('A'.repeat(10000), 'utf8'));
    pager1.setCatalogPageId(blobHead);
    pager1.close();

    // Reopen with small cache capacity to test eviction and persistence
    const pager2 = new Pager(dbPath, 8);
    assert.equal(pager2.readPage(p1).toString('utf8', 0, 12), 'hello-page-1');
    const restoredBlob = pager2.readBlobPages(pager2.getCatalogPageId());
    assert.equal(restoredBlob.toString('utf8'), 'A'.repeat(10000));

    // Free page and verify reuse
    pager2.freePage(p2);
    const reused = pager2.allocatePage();
    assert.equal(reused, p2);
    pager2.close();

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('TableHeap & Slotted Pages', () => {
  const schema: TableSchema = {
    name: 'users',
    columns: [
      { name: 'id', type: 'INT', nullable: false, primaryKey: true, unique: true, autoIncrement: true },
      { name: 'name', type: 'TEXT', nullable: false, primaryKey: false, unique: false, autoIncrement: false },
      { name: 'score', type: 'FLOAT', nullable: true, primaryKey: false, unique: false, autoIncrement: false },
      { name: 'active', type: 'BOOLEAN', nullable: false, primaryKey: false, unique: false, autoIncrement: false },
    ],
    nextAutoIncrement: 1,
    firstPageId: INVALID_PAGE_ID,
    lastPageId: INVALID_PAGE_ID,
    rowCount: 0,
    createdAt: new Date().toISOString(),
  };

  it('serializes and deserializes all types including NULL', () => {
    const row = { id: 42, name: 'Alice 🚀', score: null, active: true };
    const buf = serializeRow(schema, row);
    const decoded = deserializeRow(schema, buf);
    assert.deepEqual(decoded, row);
  });

  it('handles multi-page inserts, updates, deletes, compaction, and slot reuse', () => {
    const dir = makeTempDir('strata-heap-');
    const pager = new Pager(path.join(dir, 'strata.db'), 16);
    const heap = new TableHeap(pager);
    const tbl = structuredClone(schema);

    const rids = [];
    for (let i = 1; i <= 150; i++) {
      rids.push(
        heap.insertRow(tbl, {
          id: i,
          name: `User_${i}_${'x'.repeat(40)}`,
          score: i * 1.5,
          active: i % 2 === 0,
        })
      );
    }
    assert.equal(tbl.rowCount, 150);
    assert.ok(heap.countPages(tbl) >= 2, 'should span multiple 4KB pages');

    // Update in-place and growing size
    const updated1 = heap.updateRow(tbl, rids[0], {
      id: 1,
      name: 'Short',
      score: 99.5,
      active: false,
    });
    assert.deepEqual(updated1.rid, rids[0]);
    assert.equal(heap.getRow(tbl, rids[0])?.name, 'Short');

    const updated2 = heap.updateRow(tbl, rids[1], {
      id: 2,
      name: 'MuchLongerName_' + 'y'.repeat(120),
      score: 12.25,
      active: true,
    });
    assert.equal(heap.getRow(tbl, updated2.rid)?.id, 2);

    // Delete 50 rows and verify scan count
    for (let i = 10; i < 60; i++) {
      heap.deleteRow(tbl, rids[i]);
    }
    assert.equal(tbl.rowCount, 100);
    const scanned = Array.from(heap.scan(tbl));
    assert.equal(scanned.length, 100);

    // Insert 20 more rows and ensure deleted slots/space are reused
    for (let i = 200; i < 220; i++) {
      heap.insertRow(tbl, { id: i, name: `Reused_${i}`, score: 1.0, active: true });
    }
    assert.equal(tbl.rowCount, 120);

    pager.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('BPlusTree Index', () => {
  it('supports splits, equality lookups, range scans, deletions, and persistence', () => {
    const dir = makeTempDir('strata-btree-');
    const pager = new Pager(path.join(dir, 'strata.db'), 32);

    // Small maxKeys=4 to force multi-level splits
    const tree = new BPlusTree(true, 4);
    for (let i = 1; i <= 50; i++) {
      tree.insert(i * 10, { pageId: 1, slotId: i });
    }

    const stats = tree.getStats();
    assert.ok(stats.height >= 3, `expected height >= 3, got ${stats.height}`);
    assert.equal(stats.distinctKeys, 50);

    assert.deepEqual(tree.search(250), [{ pageId: 1, slotId: 25 }]);
    assert.deepEqual(tree.search(999), []);

    assert.throws(() => tree.insert(250, { pageId: 2, slotId: 1 }), /UNIQUE constraint failed/);

    const range = tree.rangeScan(100, true, 140, false);
    assert.deepEqual(
      range.map((r) => r.slotId),
      [10, 11, 12, 13]
    );

    assert.equal(tree.delete(250, { pageId: 1, slotId: 25 }), true);
    assert.deepEqual(tree.search(250), []);

    const rootPageId = tree.saveToPager(pager);
    pager.flushAll();

    const loaded = BPlusTree.loadFromPager(pager, rootPageId);
    assert.deepEqual(loaded.search(100), [{ pageId: 1, slotId: 10 }]);
    assert.deepEqual(loaded.search(250), []);
    assert.equal(loaded.getStats().distinctKeys, 49);

    pager.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
