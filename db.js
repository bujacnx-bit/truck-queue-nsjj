const path = require('node:path');

/**
 * Dual-mode Database Wrapper (Zero-dependency)
 * - Mode 1 (Cloud): Turso (libSQL) over HTTP Pipeline API v2 when TURSO_DATABASE_URL & TURSO_AUTH_TOKEN are set.
 * - Mode 2 (Local): Built-in Node.js SQLite (node:sqlite DatabaseSync) when running locally.
 */

function getBangkokDateParts(date = new Date()) {
  const shifted = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  return {
    date: `${y}-${m}-${d}`,
    time: `${hh}:${mm}:${ss}`,
    dateTime: `${y}-${m}-${d} ${hh}:${mm}:${ss}`
  };
}

function encodeTursoArg(val) {
  if (val === null || val === undefined) {
    return { type: 'null' };
  }
  if (typeof val === 'boolean') {
    return { type: 'integer', value: val ? '1' : '0' };
  }
  if (typeof val === 'number') {
    if (Number.isInteger(val)) {
      return { type: 'integer', value: String(val) };
    }
    return { type: 'float', value: val };
  }
  return { type: 'text', value: String(val) };
}

function decodeTursoCell(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer') return Number(cell.value);
  if (cell.type === 'float') return Number(cell.value);
  return cell.value;
}

function parseTursoResult(result) {
  const cols = (result.cols || []).map(c => c.name);
  const rows = (result.rows || []).map(row => {
    const obj = {};
    for (let i = 0; i < cols.length; i++) {
      obj[cols[i]] = decodeTursoCell(row[i]);
    }
    return obj;
  });
  return {
    rows,
    changes: result.affected_row_count || 0,
    lastInsertRowid: result.last_insert_rowid != null ? Number(result.last_insert_rowid) : null
  };
}

class TursoDatabase {
  constructor(url, authToken) {
    this.mode = 'turso';
    let httpUrl = url.trim().replace(/\/+$/, '');
    if (httpUrl.startsWith('libsql://')) {
      httpUrl = 'https://' + httpUrl.slice('libsql://'.length);
    }
    this.endpoint = `${httpUrl}/v2/pipeline`;
    this.authToken = authToken.trim();
  }

  async _pipeline(statements) {
    const requests = statements.map(s => ({
      type: 'execute',
      stmt: {
        sql: s.sql,
        args: (s.params || []).map(encodeTursoArg)
      }
    }));
    requests.push({ type: 'close' });

    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.authToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ requests })
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Turso HTTP ${res.status}: ${text}`);
    }

    const json = await res.json();
    const out = [];
    for (let i = 0; i < statements.length; i++) {
      const item = json.results[i];
      if (!item) continue;
      if (item.type === 'error') {
        throw new Error(item.error?.message || 'Turso query error');
      }
      out.push(parseTursoResult(item.response.result));
    }
    return out;
  }

  async all(sql, params = []) {
    const [res] = await this._pipeline([{ sql, params }]);
    return res.rows;
  }

  async get(sql, params = []) {
    const rows = await this.all(sql, params);
    return rows.length > 0 ? rows[0] : undefined;
  }

  async run(sql, params = []) {
    const [res] = await this._pipeline([{ sql, params }]);
    return { changes: res.changes, lastInsertRowid: res.lastInsertRowid };
  }

  async batch(statements) {
    if (!statements || statements.length === 0) return [];
    // Send in chunks of 40 statements to stay well within request limits
    const results = [];
    const chunkSize = 40;
    for (let i = 0; i < statements.length; i += chunkSize) {
      const chunk = statements.slice(i, i + chunkSize);
      const res = await this._pipeline(chunk);
      results.push(...res);
    }
    return results;
  }

  // Execute multiple SELECT/WRITE statements in ONE single HTTP round-trip
  async queryMany(statements) {
    if (!statements || statements.length === 0) return [];
    const results = await this._pipeline(statements);
    return results.map(r => r.rows);
  }
}

class LocalSqliteDatabase {
  constructor(dbFile) {
    this.mode = 'local';
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(dbFile);
    this.db.exec('PRAGMA journal_mode = WAL;');
  }

  async all(sql, params = []) {
    return this.db.prepare(sql).all(...params);
  }

  async get(sql, params = []) {
    return this.db.prepare(sql).get(...params);
  }

  async run(sql, params = []) {
    const info = this.db.prepare(sql).run(...params);
    return {
      changes: Number(info.changes || 0),
      lastInsertRowid: info.lastInsertRowid != null ? Number(info.lastInsertRowid) : null
    };
  }

  async batch(statements) {
    const results = [];
    for (const s of statements) {
      const info = this.db.prepare(s.sql).run(...(s.params || []));
      results.push({
        rows: [],
        changes: Number(info.changes || 0),
        lastInsertRowid: info.lastInsertRowid != null ? Number(info.lastInsertRowid) : null
      });
    }
    return results;
  }

  async queryMany(statements) {
    return statements.map(s => this.db.prepare(s.sql).all(...(s.params || [])));
  }
}

function createDatabase(baseDir) {
  const tursoUrl = process.env.TURSO_DATABASE_URL;
  const tursoToken = process.env.TURSO_AUTH_TOKEN;

  if (tursoUrl && tursoToken) {
    console.log('☁️  เชื่อมต่อฐานข้อมูล Turso Cloud SQLite สำเร็จ');
    return new TursoDatabase(tursoUrl, tursoToken);
  }

  const dbFile = path.join(baseDir, 'database.sqlite');
  console.log('💾 ใช้งานฐานข้อมูล SQLite ในเครื่อง (Local):', dbFile);
  return new LocalSqliteDatabase(dbFile);
}

module.exports = {
  createDatabase,
  getBangkokDateParts
};
