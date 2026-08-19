const express = require('express');
const cors = require('cors');
const path = require('path');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 8080;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// --- Diagnostic Logging Buffer ---
const debugLogs = [];
function logDebug(category, message, extra = null) {
  const entry = {
    timestamp: new Date().toISOString(),
    category,
    message,
    extra
  };
  debugLogs.unshift(entry);
  if (debugLogs.length > 200) debugLogs.pop();
  console.log(`[${entry.timestamp}] [${category}] ${message}`, extra ? JSON.stringify(extra) : '');
}

// --- Environment Variables Diagnostic Snapshot ---
function getSanitizedEnv() {
  const sensitiveKeys = ['PASSWORD', 'PASS', 'SECRET', 'KEY', 'TOKEN'];
  const envMap = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('npm_') || k.startsWith('LESS') || k.startsWith('COLOR')) continue;
    const isSensitive = sensitiveKeys.some(s => k.toUpperCase().includes(s));
    if (isSensitive && v) {
      envMap[k] = v.length > 6 ? `${v.substring(0, 3)}...${v.substring(v.length - 3)}` : '******';
    } else {
      envMap[k] = v;
    }
  }
  return envMap;
}

// --- PostgreSQL Database Pool Setup ---
function getDbConfig() {
  const hasUrl = !!process.env.DATABASE_URL;
  logDebug('DB-CONFIG', 'Parsing database connection configuration', {
    hasDatabaseUrl: hasUrl,
    pghost: process.env.PGHOST || null,
    pgport: process.env.PGPORT || null,
    pguser: process.env.PGUSER || null,
    pgdatabase: process.env.PGDATABASE || null,
    db_host: process.env.DB_HOST || null,
    db_port: process.env.DB_PORT || null,
    db_user: process.env.DB_USER || null,
    db_name: process.env.DB_NAME || null
  });

  if (hasUrl) {
    return {
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : false
    };
  }

  return {
    host: process.env.PGHOST || process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.PGPORT || process.env.DB_PORT || '5432'),
    user: process.env.PGUSER || process.env.DB_USER || 'postgres',
    password: process.env.PGPASSWORD || process.env.DB_PASS || process.env.DB_PASSWORD || 'postgres',
    database: process.env.PGDATABASE || process.env.DB_NAME || process.env.POSTGRES_DB || 'postgres',
    ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 5000
  };
}

const pool = new Pool(getDbConfig());

pool.on('error', (err) => {
  logDebug('POOL-ERROR', `Unexpected PostgreSQL pool error: ${err.message}`, { stack: err.stack });
});

pool.on('connect', () => {
  logDebug('POOL-CLIENT', 'New client acquired and connected to PostgreSQL server');
});

let isDbConnected = false;
let lastDbError = null;
let connectionAttempts = 0;

// --- Initialize Database Schema with Robust Retry Loop ---
async function initSchema() {
  const maxRetries = 15;
  let delayMs = 1000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    connectionAttempts++;
    logDebug('DB-INIT', `Attempting database connection and schema initialization (attempt ${attempt}/${maxRetries})...`);
    let client;

    try {
      client = await pool.connect();
      isDbConnected = true;
      lastDbError = null;
      logDebug('DB-INIT', 'PostgreSQL connection established successfully! Running schema migrations...');

      // 1. Create departments table with Check Constraint (CK)
      await client.query(`
        CREATE TABLE IF NOT EXISTS departments (
          id SERIAL PRIMARY KEY,
          name VARCHAR(100) NOT NULL UNIQUE,
          budget NUMERIC(12,2) NOT NULL DEFAULT 10000.00 CHECK (budget >= 0),
          status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'planning')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);

      // 2. Create employees table with Foreign Key (FK) and Check Constraints (CK)
      await client.query(`
        CREATE TABLE IF NOT EXISTS employees (
          id SERIAL PRIMARY KEY,
          department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
          first_name VARCHAR(100) NOT NULL,
          last_name VARCHAR(100) NOT NULL,
          email VARCHAR(255) NOT NULL UNIQUE,
          salary NUMERIC(10,2) NOT NULL CHECK (salary >= 1000.00),
          rating NUMERIC(2,1) NOT NULL DEFAULT 4.0 CHECK (rating >= 1.0 AND rating <= 5.0),
          hire_date DATE NOT NULL DEFAULT CURRENT_DATE
        );
      `);

      // 3. Create projects table with Foreign Key (FK) and Check Constraints (CK)
      await client.query(`
        CREATE TABLE IF NOT EXISTS projects (
          id SERIAL PRIMARY KEY,
          title VARCHAR(200) NOT NULL,
          department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
          priority VARCHAR(20) NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
          progress_percent INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent >= 0 AND progress_percent <= 100),
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);

      // 4. Create project_assignments table with Compound Foreign Keys (FK) and Check Constraint (CK)
      await client.query(`
        CREATE TABLE IF NOT EXISTS project_assignments (
          id SERIAL PRIMARY KEY,
          project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
          role VARCHAR(50) NOT NULL DEFAULT 'contributor' CHECK (role IN ('lead', 'contributor', 'reviewer', 'observer')),
          allocated_hours_per_week NUMERIC(4,1) NOT NULL DEFAULT 20.0 CHECK (allocated_hours_per_week > 0 AND allocated_hours_per_week <= 80),
          assigned_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(project_id, employee_id)
        );
      `);

      // 5. Seed initial demo data if empty
      const deptCountRes = await client.query('SELECT COUNT(*) FROM departments');
      if (parseInt(deptCountRes.rows[0].count) === 0) {
        logDebug('DB-SEED', 'Seeding initial demo departments, employees, and projects...');
        
        const deptRes = await client.query(`
          INSERT INTO departments (name, budget, status) VALUES
            ('Cloud Infrastructure', 250000.00, 'active'),
            ('Product Engineering', 500000.00, 'active'),
            ('Security & Reliability', 150000.00, 'active')
          RETURNING id, name;
        `);

        const cloudId = deptRes.rows[0].id;
        const engId = deptRes.rows[1].id;
        const secId = deptRes.rows[2].id;

        const empRes = await client.query(`
          INSERT INTO employees (department_id, first_name, last_name, email, salary, rating) VALUES
            ($1, 'Alex', 'Rivera', 'alex.rivera@klouds.test', 125000.00, 4.8),
            ($1, 'Sam', 'Chen', 'sam.chen@klouds.test', 110000.00, 4.5),
            ($2, 'Elena', 'Rostova', 'elena.r@klouds.test', 135000.00, 4.9),
            ($3, 'Marcus', 'Vance', 'marcus.v@klouds.test', 140000.00, 4.7)
          RETURNING id, first_name, last_name;
        `, [cloudId, engId, secId]);

        const projRes = await client.query(`
          INSERT INTO projects (title, department_id, priority, progress_percent) VALUES
            ('Edge Mesh Proxy Router', $1, 'critical', 65),
            ('Dynamic Blueprint Orchestrator', $2, 'high', 80),
            ('Zero-Trust Key Encryptor', $3, 'critical', 45)
          RETURNING id;
        `, [cloudId, engId, secId]);

        await client.query(`
          INSERT INTO project_assignments (project_id, employee_id, role, allocated_hours_per_week) VALUES
            ($1, $2, 'lead', 35.0),
            ($1, $3, 'contributor', 20.0),
            ($4, $5, 'lead', 40.0),
            ($6, $7, 'reviewer', 15.0)
        `, [
          projRes.rows[0].id, empRes.rows[0].id,
          projRes.rows[0].id, empRes.rows[1].id,
          projRes.rows[1].id, empRes.rows[2].id,
          projRes.rows[2].id, empRes.rows[3].id
        ]);

        logDebug('DB-SEED', 'Seed data successfully populated!');
      }

      logDebug('DB-INIT', 'Schema initialization complete with all tables, PKs, FKs, and CKs!');
      return;
    } catch (err) {
      isDbConnected = false;
      lastDbError = err.message;
      logDebug('DB-INIT-RETRY', `Database initialization error (attempt ${attempt}): ${err.message}. Retrying in ${delayMs}ms...`);
      await new Promise(r => setTimeout(r, delayMs));
      delayMs = Math.min(delayMs * 1.5, 5000);
    } finally {
      if (client) client.release();
    }
  }
}

// --- API Endpoints ---

// 1. Connection Health & Status
app.get('/api/status', async (req, res) => {
  const start = Date.now();
  let latencyMs = 0;
  let serverVersion = 'Unknown';
  let tableCount = 0;

  try {
    const qRes = await pool.query('SELECT version(), current_database(), current_user');
    latencyMs = Date.now() - start;
    serverVersion = qRes.rows[0].version;
    isDbConnected = true;
    lastDbError = null;

    const countRes = await pool.query(`
      SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `);
    tableCount = parseInt(countRes.rows[0].count);

    res.json({
      connected: true,
      latencyMs,
      database: qRes.rows[0].current_database,
      user: qRes.rows[0].current_user,
      version: serverVersion,
      tableCount,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    isDbConnected = false;
    lastDbError = err.message;
    res.status(500).json({
      connected: false,
      error: err.message,
      timestamp: new Date().toISOString()
    });
  }
});

// 2. Full Schema Inspection (Columns, PKs, FKs, CKs)
app.get('/api/schema', async (req, res) => {
  try {
    const colsQuery = `
      SELECT 
        c.table_name,
        c.column_name,
        c.data_type,
        c.is_nullable,
        COALESCE(c.column_default, '') as column_default,
        CASE WHEN tc.constraint_type = 'PRIMARY KEY' THEN true ELSE false END as is_primary
      FROM information_schema.columns c
      LEFT JOIN information_schema.key_column_usage kcu 
        ON c.table_name = kcu.table_name AND c.column_name = kcu.column_name AND c.table_schema = kcu.table_schema
      LEFT JOIN information_schema.table_constraints tc 
        ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema AND tc.constraint_type = 'PRIMARY KEY'
      WHERE c.table_schema = 'public'
      ORDER BY c.table_name, c.ordinal_position;
    `;
    const colsRes = await pool.query(colsQuery);

    const fksQuery = `
      SELECT
        tc.table_name AS from_table,
        kcu.column_name AS from_column,
        ccu.table_name AS to_table,
        ccu.column_name AS to_column,
        tc.constraint_name
      FROM information_schema.table_constraints AS tc
      JOIN information_schema.key_column_usage AS kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage AS ccu
        ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public';
    `;
    const fksRes = await pool.query(fksQuery);

    const cksQuery = `
      SELECT
        tc.table_name,
        tc.constraint_name,
        cc.check_clause
      FROM information_schema.table_constraints tc
      JOIN information_schema.check_constraints cc
        ON tc.constraint_name = cc.constraint_name AND tc.constraint_schema = cc.constraint_schema
      WHERE tc.table_schema = 'public' AND tc.constraint_type = 'CHECK'
        AND cc.check_clause NOT LIKE '%IS NOT NULL%';
    `;
    const cksRes = await pool.query(cksQuery);

    const tablesMap = {};
    for (const row of colsRes.rows) {
      if (!tablesMap[row.table_name]) {
        tablesMap[row.table_name] = {
          name: row.table_name,
          columns: [],
          foreignKeys: [],
          checkConstraints: []
        };
      }
      tablesMap[row.table_name].columns.push({
        name: row.column_name,
        type: row.data_type,
        isPrimary: row.is_primary,
        nullable: row.is_nullable === 'YES',
        defaultValue: row.column_default
      });
    }

    for (const fk of fksRes.rows) {
      if (tablesMap[fk.from_table]) {
        tablesMap[fk.from_table].foreignKeys.push({
          fromColumn: fk.from_column,
          toTable: fk.to_table,
          toColumn: fk.to_column,
          constraintName: fk.constraint_name
        });
      }
    }

    for (const ck of cksRes.rows) {
      if (tablesMap[ck.table_name]) {
        tablesMap[ck.table_name].checkConstraints.push({
          constraintName: ck.constraint_name,
          clause: ck.check_clause
        });
      }
    }

    res.json({
      tables: Object.values(tablesMap),
      totalTables: Object.keys(tablesMap).length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Get Table Rows
app.get('/api/tables/:table/rows', async (req, res) => {
  const tableName = req.params.table.replace(/[^a-zA-Z0-9_]/g, '');
  const limit = parseInt(req.query.limit || '50');
  const offset = parseInt(req.query.offset || '0');

  try {
    const dataRes = await pool.query(`SELECT * FROM "${tableName}" LIMIT $1 OFFSET $2`, [limit, offset]);
    const countRes = await pool.query(`SELECT COUNT(*) FROM "${tableName}"`);
    res.json({
      table: tableName,
      rows: dataRes.rows,
      totalRows: parseInt(countRes.rows[0].count),
      limit,
      offset
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Create New Table Dynamically
app.post('/api/tables', async (req, res) => {
  const { tableName, columns } = req.body;
  if (!tableName || !Array.isArray(columns) || columns.length === 0) {
    return res.status(400).json({ error: 'tableName and array of columns are required' });
  }

  const cleanTableName = tableName.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const colDefs = [];

  for (const col of columns) {
    const colName = col.name.trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
    let def = `"${colName}" ${col.type}`;

    if (col.isPrimary) {
      def += ' PRIMARY KEY';
    }
    if (col.notNull && !col.isPrimary) {
      def += ' NOT NULL';
    }
    if (col.defaultValue) {
      def += ` DEFAULT ${col.defaultValue}`;
    }
    if (col.foreignKey && col.foreignKey.table && col.foreignKey.column) {
      const targetTable = col.foreignKey.table.replace(/[^a-zA-Z0-9_]/g, '');
      const targetCol = col.foreignKey.column.replace(/[^a-zA-Z0-9_]/g, '');
      def += ` REFERENCES "${targetTable}"("${targetCol}") ON DELETE CASCADE`;
    }
    if (col.checkClause) {
      def += ` CHECK (${col.checkClause})`;
    }
    colDefs.push(def);
  }

  const createSQL = `CREATE TABLE "${cleanTableName}" (\n  ${colDefs.join(',\n  ')}\n);`;
  logDebug('DYNAMIC-TABLE', `Executing CREATE TABLE for "${cleanTableName}"`, { sql: createSQL });

  try {
    await pool.query(createSQL);
    res.status(201).json({
      success: true,
      message: `Table "${cleanTableName}" created successfully!`,
      sql: createSQL
    });
  } catch (err) {
    logDebug('DYNAMIC-TABLE-ERR', `Failed to create table "${cleanTableName}": ${err.message}`);
    res.status(400).json({ error: err.message, sql: createSQL });
  }
});

// 5. Insert Row into Table
app.post('/api/tables/:table/rows', async (req, res) => {
  const tableName = req.params.table.replace(/[^a-zA-Z0-9_]/g, '');
  const rowData = req.body;

  if (!rowData || typeof rowData !== 'object' || Object.keys(rowData).length === 0) {
    return res.status(400).json({ error: 'Row data object is required' });
  }

  const keys = Object.keys(rowData).map(k => k.replace(/[^a-zA-Z0-9_]/g, ''));
  const values = Object.values(rowData);
  const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');

  const insertSQL = `INSERT INTO "${tableName}" (${keys.map(k => `"${k}"`).join(', ')}) VALUES (${placeholders}) RETURNING *;`;

  try {
    const result = await pool.query(insertSQL, values);
    logDebug('INSERT-ROW', `Inserted row into "${tableName}"`, { id: result.rows[0]?.id });
    res.status(201).json({
      success: true,
      insertedRow: result.rows[0]
    });
  } catch (err) {
    logDebug('INSERT-ROW-ERR', `Failed to insert row into "${tableName}": ${err.message}`);
    res.status(400).json({ error: err.message });
  }
});

// 6. Execute Arbitrary SQL Query
app.post('/api/query', async (req, res) => {
  const { query } = req.body;
  if (!query) {
    return res.status(400).json({ error: 'query string is required' });
  }

  const start = Date.now();
  try {
    const result = await pool.query(query);
    const durationMs = Date.now() - start;
    logDebug('SQL-QUERY', `Query executed in ${durationMs}ms`, { query: query.substring(0, 100), rowCount: result.rowCount });
    res.json({
      command: result.command,
      rowCount: result.rowCount,
      rows: result.rows || [],
      fields: (result.fields || []).map(f => f.name),
      durationMs
    });
  } catch (err) {
    logDebug('SQL-QUERY-ERR', `Query failed: ${err.message}`, { query });
    res.status(400).json({
      error: err.message,
      durationMs: Date.now() - start
    });
  }
});

// 7. Diagnostics & Debug Panel Endpoint
app.get('/api/debug', (req, res) => {
  res.json({
    status: {
      connected: isDbConnected,
      lastError: lastDbError,
      connectionAttempts
    },
    env: getSanitizedEnv(),
    logs: debugLogs
  });
});

// Serve frontend for all other routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start Server and Initialize DB
app.listen(PORT, () => {
  logDebug('SERVER-START', `DbTestApp server listening on port ${PORT}`);
  initSchema();
});
