export type TokenType =
  | 'KEYWORD'
  | 'IDENT'
  | 'NUMBER'
  | 'STRING'
  | 'OPERATOR'
  | 'LPAREN'
  | 'RPAREN'
  | 'COMMA'
  | 'SEMICOLON'
  | 'DOT'
  | 'STAR'
  | 'EOF';

export interface Token {
  type: TokenType;
  value: string;
  line: number;
  col: number;
}

const KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'INSERT',
  'INTO',
  'VALUES',
  'UPDATE',
  'SET',
  'DELETE',
  'CREATE',
  'DROP',
  'ALTER',
  'TABLE',
  'COLUMN',
  'ADD',
  'INDEX',
  'UNIQUE',
  'ON',
  'DATABASE',
  'DATABASES',
  'USE',
  'SHOW',
  'TABLES',
  'INDEXES',
  'DESCRIBE',
  'DESC',
  'ASC',
  'ORDER',
  'BY',
  'GROUP',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'DISTINCT',
  'AS',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'CROSS',
  'AND',
  'OR',
  'NOT',
  'IS',
  'NULL',
  'IN',
  'BETWEEN',
  'LIKE',
  'TRUE',
  'FALSE',
  'PRIMARY',
  'KEY',
  'AUTO_INCREMENT',
  'AUTOINCREMENT',
  'SERIAL',
  'DEFAULT',
  'REFERENCES',
  'FOREIGN',
  'CHECK',
  'IF',
  'EXISTS',
  'BEGIN',
  'TRANSACTION',
  'COMMIT',
  'ROLLBACK',
  'EXPLAIN',
  'INT',
  'INTEGER',
  'BIGINT',
  'FLOAT',
  'DOUBLE',
  'REAL',
  'TEXT',
  'VARCHAR',
  'CHAR',
  'BOOLEAN',
  'BOOL',
  'TIMESTAMP',
  'DATETIME',
]);

export class SqlSyntaxError extends Error {
  readonly line: number;
  readonly col: number;

  constructor(message: string, line: number, col: number) {
    super(`SQL syntax error at line ${line}, col ${col}: ${message}`);
    this.name = 'SqlSyntaxError';
    this.line = line;
    this.col = col;
  }
}

export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (n = 1): void => {
    for (let k = 0; k < n; k++) {
      if (input[i] === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < input.length) {
    const ch = input[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }

    // Line comment --
    if (ch === '-' && input[i + 1] === '-') {
      while (i < input.length && input[i] !== '\n') {
        advance();
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && input[i + 1] === '*') {
      const startLine = line;
      const startCol = col;
      advance(2);
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        advance();
      }
      if (i >= input.length) {
        throw new SqlSyntaxError('Unterminated block comment', startLine, startCol);
      }
      advance(2);
      continue;
    }

    const tokLine = line;
    const tokCol = col;

    // Single-quoted string literal
    if (ch === "'") {
      advance();
      let str = '';
      let closed = false;
      while (i < input.length) {
        if (input[i] === "'") {
          if (input[i + 1] === "'") {
            str += "'";
            advance(2);
            continue;
          }
          advance();
          closed = true;
          break;
        }
        if (input[i] === '\\' && i + 1 < input.length) {
          const next = input[i + 1];
          if (next === 'n') str += '\n';
          else if (next === 't') str += '\t';
          else str += next;
          advance(2);
          continue;
        }
        str += input[i];
        advance();
      }
      if (!closed) {
        throw new SqlSyntaxError('Unterminated string literal', tokLine, tokCol);
      }
      tokens.push({ type: 'STRING', value: str, line: tokLine, col: tokCol });
      continue;
    }

    // Quoted identifier "..." or `...`
    if (ch === '"' || ch === '`') {
      const quote = ch;
      advance();
      let ident = '';
      while (i < input.length && input[i] !== quote) {
        ident += input[i];
        advance();
      }
      if (i >= input.length) {
        throw new SqlSyntaxError('Unterminated quoted identifier', tokLine, tokCol);
      }
      advance();
      tokens.push({ type: 'IDENT', value: ident, line: tokLine, col: tokCol });
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      let num = '';
      while (i < input.length && input[i] >= '0' && input[i] <= '9') {
        num += input[i];
        advance();
      }
      if (input[i] === '.' && input[i + 1] >= '0' && input[i + 1] <= '9') {
        num += '.';
        advance();
        while (i < input.length && input[i] >= '0' && input[i] <= '9') {
          num += input[i];
          advance();
        }
      }
      tokens.push({ type: 'NUMBER', value: num, line: tokLine, col: tokCol });
      continue;
    }

    // Identifiers and keywords
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let word = '';
      while (
        i < input.length &&
        ((input[i] >= 'a' && input[i] <= 'z') ||
          (input[i] >= 'A' && input[i] <= 'Z') ||
          (input[i] >= '0' && input[i] <= '9') ||
          input[i] === '_')
      ) {
        word += input[i];
        advance();
      }
      const upper = word.toUpperCase();
      if (KEYWORDS.has(upper)) {
        tokens.push({ type: 'KEYWORD', value: upper, line: tokLine, col: tokCol });
      } else {
        tokens.push({ type: 'IDENT', value: word, line: tokLine, col: tokCol });
      }
      continue;
    }

    // Two-char operators
    const two = input.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '!=' || two === '<>' || two === '||') {
      tokens.push({ type: 'OPERATOR', value: two, line: tokLine, col: tokCol });
      advance(2);
      continue;
    }

    // Single-char punctuation / operators
    if (ch === '(') {
      tokens.push({ type: 'LPAREN', value: '(', line: tokLine, col: tokCol });
      advance();
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'RPAREN', value: ')', line: tokLine, col: tokCol });
      advance();
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'COMMA', value: ',', line: tokLine, col: tokCol });
      advance();
      continue;
    }
    if (ch === ';') {
      tokens.push({ type: 'SEMICOLON', value: ';', line: tokLine, col: tokCol });
      advance();
      continue;
    }
    if (ch === '.') {
      tokens.push({ type: 'DOT', value: '.', line: tokLine, col: tokCol });
      advance();
      continue;
    }
    if (ch === '*') {
      tokens.push({ type: 'STAR', value: '*', line: tokLine, col: tokCol });
      advance();
      continue;
    }
    if (
      ch === '=' ||
      ch === '<' ||
      ch === '>' ||
      ch === '+' ||
      ch === '-' ||
      ch === '/' ||
      ch === '%'
    ) {
      tokens.push({ type: 'OPERATOR', value: ch, line: tokLine, col: tokCol });
      advance();
      continue;
    }

    throw new SqlSyntaxError(`Unexpected character '${ch}'`, tokLine, tokCol);
  }

  tokens.push({ type: 'EOF', value: '', line, col });
  return tokens;
}
