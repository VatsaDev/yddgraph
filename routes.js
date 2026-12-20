(() => {
  'use strict';

  const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const center = box => ({ x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 });
  const pad = (r, d) => ({ left: r.left - d, right: r.right + d, top: r.top - d, bottom: r.bottom + d });
  const overlaps = (a, b) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
  const ignored = new Set(['frame', 'magicframe', 'line', 'arrow', 'freedraw']);
  const locked = edge => edge.locked ?? edge.source?.locked;
  const limit = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function bounds(points) {
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const p of points) {
      left = Math.min(left, p.x); top = Math.min(top, p.y);
      right = Math.max(right, p.x); bottom = Math.max(bottom, p.y);
    }
    return { left, right, top, bottom };
  }

  function roundedCorner(before, corner, after, amount) {
    const incoming = dist(before, corner), outgoing = dist(after, corner);
    const radius = Math.min(incoming, outgoing) * amount;
    return [mix(corner, before, incoming ? radius / incoming : 0), corner,
      mix(corner, after, outgoing ? radius / outgoing : 0)];
  }

  function cornerAmount(rounding, index) {
    if (typeof rounding === 'object') return rounding.index === index ? rounding.amount : 0;
    return rounding;
  }

  function options(point, box, toward) {
    if (!box) return [point];
    const r = pad(box, 10);
    const all = [point];
    const add = p => {
      if (all.every(q => dist(p, q) > 4)) all.push(p);
    };
    for (const x of [r.left, r.right]) {
      for (const y of [box.center.y, limit(toward.y, r.top + 6, r.bottom - 6), r.top + 7, r.bottom - 7]) add({ x, y });
    }
    for (const y of [r.top, r.bottom]) {
      for (const x of [box.center.x, limit(toward.x, r.left + 7, r.right - 7),
        r.left + 10, r.right - 10, r.left + (r.right - r.left) * .25, r.right - (r.right - r.left) * .25]) add({ x, y });
    }
    const score = p => dist(p, point) * .75 + dist(p, toward);
    return all.sort((a,b) => score(a) - score(b));
  }

  function terminals(edges, byId) {
    const ends = new Map(), groups = new Map();
    for (const edge of edges) {
      const source = byId.get(edge.from), target = byId.get(edge.to);
      const first = source?.center || edge.points?.[0] || edge.freeFrom;
      const last = target?.center || edge.points?.at(-1) || edge.freeTo;
      if (!first || !last) continue;
      const waypoints = edge.points?.slice(1, -1) || edge.waypoints || [];
      const record = { edge, first, last, waypoints, length: dist(first, last) };
      ends.set(edge.id, record);
      for (const [box, key, toward] of [[source, 'first', waypoints[0] || last], [target, 'last', waypoints.at(-1) || first]]) {
        if (!box) continue;
        if (!groups.has(box)) groups.set(box, []);
        let dx = toward.x - box.center.x, dy = toward.y - box.center.y;
        if (!dx && !dy) dx = key === 'first' ? 1 : -1;
        groups.get(box).push({ dx, dy, record, key, opposite: key === 'first' ? target : source, bearing: Math.atan2(dy, dx) });
      }
    }
    for (const [box, items] of groups) {
      const r = pad(box, 10);
      const w = r.right - r.left, h = r.bottom - r.top, total = (w + h) * 2;
      for (const item of items) {
        let { dx, dy } = item;
        const other = item.opposite;
        if (other && items.length > 2) {
          const x = dx > 0 ? other.left : other.right;
          if (Math.abs(x - box.center.x) > w / 2 && items.some(peer => peer !== item && peer.opposite &&
              Math.abs((dx > 0 ? peer.opposite.left : peer.opposite.right) - x) < 20)) {
            dx = x - box.center.x; dy = other.center.y - box.center.y;
          }
        }
        const horizontal = items.length === 1 && Math.abs(dx) > w / 2 + 20 ?
          Math.abs(dx) >= Math.abs(dy) * .35 : Math.abs(dx) * h > Math.abs(dy) * w;
        const t = horizontal ? w / 2 / Math.abs(dx) : h / 2 / Math.abs(dy);
        const x = items.length === 1 ? w / 2 : w / 2 + dx * t, y = items.length === 1 ? h / 2 : h / 2 + dy * t;
        item.p = horizontal ? dx > 0 ? w + y : total - y : dy > 0 ? w + h + w - x : x;
      }
      items.sort((a, b) => a.p - b.p || a.bearing - b.bearing);
      const spacing = Math.min(14, total / items.length * .68);
      for (let i = 0; i < 40; i++) {
        let clear = true;
        for (let j = 0; j < items.length; j++) {
          const a = items[j], b = items[(j + 1) % items.length];
          const missing = spacing - (b.p - a.p + (j === items.length - 1 ? total : 0));
          if (missing <= .001) continue;
          clear = false;
          a.p -= missing / 2; b.p += missing / 2;
        }
        if (clear) break;
      }
      for (const { p, record, key } of items) {
        const d = (p + total) % total;
        record[key] = d < w ? { x: r.left + d, y: r.top } :
          d < w + h ? { x: r.right, y: r.top + d - w } :
          d < w * 2 + h ? { x: r.right + w + h - d, y: r.bottom } : { x: r.left, y: r.top + total - d };
      }
    }
    return ends;
  }

  const arrowSize = 8;
  function arrowOutline(kind) {
    if (typeof kind !== 'string' || !kind) return [];
    if (kind.startsWith('circle') || kind === 'dot') return [[-.88,-.45],[.02,-.45],[.02,.45],[-.88,.45],[-.88,-.45]];
    if (kind.startsWith('diamond')) return [[0,0],[-.6,-.36],[-1.2,0],[-.6,.36],[0,0]];
    if (kind === 'bar') return [[0,-.5],[0,.5]];
    if (kind.startsWith('crowfoot')) return [[0,-.5],[-.55,0],[0,.5]];
    const outline = [[-1,-.4],[0,0],[-1,.4]];
    if (kind.startsWith('triangle')) outline.push(outline[0]);
    return outline;
  }

  function markers(edge, points) {
    const pieces = [];
    const end = edge.style || edge.source ? edge.style?.endArrowhead : 'arrow';
    for (const [kind, tip, other] of [[edge.style?.startArrowhead, points[0], points[1]], [end, points.at(-1), points.at(-2)]]) {
      if (!kind) continue;
      const angle = Math.atan2(tip.y - other.y, tip.x - other.x);
      const dx = Math.cos(angle) * arrowSize, dy = Math.sin(angle) * arrowSize;
      let last;
      for (const [x,y] of arrowOutline(kind)) {
        const point = { x: tip.x + x*dx - y*dy, y: tip.y + x*dy + y*dx };
        if (last) pieces.push([last, point]);
        last = point;
      }
    }
    return pieces;
  }

  function routeGraph(edges, entries, priority = null) {
    const check = window.LGFPaths;
    const boxes = entries.filter(({ node }) => !ignored.has(node.kind))
      .map(({ node, bounds }) => ({ id: node.id, ...bounds, center: center(bounds), node }));
    const byId = new Map(boxes.map(box => [box.id, box]));
    const records = terminals(edges, byId);
    const index = window.LGFLayout.spatialIndex();
    const insert = item => index.add({ ...item, x: item.left, y: item.top, id: item });
    for (const box of boxes) insert(box);
    const near = (area, gap = 12) => index.overlaps({ ...area, x: area.left, y: area.top }, { x: gap, y: gap });
    const paths = new Map();
    const wireGap = 3.4;
    const boxGap = 6;
    function clear(piece, obstacles, gap, head = false) {
      const area = pad(bounds(piece), Math.max(gap, boxGap));
      for (const o of obstacles) {
        if (!overlaps(area, o)) continue;
        if (o.piece ? !check.disjoint(piece, o.piece, head || o.head ? 1.8 : gap) : check.intersectsBox(piece, o, head ? 2 : boxGap)) return false;
      }
      return true;
    }
    function solve(record) {
      const { edge, first: a, last: b, waypoints } = record;
      const make = (points, rounded = 0, curve = false) => ({
        id: edge.id, edge, points, rounded, curve, pieces: check.pieces(edge, points, curve, rounded),
        bounds: bounds(points), from: byId.get(edge.from)?.node, to: byId.get(edge.to)?.node,
        rerouted: !curve && points.length > 2 && points[1] !== waypoints[0],
      });
      const source = byId.get(edge.from), target = byId.get(edge.to);
      const local = near(bounds([a, ...waypoints, b, ...[source,target].filter(Boolean).flatMap(box =>
        [{x:box.left,y:box.top},{x:box.right,y:box.bottom}])]), 24);
      const preferred = make([a, ...waypoints, b], edge.source?.elbowed ? 0 : .42);
      const headsClear = (points, obstacles) => markers(edge, points).every(piece => clear(piece, obstacles, 2, true));
      const valid = (path, obstacles, gap) => path.pieces.every(piece => clear(piece, obstacles, gap)) && headsClear(path.points, obstacles);
      if (valid(preferred, local, wireGap) || locked(edge)) return preferred;
      if (waypoints.length && clear([a, b], local, wireGap) && headsClear([a,b], local)) return make([a, b]);
      const starts = options(a, source, b), ends = options(b, target, a);
      const variants = [];
      for (const p of starts) for (const q of ends) {
        if (p === a && q === b) continue;
        variants.push({p,q,cost:dist(p,a)+dist(q,b)+dist(p,q)*.3});
      }
      variants.sort((u,v) => u.cost-v.cost);
      for (const {p,q} of variants) {
        if (clear([p,q], local, wireGap) && headsClear([p,q], local)) return make([p,q]);
      }
      const distance = dist(a, b);
      const dx = (a.y - b.y) / (distance || 1), dy = (b.x - a.x) / (distance || 1);
      for (const offset of [16, 36, 68, 120, 190, 320]) {
        if (offset > distance * .6) break;
        for (const sign of [1, -1]) {
          const shift = t => ({ x: a.x + (b.x - a.x) * t + dx * offset * sign,
            y: a.y + (b.y - a.y) * t + dy * offset * sign });
          const path = make([a, shift(.3), shift(.7), b], 0, true);
          if (valid(path, near(path.bounds), wireGap)) return path;
        }
      }

      function detour(margin, gap) {
        const area = pad(bounds([...starts,...ends]), margin);
        const obstacles = near(area);
        const vertices = [...starts, ...ends];
        for (const rect of obstacles) {
          if (rect.piece) continue;
          const r = pad(rect, gap < 3 ? 6.4 : 13);
          for (const x of [r.left, r.right]) for (const y of [r.top, r.bottom]) {
            if (x >= area.left && x <= area.right && y >= area.top && y <= area.bottom) vertices.push({ x, y });
          }
        }
        const costs = new Float64Array(vertices.length).fill(Infinity);
        const parents = new Int32Array(vertices.length).fill(-1);
        const used = new Uint8Array(vertices.length);
        const goal = i => i >= starts.length && i < starts.length + ends.length;
        const remaining = vertices.map((p,i) => goal(i) ? 0 : dist(b,p) * .96);
        starts.forEach((p,i) => { costs[i] = dist(p,a); });
        for (let iteration = 0; iteration < Math.min(240, vertices.length); iteration++) {
          let here = -1, best = Infinity;
          for (let i = 0; i < vertices.length; i++) {
            if (used[i] || costs[i] + remaining[i] >= best) continue;
            best = costs[i] + remaining[i]; here = i;
          }
          if (here < 0) break;
          if (goal(here)) {
            const points = [];
            for (let i = here; i >= 0; i = parents[i]) points.unshift(vertices[i]);
            for (const radius of [.45, .26, .12, .045, 0]) {
              const path = make(points, radius);
              if (valid(path, obstacles, gap)) return path;
            }
            used[here] = 1;
            continue;
          }
          used[here] = 1;
          const p = vertices[here];
          for (let i = starts.length; i < vertices.length; i++) {
            if (used[i]) continue;
            const q = vertices[i], cost = costs[here] + dist(p, q) + (goal(i) ? dist(q,b) : 22);
            if (cost >= costs[i]) continue;
            if (!clear([p, q], obstacles, gap)) continue;
            costs[i] = cost; parents[i] = here;
          }
        }
      }
      return detour(180, wireGap) || detour(560, wireGap) || detour(1100, 2) || preferred;
    }
    const ordered = [...records.values()].sort((a, b) => Number(!!locked(b.edge)) - Number(!!locked(a.edge)) ||
      Number(!!priority?.has(b.edge.id)) - Number(!!priority?.has(a.edge.id)) || a.length - b.length);
    for (const record of ordered) {
      const path = solve(record);
      paths.set(record.edge.id, path);
      for (const piece of path.pieces) insert({ ...bounds(piece), piece });
      for (const piece of markers(record.edge, path.points)) insert({ ...bounds(piece), piece, head: true });
    }
    const routes = edges.map(e => paths.get(e.id)).filter(Boolean);
    const certified = routes.map(({ id, edge, points, pieces }) => ({ id, pieces: [...pieces, ...markers(edge, points)] }));
    const conflicts = check.audit(certified, boxes, 1.6);
    if (conflicts.length && !priority) {
      const retry = routeGraph(edges, entries, new Set(conflicts.map(c => c.edge)));
      if (retry.conflicts.length < conflicts.length) return retry;
    }
    for (const edge of edges) if (!paths.has(edge.id)) conflicts.push({ edge: edge.id, invalid: true });
    const occupied = window.LGFLayout.spatialIndex();
    for (const box of boxes) {
      const rect = { ...box, x: box.left, y: box.top };
      for (const other of occupied.overlaps(rect, { x: .01, y: .01 })) conflicts.push({ box: box.id, other: other.id });
      occupied.add(rect);
    }
    return { routes, conflicts };
  }

  window.LGFRoutes = { routeGraph, roundedCorner, cornerAmount, arrowSize, arrowOutline, markers };
})();
