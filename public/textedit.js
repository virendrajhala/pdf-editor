// In-place editing of existing PDF text, keeping the original font.
// 1. Read the page's content stream and split it into operators (keeping each
//    operator's exact byte range, so untouched parts are written back unchanged).
// 2. Replay the text state (fonts, matrices, spacing) to find where every
//    text-show operator draws and what it says (via the font's ToUnicode map).
// 3. Group neighbouring shows in the same font on the same baseline into "runs"
//    — the unit the user clicks and retypes.
// 4. To edit a run: encode the new text with the SAME embedded font (only letters
//    that exist in it), put it in the run's first show operator, empty the rest,
//    and shift later text on that line by the width change.
// 5. Write the new content stream to the page; everything else stays as it was.
// "Flattened" PDFs keep the real text invisible and show each span as a picture
// (a 1-bit mask). There, the new text is assembled from the letter shapes already in
// those pictures (same page, same size and style), so it looks identical; the
// invisible text is updated too, so copy/search shows the new words.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('pdf-lib'));
  else root.TextEdit = factory(root.PDFLib);
})(typeof self !== 'undefined' ? self : this, function (PDFLib) {
  'use strict';
  const { PDFName, PDFDict, PDFArray, PDFNumber, PDFRawStream, PDFRef, decodePDFRawStream } = PDFLib;

  // ---------- bytes ----------
  const toLatin1 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return s; };
  const fromLatin1 = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff; return u; };
  function streamText(obj) {
    if (obj instanceof PDFRawStream) return toLatin1(decodePDFRawStream(obj).decode());
    if (obj && typeof obj.getContents === 'function') return toLatin1(obj.getContents());
    return '';
  }

  // ---------- content stream tokenizer ----------
  const isWs = (c) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
  const DELIM = '()<>[]{}/%';
  function parseContent(s) {
    const n = s.length; let i = 0;
    const ops = []; let args = []; let argStart = -1;
    const skipWs = () => {
      while (i < n) {
        const c = s.charCodeAt(i);
        if (isWs(c)) i++;
        else if (c === 37) { while (i < n && s[i] !== '\n' && s[i] !== '\r') i++; }
        else break;
      }
    };
    const readLiteral = () => {
      i++; let depth = 1, out = '';
      while (i < n) {
        const c = s[i++];
        if (c === '\\') {
          const e = s[i++];
          if (e === 'n') out += '\n'; else if (e === 'r') out += '\r'; else if (e === 't') out += '\t';
          else if (e === 'b') out += '\b'; else if (e === 'f') out += '\f';
          else if (e >= '0' && e <= '7') {
            let oct = e; while (oct.length < 3 && s[i] >= '0' && s[i] <= '7') oct += s[i++];
            out += String.fromCharCode(parseInt(oct, 8) & 0xff);
          } else if (e === '\r') { if (s[i] === '\n') i++; } else if (e === '\n') { /* line continuation */ }
          else out += e;
        } else if (c === '(') { depth++; out += c; }
        else if (c === ')') { if (--depth === 0) break; out += c; }
        else out += c;
      }
      return { t: 'str', v: out };
    };
    const readHex = () => {
      i++; let h = '';
      while (i < n && s[i] !== '>') { if (/[0-9a-fA-F]/.test(s[i])) h += s[i]; i++; }
      i++; if (h.length % 2) h += '0';
      let out = ''; for (let k = 0; k < h.length; k += 2) out += String.fromCharCode(parseInt(h.substr(k, 2), 16));
      return { t: 'str', v: out, hex: true };
    };
    const readValue = () => {
      const c = s[i];
      if (c === '(') return readLiteral();
      if (c === '<') {
        if (s[i + 1] === '<') { // dictionary (marked-content properties): skip over it
          i += 2;
          for (;;) { skipWs(); if (i >= n) break; if (s[i] === '>' && s[i + 1] === '>') { i += 2; break; } readValue(); }
          return { t: 'dict' };
        }
        return readHex();
      }
      if (c === '[') {
        i++; const items = [];
        for (;;) { skipWs(); if (i >= n) break; if (s[i] === ']') { i++; break; } const v = readValue(); items.push(v.t === 'op' ? { t: 'kw', v: v.v } : v); }
        return { t: 'arr', items };
      }
      if (c === '/') {
        let j = i + 1; while (j < n && !isWs(s.charCodeAt(j)) && !DELIM.includes(s[j])) j++;
        const v = s.slice(i + 1, j); i = j; return { t: 'name', v };
      }
      let j = i; while (j < n && !isWs(s.charCodeAt(j)) && !DELIM.includes(s[j])) j++;
      if (j === i) { i++; return { t: 'junk' }; }
      const tok = s.slice(i, j); i = j;
      if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) return { t: 'num', v: parseFloat(tok) };
      if (tok === 'true' || tok === 'false' || tok === 'null') return { t: 'kw', v: tok };
      return { t: 'op', v: tok };
    };
    for (;;) {
      skipWs(); if (i >= n) break;
      const start = i; const v = readValue();
      if (v.t !== 'op') { if (!args.length) argStart = start; args.push(v); continue; }
      ops.push({ op: v.v, args, start: args.length ? argStart : start, opStart: start, end: i });
      args = [];
      if (v.v === 'ID') { // inline image data runs until "EI"
        i++;
        const re = /[\s\0]EI(?=[\s\0]|$)/g; re.lastIndex = i;
        const m = re.exec(s); const end = m ? m.index + 3 : n;
        ops.push({ op: 'EI', args: [], start: i, opStart: i, end }); i = end;
      }
    }
    return ops;
  }

  // ---------- matrices ----------
  const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
  const apply = (m, x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

  // ---------- fonts ----------
  const WIN_ANSI_HIGH = { 128: '€', 130: '‚', 131: 'ƒ', 132: '„', 133: '…', 134: '†', 135: '‡', 136: 'ˆ', 137: '‰', 138: 'Š', 139: '‹', 140: 'Œ', 142: 'Ž', 145: '‘', 146: '’', 147: '“', 148: '”', 149: '•', 150: '–', 151: '—', 152: '˜', 153: '™', 154: 'š', 155: '›', 156: 'œ', 158: 'ž', 159: 'Ÿ' };
  const winAnsi = (c) => WIN_ANSI_HIGH[c] || (c >= 32 ? String.fromCharCode(c) : '');
  const utf16be = (b) => { let o = ''; for (let k = 0; k + 1 < b.length; k += 2) o += String.fromCharCode((b.charCodeAt(k) << 8) | b.charCodeAt(k + 1)); return o; };
  const hexToInt = (h) => parseInt(h, 16);
  const hexToStr = (h) => { let o = ''; for (let k = 0; k < h.length; k += 2) o += String.fromCharCode(parseInt(h.substr(k, 2), 16)); return o; };

  function parseToUnicode(text) {
    const map = new Map();
    const chars = /beginbfchar([\s\S]*?)endbfchar/g; let m;
    while ((m = chars.exec(text))) {
      const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g; let p;
      while ((p = re.exec(m[1]))) map.set(hexToInt(p[1]), utf16be(hexToStr(p[2])));
    }
    const ranges = /beginbfrange([\s\S]*?)endbfrange/g;
    while ((m = ranges.exec(text))) {
      const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<([0-9a-fA-F]*)>|\[([^\]]*)\])/g; let p;
      while ((p = re.exec(m[1]))) {
        const lo = hexToInt(p[1]), hi = hexToInt(p[2]);
        if (hi - lo > 65535) continue;
        if (p[4] !== undefined) {
          const base = hexToStr(p[4]);
          for (let c = lo; c <= hi; c++) {
            // Increment the last UTF-16 unit for each code in the range.
            const u = utf16be(base); map.set(c, u.slice(0, -1) + String.fromCharCode(u.charCodeAt(u.length - 1) + (c - lo)));
          }
        } else {
          const list = p[5].match(/<([0-9a-fA-F]*)>/g) || [];
          list.forEach((h, k) => map.set(lo + k, utf16be(hexToStr(h.slice(1, -1)))));
        }
      }
    }
    return map;
  }
  const num = (o) => (o instanceof PDFNumber ? o.asNumber() : 0);
  function fontInfo(doc, dict) {
    const lookup = (d, k) => (d ? d.lookup(PDFName.of(k)) : undefined);
    const subtype = String(lookup(dict, 'Subtype') || '').replace('/', '');
    const baseFont = String(lookup(dict, 'BaseFont') || '').replace('/', '').replace(/^[A-Z]{6}\+/, '');
    const info = { baseFont, bold: /bold|black|heavy|semibold|demi/i.test(baseFont), italic: /italic|oblique/i.test(baseFont), supported: true, bytes: 1 };
    const tu = lookup(dict, 'ToUnicode');
    info.toUni = tu instanceof PDFRawStream ? parseToUnicode(streamText(tu)) : new Map();
    if (subtype === 'Type0') {
      const enc = String(lookup(dict, 'Encoding') || '');
      if (enc !== '/Identity-H') info.supported = false; // other CMaps (and vertical text) not handled
      info.bytes = 2;
      const desc = lookup(dict, 'DescendantFonts'); const cid = desc instanceof PDFArray ? desc.lookup(0, PDFDict) : null;
      const dw = cid && cid.lookup(PDFName.of('DW')); info.dw = dw ? num(dw) : 1000;
      const w = new Map(); const W = cid && cid.lookup(PDFName.of('W'));
      if (W instanceof PDFArray) {
        const a = W.asArray().map((x) => doc.context.lookup(x));
        for (let k = 0; k < a.length;) {
          const first = num(a[k]);
          if (a[k + 1] instanceof PDFArray) { a[k + 1].asArray().forEach((x, j) => w.set(first + j, num(doc.context.lookup(x)))); k += 2; }
          else { const last = num(a[k + 1]), width = num(a[k + 2]); for (let c = first; c <= last; c++) w.set(c, width); k += 3; }
        }
      }
      info.width = (c) => (w.has(c) ? w.get(c) : info.dw);
      info.has = (c) => info.toUni.has(c);
      info.uni = (c) => info.toUni.get(c) || '';
    } else {
      const first = num(lookup(dict, 'FirstChar'));
      const ws = lookup(dict, 'Widths');
      const widths = ws instanceof PDFArray ? ws.asArray().map((x) => num(doc.context.lookup(x))) : [];
      const fd = lookup(dict, 'FontDescriptor'); const mw = fd instanceof PDFDict ? num(fd.lookup(PDFName.of('MissingWidth'))) : 0;
      info.width = (c) => (c >= first && c - first < widths.length ? widths[c - first] : mw);
      info.uni = (c) => info.toUni.get(c) || winAnsi(c);
      // Subset fonts list width 0 for letters they don't contain.
      info.has = (c) => (info.toUni.size ? info.toUni.has(c) : info.width(c) > 0);
      if (subtype === 'Type3') info.supported = false;
    }
    const codes = (str) => {
      const out = [];
      if (info.bytes === 2) for (let k = 0; k + 1 < str.length; k += 2) out.push((str.charCodeAt(k) << 8) | str.charCodeAt(k + 1));
      else for (let k = 0; k < str.length; k++) out.push(str.charCodeAt(k));
      return out;
    };
    info.codes = codes;
    // Reverse map (text -> code), only for glyphs the embedded font really has.
    info.rev = new Map();
    const add = (c, u) => { if (u && !info.rev.has(u) && info.has(c)) info.rev.set(u, c); };
    info.toUni.forEach((u, c) => add(c, u));
    if (info.bytes === 1 && !info.toUni.size) for (let c = 32; c < 256; c++) add(c, winAnsi(c));
    info.spaceWidth = info.rev.has(' ') ? info.width(info.rev.get(' ')) || 250 : 250;
    return info;
  }

  // ---------- page analysis ----------
  function pageFonts(doc, page) {
    const res = page.node.Resources();
    const fonts = res && res.lookup(PDFName.of('Font'));
    const cache = new Map();
    return (name) => {
      if (cache.has(name)) return cache.get(name);
      let info = null;
      try { const d = fonts instanceof PDFDict ? fonts.lookup(PDFName.of(name)) : null; if (d instanceof PDFDict) info = fontInfo(doc, d); } catch (e) { info = null; }
      cache.set(name, info); return info;
    };
  }
  function contentRefs(page) {
    const c = page.node.get(PDFName.of('Contents'));
    if (!c) return [];
    const arr = page.node.context.lookup(c);
    if (arr instanceof PDFArray) return arr.asArray();
    return [c];
  }
  function pageContent(doc, page) {
    return contentRefs(page).map((r) => streamText(doc.context.lookup(r))).join('\n');
  }

  function analyze(doc, page, library) {
    const src = pageContent(doc, page);
    const ops = parseContent(src);
    const getFont = pageFonts(doc, page);
    const res = page.node.Resources();
    const extG = res && res.lookup(PDFName.of('ExtGState'));
    const xobjs = res && res.lookup(PDFName.of('XObject'));
    // Fill transparency set by a graphics-state resource (ca 0 = invisible text).
    const fillAlpha = (name, cur) => {
      try { const d = extG instanceof PDFDict ? extG.lookup(PDFName.of(name)) : null; const ca = d && d.lookup(PDFName.of('ca')); return ca instanceof PDFNumber ? ca.asNumber() : cur; } catch { return cur; }
    };
    const imageObj = (name) => {
      try { const x = xobjs instanceof PDFDict ? xobjs.lookup(PDFName.of(name)) : null; return x && String(x.dict.get(PDFName.of('Subtype'))) === '/Image' ? x : null; } catch { return null; }
    };
    const images = [];
    const shapes = []; let pathRects = []; // filled/stroked rectangles (underlines, borders)
    let gs = { ctm: [1, 0, 0, 1, 0, 0], font: null, size: 0, Tc: 0, Tw: 0, Tz: 100, TL: 0, Ts: 0, ca: 1, Tr: 0, lastCm: null };
    const stack = []; let Tm = null, Tlm = null, bt = -1;
    let lastPos = null, lastShowK = -1;
    const shows = []; const pos = new Map();
    const n = (a, j) => (a[j] && a[j].t === 'num' ? a[j].v : 0);
    const setPos = (k, kind, dx, dy) => {
      const factor = mul(Tlm, gs.ctm)[0]; // user-space x per text unit, before the move
      Tlm = mul([1, 0, 0, 1, dx, dy], Tlm); Tm = Tlm;
      pos.set(k, { k, kind, bt, factor, dx, dy, TL: gs.TL });
      lastPos = pos.get(k);
    };
    const show = (k, items) => {
      if (!Tm) return;
      const font = getFont(gs.font);
      const M0 = mul(Tm, gs.ctm); const origin = apply(M0, 0, gs.Ts); let start = null;
      let text = '';
      const th = gs.Tz / 100;
      for (const it of items) {
        if (it.t === 'str') {
          if (!font) continue;
          // Leading kerns (e.g. re-centring in a cell) move the text: it starts here.
          if (!start) start = apply(mul(Tm, gs.ctm), 0, gs.Ts);
          for (const c of font.codes(it.v)) {
            const tx = ((font.width(c) / 1000) * gs.size + gs.Tc + (font.bytes === 1 && c === 32 ? gs.Tw : 0)) * th;
            text += font.uni(c);
            Tm = mul([1, 0, 0, 1, tx, 0], Tm);
          }
        } else if (it.t === 'num') {
          Tm = mul([1, 0, 0, 1, (-it.v / 1000) * gs.size * th, 0], Tm);
          // A big enough backwards kern is a word gap, not letter spacing.
          if (font && -it.v > 0.8 * font.spaceWidth && text && !/\s$/.test(text)) text += ' ';
        }
      }
      const end = apply(mul(Tm, gs.ctm), 0, gs.Ts);
      if (!start) start = origin;
      const rotated = Math.abs(M0[1]) > 1e-3 || Math.abs(M0[2]) > 1e-3 || M0[0] <= 0 || M0[3] <= 0;
      shows.push({
        k, fontName: gs.font, font, size: gs.size, eff: gs.size * Math.abs(M0[3]), xScale: M0[0],
        Tc: gs.Tc, Tw: gs.Tw, Tz: gs.Tz, x: start[0], ox: origin[0], y: start[1], endX: end[0], text, rotated,
        invisible: gs.ca === 0 || gs.Tr === 3 || gs.Tr === 7,
        pos: lastPos && lastPos.k > lastShowK ? lastPos : null, prevShowK: lastShowK, bt,
      });
      lastShowK = k;
    };
    ops.forEach((o, k) => {
      const a = o.args;
      switch (o.op) {
        case 'q': stack.push({ ...gs }); break;
        case 'Q': if (stack.length) gs = stack.pop(); break;
        case 'cm': gs = { ...gs, lastCm: { k, parentA: gs.ctm[0] }, ctm: mul([n(a, 0), n(a, 1), n(a, 2), n(a, 3), n(a, 4), n(a, 5)], gs.ctm) }; break;
        case 'gs': if (a[0] && a[0].t === 'name') gs.ca = fillAlpha(a[0].v, gs.ca); break;
        case 're': {
          const m = gs.ctm;
          if (Math.abs(m[1]) < 1e-3 && Math.abs(m[2]) < 1e-3) {
            const [x0, y0] = apply(m, n(a, 0), n(a, 1)), [x1, y1] = apply(m, n(a, 0) + n(a, 2), n(a, 1) + n(a, 3));
            pathRects.push({ k, factor: m[0], x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) });
          }
          break;
        }
        case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': case 'S': case 's':
          shapes.push(...pathRects); pathRects = []; break;
        case 'n': pathRects = []; break;
        case 'Tr': gs.Tr = n(a, 0); break;
        case 'Do': {
          const m = gs.ctm;
          const obj = a[0] && a[0].t === 'name' ? imageObj(a[0].v) : null;
          if (obj && Math.abs(m[1]) < 1e-3 && Math.abs(m[2]) < 1e-3) {
            images.push({ k, obj, flipX: m[0] < 0, cm: gs.lastCm, x: Math.min(m[4], m[4] + m[0]), y: Math.min(m[5], m[5] + m[3]), w: Math.abs(m[0]), h: Math.abs(m[3]) });
          }
          break;
        }
        case 'BT': Tm = Tlm = [1, 0, 0, 1, 0, 0]; bt = k; lastPos = null; break;
        case 'ET': Tm = Tlm = null; break;
        case 'Tf': gs.font = a[0] && a[0].v; gs.size = n(a, 1); break;
        case 'Tc': gs.Tc = n(a, 0); break;
        case 'Tw': gs.Tw = n(a, 0); break;
        case 'Tz': gs.Tz = n(a, 0); break;
        case 'TL': gs.TL = n(a, 0); break;
        case 'Ts': gs.Ts = n(a, 0); break;
        case 'Td': if (Tlm) setPos(k, 'Td', n(a, 0), n(a, 1)); break;
        case 'TD': if (Tlm) { gs.TL = -n(a, 1); setPos(k, 'Td', n(a, 0), n(a, 1)); } break;
        case 'Tm': if (Tlm) { Tlm = Tm = [n(a, 0), n(a, 1), n(a, 2), n(a, 3), n(a, 4), n(a, 5)]; pos.set(k, { k, kind: 'Tm', bt, factor: gs.ctm[0] }); lastPos = pos.get(k); } break;
        case 'T*': if (Tlm) setPos(k, 'T*', 0, -gs.TL); break;
        case "'": if (Tlm) { setPos(k, 'quote', 0, -gs.TL); show(k, [a[0]]); } break;
        case '"': if (Tlm) { gs.Tw = n(a, 0); gs.Tc = n(a, 1); setPos(k, 'quote', 0, -gs.TL); show(k, [a[2]]); } break;
        case 'Tj': if (a[0]) show(k, [a[0]]); break;
        case 'TJ': if (a[0] && a[0].t === 'arr') show(k, a[0].items); break;
        default: break;
      }
    });
    // Group shows into runs (same font + size, same baseline, touching).
    const runs = [];
    for (const s of shows) {
      if (s.rotated || !s.text || !s.font) continue;
      const last = runs[runs.length - 1]; const prev = last && last.shows[last.shows.length - 1];
      const gap = prev ? s.x - prev.endX : 0;
      if (last && last.fontName === s.fontName && Math.abs(last.eff - s.eff) < 0.05 && Math.abs(last.y - s.y) < 0.2 * s.eff && gap > -0.3 * s.eff && gap < 0.8 * s.eff) {
        if (gap > 0.15 * s.eff && !/\s$/.test(last.text) && !/^\s/.test(s.text)) last.text += ' ';
        last.text += s.text; last.endX = s.endX; last.shows.push(s);
      } else {
        runs.push({ fontName: s.fontName, font: s.font, eff: s.eff, x: s.x, y: s.y, endX: s.endX, text: s.text, shows: [s] });
      }
    }
    runs.forEach((r, id) => {
      r.id = id;
      r.baseFont = r.font.baseFont; r.bold = r.font.bold; r.italic = r.font.italic;
      r.editable = r.font.supported; r.reason = r.editable ? '' : 'font';
      r.invisible = r.shows.every((s) => s.invisible);
      r.coverImages = [];
      if (r.invisible) {
        // "Flattened" PDFs draw each text span as a picture and keep the real text invisible
        // (for search/copy). Find the picture(s) that show this run.
        const top = r.y + r.eff * 0.9, bot = r.y - r.eff * 0.25;
        r.coverImages = images.filter((im) => {
          const v = Math.min(top, im.y + im.h) - Math.max(bot, im.y);
          const h = Math.min(r.endX, im.x + im.w) - Math.max(r.x, im.x);
          return v > 0.5 * Math.min(im.h, top - bot) && h > Math.min(0.3 * r.eff, 0.5 * (r.endX - r.x));
        });
      }
    });
    // A picture belongs only to the run it overlaps most (neighbouring spans touch).
    const owner = new Map();
    for (const r of runs) for (const im of r.coverImages) {
      const ov = Math.min(r.endX, im.x + im.w) - Math.max(r.x, im.x);
      if (!owner.has(im.k) || ov > owner.get(im.k).ov) owner.set(im.k, { r, ov });
    }
    for (const r of runs) {
      if (!r.invisible) continue;
      r.coverImages = r.coverImages.filter((im) => owner.get(im.k).r === r);
      if (!r.coverImages.length) { r.editable = false; r.reason = 'invisible'; }
      else { r.editable = false; r.reason = 'picture'; setupPicture(r); }
    }
    // Letter shapes for each picture style, collected from every picture on the page.
    const libs = new Map();
    for (const r of runs) {
      const pic = r.picture; if (!pic) continue;
      let lib = libs.get(pic.key);
      if (!lib) libs.set(pic.key, (lib = { H: pic.m.H, ppt: pic.pxPerPt, baseFont: r.font.baseFont, glyphs: new Map(), pairGaps: new Map(), letterGaps: [], spaceGaps: [] }));
      pic.letters.forEach((ch, i) => {
        const [c0, c1] = pic.blobs[i];
        if (!lib.glyphs.has(ch)) lib.glyphs.set(ch, { w: c1 - c0 + 1, cols: sliceCols(pic.m, c0, c1) });
        if (i) {
          const g = c0 - pic.blobs[i - 1][1] - 1;
          if (pic.spaceBefore[i]) lib.spaceGaps.push(g); else { lib.letterGaps.push(g); if (!lib.pairGaps.has(pic.letters[i - 1] + ch)) lib.pairGaps.set(pic.letters[i - 1] + ch, g); }
        }
      });
      r.lib = lib;
    }
    // With a document-wide library, letters from every page of the same style can be used.
    if (library) runs.forEach((r) => { if (r.picture && library.has(r.picture.key)) r.lib = library.get(r.picture.key); });
    runs.forEach((r) => { if (r.picture) r.library = library || libs; });
    // Visible extent of each run (the picture's ink for flattened text).
    runs.forEach((r) => {
      const pic = r.picture;
      r.vx0 = pic ? pic.im.x + pic.blobs[0][0] / pic.pxPerPt : r.x;
      r.vx1 = pic ? pic.im.x + (pic.blobs[pic.blobs.length - 1][1] + 1) / pic.pxPerPt : r.endX;
    });
    return { src, ops, shows, runs, pos, images, shapes, libs };
  }

  // Reads a picture's mask as 0/1 ink per pixel (soft mask or image mask, 1 or 8 bit).
  function maskBits(im) {
    if (im._mask !== undefined) return im._mask;
    im._mask = null;
    try {
      const d = im.obj.dict;
      const isMask = String(d.get(PDFName.of('ImageMask'))) === 'true';
      const mask = isMask ? im.obj : d.lookup(PDFName.of('SMask'));
      if (!(mask instanceof PDFRawStream)) return null;
      const md = mask.dict; const W = num(md.lookup(PDFName.of('Width'))), H = num(md.lookup(PDFName.of('Height')));
      const bpc = num(md.lookup(PDFName.of('BitsPerComponent'))) || 1;
      const filt = String(md.get(PDFName.of('Filter')) || '');
      if (!W || !H || (bpc !== 1 && bpc !== 8) || (filt && !/FlateDecode|LZWDecode|RunLength|ASCIIHex|ASCII85/.test(filt))) return null;
      const data = decodePDFRawStream(mask).decode(); const row = Math.ceil((W * bpc) / 8);
      const ink = new Uint8Array(W * H);
      for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
        const v = bpc === 1 ? (data[r * row + (c >> 3)] >> (7 - (c & 7))) & 1 : data[r * row + c];
        // Image masks paint where the sample is 0; soft masks are opaque where it is high.
        ink[r * W + c] = isMask ? (v === 0 ? 1 : 0) : v > (bpc === 1 ? 0 : 32) ? 1 : 0;
      }
      im._mask = { W, H, ink };
    } catch { im._mask = null; }
    return im._mask;
  }
  const sliceCols = (m, c0, c1) => { const w = c1 - c0 + 1; const out = new Uint8Array(w * m.H); for (let r = 0; r < m.H; r++) for (let c = 0; c < w; c++) out[r * w + c] = m.ink[r * m.W + c0 + c]; return out; };
  // Splits a run's picture into letters (ink separated by blank columns). Usable only
  // when the count matches the letters of the invisible text, so each shape is known.
  // A run may be drawn as several pictures (e.g. "INR", "20", ",00,000"); they are
  // combined into one strip when they share the same height, resolution and colour.
  function setupPicture(r) {
    const ims = r.coverImages.slice().sort((a, b) => a.x - b.x);
    if (!ims.length || ims.some((im) => im.flipX)) return;
    const masks = ims.map(maskBits); if (masks.some((m) => !m)) return;
    const H = masks[0].H, ppt = masks[0].W / ims[0].w;
    const colourKey = (im) => String(im.obj.dict.get(PDFName.of('ColorSpace'))) + '|' + toLatin1(im.obj.contents);
    const same = ims.every((im, i) => masks[i].H === H && Math.abs(masks[i].W / im.w - ppt) <= ppt * 0.02 &&
      Math.abs(im.y - ims[0].y) <= 0.5 && Math.abs(im.h - ims[0].h) <= 0.5 && colourKey(im) === colourKey(ims[0]));
    if (!same) return;
    let m = masks[0];
    if (ims.length > 1) {
      const last = ims[ims.length - 1]; const W = Math.round((last.x + last.w - ims[0].x) * ppt); const ink = new Uint8Array(W * H);
      ims.forEach((im, i) => {
        const mk = masks[i]; const off = Math.round((im.x - ims[0].x) * ppt);
        for (let y = 0; y < H; y++) for (let c = 0; c < mk.W; c++) if (mk.ink[y * mk.W + c]) { const X = off + c; if (X >= 0 && X < W) ink[y * W + X] = 1; }
      });
      m = { W, H, ink };
    }
    const blobs = []; let cur = null;
    for (let c = 0; c < m.W; c++) {
      let any = 0; for (let y = 0; y < m.H; y++) if (m.ink[y * m.W + c]) { any = 1; break; }
      if (any) { if (!cur) cur = [c, c]; cur[1] = c; } else if (cur) { blobs.push(cur); cur = null; }
    }
    if (cur) blobs.push(cur);
    const letters = Array.from(r.text).filter((ch) => !/\s/.test(ch));
    if (!letters.length || blobs.length !== letters.length) return;
    // Word gaps come from the picture itself; the invisible text's spacing can differ.
    const spaceBefore = blobs.map((b, i) => i > 0 && b[0] - blobs[i - 1][1] - 1 > 0.2 * H);
    r.text = letters.map((ch, i) => (spaceBefore[i] ? ' ' : '') + ch).join('');
    r.picture = { im: ims[0], extra: ims.slice(1), m, blobs, letters, spaceBefore, pxPerPt: ppt, key: `${r.font.baseFont}|${H}|${ppt.toFixed(2)}` };
    r.editable = true; r.reason = '';
  }
  // A letter shape for this run: from its own style, or else the same font and weight at
  // another size, scaled to this height (box-filtered so strokes keep their weight).
  function glyphFor(r, ch) {
    const lib = r.lib; if (lib.glyphs.has(ch)) return lib.glyphs.get(ch);
    lib.scaled = lib.scaled || new Map();
    if (lib.scaled.has(ch)) return lib.scaled.get(ch);
    let best = null;
    for (const L of r.library.values()) {
      if (L === lib || L.baseFont !== lib.baseFont || Math.abs(L.ppt - lib.ppt) > lib.ppt * 0.02 || !L.glyphs.has(ch)) continue;
      if (!best || Math.abs(L.H - lib.H) < Math.abs(best.H - lib.H)) best = L;
    }
    let g = null;
    if (best) {
      const src = best.glyphs.get(ch), k = lib.H / best.H; const w = Math.max(1, Math.round(src.w * k)), H = lib.H;
      const cols = new Uint8Array(w * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < w; x++) {
        const sy0 = Math.floor(y / k), sy1 = Math.max(sy0 + 1, Math.floor((y + 1) / k)), sx0 = Math.floor(x / k), sx1 = Math.max(sx0 + 1, Math.floor((x + 1) / k));
        let on = 0, all = 0;
        for (let sy = sy0; sy < sy1 && sy < best.H; sy++) for (let sx = sx0; sx < sx1 && sx < src.w; sx++) { all++; on += src.cols[sy * src.w + sx]; }
        cols[y * w + x] = all && on * 2 >= all ? 1 : 0;
      }
      g = { w, cols };
    }
    // Last resort: the app can draw the letter with the closest-matching installed font.
    if (!g && typeof r.library.synth === 'function' && !/\s/.test(ch)) {
      try { g = r.library.synth(lib, ch); if (g) g.synth = true; } catch { g = null; }
    }
    lib.scaled.set(ch, g);
    return g;
  }
  // Lays out new text into a fresh 1-bit mask of the same height. Letters that are the
  // same at the start and end of the old text keep their exact original pixels and
  // spacing; only the changed middle is built from the letter library.
  function buildMask(r, text) {
    const pic = r.picture, lib = r.lib, H = pic.m.H;
    const med = (a, d) => (a.length ? a.slice().sort((x, y) => x - y)[a.length >> 1] : d);
    const lg = med(lib.letterGaps, Math.round(H * 0.08)), sg = med(lib.spaceGaps, Math.round(H * 0.28));
    const letters = [], spaceBefore = []; let sp = false;
    for (const ch of Array.from(text)) { if (/\s/.test(ch)) { sp = letters.length > 0; continue; } spaceBefore.push(sp); letters.push(ch); sp = false; }
    const missing = [...new Set(letters.filter((ch) => !glyphFor(r, ch)))];
    if (missing.length || !letters.length) return { missing: missing.length ? missing : [] , empty: !letters.length };
    const old = pic.letters, ob = pic.blobs, n = letters.length, o = old.length;
    let pre = 0; while (pre < n && pre < o && letters[pre] === old[pre] && spaceBefore[pre] === pic.spaceBefore[pre]) pre++;
    let suf = 0; while (suf < n - pre && suf < o - pre && letters[n - 1 - suf] === old[o - 1 - suf] && spaceBefore[n - 1 - suf] === pic.spaceBefore[o - 1 - suf]) suf++;
    const own = (i) => ({ w: ob[i][1] - ob[i][0] + 1, cols: sliceCols(pic.m, ob[i][0], ob[i][1]) });
    const oldGap = (i) => ob[i][0] - ob[i - 1][1] - 1; // gap before old letter i
    const placed = []; let x = 0;
    for (let i = 0; i < n; i++) {
      let g, gap;
      if (i < pre) { g = own(i); x = ob[i][0]; placed.push({ g, x }); x += g.w; continue; }
      if (i >= n - suf) { const k = o - (n - i); g = own(k); gap = k > 0 ? oldGap(k) : 0; }
      else { g = glyphFor(r, letters[i]); gap = spaceBefore[i] ? sg : lib.pairGaps.has(letters[i - 1] + letters[i]) ? lib.pairGaps.get(letters[i - 1] + letters[i]) : lg; }
      if (i === 0) x = ob[0][0]; else x += gap;
      placed.push({ g, x }); x += g.w;
    }
    const W = x + (pic.m.W - 1 - ob[o - 1][1]); const row = Math.ceil(W / 8); const data = new Uint8Array(row * H);
    for (const { g, x: gx } of placed) for (let y = 0; y < H; y++) for (let c = 0; c < g.w; c++) {
      if (g.cols[y * g.w + c]) { const X = gx + c; data[y * row + (X >> 3)] |= 0x80 >> (X & 7); }
    }
    return { W, H, data, inkRight: x, missing: [] };
  }
  function addXObject(doc, page, ref) {
    const res = page.node.Resources();
    let xo = res.lookup(PDFName.of('XObject'));
    if (!(xo instanceof PDFDict)) { xo = doc.context.obj({}); res.set(PDFName.of('XObject'), xo); }
    let n = 1; while (xo.get(PDFName.of('ImgEdit' + n))) n++;
    xo.set(PDFName.of('ImgEdit' + n), ref);
    return 'ImgEdit' + n;
  }

  // ---------- encoding new text ----------
  function encode(font, text) {
    const parts = []; let cur = []; const missing = [];
    const flush = () => { if (cur.length) parts.push({ codes: cur }); cur = []; };
    const chars = Array.from(text);
    for (let i = 0; i < chars.length;) {
      let hit = false;
      for (let L = Math.min(3, chars.length - i); L >= 1; L--) {
        const sub = chars.slice(i, i + L).join('');
        if (font.rev.has(sub)) { cur.push(font.rev.get(sub)); i += L; hit = true; break; }
      }
      if (hit) continue;
      if (chars[i] === ' ' || chars[i] === ' ') { flush(); parts.push({ gap: 250 }); } // space not in the subset: move right by 1/4 em
      else missing.push(chars[i]);
      i++;
    }
    flush();
    return { parts, missing: [...new Set(missing)] };
  }
  // Width of the encoded text in user space, with the run's own spacing settings.
  function encodedWidth(run, parts) {
    const s = run.shows[0]; const f = run.font; let w = 0;
    for (const p of parts) {
      if (p.gap) w -= (-p.gap / 1000) * s.size;
      else for (const c of p.codes) w += (f.width(c) / 1000) * s.size + s.Tc + (f.bytes === 1 && c === 32 ? s.Tw : 0);
    }
    return w * (s.Tz / 100) * s.xScale;
  }
  // Table cell around a run: the nearest vertical border lines on its left and right
  // that cross its baseline. null when the text isn't between borders.
  function cellOf(A, run) {
    const lines = A.shapes.filter((sh) => sh.w <= 2 && sh.h >= run.eff && sh.y <= run.y && sh.y + sh.h >= run.y + 0.5 * run.eff);
    let L = -Infinity, R = Infinity;
    for (const sh of lines) {
      if (sh.x + sh.w <= run.vx0 + 0.5) L = Math.max(L, sh.x + sh.w);
      else if (sh.x >= run.vx1 - 0.3 * run.eff) R = Math.min(R, sh.x);
    }
    return Number.isFinite(L) && Number.isFinite(R) ? { L, R } : null;
  }
  // How text sits in its cell, judged by its ink (trailing spaces don't count).
  function cellAlign(cell, x0, x1, eff) {
    const lg = x0 - cell.L, rg = cell.R - x1, w = cell.R - cell.L;
    if (lg < 0.3 * eff || rg < 0) return 'left';
    if (Math.abs(lg - rg) <= Math.max(2, 0.08 * w)) return 'center';
    if (rg < lg && rg < 0.25 * w) return 'right';
    return 'left';
  }
  const hex = (codes, bytes) => '<' + codes.map((c) => c.toString(16).padStart(bytes * 2, '0')).join('') + '>';
  const fmt = (v) => String(Math.round(v * 10000) / 10000);

  // ---------- apply edits ----------
  // edits: [{ run: id, text }]. Returns { applied: [...ids], skipped: [{run, missing}] }.
  function applyEdits(doc, page, edits, library) {
    const A = analyze(doc, page, library);
    const repl = new Map(); // op index -> replacement source
    const posShift = new Map(); // positioning op index -> user-space dx to add
    const result = { applied: [], skipped: [] };
    const showOf = new Map(A.shows.map((s) => [s.k, s]));
    const hiddenImages = new Set(); const imgShift = new Map(); // cm op index -> user-space dx
    const rectChange = new Map(); // re op index -> { dx, dw } in user space
    const cmWidth = new Map(); // cm op index -> { cm, factor } for replaced pictures
    for (const e of edits) {
      const run = A.runs[e.run];
      if (!run || !run.editable) { result.skipped.push({ run: e.run, missing: [] }); continue; }
      let { parts, missing } = encode(run.font, e.text);
      let delta = null;
      if (run.picture) {
        // Visible text is a picture: draw the new words with the picture's own letter shapes.
        const nm = buildMask(run, e.text);
        if (nm.missing.length || nm.empty) { result.skipped.push({ run: e.run, missing: nm.missing }); continue; }
        const pic = run.picture, im = pic.im;
        const smask = doc.context.flateStream(nm.data, { Type: 'XObject', Subtype: 'Image', Width: nm.W, Height: nm.H, ColorSpace: 'DeviceGray', BitsPerComponent: 1 });
        const dict = im.obj.dict.clone(doc.context); dict.set(PDFName.of('SMask'), doc.context.register(smask));
        const name = addXObject(doc, page, doc.context.register(PDFRawStream.of(dict, im.obj.contents)));
        repl.set(im.k, `/${name} Do`);
        // The new strip replaces the first picture; any other pictures of this run go.
        // Width change is combined with any shift from other edits on this line below.
        cmWidth.set(im.cm.k, { cm: im.cm, factor: nm.W / pic.pxPerPt / im.w });
        hiddenImages.add(im.k);
        pic.extra.forEach((x) => { repl.set(x.k, ''); hiddenImages.add(x.k); });
        delta = (nm.inkRight - (pic.blobs[pic.blobs.length - 1][1] + 1)) / pic.pxPerPt;
        // The invisible text (copy/search) gets the new words when its font has the letters.
        if (missing.length) { result.notSearchable = (result.notSearchable || []).concat(e.run); parts = null; }
      } else if (missing.length) { result.skipped.push({ run: e.run, missing }); continue; }
      // Text in a table cell keeps its alignment: centred text stays centred,
      // right-aligned stays right-aligned (measured on the ink, not trailing spaces).
      const cell = run.picture ? null : cellOf(A, run);
      let alignShift = 0;
      if (cell) {
        const oldW = encodedWidth(run, encode(run.font, run.text.trimEnd()).parts);
        const newW = encodedWidth(run, encode(run.font, e.text.trimEnd()).parts);
        const how = cellAlign(cell, run.x, run.x + oldW, run.eff);
        // Centred text snaps to the exact middle, which also repairs drift from older edits.
        alignShift = how === 'center' ? (cell.L + cell.R) / 2 - (run.x + newW / 2) : how === 'right' ? -(newW - oldW) : 0;
      }
      // A leading kern moves just this text; it doesn't change where later lines start.
      // Measured from the operator's own start, so an earlier re-centring is kept.
      const s0 = run.shows[0]; const kernUser = run.x - s0.ox + alignShift;
      const kern = Math.abs(kernUser) >= 0.01 ? fmt((-kernUser * 1000) / (s0.size * (s0.Tz / 100) * s0.xScale)) + ' ' : '';
      const arr = parts ? '[' + kern + parts.map((p) => (p.gap ? '-' + p.gap : hex(p.codes, run.font.bytes))).join(' ') + '] TJ' : '';
      if (parts) run.shows.forEach((s, j) => {
        const o = A.ops[s.k];
        const lead = o.op === "'" ? 'T* ' : o.op === '"' ? `${fmt(o.args[0].v)} Tw ${fmt(o.args[1].v)} Tc T* ` : '';
        repl.set(s.k, lead + (j === 0 ? arr : ''));
      });
      // Shift text that follows on the same line by the change in width.
      if (delta === null) delta = encodedWidth(run, parts) - (run.endX - run.x);
      const refX = run.picture ? run.picture.im.x + (run.picture.blobs[run.picture.blobs.length - 1][1] + 1) / run.picture.pxPerPt : run.endX;
      result.applied.push(e.run);
      // Where this text now ends moved by its width change plus any re-alignment.
      const stretch = delta; delta += alignShift;
      // Anything past the cell's right border is another column: it never moves.
      const otherCell = (x) => cell && x >= cell.R - 0.5;
      if (Math.abs(delta) < 0.01 && Math.abs(alignShift) < 0.01) continue;
      const lastK = run.shows[run.shows.length - 1].k;
      // Pictures of text further along the same line move with it.
      for (const im of A.images) {
        const v = Math.min(run.y + run.eff * 0.9, im.y + im.h) - Math.max(run.y - run.eff * 0.25, im.y);
        if (!hiddenImages.has(im.k) && !otherCell(im.x) && v > 0.5 * Math.min(im.h, run.eff * 1.15) && im.x >= refX - 0.3 * run.eff && im.cm) imgShift.set(im.cm, (imgShift.get(im.cm) || 0) + delta);
      }
      // Underlines: thin lines just under the baseline whose ends line up with text on
      // this line. One under the edited text stretches; one further along moves.
      // (Table borders don't line up with the text, so they stay as they are.)
      const lineRuns = A.runs.filter((o) => o.text.trim() && Math.abs(o.y - run.y) < 0.2 * run.eff);
      const near = (v, list) => list.some((x) => Math.abs(v - x) <= Math.max(2, 0.6 * run.eff));
      for (const sh of A.shapes) {
        if (sh.h > Math.max(2, 0.15 * run.eff) || sh.w < 2) continue;
        if (sh.y + sh.h > run.y + 0.05 * run.eff || sh.y < run.y - 0.45 * run.eff) continue;
        if (!near(sh.x, lineRuns.map((o) => o.vx0)) || !near(sh.x + sh.w, lineRuns.map((o) => o.vx1))) continue;
        const c = rectChange.get(sh.k) || { dx: 0, dw: 0, sh };
        if (sh.x <= run.vx0 + 0.5 * run.eff && sh.x + sh.w >= run.vx1 - 0.6 * run.eff) { c.dw += stretch; c.dx += alignShift; }
        else if (sh.x >= refX - 0.3 * run.eff && !otherCell(sh.x)) c.dx += delta;
        else continue;
        rectChange.set(sh.k, c);
      }
      const moved = new Set([lastK]);
      const shiftedBT = new Map(); // bt -> true once a Td in it carries the shift
      for (const s of A.shows) {
        if (s.k <= lastK) continue;
        const sameLine = Math.abs(s.y - run.y) < 0.2 * run.eff && s.x >= run.endX - 0.3 * run.eff && !otherCell(s.x);
        if (!s.pos) { if (moved.has(s.prevShowK) && s.bt === showOf.get(s.prevShowK)?.bt) moved.add(s.k); continue; } // flows after the previous show
        const p = s.pos;
        if (sameLine) {
          if (p.kind === 'Tm') { posShift.set(p.k, (posShift.get(p.k) || 0) + delta); moved.add(s.k); }
          else if (p.kind === 'Td' && p.dy === 0) {
            if (!shiftedBT.get(p.bt)) { posShift.set(p.k, (posShift.get(p.k) || 0) + delta); shiftedBT.set(p.bt, true); }
            moved.add(s.k);
          }
        } else if (shiftedBT.get(p.bt) && (p.kind === 'Td' || p.kind === 'T*' || p.kind === 'quote')) {
          // The next line in the same text block is relative to the shifted one: undo the shift.
          posShift.set(p.k, (posShift.get(p.k) || 0) - delta); shiftedBT.set(p.bt, false);
        }
      }
    }
    if (!result.applied.length) return result;
    posShift.forEach((dxUser, k) => {
      const p = A.pos.get(k); const o = A.ops[k]; const dx = dxUser / (p.factor || 1);
      if (p.kind === 'Tm') { const v = o.args.map((x) => x.v); v[4] += dx; repl.set(k, v.map(fmt).join(' ') + ' Tm'); }
      else if (p.kind === 'Td') { const v = o.args.map((x) => x.v); repl.set(k, `${fmt(v[0] + dx)} ${fmt(v[1])} ${o.op}`); }
      else if (p.kind === 'T*') repl.set(k, `${fmt(dx)} ${fmt(-p.TL)} Td`);
      else if (p.kind === 'quote') {
        const prefix = repl.has(k) ? '' : A.src.slice(o.start, o.opStart); // keep original operands
        const strSrc = prefix.trim();
        if (o.op === "'") repl.set(k, `${fmt(dx)} ${fmt(-p.TL)} Td ${repl.has(k) ? repl.get(k).replace(/^T\* /, '') : strSrc + ' Tj'}`);
        else {
          const show = repl.has(k) ? repl.get(k).replace(/^.*T\* /, '') : (() => { const m = strSrc.match(/^(\S+)\s+(\S+)\s+([\s\S]+)$/); return m ? m[3] + ' Tj' : ''; })();
          repl.set(k, `${fmt(o.args[0].v)} Tw ${fmt(o.args[1].v)} Tc ${fmt(dx)} ${fmt(-p.TL)} Td ${show}`);
        }
      }
    });
    rectChange.forEach(({ dx, dw, sh }, k) => {
      const v = A.ops[k].args.map((x) => x.v); const f = sh.factor || 1;
      v[0] += dx / f; v[2] += dw / f;
      repl.set(k, v.map(fmt).join(' ') + ' re');
    });
    // Picture placement: new width and/or shift from earlier edits on the same line.
    const cmKeys = new Map();
    imgShift.forEach((dx, cm) => cmKeys.set(cm.k, { cm, dx, factor: 1 }));
    cmWidth.forEach(({ cm, factor }, k) => { const e = cmKeys.get(k) || { cm, dx: 0, factor: 1 }; e.factor = factor; cmKeys.set(k, e); });
    cmKeys.forEach(({ cm, dx, factor }, k) => {
      const v = A.ops[k].args.map((x) => x.v); v[0] *= factor; v[4] += dx / (cm.parentA || 1);
      repl.set(k, v.map(fmt).join(' ') + ' cm');
    });
    // Rebuild the stream: untouched bytes are copied exactly.
    const keys = [...repl.keys()].sort((a, b) => A.ops[a].start - A.ops[b].start);
    let out = ''; let at = 0;
    for (const k of keys) { const o = A.ops[k]; out += A.src.slice(at, o.start) + repl.get(k); at = o.end; }
    out += A.src.slice(at);
    // Replace the page's content with one new stream; drop old streams nothing else uses.
    const oldRefs = contentRefs(page).filter((r) => r instanceof PDFRef);
    const stream = doc.context.flateStream(fromLatin1(out));
    page.node.set(PDFName.of('Contents'), doc.context.register(stream));
    const stillUsed = new Set();
    doc.getPages().forEach((pg) => contentRefs(pg).forEach((r) => stillUsed.add(String(r))));
    oldRefs.forEach((r) => { if (!stillUsed.has(String(r))) doc.context.delete(r); });
    return result;
  }

  function getRuns(doc, page, library) {
    return analyze(doc, page, library).runs.map((r) => ({
      id: r.id, text: r.text, y: r.y, size: r.eff,
      x: r.picture ? r.picture.im.x + r.picture.blobs[0][0] / r.picture.pxPerPt : r.x,
      endX: r.picture ? r.picture.im.x + (r.picture.blobs[r.picture.blobs.length - 1][1] + 1) / r.picture.pxPerPt : r.endX,
      mode: r.picture ? 'picture' : 'text', glyphs: r.picture ? availableLetters(r) : null, _r: r,
      baseFont: r.baseFont, bold: r.bold, italic: r.italic, editable: r.editable, reason: r.reason, font: r.font,
    }));
  }

  function availableLetters(r) {
    const set = new Set(r.lib.glyphs.keys());
    for (const L of r.library.values()) if (L.baseFont === r.lib.baseFont && Math.abs(L.ppt - r.lib.ppt) <= r.lib.ppt * 0.02) L.glyphs.forEach((_, ch) => set.add(ch));
    return set;
  }
  // Letter shapes from every page, grouped by style (font, size, resolution).
  function buildLibrary(doc) {
    const all = new Map();
    doc.getPages().forEach((pg) => {
      let A; try { A = analyze(doc, pg); } catch { return; }
      A.libs.forEach((L, key) => {
        const T = all.get(key);
        if (!T) { all.set(key, { ...L, glyphs: new Map(L.glyphs), pairGaps: new Map(L.pairGaps), letterGaps: L.letterGaps.slice(), spaceGaps: L.spaceGaps.slice() }); return; }
        L.glyphs.forEach((g, ch) => { if (!T.glyphs.has(ch)) T.glyphs.set(ch, g); });
        L.pairGaps.forEach((g, pr) => { if (!T.pairGaps.has(pr)) T.pairGaps.set(pr, g); });
        T.letterGaps.push(...L.letterGaps); T.spaceGaps.push(...L.spaceGaps);
      });
    });
    return all;
  }
  // Letters the edit would need that this run's font (or picture letters) doesn't have.
  function missingChars(run, text) {
    if (run.mode === 'picture') return [...new Set(Array.from(text).filter((ch) => !/\s/.test(ch) && !glyphFor(run._r, ch)))];
    return encode(run.font, text).missing;
  }
  // Instant preview for flattened text: the exact new letter strip and where it goes
  // (user space), so the app can show it while the user types.
  function previewPicture(run, text) {
    const r = run._r; if (!r || !r.picture) return null;
    const nm = buildMask(r, text);
    if (nm.missing.length || nm.empty) return { missing: nm.missing || [] };
    const pic = r.picture; const all = [pic.im, ...pic.extra];
    return { missing: [], W: nm.W, H: nm.H, data: nm.data, x: pic.im.x, y: pic.im.y, w: nm.W / pic.pxPerPt, h: pic.im.h,
      oldX0: Math.min(...all.map((i) => i.x)), oldX1: Math.max(...all.map((i) => i.x + i.w)) };
  }
  // Letters that will be drawn with a look-alike font because the PDF doesn't contain them.
  function drawnChars(run, text) {
    if (run.mode !== 'picture') return [];
    return [...new Set(Array.from(text).filter((ch) => { const g = !/\s/.test(ch) && glyphFor(run._r, ch); return g && g.synth; }))];
  }
  return { getRuns, applyEdits, missingChars, drawnChars, buildLibrary, previewPicture, _parseContent: parseContent, _analyze: analyze, _maskBits: maskBits };
});
