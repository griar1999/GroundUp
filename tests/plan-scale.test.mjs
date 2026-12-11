// The plan viewer's printed-scale reader (scalesInText in public/plan-viewer.js): architectural and engineering
// scales from a sheet's text, most common first, in PDF points per real foot (72 points = 1 paper inch).

import test from 'node:test';
import assert from 'node:assert/strict';
import { scalesInText } from '../public/plan-viewer.js';

test('printed scales are read from the sheet text, the most common first', () => {
  const text = `FLOOR PLAN SCALE: 1/4" = 1'-0" DEMOLITION PLAN SCALE: 1/4"=1'-0" INTERIOR WALL ELEVATION SCALE: 3/8" = 1'-0" SITE 1" = 20' DETAIL 1 1/2" = 1'-0"`;
  const found = scalesInText(text);
  assert.deepEqual(found.map((f) => [f.label, f.count]), [[`1/4" = 1'-0"`, 2], [`3/8" = 1'-0"`, 1], [`1" = 20'`, 1], [`1 1/2" = 1'-0"`, 1]]);
  assert.equal(found[0].pointsPerFoot, 18);
  assert.equal(found[1].pointsPerFoot, 27);
  assert.equal(found[2].pointsPerFoot, 3.6);
  assert.equal(found[3].pointsPerFoot, 108);
  assert.deepEqual(scalesInText('SCALE: N.T.S.  12" x 6" TILE'), [], 'no scale, and a size is not a scale');
  assert.equal(scalesInText('SCALE: 1/8” = 1’-0”')[0].pointsPerFoot, 9, 'curly quotes');
});
