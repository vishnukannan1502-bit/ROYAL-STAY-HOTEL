import { INVALID_PAGE_ID, Pager } from './pager.ts';
import type { IndexDef, TableSchema } from '../types.ts';

interface SerializedCatalog {
  version: number;
  tables: Record<string, TableSchema>;
  indexes: Record<string, IndexDef>;
}

export class Catalog {
  private readonly pager: Pager;
  private tables = new Map<string, TableSchema>();
  private indexes = new Map<string, IndexDef>();

  constructor(pager: Pager) {
    this.pager = pager;
    this.load();
  }

  private load(): void {
    const catPageId = this.pager.getCatalogPageId();
    if (catPageId === INVALID_PAGE_ID) {
      return;
    }
    const buf = this.pager.readBlobPages(catPageId);
    if (buf.length === 0) return;

    const data = JSON.parse(buf.toString('utf8')) as SerializedCatalog;
    this.tables.clear();
    this.indexes.clear();

    for (const [k, v] of Object.entries(data.tables)) {
      this.tables.set(k.toLowerCase(), v);
    }
    for (const [k, v] of Object.entries(data.indexes)) {
      this.indexes.set(k.toLowerCase(), v);
    }
  }

  save(): void {
    const payload: SerializedCatalog = {
      version: 1,
      tables: Object.fromEntries(this.tables.entries()),
      indexes: Object.fromEntries(this.indexes.entries()),
    };
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');
    const existing = this.pager.getCatalogPageId();
    const newHead = this.pager.writeBlobPages(buf, existing);
    this.pager.setCatalogPageId(newHead);
  }

  hasTable(name: string): boolean {
    return this.tables.has(name.toLowerCase());
  }

  getTable(name: string): TableSchema | undefined {
    return this.tables.get(name.toLowerCase());
  }

  listTables(): TableSchema[] {
    return Array.from(this.tables.values());
  }

  setTable(schema: TableSchema): void {
    this.tables.set(schema.name.toLowerCase(), schema);
  }

  deleteTable(name: string): void {
    const lower = name.toLowerCase();
    this.tables.delete(lower);
    // Also remove index definitions belonging to this table
    for (const [idxKey, idxDef] of this.indexes.entries()) {
      if (idxDef.tableName.toLowerCase() === lower) {
        if (idxDef.rootPageId !== INVALID_PAGE_ID) {
          this.pager.freeBlobPages(idxDef.rootPageId);
        }
        this.indexes.delete(idxKey);
      }
    }
  }

  hasIndex(name: string): boolean {
    return this.indexes.has(name.toLowerCase());
  }

  getIndex(name: string): IndexDef | undefined {
    return this.indexes.get(name.toLowerCase());
  }

  getTableIndexes(tableName: string): IndexDef[] {
    const lower = tableName.toLowerCase();
    return Array.from(this.indexes.values()).filter(
      (idx) => idx.tableName.toLowerCase() === lower
    );
  }

  getColumnIndex(tableName: string, columnName: string): IndexDef | undefined {
    const tLower = tableName.toLowerCase();
    const cLower = columnName.toLowerCase();
    return Array.from(this.indexes.values()).find(
      (idx) =>
        idx.tableName.toLowerCase() === tLower && idx.columnName.toLowerCase() === cLower
    );
  }

  listIndexes(): IndexDef[] {
    return Array.from(this.indexes.values());
  }

  setIndex(indexDef: IndexDef): void {
    this.indexes.set(indexDef.name.toLowerCase(), indexDef);
  }

  deleteIndex(name: string): IndexDef | undefined {
    const lower = name.toLowerCase();
    const existing = this.indexes.get(lower);
    if (existing) {
      if (existing.rootPageId !== INVALID_PAGE_ID) {
        this.pager.freeBlobPages(existing.rootPageId);
      }
      this.indexes.delete(lower);
    }
    return existing;
  }

  snapshot(): { tables: Map<string, TableSchema>; indexes: Map<string, IndexDef> } {
    return {
      tables: new Map(
        Array.from(this.tables.entries()).map(([k, v]) => [k, structuredClone(v)])
      ),
      indexes: new Map(
        Array.from(this.indexes.entries()).map(([k, v]) => [k, structuredClone(v)])
      ),
    };
  }

  restore(snap: { tables: Map<string, TableSchema>; indexes: Map<string, IndexDef> }): void {
    this.tables = new Map(
      Array.from(snap.tables.entries()).map(([k, v]) => [k, structuredClone(v)])
    );
    this.indexes = new Map(
      Array.from(snap.indexes.entries()).map(([k, v]) => [k, structuredClone(v)])
    );
  }
}
