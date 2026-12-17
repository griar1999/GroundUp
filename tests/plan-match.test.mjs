// The plan viewer's Find text and Find a symbol arithmetic (public/plan-match.js): where typed words sit on a sheet,
// and finding a small symbol on a sheet picture, turned or not, without counting blank paper or other shapes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { textHits, findSymbol, turn, half, inkOf } from '../public/plan-match.js';

test('text hits are boxed on the sheet in page points, top-down, and ignore case', () => {
  // A 792-point-tall sheet; pdf.js gives the viewport transform [1, 0, 0, -1, 0, 792] at scale 1.
  const vp = [1, 0, 0, -1, 0, 792];
  const items = [
    { str: 'BREAK ROOM 104', transform: [10, 0, 0, 10, 100, 700], width: 140 },
    { str: 'Office', transform: [10, 0, 0, 10, 300, 500], width: 60 },
    { str: 'break room', transform: [10, 0, 0, 10, 50, 50], width: 100 },
  ];
  const hits = textHits(items, vp, '  Break   room ');
  assert.equal(hits.length, 2);
  // "BREAK ROOM" is the first 10 of 14 letters: 100 wide from x 100; the baseline at y 92 (792 - 700), 10 tall.
  assert.deepEqual(hits[0].box.map(Math.round), [100, 82, 200, 92]);
  assert.equal(hits[0].text, 'BREAK ROOM');
  // A later part of a longer piece is boxed where its letters are.
  assert.deepEqual(textHits(items, vp, '104')[0].box.map(Math.round), [210, 82, 240, 92]);
  assert.equal(textHits(items, vp, 'kitchen').length, 0);
  assert.equal(textHits(items, vp, ' ').length, 0);
  // Text turned a quarter turn (running up the sheet) still gets a box around it.
  const up = textHits([{ str: 'NORTH', transform: [0, 10, -10, 0, 400, 400], width: 50 }], vp, 'north')[0].box;
  assert.ok(up[2] - up[0] < 15 && up[3] - up[1] > 45, `a tall thin box: ${up}`);
});

// A sheet picture: blank paper with shapes drawn in ink (1).
function sheet(w, h) { return { g: new Float32Array(w * h), w, h }; }
function draw(s, x, y, pattern) { pattern.forEach((row, j) => [...row].forEach((c, i) => { if (c === '#') s.g[(y + j) * s.w + x + i] = 1; })); }
// An outlet-like symbol 16 x 16: a circle-ish ring with two prongs on one side (not the same when turned).
const SYMBOL = [
  '................', '.....######.....', '...##......##...', '..#..........#..', '.#............#.', '.#...##.......#.',
  '#....##........#', '#....##........#', '#....##........#', '#....##........#', '.#............#.', '.#............#.',
  '..#..........#..', '...##......##...', '.....######.....', '................',
].map((r) => r.replace(/./g, (c) => c));
const LINES = ['################', ...Array(15).fill('#...............')];

test('a symbol is found where it is drawn, turned too, and nowhere else', async () => {
  const s = sheet(240, 160);
  draw(s, 20, 20, SYMBOL);
  draw(s, 180, 100, SYMBOL);
  const turned = turn(Float32Array.from(SYMBOL.join('').split('').map((c) => (c === '#' ? 1 : 0))), 16, 16);
  // The same symbol a quarter turn round, as on a wall running the other way.
  for (let y = 0; y < 16; y += 1) for (let x = 0; x < 16; x += 1) s.g[(110 + y) * 240 + 60 + x] = turned.g[y * 16 + x];
  draw(s, 120, 30, LINES); // a corner of a wall: not the symbol
  const symbol = { g: Float32Array.from(SYMBOL.join('').split('').map((c) => (c === '#' ? 1 : 0))), w: 16, h: 16 };
  const found = await findSymbol(s, symbol);
  const spots = found.map((f) => [f.x, f.y]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(spots, [[20, 20], [60, 110], [180, 100]], JSON.stringify(found));
  assert.ok(found.every((f) => f.score > 0.95));
  // Blank paper and a blank symbol find nothing.
  assert.deepEqual(await findSymbol(sheet(64, 64), symbol), []);
  assert.deepEqual(await findSymbol(s, { g: new Float32Array(256), w: 16, h: 16 }), []);
});

test('picture helpers: ink from RGBA, half size and quarter turns', () => {
  // White, black and transparent pixels.
  assert.deepEqual([...inkOf(Uint8ClampedArray.from([255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 0]), 3, 1)], [0, 1, 0]);
  const g = Float32Array.from([1, 1, 0, 0, 1, 1, 0, 0]);
  assert.deepEqual([...half(g, 4, 2).g], [1, 0]);
  const t = turn(Float32Array.from([1, 2, 3, 4, 5, 6]), 3, 2);
  assert.equal(t.w, 2); assert.equal(t.h, 3);
  assert.deepEqual([...t.g], [4, 1, 5, 2, 6, 3]);
});
