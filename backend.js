/**
 * ╔══════════════════════════════════════════════════════╗
 *  BESO'S COACHING — Backend Server
 *  Node.js + Express + SQLite + Telegram Bot
 * ╚══════════════════════════════════════════════════════╝
 *
 * SETUP:
 *   1.  npm install express multer cors dotenv better-sqlite3 node-fetch form-data
 *   2.  Create .env  (see bottom of this file for template)
 *   3.  node backend.js
 *
 * TELEGRAM BOT COMMANDS (send in your bot chat):
 *   /points <clientId> <amount>    → SET points for a client (overwrites)
 *   /addpoints <clientId> <amount> → ADD points to existing balance
 *   /subpoints <clientId> <amount> → SUBTRACT points
 *   /getpoints <clientId>          → GET current points
 *   /clients                       → List last 20 registered clients
 *   /orders                        → List last 20 orders
 *
 * CLIENT ID FORMAT:  BESSO-<timestamp>-<random>
 *   Example:         BESSO-LZYX4K-A3F2G
 */

'use strict';

const express  = require('express');
const multer   = require('multer');
const cors     = require('cors');
const path     = require('path');
const fs       = require('fs');
const Database = require('better-sqlite3');

// ── Dynamic import shim for node-fetch ───────────────────
const fetch    = (...a) => import('node-fetch').then(({ default: f }) => f(...a));
const FormData = require('form-data');

// ─────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────
const PORT       = process.env.PORT             || 3000;
const BOT_TOKEN  = '7626130508:AAHMhRGJRLbtXMBQhbVVu8_hHWX5KO03Nlk';
const CHAT_ID    = '1325821426';
const ADMIN_IDS  = ['1325821426']; // ← Telegram user IDs للأدمن
const TG_BASE    = `https://api.telegram.org/bot${BOT_TOKEN}`;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const DB_PATH    = path.join(__dirname, 'beso.db');

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ─────────────────────────────────────────────────────────
// DATABASE (SQLite)
// ─────────────────────────────────────────────────────────
const db = new Database(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS clients (
    client_id   TEXT PRIMARY KEY,
    ip          TEXT,
    points      INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS orders (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id     TEXT NOT NULL,
    name          TEXT NOT NULL,
    contact       TEXT NOT NULL,
    contact_method TEXT NOT NULL,
    package       TEXT NOT NULL,
    base_price    INTEGER NOT NULL,
    discount_pct  INTEGER NOT NULL DEFAULT 0,
    final_price   INTEGER NOT NULL,
    proof_path    TEXT,
    tg_message_id INTEGER,
    lang          TEXT DEFAULT 'en',
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY(client_id) REFERENCES clients(client_id)
  );

  CREATE TABLE IF NOT EXISTS point_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id  TEXT NOT NULL,
    delta      INTEGER NOT NULL,
    reason     TEXT,
    admin_id   TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Prepared statements
const stmts = {
  upsertClient : db.prepare(`INSERT OR IGNORE INTO clients (client_id, ip) VALUES (?, ?)`),
  getClient    : db.prepare(`SELECT * FROM clients WHERE client_id = ?`),
  setPoints    : db.prepare(`UPDATE clients SET points = ? WHERE client_id = ?`),
  addPoints    : db.prepare(`UPDATE clients SET points = MAX(0, points + ?) WHERE client_id = ?`),
  insertOrder  : db.prepare(`
    INSERT INTO orders (client_id,name,contact,contact_method,package,base_price,discount_pct,final_price,proof_path,tg_message_id,lang)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `),
  logPoints    : db.prepare(`INSERT INTO point_logs (client_id,delta,reason,admin_id) VALUES (?,?,?,?)`),
  lastClients  : db.prepare(`SELECT client_id, ip, points, created_at FROM clients ORDER BY created_at DESC LIMIT 20`),
  lastOrders   : db.prepare(`SELECT o.id,o.client_id,o.name,o.package,o.final_price,o.created_at FROM orders o ORDER BY created_at DESC LIMIT 20`),
};

// ─────────────────────────────────────────────────────────
// EXPRESS APP
// ─────────────────────────────────────────────────────────
const app = express();

app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve frontend from /public folder (put index.html there)
app.use(express.static(path.join(__dirname, 'public')));

// ── Multer ────────────────────────────────────────────────
const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) =>
    cb(null, ['image/jpeg','image/png','image/jpg','image/webp'].includes(file.mimetype)),
});

// ─────────────────────────────────────────────────────────
// TELEGRAM HELPERS
// ─────────────────────────────────────────────────────────
async function tgSend(chatId, text, extra = {}) {
  return fetch(`${TG_BASE}/sendMessage`, {
    method : 'POST',
    headers: { 'Content-Type': 'application/json' },
    body   : JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', ...extra }),
  }).then(r => r.json());
}

async function tgSendPhoto(chatId, filePath, caption) {
  const fd = new FormData();
  fd.append('chat_id', chatId);
  fd.append('caption', caption);
  fd.append('parse_mode', 'HTML');
  fd.append('photo', fs.createReadStream(filePath));
  return fetch(`${TG_BASE}/sendPhoto`, { method: 'POST', body: fd, headers: fd.getHeaders() }).then(r => r.json());
}

function isAdmin(telegramId) {
  if (!ADMIN_IDS.length) return false; // deny all if no admins configured
  return ADMIN_IDS.includes(String(telegramId));
}

const PKG = {
  starter  : { en: 'GRINDER',  ar: 'الجراندر'  },
  warrior  : { en: 'WARRIOR',  ar: 'الوارير'   },
  platinum : { en: 'PLATINUM', ar: 'البلاتنيوم' },
};

// ─────────────────────────────────────────────────────────
// API ROUTES
// ─────────────────────────────────────────────────────────

/** GET /api/health */
app.get('/api/health', (_req, res) => res.json({ status: 'ok', ts: new Date() }));

/**
 * GET /api/points/:clientId
 * Returns current points for a client (creates record if new)
 */
app.get('/api/points/:clientId', (req, res) => {
  const { clientId } = req.params;
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'unknown';

  stmts.upsertClient.run(clientId, ip);
  const row = stmts.getClient.get(clientId);
  res.json({ clientId, points: row ? row.points : 0 });
});

/**
 * POST /api/order
 * Multipart: name, contact, contactMethod, package, clientId, points,
 *            discount, finalPrice, lang, proof (file)
 */
app.post('/api/order', upload.single('proof'), async (req, res) => {
  const {
    name, contact, contactMethod, package: pkg,
    clientId, points, discount, finalPrice, lang,
  } = req.body;
  const proof = req.file;

  // Validate
  const errs = [];
  if (!name?.trim())    errs.push('name required');
  if (!contact?.trim()) errs.push('contact required');
  if (!pkg || !PKG[pkg]) errs.push('invalid package');
  if (!proof)           errs.push('proof image required');
  if (errs.length) {
    if (proof) fs.unlink(proof.path, () => {});
    return res.status(400).json({ success: false, errors: errs });
  }

  // Upsert client
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'unknown';
  if (clientId) stmts.upsertClient.run(clientId, ip);

  // Compose Telegram caption
  const pkgDisplay = PKG[pkg]?.[lang === 'ar' ? 'ar' : 'en'] || pkg.toUpperCase();
  const discLine   = parseInt(discount) > 0
    ? `\n🏷 <b>Discount:</b> ${discount}% (pts: ${points})`
    : '';

  const caption = [
    `🔥 <b>NEW ORDER — Besso's Coaching</b>`,
    ``,
    `👤 <b>Client:</b> ${name.trim()}`,
    `${contactMethod === 'telegram' ? '✈️' : '📱'} <b>${contactMethod === 'telegram' ? 'Telegram' : 'WhatsApp'}:</b> ${contact.trim()}`,
    `📦 <b>Package:</b> ${pkgDisplay}`,
    `💰 <b>Amount:</b> ${finalPrice} EGP / month` + discLine,
    `🆔 <b>Client ID:</b> <code>${clientId || 'N/A'}</code>`,
    ``,
    `⏱ Reply within 30 min — الرد خلال 30 دقيقة`,
  ].join('\n');

  let tgMsgId = null;
  try {
    const tgRes = await tgSendPhoto(CHAT_ID, proof.path, caption);
    if (tgRes.ok) tgMsgId = tgRes.result.message_id;
    else console.error('TG error:', JSON.stringify(tgRes));
  } catch (e) { console.error('TG send failed:', e.message); }

  // Save to DB
  const basePrices = { starter: 250, warrior: 500, platinum: 1000 };
  stmts.insertOrder.run(
    clientId || 'unknown', name.trim(), contact.trim(), contactMethod,
    pkg, basePrices[pkg] || 0, parseInt(discount) || 0,
    parseInt(finalPrice) || 0, proof.path, tgMsgId, lang || 'en',
  );

  // Cleanup file after send
  setTimeout(() => fs.unlink(proof.path, () => {}), 10000);

  res.json({
    success  : true,
    message  : 'Order received. Captain Ahmed will contact you within 30 minutes.',
    messageAr: 'تم الاستلام. كابتن أحمد هيتواصل معاك خلال 30 دقيقة.',
    tgMsgId,
  });
});

// ─────────────────────────────────────────────────────────
// TELEGRAM WEBHOOK (Bot commands for admin)
// ─────────────────────────────────────────────────────────

/**
 * POST /webhook/<BOT_TOKEN>
 * Register with: https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://yourdomain.com/webhook/<TOKEN>
 */
app.post(`/webhook/${BOT_TOKEN}`, async (req, res) => {
  res.sendStatus(200); // always ack quickly

  const update = req.body;
  const msg    = update?.message;
  if (!msg || !msg.text) return;

  const fromId  = String(msg.from?.id);
  const chatId  = String(msg.chat?.id);
  const text    = msg.text.trim();

  // DEBUG: مؤقت — شيل السطرين دول بعد ما تعرف الـ ID بتاعك
  console.log(`[WEBHOOK] fromId=${fromId} chatId=${chatId} text=${text}`);
  await tgSend(chatId, `🔍 Your ID: <code>${fromId}</code>`);

  if (!isAdmin(fromId)) {
    await tgSend(chatId, '❌ Unauthorized. Your ID: ' + fromId);
    return;
  }

  // Parse command
  const [cmd, arg1, arg2] = text.split(/\s+/);

  // ── /points <clientId> <amount>  (SET) ──────────────────
  if (cmd === '/points') {
    if (!arg1 || !arg2 || isNaN(arg2)) {
      return tgSend(chatId, 'Usage: /points &lt;clientId&gt; &lt;amount&gt;');
    }
    const pts = parseInt(arg2);
    stmts.upsertClient.run(arg1, 'admin-set');
    stmts.setPoints.run(pts, arg1);
    stmts.logPoints.run(arg1, pts, 'admin-set', fromId);
    const row = stmts.getClient.get(arg1);
    return tgSend(chatId,
      `✅ Points SET for <code>${arg1}</code>\n🏆 New balance: <b>${row?.points ?? pts}</b>`);
  }

  // ── /addpoints <clientId> <amount> ──────────────────────
  if (cmd === '/addpoints') {
    if (!arg1 || !arg2 || isNaN(arg2)) {
      return tgSend(chatId, 'Usage: /addpoints &lt;clientId&gt; &lt;amount&gt;');
    }
    const delta = parseInt(arg2);
    stmts.upsertClient.run(arg1, 'admin-add');
    stmts.addPoints.run(delta, arg1);
    stmts.logPoints.run(arg1, delta, 'admin-add', fromId);
    const row = stmts.getClient.get(arg1);
    return tgSend(chatId,
      `✅ Added <b>+${delta}</b> pts to <code>${arg1}</code>\n🏆 New balance: <b>${row?.points ?? '?'}</b>`);
  }

  // ── /subpoints <clientId> <amount> ──────────────────────
  if (cmd === '/subpoints') {
    if (!arg1 || !arg2 || isNaN(arg2)) {
      return tgSend(chatId, 'Usage: /subpoints &lt;clientId&gt; &lt;amount&gt;');
    }
    const delta = -Math.abs(parseInt(arg2));
    stmts.upsertClient.run(arg1, 'admin-sub');
    stmts.addPoints.run(delta, arg1);
    stmts.logPoints.run(arg1, delta, 'admin-sub', fromId);
    const row = stmts.getClient.get(arg1);
    return tgSend(chatId,
      `✅ Subtracted <b>${Math.abs(delta)}</b> pts from <code>${arg1}</code>\n🏆 New balance: <b>${row?.points ?? '?'}</b>`);
  }

  // ── /getpoints <clientId> ────────────────────────────────
  if (cmd === '/getpoints') {
    if (!arg1) return tgSend(chatId, 'Usage: /getpoints &lt;clientId&gt;');
    const row = stmts.getClient.get(arg1);
    if (!row) return tgSend(chatId, `❌ Client not found: <code>${arg1}</code>`);
    return tgSend(chatId,
      `🆔 <code>${arg1}</code>\n🏆 Points: <b>${row.points}</b>\n📅 Since: ${row.created_at}`);
  }

  // ── /clients ─────────────────────────────────────────────
  if (cmd === '/clients') {
    const rows = stmts.lastClients.all();
    if (!rows.length) return tgSend(chatId, 'No clients yet.');
    const lines = rows.map((r, i) =>
      `${i+1}. <code>${r.client_id}</code> — 🏆${r.points} pts — ${r.created_at.slice(0,10)}`
    ).join('\n');
    return tgSend(chatId, `<b>Last ${rows.length} Clients:</b>\n\n${lines}`);
  }

  // ── /orders ──────────────────────────────────────────────
  if (cmd === '/orders') {
    const rows = stmts.lastOrders.all();
    if (!rows.length) return tgSend(chatId, 'No orders yet.');
    const lines = rows.map((r, i) =>
      `${i+1}. <b>${r.name}</b> — ${r.package} — ${r.final_price}EGP — ${r.created_at.slice(0,10)}`
    ).join('\n');
    return tgSend(chatId, `<b>Last ${rows.length} Orders:</b>\n\n${lines}`);
  }

  // ── /help ────────────────────────────────────────────────
  if (cmd === '/help' || cmd === '/start') {
    return tgSend(chatId, [
      `<b>🏋️ Besso's Coaching — Admin Bot</b>`,
      ``,
      `/points &lt;id&gt; &lt;n&gt;    — SET points`,
      `/addpoints &lt;id&gt; &lt;n&gt; — ADD points`,
      `/subpoints &lt;id&gt; &lt;n&gt; — SUBTRACT points`,
      `/getpoints &lt;id&gt;    — GET points`,
      `/clients            — List clients`,
      `/orders             — List orders`,
    ].join('\n'));
  }

  await tgSend(chatId, `Unknown command. Send /help`);
});

// ─────────────────────────────────────────────────────────
// START
// ─────────────────────────────────────────────────────────
if (!BOT_TOKEN || !CHAT_ID) {
  console.error('\n❌  FATAL: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set in .env');
  console.error('   Create a .env file — see template at the bottom of this file.\n');
  process.exit(1);
}

if (!ADMIN_IDS.length) {
  console.warn('⚠️  WARNING: TELEGRAM_ADMIN_IDS not set — bot will reject all commands!');
  console.warn('   Add your Telegram user ID to .env: TELEGRAM_ADMIN_IDS=123456789\n');
}

/**
 * GET /setup-webhook?url=https://yourdomain.com
 * One-time call to register the webhook with Telegram.
 * Example: curl "http://localhost:3000/setup-webhook?url=https://yourdomain.com"
 */
app.get('/setup-webhook', async (req, res) => {
  const base = req.query.url || `${req.protocol}://${req.get('host')}`;
  const webhookUrl = `${base}/webhook/${BOT_TOKEN}`;
  try {
    const r = await fetch(`${TG_BASE}/setWebhook`, {
      method : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body   : JSON.stringify({ url: webhookUrl }),
    }).then(r => r.json());
    res.json({ webhookUrl, telegram: r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


  console.log(`\n✅  Besso's Coaching backend — port ${PORT}`);
  console.log(`   Health : http://localhost:${PORT}/api/health`);
  console.log(`   Webhook: POST /webhook/${BOT_TOKEN ? '***' : '<TOKEN>'}\n`);
});

/*
 ┌──────────────────────────────────────────────────────┐
 │  .env  template — create this file next to backend.js │
 └──────────────────────────────────────────────────────┘
TELEGRAM_BOT_TOKEN=7xxxxxxxxx:AAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TELEGRAM_CHAT_ID=-100xxxxxxxxxxxx
TELEGRAM_ADMIN_IDS=123456789,987654321
PORT=3000
ALLOWED_ORIGIN=https://yourdomain.com
*/
