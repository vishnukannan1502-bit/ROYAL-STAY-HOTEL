import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { DatabaseEngine } from './engine.ts';
import { seedSampleDataset } from './seed.ts';
import type { QueryResult, Row } from './types.ts';

function formatCell(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return String(val);
}

export function renderAsciiTable(columns: string[], rows: Row[]): string {
  if (columns.length === 0) return '';
  const widths = columns.map((c) => c.length);
  const formattedRows = rows.map((row) =>
    columns.map((col, idx) => {
      const s = formatCell(row[col]);
      if (s.length > widths[idx]) widths[idx] = Math.min(48, s.length);
      return s.length > 48 ? `${s.slice(0, 45)}...` : s;
    })
  );

  const sep = `+${widths.map((w) => '-'.repeat(w + 2)).join('+')}+`;
  const header = `|${columns.map((c, i) => ` ${c.padEnd(widths[i])} `).join('|')}|`;
  const lines = [sep, header, sep];
  for (const r of formattedRows) {
    lines.push(`|${r.map((cell, i) => ` ${cell.padEnd(widths[i])} `).join('|')}|`);
  }
  lines.push(sep);
  return lines.join('\n');
}

function printResult(res: QueryResult): void {
  if (res.columns.length > 0 && res.rows.length > 0) {
    console.log(renderAsciiTable(res.columns, res.rows));
  } else if (res.columns.length > 0) {
    console.log(renderAsciiTable(res.columns, []));
  }
  const idxNote = res.metrics.indexUsed ? ` | index=${res.metrics.indexUsed}` : '';
  console.log(
    `=> ${res.message} (${res.metrics.durationMs}ms | ${res.metrics.scanType}${idxNote} | cache=${res.metrics.cacheHits}H/${res.metrics.cacheMisses}M)`
  );
}

function printHelp(): void {
  console.log(`
StrataDB Interactive SQL REPL
Dot-commands:
  .tables           List all tables
  .indexes          List all B+Tree indexes
  .schema <table>   Show columns and constraints for a table
  .databases        List available databases
  .stats            Show buffer pool, page, and WAL metrics
  .seed             Seed sample e-commerce dataset
  .help             Show this help message
  .exit             Flush & exit

SQL Examples:
  CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT NOT NULL);
  INSERT INTO users (name) VALUES ('Alice'), ('Bob');
  SELECT * FROM users WHERE id = 1;
  EXPLAIN SELECT * FROM users WHERE id = 1;
  BEGIN; DELETE FROM users; ROLLBACK;
`);
}

function startRepl(): void {
  const dataDir = process.env.STRATA_DATA_DIR || undefined;
  const dbName = process.env.STRATA_DB || 'default';
  const engine = new DatabaseEngine(dataDir, dbName);

  console.log(`StrataDB v1.0.0 — Custom Relational DBMS (db: ${engine.getCurrentDatabase()})`);
  console.log(`Type SQL statements ending with ';' or '.help' for commands.\n`);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `strata(${engine.getCurrentDatabase()})> `,
  });

  let buffer = '';

  const updatePrompt = (): void => {
    const txTag = engine.getStats().inTransaction ? '*tx' : '';
    const db = engine.getCurrentDatabase();
    rl.setPrompt(buffer.length > 0 ? '      ...> ' : `strata(${db}${txTag})> `);
  };

  updatePrompt();
  rl.prompt();

  rl.on('line', (line) => {
    const trimmed = line.trim();

    if (buffer.length === 0 && trimmed.startsWith('.')) {
      const [cmd, arg] = trimmed.split(/\s+/, 2);
      try {
        switch (cmd.toLowerCase()) {
          case '.exit':
          case '.quit':
            engine.close();
            rl.close();
            return;
          case '.help':
            printHelp();
            break;
          case '.tables':
            engine.execute('SHOW TABLES;').forEach(printResult);
            break;
          case '.indexes':
            engine.execute('SHOW INDEXES;').forEach(printResult);
            break;
          case '.databases':
            engine.execute('SHOW DATABASES;').forEach(printResult);
            break;
          case '.schema':
            if (!arg) console.log('Usage: .schema <table_name>');
            else engine.execute(`DESCRIBE ${arg};`).forEach(printResult);
            break;
          case '.stats':
            console.log(JSON.stringify(engine.getStats(), null, 2));
            break;
          case '.seed': {
            const out = seedSampleDataset(engine);
            console.log(out.message);
            break;
          }
          default:
            console.log(`Unknown command '${cmd}'. Type .help for available commands.`);
        }
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
      updatePrompt();
      rl.prompt();
      return;
    }

    if (trimmed.length === 0 && buffer.length === 0) {
      updatePrompt();
      rl.prompt();
      return;
    }

    buffer += (buffer.length > 0 ? '\n' : '') + line;

    if (trimmed.endsWith(';')) {
      const sql = buffer;
      buffer = '';
      try {
        const results = engine.execute(sql);
        for (const res of results) {
          printResult(res);
        }
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    updatePrompt();
    rl.prompt();
  });

  rl.on('close', () => {
    try {
      engine.close();
    } catch {
      // already closed
    }
    process.exit(0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startRepl();
}
