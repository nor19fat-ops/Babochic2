// Serveur léger : sert l'application, garde le tableau, lit les photos via l'API Claude.
// Aucune dépendance : Node 18+ seulement.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const API_KEY = process.env.ANTHROPIC_API_KEY || '';
const API_BASE = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const WORKERS = (process.env.WORKERS || 'cnc1,cnc2').split(',').map(s => s.trim()).filter(Boolean);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MAX_PER_DAY = parseInt(process.env.MAX_EXTRACT_PER_DAY || '200', 10);
const PUBLIC_DIR = __dirname;
const STATIC = new Set(['index.html', 'sw.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']);
const ROWS_FILE = path.join(DATA_DIR, 'rows.json');

/* ---------- storage (one JSON file, written atomically) ---------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
let rows = [];
try { rows = JSON.parse(fs.readFileSync(ROWS_FILE, 'utf8')); } catch (e) { rows = []; }
let writing = Promise.resolve();
function persist() {
  const snapshot = JSON.stringify(rows);
  writing = writing.then(() => {
    const tmp = ROWS_FILE + '.tmp';
    return fs.promises.writeFile(tmp, snapshot).then(() => fs.promises.rename(tmp, ROWS_FILE));
  }).catch(err => console.error('write failed', err));
  return writing;
}

const FIELDS = ['ofNumber', 'orderDate', 'workshop', 'operator', 'note', 'code', 'designation', 'unit', 'qty', 'capturedDate', 'addedBy'];
function clean(v, n) { return String(v == null ? '' : v).slice(0, n || 400).trim(); }

/* ---------- helpers ---------- */
function send(res, code, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, headers || {}));
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function authorized(req) {
  if (!APP_PASSWORD) return true;
  const given = Buffer.from(String(req.headers['x-app-key'] || ''));
  const want = Buffer.from(APP_PASSWORD);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}
function userName(req) {
  try { return clean(decodeURIComponent(String(req.headers['x-user'] || '')), 40); } catch (e) { return ''; }
}

/* ---------- limits on photo reading (protects the API bill) ---------- */
const hits = new Map();
let day = new Date().toDateString(), dayCount = 0;
function allowExtract(ip) {
  const today = new Date().toDateString();
  if (today !== day) { day = today; dayCount = 0; }
  if (dayCount >= MAX_PER_DAY) return 'daily';
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (arr.length >= 15) return 'minute';
  arr.push(now); hits.set(ip, arr); dayCount++;
  return null;
}

const PROMPT = 'الصورة لورقة "ORDRE DE FABRICATION" (أمر تصنيع) قد تكون مقلوبة أو مدارة. استخرج الحقول بدقة كما هي مكتوبة دون ترجمة أو تعديل. ' +
  'أعد JSON فقط بالشكل: {"ofNumber":"رقم N° O.F.","orderDate":"تاريخ الأمر (Date) كما هو مكتوب","workshop":"Atelier","operator":"Opérateur","note":"Observation",' +
  '"items":[{"code":"Code Article","designation":"Designation كاملة","unit":"Unité","qty":"Quantité"}]}. ' +
  'items فيه عنصر لكل سطر مادة في الجدول. إن لم يظهر حقل فاجعل قيمته نصا فارغا. لا تضف أي نص خارج JSON.';

async function extract(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw Object.assign(new Error('bad image'), { status: 400 });
  if (!API_KEY) throw Object.assign(new Error('no key'), { status: 500, code: 'no_key' });
  const r = await fetch(API_BASE + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL, max_tokens: 1500,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } },
        { type: 'text', text: PROMPT }] }]
    }),
    signal: AbortSignal.timeout(60000)
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    console.error('Claude API', r.status, detail.slice(0, 300));
    const code = r.status === 401 ? 'bad_key' : r.status === 429 ? 'busy' : (r.status === 400 && /credit|balance/i.test(detail)) ? 'credit' : 'api';
    throw Object.assign(new Error('api'), { status: 502, code });
  }
  const j = await r.json();
  const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw Object.assign(new Error('parse'), { status: 502, code: 'parse' });
  const d = JSON.parse(text.slice(a, b + 1));
  const items = Array.isArray(d.items) && d.items.length ? d.items : [{}];
  return {
    ofNumber: clean(d.ofNumber), orderDate: clean(d.orderDate), workshop: clean(d.workshop), operator: clean(d.operator), note: clean(d.note),
    items: items.slice(0, 50).map(it => ({ code: clean(it.code), designation: clean(it.designation), unit: clean(it.unit), qty: clean(it.qty) }))
  };
}

/* ---------- static files ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const name = rel.replace(/^\//, '');
  if (!STATIC.has(name)) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  const file = path.join(PUBLIC_DIR, name);
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': path.basename(file) === 'sw.js' ? 'no-cache' : 'public, max-age=300', 'x-content-type-options': 'nosniff' });
    res.end(buf);
  });
}

/* ---------- routes ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (!p.startsWith('/api/')) return serveStatic(req, res, p);

    if (p === '/api/config' && req.method === 'GET') return send(res, 200, { auth: !!APP_PASSWORD, workers: WORKERS, reading: !!API_KEY });
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });

    if (p === '/api/rows' && req.method === 'GET') return send(res, 200, { rows });

    if (p === '/api/rows' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 1e6) || '{}');
      const list = Array.isArray(body.rows) ? body.rows.slice(0, 100) : [];
      const added = list.map((r, i) => {
        const o = { id: crypto.randomUUID(), ts: Number.isFinite(+r.ts) && +r.ts > 0 ? +r.ts : Date.now(), seq: i, worker: WORKERS.includes(r.worker) ? r.worker : '' };
        FIELDS.forEach(k => { o[k] = clean(r[k]); });
        if (!o.addedBy) o.addedBy = userName(req);
        return o;
      });
      rows = added.concat(rows);
      await persist();
      return send(res, 200, { rows: added });
    }

    let m = /^\/api\/rows\/([\w-]+)$/.exec(p);
    if (m && req.method === 'PATCH') {
      const body = JSON.parse(await readBody(req, 1e4) || '{}');
      const row = rows.find(r => r.id === m[1]);
      if (!row) return send(res, 404, { error: 'not_found' });
      if ('worker' in body) { if (body.worker !== '' && !WORKERS.includes(body.worker)) return send(res, 400, { error: 'bad_worker' }); row.worker = body.worker; }
      await persist();
      return send(res, 200, { row });
    }
    if (m && req.method === 'DELETE') {
      const n = rows.length; rows = rows.filter(r => r.id !== m[1]);
      if (rows.length === n) return send(res, 404, { error: 'not_found' });
      await persist();
      return send(res, 200, { ok: true });
    }

    if (p === '/api/extract' && req.method === 'POST') {
      const lim = allowExtract(req.socket.remoteAddress || '');
      if (lim) return send(res, 429, { error: lim });
      const body = JSON.parse(await readBody(req, 12e6) || '{}');
      return send(res, 200, await extract(body.image));
    }
    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    if (!(e && e.status)) console.error(e);
    return send(res, (e && e.status) || 500, { error: (e && e.code) || 'server' });
  }
});

server.listen(PORT, () => {
  console.log('Listening on ' + PORT + ' | model ' + MODEL + ' | rows ' + rows.length);
  if (!APP_PASSWORD) console.warn('WARNING: APP_PASSWORD is empty, anyone with the link can use the app.');
  if (!API_KEY) console.warn('WARNING: ANTHROPIC_API_KEY is empty, photo reading is disabled.');
});
