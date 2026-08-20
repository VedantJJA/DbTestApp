const express = require('express');
const cors = require('cors');
const path = require('path');
const dns = require('dns');
const net = require('net');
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
  if (debugLogs.length > 300) debugLogs.pop();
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

// --- Parse and Inspect DATABASE_URL ---
function inspectDatabaseUrl(rawUrl) {
  if (!rawUrl) {
    return {
      hasUrl: false,
      sanitizedUrl: null,
      error: 'DATABASE_URL environment variable is not defined'
    };
  }

  let cleaned = rawUrl.trim();
  // Handle accidental double URI injection (e.g. postgresql://...@postgresql://...)
  const lastIndex = cleaned.lastIndexOf('postgresql://');
  if (lastIndex > 0) {
    cleaned = cleaned.substring(lastIndex);
  }
  const lastPgIndex = cleaned.lastIndexOf('postgres://');
  if (lastPgIndex > 0) {
    cleaned = cleaned.substring(lastPgIndex);
  }

  try {
    const parsed = new URL(cleaned);
    const sanitized = new URL(cleaned);
    if (sanitized.password) {
      sanitized.password = '******';
    }

    return {
      hasUrl: true,
      cleanedUrl: cleaned,
      rawUrlSanitized: sanitized.toString(),
      protocol: parsed.protocol,
      username: parsed.username ? decodeURIComponent(parsed.username) : 'postgres',
      rawPassword: parsed.password ? decodeURIComponent(parsed.password) : '',
      hostname: parsed.hostname,
      port: parsed.port || '5432',
      pathname: parsed.pathname,
      database: parsed.pathname ? decodeURIComponent(parsed.pathname.replace(/^\//, '')) : 'postgres',
      searchParams: Object.fromEntries(parsed.searchParams.entries()),
      sslmode: parsed.searchParams.get('sslmode') || 'disable'
    };
  } catch (err) {
    return {
      hasUrl: true,
      rawUrlSanitized: '[INVALID_URL_FORMAT]',
      error: `Failed to parse DATABASE_URL: ${err.message}`
    };
  }
}

// --- Asynchronous DNS & Network Reachability Probe ---
async function probeNetworkHost(hostname, port) {
  return new Promise((resolve) => {
    const targetPort = parseInt(port, 10) || 5432;
    
    // 1. DNS Resolution Probe
    dns.lookup(hostname, (dnsErr, address, family) => {
      if (dnsErr) {
        logDebug('DNS-LOOKUP-FAILED', `DNS resolution failed for host "${hostname}": ${dnsErr.message}`, {
          code: dnsErr.code,
          hint: hostname.startsWith('paas-db-') 
            ? 'This is a private Docker network container hostname. It can only be resolved inside the platform network. Outside Docker, use localhost or your public domain.' 
            : 'Check hostname spelling or network DNS configuration.'
        });

        return resolve({
          dnsSuccess: false,
          dnsError: dnsErr.message,
          dnsCode: dnsErr.code,
          tcpSuccess: false,
          tcpError: 'DNS lookup failed, skipping TCP probe'
        });
      }

      logDebug('DNS-LOOKUP-SUCCESS', `Resolved host "${hostname}" to IP ${address} (IPv${family})`);

      // 2. Raw TCP Socket Probe
      const start = Date.now();
      const socket = new net.Socket();
      socket.setTimeout(4000);

      socket.connect(targetPort, address, () => {
        const latencyMs = Date.now() - start;
        socket.destroy();
        logDebug('TCP-PROBE-SUCCESS', `TCP socket connection to ${address}:${targetPort} succeeded in ${latencyMs}ms`);
        resolve({
          dnsSuccess: true,
          resolvedIp: address,
          ipFamily: family,
          tcpSuccess: true,
          latencyMs
        });
      });

      socket.on('error', (tcpErr) => {
        socket.destroy();
        logDebug('TCP-PROBE-FAILED', `TCP socket connection to ${address}:${targetPort} failed: ${tcpErr.message}`, {
          code: tcpErr.code,
          hint: 'Is the database container running and accepting TCP connections on this port?'
        });
        resolve({
          dnsSuccess: true,
          resolvedIp: address,
          ipFamily: family,
          tcpSuccess: false,
          tcpError: tcpErr.message,
          tcpCode: tcpErr.code
        });
      });

      socket.on('timeout', () => {
        socket.destroy();
        logDebug('TCP-PROBE-TIMEOUT', `TCP socket connection to ${address}:${targetPort} timed out after 4000ms`, {
          hint: 'Packets are being dropped. Check VPS firewall (ufw/iptables) and Cloud Security List ingress rules.'
        });
        resolve({
          dnsSuccess: true,
          resolvedIp: address,
          ipFamily: family,
          tcpSuccess: false,
          tcpError: 'Connection timed out after 4000ms'
        });
      });
    });
  });
}

// --- PostgreSQL Database Pool Setup ---
function getDbConfig() {
  const rawUrl = process.env.DATABASE_URL;
  const parsedInfo = inspectDatabaseUrl(rawUrl);

  logDebug('DB-CONFIG', 'Evaluating database connection setup', {
    usingSingleUrl: Boolean(rawUrl),
    urlInspection: parsedInfo
  });

  if (rawUrl && parsedInfo.hasUrl && parsedInfo.hostname) {
    const sslMode = parsedInfo.sslmode || process.env.PGSSLMODE;
    const useSsl = sslMode === 'require' || (process.env.NODE_ENV === 'production' && process.env.DB_SSL === 'true');

    return {
      host: parsedInfo.hostname,
      port: parseInt(parsedInfo.port, 10) || 5432,
      user: parsedInfo.username || 'postgres',
      password: parsedInfo.rawPassword || 'postgres',
      database: parsedInfo.database || 'postgres',
      ssl: useSsl ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 7000,
      idleTimeoutMillis: 30000,
      max: 10
    };
  }

  // Fallback for standalone legacy runs without DATABASE_URL
  const host = process.env.PGHOST || process.env.DB_HOST || 'localhost';
  const port = parseInt(process.env.PGPORT || process.env.DB_PORT || '5432', 10);
  const user = process.env.PGUSER || process.env.DB_USER || 'postgres';
  const password = process.env.PGPASSWORD || process.env.DB_PASS || process.env.DB_PASSWORD || 'postgres';
  const database = process.env.PGDATABASE || process.env.DB_NAME || process.env.POSTGRES_DB || 'postgres';

  logDebug('DB-CONFIG-FALLBACK', 'No valid DATABASE_URL found; constructing fallback configuration from individual variables', {
    host,
    port,
    user,
    database
  });

  return {
    host,
    port,
    user,
    password,
    database,
    ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 7000
  };
}

const pool = new Pool(getDbConfig());

pool.on('error', (err) => {
  logDebug('POOL-ERROR', `Unexpected PostgreSQL pool error: ${err.message}`, {
    stack: err.stack,
    code: err.code
  });
});

pool.on('connect', () => {
  logDebug('POOL-CLIENT', 'Acquired connection client from PostgreSQL pool successfully');
});

let isDbConnected = false;
let lastDbError = null;
let lastDbErrorCode = null;
let connectionAttempts = 0;
let networkProbeResult = null;

// --- Initialize Database Schema with Diagnostic Probing and Retries ---
async function initSchema() {
  const maxRetries = 20;
  let delayMs = 1000;

  const rawUrl = process.env.DATABASE_URL;
  const parsed = inspectDatabaseUrl(rawUrl);

  if (parsed.hasUrl && parsed.hostname) {
    logDebug('PROBE-START', `Running pre-flight network and DNS probe on target host: ${parsed.hostname}:${parsed.port}`);
    networkProbeResult = await probeNetworkHost(parsed.hostname, parsed.port);
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    connectionAttempts++;
    logDebug('DB-INIT', `Connecting to PostgreSQL (attempt ${attempt}/${maxRetries})...`);
    let client;

    try {
      client = await pool.connect();
      isDbConnected = true;
      lastDbError = null;
      lastDbErrorCode = null;
      logDebug('DB-INIT', 'PostgreSQL connection handshake established! Executing schema migrations...');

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
      if (parseInt(deptCountRes.rows[0].count, 10) === 0) {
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

      logDebug('DB-INIT', 'Schema initialization complete with all tables, PKs, FKs, and CKs verified!');
      return;
    } catch (err) {
      isDbConnected = false;
      lastDbError = err.message;
      lastDbErrorCode = err.code || null;

      logDebug('DB-INIT-RETRY', `Database initialization error (attempt ${attempt}): ${err.message}`, {
        code: err.code,
        detail: err.detail,
        hint: err.hint
      });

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
    tableCount = parseInt(countRes.rows[0].count, 10);

    res.json({
      connected: true,
      latencyMs,
      database: qRes.rows[0].current_database,
      user: qRes.rows[0].current_user,
      version: serverVersion,
      tableCount,
      usingDatabaseUrl: Boolean(process.env.DATABASE_URL),
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    isDbConnected = false;
    lastDbError = err.message;
    res.status(500).json({
      connected: false,
      error: err.message,
      code: err.code,
      usingDatabaseUrl: Boolean(process.env.DATABASE_URL),
      timestamp: new Date().toISOString()
    });
  }
});

// 2. Comprehensive Single URL & Network Connection Diagnostics
app.get('/api/connection-diagnostics', async (req, res) => {
  const rawUrl = process.env.DATABASE_URL;
  const parsed = inspectDatabaseUrl(rawUrl);

  let liveProbe = networkProbeResult;
  if (parsed.hasUrl && parsed.hostname) {
    liveProbe = await probeNetworkHost(parsed.hostname, parsed.port);
  }

  let dbQueryTest = null;
  if (isDbConnected) {
    try {
      const start = Date.now();
      const q = await pool.query('SELECT NOW() as server_time, current_database(), current_user, inet_server_addr() as server_ip, inet_server_port() as server_port');
      dbQueryTest = {
        success: true,
        latencyMs: Date.now() - start,
        row: q.rows[0]
      };
    } catch (e) {
      dbQueryTest = {
        success: false,
        error: e.message
      };
    }
  }

  res.json({
    hasDatabaseUrl: Boolean(rawUrl),
    urlInspection: parsed,
    networkProbe: liveProbe,
    dbConnection: {
      connected: isDbConnected,
      lastError: lastDbError,
      lastErrorCode: lastDbErrorCode,
      connectionAttempts,
      dbQueryTest
    },
    env: getSanitizedEnv(),
    recentLogs: debugLogs.slice(0, 50)
  });
});

// 3. Full Schema Inspection (Columns, PKs, FKs, CKs)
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
      success: true,
      tables: Object.values(tablesMap)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Fetch Table Records
app.get('/api/tables/:table/data', async (req, res) => {
  const tableName = req.params.table.replace(/[^a-zA-Z0-9_]/g, '');
  const limit = parseInt(req.query.limit, 10) || 50;

  try {
    const result = await pool.query(`SELECT * FROM "${tableName}" LIMIT $1`, [limit]);
    res.json({
      table: tableName,
      rowCount: result.rowCount,
      rows: result.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Dynamic Table Creation
app.post('/api/tables', async (req, res) => {
  const { tableName, columns } = req.body;
  if (!tableName || !Array.isArray(columns) || columns.length === 0) {
    return res.status(400).json({ error: 'tableName and columns array are required' });
  }

  const cleanTableName = tableName.replace(/[^a-zA-Z0-9_]/g, '');
  const colDefs = [];

  for (const col of columns) {
    const cleanColName = col.name.replace(/[^a-zA-Z0-9_]/g, '');
    let def = `"${cleanColName}" ${col.type}`;
    if (col.isPrimary) {
      def += ' PRIMARY KEY';
    }
    if (col.notNull) {
      def += ' NOT NULL';
    }
    if (col.unique) {
      def += ' UNIQUE';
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

// 6. Insert Row into Table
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

// 7. Execute Arbitrary SQL Query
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

// 8. Diagnostics & Debug Panel Endpoint
app.get('/api/debug', (req, res) => {
  res.json({
    status: {
      connected: isDbConnected,
      lastError: lastDbError,
      lastErrorCode: lastDbErrorCode,
      connectionAttempts,
      usingDatabaseUrl: Boolean(process.env.DATABASE_URL)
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
