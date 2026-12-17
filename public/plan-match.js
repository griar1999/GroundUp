// public/plan-match.js
// The arithmetic behind two plan viewer tools (public/plan-viewer.js), kept apart so it can be tested without a
// browser (tests/plan-match.test.mjs). Nothing here touches the page, the server or the database.
//
//   * Find text (owner, 2026-12-17): textHits() finds typed words in a sheet's PDF text and gives each hit's box on
//     the sheet in page points, the same units the viewer stores marks in. A scanned set has no text, so it finds none.
//   * Find a symbol (owner, 2026-12-17: "find ... shapes", e.g. every outlet shown in the key): findSymbol() looks for
//     a small picture (a stamp cut from the key sheet) on a picture of a sheet, at the four right-angle turns, because
//     the same symbol is drawn turned to follow the walls. It uses normalised cross-correlation: each window of the
//     sheet the size of the symbol is compared with the symbol after both have their average brightness taken away,
//     so a match does not depend on how dark the print is. Score 1 is a perfect match.
//
// Speed: a sheet picture is a few million pixels, too many to compare at every spot on a tablet. So the search runs
// first on half-size pictures, keeps the likely spots, and only checks those at full size. Windows of blank paper
// (almost no change in brightness) are skipped at once; most of a plan sheet is blank, so this is the big saving.
// The search pauses every few rows (yield) so the page stays responsive and can show progress.

/** Multiplies two PDF transform matrices [a, b, c, d, e, f] (the same as pdf.js Util.transform). */
export function transform(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/**
 * Where typed words appear in a sheet's text. `items` are pdf.js text items ({ str, transform, width }); `vpTransform`
 * is the sheet's viewport transform at scale 1. Returns [{ box: [x0, y0, x1, y1], text }] in page points, in reading
 * order of the PDF. Case and runs of spaces are ignored. A hit inside a longer piece of text gets the part of that
 * piece's box its letters take up (letters are taken as equally wide, close enough to show where it is).
 */
export function textHits(items, vpTransform, query) {
  const q = String(query ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!q) return [];
  const out = [];
  for (const item of items) {
    const str = String(item?.str ?? '');
    const low = str.replace(/\s/g, ' ').toLowerCase();
    if (!low.includes(q) || !item.transform) continue;
    const m = transform(vpTransform, item.transform);
    const along = Math.hypot(m[0], m[1]) || 1;
    const up = Math.hypot(m[2], m[3]) || 1;
    const u = [m[0] / along, m[1] / along];
    // pdf.js text space has y going up; the viewport turns it so "up" from the baseline is (-c, -d) on screen.
    const v = [-m[2] / up, -m[3] / up];
    const width = Number(item.width) > 0 ? Number(item.width) : up * str.length * 0.5;
    for (let at = low.indexOf(q); at >= 0; at = low.indexOf(q, at + q.length)) {
      const a = (at / str.length) * width;
      const b = ((at + q.length) / str.length) * width;
      const pts = [[a, 0], [b, 0], [b, up], [a, up]].map(([s, t]) => [m[4] + u[0] * s - v[0] * t, m[5] + u[1] * s - v[1] * t]);
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      out.push({ box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], text: str.slice(at, at + q.length) });
    }
  }
  return out;
}

/** A picture's pixels (RGBA, as canvas ImageData gives them) as ink amounts 0 (white paper) to 1 (black). */
export function inkOf(rgba, width, height) {
  const out = new Float32Array(width * height);
  for (let i = 0; i < out.length; i += 1) {
    const a = rgba[i * 4 + 3] / 255;
    // A transparent pixel is paper: pdf.js leaves unpainted parts of a canvas transparent.
    const lum = (0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]) / 255;
    out[i] = (1 - lum) * a;
  }
  return out;
}

/** The picture at half size, each pixel the average of a 2 x 2 block. */
export function half(g, w, h) {
  const hw = Math.floor(w / 2);
  const hh = Math.floor(h / 2);
  const out = new Float32Array(hw * hh);
  for (let y = 0; y < hh; y += 1) {
    for (let x = 0; x < hw; x += 1) {
      const i = 2 * y * w + 2 * x;
      out[y * hw + x] = (g[i] + g[i + 1] + g[i + w] + g[i + w + 1]) / 4;
    }
  }
  return { g: out, w: hw, h: hh };
}

/** The picture turned a quarter turn clockwise. */
export function turn(g, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) out[x * h + (h - 1 - y)] = g[y * w + x];
  return { g: out, w: h, h: w };
}

// Sums of the picture and of its squares over every rectangle from the top left, so the average and spread of any
// window are found in four look-ups instead of adding up every pixel.
function sums(g, w, h) {
  const W1 = w + 1;
  const s1 = new Float64Array(W1 * (h + 1));
  const s2 = new Float64Array(W1 * (h + 1));
  for (let y = 0; y < h; y += 1) {
    let r1 = 0;
    let r2 = 0;
    for (let x = 0; x < w; x += 1) {
      const v = g[y * w + x];
      r1 += v; r2 += v * v;
      s1[(y + 1) * W1 + x + 1] = s1[y * W1 + x + 1] + r1;
      s2[(y + 1) * W1 + x + 1] = s2[y * W1 + x + 1] + r2;
    }
  }
  return { s1, s2, W1 };
}

// The symbol with its average taken away, and its spread; null for a blank symbol (nothing to look for).
function prepare(t) {
  const n = t.w * t.h;
  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += t.g[i];
  mean /= n;
  const z = new Float32Array(n);
  let norm = 0;
  for (let i = 0; i < n; i += 1) { z[i] = t.g[i] - mean; norm += z[i] * z[i]; }
  return norm < 1e-6 ? null : { ...t, z, norm: Math.sqrt(norm), spread: norm / n };
}

const pause = () => new Promise((ok) => setTimeout(ok, 0));

// Every window scoring at least `thr` (or only those around `near` spots, when given), as { x, y, score }.
async function scan(sheet, sum, t, thr, near = null) {
  const { g, w } = sheet;
  const { s1, s2, W1 } = sum;
  const n = t.w * t.h;
  const out = [];
  const one = (x, y) => {
    const a = y * W1 + x; const b = a + t.w; const c = (y + t.h) * W1 + x; const d = c + t.w;
    const total = s1[d] - s1[b] - s1[c] + s1[a];
    const spread = (s2[d] - s2[b] - s2[c] + s2[a]) / n - (total / n) ** 2;
    // Blank paper, or a window far lighter or darker in detail than the symbol, cannot be it.
    if (spread < t.spread * 0.3 || spread > t.spread * 3.3) return;
    let dot = 0;
    for (let j = 0; j < t.h; j += 1) {
      const row = (y + j) * w + x;
      const trow = j * t.w;
      for (let i = 0; i < t.w; i += 1) dot += g[row + i] * t.z[trow + i];
    }
    const score = dot / (Math.sqrt(spread * n) * t.norm);
    if (score >= thr) out.push({ x, y, score });
  };
  if (near) {
    for (const p of near) {
      for (let y = Math.max(0, p.y - 3); y <= Math.min(sheet.h - t.h, p.y + 3); y += 1) {
        for (let x = Math.max(0, p.x - 3); x <= Math.min(w - t.w, p.x + 3); x += 1) one(x, y);
      }
    }
    return out;
  }
  for (let y = 0; y <= sheet.h - t.h; y += 1) {
    for (let x = 0; x <= w - t.w; x += 1) one(x, y);
    if (y % 48 === 47) await pause();
  }
  return out;
}

// Keeps the best of any hits closer together than `gap` pixels (the same symbol found at neighbouring spots).
function best(hits, gap) {
  const kept = [];
  for (const hit of [...hits].sort((a, b) => b.score - a.score)) {
    const cx = hit.x + hit.w / 2; const cy = hit.y + hit.h / 2;
    if (kept.every((k) => Math.hypot(k.x + k.w / 2 - cx, k.y + k.h / 2 - cy) >= gap)) kept.push(hit);
  }
  return kept;
}

/**
 * Every place the symbol `symbol` ({ g, w, h }, ink amounts) appears on `sheet` (the same, the same pixels per point),
 * turned any of the four right-angle ways. Returns [{ x, y, w, h, score }] in the sheet picture's pixels, best first.
 * `threshold` is the lowest score kept: 0.7 finds clear copies; lower finds more, with more wrong ones.
 */
export async function findSymbol(sheet, symbol, { threshold = 0.7 } = {}) {
  const turns = [symbol];
  for (let k = 1; k < 4; k += 1) turns.push(turn(turns[k - 1].g, turns[k - 1].w, turns[k - 1].h));
  const full = sums(sheet.g, sheet.w, sheet.h);
  // Too small to halve (under 6 pixels a side once halved): searched at full size only.
  const coarse = Math.min(symbol.w, symbol.h) >= 12;
  const small = coarse ? half(sheet.g, sheet.w, sheet.h) : null;
  const smallSum = coarse ? sums(small.g, small.w, small.h) : null;
  const hits = [];
  // A square symbol turned a half turn may be the same picture; turning is still cheap enough to always do all four.
  for (const t of turns) {
    const big = prepare(t);
    if (!big) continue;
    let found;
    if (coarse) {
      const ts = prepare(half(t.g, t.w, t.h));
      if (!ts) continue;
      const rough = best((await scan(small, smallSum, ts, threshold - 0.15)).map((p) => ({ ...p, w: ts.w, h: ts.h })), Math.max(ts.w, ts.h) / 2);
      found = await scan(sheet, full, big, threshold, rough.map((p) => ({ x: p.x * 2, y: p.y * 2 })));
    } else found = await scan(sheet, full, big, threshold);
    for (const f of found) hits.push({ ...f, w: big.w, h: big.h });
  }
  return best(hits, Math.max(symbol.w, symbol.h) * 0.6);
}
