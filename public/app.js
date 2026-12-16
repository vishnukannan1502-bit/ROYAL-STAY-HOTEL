const PRESETS = {
  join: `SELECT o.id AS order_id, c.name AS customer, c.tier, o.status, o.total, o.ordered_at
FROM orders o
INNER JOIN customers c ON o.customer_id = c.id
ORDER BY o.total DESC;`,
  agg: `SELECT c.tier, COUNT(*) AS order_count, SUM(o.total) AS total_revenue, ROUND(AVG(o.total), 2) AS avg_order
FROM orders o
INNER JOIN customers c ON o.customer_id = c.id
GROUP BY c.tier
ORDER BY total_revenue DESC;`,
  index: `SELECT id, sku, title, category, price, stock
FROM products
WHERE category = 'Storage';`,
  explain: `EXPLAIN SELECT id, sku, title, price
FROM products
WHERE category = 'Storage';`,
  range: `SELECT id, customer_id, status, total
FROM orders
WHERE total BETWEEN 500 AND 1800
ORDER BY total ASC;`,
  schema: `SHOW TABLES;
SHOW INDEXES;`,
};

const editor = document.getElementById('sql-editor');
const btnRun = document.getElementById('btn-run');
const btnClear = document.getElementById('btn-clear');
const btnSeed = document.getElementById('btn-seed');
const btnRefresh = document.getElementById('btn-refresh');
const btnBegin = document.getElementById('btn-begin');
const btnCommit = document.getElementById('btn-commit');
const btnRollback = document.getElementById('btn-rollback');
const historySelect = document.getElementById('history-select');

const tablesList = document.getElementById('tables-list');
const indexesList = document.getElementById('indexes-list');
const tableCount = document.getElementById('table-count');
const indexCount = document.getElementById('index-count');
const engineStats = document.getElementById('engine-stats');
const dbBadge = document.getElementById('db-badge');
const txBadge = document.getElementById('tx-badge');
const resultTabs = document.getElementById('result-tabs');
const execMetrics = document.getElementById('exec-metrics');
const resultsBody = document.getElementById('results-body');

let currentResults = [];
let activeResultIdx = 0;
const queryHistory = [];

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderSidebar(schema, stats) {
  dbBadge.textContent = `db: ${schema.database}`;
  tableCount.textContent = String(schema.tables.length);
  indexCount.textContent = String(schema.indexes.length);

  if (stats.inTransaction) {
    txBadge.textContent = `TX #${stats.activeTxId}`;
    txBadge.classList.add('active');
    btnBegin.disabled = true;
    btnCommit.disabled = false;
    btnRollback.disabled = false;
  } else {
    txBadge.textContent = 'AUTOCOMMIT';
    txBadge.classList.remove('active');
    btnBegin.disabled = false;
    btnCommit.disabled = true;
    btnRollback.disabled = true;
  }

  tablesList.innerHTML = '';
  for (const table of schema.tables) {
    const card = document.createElement('div');
    card.className = 'table-card';

    const head = document.createElement('div');
    head.className = 'table-card-head';
    head.innerHTML = `
      <span class="table-name">${escapeHtml(table.name)}</span>
      <span class="row-count">${table.rowCount} rows</span>
    `;
    head.addEventListener('click', () => {
      editor.value = `SELECT * FROM ${table.name} LIMIT 100;`;
      runQuery();
    });

    const cols = document.createElement('div');
    cols.className = 'col-list';
    for (const col of table.columns) {
      const badges = [];
      if (col.primaryKey) badges.push('<span class="badge badge-pk">PK</span>');
      if (col.unique && !col.primaryKey) badges.push('<span class="badge badge-uq">UQ</span>');
      if (col.references) badges.push(`<span class="badge badge-fk">FK→${escapeHtml(col.references.table)}</span>`);
      badges.push(`<span class="badge">${escapeHtml(col.type)}</span>`);

      const item = document.createElement('div');
      item.className = 'col-item';
      item.innerHTML = `
        <span>${escapeHtml(col.name)}</span>
        <span class="col-badges">${badges.join('')}</span>
      `;
      cols.appendChild(item);
    }

    card.appendChild(head);
    card.appendChild(cols);
    tablesList.appendChild(card);
  }

  indexesList.innerHTML = '';
  for (const idx of schema.indexes) {
    const card = document.createElement('div');
    card.className = 'index-card';
    card.innerHTML = `
      <div class="index-title">
        <span>${escapeHtml(idx.name)}</span>
        ${idx.unique ? '<span class="badge badge-uq">UNIQUE</span>' : '<span class="badge">B+TREE</span>'}
      </div>
      <div class="index-sub">${escapeHtml(idx.tableName)}(${escapeHtml(idx.columnName)}) · h=${idx.stats.height} · keys=${idx.stats.distinctKeys}</div>
    `;
    indexesList.appendChild(card);
  }

  const hitPct = `${(stats.cacheHitRatio * 100).toFixed(1)}%`;
  engineStats.innerHTML = `
    <div class="metric-item"><span class="metric-label">Pages</span><span class="metric-val">${stats.totalPages} × 4KB</span></div>
    <div class="metric-item"><span class="metric-label">DB Disk</span><span class="metric-val">${formatBytes(stats.diskBytes)}</span></div>
    <div class="metric-item"><span class="metric-label">Buffer Pool</span><span class="metric-val">${stats.bufferPoolSize}/${stats.bufferPoolCapacity}</span></div>
    <div class="metric-item"><span class="metric-label">Cache Hit</span><span class="metric-val">${hitPct}</span></div>
    <div class="metric-item"><span class="metric-label">WAL Size</span><span class="metric-val">${formatBytes(stats.walBytes)}</span></div>
    <div class="metric-item"><span class="metric-label">Total Rows</span><span class="metric-val">${stats.totalRows}</span></div>
  `;
}

function renderPlanTree(node) {
  const childrenHtml = (node.children || []).map(renderPlanTree).join('');
  return `
    <div class="plan-node">
      <span class="plan-op">${escapeHtml(node.operator)}</span>
      <span class="plan-detail">${escapeHtml(node.detail)}</span>
      <span class="plan-cost">[cost=${node.estimatedCost}]</span>
      ${childrenHtml}
    </div>
  `;
}

function formatCellHtml(val) {
  if (val === null || val === undefined) {
    return '<span class="val-null">NULL</span>';
  }
  if (typeof val === 'boolean') {
    return `<span class="${val ? 'val-bool-true' : 'val-bool-false'}">${val}</span>`;
  }
  if (typeof val === 'number') {
    return `<span class="val-num">${val}</span>`;
  }
  return escapeHtml(String(val));
}

function renderActiveResult() {
  resultTabs.innerHTML = '';
  execMetrics.innerHTML = '';

  if (currentResults.length === 0) {
    return;
  }

  currentResults.forEach((res, idx) => {
    const tab = document.createElement('button');
    tab.className = `tab-btn ${idx === activeResultIdx ? 'active' : ''}`;
    tab.textContent = `#${idx + 1} ${res.type} (${res.rows.length})`;
    tab.addEventListener('click', () => {
      activeResultIdx = idx;
      renderActiveResult();
    });
    resultTabs.appendChild(tab);
  });

  const res = currentResults[activeResultIdx];
  const m = res.metrics;
  const isIndex = m.scanType === 'INDEX_SCAN';
  execMetrics.innerHTML = `
    <span class="scan-pill ${isIndex ? 'index' : ''}">${escapeHtml(m.scanType)}${m.indexUsed ? `: ${escapeHtml(m.indexUsed)}` : ''}</span>
    <span>${m.durationMs} ms</span>
    <span>scanned: ${m.rowsScanned}</span>
    <span>returned: ${m.rowsReturned}</span>
    <span>pages R/W: ${m.pagesRead}/${m.pagesWritten}</span>
    <span>cache H/M: ${m.cacheHits}/${m.cacheMisses}</span>
  `;

  let html = `<div class="status-banner ok">${escapeHtml(res.message)}</div>`;
  if (res.plan) {
    html += `<div class="plan-tree">${renderPlanTree(res.plan)}</div>`;
  }

  if (res.columns.length > 0) {
    const head = res.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join('');
    const body =
      res.rows.length > 0
        ? res.rows
            .map(
              (r) =>
                `<tr>${res.columns.map((c) => `<td>${formatCellHtml(r[c])}</td>`).join('')}</tr>`
            )
            .join('')
        : `<tr><td colspan="${res.columns.length}" class="val-null">0 rows</td></tr>`;

    html += `<div class="data-table-wrap"><table class="data-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  }

  resultsBody.innerHTML = html;
}

function renderError(message) {
  resultTabs.innerHTML = '';
  execMetrics.innerHTML = '';
  resultsBody.innerHTML = `<div class="status-banner error">${escapeHtml(message)}</div>`;
}

function pushHistory(sql) {
  const trimmed = sql.trim();
  if (!trimmed) return;
  if (queryHistory[0] === trimmed) return;
  queryHistory.unshift(trimmed);
  if (queryHistory.length > 25) queryHistory.pop();

  historySelect.innerHTML = '<option value="">Query History...</option>';
  queryHistory.forEach((item, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = item.replace(/\s+/g, ' ').slice(0, 55);
    historySelect.appendChild(opt);
  });
}

async function fetchSchema() {
  const resp = await fetch('/api/schema');
  const data = await resp.json();
  if (data.ok) {
    renderSidebar(data.schema, data.stats);
  }
}

async function runQuery() {
  const sql = editor.value.trim();
  if (!sql) return;
  pushHistory(sql);

  btnRun.disabled = true;
  try {
    const resp = await fetch('/api/query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql }),
    });
    const data = await resp.json();
    if (data.schema && data.stats) {
      renderSidebar(data.schema, data.stats);
    }
    if (!data.ok) {
      renderError(data.error || 'Query execution failed');
      return;
    }
    currentResults = data.results || [];
    activeResultIdx = Math.max(0, currentResults.length - 1);
    renderActiveResult();
  } catch (err) {
    renderError(err.message || String(err));
  } finally {
    btnRun.disabled = false;
  }
}

async function runTxAction(action) {
  const resp = await fetch('/api/tx', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  const data = await resp.json();
  if (data.schema && data.stats) {
    renderSidebar(data.schema, data.stats);
  }
  if (!data.ok) {
    renderError(data.error || 'Transaction failed');
    return;
  }
  currentResults = data.results || [];
  activeResultIdx = 0;
  renderActiveResult();
}

btnRun.addEventListener('click', runQuery);
btnClear.addEventListener('click', () => {
  editor.value = '';
  editor.focus();
});
btnRefresh.addEventListener('click', fetchSchema);
btnSeed.addEventListener('click', async () => {
  const resp = await fetch('/api/seed', { method: 'POST' });
  const data = await resp.json();
  if (data.schema && data.stats) {
    renderSidebar(data.schema, data.stats);
  }
  resultsBody.innerHTML = `<div class="status-banner ok">${escapeHtml(data.message)}</div>`;
});

btnBegin.addEventListener('click', () => runTxAction('BEGIN'));
btnCommit.addEventListener('click', () => runTxAction('COMMIT'));
btnRollback.addEventListener('click', () => runTxAction('ROLLBACK'));

historySelect.addEventListener('change', () => {
  const idx = historySelect.value;
  if (idx !== '' && queryHistory[Number(idx)]) {
    editor.value = queryHistory[Number(idx)];
  }
});

document.querySelectorAll('.chip[data-preset]').forEach((chip) => {
  chip.addEventListener('click', () => {
    const key = chip.getAttribute('data-preset');
    if (key && PRESETS[key]) {
      editor.value = PRESETS[key];
      runQuery();
    }
  });
});

editor.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    runQuery();
  }
});

// Initialize Studio
editor.value = PRESETS.join;
fetchSchema().then(runQuery);
