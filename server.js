const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createDatabase, getBangkokDateParts } = require('./db');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const db = createDatabase(__dirname);

// --- Helper Functions ---
function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return 'localhost';
}

function getTodayString() {
  return getBangkokDateParts().date;
}

function getNowString() {
  return getBangkokDateParts().dateTime;
}

function normalizePlate(plate) {
  if (!plate) return '';
  return String(plate).replace(/[\s\-_.]+/g, '').toUpperCase();
}

function parseSqliteDate(str) {
  if (!str) return null;
  const parts = str.split(/[- :]/);
  if (parts.length < 6) return new Date(str);
  return new Date(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
}

function calculateDuration(startStr, endStr) {
  if (!startStr || !endStr) return { text: '-', minutes: 0, seconds: 0 };
  const start = parseSqliteDate(startStr);
  const end = parseSqliteDate(endStr);
  if (!start || !end) return { text: '-', minutes: 0, seconds: 0 };

  const diffMs = end.getTime() - start.getTime();
  if (diffMs < 0) return { text: '-', minutes: 0, seconds: 0 };

  const totalSec = Math.floor(diffMs / 1000);
  const totalMin = Math.floor(totalSec / 60);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  const secs = totalSec % 60;

  let text = '';
  if (hours > 0) {
    text = `${hours} ชม. ${mins} นาที`;
  } else if (mins > 0) {
    text = `${mins} นาที ${secs} วิ`;
  } else {
    text = `${secs} วินาที`;
  }

  return { text, minutes: Math.round((totalSec / 60) * 10) / 10, seconds: totalSec };
}

function csvEscape(val) {
  const str = val === null || val === undefined ? '' : String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

const VEHICLE_LABELS = {
  small: 'รถเล็ก (4 ล้อ)',
  '6_wheel': 'รถ 6 ล้อ',
  '10_wheel': 'รถ 10 ล้อ',
  trailer: 'รถเทรลเลอร์'
};

const TX_TYPE_LABELS = {
  OUT: 'รับพาเลทออก',
  RETURN: 'คืนพาเลท',
  ADJUST: 'ปรับยอด/ชำรุด'
};

// --- Initialize Database Schema ---
async function initDatabase() {
  const schemaStatements = [
    `CREATE TABLE IF NOT EXISTS bays (
      id INTEGER PRIMARY KEY,
      bay_code TEXT NOT NULL UNIQUE,
      zone_id INTEGER NOT NULL,
      zone_name TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'IDLE',
      current_queue_id INTEGER NULL,
      updated_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS queues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_number TEXT NOT NULL,
      plate_number TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      vehicle_type_label TEXT NOT NULL,
      zone_target INTEGER NOT NULL,
      driver_phone TEXT,
      order_no TEXT,
      customer_name TEXT,
      forklift_driver TEXT,
      pallets_returned INTEGER DEFAULT 0,
      pallets_issued INTEGER DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'WAITING',
      assigned_bay_id INTEGER NULL,
      assigned_bay_name TEXT NULL,
      created_at TEXT NOT NULL,
      called_at TEXT,
      started_loading_at TEXT,
      completed_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS forklift_drivers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS return_receivers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS daily_counter (
      date_str TEXT PRIMARY KEY,
      zone1_count INTEGER DEFAULT 0,
      zone2_count INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      phone TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS plate_customer_map (
      plate_norm TEXT PRIMARY KEY,
      plate_display TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS pallet_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_name TEXT NOT NULL,
      plate_number TEXT,
      queue_number TEXT,
      queue_id INTEGER,
      tx_type TEXT NOT NULL,
      qty INTEGER NOT NULL,
      abs_qty INTEGER NOT NULL,
      recorded_by TEXT,
      note TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )`
  ];

  await db.batch(schemaStatements.map(sql => ({ sql })));

  // Auto-migrate existing queues table columns safely
  const migrations = [
    'ALTER TABLE queues ADD COLUMN forklift_driver TEXT',
    'ALTER TABLE queues ADD COLUMN customer_name TEXT',
    'ALTER TABLE queues ADD COLUMN pallets_returned INTEGER DEFAULT 0',
    'ALTER TABLE queues ADD COLUMN pallets_issued INTEGER DEFAULT 0'
  ];
  for (const sql of migrations) {
    try {
      await db.run(sql);
    } catch (e) {
      // Column already exists
    }
  }

  // Seed initial bays if empty
  const existingBays = await db.get('SELECT COUNT(*) as cnt FROM bays');
  if (!existingBays || existingBays.cnt === 0) {
    const now = getNowString();
    await db.batch([
      {
        sql: `INSERT INTO bays (id, bay_code, zone_id, zone_name, name, status, updated_at) VALUES (?, ?, ?, ?, ?, 'IDLE', ?)`,
        params: [1, 'BAY-1', 1, 'จุดที่ 1 (รถเล็ก/6ล้อ/10ล้อ)', 'ช่องโหลด 1', now]
      },
      {
        sql: `INSERT INTO bays (id, bay_code, zone_id, zone_name, name, status, updated_at) VALUES (?, ?, ?, ?, ?, 'IDLE', ?)`,
        params: [2, 'BAY-2', 1, 'จุดที่ 1 (รถเล็ก/6ล้อ/10ล้อ)', 'ช่องโหลด 2', now]
      },
      {
        sql: `INSERT INTO bays (id, bay_code, zone_id, zone_name, name, status, updated_at) VALUES (?, ?, ?, ?, ?, 'IDLE', ?)`,
        params: [3, 'BAY-3', 1, 'จุดที่ 1 (รถเล็ก/6ล้อ/10ล้อ)', 'ช่องโหลด 3', now]
      },
      {
        sql: `INSERT INTO bays (id, bay_code, zone_id, zone_name, name, status, updated_at) VALUES (?, ?, ?, ?, ?, 'IDLE', ?)`,
        params: [4, 'BAY-T1', 2, 'จุดที่ 2 (รถเทรลเลอร์)', 'ช่องโหลดเทรลเลอร์ T1', now]
      }
    ]);
  }
}

// --- Fast In-Memory Cache (invalidated on every write or date rollover) ---
let cachedSheetsConfig = null;
let cachedSystemState = null;
let cachedPalletSummary = null;
let cachedDateStr = '';

function invalidateStateCaches() {
  cachedSystemState = null;
  cachedPalletSummary = null;
  cachedDateStr = '';
}

// --- Settings & Google Sheets Auto-Sync ---
async function setSetting(key, value) {
  await db.run(
    `INSERT INTO app_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value == null ? '' : String(value)]
  );
  cachedSheetsConfig = null;
  cachedPalletSummary = null;
}

async function getSheetsConfig() {
  if (cachedSheetsConfig) return cachedSheetsConfig;
  const rows = await db.all('SELECT key, value FROM app_settings');
  const map = {};
  for (const r of rows) {
    map[r.key] = r.value || '';
  }
  const dbUrl = map.google_sheet_webhook_url || '';
  const webhookUrl = (dbUrl || process.env.GOOGLE_SHEET_WEBHOOK_URL || '').trim();
  cachedSheetsConfig = {
    webhookUrl,
    fromEnv: !dbUrl && Boolean(process.env.GOOGLE_SHEET_WEBHOOK_URL),
    autoSync: map.auto_sync_sheets !== '0',
    lastSyncAt: map.last_sync_at || '',
    lastSyncStatus: map.last_sync_status || ''
  };
  return cachedSheetsConfig;
}

async function pushToGoogleSheets(payload) {
  const cfg = await getSheetsConfig();
  if (!cfg.webhookUrl) return { ok: false, skipped: true, message: 'ยังไม่ได้ตั้งค่าลิงก์ Google Sheets' };

  const now = getNowString();
  try {
    const res = await fetch(cfg.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow'
    });
    const text = await res.text();
    if (!res.ok) {
      const msg = `ผิดพลาด HTTP ${res.status}`;
      await setSetting('last_sync_at', now);
      await setSetting('last_sync_status', msg);
      return { ok: false, message: msg, detail: text.slice(0, 200) };
    }
    await setSetting('last_sync_at', now);
    await setSetting('last_sync_status', 'ซิงก์สำเร็จ');
    return { ok: true, message: 'ซิงก์ข้อมูลไป Google Sheets เรียบร้อย' };
  } catch (err) {
    const msg = `เชื่อมต่อไม่ได้: ${err.message}`;
    await setSetting('last_sync_at', now);
    await setSetting('last_sync_status', msg);
    return { ok: false, message: msg };
  }
}

// --- Customer & Pallet Helpers ---
async function ensureCustomer(customerName, phone = null, note = null) {
  const cleanName = (customerName || '').trim();
  if (!cleanName) return null;

  const existing = await db.get('SELECT * FROM customers WHERE name = ?', [cleanName]);
  if (!existing) {
    await db.run(
      'INSERT OR IGNORE INTO customers (name, phone, note, created_at) VALUES (?, ?, ?, ?)',
      [cleanName, phone ? phone.trim() : null, note ? note.trim() : null, getNowString()]
    );
  } else if (phone !== null || note !== null) {
    await db.run(
      'UPDATE customers SET phone = COALESCE(?, phone), note = COALESCE(?, note) WHERE name = ?',
      [phone !== null ? phone.trim() : null, note !== null ? note.trim() : null, cleanName]
    );
  }
  return cleanName;
}

async function rememberPlateCustomer(plateNumber, customerName) {
  const cleanCustomer = (customerName || '').trim();
  const cleanPlate = (plateNumber || '').trim();
  const plateNorm = normalizePlate(cleanPlate);
  if (!cleanCustomer) return;

  const now = getNowString();
  const stmts = [
    {
      sql: 'INSERT OR IGNORE INTO customers (name, phone, note, created_at) VALUES (?, NULL, NULL, ?)',
      params: [cleanCustomer, now]
    }
  ];
  if (plateNorm) {
    stmts.push({
      sql: `INSERT INTO plate_customer_map (plate_norm, plate_display, customer_name, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(plate_norm) DO UPDATE SET
              plate_display = excluded.plate_display,
              customer_name = excluded.customer_name,
              updated_at = excluded.updated_at`,
      params: [plateNorm, cleanPlate, cleanCustomer, now]
    });
  }
  await db.batch(stmts);
}

async function getCustomerBalance(customerName) {
  const row = await db.get(
    'SELECT COALESCE(SUM(qty), 0) as balance FROM pallet_transactions WHERE customer_name = ?',
    [customerName]
  );
  return row ? Number(row.balance || 0) : 0;
}

async function recordPalletTransaction({
  customer_name,
  plate_number = '',
  queue_id = null,
  queue_number = '',
  tx_type,
  qty,
  recorded_by = '',
  note = '',
  tx_date = ''
}) {
  const cleanCustomer = (customer_name || '').trim();
  if (!cleanCustomer) {
    throw new Error('กรุณาระบุชื่อลูกค้า / สายส่ง');
  }

  const numQty = parseInt(qty, 10);
  if (!Number.isFinite(numQty) || numQty === 0) {
    throw new Error('กรุณาระบุจำนวนพาเลทที่ถูกต้อง (ต้องไม่เป็น 0)');
  }

  let signedQty = numQty;
  if (tx_type === 'OUT') {
    if (numQty < 0) throw new Error('จำนวนพาเลทที่รับออกต้องมากกว่า 0');
    signedQty = Math.abs(numQty);
  } else if (tx_type === 'RETURN') {
    if (numQty < 0) throw new Error('จำนวนพาเลทที่คืนต้องมากกว่า 0');
    signedQty = -Math.abs(numQty);
  } else if (tx_type === 'ADJUST') {
    signedQty = numQty; // Can be positive or negative
  } else {
    throw new Error('ประเภทรายการไม่ถูกต้อง (ต้องเป็น OUT, RETURN หรือ ADJUST)');
  }

  const cleanPlate = (plate_number || '').trim();
  const cleanBy = (recorded_by || '').trim();
  const cleanNote = (note || '').trim();
  const nowParts = getBangkokDateParts();
  let txTimestamp = nowParts.dateTime;
  const rawDate = (tx_date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    txTimestamp = `${rawDate} ${nowParts.time}`;
  } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(rawDate)) {
    const normalized = rawDate.replace('T', ' ');
    txTimestamp = normalized.length === 16 ? `${normalized}:00` : normalized;
  }

  const plateNorm = normalizePlate(cleanPlate);
  const nowStr = nowParts.dateTime;

  // Single batched HTTP round-trip: upsert customer + plate map + insert transaction
  const batchStmts = [
    {
      sql: 'INSERT OR IGNORE INTO customers (name, phone, note, created_at) VALUES (?, NULL, NULL, ?)',
      params: [cleanCustomer, nowStr]
    }
  ];
  if (plateNorm) {
    batchStmts.push({
      sql: `INSERT INTO plate_customer_map (plate_norm, plate_display, customer_name, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(plate_norm) DO UPDATE SET
              plate_display = excluded.plate_display,
              customer_name = excluded.customer_name,
              updated_at = excluded.updated_at`,
      params: [plateNorm, cleanPlate, cleanCustomer, nowStr]
    });
  }
  if (cleanBy) {
    batchStmts.push({
      sql: 'INSERT OR IGNORE INTO return_receivers (name) VALUES (?)',
      params: [cleanBy]
    });
  }
  batchStmts.push({
    sql: `INSERT INTO pallet_transactions (
            customer_name, plate_number, queue_number, queue_id,
            tx_type, qty, abs_qty, recorded_by, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      cleanCustomer,
      cleanPlate || null,
      (queue_number || '').trim() || null,
      queue_id || null,
      tx_type,
      signedQty,
      Math.abs(signedQty),
      cleanBy || null,
      cleanNote || null,
      txTimestamp
    ]
  });

  const batchRes = await db.batch(batchStmts);
  const insertedId = batchRes[batchRes.length - 1]?.lastInsertRowid || null;
  invalidateStateCaches();

  // Fire non-blocking auto-sync to Google Sheets ONLY if configured (zero wait for user!)
  const sheetsCfg = await getSheetsConfig();
  if (sheetsCfg.webhookUrl && sheetsCfg.autoSync) {
    (async () => {
      try {
        const [balRows, totalRows] = await db.queryMany([
          { sql: 'SELECT COALESCE(SUM(qty), 0) as balance FROM pallet_transactions WHERE customer_name = ?', params: [cleanCustomer] },
          { sql: 'SELECT COALESCE(SUM(qty), 0) as total FROM pallet_transactions' }
        ]);
        const newBalance = Number(balRows[0]?.balance || 0);
        const totalOutstanding = Number(totalRows[0]?.total || 0);
        await pushToGoogleSheets({
          event: 'TRANSACTION',
          transaction: {
            id: insertedId,
            created_at: txTimestamp,
            customer_name: cleanCustomer,
            plate_number: cleanPlate || '-',
            queue_number: (queue_number || '').trim() || '-',
            tx_type,
            tx_type_label: TX_TYPE_LABELS[tx_type] || tx_type,
            qty: signedQty,
            abs_qty: Math.abs(signedQty),
            customer_balance: newBalance,
            total_outstanding: totalOutstanding,
            recorded_by: cleanBy || '-',
            note: cleanNote || '-'
          }
        });
      } catch (e) {}
    })();
  }

  return {
    id: insertedId,
    customer_name: cleanCustomer,
    tx_type,
    qty: signedQty,
    created_at: txTimestamp
  };
}

async function getPalletSummaryData(forceRefresh = false) {
  const today = getTodayString();
  if (!forceRefresh && cachedPalletSummary && cachedDateStr === today) {
    return cachedPalletSummary;
  }

  // Execute ALL summary queries in ONE single HTTP round-trip!
  const [customerRows, txAggRows, plateMapRows, txPlateRows, todayRows, recentTransactions, settingRows, forkliftRows, receiverRows] = await db.queryMany([
    { sql: 'SELECT * FROM customers ORDER BY name ASC' },
    {
      sql: `
        SELECT
          customer_name,
          COALESCE(SUM(qty), 0) as balance,
          COALESCE(SUM(CASE WHEN tx_type = 'OUT' THEN abs_qty ELSE 0 END), 0) as total_out,
          COALESCE(SUM(CASE WHEN tx_type = 'RETURN' THEN abs_qty ELSE 0 END), 0) as total_return,
          COALESCE(SUM(CASE WHEN tx_type = 'ADJUST' THEN qty ELSE 0 END), 0) as total_adjust,
          MAX(CASE WHEN tx_type = 'OUT' THEN created_at ELSE NULL END) as last_out_at,
          MAX(CASE WHEN tx_type = 'RETURN' THEN created_at ELSE NULL END) as last_return_at,
          MAX(created_at) as last_activity_at,
          COUNT(*) as tx_count
        FROM pallet_transactions
        GROUP BY customer_name
      `
    },
    { sql: 'SELECT plate_display, customer_name FROM plate_customer_map ORDER BY updated_at DESC' },
    {
      sql: `
        SELECT customer_name, plate_number, MAX(created_at) as last_used
        FROM pallet_transactions
        WHERE plate_number IS NOT NULL AND plate_number != ''
        GROUP BY customer_name, plate_number
        ORDER BY last_used DESC
      `
    },
    {
      sql: `
        SELECT tx_type, COALESCE(SUM(abs_qty), 0) as total_qty
        FROM pallet_transactions
        WHERE substr(created_at, 1, 10) = ?
        GROUP BY tx_type
      `,
      params: [today]
    },
    { sql: 'SELECT * FROM pallet_transactions ORDER BY created_at DESC, id DESC LIMIT 120' },
    { sql: 'SELECT key, value FROM app_settings' },
    { sql: 'SELECT name FROM forklift_drivers ORDER BY name ASC' },
    { sql: 'SELECT name FROM return_receivers ORDER BY name ASC' }
  ]);

  const settingMap = {};
  for (const sr of settingRows) settingMap[sr.key] = sr.value || '';
  const dbUrl = settingMap.google_sheet_webhook_url || '';
  const sheetsConfig = {
    webhookUrl: (dbUrl || process.env.GOOGLE_SHEET_WEBHOOK_URL || '').trim(),
    fromEnv: !dbUrl && Boolean(process.env.GOOGLE_SHEET_WEBHOOK_URL),
    autoSync: settingMap.auto_sync_sheets !== '0',
    lastSyncAt: settingMap.last_sync_at || '',
    lastSyncStatus: settingMap.last_sync_status || ''
  };
  cachedSheetsConfig = sheetsConfig;

  const platesByCustomer = {};
  const addPlateForCustomer = (cust, plate) => {
    if (!cust || !plate) return;
    if (!platesByCustomer[cust]) platesByCustomer[cust] = [];
    if (!platesByCustomer[cust].includes(plate)) {
      platesByCustomer[cust].push(plate);
    }
  };
  for (const tp of txPlateRows) {
    addPlateForCustomer(tp.customer_name, tp.plate_number);
  }
  for (const pm of plateMapRows) {
    addPlateForCustomer(pm.customer_name, pm.plate_display);
  }

  const aggMap = {};
  for (const r of txAggRows) {
    aggMap[r.customer_name] = r;
  }

  const seenNames = new Set();
  const customersList = [];

  for (const c of customerRows) {
    seenNames.add(c.name);
    const agg = aggMap[c.name] || {};
    customersList.push({
      id: c.id,
      name: c.name,
      phone: c.phone || '',
      note: c.note || '',
      balance: Number(agg.balance || 0),
      total_out: Number(agg.total_out || 0),
      total_return: Number(agg.total_return || 0),
      total_adjust: Number(agg.total_adjust || 0),
      last_out_at: agg.last_out_at || null,
      last_return_at: agg.last_return_at || null,
      last_activity_at: agg.last_activity_at || c.created_at,
      tx_count: Number(agg.tx_count || 0),
      plates: platesByCustomer[c.name] || []
    });
  }

  // Include any customer names that exist in transactions even if not in customers table
  for (const r of txAggRows) {
    if (seenNames.has(r.customer_name)) continue;
    customersList.push({
      id: null,
      name: r.customer_name,
      phone: '',
      note: '',
      balance: Number(r.balance || 0),
      total_out: Number(r.total_out || 0),
      total_return: Number(r.total_return || 0),
      total_adjust: Number(r.total_adjust || 0),
      last_out_at: r.last_out_at || null,
      last_return_at: r.last_return_at || null,
      last_activity_at: r.last_activity_at,
      tx_count: Number(r.tx_count || 0),
      plates: platesByCustomer[r.customer_name] || []
    });
  }

  // Sort: highest balance first, then most recent activity
  customersList.sort((a, b) => {
    if (b.balance !== a.balance) return b.balance - a.balance;
    return String(b.last_activity_at || '').localeCompare(String(a.last_activity_at || ''));
  });

  let totalOutstanding = 0;
  let customersWithBalance = 0;
  for (const c of customersList) {
    totalOutstanding += c.balance;
    if (c.balance > 0) customersWithBalance++;
  }

  let issuedToday = 0;
  let returnedToday = 0;
  for (const tr of todayRows) {
    if (tr.tx_type === 'OUT') issuedToday = Number(tr.total_qty || 0);
    if (tr.tx_type === 'RETURN') returnedToday = Number(tr.total_qty || 0);
  }

  cachedDateStr = today;
  cachedPalletSummary = {
    kpi: {
      totalOutstanding,
      issuedToday,
      returnedToday,
      customersWithBalance,
      totalCustomers: customersList.length
    },
    customers: customersList,
    forkliftDrivers: forkliftRows.map(r => r.name),
    returnReceivers: receiverRows.map(r => r.name),
    recentTransactions,
    dbMode: db.mode,
    sheetsConfig: {
      webhookUrl: sheetsConfig.webhookUrl,
      fromEnv: sheetsConfig.fromEnv,
      autoSync: sheetsConfig.autoSync,
      lastSyncAt: sheetsConfig.lastSyncAt,
      lastSyncStatus: sheetsConfig.lastSyncStatus
    }
  };
  return cachedPalletSummary;
}

// --- Queue Number Counter ---
async function getNextQueueNumber(zoneTarget) {
  const today = getTodayString();
  let row = await db.get('SELECT * FROM daily_counter WHERE date_str = ?', [today]);
  if (!row) {
    await db.run('INSERT OR IGNORE INTO daily_counter (date_str, zone1_count, zone2_count) VALUES (?, 0, 0)', [today]);
    row = await db.get('SELECT * FROM daily_counter WHERE date_str = ?', [today]) || { date_str: today, zone1_count: 0, zone2_count: 0 };
  }

  let nextSeq = 1;
  let prefix = 'A';
  if (zoneTarget === 1) {
    nextSeq = Number(row.zone1_count || 0) + 1;
    prefix = 'A';
    await db.run('UPDATE daily_counter SET zone1_count = ? WHERE date_str = ?', [nextSeq, today]);
  } else {
    nextSeq = Number(row.zone2_count || 0) + 1;
    prefix = 'T';
    await db.run('UPDATE daily_counter SET zone2_count = ? WHERE date_str = ?', [nextSeq, today]);
  }

  return `${prefix}-${String(nextSeq).padStart(3, '0')}`;
}

// --- SSE (Server-Sent Events) ---
const sseClients = new Set();

function broadcastEvent(eventType, payload) {
  const message = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(message);
    } catch (err) {
      sseClients.delete(client);
    }
  }
}

async function broadcastFreshState(includePalletEvent = false) {
  invalidateStateCaches();
  const state = await getCurrentSystemState(true);
  broadcastEvent('UPDATE', state);
  if (includePalletEvent) {
    broadcastEvent('PALLET_UPDATE', { updated: true });
  }
  return state;
}

async function getCurrentSystemState(forceRefresh = false) {
  const today = getTodayString();
  if (!forceRefresh && cachedSystemState && cachedDateStr === today) {
    return {
      ...cachedSystemState,
      stats: {
        ...cachedSystemState.stats,
        serverTime: getBangkokDateParts().time
      }
    };
  }

  // Execute ALL state queries in ONE single HTTP round-trip!
  const [
    baysRaw,
    waitingZ1Raw,
    waitingZ2Raw,
    activeQueues,
    forkliftRows,
    receiverRows,
    customerRows,
    balanceRows,
    plateMapRows,
    completedTodayRows,
    palletTodayRows
  ] = await db.queryMany([
    {
      sql: `
        SELECT b.*,
               q.queue_number, q.plate_number, q.vehicle_type, q.vehicle_type_label,
               q.driver_phone, q.order_no, q.customer_name, q.called_at,
               q.started_loading_at, q.forklift_driver, q.pallets_returned, q.pallets_issued
        FROM bays b
        LEFT JOIN queues q ON b.current_queue_id = q.id
        ORDER BY b.id ASC
      `
    },
    { sql: `SELECT * FROM queues WHERE zone_target = 1 AND status = 'WAITING' ORDER BY id ASC` },
    { sql: `SELECT * FROM queues WHERE zone_target = 2 AND status = 'WAITING' ORDER BY id ASC` },
    { sql: `SELECT * FROM queues WHERE status IN ('CALLED', 'LOADING') ORDER BY id ASC` },
    { sql: 'SELECT name FROM forklift_drivers ORDER BY name ASC' },
    { sql: 'SELECT name FROM return_receivers ORDER BY name ASC' },
    { sql: 'SELECT name FROM customers ORDER BY name ASC' },
    { sql: 'SELECT customer_name, COALESCE(SUM(qty), 0) as balance FROM pallet_transactions GROUP BY customer_name' },
    { sql: 'SELECT plate_norm, customer_name FROM plate_customer_map' },
    { sql: `SELECT COUNT(*) as count FROM queues WHERE status = 'COMPLETED' AND substr(created_at, 1, 10) = ?`, params: [today] },
    { sql: `SELECT tx_type, COALESCE(SUM(abs_qty), 0) as total_qty FROM pallet_transactions WHERE substr(created_at, 1, 10) = ? GROUP BY tx_type`, params: [today] }
  ]);
  const completedTodayRow = completedTodayRows[0];

  const customerBalances = {};
  let totalOutstanding = 0;
  for (const r of balanceRows) {
    const bal = Number(r.balance || 0);
    customerBalances[r.customer_name] = bal;
    totalOutstanding += bal;
  }

  const plateCustomerMap = {};
  for (const pm of plateMapRows) {
    plateCustomerMap[pm.plate_norm] = pm.customer_name;
  }

  const enrichWithPallet = (item) => {
    if (!item || !item.plate_number) return item;
    const resolvedCustomer = item.customer_name || plateCustomerMap[normalizePlate(item.plate_number)] || null;
    const balance = resolvedCustomer ? (customerBalances[resolvedCustomer] || 0) : 0;
    return {
      ...item,
      customer_name: resolvedCustomer,
      customer_pallet_balance: balance
    };
  };

  const bays = baysRaw.map(b => (b.current_queue_id ? enrichWithPallet(b) : b));
  const waitingZone1 = waitingZ1Raw.map(enrichWithPallet);
  const waitingZone2 = waitingZ2Raw.map(enrichWithPallet);

  let issuedToday = 0;
  let returnedToday = 0;
  for (const r of palletTodayRows) {
    if (r.tx_type === 'OUT') issuedToday = Number(r.total_qty || 0);
    if (r.tx_type === 'RETURN') returnedToday = Number(r.total_qty || 0);
  }

  cachedDateStr = today;
  cachedSystemState = {
    bays,
    waitingZone1,
    waitingZone2,
    activeQueues,
    forkliftDrivers: forkliftRows.map(r => r.name),
    returnReceivers: receiverRows.map(r => r.name),
    customers: customerRows.map(r => r.name),
    customerBalances,
    plateCustomerMap,
    dbMode: db.mode,
    stats: {
      waitingTotal: waitingZone1.length + waitingZone2.length,
      completedToday: Number(completedTodayRow?.count || 0),
      palletOutstandingTotal: totalOutstanding,
      palletIssuedToday: issuedToday,
      palletReturnedToday: returnedToday,
      serverTime: getBangkokDateParts().time
    }
  };
  return cachedSystemState;
}

// --- JSON Body Reader ---
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    const MAX_BODY = 10 * 1024 * 1024; // 10 MB for JSON backup restore
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('ขนาดข้อมูลใหญ่เกินกำหนด (สูงสุด 10 MB)'));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// --- API Request Handler ---
async function handleApi(req, res, parsedUrl) {
  const method = req.method;
  const pathname = parsedUrl.pathname;

  const jsonResponse = (status, data) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*'
    });
    res.end(JSON.stringify(data));
  };

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  try {
    // 1. SSE Stream
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*'
      });
      res.write(`data: ${JSON.stringify({ type: 'CONNECTED' })}\n\n`);
      sseClients.add(res);

      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    // 2. System State
    if (pathname === '/api/state' && method === 'GET') {
      return jsonResponse(200, await getCurrentSystemState());
    }

    // 3. System Info
    if (pathname === '/api/system-info' && method === 'GET') {
      const localIp = getLocalIP();
      return jsonResponse(200, {
        localIp,
        port: PORT,
        dbMode: db.mode,
        url: `http://${localIp}:${PORT}`,
        localUrl: `http://localhost:${PORT}`
      });
    }

    // 4. Reports API
    if (pathname === '/api/reports' && method === 'GET') {
      const targetDate = parsedUrl.searchParams.get('date') || getTodayString();
      const isAll = parsedUrl.searchParams.get('all') === '1';

      const rows = isAll
        ? await db.all(`SELECT * FROM queues WHERE status = 'COMPLETED' ORDER BY completed_at DESC`)
        : await db.all(`SELECT * FROM queues WHERE status = 'COMPLETED' AND substr(created_at, 1, 10) = ? ORDER BY completed_at DESC`, [targetDate]);

      let totalLoadingMinutes = 0;
      let totalWaitMinutes = 0;
      let countWithLoading = 0;
      let totalPalletsIssued = 0;
      let totalPalletsReturned = 0;

      const enriched = rows.map(q => {
        const loadDur = calculateDuration(q.started_loading_at, q.completed_at);
        const waitDur = calculateDuration(q.created_at, q.started_loading_at || q.called_at);
        const totalDur = calculateDuration(q.created_at, q.completed_at);

        if (loadDur.minutes > 0) {
          totalLoadingMinutes += loadDur.minutes;
          countWithLoading++;
        }
        totalWaitMinutes += waitDur.minutes;
        totalPalletsIssued += Number(q.pallets_issued || 0);
        totalPalletsReturned += Number(q.pallets_returned || 0);

        return {
          ...q,
          pallets_returned: Number(q.pallets_returned || 0),
          pallets_issued: Number(q.pallets_issued || 0),
          loading_duration_text: loadDur.text,
          loading_minutes: loadDur.minutes,
          wait_duration_text: waitDur.text,
          wait_minutes: waitDur.minutes,
          total_duration_text: totalDur.text,
          total_minutes: totalDur.minutes
        };
      });

      const avgLoading = countWithLoading > 0 ? (totalLoadingMinutes / countWithLoading).toFixed(1) : 0;
      const avgWait = enriched.length > 0 ? (totalWaitMinutes / enriched.length).toFixed(1) : 0;

      return jsonResponse(200, {
        date: targetDate,
        totalTrucks: enriched.length,
        avgLoadingMinutes: Number(avgLoading),
        avgWaitMinutes: Number(avgWait),
        totalPalletsIssued,
        totalPalletsReturned,
        records: enriched
      });
    }

    // 5. Reports Export CSV API
    if (pathname === '/api/reports/export' && method === 'GET') {
      const targetDate = parsedUrl.searchParams.get('date') || getTodayString();
      const isAll = parsedUrl.searchParams.get('all') === '1';

      const rows = isAll
        ? await db.all("SELECT * FROM queues WHERE status = 'COMPLETED' ORDER BY completed_at ASC")
        : await db.all("SELECT * FROM queues WHERE status = 'COMPLETED' AND substr(created_at, 1, 10) = ? ORDER BY completed_at ASC", [targetDate]);

      let csv = '\uFEFF';
      csv += 'ลำดับคิว,ลูกค้า/สายส่ง,ทะเบียนรถ,ประเภทรถ,จุด/ช่องโหลด,พนักงานโฟล์คลิฟต์,คืนพาเลท(ตัว),รับพาเลทออก(ตัว),เลขออเดอร์,เบอร์โทร,เวลาออกบัตรคิว,เวลาเริ่มขึ้นของ,เวลาเสร็จสิ้น,ระยะเวลาขึ้นสินค้า,ระยะเวลารอคิว,เวลารวมทั้งหมด\r\n';

      for (const q of rows) {
        const loadDur = calculateDuration(q.started_loading_at, q.completed_at);
        const waitDur = calculateDuration(q.created_at, q.started_loading_at || q.called_at);
        const totalDur = calculateDuration(q.created_at, q.completed_at);

        csv += [
          csvEscape(q.queue_number),
          csvEscape(q.customer_name || '-'),
          csvEscape(q.plate_number),
          csvEscape(q.vehicle_type_label),
          csvEscape(q.assigned_bay_name || '-'),
          csvEscape(q.forklift_driver || '-'),
          Number(q.pallets_returned || 0),
          Number(q.pallets_issued || 0),
          csvEscape(q.order_no || '-'),
          csvEscape(q.driver_phone || '-'),
          csvEscape(q.created_at || '-'),
          csvEscape(q.started_loading_at || '-'),
          csvEscape(q.completed_at || '-'),
          csvEscape(loadDur.text),
          csvEscape(waitDur.text),
          csvEscape(totalDur.text)
        ].join(',') + '\r\n';
      }

      const filename = `truck_loading_report_${isAll ? 'all' : targetDate}.csv`;
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Access-Control-Allow-Origin': '*'
      });
      return res.end(csv);
    }

    // 6. Get Single Queue
    if (pathname.startsWith('/api/queue/') && method === 'GET') {
      const id = parseInt(pathname.split('/')[3], 10);
      const queue = await db.get('SELECT * FROM queues WHERE id = ?', [id]);
      if (!queue) {
        return jsonResponse(404, { error: 'ไม่พบหมายเลขคิว' });
      }

      let inFrontCount = 0;
      if (queue.status === 'WAITING') {
        const row = await db.get(
          `SELECT COUNT(*) as cnt FROM queues WHERE zone_target = ? AND status = 'WAITING' AND id < ?`,
          [queue.zone_target, queue.id]
        );
        inFrontCount = Number(row?.cnt || 0);
      }

      return jsonResponse(200, { ...queue, inFrontCount });
    }

    // --- PALLET GET ENDPOINTS ---
    if (pathname === '/api/pallets/summary' && method === 'GET') {
      return jsonResponse(200, await getPalletSummaryData());
    }

    if (pathname === '/api/pallets/history' && method === 'GET') {
      const customer = (parsedUrl.searchParams.get('customer') || '').trim();
      const limit = Math.min(parseInt(parsedUrl.searchParams.get('limit') || '300', 10) || 300, 1000);

      if (customer) {
        const rowsAsc = await db.all(
          'SELECT * FROM pallet_transactions WHERE customer_name = ? ORDER BY created_at ASC, id ASC',
          [customer]
        );
        let running = 0;
        const withRunning = rowsAsc.map(r => {
          running += Number(r.qty || 0);
          return { ...r, running_balance: running };
        });
        const customerInfo = await db.get('SELECT * FROM customers WHERE name = ?', [customer]);
        const plates = await db.all(
          'SELECT plate_display FROM plate_customer_map WHERE customer_name = ? ORDER BY updated_at DESC',
          [customer]
        );
        return jsonResponse(200, {
          customer: customerInfo || { name: customer, phone: '', note: '' },
          plates: plates.map(p => p.plate_display),
          balance: running,
          records: withRunning.reverse().slice(0, limit)
        });
      }

      const rows = await db.all('SELECT * FROM pallet_transactions ORDER BY id DESC LIMIT ?', [limit]);
      return jsonResponse(200, { records: rows });
    }

    if (pathname === '/api/pallets/export' && method === 'GET') {
      const type = parsedUrl.searchParams.get('type') || 'summary';
      const customer = (parsedUrl.searchParams.get('customer') || '').trim();
      const today = getTodayString();

      let csv = '\uFEFF';
      let filename = `pallet_${type}_${today}.csv`;

      if (type === 'summary') {
        const summary = await getPalletSummaryData();
        csv += 'ลูกค้า/สายส่ง,ยอดพาเลทไม้เช่าคงค้าง(ตัว),รับออกสะสม(ตัว),คืนสะสม(ตัว),ปรับยอด(ตัว),ทะเบียนรถที่เกี่ยวข้อง,รับออกล่าสุด,คืนล่าสุด,เบอร์โทร,หมายเหตุ\r\n';
        for (const c of summary.customers) {
          csv += [
            csvEscape(c.name),
            c.balance,
            c.total_out,
            c.total_return,
            c.total_adjust,
            csvEscape((c.plates || []).join(' / ') || '-'),
            csvEscape(c.last_out_at || '-'),
            csvEscape(c.last_return_at || '-'),
            csvEscape(c.phone || '-'),
            csvEscape(c.note || '-')
          ].join(',') + '\r\n';
        }
      } else {
        const rows = customer
          ? await db.all('SELECT * FROM pallet_transactions WHERE customer_name = ? ORDER BY id ASC', [customer])
          : await db.all('SELECT * FROM pallet_transactions ORDER BY id DESC');

        csv += 'วัน-เวลา,ลูกค้า/สายส่ง,ทะเบียนรถ,เลขคิว,ประเภทรายการ,จำนวนเปลี่ยนแปลง(ตัว),พนักงาน/ผู้บันทึก,หมายเหตุ\r\n';
        for (const r of rows) {
          csv += [
            csvEscape(r.created_at),
            csvEscape(r.customer_name),
            csvEscape(r.plate_number || '-'),
            csvEscape(r.queue_number || '-'),
            csvEscape(TX_TYPE_LABELS[r.tx_type] || r.tx_type),
            r.qty,
            csvEscape(r.recorded_by || '-'),
            csvEscape(r.note || '-')
          ].join(',') + '\r\n';
        }
        if (customer) {
          filename = `pallet_statement_${today}.csv`;
        }
      }

      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Access-Control-Allow-Origin': '*'
      });
      return res.end(csv);
    }

    // --- BACKUP EXPORT API ---
    if (pathname === '/api/backup/export' && method === 'GET') {
      const [customers, plate_customer_map, pallet_transactions, forklift_drivers, return_receivers, queues, daily_counter] = await db.queryMany([
        { sql: 'SELECT * FROM customers ORDER BY id ASC' },
        { sql: 'SELECT * FROM plate_customer_map ORDER BY plate_norm ASC' },
        { sql: 'SELECT * FROM pallet_transactions ORDER BY id ASC' },
        { sql: 'SELECT * FROM forklift_drivers ORDER BY id ASC' },
        { sql: 'SELECT * FROM return_receivers ORDER BY id ASC' },
        { sql: 'SELECT * FROM queues ORDER BY id ASC' },
        { sql: 'SELECT * FROM daily_counter ORDER BY date_str ASC' }
      ]);

      const payload = {
        app: 'truck-queue-pallet-system',
        version: '2.1',
        exported_at: getNowString(),
        db_mode: db.mode,
        data: {
          customers,
          plate_customer_map,
          pallet_transactions,
          forklift_drivers,
          return_receivers,
          queues,
          daily_counter
        }
      };

      const filename = `truck_queue_pallet_backup_${getTodayString()}.json`;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Access-Control-Allow-Origin': '*'
      });
      return res.end(JSON.stringify(payload, null, 2));
    }

    // --- SHEETS SETTINGS GET ---
    if (pathname === '/api/settings/sheets' && method === 'GET') {
      return jsonResponse(200, await getSheetsConfig());
    }

    // --- POST ENDPOINTS ---
    if (method !== 'POST') {
      return jsonResponse(404, { error: 'API Endpoint not found' });
    }

    const data = await readJsonBody(req);

    // 7. Register Queue
    if (pathname === '/api/queue/register') {
      const { plate_number, vehicle_type, driver_phone, order_no, customer_name } = data;
      if (!plate_number || !vehicle_type) {
        return jsonResponse(400, { error: 'กรุณากรอกทะเบียนรถและเลือกประเภทรถ' });
      }

      const cleanPlate = plate_number.trim();
      let resolvedCustomer = (customer_name || '').trim();
      if (!resolvedCustomer) {
        const mapped = await db.get(
          'SELECT customer_name FROM plate_customer_map WHERE plate_norm = ?',
          [normalizePlate(cleanPlate)]
        );
        if (mapped) resolvedCustomer = mapped.customer_name;
      } else {
        await rememberPlateCustomer(cleanPlate, resolvedCustomer);
      }

      const zone_target = vehicle_type === 'trailer' ? 2 : 1;
      const vehicle_type_label = VEHICLE_LABELS[vehicle_type] || vehicle_type;
      const queue_number = await getNextQueueNumber(zone_target);
      const now = getNowString();

      const info = await db.run(
        `INSERT INTO queues (
          queue_number, plate_number, vehicle_type, vehicle_type_label,
          zone_target, driver_phone, order_no, customer_name, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'WAITING', ?)`,
        [
          queue_number,
          cleanPlate,
          vehicle_type,
          vehicle_type_label,
          zone_target,
          (driver_phone || '').trim(),
          (order_no || '').trim(),
          resolvedCustomer || null,
          now
        ]
      );

      const newQueue = await db.get('SELECT * FROM queues WHERE id = ?', [info.lastInsertRowid]);
      await broadcastFreshState(false);
      return jsonResponse(201, newQueue);
    }

    // 8. Call Queue to Bay
    if (pathname === '/api/bay/call') {
      const { bay_id, queue_id } = data;
      const bay = await db.get('SELECT * FROM bays WHERE id = ?', [bay_id]);
      if (!bay) {
        return jsonResponse(404, { error: 'ไม่พบช่องโหลดที่ระบุ' });
      }

      let targetQueue = null;
      if (queue_id) {
        targetQueue = await db.get('SELECT * FROM queues WHERE id = ?', [queue_id]);
      } else {
        targetQueue = await db.get(
          `SELECT * FROM queues WHERE zone_target = ? AND status = 'WAITING' ORDER BY id ASC LIMIT 1`,
          [bay.zone_id]
        );
      }

      if (!targetQueue) {
        return jsonResponse(400, { error: 'ไม่มีคิวรอสำหรับจุดโหลดนี้' });
      }

      const now = getNowString();
      if (bay.current_queue_id && bay.current_queue_id !== targetQueue.id) {
        await db.run("UPDATE queues SET status = 'SKIPPED' WHERE id = ?", [bay.current_queue_id]);
      }

      await db.batch([
        {
          sql: `UPDATE bays SET status = 'CALLED', current_queue_id = ?, updated_at = ? WHERE id = ?`,
          params: [targetQueue.id, now, bay.id]
        },
        {
          sql: `UPDATE queues SET status = 'CALLED', assigned_bay_id = ?, assigned_bay_name = ?, called_at = ? WHERE id = ?`,
          params: [bay.id, bay.name, now, targetQueue.id]
        }
      ]);

      const voiceText = bay.zone_id === 1
        ? `ขอเชิญคิว ${targetQueue.queue_number} ทะเบียน ${targetQueue.plate_number} เข้าจุดที่หนึ่ง ${bay.name} ค่ะ`
        : `ขอเชิญคิว ${targetQueue.queue_number} ทะเบียน ${targetQueue.plate_number} เข้าจุดที่สอง ช่องเทรลเลอร์ ค่ะ`;

      await broadcastFreshState(false);
      broadcastEvent('VOICE_ANNOUNCEMENT', {
        voiceText,
        queueNumber: targetQueue.queue_number,
        plateNumber: targetQueue.plate_number,
        bayName: bay.name,
        zoneName: bay.zone_name
      });

      return jsonResponse(200, { success: true, bay, queue: targetQueue });
    }

    // 9. Start Loading (+ optional Customer, Planned Pallets Out & Pallets Returned)
    if (pathname === '/api/bay/start') {
      const { bay_id, forklift_driver, customer_name, pallets_returned, pallets_issued, pallet_note } = data;
      const bay = await db.get('SELECT * FROM bays WHERE id = ?', [bay_id]);
      if (!bay || !bay.current_queue_id) {
        return jsonResponse(400, { error: 'ไม่มีคิวที่กำลังรอขึ้นของในช่องนี้' });
      }

      const queue = await db.get('SELECT * FROM queues WHERE id = ?', [bay.current_queue_id]);
      const driverName = (forklift_driver || '').trim();
      const resolvedCustomer = (customer_name !== undefined ? customer_name : (queue?.customer_name || '')).trim();
      const returnedQty = Math.max(0, parseInt(pallets_returned || 0, 10) || 0);
      const plannedIssuedQty = Math.max(0, parseInt(pallets_issued || 0, 10) || 0);

      if ((returnedQty > 0 || plannedIssuedQty > 0) && !resolvedCustomer) {
        return jsonResponse(400, { error: 'กรุณาระบุชื่อลูกค้า/สายส่ง ก่อนบันทึกจำนวนพาเลท' });
      }

      if (driverName) {
        await db.run('INSERT OR IGNORE INTO forklift_drivers (name) VALUES (?)', [driverName]);
      }

      if (resolvedCustomer && returnedQty === 0) {
        await rememberPlateCustomer(queue?.plate_number || '', resolvedCustomer);
      }

      const now = getNowString();
      // Atomic guard: prevent duplicate clicks while transitioning CALLED -> LOADING
      const claim = await db.run(
        `UPDATE bays SET status = 'LOADING', updated_at = ? WHERE id = ? AND status = 'CALLED' AND current_queue_id = ?`,
        [now, bay_id, bay.current_queue_id]
      );
      if (claim.changes === 0) {
        return jsonResponse(200, { success: true, duplicateIgnored: true });
      }

      await db.run(
        `UPDATE queues
         SET status = 'LOADING', started_loading_at = ?, forklift_driver = ?,
             customer_name = ?, pallets_returned = COALESCE(pallets_returned, 0) + ?,
             pallets_issued = ?
         WHERE id = ?`,
        [now, driverName || null, resolvedCustomer || null, returnedQty, plannedIssuedQty, bay.current_queue_id]
      );

      if (returnedQty > 0) {
        await recordPalletTransaction({
          customer_name: resolvedCustomer,
          plate_number: queue?.plate_number || '',
          queue_id: queue?.id,
          queue_number: queue?.queue_number || '',
          tx_type: 'RETURN',
          qty: returnedQty,
          recorded_by: driverName || 'เจ้าหน้าที่คลัง',
          note: (pallet_note || '').trim() || `คืนพาเลทก่อนขึ้นสินค้า (${bay.name})`
        });
      }

      await broadcastFreshState(true);
      return jsonResponse(200, { success: true });
    }

    // 9.1 Update Forklift Driver or Customer on Active Bay
    if (pathname === '/api/bay/update_driver') {
      const { bay_id, forklift_driver, customer_name } = data;
      const bay = await db.get('SELECT * FROM bays WHERE id = ?', [bay_id]);
      if (!bay || !bay.current_queue_id) {
        return jsonResponse(400, { error: 'ไม่มีคิวในช่องนี้' });
      }
      const queue = await db.get('SELECT * FROM queues WHERE id = ?', [bay.current_queue_id]);

      if (forklift_driver !== undefined) {
        const driverName = (forklift_driver || '').trim();
        if (driverName) {
          await db.run('INSERT OR IGNORE INTO forklift_drivers (name) VALUES (?)', [driverName]);
        }
        await db.run('UPDATE queues SET forklift_driver = ? WHERE id = ?', [driverName || null, bay.current_queue_id]);
      }

      if (customer_name !== undefined) {
        const cleanCustomer = (customer_name || '').trim();
        if (cleanCustomer) {
          await rememberPlateCustomer(queue?.plate_number || '', cleanCustomer);
        }
        await db.run('UPDATE queues SET customer_name = ? WHERE id = ?', [cleanCustomer || null, bay.current_queue_id]);
      }

      await broadcastFreshState(false);
      return jsonResponse(200, { success: true });
    }

    // 10. Complete Loading (+ Pallets Issued & optional late Pallets Returned)
    if (pathname === '/api/bay/complete') {
      const { bay_id, customer_name, pallets_issued, pallets_returned, pallet_note } = data;
      const bay = await db.get('SELECT * FROM bays WHERE id = ?', [bay_id]);
      if (!bay) {
        return jsonResponse(404, { error: 'ไม่พบช่องโหลด' });
      }

      const issuedQty = Math.max(0, parseInt(pallets_issued || 0, 10) || 0);
      const lateReturnQty = Math.max(0, parseInt(pallets_returned || 0, 10) || 0);

      let queue = null;
      if (bay.current_queue_id) {
        queue = await db.get('SELECT * FROM queues WHERE id = ?', [bay.current_queue_id]);
      }

      const resolvedCustomer = (customer_name !== undefined && customer_name !== null && String(customer_name).trim() !== ''
        ? String(customer_name).trim()
        : (queue?.customer_name || '').trim());

      if ((issuedQty > 0 || lateReturnQty > 0) && !resolvedCustomer) {
        return jsonResponse(400, { error: 'กรุณาระบุชื่อลูกค้า/สายส่ง ก่อนบันทึกจำนวนพาเลท' });
      }

      const now = getNowString();

      // Atomic guard: claim bay completion FIRST so double-clicks can NEVER create duplicate pallet records
      if (bay.current_queue_id) {
        const claim = await db.run(
          `UPDATE bays SET status = 'IDLE', current_queue_id = NULL, updated_at = ? WHERE id = ? AND current_queue_id = ?`,
          [now, bay_id, bay.current_queue_id]
        );
        if (claim.changes === 0) {
          return jsonResponse(200, { success: true, duplicateIgnored: true });
        }
      } else {
        await db.run(
          `UPDATE bays SET status = 'IDLE', current_queue_id = NULL, updated_at = ? WHERE id = ?`,
          [now, bay_id]
        );
      }

      if (queue) {
        if (resolvedCustomer && issuedQty === 0 && lateReturnQty === 0) {
          await rememberPlateCustomer(queue.plate_number || '', resolvedCustomer);
        }

        if (lateReturnQty > 0) {
          await recordPalletTransaction({
            customer_name: resolvedCustomer,
            plate_number: queue.plate_number || '',
            queue_id: queue.id,
            queue_number: queue.queue_number || '',
            tx_type: 'RETURN',
            qty: lateReturnQty,
            recorded_by: queue.forklift_driver || 'เจ้าหน้าที่คลัง',
            note: (pallet_note || '').trim() || `คืนพาเลท (${bay.name})`
          });
        }

        if (issuedQty > 0) {
          const existingOut = await db.get(
            "SELECT id FROM pallet_transactions WHERE queue_id = ? AND tx_type = 'OUT' LIMIT 1",
            [queue.id]
          );
          if (!existingOut) {
            await recordPalletTransaction({
              customer_name: resolvedCustomer,
              plate_number: queue.plate_number || '',
              queue_id: queue.id,
              queue_number: queue.queue_number || '',
              tx_type: 'OUT',
              qty: issuedQty,
              recorded_by: queue.forklift_driver || 'เจ้าหน้าที่คลัง',
              note: (pallet_note || '').trim() || `ขึ้นสินค้ารอบคิว ${queue.queue_number} (${bay.name})`
            });
          }
        }

        await db.run(
          `UPDATE queues
           SET status = 'COMPLETED', completed_at = ?, customer_name = ?,
               pallets_returned = COALESCE(pallets_returned, 0) + ?,
               pallets_issued = ?
           WHERE id = ?`,
          [now, resolvedCustomer || null, lateReturnQty, issuedQty, queue.id]
        );
      }

      await broadcastFreshState(true);
      return jsonResponse(200, { success: true });
    }

    // 11. Skip Bay
    if (pathname === '/api/bay/skip') {
      const { bay_id } = data;
      const bay = await db.get('SELECT * FROM bays WHERE id = ?', [bay_id]);
      if (!bay || !bay.current_queue_id) {
        return jsonResponse(400, { error: 'ไม่มีคิวที่เรียกอยู่ในช่องนี้' });
      }

      const now = getNowString();
      await db.batch([
        { sql: "UPDATE queues SET status = 'SKIPPED' WHERE id = ?", params: [bay.current_queue_id] },
        { sql: `UPDATE bays SET status = 'IDLE', current_queue_id = NULL, updated_at = ? WHERE id = ?`, params: [now, bay_id] }
      ]);

      await broadcastFreshState(false);
      return jsonResponse(200, { success: true });
    }

    // 12.1 Update Customer / Destination on a Queue (by Staff)
    if (pathname === '/api/queue/update_customer') {
      const { queue_id, customer_name } = data;
      const queue = await db.get('SELECT * FROM queues WHERE id = ?', [queue_id]);
      if (!queue) {
        return jsonResponse(404, { error: 'ไม่พบหมายเลขคิว' });
      }
      const cleanCustomer = (customer_name || '').trim();
      if (cleanCustomer) {
        await rememberPlateCustomer(queue.plate_number || '', cleanCustomer);
      }
      await db.run('UPDATE queues SET customer_name = ? WHERE id = ?', [cleanCustomer || null, queue_id]);
      await broadcastFreshState(false);
      return jsonResponse(200, { success: true });
    }

    // 12. Cancel Queue
    if (pathname === '/api/queue/cancel') {
      const { queue_id } = data;
      const queue = await db.get('SELECT * FROM queues WHERE id = ?', [queue_id]);
      if (!queue) {
        return jsonResponse(404, { error: 'ไม่พบหมายเลขคิว' });
      }

      await db.run("UPDATE queues SET status = 'CANCELLED' WHERE id = ?", [queue_id]);

      if (queue.assigned_bay_id) {
        await db.run(
          `UPDATE bays SET status = 'IDLE', current_queue_id = NULL, updated_at = ?
           WHERE id = ? AND current_queue_id = ?`,
          [getNowString(), queue.assigned_bay_id, queue_id]
        );
      }

      await broadcastFreshState(false);
      return jsonResponse(200, { success: true });
    }

    // 13. Repeat Announcement
    if (pathname === '/api/bay/announce') {
      const { bay_id } = data;
      const bay = await db.get(
        `SELECT b.*, q.queue_number, q.plate_number
         FROM bays b
         JOIN queues q ON b.current_queue_id = q.id
         WHERE b.id = ?`,
        [bay_id]
      );

      if (!bay) {
        return jsonResponse(400, { error: 'ไม่มีคิวที่ถูกเรียกอยู่ในช่องนี้' });
      }

      const voiceText = bay.zone_id === 1
        ? `ขอเชิญคิว ${bay.queue_number} ทะเบียน ${bay.plate_number} เข้าจุดที่หนึ่ง ${bay.name} ค่ะ`
        : `ขอเชิญคิว ${bay.queue_number} ทะเบียน ${bay.plate_number} เข้าจุดที่สอง ช่องเทรลเลอร์ ค่ะ`;

      broadcastEvent('VOICE_ANNOUNCEMENT', {
        voiceText,
        queueNumber: bay.queue_number,
        plateNumber: bay.plate_number,
        bayName: bay.name,
        zoneName: bay.zone_name
      });

      return jsonResponse(200, { success: true });
    }

    // 14. Reset Daily (ONLY clears queues/bays/daily_counter — NEVER deletes pallet ledger or customers!)
    if (pathname === '/api/system/reset') {
      await db.batch([
        { sql: "UPDATE bays SET status = 'IDLE', current_queue_id = NULL" },
        { sql: 'DELETE FROM queues' },
        { sql: 'DELETE FROM daily_counter' }
      ]);
      await broadcastFreshState(false);
      return jsonResponse(200, {
        success: true,
        message: 'ล้างข้อมูลคิวเริ่มวันใหม่เรียบร้อย (ยอดค้างพาเลทและรายชื่อสายส่งยังคงอยู่ครบถ้วน)'
      });
    }

    // --- PALLET POST ENDPOINTS ---

    // 15. Manual Pallet Transaction (OUT / RETURN / ADJUST)
    if (pathname === '/api/pallets/transaction') {
      // Guard against rapid double-click within 5 seconds with identical payload
      const recentDup = await db.get(
        `SELECT id, created_at FROM pallet_transactions
         WHERE customer_name = ? AND tx_type = ? AND abs_qty = ? AND COALESCE(plate_number, '') = ?
         ORDER BY id DESC LIMIT 1`,
        [
          (data.customer_name || '').trim(),
          data.tx_type || '',
          Math.abs(parseInt(data.qty || 0, 10) || 0),
          (data.plate_number || '').trim()
        ]
      );
      if (recentDup && recentDup.created_at) {
        const lastDt = parseSqliteDate(recentDup.created_at);
        const nowDt = parseSqliteDate(getNowString());
        if (lastDt && nowDt && Math.abs(nowDt.getTime() - lastDt.getTime()) <= 5000) {
          return jsonResponse(200, { success: true, duplicateIgnored: true });
        }
      }

      const result = await recordPalletTransaction({
        customer_name: data.customer_name,
        plate_number: data.plate_number,
        queue_id: data.queue_id || null,
        queue_number: data.queue_number || '',
        tx_type: data.tx_type,
        qty: data.qty,
        recorded_by: data.recorded_by,
        note: data.note,
        tx_date: data.tx_date || ''
      });

      await broadcastFreshState(true);
      return jsonResponse(201, { success: true, transaction: result });
    }

    // 16. Delete Accidental Pallet Transaction
    if (pathname === '/api/pallets/transaction/delete') {
      const id = parseInt(data.id, 10);
      if (!id) return jsonResponse(400, { error: 'ไม่พบรหัสรายการ' });
      const existing = await db.get('SELECT * FROM pallet_transactions WHERE id = ?', [id]);
      if (!existing) return jsonResponse(404, { error: 'ไม่พบรายการที่ต้องการลบ' });

      await db.run('DELETE FROM pallet_transactions WHERE id = ?', [id]);
      await broadcastFreshState(true);
      return jsonResponse(200, { success: true });
    }

    // 17. Create or Update Customer
    if (pathname === '/api/pallets/customer') {
      const name = (data.name || '').trim();
      if (!name) return jsonResponse(400, { error: 'กรุณาระบุชื่อลูกค้า/สายส่ง' });

      await ensureCustomer(name, data.phone !== undefined ? data.phone : null, data.note !== undefined ? data.note : null);
      if (data.plate_number && data.plate_number.trim()) {
        await rememberPlateCustomer(data.plate_number, name);
      }

      await broadcastFreshState(true);
      return jsonResponse(200, { success: true });
    }

    // 18. Master Dropdown Lists (Add / Delete: customer, forklift, receiver)
    if (pathname === '/api/master/add') {
      const { list_type, name } = data;
      const cleanName = (name || '').trim();
      if (!cleanName) return jsonResponse(400, { error: 'กรุณาระบุชื่อที่ต้องการเพิ่ม' });

      if (list_type === 'customer') {
        await ensureCustomer(cleanName);
      } else if (list_type === 'forklift') {
        await db.run('INSERT OR IGNORE INTO forklift_drivers (name) VALUES (?)', [cleanName]);
      } else if (list_type === 'receiver') {
        await db.run('INSERT OR IGNORE INTO return_receivers (name) VALUES (?)', [cleanName]);
      } else {
        return jsonResponse(400, { error: 'ประเภท list_type ไม่ถูกต้อง' });
      }

      await broadcastFreshState(true);
      return jsonResponse(200, { success: true, name: cleanName });
    }

    if (pathname === '/api/master/delete') {
      const { list_type, name } = data;
      const cleanName = (name || '').trim();
      if (!cleanName) return jsonResponse(400, { error: 'กรุณาระบุชื่อที่ต้องการลบ' });

      if (list_type === 'customer') {
        const txCheck = await db.get('SELECT COUNT(*) as cnt FROM pallet_transactions WHERE customer_name = ?', [cleanName]);
        if (txCheck && Number(txCheck.cnt) > 0) {
          return jsonResponse(400, { error: `ไม่สามารถลบ "${cleanName}" ได้ เนื่องจากมีประวัติพาเลทอยู่ในระบบแล้ว (${txCheck.cnt} รายการ)` });
        }
        await db.batch([
          { sql: 'DELETE FROM customers WHERE name = ?', params: [cleanName] },
          { sql: 'DELETE FROM plate_customer_map WHERE customer_name = ?', params: [cleanName] }
        ]);
      } else if (list_type === 'forklift') {
        await db.run('DELETE FROM forklift_drivers WHERE name = ?', [cleanName]);
      } else if (list_type === 'receiver') {
        await db.run('DELETE FROM return_receivers WHERE name = ?', [cleanName]);
      } else {
        return jsonResponse(400, { error: 'ประเภท list_type ไม่ถูกต้อง' });
      }

      await broadcastFreshState(true);
      return jsonResponse(200, { success: true });
    }

    // --- BACKUP RESTORE API ---
    if (pathname === '/api/backup/restore') {
      const mode = data.mode === 'replace' ? 'replace' : 'merge';
      const backup = data.backup || data;
      const d = backup.data || backup;

      if (!d || typeof d !== 'object') {
        return jsonResponse(400, { error: 'รูปแบบไฟล์สำรองไม่ถูกต้อง' });
      }

      const statements = [];

      if (mode === 'replace') {
        statements.push({ sql: 'DELETE FROM pallet_transactions' });
        statements.push({ sql: 'DELETE FROM plate_customer_map' });
        statements.push({ sql: 'DELETE FROM customers' });
      }

      if (Array.isArray(d.customers)) {
        for (const c of d.customers) {
          if (!c.name) continue;
          statements.push({
            sql: `INSERT INTO customers (name, phone, note, created_at) VALUES (?, ?, ?, ?)
                  ON CONFLICT(name) DO UPDATE SET phone = COALESCE(excluded.phone, phone), note = COALESCE(excluded.note, note)`,
            params: [c.name, c.phone || null, c.note || null, c.created_at || getNowString()]
          });
        }
      }

      if (Array.isArray(d.plate_customer_map)) {
        for (const pm of d.plate_customer_map) {
          if (!pm.plate_norm || !pm.customer_name) continue;
          statements.push({
            sql: `INSERT INTO plate_customer_map (plate_norm, plate_display, customer_name, updated_at) VALUES (?, ?, ?, ?)
                  ON CONFLICT(plate_norm) DO UPDATE SET plate_display = excluded.plate_display, customer_name = excluded.customer_name, updated_at = excluded.updated_at`,
            params: [pm.plate_norm, pm.plate_display || pm.plate_norm, pm.customer_name, pm.updated_at || getNowString()]
          });
        }
      }

      if (Array.isArray(d.forklift_drivers)) {
        for (const fd of d.forklift_drivers) {
          const name = typeof fd === 'string' ? fd : fd.name;
          if (!name) continue;
          statements.push({
            sql: 'INSERT OR IGNORE INTO forklift_drivers (name) VALUES (?)',
            params: [name]
          });
        }
      }

      if (Array.isArray(d.return_receivers)) {
        for (const rr of d.return_receivers) {
          const name = typeof rr === 'string' ? rr : rr.name;
          if (!name) continue;
          statements.push({
            sql: 'INSERT OR IGNORE INTO return_receivers (name) VALUES (?)',
            params: [name]
          });
        }
      }

      if (Array.isArray(d.pallet_transactions)) {
        for (const tx of d.pallet_transactions) {
          if (!tx.customer_name || !tx.tx_type) continue;
          if (mode === 'replace' && tx.id) {
            statements.push({
              sql: `INSERT INTO pallet_transactions (id, customer_name, plate_number, queue_number, queue_id, tx_type, qty, abs_qty, recorded_by, note, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              params: [
                tx.id, tx.customer_name, tx.plate_number || null, tx.queue_number || null,
                tx.queue_id || null, tx.tx_type, Number(tx.qty || 0), Math.abs(Number(tx.abs_qty || tx.qty || 0)),
                tx.recorded_by || null, tx.note || null, tx.created_at || getNowString()
              ]
            });
          } else {
            // Merge mode: avoid exact duplicates using created_at + customer + qty + tx_type
            statements.push({
              sql: `INSERT INTO pallet_transactions (customer_name, plate_number, queue_number, queue_id, tx_type, qty, abs_qty, recorded_by, note, created_at)
                    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                    WHERE NOT EXISTS (
                      SELECT 1 FROM pallet_transactions
                      WHERE customer_name = ? AND created_at = ? AND tx_type = ? AND qty = ?
                    )`,
              params: [
                tx.customer_name, tx.plate_number || null, tx.queue_number || null,
                tx.queue_id || null, tx.tx_type, Number(tx.qty || 0), Math.abs(Number(tx.abs_qty || tx.qty || 0)),
                tx.recorded_by || null, tx.note || null, tx.created_at || getNowString(),
                tx.customer_name, tx.created_at || '', tx.tx_type, Number(tx.qty || 0)
              ]
            });
          }
        }
      }

      await db.batch(statements);
      await broadcastFreshState(true);

      return jsonResponse(200, {
        success: true,
        message: `กู้คืนข้อมูลเรียบร้อย (${mode === 'replace' ? 'แทนที่ทั้งหมด' : 'ผสานข้อมูล'})`,
        restored: {
          customers: Array.isArray(d.customers) ? d.customers.length : 0,
          pallet_transactions: Array.isArray(d.pallet_transactions) ? d.pallet_transactions.length : 0
        }
      });
    }

    // --- GOOGLE SHEETS SETTINGS & SYNC ---
    if (pathname === '/api/settings/sheets') {
      if (data.webhookUrl !== undefined) {
        await setSetting('google_sheet_webhook_url', String(data.webhookUrl || '').trim());
      }
      if (data.autoSync !== undefined) {
        await setSetting('auto_sync_sheets', data.autoSync ? '1' : '0');
      }
      return jsonResponse(200, { success: true, config: await getSheetsConfig() });
    }

    if (pathname === '/api/settings/sheets/sync') {
      const summary = await getPalletSummaryData();
      const allTx = await db.all('SELECT * FROM pallet_transactions ORDER BY id ASC');
      const result = await pushToGoogleSheets({
        event: 'FULL_SNAPSHOT',
        synced_at: getNowString(),
        kpi: summary.kpi,
        customers: summary.customers,
        transactions: allTx.map(r => ({
          ...r,
          tx_type_label: TX_TYPE_LABELS[r.tx_type] || r.tx_type
        }))
      });
      return jsonResponse(result.ok ? 200 : 400, { ...result, config: await getSheetsConfig() });
    }

    return jsonResponse(404, { error: 'API Endpoint not found' });
  } catch (err) {
    console.error('API Error:', pathname, err);
    return jsonResponse(400, { error: err.message || 'เกิดข้อผิดพลาดภายในระบบ' });
  }
}

// --- Static File Server (Restricted to Frontend Assets Only) ---
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const ALLOWED_STATIC_FILES = new Set([
  '/index.html',
  '/staff.html',
  '/tv.html',
  '/qr.html',
  '/report.html',
  '/pallets.html',
  '/style.css'
]);

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (parsedUrl.pathname.startsWith('/api/')) {
    return handleApi(req, res, parsedUrl);
  }

  let filePath = parsedUrl.pathname;
  if (filePath === '/' || filePath === '/driver') {
    filePath = '/index.html';
  } else if (filePath === '/staff' || filePath === '/admin') {
    filePath = '/staff.html';
  } else if (filePath === '/tv' || filePath === '/board') {
    filePath = '/tv.html';
  } else if (filePath === '/qr' || filePath === '/qrcode') {
    filePath = '/qr.html';
  } else if (filePath === '/report' || filePath === '/reports') {
    filePath = '/report.html';
  } else if (filePath === '/pallets' || filePath === '/pallet') {
    filePath = '/pallets.html';
  }

  if (!ALLOWED_STATIC_FILES.has(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found - ไม่พบหน้าที่ต้องการ');
  }

  let absolutePath = path.join(PUBLIC_DIR, filePath);
  if (!fs.existsSync(absolutePath)) {
    absolutePath = path.join(__dirname, filePath);
  }

  fs.stat(absolutePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found - ไม่พบหน้าที่ต้องการ');
    }

    const ext = path.extname(absolutePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(absolutePath).pipe(res);
  });
});

// --- Start Server ---
initDatabase()
  .then(() => {
    server.listen(PORT, '0.0.0.0', () => {
      const localIp = getLocalIP();
      console.log('========================================================');
      console.log('   🚚 ระบบจัดการคิวรถขนส่งสินค้า & คุมพาเลทไม้เช่า      ');
      console.log('========================================================');
      console.log(`🗄️  ฐานข้อมูล: ${db.mode === 'turso' ? '☁️ Turso Cloud SQLite (ข้อมูลไม่หาย)' : '💾 Local SQLite (database.sqlite)'}`);
      console.log(`📡 Server กำลังทำงานที่:`);
      console.log(`   - บนเครื่องนี้ (Local):       http://localhost:${PORT}`);
      console.log(`   - มือถือ/อุปกรณ์ใน Wi-Fi:   http://${localIp}:${PORT}`);
      console.log('--------------------------------------------------------');
      console.log(`📱 สำหรับคนขับสแกนรับคิว:     http://${localIp}:${PORT}/`);
      console.log(`🖥️  สำหรับเจ้าหน้าที่คลัง:       http://localhost:${PORT}/staff`);
      console.log(`🪵  สำหรับคุมพาเลทไม้เช่า:      http://localhost:${PORT}/pallets`);
      console.log(`📺 สำหรับจอ TV หน้าลานจอด:      http://localhost:${PORT}/tv`);
      console.log(`📊 สำหรับดูรายงานประวัติ:       http://localhost:${PORT}/report`);
      console.log(`🖨️  หน้าพิมพ์ป้าย QR Code:       http://localhost:${PORT}/qr`);
      console.log('========================================================');
    });
  })
  .catch(err => {
    console.error('❌ ไม่สามารถเชื่อมต่อฐานข้อมูลได้:', err);
    process.exit(1);
  });
