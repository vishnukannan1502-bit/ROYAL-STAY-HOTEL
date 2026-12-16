import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseEngine } from './engine.ts';
import { seedSampleDataset } from './seed.ts';
import { SqlSyntaxError } from './sql/lexer.ts';

const PUBLIC_DIR = path.resolve(import.meta.dirname, '..', 'public');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function createDbServer(engine: DatabaseEngine): http.Server {
  return http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && urlPath === '/api/schema') {
        sendJson(res, 200, {
          ok: true,
          schema: engine.getSchemaInfo(),
          stats: engine.getStats(),
        });
        return;
      }

      if (method === 'GET' && urlPath === '/api/metrics') {
        sendJson(res, 200, {
          ok: true,
          stats: engine.getStats(),
        });
        return;
      }

      if (method === 'POST' && urlPath === '/api/query') {
        const body = await readJsonBody(req);
        const sql = typeof body.sql === 'string' ? body.sql : '';
        if (!sql.trim()) {
          sendJson(res, 400, {
            ok: false,
            error: 'SQL query cannot be empty',
            schema: engine.getSchemaInfo(),
            stats: engine.getStats(),
          });
          return;
        }
        try {
          const results = engine.execute(sql);
          sendJson(res, 200, {
            ok: true,
            results,
            schema: engine.getSchemaInfo(),
            stats: engine.getStats(),
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const extra =
            err instanceof SqlSyntaxError ? { line: err.line, col: err.col } : {};
          sendJson(res, 400, {
            ok: false,
            error: message,
            ...extra,
            schema: engine.getSchemaInfo(),
            stats: engine.getStats(),
          });
        }
        return;
      }

      if (method === 'POST' && urlPath === '/api/seed') {
        const out = seedSampleDataset(engine);
        sendJson(res, 200, {
          ok: true,
          ...out,
          schema: engine.getSchemaInfo(),
          stats: engine.getStats(),
        });
        return;
      }

      if (method === 'POST' && urlPath === '/api/tx') {
        const body = await readJsonBody(req);
        const action = String(body.action ?? '').toUpperCase();
        if (!['BEGIN', 'COMMIT', 'ROLLBACK'].includes(action)) {
          sendJson(res, 400, { ok: false, error: `Invalid transaction action '${action}'` });
          return;
        }
        const results = engine.execute(`${action};`);
        sendJson(res, 200, {
          ok: true,
          results,
          schema: engine.getSchemaInfo(),
          stats: engine.getStats(),
        });
        return;
      }

      // Static files from public/
      if (method === 'GET') {
        const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
        const safePath = path.normalize(path.join(PUBLIC_DIR, rel));
        if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const ext = path.extname(safePath);
        const mime = MIME_TYPES[ext] ?? 'application/octet-stream';
        const content = fs.readFileSync(safePath);
        res.writeHead(200, { 'Content-Type': mime });
        res.end(content);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Route not found' });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4200);
  const dataDir = process.env.STRATA_DATA_DIR || undefined;
  const dbName = process.env.STRATA_DB || 'default';
  const engine = new DatabaseEngine(dataDir, dbName);

  // Auto-seed sample dataset on first launch if database has no tables yet
  if (engine.getSchemaInfo().tables.length === 0) {
    seedSampleDataset(engine);
  }

  const server = createDbServer(engine);
  server.listen(port, '127.0.0.1', () => {
    console.log(`StrataDB Studio listening at http://127.0.0.1:${port}`);
    console.log(`Data directory: ${engine.getStats().dataDir}`);
  });

  const shutdown = (): void => {
    server.close(() => {
      engine.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
