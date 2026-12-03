// Local PDF editor — browser side.
// 1. Open a PDF: pdf.js renders each page; the original bytes are kept for saving.
// 2. Edits live as plain data per page (text, boxes, ink, images) in page units
//    (points, top-left origin, at the page's original rotation) and are drawn as an overlay.
// 3. Page operations (rotate, delete, reorder, append another PDF) change the page list only.
// 4. Save: pdf-lib copies the original pages in the new order, applies rotation, draws
//    every edit into the page, and writes the file (Save to disk, or Download).
'use strict';
pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
const { PDFDocument, StandardFonts, rgb, degrees, BlendMode, LineCapStyle } = PDFLib;

const FONT_CSS = {
  helv: '"Liberation Sans", Arial, Helvetica, sans-serif',
  times: '"Liberation Serif", "Times New Roman", Times, serif',
  courier: '"Liberation Mono", "Courier New", Courier, monospace',
};
// Distance from the top of a 1.2 line box to the baseline, as a fraction of font size,
// so exported text lands where the on-screen text was.
const BASELINE = { helv: 0.946, times: 0.937, courier: 0.866 };
const PDF_FONTS = {
  helv: [StandardFonts.Helvetica, StandardFonts.HelveticaBold],
  times: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold],
  courier: [StandardFonts.Courier, StandardFonts.CourierBold],
};

const S = {
  sources: [],        // [{ bytes, doc }] — one per opened/appended PDF
  pages: [],          // [{ id, src, idx, origRot, w, h, extraRot, annots: [] }]
  scale: 1.25, tool: 'select', sel: null, editing: null, editSnap: null,
  props: { color: '#000000', fill: '#ffffff', font: 'helv', size: 14, bold: false, stroke: 2 },
  undo: [], redo: [], pendingImage: null, gen: 0,
  fileName: 'document.pdf', fileHandle: null, dirty: false,
};
let uid = 1;
const pageCache = new Map();
const $ = (s) => document.querySelector(s);
const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
const viewer = $('#viewer'), scroller = $('#scroll'), thumbs = $('#thumbs');

function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
function setDirty(v) { S.dirty = v; updateStatus(); }
function updateStatus() {
  const n = S.pages.length;
  $('#status').textContent = n ? `${S.fileName}${S.dirty ? ' • unsaved changes' : ''} — ${n} page${n > 1 ? 's' : ''}` : 'No file';
  document.title = n ? `${S.dirty ? '• ' : ''}${S.fileName} — PDF Editor` : 'PDF Editor';
  $('#undoBtn').disabled = !S.undo.length; $('#redoBtn').disabled = !S.redo.length;
  $('#empty').classList.toggle('hidden', n > 0);
}

// ---------- history ----------
const snapshot = () => JSON.stringify(S.pages);
function pushHistory(snap = snapshot()) { S.undo.push(snap); if (S.undo.length > 200) S.undo.shift(); S.redo = []; setDirty(true); }
const structKey = (pages) => pages.map((p) => p.id + ':' + p.extraRot + ':' + JSON.stringify(p.edits || [])).join(',');
function restore(snap) {
  const before = structKey(S.pages);
  S.pages = JSON.parse(snap); S.sel = null; S.editing = null;
  if (structKey(S.pages) === before) S.pages.forEach((_, i) => renderOverlay(i)); else refresh();
  setDirty(true);
}
function undo() { commitEdit(); closeRunEditor(); if (!S.undo.length) return; S.redo.push(snapshot()); restore(S.undo.pop()); }
function redo() { commitEdit(); closeRunEditor(); if (!S.redo.length) return; S.undo.push(snapshot()); restore(S.redo.pop()); }

// ---------- loading ----------
// pdf-lib cannot read encrypted PDFs (it fails when saving), so unlock them first
// through the local server. pdf.js alone would show them fine and hide the problem.
// The server keeps the original so the same lock can be put back on save.
async function unlockIfEncrypted(bytes) {
  try { await PDFDocument.load(bytes, { updateMetadata: false }); return { bytes, lock: null }; }
  catch (e) { if (!/encrypt/i.test(e.message || '')) throw e; }
  toast('Encrypted PDF — unlocking locally…', 10000);
  const res = await fetch('/decrypt', { method: 'POST', body: bytes, headers: { 'Content-Type': 'application/pdf' } });
  if (!res.ok) throw new Error('could not unlock encrypted PDF: ' + (await res.text()));
  const lock = { id: res.headers.get('X-Lock-Id'), info: decodeURIComponent(res.headers.get('X-Lock-Info') || 'encrypted') };
  toast('Encrypted PDF unlocked — it will be locked again on save');
  return { bytes: new Uint8Array(await res.arrayBuffer()), lock };
}
async function loadSource(file) {
  const { bytes, lock } = await unlockIfEncrypted(new Uint8Array(await file.arrayBuffer()));
  if (!S.sources.length) setLock(lock); // the first opened file decides the lock
  // pdf.js takes ownership of the buffer it is given, so hand it a copy.
  const doc = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  const src = S.sources.push({ bytes, doc }) - 1;
  const pages = [];
  for (let i = 0; i < doc.numPages; i++) {
    const page = await doc.getPage(i + 1);
    pageCache.set(src + ':' + i, page);
    const vp = page.getViewport({ scale: 1 });
    pages.push({ id: uid++, src, idx: i, origRot: page.rotate, w: vp.width, h: vp.height, extraRot: 0, annots: [], edits: [] });
  }
  return pages;
}
async function openFile(file) {
  if (!file) return;
  if (S.dirty && S.pages.length && !window.confirm('Discard unsaved changes?')) return;
  try {
    S.sources = []; pageCache.clear(); libDocCache.clear(); runsCache.clear(); previewCache.clear(); libraryCache.clear(); closeRunEditor();
    S.pages = await loadSource(file);
    S.fileName = file.name || 'document.pdf'; S.fileHandle = null;
    S.undo = []; S.redo = []; S.sel = null; S.editing = null;
    setDirty(false); refresh(); scroller.scrollTop = 0;
  } catch (e) { console.error(e); toast('Could not open this PDF: ' + (e.message || e)); }
}
async function appendFiles(files) {
  if (!S.pages.length) { openFile(files[0]); return; }
  try {
    const snap = snapshot(); const added = [];
    for (const f of files) added.push(...(await loadSource(f)));
    pushHistory(snap); S.pages.push(...added); refresh();
    toast(`Added ${added.length} page(s)`);
  } catch (e) { console.error(e); toast('Could not add PDF: ' + (e.message || e)); }
}
const getPdfPage = (p) => pageCache.get(p.src + ':' + p.idx);

// ---------- main viewer ----------
let observer;
function refresh() { buildViewer(); buildThumbs(); updateStatus(); }
function buildViewer() {
  const gen = ++S.gen; const sc = S.scale;
  viewer.innerHTML = '';
  if (observer) observer.disconnect();
  observer = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) renderPage(e.target, gen);
  }, { root: scroller, rootMargin: '800px 0px' });
  S.pages.forEach((p, i) => {
    const sideways = p.extraRot % 180 !== 0;
    const wrap = el('div', 'page-wrap'); wrap.dataset.i = i;
    wrap.style.width = (sideways ? p.h : p.w) * sc + 'px';
    wrap.style.height = (sideways ? p.w : p.h) * sc + 'px';
    const inner = el('div', 'page-inner');
    inner.style.width = p.w * sc + 'px'; inner.style.height = p.h * sc + 'px';
    inner.style.transform = `translate(-50%,-50%) rotate(${p.extraRot}deg)`;
    inner.append(el('canvas'), el('div', 'overlay'));
    wrap.append(inner);
    const label = el('div', 'page-label'); label.textContent = `${i + 1} / ${S.pages.length}`;
    viewer.append(wrap, label);
    observer.observe(wrap);
    renderOverlay(i);
  });
  $('#zoomLbl').textContent = Math.round(sc * 100) + '%';
}
// Renders off-screen, then swaps in one step (no blank flash). `edits` = temporary
// edits while the user is typing; the newest request wins.
async function renderPage(wrap, gen, edits) {
  if (!edits && wrap.dataset.rendered) return; wrap.dataset.rendered = '1';
  const token = (wrap._tok = (wrap._tok || 0) + 1);
  const p = S.pages[+wrap.dataset.i];
  let page; try { page = await getRenderPage(p, edits || p.edits); } catch (e) { console.error(e); page = getPdfPage(p); }
  const dpr = window.devicePixelRatio || 1;
  const vp = page.getViewport({ scale: S.scale * dpr });
  const off = document.createElement('canvas'); off.width = Math.floor(vp.width); off.height = Math.floor(vp.height);
  try { await page.render({ canvasContext: off.getContext('2d'), viewport: vp }).promise; } catch (e) { if (gen === S.gen) console.error(e); return; }
  if (token !== wrap._tok || gen !== S.gen) return false;
  const canvas = wrap.querySelector('canvas');
  if (canvas.width !== off.width || canvas.height !== off.height) { canvas.width = off.width; canvas.height = off.height; }
  canvas.style.width = p.w * S.scale + 'px'; canvas.style.height = p.h * S.scale + 'px';
  canvas.getContext('2d').drawImage(off, 0, 0);
  if (!edits && S.tool === 'edittext' && !S.runEditor) renderOverlay(+wrap.dataset.i);
  return true;
}
const pageWrap = (i) => viewer.querySelector(`.page-wrap[data-i="${i}"]`);

function renderOverlay(i) {
  const wrap = pageWrap(i); if (!wrap) return;
  const ov = wrap.querySelector('.overlay'); ov.innerHTML = '';
  const p = S.pages[i]; const sc = S.scale;
  if (S.tool === 'edittext') addTextHits(i, ov);
  for (const a of p.annots) {
    const d = annotEl(a, sc); ov.append(d);
    if (a.id === S.editing) startEditDom(d);
    else if (a.id === S.sel) { d.classList.add('selected'); d.append(el('div', 'handle')); }
  }
}
function inkBox(a) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of a.pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const pad = a.stroke / 2 + 1;
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + 2 * pad, h: y1 - y0 + 2 * pad };
}
function annotEl(a, sc) {
  let d;
  const place = (x, y, w, h) => {
    d.style.left = x * sc + 'px'; d.style.top = y * sc + 'px';
    if (w != null) { d.style.width = w * sc + 'px'; d.style.height = h * sc + 'px'; }
  };
  if (a.type === 'text') {
    d = el('div', 'annot text'); d.textContent = a.text; place(a.x, a.y);
    Object.assign(d.style, { fontSize: a.size * sc + 'px', fontFamily: FONT_CSS[a.font], fontWeight: a.bold ? '700' : '400', color: a.color });
  } else if (a.type === 'box') {
    d = el('div', 'annot box ' + a.mode); place(a.x, a.y, a.w, a.h);
    if (a.mode === 'whiteout') d.style.background = a.color;
    else if (a.mode === 'highlight') { d.style.background = a.color; d.style.opacity = '0.4'; }
    else { d.style.borderWidth = a.stroke * sc + 'px'; d.style.borderColor = a.color; }
  } else if (a.type === 'ink') {
    const b = inkBox(a); d = el('div', 'annot ink'); place(b.x, b.y, b.w, b.h);
    d.innerHTML = `<svg viewBox="${b.x} ${b.y} ${b.w} ${b.h}" width="100%" height="100%" preserveAspectRatio="none"><path d="${inkPath(a.pts)}" fill="none" stroke="${a.color}" stroke-width="${a.stroke}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  } else if (a.type === 'image') {
    d = el('div', 'annot image'); place(a.x, a.y, a.w, a.h);
    const img = el('img'); img.src = a.data; img.draggable = false; d.append(img);
  }
  d.dataset.id = a.id;
  return d;
}
const inkPath = (pts) => pts.map(([x, y], k) => (k ? 'L' : 'M') + x.toFixed(2) + ' ' + y.toFixed(2)).join(' ');

// ---------- existing text (Edit text tool) ----------
// The text is changed inside the page itself, using the PDF's own embedded font
// (see textedit.js), so font, size, weight and colour stay exactly as they were.
const libDocCache = new Map(), runsCache = new Map(), previewCache = new Map(), libraryCache = new Map();
function getLibDoc(src) {
  if (!libDocCache.has(src)) libDocCache.set(src, PDFDocument.load(S.sources[src].bytes, { updateMetadata: false }));
  return libDocCache.get(src);
}
// Letter shapes from every page of a file (for flattened PDFs), built once per file.
function getLibrary(src) {
  if (!libraryCache.has(src)) {
    libraryCache.set(src, Promise.all([getLibDoc(src), fontsReady]).then(([d]) => { const L = TextEdit.buildLibrary(d); L.synth = synthGlyph; return L; }));
  }
  return libraryCache.get(src);
}
async function getRuns(p) {
  const key = p.src + ':' + p.idx;
  if (!runsCache.has(key)) runsCache.set(key, Promise.all([getLibDoc(p.src), getLibrary(p.src)]).then(([d, L]) => TextEdit.getRuns(d, d.getPage(p.idx), L)));
  return runsCache.get(key);
}

// ---------- letters the PDF doesn't contain ----------
// 1. Find the installed font that best matches the letters the PDF does contain
//    (compare shapes letter by letter, bold/italic as in the document).
// 2. Size it so a reference letter has the same ink height, and sit it on the same baseline.
// 3. Draw the missing letter and turn it into the same 1-bit form as the PDF's letters.
// Open-licence fonts bundled with the editor (served from this machine), then system fonts.
const BUNDLED_FONTS = { Inter: 'inter', Roboto: 'roboto', 'Open Sans': 'open-sans', Lato: 'lato', Montserrat: 'montserrat', Poppins: 'poppins', 'Source Sans 3': 'source-sans-3', 'Noto Sans': 'noto-sans', 'Noto Serif': 'noto-serif', Carlito: 'carlito' };
const SYNTH_FONTS = [...Object.keys(BUNDLED_FONTS), 'Liberation Sans', 'Arial', 'Helvetica', 'Nimbus Sans', 'FreeSans', 'DejaVu Sans', 'Ubuntu', 'Calibri', 'Liberation Serif', 'Times New Roman', 'DejaVu Serif'];
const fontsReady = Promise.all(Object.entries(BUNDLED_FONTS).flatMap(([family, pkg]) =>
  [['400', 'normal'], ['700', 'normal'], ['400', 'italic'], ['700', 'italic']].map(([weight, style]) => {
    const f = new FontFace(family, `url(/fonts/${pkg}/${pkg}-latin-${weight}-${style}.woff2)`, { weight, style });
    document.fonts.add(f);
    return f.load().catch(() => null);
  }))).catch(() => null);
const fontStyleCache = new Map();
function fontInstalled(f) {
  if (BUNDLED_FONTS[f]) return true;
  const c = document.createElement('canvas').getContext('2d'); const t = 'mmmmmmmmmmlli10WQ@';
  c.font = '40px monospace'; const a = c.measureText(t).width; c.font = '40px serif'; const b = c.measureText(t).width;
  c.font = `40px "${f}", monospace`; const x = c.measureText(t).width; c.font = `40px "${f}", serif`; const y = c.measureText(t).width;
  return x !== a || y !== b;
}
function drawChar(font, bold, italic, ch, px) {
  const W = Math.ceil(px * 2.2), H = Math.ceil(px * 2), base = Math.round(px * 1.4);
  const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d');
  g.font = `${italic ? 'italic ' : ''}${bold ? '700' : '400'} ${px}px "${font}"`; g.fillStyle = '#000'; g.fillText(ch, Math.round(px * 0.3), base);
  const a = g.getImageData(0, 0, W, H).data; const ink = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) ink[i] = a[i * 4 + 3] >= 128 ? 1 : 0;
  return { W, H, ink, base };
}
function inkBox(ink, W, H) {
  let x0 = W, x1 = -1, y0 = H, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (ink[y * W + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : { x0, x1, y0, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
// Share of matching ink after stretching the drawn letter onto the PDF letter's box.
function shapeScore(ref, drawn) {
  const rb = inkBox(ref.cols, ref.w, ref.H), db = inkBox(drawn.ink, drawn.W, drawn.H); if (!rb || !db) return 0;
  let inter = 0, uni = 0;
  for (let y = 0; y < rb.h; y++) for (let x = 0; x < rb.w; x++) {
    const a = ref.cols[(rb.y0 + y) * ref.w + rb.x0 + x];
    const b = drawn.ink[(db.y0 + Math.floor((y * db.h) / rb.h)) * drawn.W + db.x0 + Math.floor((x * db.w) / rb.w)];
    if (a && b) inter++; if (a || b) uni++;
  }
  return (uni ? inter / uni : 0) - Math.abs(rb.w / rb.h - db.w / db.h) * 0.5;
}
function bestFontFor(lib) {
  if (fontStyleCache.has(lib)) return fontStyleCache.get(lib);
  const bold = /bold|black|heavy|semibold|demi/i.test(lib.baseFont), italic = /italic|oblique/i.test(lib.baseFont);
  const samples = [...lib.glyphs.entries()].filter(([ch]) => /[A-Za-z0-9]/.test(ch)).slice(0, 12);
  let best = null;
  for (const f of SYNTH_FONTS) {
    if (!fontInstalled(f)) continue;
    const score = samples.reduce((t, [ch, g]) => t + shapeScore({ ...g, H: lib.H }, drawChar(f, bold, italic, ch, 100)), 0) / (samples.length || 1);
    if (!best || score > best.score) best = { font: f, bold, italic, score };
  }
  fontStyleCache.set(lib, best);
  return best;
}
function synthGlyph(lib, ch) {
  const st = bestFontFor(lib); if (!st) return null;
  // Reference letter with a flat baseline, of the same kind when possible.
  const prefs = /[0-9]/.test(ch) ? '0123456789HNIEFTLZ' : /[a-z]/.test(ch) ? 'xznmuvwrsaceoHNIEFT0' : 'HNIEFTLZMUVWX0123456789';
  const refCh = Array.from(prefs).find((c) => lib.glyphs.has(c)); if (!refCh) return null;
  const ref = lib.glyphs.get(refCh); const rb = inkBox(ref.cols, ref.w, lib.H); if (!rb) return null;
  const probe = drawChar(st.font, st.bold, st.italic, refCh, 100); const pb = inkBox(probe.ink, probe.W, probe.H); if (!pb) return null;
  const px = (100 * rb.h) / pb.h; // font size that gives the same ink height
  const d = drawChar(st.font, st.bold, st.italic, ch, px); const db = inkBox(d.ink, d.W, d.H); if (!db) return null;
  // Same baseline: the reference letter's lowest ink row sits on it.
  const shift = d.base - (rb.y1 + 1);
  const w = db.w; const cols = new Uint8Array(w * lib.H);
  for (let y = 0; y < lib.H; y++) { const sy = y + shift; if (sy < 0 || sy >= d.H) continue; for (let x = 0; x < w; x++) cols[y * w + x] = d.ink[sy * d.W + db.x0 + x]; }
  return { w, cols, font: st.font };
}
// What a page looks like with its text edits: a one-page copy with the edits applied.
async function getRenderPage(p, edits = p.edits) {
  if (!edits || !edits.length) return getPdfPage(p);
  const key = p.src + ':' + p.idx + ':' + JSON.stringify(edits);
  if (!previewCache.has(key)) {
    previewCache.set(key, (async () => {
      const src = await getLibDoc(p.src); const d = await PDFDocument.create();
      const [pg] = await d.copyPages(src, [p.idx]); d.addPage(pg);
      TextEdit.applyEdits(d, pg, edits, await getLibrary(p.src));
      const doc = await pdfjsLib.getDocument({ data: await d.save() }).promise;
      return doc.getPage(1);
    })().catch((e) => { previewCache.delete(key); throw e; }));
    while (previewCache.size > 30) previewCache.delete(previewCache.keys().next().value); // typing creates many
  }
  return previewCache.get(key);
}
// Closest installed look-alike, only for the on-screen editor box.
function runFontCss(r) {
  const f = r.baseFont;
  if (/calibri/i.test(f)) return 'Carlito, Calibri, sans-serif';
  if (/cambria/i.test(f)) return 'Caladea, Cambria, serif';
  if (/times/i.test(f)) return '"Liberation Serif", "Times New Roman", serif';
  if (/courier|mono/i.test(f)) return '"Liberation Mono", "Courier New", monospace';
  return '"Liberation Sans", Arial, Helvetica, sans-serif';
}
function runRect(p, r) {
  const vp = getPdfPage(p).getViewport({ scale: 1 });
  const [x1, y1] = vp.convertToViewportPoint(r.x, r.y - r.size * 0.25);
  const [x2, y2] = vp.convertToViewportPoint(Math.max(r.endX, r.x + r.size * 0.5), r.y + r.size * 0.9);
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}
const runText = (p, r) => { const e = (p.edits || []).find((x) => x.run === r.id); return e ? e.text : r.text; };
async function addTextHits(i, ov) {
  const p = S.pages[i]; let runs; const tok = (ov._hitTok = (ov._hitTok || 0) + 1);
  try { runs = await getRuns(p); } catch (e) { console.error(e); return; }
  if (S.tool !== 'edittext' || !ov.isConnected || tok !== ov._hitTok) return; // a newer redraw owns the layer
  const sc = S.scale; const frag = document.createDocumentFragment();
  runs.forEach((r) => {
    if (!r.text.trim()) return;
    const b = runRect(p, r); const h = el('div', 'txt-hit'); h.dataset.run = r.id;
    h.title = r.editable ? `Click to edit (${r.baseFont})` : `${r.baseFont}: can't be edited in place`;
    Object.assign(h.style, { left: b.x * sc + 'px', top: b.y * sc + 'px', width: b.w * sc + 'px', height: b.h * sc + 'px' });
    frag.append(h);
  });
  ov.prepend(frag); // under the annotations
}
// ---------- direct, live text editing ----------
// 1. Click (Edit text) or double-click (Select) on text: a caret appears where clicked.
// 2. The typing layer is invisible text in a metric-matched font, so the caret and
//    selection line up; what is SEEN is the real result:
//    - flattened text: the exact new letter strip, drawn instantly;
//    - every edit: the page re-rendered with the edit a moment after typing pauses.
// 3. Enter / click away keeps it, Esc cancels. Letters the font lacks are flagged live.
function editorFont(r) {
  const st = r.mode === 'picture' ? bestFontFor(r._r.lib) : null;
  return st ? `"${st.font}", ${runFontCss(r)}` : runFontCss(r);
}
function measureText(text, font, weight, style, px) {
  const g = (measureText.c ||= document.createElement('canvas').getContext('2d'));
  g.font = `${style} ${weight} ${px}px ${font}`; return g.measureText(text).width;
}
async function openRunEditor(i, id, at) {
  commitEdit(); commitRunEditor(true);
  const p = S.pages[i]; const r = (await getRuns(p))[id]; if (!r) return;
  if (!r.editable) {
    const why = { picture: 'This text is part of a picture that also shows other text', invisible: 'The visible text here is drawn as shapes, not text', font: "This text's font type can't be edited in place" }[r.reason] || "This text can't be edited in place";
    toast(why + '. Use White-out + Text instead.', 5000); return;
  }
  const ov = pageWrap(i).querySelector('.overlay'); const sc = S.scale; const b = runRect(p, r);
  const text = runText(p, r);
  const font = editorFont(r), weight = r.bold ? '700' : '400', style = r.italic ? 'italic' : 'normal';
  // Size the typing layer so its text spans the same width as the visible text.
  const visW = r.endX - r.x, meas = measureText(r.text.trim(), font, weight, style, r.size);
  const k = meas > 0 ? Math.min(1.25, Math.max(0.8, visW / meas)) : 1;
  const ed = el('div', 'run-editor live'); ed.textContent = text;
  Object.assign(ed.style, {
    left: b.x * sc + 'px', top: b.y * sc + 'px', minWidth: b.w * sc + 'px', height: b.h * sc + 'px', lineHeight: b.h * sc + 'px',
    fontSize: r.size * k * sc + 'px', fontFamily: font, fontWeight: weight, fontStyle: style,
  });
  try { ed.contentEditable = 'plaintext-only'; } catch { /* older browser */ }
  if (ed.contentEditable !== 'plaintext-only') ed.contentEditable = 'true';
  ed.spellcheck = false;
  const live = el('div', 'live-layer'); const hint = el('div', 'edit-hint'); hint.hidden = true;
  ov.append(live, ed, hint);
  S.runEditor = { i, r, ed, live, hint, timer: 0, start: text };
  ed.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitRunEditor(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelRunEditor(); }
    else if (e.key === 'Tab') { e.preventDefault(); }
  });
  ed.addEventListener('input', () => liveUpdate());
  ed.addEventListener('blur', () => setTimeout(() => { if (S.runEditor && S.runEditor.ed === ed) commitRunEditor(true); }, 0));
  ed.focus();
  // Caret where the user clicked; otherwise at the end.
  const sl = getSelection(); sl.removeAllRanges();
  let rg = at && document.caretRangeFromPoint ? document.caretRangeFromPoint(at.x, at.y) : null;
  if (!rg || !ed.contains(rg.startContainer)) { rg = document.createRange(); rg.selectNodeContents(ed); rg.collapse(false); }
  sl.addRange(rg);
}
const editorText = (ed) => ed.innerText.replace(/\u00a0/g, ' ').replace(/\n/g, ' ');
function liveUpdate() {
  const re = S.runEditor; if (!re) return;
  const { i, r, ed, live, hint } = re; const p = S.pages[i]; const text = editorText(ed);
  const missing = TextEdit.missingChars(r, text);
  ed.classList.toggle('bad', missing.length > 0);
  hint.hidden = !missing.length;
  if (missing.length) {
    hint.textContent = `Not in this font: ${missing.join(' ')}`;
    hint.style.left = ed.style.left; hint.style.top = parseFloat(ed.style.top) + parseFloat(ed.style.height) + 4 + 'px';
    return;
  }
  drawLivePicture(re, text);
  // Full, exact page render once typing pauses (shows text after it shifting too).
  clearTimeout(re.timer);
  re.timer = setTimeout(async () => {
    const edits = (p.edits || []).filter((e) => e.run !== r.id);
    if (text !== r.text) edits.push({ run: r.id, text });
    const wrap = pageWrap(i); if (!wrap) return;
    const done = await renderPage(wrap, S.gen, edits.length ? edits : [{ run: r.id, text: r.text }]);
    if (done && S.runEditor === re && editorText(ed) === text) live.innerHTML = '';
  }, 250);
}
// Flattened text: paint the exact new letters straight away over the old ones.
function drawLivePicture(re, text) {
  const { i, r, live } = re; const p = S.pages[i];
  if (r.mode !== 'picture' || p.origRot) return;
  const pv = TextEdit.previewPicture(r, text); if (!pv || pv.missing.length) return;
  const vp = getPdfPage(p).getViewport({ scale: 1 }); const sc = S.scale;
  const box = (x0, x1) => { const [ax, ay] = vp.convertToViewportPoint(x0, pv.y + pv.h), [bx, by] = vp.convertToViewportPoint(x1, pv.y); return { left: Math.min(ax, bx) * sc, top: Math.min(ay, by) * sc, width: Math.abs(bx - ax) * sc, height: Math.abs(by - ay) * sc }; };
  live.innerHTML = '';
  const cover = el('div', 'live-cover'); const cb = box(pv.oldX0, Math.max(pv.oldX1, pv.x + pv.w));
  Object.assign(cover.style, { left: cb.left + 'px', top: cb.top + 'px', width: cb.width + 'px', height: cb.height + 'px' });
  const c = el('canvas', 'live-strip'); c.width = pv.W; c.height = pv.H; const nb = box(pv.x, pv.x + pv.w);
  Object.assign(c.style, { left: nb.left + 'px', top: nb.top + 'px', width: nb.width + 'px', height: nb.height + 'px' });
  const g = c.getContext('2d'); const img = g.createImageData(pv.W, pv.H); const row = Math.ceil(pv.W / 8);
  for (let y = 0; y < pv.H; y++) for (let x = 0; x < pv.W; x++) {
    if ((pv.data[y * row + (x >> 3)] >> (7 - (x & 7))) & 1) img.data[(y * pv.W + x) * 4 + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  live.append(cover, c);
}
function closeRunEditor() {
  const re = S.runEditor; S.runEditor = null;
  if (re) { clearTimeout(re.timer); re.ed.remove(); re.live.remove(); re.hint.remove(); }
}
function cancelRunEditor() {
  const re = S.runEditor; if (!re) return;
  const changed = editorText(re.ed) !== re.start;
  closeRunEditor();
  if (changed) rerenderPage(re.i); else renderOverlay(re.i);
}
// leaving = the user clicked away: never trap them in the box.
function commitRunEditor(leaving = false) {
  const re = S.runEditor; if (!re) return;
  const { i, r, ed } = re; const p = S.pages[i];
  const text = editorText(ed);
  if (text === runText(p, r)) { closeRunEditor(); if (text !== re.start) rerenderPage(i); else renderOverlay(i); return; }
  const missing = TextEdit.missingChars(r, text);
  if (missing.length) {
    if (leaving) { toast(`Not in this font: ${missing.join(' ')} — change discarded`, 5000); cancelRunEditor(); }
    else ed.focus();
    return;
  }
  const drawn = TextEdit.drawnChars(r, text);
  if (drawn.length) toast(`Not in this PDF: ${drawn.join(' ')} — drawn in ${bestFontFor(r._r.lib)?.font || 'the closest font'}, the font this text uses`, 5000);
  closeRunEditor();
  pushHistory();
  p.edits = (p.edits || []).filter((e) => e.run !== r.id);
  if (text !== r.text) p.edits.push({ run: r.id, text });
  rerenderPage(i);
}
// Double-click on text in Select mode starts editing it, like a word processor.
viewer.addEventListener('dblclick', async (e) => {
  if (S.tool !== 'select' || e.target.closest('.annot, .run-editor')) return;
  const wrap = e.target.closest('.page-wrap'); if (!wrap) return;
  const i = +wrap.dataset.i; const p = S.pages[i]; const pt = toLocal(e, i);
  const runs = await getRuns(p);
  const hit = runs.find((r) => { if (!r.text.trim()) return false; const b = runRect(p, r); return pt.x >= b.x && pt.x <= b.x + b.w && pt.y >= b.y && pt.y <= b.y + b.h; });
  if (hit) { e.preventDefault(); getSelection().removeAllRanges(); openRunEditor(i, hit.id, { x: e.clientX, y: e.clientY }); }
});
function rerenderPage(i) {
  const wrap = pageWrap(i);
  if (wrap) { delete wrap.dataset.rendered; renderPage(wrap, S.gen); }
  renderOverlay(i); buildThumbs();
}

// ---------- text editing ----------
function beginEdit(i, a, snap = snapshot(), forceCommit = false) {
  commitEdit();
  S.editing = a.id; S.sel = a.id; S.editPage = i; S.editSnap = snap; S.editForce = forceCommit; S.editOrig = a.text;
  syncPropsFrom(a); renderOverlay(i);
}
function startEditDom(d) {
  try { d.contentEditable = 'plaintext-only'; } catch { d.contentEditable = 'true'; }
  if (d.contentEditable !== 'plaintext-only') d.contentEditable = 'true';
  d.spellcheck = false;
  d.addEventListener('blur', () => setTimeout(commitEdit, 0));
  requestAnimationFrame(() => {
    d.focus();
    const r = document.createRange(); r.selectNodeContents(d); r.collapse(false);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  });
}
function commitEdit() {
  if (S.editing == null) return;
  const i = S.editPage; const p = S.pages[i]; const id = S.editing;
  const a = p && p.annots.find((x) => x.id === id);
  S.editing = null;
  if (!a) return;
  const d = pageWrap(i)?.querySelector(`.annot[data-id="${id}"]`);
  const txt = d ? d.innerText.replace(/\n$/, '') : a.text;
  if (!txt.trim()) {
    p.annots = p.annots.filter((x) => x.id !== id);
    if (S.sel === id) S.sel = null;
    if (S.editOrig) pushHistory(S.editSnap); // an existing text was emptied
  } else if (txt !== S.editOrig || S.editForce) { pushHistory(S.editSnap); a.text = txt; }
  renderOverlay(i);
}

// ---------- pointer interaction ----------
function toLocal(e, i) {
  const p = S.pages[i]; const sc = S.scale;
  const r = pageWrap(i).getBoundingClientRect();
  const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
  const t = (-p.extraRot * Math.PI) / 180;
  const rx = dx * Math.cos(t) - dy * Math.sin(t), ry = dx * Math.sin(t) + dy * Math.cos(t);
  return { x: (rx + (p.w * sc) / 2) / sc, y: (ry + (p.h * sc) / 2) / sc };
}
const findAnnot = (i, id) => S.pages[i].annots.find((a) => a.id === +id);
function select(id, i) { S.sel = id; const a = id != null ? findAnnot(i, id) : null; if (a) syncPropsFrom(a); S.pages.forEach((_, k) => renderOverlay(k)); }

viewer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const wrap = e.target.closest('.page-wrap'); if (!wrap) return;
  const i = +wrap.dataset.i; const p = S.pages[i];
  if (e.target.closest('.run-editor')) return;
  if (S.runEditor && e.detail > 1) return; // double-click inside a word: let the browser select it
  const node = e.target.closest('.annot');
  if (node && +node.dataset.id === S.editing) return; // typing / caret inside the box
  const pt = toLocal(e, i);
  const tool = S.tool;

  if (e.target.classList.contains('handle') && node) { e.preventDefault(); return dragAnnot(e, i, findAnnot(i, node.dataset.id), node, 'resize'); }
  if (node) {
    const a = findAnnot(i, node.dataset.id);
    if (a.type === 'text' && (tool === 'text' || tool === 'edittext')) { e.preventDefault(); return beginEdit(i, a); }
    if (tool === 'select') { e.preventDefault(); commitEdit(); if (S.sel !== a.id) select(a.id, i); return dragAnnot(e, i, a, pageWrap(i).querySelector(`.annot[data-id="${a.id}"]`), 'move'); }
  }
  if (tool === 'edittext' && e.target.classList.contains('txt-hit')) { e.preventDefault(); return openRunEditor(i, +e.target.dataset.run, { x: e.clientX, y: e.clientY }); }
  if (tool === 'select') { commitEdit(); if (S.sel != null) select(null); return; }
  if (tool === 'text') {
    e.preventDefault(); commitEdit();
    const snap = snapshot(); const pr = S.props;
    const a = { id: uid++, type: 'text', x: pt.x, y: pt.y - pr.size * 0.6, size: pr.size, font: pr.font, bold: pr.bold, color: pr.color, text: '' };
    p.annots.push(a); return beginEdit(i, a, snap);
  }
  if (tool === 'image') { e.preventDefault(); return placeImage(i, pt); }
  if (['whiteout', 'rect', 'highlight'].includes(tool)) { e.preventDefault(); commitEdit(); return drawBox(e, i, pt, tool); }
  if (tool === 'ink') { e.preventDefault(); commitEdit(); return drawInk(e, i, pt); }
});

function trackPointer(onMove, onUp) {
  const mv = (e) => onMove(e);
  const up = (e) => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); onUp(e); };
  window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
}
function dragAnnot(e0, i, a, node, mode) {
  if (!a || !node) return;
  const start = toLocal(e0, i); const sc = S.scale;
  const w0 = node.offsetWidth / sc, h0 = node.offsetHeight / sc;
  let dx = 0, dy = 0, sx = 1, sy = 1, moved = false;
  node.style.transformOrigin = '0 0';
  trackPointer((e) => {
    const pt = toLocal(e, i); dx = pt.x - start.x; dy = pt.y - start.y;
    if (Math.abs(dx) + Math.abs(dy) > 0.5) moved = true;
    if (mode === 'move') node.style.transform = `translate(${dx * sc}px,${dy * sc}px)`;
    else {
      sx = Math.max(0.05, (w0 + dx) / w0); sy = Math.max(0.05, (h0 + dy) / h0);
      if (a.type === 'text' || (a.type === 'image' && !e.shiftKey)) sx = sy = Math.max(sx, sy) === sx ? sx : sy; // keep proportions
      node.style.transform = `scale(${sx},${sy})`;
    }
  }, () => {
    node.style.transform = '';
    if (!moved) return;
    pushHistory();
    if (mode === 'move') {
      if (a.type === 'ink') a.pts = a.pts.map(([x, y]) => [x + dx, y + dy]); else { a.x += dx; a.y += dy; }
    } else if (a.type === 'text') a.size = Math.max(4, Math.round(a.size * sy * 10) / 10);
    else if (a.type === 'ink') { const b = inkBox(a); a.pts = a.pts.map(([x, y]) => [b.x + (x - b.x) * sx, b.y + (y - b.y) * sy]); }
    else { a.w *= sx; a.h *= sy; }
    syncPropsFrom(a); renderOverlay(i);
  });
}
function drawBox(e0, i, start, mode) {
  const ov = pageWrap(i).querySelector('.overlay'); const sc = S.scale; const pr = S.props;
  const pv = el('div', 'preview'); ov.append(pv);
  const style = mode === 'whiteout' ? { background: pr.fill, outline: '1px dashed #999' } : mode === 'highlight' ? { background: pr.color, opacity: '0.4' } : { border: `${pr.stroke * sc}px solid ${pr.color}`, boxSizing: 'border-box' };
  Object.assign(pv.style, style);
  let r = { x: start.x, y: start.y, w: 0, h: 0 };
  trackPointer((e) => {
    const pt = toLocal(e, i);
    r = { x: Math.min(start.x, pt.x), y: Math.min(start.y, pt.y), w: Math.abs(pt.x - start.x), h: Math.abs(pt.y - start.y) };
    Object.assign(pv.style, { left: r.x * sc + 'px', top: r.y * sc + 'px', width: r.w * sc + 'px', height: r.h * sc + 'px' });
  }, () => {
    pv.remove();
    if (r.w < 3 || r.h < 3) return;
    pushHistory();
    const a = { id: uid++, type: 'box', mode, ...r, color: mode === 'whiteout' ? pr.fill : pr.color, stroke: pr.stroke };
    S.pages[i].annots.push(a); S.sel = a.id; renderOverlay(i);
  });
}
function drawInk(e0, i, start) {
  const ov = pageWrap(i).querySelector('.overlay'); const p = S.pages[i]; const pr = S.props;
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg'); svg.setAttribute('class', 'preview');
  svg.setAttribute('viewBox', `0 0 ${p.w} ${p.h}`); Object.assign(svg.style, { inset: '0', width: '100%', height: '100%' });
  const path = document.createElementNS(svgNS, 'path');
  Object.entries({ fill: 'none', stroke: pr.color, 'stroke-width': pr.stroke, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }).forEach(([k, v]) => path.setAttribute(k, v));
  svg.append(path); ov.append(svg);
  const pts = [[start.x, start.y]];
  trackPointer((e) => {
    const pt = toLocal(e, i); const [lx, ly] = pts[pts.length - 1];
    if (Math.hypot(pt.x - lx, pt.y - ly) < 0.6) return;
    pts.push([pt.x, pt.y]); path.setAttribute('d', inkPath(pts));
  }, () => {
    svg.remove();
    if (pts.length < 2) pts.push([start.x + 0.1, start.y + 0.1]); // a dot
    pushHistory();
    S.pages[i].annots.push({ id: uid++, type: 'ink', pts, color: pr.color, stroke: pr.stroke });
    renderOverlay(i);
  });
}

// ---------- images ----------
$('#imageBtn').onclick = () => { if (S.pages.length) $('#imgIn').click(); };
$('#imgIn').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); });
  const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = url; });
  let data = url;
  // pdf-lib embeds only PNG/JPEG; convert anything else to PNG.
  if (!/^data:image\/(png|jpe?g);/.test(url)) {
    const c = el('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; c.getContext('2d').drawImage(img, 0, 0); data = c.toDataURL('image/png');
  }
  const k = Math.min(1, 220 / Math.max(img.naturalWidth, img.naturalHeight));
  S.pendingImage = { data, w: img.naturalWidth * k, h: img.naturalHeight * k };
  setTool('image'); toast('Click on a page to place the image');
};
function placeImage(i, pt) {
  const im = S.pendingImage; if (!im) return setTool('select');
  pushHistory();
  const a = { id: uid++, type: 'image', data: im.data, x: pt.x - im.w / 2, y: pt.y - im.h / 2, w: im.w, h: im.h };
  S.pages[i].annots.push(a); S.pendingImage = null; S.sel = a.id; setTool('select');
}

// ---------- tools & properties ----------
function setTool(t) {
  commitEdit(); commitRunEditor(true);
  if (t !== 'image') S.pendingImage = null;
  S.tool = t; document.body.dataset.tool = t;
  document.querySelectorAll('header [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  if (t !== 'select') S.sel = null;
  S.pages.forEach((_, i) => renderOverlay(i));
}
document.querySelectorAll('header [data-tool]').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));

function syncPropsFrom(a) {
  const pr = S.props;
  if (a.type === 'text') { pr.color = a.color; pr.size = a.size; pr.font = a.font; pr.bold = a.bold; }
  else if (a.type === 'box' && a.mode === 'whiteout') pr.fill = a.color;
  else { pr.color = a.color; if (a.stroke) pr.stroke = a.stroke; }
  showProps();
}
function showProps() {
  const pr = S.props;
  $('#pColor').value = pr.color; $('#pFill').value = pr.fill; $('#pFont').value = pr.font;
  $('#pSize').value = pr.size; $('#pStroke').value = pr.stroke; $('#pBold').classList.toggle('on', pr.bold);
}
function selectedAnnot() {
  for (let i = 0; i < S.pages.length; i++) { const a = S.pages[i].annots.find((x) => x.id === S.sel); if (a) return [a, i]; }
  return [null, -1];
}
function changeProp(key, val) {
  S.props[key] = val; showProps();
  const [a, i] = selectedAnnot(); if (!a) return;
  const applies = { color: a.type !== 'image' && !(a.type === 'box' && a.mode === 'whiteout'), fill: a.type === 'box' && a.mode === 'whiteout', size: a.type === 'text', font: a.type === 'text', bold: a.type === 'text', stroke: a.type === 'ink' || (a.type === 'box' && a.mode === 'rect') };
  if (!applies[key]) return;
  // Keep any text being typed: save it before re-rendering.
  const d = pageWrap(i)?.querySelector(`.annot[data-id="${a.id}"]`);
  if (S.editing === a.id && d) a.text = d.innerText.replace(/\n$/, '');
  pushHistory();
  if (key === 'fill') a.color = val; else if (key === 'size') a.size = val; else a[key] = val;
  renderOverlay(i);
}
$('#pColor').oninput = (e) => changeProp('color', e.target.value);
$('#pFill').oninput = (e) => changeProp('fill', e.target.value);
$('#pFont').onchange = (e) => changeProp('font', e.target.value);
$('#pSize').onchange = (e) => { const v = parseFloat(e.target.value); if (v > 0) changeProp('size', v); };
$('#pStroke').onchange = (e) => { const v = parseFloat(e.target.value); if (v > 0) changeProp('stroke', v); };
$('#pBold').onmousedown = (e) => e.preventDefault(); // keep focus in the text being edited
$('#pBold').onclick = () => changeProp('bold', !S.props.bold);
function deleteSelected() {
  const [a, i] = selectedAnnot(); if (!a) return;
  if (S.editing === a.id) S.editing = null;
  pushHistory(); S.pages[i].annots = S.pages[i].annots.filter((x) => x !== a); S.sel = null; renderOverlay(i);
}
$('#delBtn').onclick = deleteSelected;

// ---------- thumbnails & page operations ----------
let dragFrom = null;
function buildThumbs() {
  const gen = S.gen; thumbs.innerHTML = '';
  S.pages.forEach((p, i) => {
    const t = el('div', 'thumb'); t.draggable = true;
    const c = el('canvas'); const num = el('div', 'num'); num.textContent = i + 1;
    const ops = el('div', 'ops');
    [['↺', 'Rotate left', () => rotatePage(i, -90)], ['↻', 'Rotate right', () => rotatePage(i, 90)], ['↑', 'Move up', () => movePage(i, i - 1)], ['↓', 'Move down', () => movePage(i, i + 1)], ['✕', 'Delete page', () => deletePage(i)]]
      .forEach(([txt, title, fn]) => { const b = el('button'); b.textContent = txt; b.title = title; b.onclick = (e) => { e.stopPropagation(); fn(); }; ops.append(b); });
    t.append(c, num, ops); thumbs.append(t);
    t.onclick = () => pageWrap(i)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    t.ondragstart = () => { dragFrom = i; };
    t.ondragover = (e) => { e.preventDefault(); t.classList.add('drag-over'); };
    t.ondragleave = () => t.classList.remove('drag-over');
    t.ondrop = (e) => { e.preventDefault(); e.stopPropagation(); t.classList.remove('drag-over'); if (dragFrom != null && dragFrom !== i) movePage(dragFrom, i); dragFrom = null; };
  });
  // Render thumbnails one at a time so big files stay responsive.
  (async () => {
    const canvases = thumbs.querySelectorAll('canvas');
    for (let i = 0; i < S.pages.length; i++) {
      if (gen !== S.gen) return;
      const p = S.pages[i]; let page; try { page = await getRenderPage(p); } catch { page = getPdfPage(p); }
      const base = page.getViewport({ scale: 1, rotation: (p.origRot + p.extraRot) % 360 });
      const vp = page.getViewport({ scale: 120 / Math.max(base.width, base.height) * 1.5, rotation: (p.origRot + p.extraRot) % 360 });
      const c = canvases[i]; c.width = vp.width; c.height = vp.height; c.style.width = vp.width / 1.5 + 'px';
      try { await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise; } catch { /* superseded */ }
    }
  })();
}
function rotatePage(i, d) { commitEdit(); pushHistory(); const p = S.pages[i]; p.extraRot = (p.extraRot + d + 360) % 360; refresh(); }
function movePage(from, to) {
  if (to < 0 || to >= S.pages.length) return;
  commitEdit(); pushHistory(); const [p] = S.pages.splice(from, 1); S.pages.splice(to, 0, p); refresh();
}
function deletePage(i) {
  if (S.pages.length === 1) return toast('A PDF needs at least one page');
  commitEdit(); pushHistory(); S.pages.splice(i, 1); S.sel = null; refresh(); toast('Page deleted (Ctrl+Z to undo)');
}

// ---------- zoom ----------
function setZoom(z) { commitEdit(); S.scale = Math.min(4, Math.max(0.25, Math.round(z * 100) / 100)); buildViewer(); }
$('#zoomIn').onclick = () => setZoom(S.scale + 0.25);
$('#zoomOut').onclick = () => setZoom(S.scale - 0.25);
$('#fitBtn').onclick = () => { if (!S.pages.length) return; const maxW = Math.max(...S.pages.map((p) => (p.extraRot % 180 ? p.h : p.w))); setZoom((scroller.clientWidth - 60) / maxW); };

// ---------- build the output PDF ----------
const hexRgb = (h) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
function encodable(text, font) {
  // Standard PDF fonts cover Latin characters only; swap anything else for "?".
  let out = '';
  for (const ch of text) { try { font.encodeText(ch); out += ch; } catch { out += '?'; } }
  return out;
}
// Pages from one file: edit that file itself, so everything not touched (bookmarks,
// links, form fields, metadata, fonts) stays exactly as it was. Pages from several
// files: copy them into a new document.
async function openOutputDoc() {
  const srcs = new Set(S.pages.map((p) => p.src));
  if (srcs.size === 1) {
    const src = S.pages[0].src;
    const doc = await PDFDocument.load(S.sources[src].bytes, { updateMetadata: false });
    const orig = doc.getPages();
    const wanted = S.pages.map((p) => orig[p.idx]);
    const unchangedOrder = wanted.length === orig.length && wanted.every((pg, k) => pg === orig[k]);
    if (!unchangedOrder) {
      for (let k = orig.length - 1; k >= 0; k--) doc.removePage(k);
      wanted.forEach((pg) => doc.addPage(pg));
    }
    return { doc, pages: wanted };
  }
  const doc = await PDFDocument.create();
  const libDocs = await Promise.all(S.sources.map((s) => PDFDocument.load(s.bytes, { updateMetadata: false })));
  const pages = [];
  for (const p of S.pages) { const [pg] = await doc.copyPages(libDocs[p.src], [p.idx]); doc.addPage(pg); pages.push(pg); }
  return { doc, pages };
}
async function buildPdf() {
  commitEdit(); commitRunEditor(true);
  const { doc: out, pages } = await openOutputDoc();
  const fonts = {};
  const font = async (f, bold) => { const k = PDF_FONTS[f][bold ? 1 : 0]; return (fonts[k] ||= await out.embedFont(k)); };
  const images = {};
  for (let n = 0; n < S.pages.length; n++) {
    const p = S.pages[n]; const page = pages[n];
    if (p.extraRot) page.setRotation(degrees((p.origRot + p.extraRot) % 360));
    if (p.edits && p.edits.length) {
      const r = TextEdit.applyEdits(out, page, p.edits, await getLibrary(p.src));
      if (r.skipped.length) throw new Error(`a text edit on page ${n + 1} could not be applied`);
    }
    if (!p.annots.length) continue;
    const vp = getPdfPage(p).getViewport({ scale: 1 });
    const P = (x, y) => vp.convertToPdfPoint(x, y);
    const rot = degrees(p.origRot); // keeps drawings upright relative to the page as shown
    const rectOf = (x, y, w, h) => {
      const [ax, ay] = P(x, y), [bx, by] = P(x + w, y + h);
      return { x: Math.min(ax, bx), y: Math.min(ay, by), width: Math.abs(bx - ax), height: Math.abs(by - ay) };
    };
    for (const a of p.annots) {
      if (a.type === 'box') {
        const r = rectOf(a.x, a.y, a.w, a.h);
        if (a.mode === 'whiteout') page.drawRectangle({ ...r, color: hexRgb(a.color) });
        else if (a.mode === 'highlight') page.drawRectangle({ ...r, color: hexRgb(a.color), opacity: 0.4, blendMode: BlendMode.Multiply });
        else { const s = a.stroke / 2; page.drawRectangle({ ...rectOf(a.x + s, a.y + s, a.w - 2 * s, a.h - 2 * s), borderColor: hexRgb(a.color), borderWidth: a.stroke }); }
      } else if (a.type === 'text') {
        const f = await font(a.font, a.bold);
        a.text.split('\n').forEach((line, k) => {
          if (!line) return;
          const [x, y] = P(a.x, a.y + k * 1.2 * a.size + BASELINE[a.font] * a.size);
          page.drawText(encodable(line, f), { x, y, size: a.size, font: f, color: hexRgb(a.color), rotate: rot });
        });
      } else if (a.type === 'ink') {
        const pts = a.pts.map(([x, y]) => P(x, y));
        for (let k = 1; k < pts.length; k++) {
          page.drawLine({ start: { x: pts[k - 1][0], y: pts[k - 1][1] }, end: { x: pts[k][0], y: pts[k][1] }, thickness: a.stroke, color: hexRgb(a.color), lineCap: LineCapStyle.Round });
        }
      } else if (a.type === 'image') {
        const img = (images[a.data] ||= await (a.data.startsWith('data:image/png') ? out.embedPng(a.data) : out.embedJpg(a.data)));
        const [x, y] = P(a.x, a.y + a.h); // image bottom-left as shown
        page.drawImage(img, { x, y, width: a.w, height: a.h, rotate: rot });
      }
    }
  }
  return out.save();
}

// ---------- protection (lock on save) ----------
const protectSel = $('#protectSel');
S.lock = null; S.password = null;
function setLock(lock) {
  S.lock = lock; S.password = null;
  const opt = protectSel.querySelector('[value=original]');
  opt.disabled = !lock;
  opt.textContent = lock ? `Same lock as original (${lock.info})` : 'Same lock as original';
  protectSel.value = lock ? 'original' : 'none';
}
let lastProtect = 'none';
protectSel.onfocus = () => { lastProtect = protectSel.value; };
protectSel.onchange = () => {
  if (protectSel.value !== 'password') { lastProtect = protectSel.value; return; }
  $('#userPw').value = ''; $('#ownerPw').value = ''; $('#blockCopy').checked = false;
  $('#pwDlg').showModal();
};
$('#pwDlg').addEventListener('close', () => {
  const ok = $('#pwDlg').returnValue === 'ok';
  const userPw = $('#userPw').value, ownerPw = $('#ownerPw').value;
  if (ok && (userPw || ownerPw)) {
    S.password = { userPw, ownerPw, blockCopy: $('#blockCopy').checked };
    protectSel.querySelector('[value=password]').textContent = `My password (${userPw ? 'open' : ''}${userPw && ownerPw ? ' + ' : ''}${ownerPw ? 'edit' : ''})`;
    $('#userPw').value = ''; $('#ownerPw').value = '';
  } else {
    if (ok) toast('Enter at least one password');
    protectSel.value = S.password ? 'password' : lastProtect;
  }
});
// Applies the chosen lock to the finished PDF bytes (done by qpdf on the local server).
async function applyProtection(bytes) {
  const mode = protectSel.value;
  if (mode === 'none') return bytes;
  const headers = { 'Content-Type': 'application/pdf', 'X-Mode': mode };
  if (mode === 'original') headers['X-Lock-Id'] = S.lock.id;
  else {
    if (!S.password) throw new Error('choose a password first');
    headers['X-User-Pw'] = encodeURIComponent(S.password.userPw);
    headers['X-Owner-Pw'] = encodeURIComponent(S.password.ownerPw);
    headers['X-Block-Copy'] = S.password.blockCopy ? '1' : '0';
  }
  const res = await fetch('/encrypt', { method: 'POST', body: bytes, headers });
  if (!res.ok) throw new Error('could not lock the PDF: ' + (await res.text()));
  return new Uint8Array(await res.arrayBuffer());
}
const finalPdf = async () => applyProtection(await buildPdf());

// ---------- save ----------
const editedName = () => (S.fileHandle ? S.fileName : S.fileName.replace(/\.pdf$/i, '') + '-edited.pdf');
async function save(forceAs = false) {
  if (!S.pages.length) return;
  try {
    // Chrome/Edge: write straight to a file on disk; later saves overwrite the same file.
    if (window.showSaveFilePicker) {
      if (!S.fileHandle || forceAs) {
        const h = await window.showSaveFilePicker({ suggestedName: editedName(), types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] });
        S.fileHandle = h; S.fileName = h.name;
      }
      toast('Saving…', 10000);
      const bytes = await finalPdf();
      const w = await S.fileHandle.createWritable(); await w.write(bytes); await w.close();
      setDirty(false); toast('Saved ' + S.fileName + (protectSel.value !== 'none' ? ' (locked)' : ''));
    } else await download();
  } catch (e) {
    if (e.name === 'AbortError') return;
    console.error(e); toast('Save failed: ' + (e.message || e), 5000);
  }
}
async function download() {
  if (!S.pages.length) return;
  try {
    toast('Preparing…', 10000);
    const bytes = await finalPdf();
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const a = el('a'); a.href = url; a.download = editedName(); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    setDirty(false); toast('Downloaded ' + a.download);
  } catch (e) { console.error(e); toast('Export failed: ' + (e.message || e), 5000); }
}
$('#saveBtn').onclick = () => save(false);
$('#saveAsBtn').onclick = () => save(true);
$('#downloadBtn').onclick = download;
if (!window.showSaveFilePicker) { $('#saveAsBtn').style.display = 'none'; $('#saveBtn').title = 'Save (downloads the file in this browser)'; }

// ---------- files, drag & drop, keys ----------
$('#openBtn').onclick = $('#emptyOpen').onclick = () => $('#fileIn').click();
$('#mergeBtn').onclick = () => $('#mergeIn').click();
$('#fileIn').onchange = (e) => { openFile(e.target.files[0]); e.target.value = ''; };
$('#mergeIn').onchange = (e) => { appendFiles([...e.target.files]); e.target.value = ''; };
$('#undoBtn').onclick = undo; $('#redoBtn').onclick = redo;
window.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); document.body.classList.add('dragging'); } });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
window.addEventListener('drop', (e) => {
  document.body.classList.remove('dragging');
  const files = [...(e.dataTransfer?.files || [])].filter((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
  if (!files.length) return; e.preventDefault();
  if (S.pages.length && e.shiftKey) appendFiles(files); else openFile(files[0]);
});
window.addEventListener('beforeunload', (e) => { if (S.dirty) { e.preventDefault(); e.returnValue = ''; } });
window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey; const k = e.key.toLowerCase();
  if (mod && k === 's') { e.preventDefault(); save(e.shiftKey); return; }
  if (mod && k === 'o') { e.preventDefault(); $('#fileIn').click(); return; }
  const typing = S.editing != null || S.runEditor || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName);
  if (e.key === 'Escape') { if (S.editing != null) document.activeElement.blur(); else { setTool('select'); select(null); } return; }
  if (typing) return;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && k === 'y') { e.preventDefault(); redo(); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); return; }
  if (mod || e.altKey) return;
  const map = { v: 'select', e: 'edittext', t: 'text', d: 'ink', h: 'highlight', w: 'whiteout', r: 'rect' };
  if (map[k]) setTool(map[k]);
});

setTool('select'); showProps(); updateStatus();
