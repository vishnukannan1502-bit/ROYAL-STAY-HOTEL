import type { DataType, ForeignKeyRef, Value } from '../types.ts';
import type {
  AlterTableStatement,
  ColumnDefAst,
  CreateIndexStatement,
  CreateTableStatement,
  DeleteStatement,
  DropIndexStatement,
  DropTableStatement,
  ExplainStatement,
  Expr,
  InsertStatement,
  JoinClause,
  JoinType,
  OrderByItem,
  SelectItem,
  SelectStatement,
  Statement,
  TableRef,
  UpdateStatement,
} from './ast.ts';
import { SqlSyntaxError, tokenize } from './lexer.ts';
import type { Token, TokenType } from './lexer.ts';

export class SqlParser {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Token {
    const idx = this.pos + offset;
    return idx < this.tokens.length ? this.tokens[idx] : this.tokens[this.tokens.length - 1];
  }

  private advance(): Token {
    const tok = this.peek();
    if (tok.type !== 'EOF') {
      this.pos++;
    }
    return tok;
  }

  private isKeyword(kw: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.type === 'KEYWORD' && tok.value === kw;
  }

  private matchKeyword(kw: string): boolean {
    if (this.isKeyword(kw)) {
      this.advance();
      return true;
    }
    return false;
  }

  private matchType(type: TokenType, value?: string): boolean {
    const tok = this.peek();
    if (tok.type !== type) return false;
    if (value !== undefined && tok.value !== value) return false;
    this.advance();
    return true;
  }

  private expectKeyword(kw: string): Token {
    const tok = this.peek();
    if (tok.type === 'KEYWORD' && tok.value === kw) {
      return this.advance();
    }
    throw new SqlSyntaxError(`Expected keyword ${kw}, got '${tok.value || tok.type}'`, tok.line, tok.col);
  }

  private expectType(type: TokenType, label?: string): Token {
    const tok = this.peek();
    if (tok.type === type) {
      return this.advance();
    }
    throw new SqlSyntaxError(
      `Expected ${label ?? type}, got '${tok.value || tok.type}'`,
      tok.line,
      tok.col
    );
  }

  private expectIdentifier(): string {
    const tok = this.peek();
    if (tok.type === 'IDENT') {
      this.advance();
      return tok.value;
    }
    // Allow non-ambiguous keywords as identifiers in column/table names if needed
    if (tok.type === 'KEYWORD') {
      this.advance();
      return tok.value.toLowerCase();
    }
    throw new SqlSyntaxError(`Expected identifier, got '${tok.value || tok.type}'`, tok.line, tok.col);
  }

  parseAll(): Statement[] {
    const stmts: Statement[] = [];
    while (this.peek().type !== 'EOF') {
      while (this.matchType('SEMICOLON')) {
        // skip empty semicolons
      }
      if (this.peek().type === 'EOF') break;
      stmts.push(this.parseStatement());
      if (this.peek().type !== 'EOF') {
        if (!this.matchType('SEMICOLON')) {
          const tok = this.peek();
          throw new SqlSyntaxError(
            `Expected ';' or end of statement, got '${tok.value}'`,
            tok.line,
            tok.col
          );
        }
      }
    }
    return stmts;
  }

  parseStatement(): Statement {
    const tok = this.peek();
    if (tok.type !== 'KEYWORD') {
      throw new SqlSyntaxError(`Unexpected token '${tok.value}'`, tok.line, tok.col);
    }

    switch (tok.value) {
      case 'SELECT':
        return this.parseSelect();
      case 'INSERT':
        return this.parseInsert();
      case 'UPDATE':
        return this.parseUpdate();
      case 'DELETE':
        return this.parseDelete();
      case 'CREATE':
        return this.parseCreate();
      case 'DROP':
        return this.parseDrop();
      case 'ALTER':
        return this.parseAlter();
      case 'EXPLAIN':
        return this.parseExplain();
      case 'BEGIN':
        this.advance();
        this.matchKeyword('TRANSACTION');
        return { kind: 'BEGIN' };
      case 'COMMIT':
        this.advance();
        this.matchKeyword('TRANSACTION');
        return { kind: 'COMMIT' };
      case 'ROLLBACK':
        this.advance();
        this.matchKeyword('TRANSACTION');
        return { kind: 'ROLLBACK' };
      case 'SHOW':
        return this.parseShow();
      case 'DESCRIBE':
      case 'DESC':
        this.advance();
        return { kind: 'DESCRIBE', target: this.expectIdentifier() };
      case 'USE':
        this.advance();
        return { kind: 'USE_DATABASE', target: this.expectIdentifier() };
      default:
        throw new SqlSyntaxError(`Unsupported SQL statement starting with '${tok.value}'`, tok.line, tok.col);
    }
  }

  private parseExplain(): ExplainStatement {
    this.expectKeyword('EXPLAIN');
    const statement = this.parseStatement();
    return { kind: 'EXPLAIN', statement };
  }

  private parseShow(): Statement {
    this.expectKeyword('SHOW');
    if (this.matchKeyword('TABLES')) {
      return { kind: 'SHOW_TABLES' };
    }
    if (this.matchKeyword('INDEXES')) {
      return { kind: 'SHOW_INDEXES' };
    }
    if (this.matchKeyword('DATABASES')) {
      return { kind: 'SHOW_DATABASES' };
    }
    const tok = this.peek();
    throw new SqlSyntaxError(`Expected TABLES, INDEXES, or DATABASES after SHOW`, tok.line, tok.col);
  }

  private parseSelect(): SelectStatement {
    this.expectKeyword('SELECT');
    const distinct = this.matchKeyword('DISTINCT');

    const columns: SelectItem[] = [];
    do {
      columns.push(this.parseSelectItem());
    } while (this.matchType('COMMA'));

    let from: TableRef | null = null;
    const joins: JoinClause[] = [];

    if (this.matchKeyword('FROM')) {
      from = this.parseTableRef();

      while (
        this.isKeyword('JOIN') ||
        this.isKeyword('INNER') ||
        this.isKeyword('LEFT') ||
        this.isKeyword('RIGHT') ||
        this.isKeyword('CROSS')
      ) {
        joins.push(this.parseJoinClause());
      }
    }

    let where: Expr | null = null;
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr();
    }

    const groupBy: Expr[] = [];
    if (this.matchKeyword('GROUP')) {
      this.expectKeyword('BY');
      do {
        groupBy.push(this.parseExpr());
      } while (this.matchType('COMMA'));
    }

    let having: Expr | null = null;
    if (this.matchKeyword('HAVING')) {
      having = this.parseExpr();
    }

    const orderBy: OrderByItem[] = [];
    if (this.matchKeyword('ORDER')) {
      this.expectKeyword('BY');
      do {
        const expr = this.parseExpr();
        let direction: 'ASC' | 'DESC' = 'ASC';
        if (this.matchKeyword('DESC')) direction = 'DESC';
        else this.matchKeyword('ASC');
        orderBy.push({ expr, direction });
      } while (this.matchType('COMMA'));
    }

    let limit: number | null = null;
    if (this.matchKeyword('LIMIT')) {
      const numTok = this.expectType('NUMBER', 'integer limit');
      limit = Math.max(0, Math.trunc(Number(numTok.value)));
    }

    let offset: number | null = null;
    if (this.matchKeyword('OFFSET')) {
      const numTok = this.expectType('NUMBER', 'integer offset');
      offset = Math.max(0, Math.trunc(Number(numTok.value)));
    }

    return {
      kind: 'SELECT',
      distinct,
      columns,
      from,
      joins,
      where,
      groupBy,
      having,
      orderBy,
      limit,
      offset,
    };
  }

  private parseSelectItem(): SelectItem {
    if (this.matchType('STAR')) {
      return { expr: { kind: 'star' } };
    }
    const expr = this.parseExpr();
    let alias: string | undefined;
    if (this.matchKeyword('AS')) {
      alias = this.expectIdentifier();
    } else if (this.peek().type === 'IDENT') {
      alias = this.advance().value;
    }
    return { expr, alias };
  }

  private parseTableRef(): TableRef {
    const tableName = this.expectIdentifier();
    let alias: string | undefined;
    if (this.matchKeyword('AS')) {
      alias = this.expectIdentifier();
    } else if (this.peek().type === 'IDENT') {
      alias = this.advance().value;
    }
    return { tableName, alias };
  }

  private parseJoinClause(): JoinClause {
    let joinType: JoinType = 'INNER';
    if (this.matchKeyword('INNER')) {
      joinType = 'INNER';
    } else if (this.matchKeyword('LEFT')) {
      joinType = 'LEFT';
    } else if (this.matchKeyword('RIGHT')) {
      joinType = 'RIGHT';
    } else if (this.matchKeyword('CROSS')) {
      joinType = 'CROSS';
    }
    this.expectKeyword('JOIN');
    const table = this.parseTableRef();
    let on: Expr | undefined;
    if (joinType !== 'CROSS') {
      this.expectKeyword('ON');
      on = this.parseExpr();
    } else if (this.matchKeyword('ON')) {
      on = this.parseExpr();
    }
    return { joinType, table, on };
  }

  private parseInsert(): InsertStatement {
    this.expectKeyword('INSERT');
    this.expectKeyword('INTO');
    const tableName = this.expectIdentifier();

    let columns: string[] | null = null;
    if (this.matchType('LPAREN')) {
      columns = [];
      do {
        columns.push(this.expectIdentifier());
      } while (this.matchType('COMMA'));
      this.expectType('RPAREN', "')'");
    }

    this.expectKeyword('VALUES');
    const rows: Expr[][] = [];
    do {
      this.expectType('LPAREN', "'('");
      const vals: Expr[] = [];
      do {
        vals.push(this.parseExpr());
      } while (this.matchType('COMMA'));
      this.expectType('RPAREN', "')'");
      rows.push(vals);
    } while (this.matchType('COMMA'));

    return { kind: 'INSERT', tableName, columns, rows };
  }

  private parseUpdate(): UpdateStatement {
    this.expectKeyword('UPDATE');
    const tableName = this.expectIdentifier();
    this.expectKeyword('SET');

    const assignments: Array<{ column: string; value: Expr }> = [];
    do {
      const column = this.expectIdentifier();
      const eq = this.expectType('OPERATOR', "'='");
      if (eq.value !== '=') {
        throw new SqlSyntaxError(`Expected '=' in UPDATE SET, got '${eq.value}'`, eq.line, eq.col);
      }
      const value = this.parseExpr();
      assignments.push({ column, value });
    } while (this.matchType('COMMA'));

    let where: Expr | null = null;
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr();
    }

    return { kind: 'UPDATE', tableName, assignments, where };
  }

  private parseDelete(): DeleteStatement {
    this.expectKeyword('DELETE');
    this.expectKeyword('FROM');
    const tableName = this.expectIdentifier();
    let where: Expr | null = null;
    if (this.matchKeyword('WHERE')) {
      where = this.parseExpr();
    }
    return { kind: 'DELETE', tableName, where };
  }

  private parseCreate(): Statement {
    this.expectKeyword('CREATE');

    if (this.matchKeyword('DATABASE')) {
      let ifNotExists = false;
      if (this.matchKeyword('IF')) {
        this.expectKeyword('NOT');
        this.expectKeyword('EXISTS');
        ifNotExists = true;
      }
      const target = this.expectIdentifier();
      return { kind: 'CREATE_DATABASE', target, ifNotExists };
    }

    const unique = this.matchKeyword('UNIQUE');
    if (this.matchKeyword('INDEX')) {
      let ifNotExists = false;
      if (this.matchKeyword('IF')) {
        this.expectKeyword('NOT');
        this.expectKeyword('EXISTS');
        ifNotExists = true;
      }
      const indexName = this.expectIdentifier();
      this.expectKeyword('ON');
      const tableName = this.expectIdentifier();
      this.expectType('LPAREN', "'('");
      const columnName = this.expectIdentifier();
      this.expectType('RPAREN', "')'");
      const stmt: CreateIndexStatement = {
        kind: 'CREATE_INDEX',
        indexName,
        tableName,
        columnName,
        unique,
        ifNotExists,
      };
      return stmt;
    }

    if (unique) {
      const tok = this.peek();
      throw new SqlSyntaxError(`Expected INDEX after CREATE UNIQUE`, tok.line, tok.col);
    }

    this.expectKeyword('TABLE');
    let ifNotExists = false;
    if (this.matchKeyword('IF')) {
      this.expectKeyword('NOT');
      this.expectKeyword('EXISTS');
      ifNotExists = true;
    }

    const tableName = this.expectIdentifier();
    this.expectType('LPAREN', "'('");

    const columns: ColumnDefAst[] = [];
    const tablePrimaryKeys: string[] = [];
    const tableForeignKeys: Array<{ column: string; ref: ForeignKeyRef }> = [];

    do {
      if (this.isKeyword('PRIMARY')) {
        this.advance();
        this.expectKeyword('KEY');
        this.expectType('LPAREN', "'('");
        tablePrimaryKeys.push(this.expectIdentifier());
        this.expectType('RPAREN', "')'");
      } else if (this.isKeyword('FOREIGN')) {
        this.advance();
        this.expectKeyword('KEY');
        this.expectType('LPAREN', "'('");
        const fkCol = this.expectIdentifier();
        this.expectType('RPAREN', "')'");
        this.expectKeyword('REFERENCES');
        const refTable = this.expectIdentifier();
        this.expectType('LPAREN', "'('");
        const refCol = this.expectIdentifier();
        this.expectType('RPAREN', "')'");
        tableForeignKeys.push({ column: fkCol, ref: { table: refTable, column: refCol } });
      } else {
        columns.push(this.parseColumnDef());
      }
    } while (this.matchType('COMMA'));

    this.expectType('RPAREN', "')'");

    for (const pkCol of tablePrimaryKeys) {
      const found = columns.find((c) => c.name.toLowerCase() === pkCol.toLowerCase());
      if (found) {
        found.primaryKey = true;
        found.nullable = false;
        found.unique = true;
      }
    }
    for (const fk of tableForeignKeys) {
      const found = columns.find((c) => c.name.toLowerCase() === fk.column.toLowerCase());
      if (found) {
        found.references = fk.ref;
      }
    }

    const stmt: CreateTableStatement = {
      kind: 'CREATE_TABLE',
      tableName,
      ifNotExists,
      columns,
    };
    return stmt;
  }

  private parseColumnDef(): ColumnDefAst {
    const name = this.expectIdentifier();
    const { type, isSerial } = this.parseDataType();

    let nullable = !isSerial;
    let primaryKey = false;
    let unique = false;
    let autoIncrement = isSerial;
    let defaultValue: Value | undefined;
    let references: ForeignKeyRef | undefined;

    // Parse column constraints in any order
    while (true) {
      if (this.matchKeyword('PRIMARY')) {
        this.expectKeyword('KEY');
        primaryKey = true;
        nullable = false;
        unique = true;
      } else if (this.matchKeyword('NOT')) {
        this.expectKeyword('NULL');
        nullable = false;
      } else if (this.matchKeyword('NULL')) {
        nullable = true;
      } else if (this.matchKeyword('UNIQUE')) {
        unique = true;
      } else if (this.matchKeyword('AUTO_INCREMENT') || this.matchKeyword('AUTOINCREMENT')) {
        autoIncrement = true;
      } else if (this.matchKeyword('DEFAULT')) {
        defaultValue = this.parseLiteralValue();
      } else if (this.matchKeyword('REFERENCES')) {
        const refTable = this.expectIdentifier();
        this.expectType('LPAREN', "'('");
        const refCol = this.expectIdentifier();
        this.expectType('RPAREN', "')'");
        references = { table: refTable, column: refCol };
      } else {
        break;
      }
    }

    return {
      name,
      type,
      nullable,
      primaryKey,
      unique,
      autoIncrement,
      defaultValue,
      references,
    };
  }

  private parseDataType(): { type: DataType; isSerial: boolean } {
    const tok = this.peek();
    if (tok.type !== 'KEYWORD' && tok.type !== 'IDENT') {
      throw new SqlSyntaxError(`Expected column data type, got '${tok.value}'`, tok.line, tok.col);
    }
    this.advance();
    const upper = tok.value.toUpperCase();

    // Consume optional precision/length e.g. VARCHAR(255)
    if (this.matchType('LPAREN')) {
      this.expectType('NUMBER', 'length');
      if (this.matchType('COMMA')) {
        this.expectType('NUMBER', 'scale');
      }
      this.expectType('RPAREN', "')'");
    }

    switch (upper) {
      case 'INT':
      case 'INTEGER':
      case 'BIGINT':
        return { type: 'INT', isSerial: false };
      case 'SERIAL':
        return { type: 'INT', isSerial: true };
      case 'FLOAT':
      case 'DOUBLE':
      case 'REAL':
        return { type: 'FLOAT', isSerial: false };
      case 'TEXT':
      case 'VARCHAR':
      case 'CHAR':
        return { type: 'TEXT', isSerial: false };
      case 'BOOLEAN':
      case 'BOOL':
        return { type: 'BOOLEAN', isSerial: false };
      case 'TIMESTAMP':
      case 'DATETIME':
        return { type: 'TIMESTAMP', isSerial: false };
      default:
        throw new SqlSyntaxError(`Unknown data type '${tok.value}'`, tok.line, tok.col);
    }
  }

  private parseLiteralValue(): Value {
    const tok = this.peek();
    if (this.matchKeyword('NULL')) return null;
    if (this.matchKeyword('TRUE')) return true;
    if (this.matchKeyword('FALSE')) return false;
    if (tok.type === 'OPERATOR' && tok.value === '-') {
      this.advance();
      const num = this.expectType('NUMBER', 'number');
      return -Number(num.value);
    }
    if (tok.type === 'NUMBER') {
      this.advance();
      return Number(tok.value);
    }
    if (tok.type === 'STRING') {
      this.advance();
      return tok.value;
    }
    throw new SqlSyntaxError(`Expected literal value, got '${tok.value}'`, tok.line, tok.col);
  }

  private parseDrop(): Statement {
    this.expectKeyword('DROP');

    if (this.matchKeyword('DATABASE')) {
      let ifExists = false;
      if (this.matchKeyword('IF')) {
        this.expectKeyword('EXISTS');
        ifExists = true;
      }
      const target = this.expectIdentifier();
      return { kind: 'DROP_DATABASE', target, ifExists };
    }

    if (this.matchKeyword('INDEX')) {
      let ifExists = false;
      if (this.matchKeyword('IF')) {
        this.expectKeyword('EXISTS');
        ifExists = true;
      }
      const indexName = this.expectIdentifier();
      const stmt: DropIndexStatement = { kind: 'DROP_INDEX', indexName, ifExists };
      return stmt;
    }

    this.expectKeyword('TABLE');
    let ifExists = false;
    if (this.matchKeyword('IF')) {
      this.expectKeyword('EXISTS');
      ifExists = true;
    }
    const tableName = this.expectIdentifier();
    const stmt: DropTableStatement = { kind: 'DROP_TABLE', tableName, ifExists };
    return stmt;
  }

  private parseAlter(): AlterTableStatement {
    this.expectKeyword('ALTER');
    this.expectKeyword('TABLE');
    const tableName = this.expectIdentifier();

    if (this.matchKeyword('ADD')) {
      this.matchKeyword('COLUMN');
      const column = this.parseColumnDef();
      return { kind: 'ALTER_TABLE', tableName, action: { type: 'ADD_COLUMN', column } };
    }
    if (this.matchKeyword('DROP')) {
      this.matchKeyword('COLUMN');
      const columnName = this.expectIdentifier();
      return { kind: 'ALTER_TABLE', tableName, action: { type: 'DROP_COLUMN', columnName } };
    }
    const tok = this.peek();
    throw new SqlSyntaxError(`Expected ADD or DROP in ALTER TABLE`, tok.line, tok.col);
  }

  // Expression parsing (precedence climbing)
  private parseExpr(): Expr {
    return this.parseOr();
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.matchKeyword('OR')) {
      const right = this.parseAnd();
      left = { kind: 'binary', op: 'OR', left, right };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseNot();
    while (this.matchKeyword('AND')) {
      const right = this.parseNot();
      left = { kind: 'binary', op: 'AND', left, right };
    }
    return left;
  }

  private parseNot(): Expr {
    if (this.matchKeyword('NOT')) {
      return { kind: 'unary', op: 'NOT', expr: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): Expr {
    let left = this.parseAdditive();

    // Handle IS [NOT] NULL
    if (this.matchKeyword('IS')) {
      const not = this.matchKeyword('NOT');
      this.expectKeyword('NULL');
      return { kind: 'is_null', expr: left, not };
    }

    // Handle [NOT] IN / BETWEEN / LIKE
    let negated = false;
    if (
      this.isKeyword('NOT') &&
      (this.isKeyword('IN', 1) || this.isKeyword('BETWEEN', 1) || this.isKeyword('LIKE', 1))
    ) {
      this.advance();
      negated = true;
    }

    if (this.matchKeyword('IN')) {
      this.expectType('LPAREN', "'('");
      const values: Expr[] = [];
      do {
        values.push(this.parseExpr());
      } while (this.matchType('COMMA'));
      this.expectType('RPAREN', "')'");
      return { kind: 'in', expr: left, values, not: negated };
    }

    if (this.matchKeyword('BETWEEN')) {
      const low = this.parseAdditive();
      this.expectKeyword('AND');
      const high = this.parseAdditive();
      return { kind: 'between', expr: left, low, high, not: negated };
    }

    if (this.matchKeyword('LIKE')) {
      const pattern = this.parseAdditive();
      return { kind: 'like', expr: left, pattern, not: negated };
    }

    const tok = this.peek();
    if (
      tok.type === 'OPERATOR' &&
      (tok.value === '=' ||
        tok.value === '!=' ||
        tok.value === '<>' ||
        tok.value === '<' ||
        tok.value === '<=' ||
        tok.value === '>' ||
        tok.value === '>=')
    ) {
      this.advance();
      const right = this.parseAdditive();
      return { kind: 'binary', op: tok.value, left, right };
    }

    return left;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (
      this.peek().type === 'OPERATOR' &&
      (this.peek().value === '+' || this.peek().value === '-' || this.peek().value === '||')
    ) {
      const op = this.advance().value;
      const right = this.parseMultiplicative();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    while (
      this.peek().type === 'STAR' ||
      (this.peek().type === 'OPERATOR' && (this.peek().value === '/' || this.peek().value === '%'))
    ) {
      const op = this.advance().value;
      const right = this.parseUnary();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.peek().type === 'OPERATOR' && this.peek().value === '-') {
      this.advance();
      return { kind: 'unary', op: '-', expr: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): Expr {
    const tok = this.peek();

    if (this.matchType('LPAREN')) {
      const expr = this.parseExpr();
      this.expectType('RPAREN', "')'");
      return expr;
    }

    if (this.matchKeyword('NULL')) return { kind: 'literal', value: null };
    if (this.matchKeyword('TRUE')) return { kind: 'literal', value: true };
    if (this.matchKeyword('FALSE')) return { kind: 'literal', value: false };

    if (tok.type === 'NUMBER') {
      this.advance();
      return { kind: 'literal', value: Number(tok.value) };
    }
    if (tok.type === 'STRING') {
      this.advance();
      return { kind: 'literal', value: tok.value };
    }

    if (tok.type === 'IDENT' || tok.type === 'KEYWORD') {
      this.advance();
      const name = tok.value;

      // Function call: name(args...)
      if (this.matchType('LPAREN')) {
        const distinct = this.matchKeyword('DISTINCT');
        const args: Expr[] = [];
        if (!this.matchType('RPAREN')) {
          do {
            if (this.matchType('STAR')) {
              args.push({ kind: 'star' });
            } else {
              args.push(this.parseExpr());
            }
          } while (this.matchType('COMMA'));
          this.expectType('RPAREN', "')'");
        }
        return { kind: 'call', name: name.toUpperCase(), args, distinct };
      }

      // Qualified column or table.*
      if (this.matchType('DOT')) {
        if (this.matchType('STAR')) {
          return { kind: 'star', table: name };
        }
        const colName = this.expectIdentifier();
        return { kind: 'column', table: name, column: colName };
      }

      return { kind: 'column', column: name };
    }

    throw new SqlSyntaxError(`Unexpected token '${tok.value || tok.type}' in expression`, tok.line, tok.col);
  }
}

export function parseSQL(sql: string): Statement[] {
  const tokens = tokenize(sql);
  const parser = new SqlParser(tokens);
  return parser.parseAll();
}
