import type { ColumnDef, Row, Value } from '../types.ts';
import type { Expr } from './ast.ts';

export interface EvalContext {
  // Bare or qualified keys, e.g., { 'users.id': 1, 'u.id': 1, 'id': 1 }
  values: Record<string, Value>;
  // Optional precomputed aggregate results keyed by serialized expr or index
  aggregates?: Map<Expr, Value>;
}

export function isTruthy(val: Value): boolean {
  if (val === null || val === undefined || val === false || val === 0 || val === '') {
    return false;
  }
  return true;
}

export function compareValues(a: Value, b: Value): number {
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return a === b ? 0 : a ? 1 : -1;
  }
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export function likeMatch(text: string, pattern: string): boolean {
  // Convert SQL LIKE pattern (% and _) to case-insensitive or exact regex (case-sensitive by SQL standard, or case-insensitive option; standard SQL LIKE is case-sensitive in Postgres/SQLite)
  let regexStr = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '%') {
      regexStr += '.*';
    } else if (ch === '_') {
      regexStr += '.';
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 's').test(text);
}

export function containsAggregate(expr: Expr): boolean {
  switch (expr.kind) {
    case 'call':
      if (['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'].includes(expr.name.toUpperCase())) {
        return true;
      }
      return expr.args.some(containsAggregate);
    case 'unary':
      return containsAggregate(expr.expr);
    case 'binary':
      return containsAggregate(expr.left) || containsAggregate(expr.right);
    case 'is_null':
      return containsAggregate(expr.expr);
    case 'in':
      return containsAggregate(expr.expr) || expr.values.some(containsAggregate);
    case 'between':
      return (
        containsAggregate(expr.expr) ||
        containsAggregate(expr.low) ||
        containsAggregate(expr.high)
      );
    case 'like':
      return containsAggregate(expr.expr) || containsAggregate(expr.pattern);
    default:
      return false;
  }
}

export function formatExprName(expr: Expr): string {
  switch (expr.kind) {
    case 'literal':
      return String(expr.value);
    case 'column':
      return expr.table ? `${expr.table}.${expr.column}` : expr.column;
    case 'star':
      return expr.table ? `${expr.table}.*` : '*';
    case 'unary':
      return `${expr.op}${expr.op === 'NOT' ? ' ' : ''}${formatExprName(expr.expr)}`;
    case 'binary':
      return `${formatExprName(expr.left)} ${expr.op} ${formatExprName(expr.right)}`;
    case 'call':
      return `${expr.name}(${expr.distinct ? 'DISTINCT ' : ''}${expr.args
        .map(formatExprName)
        .join(', ')})`;
    case 'is_null':
      return `${formatExprName(expr.expr)} IS ${expr.not ? 'NOT ' : ''}NULL`;
    case 'in':
      return `${formatExprName(expr.expr)} ${expr.not ? 'NOT ' : ''}IN (...)`;
    case 'between':
      return `${formatExprName(expr.expr)} ${expr.not ? 'NOT ' : ''}BETWEEN ...`;
    case 'like':
      return `${formatExprName(expr.expr)} ${expr.not ? 'NOT ' : ''}LIKE ...`;
  }
}

export function resolveColumnValue(
  values: Record<string, Value>,
  table: string | undefined,
  column: string
): Value {
  if (table) {
    const qualified = `${table.toLowerCase()}.${column.toLowerCase()}`;
    if (qualified in values) {
      return values[qualified];
    }
    throw new Error(`Unknown column '${table}.${column}'`);
  }

  const lower = column.toLowerCase();
  if (lower in values) {
    return values[lower];
  }

  // Fallback: look for unique suffix .column
  const matches = Object.keys(values).filter((k) => k.endsWith(`.${lower}`));
  if (matches.length === 1) {
    return values[matches[0]];
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous column reference '${column}'`);
  }
  throw new Error(`Unknown column '${column}'`);
}

export function evaluateExpr(expr: Expr, ctx: EvalContext): Value {
  if (ctx.aggregates && ctx.aggregates.has(expr)) {
    return ctx.aggregates.get(expr)!;
  }

  switch (expr.kind) {
    case 'literal':
      return expr.value;
    case 'star':
      return '*';
    case 'column':
      return resolveColumnValue(ctx.values, expr.table, expr.column);
    case 'unary': {
      const v = evaluateExpr(expr.expr, ctx);
      if (expr.op === '-') {
        if (v === null) return null;
        return -Number(v);
      }
      return !isTruthy(v);
    }
    case 'is_null': {
      const v = evaluateExpr(expr.expr, ctx);
      const isNull = v === null || v === undefined;
      return expr.not ? !isNull : isNull;
    }
    case 'in': {
      const target = evaluateExpr(expr.expr, ctx);
      if (target === null) return false;
      const matched = expr.values.some((item) => {
        const val = evaluateExpr(item, ctx);
        return val !== null && compareValues(target, val) === 0;
      });
      return expr.not ? !matched : matched;
    }
    case 'between': {
      const val = evaluateExpr(expr.expr, ctx);
      const low = evaluateExpr(expr.low, ctx);
      const high = evaluateExpr(expr.high, ctx);
      if (val === null || low === null || high === null) return false;
      const inRange = compareValues(val, low) >= 0 && compareValues(val, high) <= 0;
      return expr.not ? !inRange : inRange;
    }
    case 'like': {
      const val = evaluateExpr(expr.expr, ctx);
      const pat = evaluateExpr(expr.pattern, ctx);
      if (val === null || pat === null) return false;
      const ok = likeMatch(String(val), String(pat));
      return expr.not ? !ok : ok;
    }
    case 'binary': {
      if (expr.op === 'AND') {
        const l = evaluateExpr(expr.left, ctx);
        if (!isTruthy(l)) return false;
        return isTruthy(evaluateExpr(expr.right, ctx));
      }
      if (expr.op === 'OR') {
        const l = evaluateExpr(expr.left, ctx);
        if (isTruthy(l)) return true;
        return isTruthy(evaluateExpr(expr.right, ctx));
      }

      const left = evaluateExpr(expr.left, ctx);
      const right = evaluateExpr(expr.right, ctx);

      if (expr.op === '||') {
        if (left === null || right === null) return null;
        return `${String(left)}${String(right)}`;
      }

      if (left === null || right === null) {
        return null;
      }

      switch (expr.op) {
        case '=':
          return compareValues(left, right) === 0;
        case '!=':
        case '<>':
          return compareValues(left, right) !== 0;
        case '<':
          return compareValues(left, right) < 0;
        case '<=':
          return compareValues(left, right) <= 0;
        case '>':
          return compareValues(left, right) > 0;
        case '>=':
          return compareValues(left, right) >= 0;
        case '+':
          return Number(left) + Number(right);
        case '-':
          return Number(left) - Number(right);
        case '*':
          return Number(left) * Number(right);
        case '/': {
          const denom = Number(right);
          if (denom === 0) throw new Error('Division by zero');
          return Number(left) / denom;
        }
        case '%': {
          const denom = Number(right);
          if (denom === 0) throw new Error('Modulo by zero');
          return Number(left) % denom;
        }
        default:
          throw new Error(`Unsupported binary operator '${expr.op}'`);
      }
    }
    case 'call':
      return evaluateScalarFunction(expr.name, expr.args, ctx);
  }
}

function evaluateScalarFunction(name: string, args: Expr[], ctx: EvalContext): Value {
  const upper = name.toUpperCase();
  if (upper === 'NOW' || upper === 'CURRENT_TIMESTAMP') {
    return new Date().toISOString();
  }
  const vals = args.map((a) => evaluateExpr(a, ctx));

  switch (upper) {
    case 'UPPER':
      return vals[0] === null ? null : String(vals[0]).toUpperCase();
    case 'LOWER':
      return vals[0] === null ? null : String(vals[0]).toLowerCase();
    case 'TRIM':
      return vals[0] === null ? null : String(vals[0]).trim();
    case 'LENGTH':
    case 'CHAR_LENGTH':
      return vals[0] === null ? null : String(vals[0]).length;
    case 'ABS':
      return vals[0] === null ? null : Math.abs(Number(vals[0]));
    case 'ROUND': {
      if (vals[0] === null) return null;
      const decimals = vals[1] !== undefined && vals[1] !== null ? Number(vals[1]) : 0;
      const factor = 10 ** decimals;
      return Math.round(Number(vals[0]) * factor) / factor;
    }
    case 'COALESCE': {
      for (const v of vals) {
        if (v !== null && v !== undefined) return v;
      }
      return null;
    }
    case 'CONCAT':
      return vals.filter((v) => v !== null).map(String).join('');
    case 'SUBSTR':
    case 'SUBSTRING': {
      if (vals[0] === null) return null;
      const s = String(vals[0]);
      const start = Math.max(0, Number(vals[1] ?? 1) - 1);
      const len = vals[2] !== undefined && vals[2] !== null ? Number(vals[2]) : undefined;
      return len !== undefined ? s.slice(start, start + len) : s.slice(start);
    }
    default:
      throw new Error(`Unknown function '${name}'`);
  }
}

export function evaluateAggregate(
  expr: Extract<Expr, { kind: 'call' }>,
  groupContexts: EvalContext[]
): Value {
  const fn = expr.name.toUpperCase();
  if (fn === 'COUNT') {
    if (expr.args.length === 1 && expr.args[0].kind === 'star') {
      return groupContexts.length;
    }
    const vals = groupContexts
      .map((ctx) => evaluateExpr(expr.args[0], ctx))
      .filter((v) => v !== null && v !== undefined);
    if (expr.distinct) {
      return new Set(vals.map((v) => `${typeof v}:${String(v)}`)).size;
    }
    return vals.length;
  }

  if (expr.args.length !== 1) {
    throw new Error(`${fn}() expects exactly 1 argument`);
  }

  const vals = groupContexts
    .map((ctx) => evaluateExpr(expr.args[0], ctx))
    .filter((v): v is Exclude<Value, null> => v !== null && v !== undefined);

  if (vals.length === 0) return null;

  switch (fn) {
    case 'SUM':
      return vals.reduce((acc, v) => acc + Number(v), 0);
    case 'AVG':
      return vals.reduce((acc, v) => acc + Number(v), 0) / vals.length;
    case 'MIN': {
      let min = vals[0];
      for (let i = 1; i < vals.length; i++) {
        if (compareValues(vals[i], min) < 0) min = vals[i];
      }
      return min;
    }
    case 'MAX': {
      let max = vals[0];
      for (let i = 1; i < vals.length; i++) {
        if (compareValues(vals[i], max) > 0) max = vals[i];
      }
      return max;
    }
    default:
      throw new Error(`Unknown aggregate function '${fn}'`);
  }
}

export function coerceValueForColumn(val: Value, col: ColumnDef): Value {
  if (val === null || val === undefined) {
    if (!col.nullable) {
      throw new Error(`NOT NULL constraint failed: column '${col.name}' cannot be NULL`);
    }
    return null;
  }

  switch (col.type) {
    case 'INT': {
      if (typeof val === 'boolean') return val ? 1 : 0;
      const n = Number(val);
      if (!Number.isFinite(n)) {
        throw new Error(`Invalid INT value '${String(val)}' for column '${col.name}'`);
      }
      return Math.trunc(n);
    }
    case 'FLOAT': {
      const n = Number(val);
      if (!Number.isFinite(n)) {
        throw new Error(`Invalid FLOAT value '${String(val)}' for column '${col.name}'`);
      }
      return n;
    }
    case 'BOOLEAN': {
      if (typeof val === 'boolean') return val;
      if (typeof val === 'number') return val !== 0;
      const s = String(val).toLowerCase();
      if (s === 'true' || s === '1') return true;
      if (s === 'false' || s === '0') return false;
      throw new Error(`Invalid BOOLEAN value '${String(val)}' for column '${col.name}'`);
    }
    case 'TEXT':
    case 'TIMESTAMP':
      return String(val);
  }
}

export function buildRowContext(tableName: string, alias: string | undefined, row: Row): EvalContext {
  const values: Record<string, Value> = {};
  const tLower = tableName.toLowerCase();
  const aLower = alias?.toLowerCase();

  for (const [k, v] of Object.entries(row)) {
    const kLower = k.toLowerCase();
    values[kLower] = v;
    values[`${tLower}.${kLower}`] = v;
    if (aLower) {
      values[`${aLower}.${kLower}`] = v;
    }
  }
  return { values };
}
