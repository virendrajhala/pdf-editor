// Local-only PDF editor server.
// 1. Bind to 127.0.0.1 only, so nothing outside this machine can reach it.
// 2. Serve the static app (public/) and the two PDF libraries from node_modules.
// 3. Editing and saving happen in the browser. Two local helpers use qpdf:
//    POST /decrypt — removes the lock from an encrypted PDF without changing anything
//                    else, and keeps the original in memory so its lock can be reused.
//    POST /encrypt — locks the edited PDF again: either the exact original lock
//                    (same passwords and permissions) or a password the user picks.
//    Files only go to this same local server; nothing leaves the machine.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 5177;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PDF_BYTES = 300 * 1024 * 1024;
const MAX_KEPT_ORIGINALS = 20;
const VENDOR = {
  '/vendor/pdf-lib.min.js': 'node_modules/pdf-lib/dist/pdf-lib.min.js',
  '/vendor/pdf.min.js': 'node_modules/pdfjs-dist/build/pdf.min.js',
  '/vendor/pdf.worker.min.js': 'node_modules/pdfjs-dist/build/pdf.worker.min.js',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const QPDF_MISSING = 'qpdf is not installed. Run: sudo apt install -y qpdf';

// Prefer the copy unpacked into this folder (official Ubuntu package, no sudo needed),
// else a system-wide qpdf.
const LOCAL_QPDF = path.join(__dirname, 'vendor-qpdf/root/usr/bin/qpdf');
const QPDF = fs.existsSync(LOCAL_QPDF) ? LOCAL_QPDF : 'qpdf';
const QPDF_ENV = { ...process.env, LD_LIBRARY_PATH: [path.join(__dirname, 'vendor-qpdf/root/usr/lib/x86_64-linux-gnu'), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') };
const hasQpdf = () => QPDF === LOCAL_QPDF || process.env.PATH.split(':').some((d) => fs.existsSync(path.join(d, 'qpdf')));
const originals = new Map(); // lock id -> original encrypted bytes (memory only)

// Runs qpdf in a private temp folder. files: { name: Buffer } written first;
// buildArgs gets their paths and the output path. Returns the output bytes.
function runQpdf(files, buildArgs) {
  return new Promise((resolve, reject) => {
    if (!hasQpdf()) return reject(new Error(QPDF_MISSING));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfedit-'));
    const cleanup = () => fs.rm(dir, { recursive: true, force: true }, () => {});
    try {
      const p = {};
      for (const [name, buf] of Object.entries(files)) { p[name] = path.join(dir, name + '.pdf'); fs.writeFileSync(p[name], buf, { mode: 0o600 }); }
      const out = path.join(dir, 'out.pdf');
      execFile(QPDF, buildArgs(p, out), { timeout: 120000, env: QPDF_ENV }, (err, _o, stderr) => {
        // Exit code 3 means "finished with warnings" and the output is still good.
        if (err && err.code !== 3) { cleanup(); return reject(new Error(String(stderr || err.message).trim().slice(0, 400))); }
        fs.readFile(out, (rerr, data) => { cleanup(); rerr ? reject(rerr) : resolve(data); });
      });
    } catch (e) { cleanup(); reject(e); }
  });
}
function showEncryption(buf) {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfedit-'));
    const f = path.join(dir, 'in.pdf'); fs.writeFileSync(f, buf, { mode: 0o600 });
    execFile(QPDF, ['--show-encryption', f], { timeout: 30000, env: QPDF_ENV }, (_e, out) => { fs.rm(dir, { recursive: true, force: true }, () => {}); resolve(String(out || '')); });
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_PDF_BYTES) { reject(new Error('file too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const sendError = (res, code, msg) => res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }).end(msg);

async function handleDecrypt(req, res) {
  const original = await readBody(req);
  const data = await runQpdf({ in: original }, (p, out) => ['--decrypt', p.in, out]);
  // Short human summary of the lock, e.g. "AES-128 · modify: not allowed".
  const info = await showEncryption(original);
  const method = (info.match(/stream encryption method: (\S+)/i) || [])[1] || 'encrypted';
  const blocked = (info.match(/^(?!modify anything)(.+): not allowed$/gim) || []).map((l) => l.replace(/: not allowed$/i, '').replace(/^modify /i, ''));
  const summary = `${method}${blocked.length ? ' · blocks: ' + blocked.join(', ') : ''}`;
  const id = crypto.randomUUID();
  originals.set(id, original);
  if (originals.size > MAX_KEPT_ORIGINALS) originals.delete(originals.keys().next().value);
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'X-Lock-Id': id, 'X-Lock-Info': encodeURIComponent(summary) }).end(data);
}

async function handleEncrypt(req, res) {
  const edited = await readBody(req);
  const mode = req.headers['x-mode'];
  let data;
  if (mode === 'original') {
    const original = originals.get(req.headers['x-lock-id']);
    if (!original) return sendError(res, 410, 'The original lock is no longer available (server was restarted). Re-open the PDF and save again.');
    // Same encryption dictionary, so same owner password and permissions as the original.
    data = await runQpdf({ edited, original }, (p, out) => [`--copy-encryption=${p.original}`, p.edited, out]);
  } else if (mode === 'password') {
    const userPw = decodeURIComponent(req.headers['x-user-pw'] || '');
    const ownerPw = decodeURIComponent(req.headers['x-owner-pw'] || '');
    if (!userPw && !ownerPw) return sendError(res, 400, 'Enter at least one password.');
    const restrict = ownerPw ? ['--modify=none', ...(req.headers['x-block-copy'] === '1' ? ['--extract=n'] : [])] : [];
    // No edit password given: use the open password for both, as PDF readers expect one.
    data = await runQpdf({ edited }, (p, out) => ['--encrypt', userPw, ownerPw || userPw, '256', ...restrict, '--', p.edited, out]);
  } else return sendError(res, 400, 'unknown mode');
  res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(data);
}

http.createServer(async (req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { return sendError(res, 400, 'bad url'); }
  if (urlPath === '/') urlPath = '/index.html';

  if (req.method === 'GET' && urlPath === '/api/status') {
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ qpdf: hasQpdf() }));
  }
  if (req.method === 'POST' && (urlPath === '/decrypt' || urlPath === '/encrypt')) {
    try { await (urlPath === '/decrypt' ? handleDecrypt(req, res) : handleEncrypt(req, res)); }
    catch (e) { if (!res.headersSent) sendError(res, e.message === QPDF_MISSING ? 501 : 422, e.message); }
    return;
  }

  // Bundled open-licence fonts (used to draw letters a flattened PDF doesn't contain).
  const fm = urlPath.match(/^\/fonts\/([a-z0-9-]+)\/([a-z0-9-]+\.woff2)$/);
  if (fm) {
    return fs.readFile(path.join(__dirname, 'node_modules/@fontsource', fm[1], 'files', fm[2]), (err, data) => {
      if (err) return sendError(res, 404, 'Not found');
      res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'max-age=86400' }).end(data);
    });
  }
  let file;
  if (VENDOR[urlPath]) file = path.join(__dirname, VENDOR[urlPath]);
  else {
    file = path.join(PUBLIC_DIR, urlPath);
    // Block "../" escapes out of public/.
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendError(res, 403, 'forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) return sendError(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}).listen(PORT, HOST, () => console.log(`PDF editor running at http://${HOST}:${PORT}`));
