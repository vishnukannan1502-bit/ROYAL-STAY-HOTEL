import type { DataType, ForeignKeyRef, Value } from '../types.ts';

export type Expr =
  | { kind: 'literal'; value: Value }
  | { kind: 'column'; table?: string; column: string }
  | { kind: 'star'; table?: string }
  | { kind: 'unary'; op: '-' | 'NOT'; expr: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'is_null'; expr: Expr; not: boolean }
  | { kind: 'in'; expr: Expr; values: Expr[]; not: boolean }
  | { kind: 'between'; expr: Expr; low: Expr; high: Expr; not: boolean }
  | { kind: 'like'; expr: Expr; pattern: Expr; not: boolean }
  | { kind: 'call'; name: string; args: Expr[]; distinct: boolean };

export interface SelectItem {
  expr: Expr;
  alias?: string;
}

export interface TableRef {
  tableName: string;
  alias?: string;
}

export type JoinType = 'INNER' | 'LEFT' | 'RIGHT' | 'CROSS';

export interface JoinClause {
  joinType: JoinType;
  table: TableRef;
  on?: Expr;
}

export interface OrderByItem {
  expr: Expr;
  direction: 'ASC' | 'DESC';
}

export interface ColumnDefAst {
  name: string;
  type: DataType;
  nullable: boolean;
  primaryKey: boolean;
  unique: boolean;
  autoIncrement: boolean;
  defaultValue?: Value;
  references?: ForeignKeyRef;
}

export interface SelectStatement {
  kind: 'SELECT';
  distinct: boolean;
  columns: SelectItem[];
  from: TableRef | null;
  joins: JoinClause[];
  where: Expr | null;
  groupBy: Expr[];
  having: Expr | null;
  orderBy: OrderByItem[];
  limit: number | null;
  offset: number | null;
}

export interface InsertStatement {
  kind: 'INSERT';
  tableName: string;
  columns: string[] | null;
  rows: Expr[][];
}

export interface UpdateStatement {
  kind: 'UPDATE';
  tableName: string;
  assignments: Array<{ column: string; value: Expr }>;
  where: Expr | null;
}

export interface DeleteStatement {
  kind: 'DELETE';
  tableName: string;
  where: Expr | null;
}

export interface CreateTableStatement {
  kind: 'CREATE_TABLE';
  tableName: string;
  ifNotExists: boolean;
  columns: ColumnDefAst[];
}

export interface DropTableStatement {
  kind: 'DROP_TABLE';
  tableName: string;
  ifExists: boolean;
}

export interface AlterTableStatement {
  kind: 'ALTER_TABLE';
  tableName: string;
  action:
    | { type: 'ADD_COLUMN'; column: ColumnDefAst }
    | { type: 'DROP_COLUMN'; columnName: string };
}

export interface CreateIndexStatement {
  kind: 'CREATE_INDEX';
  indexName: string;
  tableName: string;
  columnName: string;
  unique: boolean;
  ifNotExists: boolean;
}

export interface DropIndexStatement {
  kind: 'DROP_INDEX';
  indexName: string;
  ifExists: boolean;
}

export interface ExplainStatement {
  kind: 'EXPLAIN';
  statement: Statement;
}

export interface TransactionStatement {
  kind: 'BEGIN' | 'COMMIT' | 'ROLLBACK';
}

export interface MetaStatement {
  kind:
    | 'SHOW_TABLES'
    | 'SHOW_INDEXES'
    | 'SHOW_DATABASES'
    | 'DESCRIBE'
    | 'CREATE_DATABASE'
    | 'DROP_DATABASE'
    | 'USE_DATABASE';
  target?: string;
  ifExists?: boolean;
  ifNotExists?: boolean;
}

export type Statement =
  | SelectStatement
  | InsertStatement
  | UpdateStatement
  | DeleteStatement
  | CreateTableStatement
  | DropTableStatement
  | AlterTableStatement
  | CreateIndexStatement
  | DropIndexStatement
  | ExplainStatement
  | TransactionStatement
  | MetaStatement;
