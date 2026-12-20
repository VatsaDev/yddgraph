"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
global.window = global;
require("../routes.js");
require("../paths.js");
const { pieces, disjoint, intersectsBox, audit } = LGFPaths;
const xy = (...coords) => coords.map(([x, y]) => ({ x, y }));

test("The drawn path consists of contiguous straight, rounded and cubic pieces", () => {
  const points = xy([0, 0], [10, 0], [10, 10], [20, 10]);
  const edge = { style: { roundness: true } };
  assert.deepEqual(pieces(edge, points, false, { index: 1, amount: .25 }), [
    xy([0, 0], [7.5, 0]), xy([7.5, 0], [10, 0], [10, 2.5]), xy([10, 2.5], [10, 10]), xy([10, 10], [20, 10]),
  ]);
  assert.deepEqual(pieces(edge, points, false).map(p => p.length), [2, 3, 2, 3, 2]);
  assert.deepEqual(pieces({ ...edge, source: { elbowed: true } }, points, false), pieces(edge, points, false, 0));
  const next = xy([20, 10], [30, 10], [30, 20], [40, 20]);
  assert.deepEqual(pieces(edge, points.concat(next.slice(1)), true), [points, next]);
});

test("Closed line segments include crossings, shared ends, collinear overlaps and points", () => {
  const line = xy([0, 0], [10, 10]);
  for (const other of [xy([0, 10], [10, 0]), xy([10, 10], [10, 20]), xy([8, 8], [3, 3]),
    xy([-10, -10], [1, 1]), xy([4, 4], [4, 4]), line]) {
    assert.equal(disjoint(line, other), false);
    assert.equal(disjoint(other, line), false);
  }
  assert.ok(disjoint(line, xy([0, .001], [10, 10.001])));
  assert.ok(disjoint(line, xy([10.001, 10.001], [20, 20])));
});

test("Subdividing the full Bézier hull catches tangencies away from sampled points", () => {
  for (let i = 1; i < 29; i++) {
    const a = i * i, b = i * (i - 29), c = (29 - i) ** 2;
    const upper = xy([0, 3 * a], [2, a + 2 * b], [4, 2 * b + c], [6, 3 * c]);
    const lower = xy([0, -a], [3, -b], [6, -c]);
    assert.equal(disjoint(upper, lower), false);
    assert.equal(disjoint(upper, xy([0, 0], [6, 0])), false);
    assert.equal(disjoint(upper, lower.map(p => ({ ...p, y: p.y - .00001 }))), true);
  }
});

test("Curve crossings and cubic reversals remain conflicts", () => {
  const a = xy([0, 0], [2, 5], [4, -5], [6, 0]);
  assert.equal(disjoint(a, xy([0, 1], [2, -4], [4, 4], [6, -1])), false);
  assert.equal(disjoint(a, a.slice().reverse()), false);
  assert.ok(disjoint(a, a.map(p => ({ x: p.x, y: p.y + .001 }))));
});

test("Clearance is measured in world coordinates, including diagonal and corner contact", () => {
  const a = xy([0, 0], [4, -3]), b = xy([3, 4], [7, 1]);
  assert.equal(disjoint(a, b, 5), false);
  assert.ok(disjoint(a, b, 4.99));
  const box = { left: 3, top: 4, right: 7, bottom: 9 };
  assert.ok(intersectsBox(xy([-1, -1], [0, 0]), box, 5));
  assert.equal(intersectsBox(xy([-1, -1], [0, 0]), box, 4.99), false);
  const curve = xy([0, 1], [3, -2], [6, 4]);
  const touching = { left: 1, top: -1, right: 3, bottom: 0 };
  assert.ok(intersectsBox(curve, touching));
  assert.equal(intersectsBox(curve, { ...touching, bottom: -.001 }), false);
});

test("The sweep reports each conflicting pair once, including boxes and shared endpoints", () => {
  const paths = [
    { id: "a", pieces: pieces({}, xy([0, 0], [2, 2], [4, 0]), false) },
    { id: "b", pieces: [xy([-1, 1], [5, 1])] },
    { id: "c", pieces: [xy([5, 1], [8, 1])] },
    { id: "d", pieces: [xy([9, 1], [10, 1])] },
  ];
  const boxes = [{ id: "left", left: -2, top: 0, right: 0, bottom: 0 },
    { id: "right", left: 4, right: 5, top: 0, bottom: .5 }];
  assert.deepEqual(new Set(audit(paths, boxes)), new Set([
    { edge: "a", box: "left" }, { edge: "a", other: "b" }, { edge: "a", box: "right" }, { edge: "b", other: "c" },
  ]));
  assert.ok(audit(paths, [], 1).some(pair => pair.edge === "c" && pair.other === "d"));
});

test("Malformed paths cannot be certified", () => {
  assert.throws(() => pieces({}, xy([0, 0], [1, 1]), true));
  assert.throws(() => audit([{ id: "a", pieces: [] }]));
  assert.throws(() => audit([{ id: "a", pieces: [xy([0, 0], [NaN, 1])] }]));
  assert.throws(() => audit([], [], -1));
});
