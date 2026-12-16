import fs from 'node:fs';
import path from 'node:path';
import { BPlusTree, isIndexableKey } from './storage/btree.ts';
import type { IndexKey } from './storage/btree.ts';
import { Catalog } from './storage/catalog.ts';
import { INVALID_PAGE_ID, PAGE_SIZE, Pager } from './storage/pager.ts';
import { TableHeap } from './storage/table_heap.ts';
import { TransactionManager } from './tx/transaction.ts';
import type { UndoAction } from './tx/transaction.ts';
import { WriteAheadLog } from './tx/wal.ts';
import type {
  AlterTableStatement,
  CreateIndexStatement,
  CreateTableStatement,
  DeleteStatement,
  DropIndexStatement,
  DropTableStatement,
  ExplainStatement,
  Expr,
  InsertStatement,
  SelectStatement,
  Statement,
  UpdateStatement,
} from './sql/ast.ts';
import {
  buildRowContext,
  coerceValueForColumn,
  compareValues,
  containsAggregate,
  evaluateAggregate,
  evaluateExpr,
  formatExprName,
  isTruthy,
} from './sql/eval.ts';
import type { EvalContext } from './sql/eval.ts';
import { parseSQL } from './sql/parser.ts';
import type {
  ColumnDef,
  DataType,
  DatabaseStats,
  ExecutionMetrics,
  IndexDef,
  PlanNode,
  QueryResult,
  RID,
  Row,
  TableSchema,
  Value,
} from './types.ts';

interface JoinedSourceRow {
  sources: Array<{ aliasOrTable: string; schema: TableSchema; row: Row | null }>;
  ctx: EvalContext;
}

interface IndexAccessPlan {
  indexDef: IndexDef;
  tree: BPlusTree;
  mode: 'EXACT' | 'RANGE' | 'IN';
  detail: string;
  lookup: () => RID[];
}

export class DatabaseEngine {
  private readonly dataRootDir: string;
  private currentDbName: string;

  private pager!: Pager;
  private catalog!: Catalog;
  private tableHeap!: TableHeap;
  private wal!: WriteAheadLog;
  private txManager!: TransactionManager;
  private indexes = new Map<string, BPlusTree>();

  constructor(dataRootDir = path.resolve(process.cwd(), 'data'), dbName = 'default') {
    this.dataRootDir = dataRootDir;
    this.currentDbName = dbName;
    if (!fs.existsSync(dataRootDir)) {
      fs.mkdirSync(dataRootDir, { recursive: true });
    }
    this.openDatabase(dbName);
  }

  private getDbDir(dbName: string): string {
    const safe = dbName.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.dataRootDir, safe);
  }

  private openDatabase(dbName: string): void {
    const dbDir = this.getDbDir(dbName);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    this.currentDbName = dbName;
    this.pager = new Pager(path.join(dbDir, 'strata.db'), 256);
    this.catalog = new Catalog(this.pager);
    this.tableHeap = new TableHeap(this.pager);
    this.wal = new WriteAheadLog(path.join(dbDir, 'wal.log'));
    this.txManager = new TransactionManager(this.wal);

    this.loadAllIndexes();
    this.recoverFromWal();
  }

  private loadAllIndexes(): void {
    this.indexes.clear();
    for (const idxDef of this.catalog.listIndexes()) {
      const tree =
        idxDef.rootPageId !== INVALID_PAGE_ID
          ? BPlusTree.loadFromPager(this.pager, idxDef.rootPageId)
          : new BPlusTree(idxDef.unique);
      this.indexes.set(idxDef.name.toLowerCase(), tree);
    }
  }

  private recoverFromWal(): void {
    const records = this.wal.readAllRecords();
    if (records.length === 0) return;

    let startIdx = 0;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].type === 'CHECKPOINT') {
        startIdx = i + 1;
        break;
      }
    }
    const tail = records.slice(startIdx);
    if (tail.length === 0) {
      this.wal.truncate();
      return;
    }

    const committed = new Set<number>();
    const aborted = new Set<number>();
    for (const rec of tail) {
      if (rec.type === 'COMMIT') committed.add(rec.txId);
      if (rec.type === 'ABORT') aborted.add(rec.txId);
    }

    let recoveredChanges = false;

    // 1. Undo uncommitted transactions (reverse order)
    for (let i = tail.length - 1; i >= 0; i--) {
      const rec = tail[i];
      if (rec.txId === 0 || committed.has(rec.txId) || aborted.has(rec.txId)) continue;
      if (!rec.tableName) continue;
      const schema = this.catalog.getTable(rec.tableName);
      if (!schema) continue;

      const isValidRid = (rid?: RID): rid is RID =>
        !!rid && rid.pageId > 0 && rid.pageId < this.pager.getTotalPages();

      if (rec.type === 'INSERT' && isValidRid(rec.rid)) {
        const existing = this.tableHeap.getRow(schema, rec.rid);
        if (existing) {
          this.tableHeap.deleteRow(schema, rec.rid);
          recoveredChanges = true;
        }
      } else if (rec.type === 'DELETE' && rec.beforeRow) {
        // Re-insert only if not already present (best-effort idempotent check on rid)
        if (!isValidRid(rec.rid) || !this.tableHeap.getRow(schema, rec.rid)) {
          this.tableHeap.insertRow(schema, rec.beforeRow);
          recoveredChanges = true;
        }
      } else if (rec.type === 'UPDATE' && isValidRid(rec.rid) && rec.beforeRow) {
        const current = this.tableHeap.getRow(schema, rec.rid);
        if (current && JSON.stringify(current) !== JSON.stringify(rec.beforeRow)) {
          this.tableHeap.updateRow(schema, rec.rid, rec.beforeRow);
          recoveredChanges = true;
        }
      }
    }

    // 2. Redo committed transactions (forward order) if pages weren't flushed before crash
    for (const rec of tail) {
      if (rec.txId === 0 || !committed.has(rec.txId)) continue;
      if (!rec.tableName) continue;
      const schema = this.catalog.getTable(rec.tableName);
      if (!schema) continue;

      if (rec.type === 'INSERT' && rec.rid && rec.afterRow) {
        const existing =
          rec.rid.pageId < this.pager.getTotalPages()
            ? this.tableHeap.getRow(schema, rec.rid)
            : null;
        if (!existing) {
          this.tableHeap.insertRow(schema, rec.afterRow);
          recoveredChanges = true;
        }
      } else if (rec.type === 'DELETE' && rec.rid) {
        const existing =
          rec.rid.pageId < this.pager.getTotalPages()
            ? this.tableHeap.getRow(schema, rec.rid)
            : null;
        if (existing) {
          this.tableHeap.deleteRow(schema, rec.rid);
          recoveredChanges = true;
        }
      } else if (rec.type === 'UPDATE' && rec.rid && rec.afterRow) {
        const current =
          rec.rid.pageId < this.pager.getTotalPages()
            ? this.tableHeap.getRow(schema, rec.rid)
            : null;
        if (current && JSON.stringify(current) !== JSON.stringify(rec.afterRow)) {
          this.tableHeap.updateRow(schema, rec.rid, rec.afterRow);
          recoveredChanges = true;
        }
      }
    }

    if (recoveredChanges) {
      for (const schema of this.catalog.listTables()) {
        this.rebuildTableIndexes(schema);
      }
      this.persistAllState();
    }
    this.txManager.checkpoint();
  }

  private persistAllState(): void {
    for (const idxDef of this.catalog.listIndexes()) {
      const tree = this.indexes.get(idxDef.name.toLowerCase());
      if (tree && (tree.isDirty() || idxDef.rootPageId === INVALID_PAGE_ID)) {
        idxDef.rootPageId = tree.saveToPager(this.pager, idxDef.rootPageId);
      }
    }
    this.catalog.save();
    this.pager.flushAll();
  }

  close(): void {
    if (this.txManager.isInTransaction()) {
      this.applyRollback(this.txManager.rollback());
    }
    this.persistAllState();
    this.txManager.checkpoint();
    this.wal.close();
    this.pager.close();
  }

  getCurrentDatabase(): string {
    return this.currentDbName;
  }

  listDatabases(): string[] {
    if (!fs.existsSync(this.dataRootDir)) return ['default'];
    const entries = fs.readdirSync(this.dataRootDir, { withFileTypes: true });
    const dbs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    if (!dbs.includes(this.currentDbName)) dbs.push(this.currentDbName);
    return dbs.sort();
  }

  getSchemaInfo(): {
    database: string;
    databases: string[];
    tables: TableSchema[];
    indexes: Array<IndexDef & { stats: ReturnType<BPlusTree['getStats']> }>;
  } {
    return {
      database: this.currentDbName,
      databases: this.listDatabases(),
      tables: this.catalog.listTables().map((t) => structuredClone(t)),
      indexes: this.catalog.listIndexes().map((idx) => {
        const tree = this.indexes.get(idx.name.toLowerCase());
        return {
          ...structuredClone(idx),
          stats: tree
            ? tree.getStats()
            : { height: 1, nodeCount: 1, leafCount: 1, distinctKeys: 0, totalEntries: 0, maxKeys: 32 },
        };
      }),
    };
  }

  getStats(): DatabaseStats {
    const pm = this.pager.getMetrics();
    const tables = this.catalog.listTables();
    const totalRows = tables.reduce((acc, t) => acc + t.rowCount, 0);
    const totalLookups = pm.cacheHits + pm.cacheMisses;
    return {
      dataDir: this.getDbDir(this.currentDbName),
      databaseName: this.currentDbName,
      tableCount: tables.length,
      indexCount: this.catalog.listIndexes().length,
      totalRows,
      totalPages: pm.totalPages,
      pageSize: PAGE_SIZE,
      diskBytes: this.pager.getDiskSizeBytes(),
      walBytes: this.wal.getSizeBytes(),
      bufferPoolSize: pm.bufferPoolSize,
      bufferPoolCapacity: pm.bufferPoolCapacity,
      cacheHits: pm.cacheHits,
      cacheMisses: pm.cacheMisses,
      cacheHitRatio: totalLookups === 0 ? 1 : pm.cacheHits / totalLookups,
      inTransaction: this.txManager.isInTransaction(),
      activeTxId: this.txManager.getActiveTxId(),
    };
  }

  execute(sql: string): QueryResult[] {
    const statements = parseSQL(sql);
    if (statements.length === 0) {
      return [];
    }
    const results: QueryResult[] = [];
    for (const stmt of statements) {
      results.push(this.executeStatement(stmt));
    }
    return results;
  }

  executeStatement(stmt: Statement): QueryResult {
    const startTime = performance.now();
    const beforeMetrics = this.pager.getMetrics();

    const makeMetrics = (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ): ExecutionMetrics => {
      const afterMetrics = this.pager.getMetrics();
      return {
        durationMs: Number((performance.now() - startTime).toFixed(3)),
        rowsScanned: partial.rowsScanned ?? 0,
        rowsReturned: partial.rowsReturned ?? 0,
        rowsAffected: partial.rowsAffected ?? 0,
        pagesRead: afterMetrics.pagesRead - beforeMetrics.pagesRead,
        pagesWritten: afterMetrics.pagesWritten - beforeMetrics.pagesWritten,
        cacheHits: afterMetrics.cacheHits - beforeMetrics.cacheHits,
        cacheMisses: afterMetrics.cacheMisses - beforeMetrics.cacheMisses,
        scanType: partial.scanType,
        indexUsed: partial.indexUsed,
      };
    };

    switch (stmt.kind) {
      case 'BEGIN': {
        const ctx = this.txManager.begin(true);
        return {
          type: 'TX',
          columns: [],
          rows: [],
          message: `Transaction ${ctx.txId} started`,
          metrics: makeMetrics({ scanType: 'TX' }),
        };
      }
      case 'COMMIT': {
        const txId = this.txManager.commit();
        this.persistAllState();
        this.txManager.checkpoint();
        return {
          type: 'TX',
          columns: [],
          rows: [],
          message: `Transaction ${txId} committed`,
          metrics: makeMetrics({ scanType: 'TX' }),
        };
      }
      case 'ROLLBACK': {
        const undoActions = this.txManager.rollback();
        this.applyRollback(undoActions);
        this.persistAllState();
        this.txManager.checkpoint();
        return {
          type: 'TX',
          columns: [],
          rows: [],
          message: `Transaction rolled back (${undoActions.length} undo steps applied)`,
          metrics: makeMetrics({ scanType: 'TX' }),
        };
      }
      case 'SHOW_TABLES': {
        const tables = this.catalog.listTables();
        const rows: Row[] = tables.map((t) => ({
          table_name: t.name,
          columns: t.columns.length,
          rows: t.rowCount,
          pages: this.tableHeap.countPages(t),
          created_at: t.createdAt,
        }));
        return {
          type: 'META',
          columns: ['table_name', 'columns', 'rows', 'pages', 'created_at'],
          rows,
          message: `${rows.length} table(s)`,
          metrics: makeMetrics({ scanType: 'META', rowsReturned: rows.length }),
        };
      }
      case 'SHOW_INDEXES': {
        const idxs = this.catalog.listIndexes();
        const rows: Row[] = idxs.map((idx) => {
          const stats = this.indexes.get(idx.name.toLowerCase())?.getStats();
          return {
            index_name: idx.name,
            table_name: idx.tableName,
            column_name: idx.columnName,
            unique: idx.unique,
            btree_height: stats?.height ?? 1,
            keys: stats?.distinctKeys ?? 0,
            entries: stats?.totalEntries ?? 0,
          };
        });
        return {
          type: 'META',
          columns: [
            'index_name',
            'table_name',
            'column_name',
            'unique',
            'btree_height',
            'keys',
            'entries',
          ],
          rows,
          message: `${rows.length} index(es)`,
          metrics: makeMetrics({ scanType: 'META', rowsReturned: rows.length }),
        };
      }
      case 'SHOW_DATABASES': {
        const dbs = this.listDatabases();
        const rows: Row[] = dbs.map((d) => ({
          database: d,
          active: d === this.currentDbName,
        }));
        return {
          type: 'META',
          columns: ['database', 'active'],
          rows,
          message: `${rows.length} database(s)`,
          metrics: makeMetrics({ scanType: 'META', rowsReturned: rows.length }),
        };
      }
      case 'DESCRIBE': {
        const schema = this.requireTable(stmt.target!);
        const rows: Row[] = schema.columns.map((c) => ({
          column_name: c.name,
          type: c.type,
          nullable: c.nullable,
          primary_key: c.primaryKey,
          unique: c.unique,
          auto_increment: c.autoIncrement,
          default: c.defaultValue ?? null,
          references: c.references ? `${c.references.table}(${c.references.column})` : null,
        }));
        return {
          type: 'META',
          columns: [
            'column_name',
            'type',
            'nullable',
            'primary_key',
            'unique',
            'auto_increment',
            'default',
            'references',
          ],
          rows,
          message: `Schema for '${schema.name}'`,
          metrics: makeMetrics({ scanType: 'META', rowsReturned: rows.length }),
        };
      }
      case 'CREATE_DATABASE': {
        const name = stmt.target!;
        const dir = this.getDbDir(name);
        if (fs.existsSync(dir)) {
          if (stmt.ifNotExists) {
            return {
              type: 'DDL',
              columns: [],
              rows: [],
              message: `Database '${name}' already exists`,
              metrics: makeMetrics({ scanType: 'DDL' }),
            };
          }
          throw new Error(`Database '${name}' already exists`);
        }
        fs.mkdirSync(dir, { recursive: true });
        return {
          type: 'DDL',
          columns: [],
          rows: [],
          message: `Database '${name}' created`,
          metrics: makeMetrics({ scanType: 'DDL' }),
        };
      }
      case 'DROP_DATABASE': {
        const name = stmt.target!;
        if (name === this.currentDbName) {
          throw new Error(`Cannot drop active database '${name}'. Switch with USE first.`);
        }
        const dir = this.getDbDir(name);
        if (!fs.existsSync(dir)) {
          if (stmt.ifExists) {
            return {
              type: 'DDL',
              columns: [],
              rows: [],
              message: `Database '${name}' does not exist`,
              metrics: makeMetrics({ scanType: 'DDL' }),
            };
          }
          throw new Error(`Database '${name}' does not exist`);
        }
        fs.rmSync(dir, { recursive: true, force: true });
        return {
          type: 'DDL',
          columns: [],
          rows: [],
          message: `Database '${name}' dropped`,
          metrics: makeMetrics({ scanType: 'DDL' }),
        };
      }
      case 'USE_DATABASE': {
        const name = stmt.target!;
        if (this.txManager.isInTransaction()) {
          throw new Error('Cannot switch database inside an active transaction');
        }
        this.persistAllState();
        this.txManager.checkpoint();
        this.wal.close();
        this.pager.close();
        this.openDatabase(name);
        return {
          type: 'META',
          columns: [],
          rows: [],
          message: `Switched to database '${name}'`,
          metrics: makeMetrics({ scanType: 'META' }),
        };
      }
      case 'EXPLAIN':
        return this.executeExplain(stmt, makeMetrics);
      case 'SELECT':
        return this.executeSelect(stmt, makeMetrics);
      default:
        return this.runAtomicMutation(stmt, makeMetrics);
    }
  }

  private runAtomicMutation(
    stmt:
      | InsertStatement
      | UpdateStatement
      | DeleteStatement
      | CreateTableStatement
      | DropTableStatement
      | AlterTableStatement
      | CreateIndexStatement
      | DropIndexStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    const startedImplicit = !this.txManager.isInTransaction();
    if (startedImplicit) {
      this.txManager.begin(false);
    }

    try {
      let result: QueryResult;
      switch (stmt.kind) {
        case 'CREATE_TABLE':
          result = this.executeCreateTable(stmt, makeMetrics);
          break;
        case 'DROP_TABLE':
          result = this.executeDropTable(stmt, makeMetrics);
          break;
        case 'ALTER_TABLE':
          result = this.executeAlterTable(stmt, makeMetrics);
          break;
        case 'CREATE_INDEX':
          result = this.executeCreateIndex(stmt, makeMetrics);
          break;
        case 'DROP_INDEX':
          result = this.executeDropIndex(stmt, makeMetrics);
          break;
        case 'INSERT':
          result = this.executeInsert(stmt, makeMetrics);
          break;
        case 'UPDATE':
          result = this.executeUpdate(stmt, makeMetrics);
          break;
        case 'DELETE':
          result = this.executeDelete(stmt, makeMetrics);
          break;
      }

      if (startedImplicit) {
        this.txManager.commit();
        this.persistAllState();
        this.txManager.checkpoint();
      }
      return result;
    } catch (err) {
      if (startedImplicit) {
        const undo = this.txManager.rollback();
        this.applyRollback(undo);
        this.persistAllState();
        this.txManager.checkpoint();
      }
      throw err;
    }
  }

  private applyRollback(actions: UndoAction[]): void {
    for (const action of actions) {
      if (action.kind === 'CATALOG_SNAPSHOT') {
        this.catalog.restore({ tables: action.tables, indexes: action.indexes });
        this.loadAllIndexes();
        continue;
      }
      const schema = this.catalog.getTable(action.tableName);
      if (!schema) continue;

      if (action.kind === 'INSERT') {
        this.tableHeap.deleteRow(schema, action.rid);
        this.removeRowFromIndexes(schema, action.row, action.rid);
      } else if (action.kind === 'DELETE') {
        const rid = this.tableHeap.insertRow(schema, action.row);
        this.insertRowIntoIndexes(schema, action.row, rid);
      } else if (action.kind === 'UPDATE') {
        this.tableHeap.deleteRow(schema, action.newRid);
        this.removeRowFromIndexes(schema, action.newRow, action.newRid);
        const restoredRid = this.tableHeap.insertRow(schema, action.oldRow);
        this.insertRowIntoIndexes(schema, action.oldRow, restoredRid);
      }
    }
  }

  private requireTable(name: string): TableSchema {
    const schema = this.catalog.getTable(name);
    if (!schema) {
      throw new Error(`Table '${name}' does not exist`);
    }
    return schema;
  }

  private executeCreateTable(
    stmt: CreateTableStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    if (this.catalog.hasTable(stmt.tableName)) {
      if (stmt.ifNotExists) {
        return {
          type: 'DDL',
          columns: [],
          rows: [],
          message: `Table '${stmt.tableName}' already exists`,
          metrics: makeMetrics({ scanType: 'DDL' }),
        };
      }
      throw new Error(`Table '${stmt.tableName}' already exists`);
    }

    if (stmt.columns.length === 0) {
      throw new Error('CREATE TABLE requires at least one column');
    }

    const seenCols = new Set<string>();
    const columns: ColumnDef[] = stmt.columns.map((c) => {
      const lower = c.name.toLowerCase();
      if (seenCols.has(lower)) {
        throw new Error(`Duplicate column name '${c.name}' in table '${stmt.tableName}'`);
      }
      seenCols.add(lower);
      if (c.references) {
        const refTable = this.requireTable(c.references.table);
        const refCol = refTable.columns.find(
          (rc) => rc.name.toLowerCase() === c.references!.column.toLowerCase()
        );
        if (!refCol) {
          throw new Error(
            `Foreign key references unknown column '${c.references.table}.${c.references.column}'`
          );
        }
      }
      return { ...c };
    });

    const snap = this.catalog.snapshot();
    this.txManager.recordUndo({
      kind: 'CATALOG_SNAPSHOT',
      tables: snap.tables,
      indexes: snap.indexes,
    });

    const schema: TableSchema = {
      name: stmt.tableName,
      columns,
      nextAutoIncrement: 1,
      firstPageId: INVALID_PAGE_ID,
      lastPageId: INVALID_PAGE_ID,
      rowCount: 0,
      createdAt: new Date().toISOString(),
    };
    this.catalog.setTable(schema);

    // Automatically create B+Tree indexes for PRIMARY KEY and UNIQUE columns
    for (const col of columns) {
      if (col.primaryKey || col.unique) {
        const prefix = col.primaryKey ? 'pk' : 'uq';
        const idxName = `${prefix}_${schema.name}_${col.name}`;
        this.createIndexInternal(idxName, schema, col.name, true);
      }
    }

    this.txManager.logDdl('DDL_CREATE_TABLE', stmt.tableName);
    return {
      type: 'DDL',
      columns: [],
      rows: [],
      message: `Table '${stmt.tableName}' created (${columns.length} columns)`,
      metrics: makeMetrics({ scanType: 'DDL' }),
    };
  }

  private executeDropTable(
    stmt: DropTableStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    const schema = this.catalog.getTable(stmt.tableName);
    if (!schema) {
      if (stmt.ifExists) {
        return {
          type: 'DDL',
          columns: [],
          rows: [],
          message: `Table '${stmt.tableName}' does not exist`,
          metrics: makeMetrics({ scanType: 'DDL' }),
        };
      }
      throw new Error(`Table '${stmt.tableName}' does not exist`);
    }

    const snap = this.catalog.snapshot();
    this.txManager.recordUndo({
      kind: 'CATALOG_SNAPSHOT',
      tables: snap.tables,
      indexes: snap.indexes,
    });

    for (const idx of this.catalog.getTableIndexes(schema.name)) {
      this.indexes.delete(idx.name.toLowerCase());
    }
    this.tableHeap.dropTablePages(schema);
    this.catalog.deleteTable(schema.name);
    this.txManager.logDdl('DDL_DROP_TABLE', schema.name);

    return {
      type: 'DDL',
      columns: [],
      rows: [],
      message: `Table '${schema.name}' dropped`,
      metrics: makeMetrics({ scanType: 'DDL' }),
    };
  }

  private executeAlterTable(
    stmt: AlterTableStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    const schema = this.requireTable(stmt.tableName);
    const snap = this.catalog.snapshot();
    this.txManager.recordUndo({
      kind: 'CATALOG_SNAPSHOT',
      tables: snap.tables,
      indexes: snap.indexes,
    });

    if (stmt.action.type === 'ADD_COLUMN') {
      const newCol = stmt.action.column;
      if (schema.columns.some((c) => c.name.toLowerCase() === newCol.name.toLowerCase())) {
        throw new Error(`Column '${newCol.name}' already exists in '${schema.name}'`);
      }
      if (!newCol.nullable && newCol.defaultValue === undefined && schema.rowCount > 0) {
        throw new Error(
          `Cannot add NOT NULL column '${newCol.name}' without DEFAULT to non-empty table`
        );
      }

      const existingRows = Array.from(this.tableHeap.scan(schema));
      this.tableHeap.dropTablePages(schema);
      schema.columns.push({ ...newCol });

      const defVal = newCol.defaultValue !== undefined ? newCol.defaultValue : null;
      for (const item of existingRows) {
        item.row[newCol.name] = defVal;
        this.tableHeap.insertRow(schema, item.row);
      }
      this.rebuildTableIndexes(schema);
      this.txManager.logDdl('DDL_ALTER_TABLE', schema.name);

      return {
        type: 'DDL',
        columns: [],
        rows: [],
        message: `Column '${newCol.name}' added to '${schema.name}'`,
        metrics: makeMetrics({ scanType: 'DDL' }),
      };
    } else {
      const dropName = stmt.action.columnName;
      const idx = schema.columns.findIndex((c) => c.name.toLowerCase() === dropName.toLowerCase());
      if (idx === -1) {
        throw new Error(`Column '${dropName}' does not exist in '${schema.name}'`);
      }
      const col = schema.columns[idx];
      if (col.primaryKey) {
        throw new Error(`Cannot drop PRIMARY KEY column '${col.name}'`);
      }

      // Drop any index on this column
      const colIdx = this.catalog.getColumnIndex(schema.name, col.name);
      if (colIdx) {
        this.catalog.deleteIndex(colIdx.name);
        this.indexes.delete(colIdx.name.toLowerCase());
      }

      const existingRows = Array.from(this.tableHeap.scan(schema));
      this.tableHeap.dropTablePages(schema);
      schema.columns.splice(idx, 1);

      for (const item of existingRows) {
        delete item.row[col.name];
        this.tableHeap.insertRow(schema, item.row);
      }
      this.rebuildTableIndexes(schema);
      this.txManager.logDdl('DDL_ALTER_TABLE', schema.name);

      return {
        type: 'DDL',
        columns: [],
        rows: [],
        message: `Column '${col.name}' dropped from '${schema.name}'`,
        metrics: makeMetrics({ scanType: 'DDL' }),
      };
    }
  }

  private createIndexInternal(
    indexName: string,
    schema: TableSchema,
    columnName: string,
    unique: boolean
  ): IndexDef {
    const col = schema.columns.find((c) => c.name.toLowerCase() === columnName.toLowerCase());
    if (!col) {
      throw new Error(`Column '${columnName}' does not exist on table '${schema.name}'`);
    }

    const tree = new BPlusTree(unique);
    for (const { rid, row } of this.tableHeap.scan(schema)) {
      const key = row[col.name];
      if (isIndexableKey(key)) {
        tree.insert(key, rid);
      }
    }

    const rootPageId = tree.saveToPager(this.pager, INVALID_PAGE_ID);
    const def: IndexDef = {
      name: indexName,
      tableName: schema.name,
      columnName: col.name,
      unique,
      rootPageId,
    };
    this.catalog.setIndex(def);
    this.indexes.set(indexName.toLowerCase(), tree);
    return def;
  }

  private executeCreateIndex(
    stmt: CreateIndexStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    if (this.catalog.hasIndex(stmt.indexName)) {
      if (stmt.ifNotExists) {
        return {
          type: 'DDL',
          columns: [],
          rows: [],
          message: `Index '${stmt.indexName}' already exists`,
          metrics: makeMetrics({ scanType: 'DDL' }),
        };
      }
      throw new Error(`Index '${stmt.indexName}' already exists`);
    }

    const schema = this.requireTable(stmt.tableName);
    const snap = this.catalog.snapshot();
    this.txManager.recordUndo({
      kind: 'CATALOG_SNAPSHOT',
      tables: snap.tables,
      indexes: snap.indexes,
    });

    this.createIndexInternal(stmt.indexName, schema, stmt.columnName, stmt.unique);
    this.txManager.logDdl('DDL_CREATE_INDEX', schema.name);

    return {
      type: 'DDL',
      columns: [],
      rows: [],
      message: `${stmt.unique ? 'Unique index' : 'Index'} '${stmt.indexName}' created on ${schema.name}(${stmt.columnName})`,
      metrics: makeMetrics({ scanType: 'DDL' }),
    };
  }

  private executeDropIndex(
    stmt: DropIndexStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    const existing = this.catalog.getIndex(stmt.indexName);
    if (!existing) {
      if (stmt.ifExists) {
        return {
          type: 'DDL',
          columns: [],
          rows: [],
          message: `Index '${stmt.indexName}' does not exist`,
          metrics: makeMetrics({ scanType: 'DDL' }),
        };
      }
      throw new Error(`Index '${stmt.indexName}' does not exist`);
    }

    const snap = this.catalog.snapshot();
    this.txManager.recordUndo({
      kind: 'CATALOG_SNAPSHOT',
      tables: snap.tables,
      indexes: snap.indexes,
    });

    this.catalog.deleteIndex(stmt.indexName);
    this.indexes.delete(stmt.indexName.toLowerCase());
    this.txManager.logDdl('DDL_DROP_INDEX', existing.tableName);

    return {
      type: 'DDL',
      columns: [],
      rows: [],
      message: `Index '${stmt.indexName}' dropped`,
      metrics: makeMetrics({ scanType: 'DDL' }),
    };
  }

  private rebuildTableIndexes(schema: TableSchema): void {
    const tableIndexes = this.catalog.getTableIndexes(schema.name);
    for (const idxDef of tableIndexes) {
      const tree = new BPlusTree(idxDef.unique);
      for (const { rid, row } of this.tableHeap.scan(schema)) {
        const val = row[idxDef.columnName];
        if (isIndexableKey(val)) {
          tree.insert(val, rid);
        }
      }
      idxDef.rootPageId = tree.saveToPager(this.pager, idxDef.rootPageId);
      this.indexes.set(idxDef.name.toLowerCase(), tree);
    }
  }

  private validateForeignKeysForRow(schema: TableSchema, row: Row): void {
    for (const col of schema.columns) {
      if (!col.references) continue;
      const val = row[col.name];
      if (val === null || val === undefined) continue;

      const parentSchema = this.requireTable(col.references.table);
      const parentCol = parentSchema.columns.find(
        (c) => c.name.toLowerCase() === col.references!.column.toLowerCase()
      );
      if (!parentCol) {
        throw new Error(`Referenced column '${col.references.table}.${col.references.column}' not found`);
      }

      const parentIdx = this.catalog.getColumnIndex(parentSchema.name, parentCol.name);
      let exists = false;
      if (parentIdx && isIndexableKey(val)) {
        const tree = this.indexes.get(parentIdx.name.toLowerCase());
        exists = (tree?.search(val).length ?? 0) > 0;
      } else {
        for (const item of this.tableHeap.scan(parentSchema)) {
          if (item.row[parentCol.name] !== null && compareValues(item.row[parentCol.name], val) === 0) {
            exists = true;
            break;
          }
        }
      }
      if (!exists) {
        throw new Error(
          `FOREIGN KEY constraint failed: '${schema.name}.${col.name}' = ${String(val)} does not exist in '${parentSchema.name}.${parentCol.name}'`
        );
      }
    }
  }

  private ensureNotReferencedByForeignKey(parentSchema: TableSchema, oldRow: Row): void {
    for (const childSchema of this.catalog.listTables()) {
      for (const col of childSchema.columns) {
        if (!col.references) continue;
        if (col.references.table.toLowerCase() !== parentSchema.name.toLowerCase()) continue;

        const parentVal = oldRow[col.references.column] ?? oldRow[
          parentSchema.columns.find((c) => c.name.toLowerCase() === col.references!.column.toLowerCase())?.name ?? ''
        ];
        if (parentVal === null || parentVal === undefined) continue;

        const childIdx = this.catalog.getColumnIndex(childSchema.name, col.name);
        if (childIdx && isIndexableKey(parentVal)) {
          const tree = this.indexes.get(childIdx.name.toLowerCase());
          if ((tree?.search(parentVal).length ?? 0) > 0) {
            throw new Error(
              `FOREIGN KEY constraint failed: '${parentSchema.name}' row is still referenced by '${childSchema.name}.${col.name}'`
            );
          }
        } else {
          for (const item of this.tableHeap.scan(childSchema)) {
            if (item.row[col.name] !== null && compareValues(item.row[col.name], parentVal) === 0) {
              throw new Error(
                `FOREIGN KEY constraint failed: '${parentSchema.name}' row is still referenced by '${childSchema.name}.${col.name}'`
              );
            }
          }
        }
      }
    }
  }

  private insertRowIntoIndexes(schema: TableSchema, row: Row, rid: RID): void {
    const tableIndexes = this.catalog.getTableIndexes(schema.name);
    const inserted: Array<{ tree: BPlusTree; key: IndexKey }> = [];

    try {
      for (const idxDef of tableIndexes) {
        const tree = this.indexes.get(idxDef.name.toLowerCase());
        if (!tree) continue;
        const val = row[idxDef.columnName];
        if (isIndexableKey(val)) {
          tree.insert(val, rid);
          inserted.push({ tree, key: val });
        }
      }
    } catch (err) {
      // Roll back partial index insertions for this row
      for (const item of inserted) {
        item.tree.delete(item.key, rid);
      }
      throw err;
    }
  }

  private removeRowFromIndexes(schema: TableSchema, row: Row, rid: RID): void {
    for (const idxDef of this.catalog.getTableIndexes(schema.name)) {
      const tree = this.indexes.get(idxDef.name.toLowerCase());
      if (!tree) continue;
      const val = row[idxDef.columnName];
      if (isIndexableKey(val)) {
        tree.delete(val, rid);
      }
    }
  }

  private executeInsert(
    stmt: InsertStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    const schema = this.requireTable(stmt.tableName);
    const targetCols: ColumnDef[] = stmt.columns
      ? stmt.columns.map((name) => {
          const found = schema.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
          if (!found) {
            throw new Error(`Unknown column '${name}' in table '${schema.name}'`);
          }
          return found;
        })
      : schema.columns;

    const insertedRows: Row[] = [];

    for (const exprRow of stmt.rows) {
      if (exprRow.length !== targetCols.length) {
        throw new Error(
          `INSERT value count (${exprRow.length}) does not match column count (${targetCols.length})`
        );
      }

      const row: Row = {};
      const emptyCtx: EvalContext = { values: {} };
      for (let i = 0; i < targetCols.length; i++) {
        const col = targetCols[i];
        const raw = evaluateExpr(exprRow[i], emptyCtx);
        row[col.name] = raw;
      }

      // Fill defaults, auto_increment, and validate types/nullability
      for (const col of schema.columns) {
        let val = row[col.name];
        if (val === undefined) {
          if (col.autoIncrement) {
            val = schema.nextAutoIncrement++;
          } else if (col.defaultValue !== undefined) {
            val = col.defaultValue;
          } else {
            val = null;
          }
        } else if (val === null && col.autoIncrement) {
          val = schema.nextAutoIncrement++;
        } else if (col.autoIncrement && typeof val === 'number' && val >= schema.nextAutoIncrement) {
          schema.nextAutoIncrement = Math.trunc(val) + 1;
        }
        row[col.name] = coerceValueForColumn(val, col);
      }

      this.validateForeignKeysForRow(schema, row);

      const rid = this.tableHeap.insertRow(schema, row);
      try {
        this.insertRowIntoIndexes(schema, row, rid);
      } catch (err) {
        this.tableHeap.deleteRow(schema, rid);
        throw err;
      }

      this.txManager.logInsert(schema.name, rid, row);
      this.txManager.recordUndo({ kind: 'INSERT', tableName: schema.name, rid, row: { ...row } });
      insertedRows.push(row);
    }

    return {
      type: 'INSERT',
      columns: schema.columns.map((c) => c.name),
      rows: insertedRows,
      message: `Inserted ${insertedRows.length} row(s) into '${schema.name}'`,
      metrics: makeMetrics({
        scanType: 'NONE',
        rowsAffected: insertedRows.length,
        rowsReturned: insertedRows.length,
      }),
    };
  }

  private findCandidateRids(
    schema: TableSchema,
    where: Expr | null
  ): {
    rids: RID[] | null;
    indexPlan: IndexAccessPlan | null;
  } {
    if (!where) return { rids: null, indexPlan: null };
    const plan = this.tryPlanIndexScan(schema, where);
    if (!plan) return { rids: null, indexPlan: null };
    const rawRids = plan.lookup();
    const seen = new Set<string>();
    const deduped: RID[] = [];
    for (const rid of rawRids) {
      const k = `${rid.pageId}:${rid.slotId}`;
      if (!seen.has(k)) {
        seen.add(k);
        deduped.push(rid);
      }
    }
    return { rids: deduped, indexPlan: plan };
  }

  private executeUpdate(
    stmt: UpdateStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    const schema = this.requireTable(stmt.tableName);
    const { rids, indexPlan } = this.findCandidateRids(schema, stmt.where);

    const targets: Array<{ rid: RID; row: Row }> = [];
    let scanned = 0;

    if (rids !== null) {
      for (const rid of rids) {
        const row = this.tableHeap.getRow(schema, rid);
        if (!row) continue;
        scanned++;
        const ctx = buildRowContext(schema.name, undefined, row);
        if (!stmt.where || isTruthy(evaluateExpr(stmt.where, ctx))) {
          targets.push({ rid, row });
        }
      }
    } else {
      for (const item of this.tableHeap.scan(schema)) {
        scanned++;
        const ctx = buildRowContext(schema.name, undefined, item.row);
        if (!stmt.where || isTruthy(evaluateExpr(stmt.where, ctx))) {
          targets.push(item);
        }
      }
    }

    for (const target of targets) {
      const ctx = buildRowContext(schema.name, undefined, target.row);
      const newRow: Row = { ...target.row };

      for (const assign of stmt.assignments) {
        const col = schema.columns.find((c) => c.name.toLowerCase() === assign.column.toLowerCase());
        if (!col) {
          throw new Error(`Unknown column '${assign.column}' in table '${schema.name}'`);
        }
        const evaluated = evaluateExpr(assign.value, ctx);
        newRow[col.name] = coerceValueForColumn(evaluated, col);
      }

      this.validateForeignKeysForRow(schema, newRow);

      // Update indexes and heap
      this.removeRowFromIndexes(schema, target.row, target.rid);
      const { rid: newRid, oldRow } = this.tableHeap.updateRow(schema, target.rid, newRow);
      try {
        this.insertRowIntoIndexes(schema, newRow, newRid);
      } catch (err) {
        // Restore old row if index uniqueness failed
        this.tableHeap.deleteRow(schema, newRid);
        const restoredRid = this.tableHeap.insertRow(schema, oldRow);
        this.insertRowIntoIndexes(schema, oldRow, restoredRid);
        throw err;
      }

      this.txManager.logUpdate(schema.name, newRid, oldRow, newRow);
      this.txManager.recordUndo({
        kind: 'UPDATE',
        tableName: schema.name,
        newRid,
        oldRow: { ...oldRow },
        newRow: { ...newRow },
      });
    }

    return {
      type: 'UPDATE',
      columns: [],
      rows: [],
      message: `Updated ${targets.length} row(s) in '${schema.name}'`,
      metrics: makeMetrics({
        scanType: indexPlan ? 'INDEX_SCAN' : 'SEQ_SCAN',
        indexUsed: indexPlan?.indexDef.name,
        rowsScanned: scanned,
        rowsAffected: targets.length,
      }),
    };
  }

  private executeDelete(
    stmt: DeleteStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    const schema = this.requireTable(stmt.tableName);
    const { rids, indexPlan } = this.findCandidateRids(schema, stmt.where);

    const targets: Array<{ rid: RID; row: Row }> = [];
    let scanned = 0;

    if (rids !== null) {
      for (const rid of rids) {
        const row = this.tableHeap.getRow(schema, rid);
        if (!row) continue;
        scanned++;
        const ctx = buildRowContext(schema.name, undefined, row);
        if (!stmt.where || isTruthy(evaluateExpr(stmt.where, ctx))) {
          targets.push({ rid, row });
        }
      }
    } else {
      for (const item of this.tableHeap.scan(schema)) {
        scanned++;
        const ctx = buildRowContext(schema.name, undefined, item.row);
        if (!stmt.where || isTruthy(evaluateExpr(stmt.where, ctx))) {
          targets.push(item);
        }
      }
    }

    for (const target of targets) {
      this.ensureNotReferencedByForeignKey(schema, target.row);
      const deleted = this.tableHeap.deleteRow(schema, target.rid);
      if (deleted) {
        this.removeRowFromIndexes(schema, deleted, target.rid);
        this.txManager.logDelete(schema.name, target.rid, deleted);
        this.txManager.recordUndo({
          kind: 'DELETE',
          tableName: schema.name,
          row: { ...deleted },
        });
      }
    }

    return {
      type: 'DELETE',
      columns: [],
      rows: [],
      message: `Deleted ${targets.length} row(s) from '${schema.name}'`,
      metrics: makeMetrics({
        scanType: indexPlan ? 'INDEX_SCAN' : 'SEQ_SCAN',
        indexUsed: indexPlan?.indexDef.name,
        rowsScanned: scanned,
        rowsAffected: targets.length,
      }),
    };
  }

  private tryPlanIndexScan(schema: TableSchema, where: Expr): IndexAccessPlan | null {
    const conjuncts = this.extractAndConjuncts(where);

    for (const expr of conjuncts) {
      // col = literal or literal = col
      if (expr.kind === 'binary') {
        let colExpr: Extract<Expr, { kind: 'column' }> | null = null;
        let valExpr: Extract<Expr, { kind: 'literal' }> | null = null;
        let op = expr.op;

        if (expr.left.kind === 'column' && expr.right.kind === 'literal') {
          colExpr = expr.left;
          valExpr = expr.right;
        } else if (expr.right.kind === 'column' && expr.left.kind === 'literal') {
          colExpr = expr.right;
          valExpr = expr.left;
          if (op === '<') op = '>';
          else if (op === '<=') op = '>=';
          else if (op === '>') op = '<';
          else if (op === '>=') op = '<=';
        }

        if (colExpr && valExpr && isIndexableKey(valExpr.value)) {
          if (colExpr.table && colExpr.table.toLowerCase() !== schema.name.toLowerCase()) {
            continue;
          }
          const idxDef = this.catalog.getColumnIndex(schema.name, colExpr.column);
          if (!idxDef) continue;
          const tree = this.indexes.get(idxDef.name.toLowerCase());
          if (!tree) continue;

          const key = valExpr.value;
          if (op === '=') {
            return {
              indexDef: idxDef,
              tree,
              mode: 'EXACT',
              detail: `${idxDef.name} (${idxDef.columnName} = ${String(key)})`,
              lookup: () => tree.search(key),
            };
          }
          if (op === '>' || op === '>=') {
            return {
              indexDef: idxDef,
              tree,
              mode: 'RANGE',
              detail: `${idxDef.name} (${idxDef.columnName} ${op} ${String(key)})`,
              lookup: () => tree.rangeScan(key, op === '>=', null, true),
            };
          }
          if (op === '<' || op === '<=') {
            return {
              indexDef: idxDef,
              tree,
              mode: 'RANGE',
              detail: `${idxDef.name} (${idxDef.columnName} ${op} ${String(key)})`,
              lookup: () => tree.rangeScan(null, true, key, op === '<='),
            };
          }
        }
      }

      // col BETWEEN low AND high
      if (
        expr.kind === 'between' &&
        !expr.not &&
        expr.expr.kind === 'column' &&
        expr.low.kind === 'literal' &&
        expr.high.kind === 'literal' &&
        isIndexableKey(expr.low.value) &&
        isIndexableKey(expr.high.value)
      ) {
        const idxDef = this.catalog.getColumnIndex(schema.name, expr.expr.column);
        if (!idxDef) continue;
        const tree = this.indexes.get(idxDef.name.toLowerCase());
        if (!tree) continue;
        const low = expr.low.value;
        const high = expr.high.value;
        return {
          indexDef: idxDef,
          tree,
          mode: 'RANGE',
          detail: `${idxDef.name} (${idxDef.columnName} BETWEEN ${String(low)} AND ${String(high)})`,
          lookup: () => tree.rangeScan(low, true, high, true),
        };
      }

      // col IN (lit1, lit2, ...)
      if (
        expr.kind === 'in' &&
        !expr.not &&
        expr.expr.kind === 'column' &&
        expr.values.every((v) => v.kind === 'literal' && isIndexableKey(v.value))
      ) {
        const idxDef = this.catalog.getColumnIndex(schema.name, expr.expr.column);
        if (!idxDef) continue;
        const tree = this.indexes.get(idxDef.name.toLowerCase());
        if (!tree) continue;
        const keys = expr.values.map((v) => (v as Extract<Expr, { kind: 'literal' }>).value as IndexKey);
        return {
          indexDef: idxDef,
          tree,
          mode: 'IN',
          detail: `${idxDef.name} (${idxDef.columnName} IN [${keys.join(', ')}])`,
          lookup: () => keys.flatMap((k) => tree.search(k)),
        };
      }
    }

    return null;
  }

  private extractAndConjuncts(expr: Expr): Expr[] {
    if (expr.kind === 'binary' && expr.op === 'AND') {
      return [...this.extractAndConjuncts(expr.left), ...this.extractAndConjuncts(expr.right)];
    }
    return [expr];
  }

  private mergeJoinedContexts(
    sources: Array<{ aliasOrTable: string; schema: TableSchema; row: Row | null }>
  ): EvalContext {
    const values: Record<string, Value> = {};
    const colCounts = new Map<string, number>();

    for (const src of sources) {
      const tLower = src.schema.name.toLowerCase();
      const aLower = src.aliasOrTable.toLowerCase();
      for (const col of src.schema.columns) {
        const cLower = col.name.toLowerCase();
        const val = src.row ? src.row[col.name] ?? null : null;
        values[`${tLower}.${cLower}`] = val;
        values[`${aLower}.${cLower}`] = val;
        colCounts.set(cLower, (colCounts.get(cLower) ?? 0) + 1);
      }
    }

    for (const src of sources) {
      for (const col of src.schema.columns) {
        const cLower = col.name.toLowerCase();
        if (colCounts.get(cLower) === 1) {
          values[cLower] = src.row ? src.row[col.name] ?? null : null;
        }
      }
    }

    return { values };
  }

  private buildSelectPlan(stmt: SelectStatement): {
    plan: PlanNode;
    usedIndex?: string;
    usedHashJoin: boolean;
  } {
    if (!stmt.from) {
      return {
        plan: {
          operator: 'Result',
          detail: 'Evaluate scalar expression(s)',
          estimatedCost: 1,
        },
        usedHashJoin: false,
      };
    }

    const baseSchema = this.requireTable(stmt.from.tableName);
    const indexPlan = this.tryPlanIndexScan(baseSchema, stmt.where ?? { kind: 'literal', value: true });
    let node: PlanNode = indexPlan
      ? {
          operator: 'BPlusTreeIndexScan',
          detail: `${baseSchema.name} using ${indexPlan.detail}`,
          estimatedCost: Math.max(1, Math.ceil(Math.log2(Math.max(2, baseSchema.rowCount)))),
        }
      : {
          operator: 'SeqScan',
          detail: `Full table scan on ${baseSchema.name} (${baseSchema.rowCount} rows)`,
          estimatedCost: Math.max(1, baseSchema.rowCount),
        };

    let usedHashJoin = false;
    for (const join of stmt.joins) {
      const rightSchema = this.requireTable(join.table.tableName);
      const isEquiJoin =
        join.joinType !== 'CROSS' &&
        join.on?.kind === 'binary' &&
        join.on.op === '=' &&
        join.on.left.kind === 'column' &&
        join.on.right.kind === 'column';
      if (isEquiJoin) usedHashJoin = true;

      node = {
        operator: isEquiJoin ? `HashJoin (${join.joinType})` : `NestedLoopJoin (${join.joinType})`,
        detail: `${join.table.tableName}${join.on ? ` ON ${formatExprName(join.on)}` : ''}`,
        estimatedCost: node.estimatedCost + rightSchema.rowCount,
        children: [
          node,
          {
            operator: 'SeqScan',
            detail: `${rightSchema.name} (${rightSchema.rowCount} rows)`,
            estimatedCost: Math.max(1, rightSchema.rowCount),
          },
        ],
      };
    }

    if (stmt.where && !indexPlan) {
      node = {
        operator: 'Filter',
        detail: formatExprName(stmt.where),
        estimatedCost: node.estimatedCost + 1,
        children: [node],
      };
    } else if (stmt.where && indexPlan) {
      node = {
        operator: 'Filter (Residual)',
        detail: formatExprName(stmt.where),
        estimatedCost: node.estimatedCost + 1,
        children: [node],
      };
    }

    const hasAgg =
      stmt.groupBy.length > 0 || stmt.columns.some((c) => containsAggregate(c.expr));
    if (hasAgg) {
      node = {
        operator: 'HashAggregate',
        detail:
          stmt.groupBy.length > 0
            ? `GROUP BY ${stmt.groupBy.map(formatExprName).join(', ')}`
            : 'Global aggregate',
        estimatedCost: node.estimatedCost + 5,
        children: [node],
      };
    }

    if (stmt.orderBy.length > 0) {
      node = {
        operator: 'Sort',
        detail: stmt.orderBy.map((o) => `${formatExprName(o.expr)} ${o.direction}`).join(', '),
        estimatedCost: node.estimatedCost + 10,
        children: [node],
      };
    }

    if (stmt.limit !== null || stmt.offset !== null) {
      node = {
        operator: 'Limit',
        detail: `LIMIT ${stmt.limit ?? 'ALL'}${stmt.offset ? ` OFFSET ${stmt.offset}` : ''}`,
        estimatedCost: node.estimatedCost,
        children: [node],
      };
    }

    return { plan: node, usedIndex: indexPlan?.indexDef.name, usedHashJoin };
  }

  private executeExplain(
    stmt: ExplainStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    if (stmt.statement.kind !== 'SELECT') {
      const plan: PlanNode = {
        operator: stmt.statement.kind,
        detail: `Direct execution of ${stmt.statement.kind}`,
        estimatedCost: 1,
      };
      return {
        type: 'EXPLAIN',
        columns: ['step', 'operator', 'detail', 'estimated_cost'],
        rows: [{ step: 1, operator: plan.operator, detail: plan.detail, estimated_cost: 1 }],
        message: 'Query execution plan generated',
        plan,
        metrics: makeMetrics({ scanType: 'META', rowsReturned: 1 }),
      };
    }

    const { plan, usedIndex } = this.buildSelectPlan(stmt.statement);
    const flatRows: Row[] = [];
    const walk = (n: PlanNode, depth: number): void => {
      flatRows.push({
        step: flatRows.length + 1,
        operator: `${'  '.repeat(depth)}${n.operator}`,
        detail: n.detail,
        estimated_cost: n.estimatedCost,
      });
      for (const c of n.children ?? []) {
        walk(c, depth + 1);
      }
    };
    walk(plan, 0);

    return {
      type: 'EXPLAIN',
      columns: ['step', 'operator', 'detail', 'estimated_cost'],
      rows: flatRows,
      message: 'Query execution plan generated',
      plan,
      metrics: makeMetrics({
        scanType: usedIndex ? 'INDEX_SCAN' : 'SEQ_SCAN',
        indexUsed: usedIndex,
        rowsReturned: flatRows.length,
      }),
    };
  }

  private executeSelect(
    stmt: SelectStatement,
    makeMetrics: (
      partial: Partial<ExecutionMetrics> & { scanType: ExecutionMetrics['scanType'] }
    ) => ExecutionMetrics
  ): QueryResult {
    // Handle SELECT without FROM (e.g., SELECT 1 + 1, NOW())
    if (!stmt.from) {
      const ctx: EvalContext = { values: {} };
      const row: Row = {};
      const columns: string[] = [];
      for (let i = 0; i < stmt.columns.length; i++) {
        const item = stmt.columns[i];
        const colName = item.alias ?? formatExprName(item.expr);
        columns.push(colName);
        row[colName] = evaluateExpr(item.expr, ctx);
      }
      return {
        type: 'SELECT',
        columns,
        rows: [row],
        message: '1 row returned',
        metrics: makeMetrics({ scanType: 'NONE', rowsReturned: 1 }),
      };
    }

    const baseSchema = this.requireTable(stmt.from.tableName);
    const baseAlias = stmt.from.alias ?? baseSchema.name;
    let scanned = 0;

    // 1. Scan base table (via B+Tree Index Scan if single-table or base WHERE predicate qualifies!)
    let currentRows: JoinedSourceRow[] = [];
    const indexPlan =
      stmt.joins.length === 0 ? this.tryPlanIndexScan(baseSchema, stmt.where ?? { kind: 'literal', value: true }) : null;

    if (indexPlan && stmt.where) {
      const rids = indexPlan.lookup();
      const seen = new Set<string>();
      for (const rid of rids) {
        const k = `${rid.pageId}:${rid.slotId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const row = this.tableHeap.getRow(baseSchema, rid);
        if (!row) continue;
        scanned++;
        const sources = [{ aliasOrTable: baseAlias, schema: baseSchema, row }];
        currentRows.push({ sources, ctx: this.mergeJoinedContexts(sources) });
      }
    } else {
      for (const { row } of this.tableHeap.scan(baseSchema)) {
        scanned++;
        const sources = [{ aliasOrTable: baseAlias, schema: baseSchema, row }];
        currentRows.push({ sources, ctx: this.mergeJoinedContexts(sources) });
      }
    }

    // 2. Apply JOINs (HashJoin for simple equi-joins, NestedLoop otherwise)
    let usedHashJoin = false;
    for (const join of stmt.joins) {
      const rightSchema = this.requireTable(join.table.tableName);
      const rightAlias = join.table.alias ?? rightSchema.name;
      const rightRows = Array.from(this.tableHeap.scan(rightSchema)).map((r) => r.row);
      scanned += rightRows.length;

      const nextRows: JoinedSourceRow[] = [];

      if (join.joinType === 'CROSS') {
        for (const left of currentRows) {
          for (const rRow of rightRows) {
            const sources = [...left.sources, { aliasOrTable: rightAlias, schema: rightSchema, row: rRow }];
            nextRows.push({ sources, ctx: this.mergeJoinedContexts(sources) });
          }
        }
      } else if (
        (join.joinType === 'INNER' || join.joinType === 'LEFT') &&
        join.on?.kind === 'binary' &&
        join.on.op === '=' &&
        join.on.left.kind === 'column' &&
        join.on.right.kind === 'column'
      ) {
        // Attempt HashJoin if one side references rightAlias/rightSchema and the other references left
        const leftExpr = join.on.left;
        const rightExpr = join.on.right;
        const isRightSide = (c: Extract<Expr, { kind: 'column' }>): boolean =>
          !!c.table &&
          (c.table.toLowerCase() === rightAlias.toLowerCase() ||
            c.table.toLowerCase() === rightSchema.name.toLowerCase());

        const rColExpr = isRightSide(rightExpr)
          ? rightExpr
          : isRightSide(leftExpr)
          ? leftExpr
          : null;
        const lColExpr = rColExpr === rightExpr ? leftExpr : rightExpr;

        if (rColExpr) {
          usedHashJoin = true;
          const hashTable = new Map<string, Row[]>();
          for (const rRow of rightRows) {
            const rCtx = buildRowContext(rightSchema.name, rightAlias, rRow);
            const keyVal = evaluateExpr(rColExpr, rCtx);
            if (keyVal === null || keyVal === undefined) continue;
            const k = `${typeof keyVal}:${String(keyVal)}`;
            const bucket = hashTable.get(k);
            if (bucket) bucket.push(rRow);
            else hashTable.set(k, [rRow]);
          }

          for (const left of currentRows) {
            const keyVal = evaluateExpr(lColExpr, left.ctx);
            const matches =
              keyVal !== null && keyVal !== undefined
                ? hashTable.get(`${typeof keyVal}:${String(keyVal)}`) ?? []
                : [];
            if (matches.length > 0) {
              for (const rRow of matches) {
                const sources = [
                  ...left.sources,
                  { aliasOrTable: rightAlias, schema: rightSchema, row: rRow },
                ];
                nextRows.push({ sources, ctx: this.mergeJoinedContexts(sources) });
              }
            } else if (join.joinType === 'LEFT') {
              const sources = [
                ...left.sources,
                { aliasOrTable: rightAlias, schema: rightSchema, row: null },
              ];
              nextRows.push({ sources, ctx: this.mergeJoinedContexts(sources) });
            }
          }
        } else {
          this.nestedLoopJoin(currentRows, rightRows, rightAlias, rightSchema, join.joinType, join.on, nextRows);
        }
      } else {
        this.nestedLoopJoin(currentRows, rightRows, rightAlias, rightSchema, join.joinType, join.on, nextRows);
      }

      currentRows = nextRows;
    }

    // 3. Apply WHERE filter
    if (stmt.where) {
      currentRows = currentRows.filter((item) => isTruthy(evaluateExpr(stmt.where!, item.ctx)));
    }

    // 4. Grouping & Aggregation
    const hasAggregates =
      stmt.groupBy.length > 0 || stmt.columns.some((c) => containsAggregate(c.expr));

    const outputRows: Row[] = [];
    const outputColumns: string[] = [];
    const columnTypes: Record<string, DataType | 'ANY'> = {};

    if (hasAggregates) {
      const groups = new Map<string, JoinedSourceRow[]>();
      if (stmt.groupBy.length === 0) {
        groups.set('__all__', currentRows);
      } else {
        for (const item of currentRows) {
          const keyParts = stmt.groupBy.map((g) => {
            const v = evaluateExpr(g, item.ctx);
            return `${v === null ? 'null' : typeof v}:${String(v)}`;
          });
          const key = keyParts.join('|');
          const list = groups.get(key);
          if (list) list.push(item);
          else groups.set(key, [item]);
        }
      }

      // Collect aggregate expressions across select list, having, and orderBy
      const collectAggs = (expr: Expr, out: Set<Extract<Expr, { kind: 'call' }>>): void => {
        if (
          expr.kind === 'call' &&
          ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'].includes(expr.name.toUpperCase())
        ) {
          out.add(expr);
          return;
        }
        if (expr.kind === 'unary') collectAggs(expr.expr, out);
        else if (expr.kind === 'binary') {
          collectAggs(expr.left, out);
          collectAggs(expr.right, out);
        } else if (expr.kind === 'call') {
          expr.args.forEach((a) => collectAggs(a, out));
        } else if (expr.kind === 'is_null') {
          collectAggs(expr.expr, out);
        }
      };

      const aggExprs = new Set<Extract<Expr, { kind: 'call' }>>();
      for (const item of stmt.columns) collectAggs(item.expr, aggExprs);
      if (stmt.having) collectAggs(stmt.having, aggExprs);
      for (const ord of stmt.orderBy) collectAggs(ord.expr, aggExprs);

      // Build column names once
      for (const item of stmt.columns) {
        if (item.expr.kind === 'star') {
          throw new Error('SELECT * cannot be used with GROUP BY or aggregate functions');
        }
        outputColumns.push(item.alias ?? formatExprName(item.expr));
      }

      const groupResults: Array<{ row: Row; ctx: EvalContext }> = [];
      for (const groupRows of groups.values()) {
        // For global aggregate on empty table, still produce 1 row!
        const groupCtxs = groupRows.map((r) => r.ctx);
        const aggMap = new Map<Expr, Value>();
        for (const agg of aggExprs) {
          aggMap.set(agg, evaluateAggregate(agg, groupCtxs));
        }

        const repCtx: EvalContext = {
          values: groupRows[0]?.ctx.values ?? {},
          aggregates: aggMap,
        };

        if (stmt.having && !isTruthy(evaluateExpr(stmt.having, repCtx))) {
          continue;
        }

        const outRow: Row = {};
        for (let i = 0; i < stmt.columns.length; i++) {
          const colName = outputColumns[i];
          const val = evaluateExpr(stmt.columns[i].expr, repCtx);
          outRow[colName] = val;
          // Also expose alias for ORDER BY
          repCtx.values[colName.toLowerCase()] = val;
        }
        groupResults.push({ row: outRow, ctx: repCtx });
      }

      // ORDER BY
      if (stmt.orderBy.length > 0) {
        groupResults.sort((a, b) => this.compareOrderBy(a.ctx, b.ctx, stmt.orderBy));
      }

      for (const gr of groupResults) {
        outputRows.push(gr.row);
      }
    } else {
      // Non-aggregated projection
      // Resolve output column plan from first row or schema definitions
      const dummySources = [
        { aliasOrTable: baseAlias, schema: baseSchema, row: null },
        ...stmt.joins.map((j) => {
          const rs = this.requireTable(j.table.tableName);
          return { aliasOrTable: j.table.alias ?? rs.name, schema: rs, row: null };
        }),
      ];

      // Determine expanded select items
      interface ResolvedProjection {
        name: string;
        type: DataType | 'ANY';
        evaluate: (item: JoinedSourceRow) => Value;
      }
      const projections: ResolvedProjection[] = [];

      // Count duplicate bare column names across joined tables for clean disambiguation
      const colOccurrences = new Map<string, number>();
      for (const src of dummySources) {
        for (const col of src.schema.columns) {
          const lower = col.name.toLowerCase();
          colOccurrences.set(lower, (colOccurrences.get(lower) ?? 0) + 1);
        }
      }

      for (const sel of stmt.columns) {
        if (sel.expr.kind === 'star') {
          const filterTable = sel.expr.table?.toLowerCase();
          let matchedSource = false;
          for (let sIdx = 0; sIdx < dummySources.length; sIdx++) {
            const src = dummySources[sIdx];
            if (
              filterTable &&
              src.aliasOrTable.toLowerCase() !== filterTable &&
              src.schema.name.toLowerCase() !== filterTable
            ) {
              continue;
            }
            matchedSource = true;
            for (const col of src.schema.columns) {
              const isDup = (colOccurrences.get(col.name.toLowerCase()) ?? 0) > 1;
              const displayName = isDup ? `${src.aliasOrTable}.${col.name}` : col.name;
              const srcIndex = sIdx;
              const colName = col.name;
              projections.push({
                name: displayName,
                type: col.type,
                evaluate: (item) => item.sources[srcIndex].row?.[colName] ?? null,
              });
            }
          }
          if (filterTable && !matchedSource) {
            throw new Error(`Unknown table or alias '${sel.expr.table}' in SELECT *`);
          }
        } else {
          const colName = sel.alias ?? formatExprName(sel.expr);
          let inferredType: DataType | 'ANY' = 'ANY';
          if (sel.expr.kind === 'column') {
            for (const src of dummySources) {
              if (
                sel.expr.table &&
                sel.expr.table.toLowerCase() !== src.aliasOrTable.toLowerCase() &&
                sel.expr.table.toLowerCase() !== src.schema.name.toLowerCase()
              ) {
                continue;
              }
              const foundCol = src.schema.columns.find(
                (c) => c.name.toLowerCase() === sel.expr.column.toLowerCase()
              );
              if (foundCol) {
                inferredType = foundCol.type;
                break;
              }
            }
          }
          const expr = sel.expr;
          projections.push({
            name: colName,
            type: inferredType,
            evaluate: (item) => evaluateExpr(expr, item.ctx),
          });
        }
      }

      for (const p of projections) {
        outputColumns.push(p.name);
        columnTypes[p.name] = p.type;
      }

      const projectedList: Array<{ row: Row; ctx: EvalContext }> = currentRows.map((item) => {
        const row: Row = {};
        const orderCtx: EvalContext = { values: { ...item.ctx.values } };
        for (const p of projections) {
          const val = p.evaluate(item);
          row[p.name] = val;
          orderCtx.values[p.name.toLowerCase()] = val;
        }
        return { row, ctx: orderCtx };
      });

      if (stmt.orderBy.length > 0) {
        projectedList.sort((a, b) => this.compareOrderBy(a.ctx, b.ctx, stmt.orderBy));
      }

      for (const item of projectedList) {
        outputRows.push(item.row);
      }
    }

    // 5. DISTINCT
    let finalRows = outputRows;
    if (stmt.distinct) {
      const seen = new Set<string>();
      finalRows = finalRows.filter((r) => {
        const key = JSON.stringify(r);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    // 6. OFFSET & LIMIT
    const offset = stmt.offset ?? 0;
    if (offset > 0) {
      finalRows = finalRows.slice(offset);
    }
    if (stmt.limit !== null) {
      finalRows = finalRows.slice(0, stmt.limit);
    }

    const scanType: ExecutionMetrics['scanType'] = indexPlan
      ? 'INDEX_SCAN'
      : usedHashJoin
      ? 'HASH_JOIN'
      : 'SEQ_SCAN';

    return {
      type: 'SELECT',
      columns: outputColumns,
      columnTypes,
      rows: finalRows,
      message: `${finalRows.length} row(s) returned`,
      metrics: makeMetrics({
        scanType,
        indexUsed: indexPlan?.indexDef.name,
        rowsScanned: scanned,
        rowsReturned: finalRows.length,
      }),
    };
  }

  private nestedLoopJoin(
    currentRows: JoinedSourceRow[],
    rightRows: Row[],
    rightAlias: string,
    rightSchema: TableSchema,
    joinType: 'INNER' | 'LEFT' | 'RIGHT' | 'CROSS',
    on: Expr | undefined,
    nextRows: JoinedSourceRow[]
  ): void {
    if (joinType === 'RIGHT') {
      for (const rRow of rightRows) {
        let matched = false;
        for (const left of currentRows) {
          const sources = [
            ...left.sources,
            { aliasOrTable: rightAlias, schema: rightSchema, row: rRow },
          ];
          const ctx = this.mergeJoinedContexts(sources);
          if (!on || isTruthy(evaluateExpr(on, ctx))) {
            matched = true;
            nextRows.push({ sources, ctx });
          }
        }
        if (!matched) {
          const emptyLeft = (currentRows[0]?.sources ?? []).map((s) => ({
            aliasOrTable: s.aliasOrTable,
            schema: s.schema,
            row: null,
          }));
          if (emptyLeft.length > 0) {
            const sources = [
              ...emptyLeft,
              { aliasOrTable: rightAlias, schema: rightSchema, row: rRow },
            ];
            nextRows.push({ sources, ctx: this.mergeJoinedContexts(sources) });
          }
        }
      }
      return;
    }

    for (const left of currentRows) {
      let matched = false;
      for (const rRow of rightRows) {
        const sources = [
          ...left.sources,
          { aliasOrTable: rightAlias, schema: rightSchema, row: rRow },
        ];
        const ctx = this.mergeJoinedContexts(sources);
        if (!on || isTruthy(evaluateExpr(on, ctx))) {
          matched = true;
          nextRows.push({ sources, ctx });
        }
      }
      if (!matched && joinType === 'LEFT') {
        const sources = [
          ...left.sources,
          { aliasOrTable: rightAlias, schema: rightSchema, row: null },
        ];
        nextRows.push({ sources, ctx: this.mergeJoinedContexts(sources) });
      }
    }
  }

  private compareOrderBy(
    a: EvalContext,
    b: EvalContext,
    orderBy: SelectStatement['orderBy']
  ): number {
    for (const item of orderBy) {
      const va = evaluateExpr(item.expr, a);
      const vb = evaluateExpr(item.expr, b);
      const cmp = compareValues(va, vb);
      if (cmp !== 0) {
        return item.direction === 'DESC' ? -cmp : cmp;
      }
    }
    return 0;
  }
}
