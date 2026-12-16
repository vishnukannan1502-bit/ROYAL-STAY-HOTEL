import type { RID, Row, TableSchema } from '../types.ts';
import type { IndexDef } from '../types.ts';
import { WriteAheadLog } from './wal.ts';

export type UndoAction =
  | { kind: 'INSERT'; tableName: string; rid: RID; row: Row }
  | { kind: 'DELETE'; tableName: string; row: Row }
  | { kind: 'UPDATE'; tableName: string; newRid: RID; oldRow: Row; newRow: Row }
  | {
      kind: 'CATALOG_SNAPSHOT';
      tables: Map<string, TableSchema>;
      indexes: Map<string, IndexDef>;
    };

export interface TransactionContext {
  txId: number;
  explicit: boolean;
  undoStack: UndoAction[];
  startedAt: string;
}

export class TransactionManager {
  private readonly wal: WriteAheadLog;
  private nextTxId = 1;
  private activeTx: TransactionContext | null = null;

  constructor(wal: WriteAheadLog) {
    this.wal = wal;
    const records = wal.readAllRecords();
    for (const rec of records) {
      if (rec.txId >= this.nextTxId) {
        this.nextTxId = rec.txId + 1;
      }
    }
  }

  isInTransaction(): boolean {
    return this.activeTx !== null;
  }

  getActiveTxId(): number | null {
    return this.activeTx ? this.activeTx.txId : null;
  }

  getActiveContext(): TransactionContext | null {
    return this.activeTx;
  }

  begin(explicit = true): TransactionContext {
    if (this.activeTx) {
      if (explicit) {
        throw new Error(`Transaction ${this.activeTx.txId} is already active`);
      }
      return this.activeTx;
    }
    const txId = this.nextTxId++;
    const ctx: TransactionContext = {
      txId,
      explicit,
      undoStack: [],
      startedAt: new Date().toISOString(),
    };
    this.activeTx = ctx;
    this.wal.append({ txId, type: 'BEGIN' }, false);
    return ctx;
  }

  recordUndo(action: UndoAction): void {
    if (!this.activeTx) return;
    this.activeTx.undoStack.push(action);
  }

  logInsert(tableName: string, rid: RID, row: Row): void {
    const txId = this.activeTx?.txId ?? 0;
    this.wal.append({ txId, type: 'INSERT', tableName, rid, afterRow: row }, false);
  }

  logUpdate(tableName: string, rid: RID, beforeRow: Row, afterRow: Row): void {
    const txId = this.activeTx?.txId ?? 0;
    this.wal.append(
      { txId, type: 'UPDATE', tableName, rid, beforeRow, afterRow },
      false
    );
  }

  logDelete(tableName: string, rid: RID, beforeRow: Row): void {
    const txId = this.activeTx?.txId ?? 0;
    this.wal.append({ txId, type: 'DELETE', tableName, rid, beforeRow }, false);
  }

  logDdl(
    type: 'DDL_CREATE_TABLE' | 'DDL_DROP_TABLE' | 'DDL_ALTER_TABLE' | 'DDL_CREATE_INDEX' | 'DDL_DROP_INDEX',
    tableName: string
  ): void {
    const txId = this.activeTx?.txId ?? 0;
    this.wal.append({ txId, type, tableName }, false);
  }

  commit(): number {
    if (!this.activeTx) {
      throw new Error('No active transaction to commit');
    }
    const txId = this.activeTx.txId;
    this.wal.append({ txId, type: 'COMMIT' }, true);
    this.activeTx = null;
    return txId;
  }

  rollback(): UndoAction[] {
    if (!this.activeTx) {
      throw new Error('No active transaction to rollback');
    }
    const txId = this.activeTx.txId;
    const actions = [...this.activeTx.undoStack].reverse();
    this.wal.append({ txId, type: 'ABORT' }, true);
    this.activeTx = null;
    return actions;
  }

  checkpoint(): void {
    if (!this.activeTx) {
      this.wal.append({ txId: 0, type: 'CHECKPOINT' }, true);
      this.wal.truncate();
    }
  }
}
