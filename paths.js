(function () {
  "use strict";

  const MAX_DEPTH = 32;
  const MAX_PAIRS = 2048;

  function pieces(edge, points, curve, rounded) {
    if (!Array.isArray(points) || points.length < 2 || (curve && (points.length - 1) % 3)) {
      throw new TypeError("Invalid path coordinates");
    }
    const result = [];
    if (curve) {
      for (let i = 0; i < points.length - 1; i += 3) result.push(points.slice(i, i + 4));
      return result;
    }
    const corner = rounded ?? (edge.style?.roundness && !edge.source?.elbowed ? .14 : 0);
    let head = points[0];
    for (let i = 1; i < points.length - 1; i++) {
      const amount = corner && window.LGFRoutes.cornerAmount(corner, i);
      if (amount) {
        const arc = window.LGFRoutes.roundedCorner(points[i - 1], points[i], points[i + 1], amount);
        result.push([head, arc[0]], arc);
        head = arc[2];
      } else {
        result.push([head, points[i]]);
        head = points[i];
      }
    }
    result.push([head, points.at(-1)]);
    return result;
  }

  function hull(points, box = false) {
    if (!Array.isArray(points) || points.length < 2 || points.length > 4) throw new TypeError("Invalid Bézier degree");
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const { x, y } of points) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new TypeError("Nonfinite path coordinates");
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    const span = box || points.length === 2 ? 0 : Math.max(right - left, bottom - top);
    return { points, left, top, right, bottom, span, box };
  }

  function rectangle({ left, top, right, bottom }) {
    if (left > right || top > bottom) throw new TypeError("Invalid box dimensions");
    return hull([{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }], true);
  }

  function midpoint(a, b) {
    return { x: a.x * .5 + b.x * .5, y: a.y * .5 + b.y * .5 };
  }

  function bisect({ points: [p, q, r, s] }) {
    const a = midpoint(p, q), b = midpoint(q, r), m = midpoint(a, b);
    if (!s) return [hull([p, a, m]), hull([m, b, r])];
    const c = midpoint(r, s), n = midpoint(b, c), middle = midpoint(m, n);
    return [hull([p, a, m, middle]), hull([middle, n, c, s])];
  }

  function separated(a, b, x, y, gap) {
    if (!x || !y) return false;
    const scale = Math.max(Math.abs(x), Math.abs(y));
    x /= scale;
    y /= scale;
    let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
    for (const p of a) {
      const projection = x * p.x + y * p.y;
      minA = Math.min(minA, projection);
      maxA = Math.max(maxA, projection);
    }
    for (const p of b) {
      const projection = x * p.x + y * p.y;
      minB = Math.min(minB, projection);
      maxB = Math.max(maxB, projection);
    }
    const distance = Math.max(minA - maxB, minB - maxA);
    return distance > gap && distance > gap * Math.sqrt(x * x + y * y);
  }

  function separatedByNormal(a, b, gap) {
    if (a.box) return false;
    const p = a.points;
    for (let i = 0; i < p.length; i++) {
      const next = p[(i + 1) % p.length];
      if (separated(p, b.points, p[i].y - next.y, next.x - p[i].x, gap)) return true;
      if (p.length === 2) break;
    }
    return false;
  }

  function validateGap(value) {
    if (!Number.isFinite(value) || value < 0) throw new TypeError("Invalid path clearance");
  }

  function prove(a, b, clearance) {
    if (a.left > b.right + clearance || b.left > a.right + clearance ||
        a.top > b.bottom + clearance || b.top > a.bottom + clearance) return true;
    const scale = Math.max(1, clearance, -a.left, a.right, -a.top, a.bottom, -b.left, b.right, -b.top, b.bottom);
    if (scale > Number.MAX_VALUE / 8) return false;
    const roundoff = scale * Number.EPSILON * 1024;
    const gap = clearance + roundoff;
    let remaining = MAX_PAIRS;
    function visit(u, v, depthU, depthV) {
      if (u.left > v.right + gap || v.left > u.right + gap ||
          u.top > v.bottom + gap || v.top > u.bottom + gap) return true;
      if (--remaining < 0) return false;
      if (separatedByNormal(u, v, gap) || separatedByNormal(v, u, gap)) return true;
      if (clearance > 0) {
        let minimum = Infinity, axisX, axisY;
        for (let i = 0; i < u.points.length; i++) for (let j = 0; j < v.points.length; j++) {
          const x = u.points[i].x - v.points[j].x, y = u.points[i].y - v.points[j].y;
          const distance = x * x + y * y;
          if (distance <= gap * gap && (u.box || !i || i === u.points.length - 1) &&
              (v.box || !j || j === v.points.length - 1)) return false;
          if (distance < minimum) {
            minimum = distance;
            axisX = x;
            axisY = y;
          }
        }
        if (separated(u.points, v.points, axisX, axisY, gap)) return true;
      }
      if (v.span > u.span) {
        [u, v] = [v, u];
        [depthU, depthV] = [depthV, depthU];
      }
      if (depthU === MAX_DEPTH || u.span <= roundoff) return false;
      const [left, right] = bisect(u);
      return visit(left, v, depthU + 1, depthV) && visit(right, v, depthU + 1, depthV);
    }
    return visit(a, b, 0, 0);
  }

  function disjoint(pieceA, pieceB, clearance = 0) {
    validateGap(clearance);
    return prove(hull(pieceA), hull(pieceB), clearance);
  }

  function intersectsBox(piece, rect, clearance = 0) {
    validateGap(clearance);
    return !prove(hull(piece), rectangle(rect), clearance);
  }

  function audit(paths, boxes = [], clearance = 0) {
    validateGap(clearance);
    const events = [];
    paths.forEach(({ pieces }, index) => {
      if (!pieces?.length) throw new TypeError("Empty edge path");
      for (const piece of pieces) events.push({ ...hull(piece), index });
    });
    boxes.forEach((box, index) => events.push({ ...rectangle(box), index: paths.length + index }));
    events.sort((a, b) => a.left - b.left);
    const active = [], conflicts = [], seen = new Set();
    for (const current of events) {
      let count = 0;
      for (const prior of active) {
        if (prior.right + clearance < current.left) continue;
        active[count++] = prior;
        if (prior.bottom + clearance < current.top || current.bottom + clearance < prior.top ||
            prior.index === current.index || (prior.box && current.box)) continue;
        const i = Math.min(prior.index, current.index), j = Math.max(prior.index, current.index);
        const pair = i + ":" + j;
        if (seen.has(pair) || prove(prior, current, clearance)) continue;
        seen.add(pair);
        const edge = paths[i].id;
        conflicts.push(j < paths.length ? { edge, other: paths[j].id } : { edge, box: boxes[j - paths.length].id });
      }
      active.length = count;
      active.push(current);
    }
    return conflicts;
  }

  window.LGFPaths = { pieces, disjoint, intersectsBox, audit };
}());
