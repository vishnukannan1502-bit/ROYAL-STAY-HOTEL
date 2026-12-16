export type DataType = 'INT' | 'FLOAT' | 'TEXT' | 'BOOLEAN' | 'TIMESTAMP';

export type Value = number | string | boolean | null;

export type Row = Record<string, Value>;

export interface RID {
  pageId: number;
  slotId: number;
}

export interface ForeignKeyRef {
  table: string;
  column: string;
}

export interface ColumnDef {
  name: string;
  type: DataType;
  nullable: boolean;
  primaryKey: boolean;
  unique: boolean;
  autoIncrement: boolean;
  defaultValue?: Value;
  references?: ForeignKeyRef;
}

export interface TableSchema {
  name: string;
  columns: ColumnDef[];
  nextAutoIncrement: number;
  firstPageId: number;
  lastPageId: number;
  rowCount: number;
  createdAt: string;
}

export interface IndexDef {
  name: string;
  tableName: string;
  columnName: string;
  unique: boolean;
  rootPageId: number;
}

export interface ExecutionMetrics {
  durationMs: number;
  rowsScanned: number;
  rowsReturned: number;
  rowsAffected: number;
  pagesRead: number;
  pagesWritten: number;
  cacheHits: number;
  cacheMisses: number;
  scanType: 'INDEX_SCAN' | 'SEQ_SCAN' | 'HASH_JOIN' | 'DDL' | 'TX' | 'META' | 'NONE';
  indexUsed?: string;
}

export interface QueryResult {
  type: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'DDL' | 'TX' | 'EXPLAIN' | 'META';
  columns: string[];
  columnTypes?: Record<string, DataType | 'ANY'>;
  rows: Row[];
  message: string;
  metrics: ExecutionMetrics;
  plan?: PlanNode;
}

export interface PlanNode {
  operator: string;
  detail: string;
  estimatedCost: number;
  children?: PlanNode[];
}

export interface DatabaseStats {
  dataDir: string;
  databaseName: string;
  tableCount: number;
  indexCount: number;
  totalRows: number;
  totalPages: number;
  pageSize: number;
  diskBytes: number;
  walBytes: number;
  bufferPoolSize: number;
  bufferPoolCapacity: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRatio: number;
  inTransaction: boolean;
  activeTxId: number | null;
}
