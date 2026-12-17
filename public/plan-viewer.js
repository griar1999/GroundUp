// public/plan-viewer.js
// The plan viewer: a job's plan set opened full screen to read and measure, on a tablet, phone or computer. Opened from
// a job's Plans tab (public/app.js, plansCard) and loaded only then, with the PDF library (public/vendor/pdf.min.mjs,
// Mozilla's pdf.js, also used by public/statement-pdf.js). Reads the file from GET /api/files/:id/file and the saved
// scale and marks of each sheet from GET /api/files/:id/sheets; saves them with PUT /api/files/:id/sheets/:page
// (src/services/plan-sheets.js, table plan_sheets 0061).
//
// How it works:
//   * One sheet (page) is drawn at a time on a canvas; an SVG on top holds the marks. Both use the page's own units,
//     PDF points (1/72 inch of paper), so marks stay put at any zoom and are stored that way.
//   * The scale is points per real foot. A standard drawing scale gives it exactly from the paper size
//     (1/4" = 1'-0" is 18 points a foot) when the set is printed full size; for a half-size set, or to be sure, the
//     person taps both ends of a dimension they know and types its length.
//   * Tools: Line (one length), Run (lengths added up, e.g. a wall line), Area (square feet inside the shape),
//     Count (taps counted, e.g. outlets). One finger drags the sheet in any tool; a tap places a point. Two fingers
//     pinch to zoom; the mouse wheel zooms; Escape cancels the mark being drawn.
//   * Lengths show in feet and inches to the nearest inch; areas in whole square feet.
//   * Auto scale: a sheet with no saved scale is searched for its printed scale ("SCALE: 1/4" = 1'-0"") in the PDF's
//     text; the most common one is used and named "read from sheet". Other scales on the sheet are offered first in
//     the Scale menu. A scanned set has no text, so nothing is read and the person sets the scale as before.
//   * Markup tools (owner, 2026-12-17: "added all the editing tools, pencil, circle, square, etc."): Pen and
//     Highlight draw freehand; Box, Circle, Arrow and Cloud (the revision cloud of plan markups) are dragged from one
//     corner to the other; Text places a note. In these tools one finger draws instead of moving the sheet (two
//     fingers still move and zoom; the Move tool moves with one). Each takes the colour picked in the bar under the
//     sheet (red, orange, yellow, green, blue, black: plan-sheets.js COLORS), remembered on this device. A drawing is
//     tapped in Move to recolour, edit (a note's words) or delete it. Drawings are saved with the sheet and go into
//     Save copy; they measure nothing.
//   * Find (owner, 2026-12-17): words typed in the top bar are looked for in the text of every sheet (the PDF's own
//     text; a scanned set has none). Each hit is boxed; ‹ › step through them, moving to the hit's sheet and zooming
//     to it. Nothing is saved. The arithmetic is in public/plan-match.js.
//   * Stamps (owner, 2026-12-17: "pull the stamps from the key page"): in the Stamp tool, New stamp and a box dragged
//     round a symbol (usually on the key/legend sheet), then a name, adds it to the plan set's stamps. Tapping a sheet
//     places the chosen stamp there, at the size it is drawn on the key. Only the boxes are saved (plan-sheets.js
//     stamp, stampdef); the picture is cut from the PDF each time, with its white made see-through.
//   * Find a symbol (owner, 2026-12-17): with a stamp chosen, Find on sheet looks for that symbol on the sheet shown,
//     turned any right-angle way (plan-match.js findSymbol). Each one found is boxed; tapping one leaves it out; Add
//     count saves the rest as a Count named after the stamp. Find more lowers the bar for a match.
//   * Marks menu: undo the last mark, delete every mark of one kind (lines, runs, areas, counts, drawings) or clear the sheet.
//   * Save copy (owner, 2026-12-10: "keep the original and save the snippet copy separately"): the part of the sheet
//     on screen, with its marks, is saved as a new picture in the job's files (Other). The plan PDF is never changed;
//     marks live beside it in plan_sheets.
//   * People who run jobs save automatically (a moment after each change); crew can measure, nothing is kept.
//   * Ask (people who run jobs): a question about the plans to the reader (POST /api/files/:id/ask). About this
//     sheet, the viewer sends a picture of the whole sheet and a sharper one of the part zoomed in on; about the whole
//     set, the server sends the PDF itself (slower, costs more, so it asks first). The sheet's scale and saved
//     measurements go with the question as text. The conversation stays in the viewer only; nothing is stored.
//
// Security and the app's rules: no inline styles or generated code (the content security policy forbids both), so
// sizes are set through element.style.setProperty and pdf.js runs with isEvalSupported off.

import { textHits, findSymbol, inkOf } from './plan-match.js';

const SVG = 'http://www.w3.org/2000/svg';
// Paper inches per real foot for common scales; points per foot = inches x 72.
const ARCH = [['1/16" = 1\'-0"', 1 / 16], ['3/32" = 1\'-0"', 3 / 32], ['1/8" = 1\'-0"', 1 / 8], ['3/16" = 1\'-0"', 3 / 16], ['1/4" = 1\'-0"', 1 / 4], ['3/8" = 1\'-0"', 3 / 8], ['1/2" = 1\'-0"', 1 / 2], ['3/4" = 1\'-0"', 3 / 4], ['1" = 1\'-0"', 1], ['1 1/2" = 1\'-0"', 1.5], ['3" = 1\'-0"', 3]];
const ENG = [10, 20, 30, 40, 50, 60, 100].map((ft) => [`1" = ${ft}'`, 1 / ft]);
const TOOLS = [['pan', 'Move'], ['line', 'Line'], ['run', 'Run'], ['area', 'Area'], ['count', 'Count']];
// Markup tools: [key, name, icon path(s) on a 24 x 24 grid].
const DRAW_TOOLS = [
  ['pen', 'Pen', 'M4 20l1-4L16 5l3 3L8 19z M14 7l3 3'],
  ['highlight', 'Highlighter', 'M9 14l6-10 4 3-6 10z M9 14l-1 3 3 1 2-1 M5 21h14'],
  ['box', 'Box', 'M4 5h16v14H4z'],
  ['ellipse', 'Circle', 'M12 5c4.4 0 8 3.1 8 7s-3.6 7-8 7-8-3.1-8-7 3.6-7 8-7z'],
  ['arrow', 'Arrow', 'M5 19L19 5 M10 5h9v9'],
  ['cloud', 'Cloud', 'M7 18a3 3 0 0 1-1-5.8 4 4 0 0 1 7.5-2.5 3.5 3.5 0 0 1 5.5 3.3A3 3 0 0 1 18 18z'],
  ['text', 'Text', 'M5 6h14 M12 6v13 M9 19h6'],
  ['stamp', 'Stamp', 'M9 3h6v5l3 4H6l3-4z M4 15h16v3H4z M6 21h12'],
];
// Drawings: the markup tools' marks, and a stamp's box on the key (stampdef), which no tool button draws.
const INK = new Set([...DRAW_TOOLS.map(([k]) => k), 'stampdef']);
// Tools where one finger drags out the mark instead of moving the sheet.
const DRAG = new Set(['pen', 'highlight', 'box', 'ellipse', 'arrow', 'cloud']);
// The markup colours, as the server accepts them (src/services/plan-sheets.js COLORS).
const COLORS = [['#e5484d', 'Red'], ['#f47722', 'Orange'], ['#f5c518', 'Yellow'], ['#2f9e44', 'Green'], ['#2b7de9', 'Blue'], ['#1f2328', 'Black']];
const INK_NAMES = { ...Object.fromEntries(DRAW_TOOLS.map(([k, n]) => [k, n === 'Text' ? 'Note' : n])), stampdef: 'Stamp on the key' };
// The box of two corner points as [x0, y0, x1, y1].
const boxOf = (pts) => [Math.min(pts[0][0], pts[1][0]), Math.min(pts[0][1], pts[1][1]), Math.max(pts[0][0], pts[1][0]), Math.max(pts[0][1], pts[1][1])];
const srcKey = (src) => `${src.page}:${src.box.map((n) => n.toFixed(1)).join(',')}`;
// iPhones and iPads refuse a canvas over about 16.7 million pixels; stay under it.
const MAX_PIXELS = 16_000_000;

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}
const s = (tag, attrs = {}) => { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };

/** 12' 6" from feet; to the nearest inch. */
export function feetInches(feet) {
  const inches = Math.round(Math.abs(feet) * 12);
  return `${Math.floor(inches / 12)}' ${inches % 12}"`;
}

/** "24'", "24' 6\"", "24'-6\"", "24 6", "7.5", "90\"" as feet; null when it is not a length. */
export function parseLength(text) {
  const t = String(text ?? '').trim().replace(/[′’]/g, "'").replace(/[″”]/g, '"');
  let m = /^(\d+(?:\.\d+)?)\s*'\s*-?\s*(?:(\d+(?:\.\d+)?)\s*"?)?$/.exec(t);
  if (m) return Number(m[1]) + (m[2] ? Number(m[2]) / 12 : 0);
  m = /^(\d+(?:\.\d+)?)\s*"$/.exec(t);
  if (m) return Number(m[1]) / 12;
  m = /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)$/.exec(t);
  if (m) return Number(m[1]) + Number(m[2]) / 12;
  m = /^(\d+(?:\.\d+)?)$/.exec(t);
  return m ? Number(m[1]) : null;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const pathLength = (pts) => pts.slice(1).reduce((n, p, i) => n + dist(pts[i], p), 0);
// The corners of the box two points span, clockwise from the top left.
const corners = ([a, b]) => { const x0 = Math.min(a[0], b[0]); const y0 = Math.min(a[1], b[1]); const x1 = Math.max(a[0], b[0]); const y1 = Math.max(a[1], b[1]); return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]; };

/**
 * A revision cloud around the box of two points, as an SVG path: scallops bulging outward along each side, about a
 * quarter of the shorter side each (at least 4 and at most 24 PDF points), so a small cloud is still a cloud.
 */
export function cloudPath(pts) {
  const c = corners(pts);
  const w = c[1][0] - c[0][0]; const hgt = c[2][1] - c[1][1];
  const bump = Math.min(24, Math.max(4, Math.min(w, hgt) / 4));
  let d = `M${c[0][0]},${c[0][1]}`;
  for (let i = 0; i < 4; i += 1) {
    const a = c[i]; const b = c[(i + 1) % 4];
    const n = Math.max(1, Math.round(dist(a, b) / bump));
    const r = dist(a, b) / n / 2;
    for (let k = 1; k <= n; k += 1) d += ` A${r},${r} 0 0 1 ${a[0] + ((b[0] - a[0]) * k) / n},${a[1] + ((b[1] - a[1]) * k) / n}`;
  }
  return `${d} Z`;
}

/** A freehand stroke cut down to at most `most` points (the server keeps 200 a mark), first and last kept. */
export function thin(points, most = 200) {
  if (points.length <= most) return points;
  const step = (points.length - 1) / (most - 1);
  return Array.from({ length: most }, (_, i) => points[Math.round(i * step)]);
}

const polygonArea = (pts) => Math.abs(pts.reduce((n, p, i) => { const q = pts[(i + 1) % pts.length]; return n + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;

/** What a mark measures, in words, with the sheet's scale (points per foot), or a hint when there is no scale. */
export function measure(mark, ppf) {
  if (mark.kind === 'count') return `× ${mark.points.length}`;
  if (INK.has(mark.kind)) return '';
  if (!ppf) return 'Set the scale';
  if (mark.kind === 'area') return `${Math.round(polygonArea(mark.points) / ppf / ppf).toLocaleString('en-US')} SF`;
  return feetInches(pathLength(mark.points) / ppf);
}

/**
 * Drawing scales printed on a sheet, from its text: [{ label, pointsPerFoot, count }], most common first.
 * Reads architectural scales (1/4" = 1'-0", 1 1/2" = 1'-0") and engineering ones (1" = 20').
 */
export function scalesInText(text) {
  const t = String(text ?? '').replace(/[″”“]/g, '"').replace(/[′’‘]/g, "'").replace(/\s+/g, ' ');
  const found = new Map();
  const re = /(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s*"\s*=\s*(\d+(?:\.\d+)?)\s*'(?:\s*-?\s*(\d+(?:\.\d+)?)\s*")?/g;
  for (const m of t.matchAll(re)) {
    const inches = m[1].split(' ').reduce((n, part) => { const [a, b] = part.split('/'); return n + (b ? Number(a) / Number(b) : Number(a)); }, 0);
    const feet = Number(m[2]) + (m[3] ? Number(m[3]) / 12 : 0);
    if (!(inches > 0) || !(feet > 0) || inches > 6) continue;
    const label = m[3] !== undefined ? `${m[1]}" = ${m[2]}'-${m[3]}"` : `${m[1]}" = ${m[2]}'`;
    const at = found.get(label) ?? { label, pointsPerFoot: (inches / feet) * 72, count: 0 };
    at.count += 1;
    found.set(label, at);
  }
  return [...found.values()].sort((a, b) => b.count - a.count);
}

export async function openPlanViewer({ fileId, fileName, canSave, saveCopy = null }) {
  const headers = {};
  const companyId = localStorage.getItem('gu_company');
  if (companyId) headers['x-company-id'] = companyId;
  const request = (method, path, body) => fetch(path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });

  const status = h('span', { class: 'pv-status', role: 'status' }, 'Opening…');
  const title = h('span', { class: 'pv-sheet' }, '');
  const prev = h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Previous sheet', onclick: () => go(pageNo - 1) }, '‹');
  const next = h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Next sheet', onclick: () => go(pageNo + 1) }, '›');
  const scaleBtn = h('button', { type: 'button', class: 'pv-btn pv-scale', onclick: () => scaleMenu() }, 'Scale');
  const findBtn = h('button', { type: 'button', class: 'pv-btn', 'aria-expanded': 'false', onclick: () => toggleFind() }, 'Find');
  const askBtn = canSave && h('button', { type: 'button', class: 'pv-btn pv-ask-btn', 'aria-expanded': 'false', onclick: () => toggleAsk() }, 'Ask');
  const canvas = h('canvas', { class: 'pv-canvas' });
  const svg = s('svg', { class: 'pv-marks', preserveAspectRatio: 'none' });
  const sheet = h('div', { class: 'pv-page' }, canvas, svg);
  const stage = h('div', { class: 'pv-stage', tabindex: '0', 'aria-label': 'Plan sheet. Drag to move, pinch or scroll to zoom.' }, sheet);
  const info = h('div', { class: 'pv-info', 'aria-live': 'polite' });
  const done = h('button', { type: 'button', class: 'pv-btn primary', hidden: true, onclick: () => finish() }, 'Done');
  const svgIcon = (d) => { const i = s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', class: 'pv-ico' }); for (const part of d.split(' M')) i.append(s('path', { d: part.startsWith('M') ? part : `M${part}` })); return i; };
  const toolBtns = [
    ...TOOLS.map(([key, words]) => h('button', { type: 'button', class: 'pv-tool', 'data-tool': key, 'aria-pressed': String(key === 'pan'), onclick: () => setTool(key) }, words)),
    ...DRAW_TOOLS.map(([key, words, d]) => h('button', { type: 'button', class: 'pv-tool pv-icon', 'data-tool': key, 'aria-pressed': 'false', 'aria-label': words, title: words, onclick: () => setTool(key) }, svgIcon(d))),
  ];
  const bar = h('div', { class: 'pv-tools', role: 'toolbar', 'aria-label': 'Measuring and markup tools' }, toolBtns,
    h('button', { type: 'button', class: 'pv-tool', 'aria-label': 'Zoom out', onclick: () => zoomBy(1 / 1.4) }, '−'),
    h('button', { type: 'button', class: 'pv-tool', 'aria-label': 'Zoom in', onclick: () => zoomBy(1.4) }, '+'),
    h('button', { type: 'button', class: 'pv-tool', onclick: () => fit() }, 'Fit'),
    h('button', { type: 'button', class: 'pv-tool', 'aria-haspopup': 'dialog', onclick: () => marksMenu() }, 'Marks'),
    saveCopy && h('button', { type: 'button', class: 'pv-tool', onclick: () => copyOut() }, 'Save copy'),
    done);
  const shell = h('div', { class: 'pv', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Plan viewer: ${fileName}` },
    h('div', { class: 'pv-top' },
      h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Close the plan viewer', onclick: () => close() }, '✕'),
      h('div', { class: 'pv-title' }, h('b', {}, fileName), h('span', {}, title, ' · ', status)),
      prev, next, findBtn, scaleBtn, askBtn),
    stage, info, bar);
  document.body.append(shell);
  document.body.classList.add('pv-open');
  const before = document.activeElement;
  stage.focus();

  let doc = null;
  let pageNo = 1;
  let page = null;
  let W = 0;
  let H = 0;
  let zoom = 1;
  let tx = 0;
  let ty = 0;
  let renderTask = null;
  let renderTimer = 0;
  let saveTimer = 0;
  let tool = 'pan';
  let drawing = null; // the mark being drawn
  let selected = -1;
  let calib = null; // the two points of a known length
  let color = COLORS.some(([c]) => c === localStorage.getItem('pv_color')) ? localStorage.getItem('pv_color') : COLORS[0][0];
  let typing = null; // where a note is being typed: [x, y] on the page
  const sheets = new Map(); // page -> { pointsPerFoot, scaleLabel, marks }
  const printed = new Map(); // page -> scales read from the sheet's text (scalesInText)
  const texts = new Map(); // page -> { items, vp }: the sheet's PDF text, for Find
  let find = null; // { box, hits: [{ page, box }], at, query } while the Find bar is open
  let capturing = false; // the Stamp tool waiting for a box round a symbol
  let pendingDef = null; // the box just drawn, waiting for its name
  let chosen = null; // the stamp to place: { page, box, name }
  let symbol = null; // Find a symbol's results on this sheet: { name, src, threshold, hits: [{ box, on }] }
  const stampUrls = new Map(); // srcKey -> picture (data: URL) once made
  const stampWork = new Map(); // srcKey -> promise of it
  const here = () => { if (!sheets.has(pageNo)) sheets.set(pageNo, { pointsPerFoot: null, scaleLabel: '', marks: [] }); return sheets.get(pageNo); };

  function close() {
    clearTimeout(renderTimer);
    if (saveTimer) { clearTimeout(saveTimer); save(); }
    renderTask?.cancel();
    doc?.destroy();
    shell.remove();
    document.body.classList.remove('pv-open');
    document.removeEventListener('keydown', onKey);
    before?.focus?.();
  }

  // --- Drawing the sheet --------------------------------------------------------------------------------------------
  function place() {
    sheet.style.setProperty('width', `${W * zoom}px`);
    sheet.style.setProperty('height', `${H * zoom}px`);
    sheet.style.setProperty('transform', `translate(${tx}px, ${ty}px)`);
    drawMarks();
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 160);
  }

  async function render() {
    if (!page) return;
    renderTask?.cancel();
    let scale = zoom * (window.devicePixelRatio || 1);
    if (W * H * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (W * H));
    const viewport = page.getViewport({ scale });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport });
    try { await renderTask.promise; } catch { /* a newer drawing replaced this one */ }
  }

  function fit() {
    const r = stage.getBoundingClientRect();
    zoom = Math.min(r.width / W, r.height / H) * 0.98;
    tx = (r.width - W * zoom) / 2;
    ty = (r.height - H * zoom) / 2;
    place();
  }

  function zoomAt(factor, cx, cy) {
    const z = Math.min(40, Math.max(0.05, zoom * factor));
    const k = z / zoom;
    tx = cx - (cx - tx) * k;
    ty = cy - (cy - ty) * k;
    zoom = z;
    place();
  }
  function zoomBy(factor) { const r = stage.getBoundingClientRect(); zoomAt(factor, r.width / 2, r.height / 2); }

  async function go(n) {
    if (!doc || n < 1 || n > doc.numPages) return;
    if (saveTimer) { clearTimeout(saveTimer); await save(); }
    pageNo = n;
    drawing = null; selected = -1; calib = null; symbol = null; pendingDef = null;
    page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    W = vp.width; H = vp.height;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    title.textContent = `Sheet ${n} of ${doc.numPages}`;
    prev.disabled = n <= 1;
    next.disabled = n >= doc.numPages;
    fit();
    await readScale(n);
    showInfo();
  }

  // The printed scale, read once per sheet from the PDF's text; used only when the sheet has no scale yet.
  async function readScale(n) {
    if (!printed.has(n)) {
      try {
        const content = await page.getTextContent();
        printed.set(n, scalesInText(content.items.map((i) => i.str).join(' ')));
      } catch { printed.set(n, []); }
    }
    const sh = here();
    const best = printed.get(n)[0];
    if (!sh.pointsPerFoot && best && n === pageNo) {
      sh.pointsPerFoot = best.pointsPerFoot;
      sh.scaleLabel = `${best.label} (read from sheet)`;
      drawMarks();
      changed();
    }
  }

  // --- Marks ----------------------------------------------------------------------------------------------------------
  // A length's label sits at the middle of its middle segment; an area's or count's at the centre of its points.
  const middle = (pts) => { const i = Math.max(0, Math.floor((pts.length - 2) / 2)); const a = pts[i]; const b = pts[Math.min(pts.length - 1, i + 1)]; return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; };
  const centre = (pts) => [pts.reduce((n, p) => n + p[0], 0) / pts.length, pts.reduce((n, p) => n + p[1], 0) / pts.length];
  function drawMarks() {
    const sh = here();
    const px = 1 / zoom; // one screen pixel in page units
    svg.replaceChildren();
    const one = (m, i, live) => {
      if (INK.has(m.kind)) { inkMark(m, i, live, px); return; }
      const g = s('g', { class: `pv-mark ${m.kind}${i === selected ? ' sel' : ''}${live ? ' live' : ''}` });
      const pts = m.points.map((p) => p.join(',')).join(' ');
      if (m.kind === 'area' && m.points.length >= 3 && !live) g.append(s('polygon', { points: pts, 'vector-effect': 'non-scaling-stroke' }));
      else if (m.kind !== 'count' && m.points.length >= 2) g.append(s('polyline', { points: pts, 'vector-effect': 'non-scaling-stroke' }));
      for (const p of m.points) g.append(s('circle', { cx: p[0], cy: p[1], r: (m.kind === 'count' ? 7 : 4) * px }));
      const words = m.kind === 'count' ? measure(m, sh.pointsPerFoot) : m.points.length >= (m.kind === 'area' ? 3 : 2) ? measure(m, sh.pointsPerFoot) : '';
      if (words) {
        const at = m.kind === 'line' || m.kind === 'run' ? middle(m.points) : centre(m.points);
        const label = `${m.label ? `${m.label}: ` : ''}${words}`;
        const t = s('text', { x: at[0], y: at[1] - 8 * px, 'font-size': 14 * px, 'text-anchor': 'middle' });
        t.textContent = label;
        g.append(t);
      }
      svg.append(g);
    };
    sh.marks.forEach((m, i) => one(m, i, false));
    if (drawing) one(drawing, -1, true);
    if (pendingDef) inkMark({ kind: 'stampdef', points: pendingDef, label: '' }, -1, true, px);
    if (typing) svg.append(s('circle', { class: 'pv-typing', cx: typing[0], cy: typing[1], r: 5 * px }));
    const rect = (b, cls) => svg.append(s('rect', { class: cls, x: b[0] - 3 * px, y: b[1] - 3 * px, width: b[2] - b[0] + 6 * px, height: b[3] - b[1] + 6 * px, 'vector-effect': 'non-scaling-stroke' }));
    find?.hits.forEach((hit, k) => { if (hit.page === pageNo) rect(hit.box, `pv-hit${k === find.at ? ' cur' : ''}`); });
    symbol?.hits.forEach((hit) => rect(hit.box, `pv-sym${hit.on ? '' : ' off'}`));
    if (calib) one({ kind: 'line', points: calib }, -1, true);
  }

  // A drawing (markup mark) in its own colour. Strokes keep one width on screen at any zoom; a note's words too.
  function inkMark(m, i, live, px) {
    const ink = m.color || COLORS[0][0];
    const g = s('g', { class: `pv-ink ${m.kind}${i === selected ? ' sel' : ''}${live ? ' live' : ''}`, stroke: ink, fill: 'none' });
    const p = m.points;
    const line = (attrs) => s(attrs.tag, { ...attrs.a, 'vector-effect': 'non-scaling-stroke' });
    if (m.kind === 'pen' || m.kind === 'highlight') g.append(line({ tag: 'polyline', a: { points: p.map((q) => q.join(',')).join(' ') } }));
    else if (p.length >= 2 && m.kind === 'box') { const c = corners(p); g.append(line({ tag: 'rect', a: { x: c[0][0], y: c[0][1], width: c[1][0] - c[0][0], height: c[2][1] - c[1][1] } })); }
    else if (p.length >= 2 && m.kind === 'ellipse') { const c = corners(p); g.append(line({ tag: 'ellipse', a: { cx: (c[0][0] + c[1][0]) / 2, cy: (c[0][1] + c[2][1]) / 2, rx: (c[1][0] - c[0][0]) / 2, ry: (c[2][1] - c[1][1]) / 2 } })); }
    else if (p.length >= 2 && m.kind === 'cloud') g.append(line({ tag: 'path', a: { d: cloudPath(p) } }));
    else if (p.length >= 2 && m.kind === 'arrow') {
      g.append(line({ tag: 'line', a: { x1: p[0][0], y1: p[0][1], x2: p[1][0], y2: p[1][1] } }));
      g.append(s('polygon', { points: arrowHead(p[0], p[1], 14 * px).map((q) => q.join(',')).join(' '), fill: ink, stroke: 'none' }));
    } else if (m.kind === 'stamp') {
      const b = boxOf(p);
      const url = stampUrls.get(srcKey(m.src));
      if (url) g.append(s('image', { href: url, x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1], preserveAspectRatio: 'none' }));
      else { g.append(line({ tag: 'rect', a: { x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1], class: 'pv-wait' } })); stampPicture(m.src).then(() => drawMarks(), () => {}); }
    } else if (m.kind === 'stampdef') {
      // A stamp's box on the key: dashed, with its name above, so it is clear which symbols are stamps already.
      g.setAttribute('class', `pv-def${i === selected ? ' sel' : ''}${live ? ' live' : ''}`);
      g.removeAttribute('stroke');
      const b = boxOf(p);
      g.append(line({ tag: 'rect', a: { x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1] } }));
      if (m.label) { const t = s('text', { x: b[0], y: b[1] - 4 * px, 'font-size': 12 * px, stroke: 'none' }); t.textContent = m.label; g.append(t); }
    } else if (m.kind === 'text') {
      const t = s('text', { x: p[0][0], y: p[0][1], 'font-size': 16 * px, fill: ink, stroke: 'none' });
      t.textContent = m.label;
      g.append(t);
    }
    svg.append(g);
    if (i === selected) { const b = inkBox(m, px); svg.append(s('rect', { class: 'pv-selbox', x: b[0] - 6 * px, y: b[1] - 6 * px, width: b[2] - b[0] + 12 * px, height: b[3] - b[1] + 12 * px, 'vector-effect': 'non-scaling-stroke' })); }
  }

  // The three points of an arrow's head at b, `size` long, pointing from a.
  function arrowHead(a, b, size) {
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const at = (d) => [b[0] - size * Math.cos(ang + d), b[1] - size * Math.sin(ang + d)];
    return [b, at(0.45), at(-0.45)];
  }

  // A drawing's box on the page [x0, y0, x1, y1]; a note's from its words at 16 screen pixels (about 0.55 em a letter).
  function inkBox(m, px) {
    if (m.kind === 'text') { const [x, y] = m.points[0]; return [x, y - 16 * px, x + Math.max(1, m.label.length) * 9 * px, y + 4 * px]; }
    const xs = m.points.map((q) => q[0]); const ys = m.points.map((q) => q[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }

  // How far a tap is from a drawing, in page units: from its line, its outline, or inside a note's words.
  function inkDistance(m, pt) {
    const p = m.points;
    const along = (pts, closed) => Math.min(...pts.slice(1).map((q, k) => segDist(pt, pts[k], q)), ...(closed ? [segDist(pt, pts[pts.length - 1], pts[0])] : []), Infinity);
    if (m.kind === 'text') { const b = inkBox(m, 1 / zoom); return pt[0] >= b[0] && pt[0] <= b[2] && pt[1] >= b[1] && pt[1] <= b[3] ? 0 : Infinity; }
    if (m.kind === 'stamp' || m.kind === 'stampdef') { const b = boxOf(p); if (pt[0] >= b[0] && pt[0] <= b[2] && pt[1] >= b[1] && pt[1] <= b[3]) return 0; }
    if (m.kind === 'pen' || m.kind === 'highlight') return p.length === 1 ? dist(p[0], pt) : along(p, false);
    if (m.kind === 'arrow') return segDist(pt, p[0], p[1]);
    if (m.kind === 'ellipse') {
      const c = corners(p); const cx = (c[0][0] + c[1][0]) / 2; const cy = (c[0][1] + c[2][1]) / 2; const rx = (c[1][0] - c[0][0]) / 2; const ry = (c[2][1] - c[1][1]) / 2;
      return along(Array.from({ length: 36 }, (_, k) => [cx + rx * Math.cos((k * Math.PI) / 18), cy + ry * Math.sin((k * Math.PI) / 18)]), true);
    }
    return along(corners(p), true);
  }

  function totals() {
    const sh = here();
    const sum = (kind) => sh.marks.filter((m) => m.kind === kind);
    const parts = [];
    const lens = [...sum('line'), ...sum('run')];
    if (lens.length) parts.push(sh.pointsPerFoot ? `Lengths ${feetInches(lens.reduce((n, m) => n + pathLength(m.points), 0) / sh.pointsPerFoot)}` : `${lens.length} lengths`);
    const areas = sum('area');
    if (areas.length) parts.push(sh.pointsPerFoot ? `Area ${Math.round(areas.reduce((n, m) => n + polygonArea(m.points), 0) / sh.pointsPerFoot ** 2).toLocaleString('en-US')} SF` : `${areas.length} areas`);
    const counts = sum('count');
    if (counts.length) parts.push(`Count ${counts.reduce((n, m) => n + m.points.length, 0)}`);
    return parts.join(' · ');
  }

  function showInfo(text) {
    const sh = here();
    scaleBtn.textContent = sh.pointsPerFoot ? sh.scaleLabel || 'Scale set' : 'Set scale';
    scaleBtn.classList.toggle('need', !sh.pointsPerFoot);
    if (text) { info.replaceChildren(text); return; }
    if (symbol) { info.replaceChildren(...symbolBar().filter(Boolean)); return; }
    if (find) { info.replaceChildren(...findBar().filter(Boolean)); return; }
    if (typing) {
      const at = typing;
      const box = h('input', { class: 'pv-name pv-note', maxlength: '200', placeholder: 'Note', 'aria-label': 'Note on the sheet' });
      const add = () => { const words = box.value.replace(/\s+/g, ' ').trim(); if (!words) { box.focus(); return; } sh.marks.push({ kind: 'text', points: [at], label: words, color }); typing = null; drawMarks(); changed(); showInfo(); };
      box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
      info.replaceChildren(box, h('button', { type: 'button', class: 'pv-btn primary', onclick: add }, 'Add'), h('button', { type: 'button', class: 'pv-btn', onclick: () => { typing = null; drawMarks(); showInfo(); } }, 'Cancel'), swatches());
      box.focus();
      return;
    }
    if (selected >= 0 && INK.has(sh.marks[selected].kind)) {
      const m = sh.marks[selected];
      const words = m.kind === 'text' && h('input', { class: 'pv-name pv-note', maxlength: '200', value: m.label, 'aria-label': 'Words of this note', oninput: (e) => { if (e.target.value.trim()) { m.label = e.target.value; drawMarks(); changed(); } } });
      // A stamp's box on the key keeps its name editable; placed stamps keep the name they were placed with.
      const named = m.kind === 'stampdef' && h('input', { class: 'pv-name', maxlength: '60', value: m.label, 'aria-label': 'Name of this stamp', oninput: (e) => { if (e.target.value.trim()) { m.label = e.target.value; drawMarks(); changed(); } } });
      const plain = m.kind === 'stamp' || m.kind === 'stampdef';
      info.replaceChildren(h('b', {}, m.kind === 'stamp' ? m.label || 'Stamp' : INK_NAMES[m.kind]), words, named, !plain && swatches(m), h('button', { type: 'button', class: 'pv-btn danger', onclick: () => { sh.marks.splice(selected, 1); selected = -1; drawMarks(); changed(); showInfo(); } }, 'Delete'));
      return;
    }
    if (selected >= 0) {
      const m = sh.marks[selected];
      const name = h('input', { class: 'pv-name', maxlength: '60', value: m.label, placeholder: 'Name (e.g. North wall)', 'aria-label': 'Name of this mark', oninput: (e) => { m.label = e.target.value; drawMarks(); changed(); } });
      info.replaceChildren(h('b', {}, measure(m, sh.pointsPerFoot)), name, h('button', { type: 'button', class: 'pv-btn danger', onclick: () => { sh.marks.splice(selected, 1); selected = -1; drawMarks(); changed(); showInfo(); } }, 'Delete'));
      return;
    }
    const hint = { pan: 'Tap a mark to name, recolour or delete it.', line: 'Tap both ends of the length.', run: 'Tap each corner, then Done.', area: 'Tap each corner of the area, then Done.', count: 'Tap each one to count it, then Done.', pen: 'Draw with one finger; two fingers move the sheet.', highlight: 'Drag over what to highlight.', box: 'Drag from one corner to the other.', ellipse: 'Drag from one corner to the other.', arrow: 'Drag from the tail to the point.', cloud: 'Drag around what changed.', text: 'Tap where the note goes.' }[tool];
    if (tool === 'stamp') { info.replaceChildren(...stampBar().filter(Boolean)); return; }
    if (INK.has(tool)) { info.replaceChildren(swatches(), h('span', { class: 'pv-hint' }, hint)); return; }
    info.replaceChildren(h('span', {}, totals() || (sh.pointsPerFoot ? '' : 'Set the scale first to measure lengths and areas. ')), ' ', h('span', { class: 'pv-hint' }, hint));
  }

  // The colour picker: sets the colour of new drawings, or of the drawing `m` when one is selected.
  function swatches(m = null) {
    const now = m ? m.color || COLORS[0][0] : color;
    return h('div', { class: 'pv-swatches', role: 'group', 'aria-label': 'Colour' }, COLORS.map(([c, name]) => {
      const b = h('button', { type: 'button', class: 'pv-swatch', 'aria-label': name, title: name, 'aria-pressed': String(c === now), onclick: () => {
        if (m) { m.color = c; changed(); } else { color = c; localStorage.setItem('pv_color', c); }
        drawMarks(); showInfo();
      } });
      b.style.setProperty('--ink', c);
      return b;
    }));
  }

  function setTool(key) {
    if (drawing) finish();
    tool = key; calib = null; selected = -1; typing = null; capturing = false; pendingDef = null; symbol = null;
    toolBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === key)));
    done.hidden = true;
    drawMarks();
    showInfo();
  }

  function finish() {
    if (!drawing) return;
    if (drawing.kind === 'stampdef') {
      // The box round a symbol: it is named before it joins the stamps.
      const b = boxOf(drawing.points);
      pendingDef = [[b[0], b[1]], [b[2], b[3]]];
      capturing = false; drawing = null;
      drawMarks(); showInfo();
      return;
    }
    const need = drawing.kind === 'area' ? 3 : drawing.kind === 'count' ? 1 : 2;
    if (DRAG.has(drawing.kind)) drawing.points = thin(drawing.points);
    if (drawing.points.length >= need) { here().marks.push(drawing); changed(); }
    drawing = null;
    done.hidden = true;
    drawMarks();
    showInfo();
  }

  function tap(pt, screenPt) {
    const sh = here();
    if (calib) {
      calib.push(pt);
      drawMarks();
      if (calib.length === 2) askLength();
      return;
    }
    if (symbol) {
      // Reviewing symbols found: a tap on one leaves it out of the count, or puts it back.
      const hit = symbol.hits.find((x) => pt[0] >= x.box[0] - 4 / zoom && pt[0] <= x.box[2] + 4 / zoom && pt[1] >= x.box[1] - 4 / zoom && pt[1] <= x.box[3] + 4 / zoom);
      if (hit) { hit.on = !hit.on; drawMarks(); showInfo(); }
      return;
    }
    if (tool === 'stamp') {
      if (!chosen || capturing || pendingDef) return;
      const w = chosen.box[2] - chosen.box[0]; const hh = chosen.box[3] - chosen.box[1];
      sh.marks.push({ kind: 'stamp', points: [[pt[0] - w / 2, pt[1] - hh / 2], [pt[0] + w / 2, pt[1] + hh / 2]], label: chosen.name, src: { page: chosen.page, box: chosen.box } });
      drawMarks(); changed();
      return;
    }
    if (tool === 'pan') {
      // The nearest mark within 12 screen pixels of the tap is selected.
      const near = 12 / zoom;
      let best = -1; let bestD = near;
      sh.marks.forEach((m, i) => {
        const pts = m.points;
        const d = INK.has(m.kind) ? inkDistance(m, pt) : m.kind === 'count' || pts.length === 1 ? Math.min(...pts.map((p) => dist(p, pt)))
          : Math.min(...pts.slice(1).map((p, k) => segDist(pt, pts[k], p)), ...(m.kind === 'area' ? [segDist(pt, pts[pts.length - 1], pts[0])] : []));
        if (d < bestD) { bestD = d; best = i; }
      });
      selected = best;
      drawMarks(); showInfo();
      void screenPt;
      return;
    }
    if (tool === 'text') { typing = pt; drawMarks(); showInfo(); return; }
    if (DRAG.has(tool)) return; // these are drawn by dragging (see Gestures)
    if (!drawing) drawing = { kind: tool, points: [], label: '' };
    // Tapping the first corner again closes an area.
    if (tool === 'area' && drawing.points.length >= 3 && dist(pt, drawing.points[0]) < 12 / zoom) { finish(); return; }
    drawing.points.push(pt);
    if (tool === 'line' && drawing.points.length === 2) { finish(); return; }
    done.hidden = !(tool === 'run' || tool === 'area' || tool === 'count');
    drawMarks();
    showInfo(h('span', {}, drawing.points.length >= 2 || tool === 'count' ? `${measure(drawing, sh.pointsPerFoot)} so far` : 'Tap the next point.'));
  }

  function segDist(p, a, b) {
    const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
    if (!l2) return dist(p, a);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / l2));
    return dist(p, [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
  }

  // --- Scale ----------------------------------------------------------------------------------------------------------
  function scaleMenu() {
    const sh = here();
    const pick = (label, ppf) => { sh.pointsPerFoot = ppf; sh.scaleLabel = label; menu.remove(); drawMarks(); changed(); showInfo(); };
    const opt = ([label, inPerFt]) => h('button', { type: 'button', class: 'pv-opt', 'aria-pressed': String(sh.scaleLabel === label), onclick: () => pick(label, inPerFt * 72) }, label);
    const menu = h('div', { class: 'pv-menu', role: 'dialog', 'aria-label': 'Scale' },
      h('b', {}, 'Scale of this sheet'),
      h('button', { type: 'button', class: 'pv-opt primary', onclick: () => { menu.remove(); setTool('pan'); calib = []; showInfo(h('span', {}, 'Tap both ends of a dimension you know.')); } }, 'Measure a known length'),
      h('p', { class: 'pv-hint' }, 'A drawing scale is exact only if the set is printed full size. For a half-size set, measure a known length.'),
      (printed.get(pageNo) ?? []).length > 0 && h('b', {}, 'Printed on this sheet'),
      (printed.get(pageNo) ?? []).length > 0 && h('div', { class: 'pv-opts' }, printed.get(pageNo).map((f) => h('button', { type: 'button', class: 'pv-opt', 'aria-pressed': String(sh.scaleLabel.startsWith(f.label)), onclick: () => pick(`${f.label} (read from sheet)`, f.pointsPerFoot) }, f.label))),
      h('b', {}, 'Other scales'),
      h('div', { class: 'pv-opts' }, ARCH.map(opt)),
      h('div', { class: 'pv-opts' }, ENG.map(opt)),
      h('button', { type: 'button', class: 'pv-opt', onclick: () => menu.remove() }, 'Cancel'));
    shell.append(menu);
    menu.querySelector('button')?.focus();
  }

  function askLength() {
    const sh = here();
    const pts = calib;
    const box = h('input', { class: 'pv-name', inputmode: 'text', placeholder: "24' 6\"", 'aria-label': 'Real length between the two points' });
    const ok = () => {
      const ft = parseLength(box.value);
      if (!ft) { box.setAttribute('aria-invalid', 'true'); box.focus(); return; }
      sh.pointsPerFoot = dist(pts[0], pts[1]) / ft;
      sh.scaleLabel = `Set from ${feetInches(ft)}`;
      calib = null; drawMarks(); changed(); showInfo();
    };
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
    info.replaceChildren(h('span', {}, 'Real length:'), box, h('button', { type: 'button', class: 'pv-btn primary', onclick: ok }, 'Set scale'), h('button', { type: 'button', class: 'pv-btn', onclick: () => { calib = null; drawMarks(); showInfo(); } }, 'Cancel'));
    box.focus();
  }

  // --- Marks menu: undo, delete by kind, clear ------------------------------------------------------------------------
  function marksMenu() {
    if (drawing) finish();
    const sh = here();
    const kinds = [['line', 'lines'], ['run', 'runs'], ['area', 'areas'], ['count', 'counts'], ['ink', 'drawings'], ['stamp', 'stamps']];
    // Stamps are their own kind here; a stamp's box on the key is deleted only on its own (selected, then Delete),
    // since deleting it takes the stamp off the list.
    const isKind = (m, kind) => (kind === 'ink' ? INK.has(m.kind) && m.kind !== 'stamp' && m.kind !== 'stampdef' : m.kind === kind);
    const remove = (keep, words) => {
      const n = sh.marks.filter((m) => !keep(m)).length;
      if (n > 1 && !confirm(`Delete ${words} on this sheet (${n})?`)) return;
      sh.marks = sh.marks.filter(keep);
      selected = -1; menu.remove(); drawMarks(); changed(); showInfo();
    };
    const menu = h('div', { class: 'pv-menu', role: 'dialog', 'aria-label': 'Marks' },
      h('b', {}, `Marks on this sheet (${sh.marks.length})`),
      h('button', { type: 'button', class: 'pv-opt', disabled: sh.marks.length === 0, onclick: () => { sh.marks.pop(); selected = -1; menu.remove(); drawMarks(); changed(); showInfo(); } }, 'Undo the last mark'),
      h('div', { class: 'pv-opts' }, kinds.map(([kind, words]) => {
        const n = sh.marks.filter((m) => isKind(m, kind)).length;
        return h('button', { type: 'button', class: 'pv-opt', disabled: n === 0, onclick: () => remove((m) => !isKind(m, kind), `all ${words}`) }, `Delete ${words} (${n})`);
      })),
      h('button', { type: 'button', class: 'pv-opt danger', disabled: sh.marks.length === 0, onclick: () => remove((m) => m.kind === 'stampdef', 'every mark') }, 'Clear all marks'),
      h('button', { type: 'button', class: 'pv-opt', onclick: () => menu.remove() }, 'Close'));
    shell.append(menu);
    menu.querySelector('button:not([disabled])')?.focus();
  }

  // --- Save copy: the part on screen, with its marks, as a new picture in the job's files ------------------------------
  async function copyOut() {
    if (drawing) finish();
    const r = stage.getBoundingClientRect();
    const x0 = Math.max(0, -tx / zoom); const y0 = Math.max(0, -ty / zoom);
    const x1 = Math.min(W, (r.width - tx) / zoom); const y1 = Math.min(H, (r.height - ty) / zoom);
    if (!(x1 > x0 && y1 > y0)) return;
    const w = x1 - x0; const hgt = y1 - y0;
    const k = Math.min(3000 / Math.max(w, hgt), 6);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(hgt * k));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    status.textContent = 'Saving copy…';
    try {
      await page.render({ canvasContext: g, viewport: page.getViewport({ scale: k, offsetX: -x0 * k, offsetY: -y0 * k }) }).promise;
      // The marks, drawn the way the screen shows them, in the copy's pixels.
      const sh = here();
      // Stamp pictures are made and loaded first: a canvas draws only a picture that is ready.
      const pics = new Map();
      for (const m of sh.marks.filter((x) => x.kind === 'stamp')) {
        const img = new Image(); img.src = await stampPicture(m.src); await img.decode(); pics.set(m, img);
      }
      g.save(); g.scale(k, k); g.translate(-x0, -y0);
      const px = 1 / k;
      for (const m of sh.marks) {
        if (m.kind === 'stampdef') continue;
        if (m.kind === 'stamp') { const b = boxOf(m.points); g.drawImage(pics.get(m), b[0], b[1], b[2] - b[0], b[3] - b[1]); continue; }
        if (INK.has(m.kind)) { paintInk(g, m, px); continue; }
        const color = { line: '#d92d20', run: '#d92d20', area: '#d92d20', count: '#1d6fd8' }[m.kind];
        g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 3 * px;
        if (m.kind !== 'count' && m.points.length >= 2) {
          g.beginPath(); m.points.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
          if (m.kind === 'area' && m.points.length >= 3) { g.closePath(); g.globalAlpha = 0.15; g.fill(); g.globalAlpha = 1; }
          g.stroke();
        }
        for (const p of m.points) { g.beginPath(); g.arc(p[0], p[1], (m.kind === 'count' ? 7 : 4) * px * 1.5, 0, Math.PI * 2); g.fill(); }
        const words = measure(m, sh.pointsPerFoot);
        if (words && m.points.length >= (m.kind === 'area' ? 3 : m.kind === 'count' ? 1 : 2)) {
          const at = m.kind === 'line' || m.kind === 'run' ? middle(m.points) : centre(m.points);
          g.font = `bold ${18 * px}px sans-serif`; g.textAlign = 'center';
          g.lineWidth = 4 * px; g.strokeStyle = '#fff'; g.strokeText(`${m.label ? `${m.label}: ` : ''}${words}`, at[0], at[1] - 10 * px);
          g.fillText(`${m.label ? `${m.label}: ` : ''}${words}`, at[0], at[1] - 10 * px);
        }
      }
      g.restore();
      const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.9));
      const base = fileName.replace(/\.pdf$/i, '');
      const name = `${base} - sheet ${pageNo} markup ${new Date().toISOString().slice(0, 10)}.jpg`;
      await saveCopy(blob, name);
      status.textContent = 'Copy saved to Files';
    } catch (err) {
      status.textContent = `Copy not saved: ${err.message || 'try again'}`;
    }
  }

  // A drawing onto the copy's canvas, the way the screen shows it (strokes 3 copy pixels wide, a note's words 20).
  function paintInk(g, m, px) {
    const ink = m.color || COLORS[0][0];
    const p = m.points;
    g.save();
    g.strokeStyle = ink; g.fillStyle = ink; g.lineWidth = 3 * px; g.lineCap = 'round'; g.lineJoin = 'round';
    if (m.kind === 'highlight') { g.globalAlpha = 0.35; g.lineWidth = 16 * px; }
    g.beginPath();
    if (m.kind === 'pen' || m.kind === 'highlight') p.forEach((q, i) => (i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1])));
    else if (m.kind === 'box') { const c = corners(p); g.rect(c[0][0], c[0][1], c[1][0] - c[0][0], c[2][1] - c[1][1]); }
    else if (m.kind === 'ellipse') { const c = corners(p); g.ellipse((c[0][0] + c[1][0]) / 2, (c[0][1] + c[2][1]) / 2, (c[1][0] - c[0][0]) / 2, (c[2][1] - c[1][1]) / 2, 0, 0, Math.PI * 2); }
    else if (m.kind === 'cloud') { g.stroke(new Path2D(cloudPath(p))); g.restore(); return; }
    else if (m.kind === 'arrow') { g.moveTo(p[0][0], p[0][1]); g.lineTo(p[1][0], p[1][1]); g.stroke(); const head = arrowHead(p[0], p[1], 18 * px); g.beginPath(); head.forEach((q, i) => (i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1]))); g.closePath(); g.fill(); g.restore(); return; }
    else if (m.kind === 'text') { g.font = `bold ${20 * px}px sans-serif`; g.lineWidth = 4 * px; g.strokeStyle = '#fff'; g.strokeText(m.label, p[0][0], p[0][1]); g.fillText(m.label, p[0][0], p[0][1]); g.restore(); return; }
    g.stroke();
    g.restore();
  }

  // --- Find text -------------------------------------------------------------------------------------------------------
  function toggleFind() {
    if (find) { find = null; findBtn.setAttribute('aria-expanded', 'false'); drawMarks(); showInfo(); return; }
    symbol = null;
    const box = h('input', { class: 'pv-name pv-find', type: 'search', maxlength: '80', placeholder: 'Find words on the plans', 'aria-label': 'Find words on the plans', enterkeyhint: 'search' });
    // Enter searches; Enter again (same words) steps to the next hit.
    box.addEventListener('keydown', (e) => { if (e.key !== 'Enter') return; e.preventDefault(); if (find.query === box.value.trim() && find.hits.length) showHit(find.at + 1); else runFind(); });
    find = { box, hits: [], at: -1, query: '', note: '' };
    findBtn.setAttribute('aria-expanded', 'true');
    showInfo();
    box.focus();
  }

  function findBar() {
    const n = find.hits.length;
    const step = (d) => showHit(find.at + d);
    return [find.box,
      h('button', { type: 'button', class: 'pv-btn primary', onclick: () => runFind() }, 'Find'),
      n > 0 && h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Previous match', onclick: () => step(-1) }, '‹'),
      n > 0 && h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Next match', onclick: () => step(1) }, '›'),
      h('span', { class: 'pv-hint', role: 'status' }, find.note || (n ? `${find.at + 1} of ${n} · sheet ${find.hits[find.at].page}` : '')),
      h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Close Find', onclick: () => toggleFind() }, '✕')];
  }

  // A sheet's PDF text, read once.
  async function textOf(n) {
    if (!texts.has(n)) {
      const pg = await doc.getPage(n);
      let items = [];
      try { items = (await pg.getTextContent()).items; } catch { /* a sheet whose text cannot be read is searched as having none */ }
      texts.set(n, { items, vp: pg.getViewport({ scale: 1 }).transform });
    }
    return texts.get(n);
  }

  async function runFind() {
    const query = find.box.value.trim();
    if (!query) { find.box.focus(); return; }
    const mine = find;
    mine.query = query; mine.hits = []; mine.at = -1;
    let anyText = false;
    for (let n = 1; n <= doc.numPages; n += 1) {
      mine.note = `Looking… sheet ${n} of ${doc.numPages}`; showInfo();
      const t = await textOf(n);
      if (find !== mine || mine.query !== query) return; // closed or searched again meanwhile
      if (t.items.length) anyText = true;
      for (const hit of textHits(t.items, t.vp, query)) mine.hits.push({ page: n, box: hit.box });
    }
    mine.note = mine.hits.length ? '' : anyText ? 'No matches' : 'These plans have no text to search (a scanned set)';
    if (mine.hits.length) {
      // Start at the first hit on or after the sheet shown.
      const from = mine.hits.findIndex((x) => x.page >= pageNo);
      await showHit(from < 0 ? 0 : from);
    } else { drawMarks(); showInfo(); }
    find?.box.focus();
  }

  // Moves to hit `i` (wrapping round): its sheet, zoomed so the words are easy to read with some of the sheet round them.
  async function showHit(i) {
    if (!find?.hits.length) return;
    const n = find.hits.length;
    find.at = ((i % n) + n) % n;
    const hit = find.hits[find.at];
    if (hit.page !== pageNo) await go(hit.page);
    const r = stage.getBoundingClientRect();
    const b = hit.box;
    zoom = Math.min(8, Math.max(0.05, Math.min(r.width, r.height) / Math.max((b[2] - b[0]) * 4, (b[3] - b[1]) * 6, 160)));
    tx = r.width / 2 - ((b[0] + b[2]) / 2) * zoom;
    ty = r.height / 2 - ((b[1] + b[3]) / 2) * zoom;
    place();
    showInfo();
  }

  // --- Stamps ------------------------------------------------------------------------------------------------------------
  // The plan set's stamps: every named box on any sheet, in sheet order.
  function stampList() {
    const out = [];
    for (const [pg, sh] of [...sheets.entries()].sort((a, b) => a[0] - b[0])) {
      for (const m of sh.marks) if (m.kind === 'stampdef' && m.label) out.push({ page: pg, box: boxOf(m.points), name: m.label });
    }
    return out;
  }

  // Part of a sheet drawn on a canvas at `k` pixels a point.
  async function cut(src, k) {
    const pg = await doc.getPage(src.page);
    const [x0, y0, x1, y1] = src.box;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round((x1 - x0) * k)); c.height = Math.max(1, Math.round((y1 - y0) * k));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    await pg.render({ canvasContext: g, viewport: pg.getViewport({ scale: k, offsetX: -x0 * k, offsetY: -y0 * k }) }).promise;
    return c;
  }

  // A stamp's picture: the symbol cut from its sheet, sharp enough to zoom in on, with the white paper made
  // see-through (each pixel keeps its colour, and is as solid as it is dark) so the plan shows round it.
  function stampPicture(src) {
    const key = srcKey(src);
    if (!stampWork.has(key)) {
      stampWork.set(key, (async () => {
        const k = Math.min(8, Math.max(1, 240 / Math.max(src.box[2] - src.box[0], src.box[3] - src.box[1])));
        const c = await cut(src, k);
        const g = c.getContext('2d');
        const px = g.getImageData(0, 0, c.width, c.height);
        const d = px.data;
        for (let i = 0; i < d.length; i += 4) {
          const a = 255 - Math.min(d[i], d[i + 1], d[i + 2]);
          for (let j = 0; j < 3; j += 1) d[i + j] = a ? Math.max(0, 255 - ((255 - d[i + j]) * 255) / a) : 0;
          d[i + 3] = a;
        }
        g.putImageData(px, 0, 0);
        const url = c.toDataURL('image/png');
        stampUrls.set(key, url);
        return url;
      })());
    }
    return stampWork.get(key);
  }

  function stampBar() {
    const sh = here();
    if (capturing) return [h('span', { class: 'pv-hint' }, 'Drag a box round a symbol, e.g. on the key sheet.'), h('button', { type: 'button', class: 'pv-btn', onclick: () => { capturing = false; showInfo(); } }, 'Cancel')];
    if (pendingDef) {
      const box = h('input', { class: 'pv-name', maxlength: '60', placeholder: 'Name (e.g. Duplex outlet)', 'aria-label': 'Name of the stamp' });
      const add = () => {
        const name = box.value.replace(/\s+/g, ' ').trim();
        if (!name) { box.focus(); return; }
        sh.marks.push({ kind: 'stampdef', points: pendingDef, label: name });
        chosen = { page: pageNo, box: boxOf(pendingDef), name };
        pendingDef = null; drawMarks(); changed(); showInfo();
      };
      box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
      setTimeout(() => box.focus(), 0);
      return [box, h('button', { type: 'button', class: 'pv-btn primary', onclick: add }, 'Save stamp'), h('button', { type: 'button', class: 'pv-btn', onclick: () => { pendingDef = null; drawMarks(); showInfo(); } }, 'Cancel')];
    }
    const list = stampList();
    if (chosen && !list.some((x) => srcKey(x) === srcKey(chosen))) chosen = null;
    const pics = list.map((x) => {
      const img = h('img', { alt: '' });
      stampPicture(x).then((url) => { img.src = url; }, () => {});
      const on = chosen && srcKey(chosen) === srcKey(x);
      return h('button', { type: 'button', class: 'pv-stampbtn', 'aria-pressed': String(Boolean(on)), 'aria-label': x.name, title: x.name, onclick: () => { chosen = on ? null : x; showInfo(); } }, img);
    });
    return [h('div', { class: 'pv-stamps', role: 'group', 'aria-label': 'Stamps' }, pics),
      h('button', { type: 'button', class: 'pv-btn', onclick: () => { capturing = true; selected = -1; showInfo(); } }, '+ New stamp'),
      chosen && h('button', { type: 'button', class: 'pv-btn', onclick: () => findOnSheet(chosen) }, 'Find on sheet'),
      h('span', { class: 'pv-hint' }, chosen ? `Tap the sheet to place ${chosen.name}.` : list.length ? 'Pick a stamp.' : 'Make a stamp from a symbol on the key sheet.')];
  }

  // --- Find a symbol ------------------------------------------------------------------------------------------------------
  async function findOnSheet(src, threshold = 0.7) {
    const name = src.name;
    showInfo(h('span', { role: 'status' }, `Looking for ${name}…`));
    try {
      const bw = src.box[2] - src.box[0]; const bh = src.box[3] - src.box[1];
      // Pixels a point: enough for the symbol to be about 24 pixels on its short side, within what a tablet can hold.
      const k = Math.min(4, Math.max(0.75, 24 / Math.min(bw, bh)), Math.sqrt(9_000_000 / (W * H)));
      const whole = await cut({ page: pageNo, box: [0, 0, W, H] }, k);
      const part = await cut(src, k);
      const sheetPx = { g: inkOf(whole.getContext('2d').getImageData(0, 0, whole.width, whole.height).data, whole.width, whole.height), w: whole.width, h: whole.height };
      const symPx = { g: inkOf(part.getContext('2d').getImageData(0, 0, part.width, part.height).data, part.width, part.height), w: part.width, h: part.height };
      const found = await findSymbol(sheetPx, symPx, { threshold });
      const own = src.page === pageNo ? src.box : null;
      const hits = found.map((f) => [f.x / k, f.y / k, (f.x + f.w) / k, (f.y + f.h) / k])
        // The symbol on the key itself is not one to count.
        .filter((b) => !own || Math.max(0, Math.min(b[2], own[2]) - Math.max(b[0], own[0])) * Math.max(0, Math.min(b[3], own[3]) - Math.max(b[1], own[1])) < 0.5 * (b[2] - b[0]) * (b[3] - b[1]))
        .map((box) => ({ box, on: true }));
      symbol = { name, src, threshold, hits };
    } catch (err) {
      showInfo(h('span', { role: 'alert' }, `Could not look for ${name}: ${err.message || 'try again'}`));
      return;
    }
    drawMarks(); showInfo();
  }

  function symbolBar() {
    const on = symbol.hits.filter((x) => x.on);
    const more = () => findOnSheet(symbol.src, Math.max(0.5, symbol.threshold - 0.08));
    const add = () => {
      here().marks.push({ kind: 'count', points: on.map((x) => [(x.box[0] + x.box[2]) / 2, (x.box[1] + x.box[3]) / 2]), label: symbol.name });
      symbol = null; drawMarks(); changed(); showInfo();
    };
    return [h('b', { role: 'status' }, symbol.hits.length ? `${symbol.name}: ${on.length} found` : `No ${symbol.name} found`),
      symbol.hits.length > 0 && h('span', { class: 'pv-hint' }, 'Tap one to leave it out.'),
      on.length > 0 && h('button', { type: 'button', class: 'pv-btn primary', onclick: add }, `Add count (${on.length})`),
      symbol.threshold > 0.5 && h('button', { type: 'button', class: 'pv-btn', onclick: more }, 'Find more'),
      h('button', { type: 'button', class: 'pv-btn', onclick: () => { symbol = null; drawMarks(); showInfo(); } }, 'Cancel')];
  }

  // --- Ask ------------------------------------------------------------------------------------------------------------
  const conversation = []; // [{ q, a, answer }], kept while the viewer is open
  let askPanel = null;
  function toggleAsk() {
    if (askPanel) { askPanel.remove(); askPanel = null; askBtn.setAttribute('aria-expanded', 'false'); return; }
    askBtn.setAttribute('aria-expanded', 'true');
    const log = h('div', { class: 'pv-log', 'aria-live': 'polite' });
    const drawLog = () => log.replaceChildren(...(conversation.length ? conversation.map((x) => h('div', { class: 'pv-qa' },
      h('p', { class: 'pv-q' }, x.q),
      h('div', { class: 'pv-a' },
        h('p', {}, x.answer.answer),
        x.answer.sheets.length > 0 && h('p', { class: 'pv-hint' }, `Sheets: ${x.answer.sheets.join(', ')}`),
        x.answer.assumptions.length > 0 && h('ul', { class: 'pv-assume' }, x.answer.assumptions.map((a) => h('li', {}, a))),
        h('p', { class: 'pv-hint' }, `${{ high: 'Shown on the plans', medium: 'Worked out from the plans', low: 'Not clear on the plans' }[x.answer.confidence]} · AI answer, check it against the plans`)))) : [h('p', { class: 'pv-hint' }, 'Ask about these plans: a dimension, a note, a schedule, or a first count of materials. Zoom in on the area you mean for a sharper look.')]));
    drawLog();
    const scope = h('select', { class: 'pv-scope', 'aria-label': 'Ask about' }, h('option', { value: 'sheet' }, 'This sheet'), h('option', { value: 'set' }, 'Whole plan set'));
    const box = h('textarea', { class: 'pv-askbox', rows: '2', maxlength: '1000', placeholder: 'What is the ceiling height in the break room?', 'aria-label': 'Your question' });
    const send = h('button', { type: 'submit', class: 'pv-btn primary' }, 'Ask');
    const form = h('form', { class: 'pv-askform' }, scope, box, send);
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const question = box.value.trim();
      if (!question) { box.focus(); return; }
      if (scope.value === 'set' && !confirm('Read the whole plan set to answer? It takes longer (up to 3 minutes) and costs more than asking about this sheet.')) return;
      send.disabled = true; send.textContent = 'Reading…';
      try {
        const body = { question, scope: scope.value, context: sheetContext(), history: conversation.map((x) => ({ q: x.q, a: x.a })) };
        if (scope.value === 'sheet') Object.assign(body, await sheetPictures());
        const res = await request('POST', `/api/files/${fileId}/ask`, body);
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.message || 'The question could not be answered. Try again.');
        conversation.push({ q: question, a: data.answer, answer: data });
        box.value = '';
        drawLog();
        log.lastElementChild?.scrollIntoView({ block: 'nearest' });
      } catch (err) {
        log.append(h('p', { class: 'pv-err', role: 'alert' }, err.message));
      } finally { send.disabled = false; send.textContent = 'Ask'; }
    });
    askPanel = h('div', { class: 'pv-askpanel', role: 'dialog', 'aria-label': 'Ask about the plans' },
      h('div', { class: 'pv-askhead' }, h('b', {}, 'Ask about the plans'), h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Close questions', onclick: () => toggleAsk() }, '✕')),
      log, form);
    shell.append(askPanel);
    box.focus();
  }

  // What the viewer knows of this sheet, for the reader: where it is, its scale, and the measurements saved on it.
  function sheetContext() {
    const sh = here();
    const lines = [`File ${fileName}, sheet ${pageNo} of ${doc?.numPages ?? 1}.`, sh.pointsPerFoot ? `Scale: ${sh.scaleLabel || 'set'} (measured on this sheet).` : 'No scale set on this sheet.'];
    for (const m of sh.marks.filter((x) => x.kind === 'text').slice(0, 30)) lines.push(`Note on the sheet: "${m.label}"`);
    for (const m of sh.marks.filter((x) => !INK.has(x.kind)).slice(0, 60)) lines.push(`${{ line: 'Length', run: 'Run', area: 'Area', count: 'Count' }[m.kind]}${m.label ? ` "${m.label}"` : ''}: ${measure(m, sh.pointsPerFoot)}`);
    return lines.join('\n');
  }

  // Pictures of this sheet: the whole sheet about 2000 pixels across, and, when zoomed in, the part on screen
  // about 1600 pixels across. JPEG keeps each well under the 5 MB limit.
  async function sheetPictures() {
    const shot = async (x, y, w, hgt, longSide) => {
      const k = longSide / Math.max(w, hgt);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(hgt * k));
      const ctx2 = c.getContext('2d');
      ctx2.fillStyle = '#fff'; ctx2.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx2, viewport: page.getViewport({ scale: k, offsetX: -x * k, offsetY: -y * k }) }).promise;
      return c.toDataURL('image/jpeg', 0.85).split(',')[1];
    };
    const out = { imageBase64: await shot(0, 0, W, H, 2000) };
    const r = stage.getBoundingClientRect();
    const x0 = Math.max(0, -tx / zoom); const y0 = Math.max(0, -ty / zoom);
    const x1 = Math.min(W, (r.width - tx) / zoom); const y1 = Math.min(H, (r.height - ty) / zoom);
    if (x1 > x0 && y1 > y0 && (x1 - x0) * (y1 - y0) < W * H * 0.6) out.zoomBase64 = await shot(x0, y0, x1 - x0, y1 - y0, 1600);
    return out;
  }

  // --- Saving ---------------------------------------------------------------------------------------------------------
  function changed() {
    if (!canSave) { status.textContent = 'Not saved (view only)'; return; }
    status.textContent = 'Saving…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 700);
  }
  async function save() {
    saveTimer = 0;
    if (!canSave) return;
    const n = pageNo;
    const sh = sheets.get(n);
    if (!sh) return;
    try {
      const res = await request('PUT', `/api/files/${fileId}/sheets/${n}`, sh);
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || 'Not saved');
      status.textContent = 'Saved';
    } catch (err) { status.textContent = `Not saved: ${err.message}`; }
  }

  // --- Gestures -------------------------------------------------------------------------------------------------------
  const pointers = new Map();
  let gesture = null;
  const local = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 1 && (DRAG.has(tool) || (tool === 'stamp' && capturing)) && !calib && !symbol) {
      // One finger in a markup tool draws: a freehand stroke, or a shape from this corner to where it is let go
      // (New stamp: the box round the symbol).
      const [x, y] = local(e);
      const pt = [(x - tx) / zoom, (y - ty) / zoom];
      const kind = tool === 'stamp' ? 'stampdef' : tool;
      selected = -1;
      drawing = { kind, points: kind === 'pen' || kind === 'highlight' ? [pt] : [pt, pt], label: '', color };
      gesture = { kind: 'draw' };
      drawMarks();
    } else if (pointers.size === 1) gesture = { kind: 'one', start: local(e), last: local(e), moved: false };
    else if (pointers.size === 2) {
      // A second finger while drawing: it was a move or zoom after all, so the half-drawn mark goes.
      if (gesture?.kind === 'draw') { drawing = null; drawMarks(); }
      const [a, b] = [...pointers.values()];
      gesture = { kind: 'two', d: dist(a, b), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const p = local(e);
    pointers.set(e.pointerId, p);
    if (gesture?.kind === 'draw' && drawing) {
      const pt = [(p[0] - tx) / zoom, (p[1] - ty) / zoom];
      if (drawing.kind === 'pen' || drawing.kind === 'highlight') { if (dist(pt, drawing.points[drawing.points.length - 1]) * zoom >= 2) drawing.points.push(pt); }
      else drawing.points[1] = pt;
      drawMarks();
    } else if (gesture?.kind === 'one') {
      if (!gesture.moved && dist(p, gesture.start) > 8) gesture.moved = true;
      if (gesture.moved) { tx += p[0] - gesture.last[0]; ty += p[1] - gesture.last[1]; gesture.last = p; place(); }
    } else if (gesture?.kind === 'two' && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = dist(a, b);
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      tx += mid[0] - gesture.mid[0]; ty += mid[1] - gesture.mid[1];
      zoomAt(d / gesture.d, mid[0], mid[1]);
      gesture.d = d; gesture.mid = mid;
    }
  });
  const end = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (gesture?.kind === 'draw' && drawing) {
      // Too small to be meant (a slip of the finger, under 6 screen pixels): nothing is kept.
      const b = drawing.points;
      const span = Math.max(...b.map((q) => dist(q, b[0]))) * zoom;
      if (span >= 6 && e.type === 'pointerup') finish(); else { drawing = null; drawMarks(); }
    } else if (gesture?.kind === 'one' && !gesture.moved && e.type === 'pointerup') {
      const [x, y] = gesture.start;
      tap([(x - tx) / zoom, (y - ty) / zoom], [x, y]);
    }
    gesture = pointers.size === 0 ? null : { kind: 'rest' };
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('wheel', (e) => { e.preventDefault(); const [x, y] = local(e); zoomAt(Math.exp(-e.deltaY * 0.0015), x, y); }, { passive: false });
  function onKey(e) {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) { if (e.key === 'Escape' && askPanel) toggleAsk(); else if (e.key === 'Escape' && find && e.target === find.box) toggleFind(); return; }
    if (e.key === 'Escape' && symbol) { symbol = null; drawMarks(); showInfo(); return; }
    if (e.key === 'Escape' && find) { toggleFind(); return; }
    if (e.key === 'Escape' && askPanel) { toggleAsk(); return; }
      if (e.key === 'Escape') { if (shell.querySelector('.pv-menu')) shell.querySelector('.pv-menu').remove(); else if (drawing || calib || typing) { drawing = null; calib = null; typing = null; done.hidden = true; drawMarks(); showInfo(); } else close(); }
    else if (e.key === 'PageDown') go(pageNo + 1);
    else if (e.key === 'PageUp') go(pageNo - 1);
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selected >= 0) { here().marks.splice(selected, 1); selected = -1; drawMarks(); changed(); showInfo(); }
    else if (e.key === '+' || e.key === '=') zoomBy(1.25);
    else if (e.key === '-') zoomBy(0.8);
  }
  document.addEventListener('keydown', onKey);
  window.addEventListener('resize', () => { if (page && document.body.contains(shell)) fit(); });

  // --- Open -----------------------------------------------------------------------------------------------------------
  try {
    const [fileRes, sheetsRes] = await Promise.all([request('GET', `/api/files/${fileId}/file`), request('GET', `/api/files/${fileId}/sheets`)]);
    if (!fileRes.ok) throw new Error('The file could not be opened.');
    if (sheetsRes.ok) for (const sh of await sheetsRes.json()) sheets.set(sh.page, { pointsPerFoot: sh.pointsPerFoot, scaleLabel: sh.scaleLabel, marks: sh.marks });
    const pdfjs = await import('/vendor/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';
    // isEvalSupported off: the app's security policy allows no generated code.
    doc = await pdfjs.getDocument({ data: new Uint8Array(await fileRes.arrayBuffer()), isEvalSupported: false }).promise;
    status.textContent = canSave ? 'Saved' : 'View only';
    await go(1);
  } catch (err) {
    status.textContent = '';
    info.replaceChildren(h('span', { role: 'alert' }, err.message || 'The file could not be opened.'));
  }
  return { close };
}
