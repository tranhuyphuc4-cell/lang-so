/*
 * LÀNG SỐ — máy chủ nhỏ (không cần cài thư viện nào, chỉ cần Node.js 18+)
 *
 *   Chạy:   OWNER_KEY="matkhau-cua-ban" node server.js
 *   Mở:     http://localhost:3000
 *
 * - Phục vụ trang web (index.html) cho khách.
 * - Lưu sản phẩm, giá, tồn kho... vào data/catalog.json  -> khách ở MỌI máy đều thấy.
 * - Lưu ảnh/video chủ shop tải lên vào data/media/.
 * - Chỉ người có OWNER_KEY mới được sửa sản phẩm. Khách chỉ đọc, và chỉ được trừ tồn kho khi đặt hàng.
 * - Ghi lại đơn hàng vào data/orders.jsonl (chủ shop xem qua /api/orders).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const OWNER_KEY = process.env.OWNER_KEY || '';
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MEDIA = path.join(DATA, 'media');
const PAGE = path.resolve(process.env.PAGE || path.join(__dirname, 'index.html'));
const CATALOG = path.join(DATA, 'catalog.json');
const ORDERS = path.join(DATA, 'orders.jsonl');

if (OWNER_KEY.length < 6) {
  console.error('Thiếu mật khẩu quản trị. Chạy:  OWNER_KEY="matkhau-it-nhat-6-ky-tu" node server.js');
  process.exit(1);
}
fs.mkdirSync(MEDIA, { recursive: true });

const MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov'
};
const EXT2MIME = Object.fromEntries(Object.entries(MIME).map(([m, e]) => [e, m]));

const isOwner = req => {
  const k = String(req.headers['x-owner-key'] || '');
  const a = crypto.createHash('sha256').update(k).digest();
  const b = crypto.createHash('sha256').update(OWNER_KEY).digest();
  return crypto.timingSafeEqual(a, b);
};
const send = (res, code, body, headers = {}) => {
  const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, {
    'x-langso-server': '1',
    'Cache-Control': 'no-store',
    ...(isObj ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    ...headers
  });
  res.end(isObj ? JSON.stringify(body) : body);
};
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', c => {
      n += c.length;
      if (n > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
const readCatalog = () => { try { return JSON.parse(fs.readFileSync(CATALOG, 'utf8')); } catch (e) { return null; } };
function writeCatalog(obj) { // atomic: write temp file, then rename
  const tmp = CATALOG + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, CATALOG);
}
const validCatalog = d => d && typeof d === 'object' && Array.isArray(d.products) && d.products.length <= 2000
  && d.products.every(p => p && Number.isFinite(+p.id));

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    /* ---- page ---- */
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return send(res, 200, fs.readFileSync(PAGE), { 'Content-Type': 'text/html; charset=utf-8' });
    }
    /* ---- media files ---- */
    if (req.method === 'GET' && p.startsWith('/media/')) {
      const name = path.basename(p);
      if (!/^[a-f0-9]{32}\.[a-z0-9]+$/.test(name)) return send(res, 404, 'Not found');
      const file = path.join(MEDIA, name);
      if (!fs.existsSync(file)) return send(res, 404, 'Not found');
      const type = EXT2MIME[name.split('.').pop()] || 'application/octet-stream';
      const stat = fs.statSync(file);
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      const base = { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'Accept-Ranges': 'bytes', 'x-content-type-options': 'nosniff' };
      if (range) { // video seeking
        const start = range[1] ? +range[1] : 0, end = range[2] ? Math.min(+range[2], stat.size - 1) : stat.size - 1;
        if (start > end || start >= stat.size) return send(res, 416, '', { 'Content-Range': `bytes */${stat.size}` });
        res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...base, 'Content-Length': stat.size });
      return fs.createReadStream(file).pipe(res);
    }
    /* ---- catalogue: everyone reads, only the owner writes ---- */
    if (p === '/api/catalog' && req.method === 'GET') {
      const c = readCatalog();
      return c ? send(res, 200, c) : send(res, 404, { empty: true });
    }
    if (p === '/api/catalog' && req.method === 'POST') {
      if (!isOwner(req)) return send(res, 401, { error: 'unauthorized' });
      const d = JSON.parse((await readBody(req, 5 * 1024 * 1024)).toString('utf8'));
      if (!validCatalog(d)) return send(res, 400, { error: 'bad catalog' });
      d.updated = Date.now();
      writeCatalog(d);
      return send(res, 200, { ok: true, updated: d.updated });
    }
    /* ---- owner uploads a photo / video ---- */
    if (p === '/api/upload' && req.method === 'POST') {
      if (!isOwner(req)) return send(res, 401, { error: 'unauthorized' });
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const ext = MIME[type];
      if (!ext) return send(res, 415, { error: 'unsupported type' });
      const body = await readBody(req, 160 * 1024 * 1024);
      const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
      fs.writeFileSync(path.join(MEDIA, name), body);
      return send(res, 200, { url: '/media/' + name });
    }
    /* ---- a customer checks out: subtract stock safely on the server ---- */
    if (p === '/api/stock' && req.method === 'POST') {
      const d = JSON.parse((await readBody(req, 50 * 1024)).toString('utf8'));
      const items = Array.isArray(d.items) ? d.items.slice(0, 50) : [];
      const c = readCatalog();
      if (!c || !Array.isArray(c.rows)) return send(res, 200, { ok: true, skipped: true });
      const rows = new Map(c.rows.map(r => [+r.id, r]));
      for (const it of items) {
        const q = Math.floor(+it.qty), r = rows.get(+it.id);
        if (!r || !(q > 0) || q > 99) return send(res, 400, { error: 'bad item' });
        if (r.stock < q) return send(res, 409, { error: 'out of stock', id: +it.id });
      }
      for (const it of items) {
        const r = rows.get(+it.id), q = Math.floor(+it.qty);
        r.stock -= q; r.sold30 = (r.sold30 || 0) + q; r.days = 0;
      }
      writeCatalog(c);
      return send(res, 200, { ok: true });
    }
    /* ---- orders: customers post, owner reads ---- */
    if (p === '/api/order' && req.method === 'POST') {
      const body = (await readBody(req, 100 * 1024)).toString('utf8');
      let obj; try { obj = JSON.parse(body); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      fs.appendFileSync(ORDERS, JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
      return send(res, 200, { ok: true });
    }
    if (p === '/api/orders' && req.method === 'GET') {
      if (!isOwner(req)) return send(res, 401, { error: 'unauthorized' });
      let lines = []; try { lines = fs.readFileSync(ORDERS, 'utf8').split('\n').filter(Boolean); } catch (e) {}
      return send(res, 200, lines.map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean));
    }
    return send(res, 404, 'Not found');
  } catch (e) {
    return send(res, e.code === 413 ? 413 : 500, { error: e.code === 413 ? 'too large' : 'server error' });
  }
}).listen(PORT, () => console.log(`Làng Số đang chạy: http://localhost:${PORT}  (dữ liệu: ${DATA})`));
