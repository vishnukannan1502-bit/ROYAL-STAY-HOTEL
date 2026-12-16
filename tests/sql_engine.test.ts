import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseEngine } from '../src/engine.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('SQL Engine & Query Planner', () => {
  it('supports DDL, DML, constraints, foreign keys, joins, aggregates, and EXPLAIN', () => {
    const dir = makeTempDir('strata-sql-');
    const db = new DatabaseEngine(dir, 'testdb');

    db.execute(`
      CREATE TABLE departments (
        id SERIAL PRIMARY KEY,
        name TEXT UNIQUE NOT NULL
      );
      CREATE TABLE employees (
        id SERIAL PRIMARY KEY,
        dept_id INT NOT NULL REFERENCES departments(id),
        name TEXT NOT NULL,
        salary FLOAT NOT NULL,
        remote BOOLEAN DEFAULT FALSE
      );
      CREATE INDEX idx_emp_salary ON employees(salary);
    `);

    db.execute(`
      INSERT INTO departments (name) VALUES ('Engineering'), ('Design'), ('Sales');
      INSERT INTO employees (dept_id, name, salary, remote) VALUES
        (1, 'Alice', 160000, TRUE),
        (1, 'Bob', 145000, FALSE),
        (2, 'Clara', 120000, TRUE),
        (1, 'Dan', 175000, TRUE),
        (3, 'Eva', 95000, FALSE);
    `);

    // Foreign key enforcement
    assert.throws(
      () => db.execute(`INSERT INTO employees (dept_id, name, salary) VALUES (999, 'Ghost', 50000);`),
      /FOREIGN KEY constraint failed/
    );
    assert.throws(
      () => db.execute(`DELETE FROM departments WHERE id = 1;`),
      /FOREIGN KEY constraint failed/
    );

    // Unique constraint enforcement
    assert.throws(
      () => db.execute(`INSERT INTO departments (name) VALUES ('Engineering');`),
      /UNIQUE constraint failed/
    );

    // Index scan usage on WHERE id = 2 and salary BETWEEN
    const [pkRes] = db.execute(`SELECT name, salary FROM employees WHERE id = 2;`);
    assert.equal(pkRes.metrics.scanType, 'INDEX_SCAN');
    assert.equal(pkRes.rows.length, 1);
    assert.equal(pkRes.rows[0].name, 'Bob');

    const [rangeRes] = db.execute(`SELECT name, salary FROM employees WHERE salary BETWEEN 140000 AND 170000 ORDER BY salary ASC;`);
    assert.equal(rangeRes.metrics.scanType, 'INDEX_SCAN');
    assert.equal(rangeRes.metrics.indexUsed, 'idx_emp_salary');
    assert.deepEqual(
      rangeRes.rows.map((r) => r.name),
      ['Bob', 'Alice']
    );

    // EXPLAIN output
    const [explainRes] = db.execute(`EXPLAIN SELECT * FROM employees WHERE salary >= 150000;`);
    assert.equal(explainRes.type, 'EXPLAIN');
    assert.ok(explainRes.plan?.operator.includes('Filter') || explainRes.plan?.operator.includes('BPlusTreeIndexScan'));
    assert.equal(explainRes.metrics.indexUsed, 'idx_emp_salary');

    // INNER JOIN + GROUP BY + HAVING + ORDER BY
    const [joinAgg] = db.execute(`
      SELECT d.name AS department, COUNT(*) AS headcount, ROUND(AVG(e.salary), 0) AS avg_sal
      FROM employees e
      INNER JOIN departments d ON e.dept_id = d.id
      GROUP BY d.name
      HAVING COUNT(*) >= 1
      ORDER BY avg_sal DESC;
    `);
    assert.equal(joinAgg.rows.length, 3);
    assert.equal(joinAgg.rows[0].department, 'Engineering');
    assert.equal(joinAgg.rows[0].headcount, 3);
    assert.equal(joinAgg.rows[0].avg_sal, 160000);

    // LIKE, IN, IS NOT NULL, scalar functions, DISTINCT, LIMIT/OFFSET
    const [likeRes] = db.execute(`
      SELECT UPPER(name) AS upper_name
      FROM employees
      WHERE name LIKE 'A%' OR name IN ('Clara', 'Eva')
      ORDER BY name ASC
      LIMIT 2 OFFSET 1;
    `);
    assert.deepEqual(
      likeRes.rows.map((r) => r.upper_name),
      ['CLARA', 'EVA']
    );

    // ALTER TABLE ADD/DROP COLUMN
    db.execute(`ALTER TABLE departments ADD COLUMN budget FLOAT DEFAULT 100000;`);
    const [deptAfterAdd] = db.execute(`SELECT name, budget FROM departments WHERE id = 1;`);
    assert.equal(deptAfterAdd.rows[0].budget, 100000);

    db.execute(`ALTER TABLE departments DROP COLUMN budget;`);
    const [desc] = db.execute(`DESCRIBE departments;`);
    assert.equal(desc.rows.length, 2);

    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
