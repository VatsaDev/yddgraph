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

  function pointsInto(point, away, box) {
    if (!box) return true;
    const dx = point.x - away.x, dy = point.y - away.y;
    let first = 0, last = 32 / Math.hypot(dx, dy);
    for (const [offset, speed, lo, hi] of [[point.x, dx, box.left, box.right], [point.y, dy, box.top, box.bottom]]) {
      if (!speed) {
        if (offset < lo || offset > hi) return false;
        continue;
      }
      first = Math.max(first, ((speed > 0 ? lo : hi) - offset) / speed);
      last = Math.min(last, ((speed > 0 ? hi : lo) - offset) / speed);
    }
    return last >= first;
  }

  function facing(box, control, fallback) {
    if (!box) return fallback;
    const dx = control.x - box.center.x, dy = control.y - box.center.y;
    if (!dx && !dy) return fallback;
    const t = Math.min((box.right - box.left + 20) / (2 * Math.abs(dx)), (box.bottom - box.top + 20) / (2 * Math.abs(dy)));
    return mix(box.center, control, t);
  }

  function aimed(points, source, target) {
    return pointsInto(points[0], points[1], source) && pointsInto(points.at(-1), points.at(-2), target);
  }

  function sightLines(source, target) {
    if (!source || !target) return [];
    const anchors = box => {
      const mid = box.center;
      const x = (box.right - box.left) * .43, y = (box.bottom - box.top) * .4;
      return [mid, ...[x, -x].flatMap(dx => [0, y, -y].map(dy => ({ x: mid.x + dx, y: mid.y + dy }))),
        { x: mid.x, y: mid.y + y }, { x: mid.x, y: mid.y - y }];
    };
    const exit = (box, p, q) => {
      const dx = q.x - p.x, dy = q.y - p.y;
      const tx = dx ? ((dx < 0 ? box.left - 10 : box.right + 10) - p.x) / dx : Infinity;
      const ty = dy ? ((dy < 0 ? box.top - 10 : box.bottom + 10) - p.y) / dy : Infinity;
      return Math.min(tx, ty);
    };
    const lines = [], ends = anchors(target);
    for (const p of anchors(source)) for (const q of ends) {
      const t = exit(source, p, q), u = exit(target, q, p);
      if (t + u >= 1) continue;
      const line = [mix(p,q,t), mix(q,p,u)];
      if (dist(...line) > 12 && aimed(line, source, target)) lines.push(line);
    }
    return lines;
  }

  function options(point, box, toward, fine = false) {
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
      if (fine && y === (toward.y < box.center.y ? r.top : r.bottom)) {
        for (const t of [0, .065, .1, .375, .625, .9, .935, 1]) add({ x: r.left + (r.right - r.left) * t, y });
      }
    }
    const score = p => dist(p, point) * .75 + dist(p, toward);
    return all.sort((a,b) => score(a) - score(b));
  }

  function manualPath(edge) {
    if (locked(edge) || edge.waypoints?.length || edge.manualRoute || edge.source?.elbowed || edge.style?.elbowed) return true;
    if (!edge.points || edge.points.length < 3) return false;
    return !edge.from || !edge.to || edge.source?.type !== 'arrow' || edge.points.length !== edge.source.points?.length;
  }

  function bends(edge) {
    return edge.waypoints?.length ? edge.waypoints : edge.points?.slice(1, -1) || [];
  }

  function terminals(edges, byId) {
    const ends = new Map(), groups = new Map();
    for (const edge of edges) {
      const source = byId.get(edge.from), target = byId.get(edge.to);
      const first = source?.center || edge.points?.[0] || edge.freeFrom;
      const last = target?.center || edge.points?.at(-1) || edge.freeTo;
      if (!first || !last) continue;
      const manual = manualPath(edge);
      const hints = bends(edge);
      const waypoints = manual ? hints : [];
      const record = { edge, first, last, waypoints, manual, length: dist(first, last) };
      ends.set(edge.id, record);
      const tip = !manual && edge.kind === 'tree' && window.LGFRadial?.tip(target?.node);
      for (const [box, key, toward] of [[source, 'first', tip || hints[0] || last], [target, 'last', tip || hints.at(-1) || first]]) {
        if (!box) continue;
        if (!groups.has(box)) groups.set(box, []);
        let dx = toward.x - box.center.x, dy = toward.y - box.center.y;
        if (!dx && !dy) dx = key === 'first' ? 1 : -1;
        groups.get(box).push({ dx, dy, record, key, radial: !!tip, opposite: key === 'first' ? target : source, bearing: Math.atan2(dy, dx) });
      }
    }
    for (const [box, items] of groups) {
      const r = pad(box, 10);
      const w = r.right - r.left, h = r.bottom - r.top, total = (w + h) * 2;
      for (const item of items) {
        let { dx, dy } = item;
        const other = item.opposite;
        if (!item.radial && other && items.length > 2) {
          const x = dx > 0 ? other.left : other.right;
          if (Math.abs(x - box.center.x) > w / 2 && items.some(peer => peer !== item && peer.opposite &&
              Math.abs((dx > 0 ? peer.opposite.left : peer.opposite.right) - x) < 20)) {
            dx = x - box.center.x; dy = other.center.y - box.center.y;
          }
        }
        const middle = items.length === 1 && !item.radial;
        const horizontal = middle && Math.abs(dx) > w / 2 + 20 ?
          Math.abs(dx) >= Math.abs(dy) * .35 : Math.abs(dx) * h > Math.abs(dy) * w;
        const t = horizontal ? w / 2 / Math.abs(dx) : h / 2 / Math.abs(dy);
        const x = middle ? w / 2 : w / 2 + dx * t, y = middle ? h / 2 : h / 2 + dy * t;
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

  function routeGraph(edges, entries, hints, priority = null, preview = false) {
    const check = window.LGFPaths;
    const boxes = entries.filter(({ node }) => !ignored.has(node.kind))
      .map(({ node, bounds }) => ({ id: node.id, ...bounds, center: center(bounds), node }));
    const byId = new Map(boxes.map(box => [box.id, box]));
    const records = terminals(edges, byId);
    const index = window.LGFLayout.spatialIndex();
    const insert = item => {
      const rect = { ...item, x: item.left, y: item.top, id: item };
      index.add(rect);
      return rect;
    };
    for (const box of boxes) insert(box);
    const near = (area, gap = 12) => index.overlaps({ ...area, x: area.left, y: area.top }, { x: gap, y: gap });
    const paths = new Map();
    const occupiedPaths = new Map();
    function place(path) {
      paths.set(path.id, path);
      const segments = path.pieces.map(piece => insert({ ...bounds(piece), piece, owner: path.id }));
      for (const piece of markers(path.edge, path.points)) {
        segments.push(insert({ ...bounds(piece), piece, owner: path.id, head: true }));
      }
      occupiedPaths.set(path.id, segments);
    }

    function remove(id) {
      for (const segment of occupiedPaths.get(id)) index.remove(segment);
      occupiedPaths.delete(id);
      paths.delete(id);
    }

    const wireGap = 3.4;
    const tightGap = 2.2;
    const boxGap = 6;
    function clear(piece, obstacles, gap, head = false) {
      const area = pad(bounds(piece), Math.max(gap, boxGap));
      for (const o of obstacles) {
        if (!overlaps(area, o)) continue;
        if (o.piece ? !check.disjoint(piece, o.piece, head || o.head ? 1.8 : gap) : check.intersectsBox(piece, o, head ? 2 : boxGap)) return false;
      }
      return true;
    }
    function fits(path, obstacles, gap = wireGap) {
      return path.pieces.every(piece => clear(piece, obstacles, gap)) &&
        markers(path.edge, path.points).every(piece => clear(piece, obstacles, 2, true));
    }

    function route(record, points, curve = false) {
      const { edge, waypoints } = record;
      const rounded = !curve && !edge.source?.elbowed && !edge.style?.elbowed ? .42 : 0;
      return { id: edge.id, edge, points, rounded, curve, pieces: check.pieces(edge, points, curve, rounded),
        bounds: bounds(points), from: byId.get(edge.from)?.node, to: byId.get(edge.to)?.node,
        rerouted: curve || points.length === 2 && (waypoints.length > 0 || edge.points?.length > 2) };
    }

    if (preview) {
      return [...records.values()].map(record =>
        route(record, [record.first, ...record.waypoints, record.last]));
    }

    function solve(record, straightOnly = false) {
      const { edge, first: a, last: b, waypoints, manual } = record;
      const source = byId.get(edge.from), target = byId.get(edge.to);
      const make = (points, curve) => route(record, points, curve);
      const area = bounds([a, b, ...waypoints, ...[source, target].filter(Boolean).flatMap(box =>
        [{ x: box.left, y: box.top }, { x: box.right, y: box.bottom }])]);
      const local = near(area, 24);
      if (manual) {
        const drawn = make([a, ...waypoints, b]);
        if (locked(edge) || fits(drawn, local)) return drawn;
      }
      const valid = (points, obstacles) => clear(points, obstacles, wireGap) &&
        markers(edge, points).every(piece => clear(piece, obstacles, 2, true));
      if (valid([a,b], local)) return make([a,b]);
      const starts = options(a, source, b, straightOnly), ends = options(b, target, a, straightOnly);
      const variants = [];
      for (const p of starts) for (const q of ends) {
        if (p === a && q === b) continue;
        variants.push({ p, q, cost: dist(p,a) + dist(q,b) + dist(p,q) * .55 });
      }
      variants.sort((u,v) => u.cost-v.cost);
      for (const {p,q} of variants) {
        if (valid([p,q], local)) return make([p,q]);
      }
      if (straightOnly) {
        for (const line of sightLines(source, target)) {
          const path = make(line);
          if (fits(path, local, tightGap)) return path;
        }
        return null;
      }
      const boxesOnly = local.filter(o => !o.piece), wires = local.filter(o => o.piece);
      const attempted = new Set();
      for (const {p,q} of [{p:a,q:b}, ...variants]) {
        const points = [p,q];
        if (!clear(points, boxesOnly, wireGap)) continue;
        const heads = markers(edge, points);
        if (heads.some(head => !clear(head, boxesOnly, 2, true))) continue;
        const blockers = new Set();
        for (const piece of wires) {
          if (!clear(points, [piece], wireGap) || heads.some(head => !clear(head, [piece], 2, true))) blockers.add(piece.owner);
          if (blockers.size > 2) break;
        }
        if (!blockers.size || blockers.size > 2) continue;
        const prior = [...blockers].map(id => paths.get(id));
        if (prior.some(path => records.get(path.id).manual || path.points.length > 2)) continue;
        const key = JSON.stringify([...blockers]);
        if (attempted.has(key)) continue;
        attempted.add(key);
        const line = make(points);
        for (const path of prior) remove(path.id);
        place(line);
        let success = true;
        for (const path of prior) {
          const next = solve(records.get(path.id), true);
          if (!next) { success = false; break; }
          place(next);
        }
        remove(line.id);
        if (success) return line;
        for (const path of prior) {
          if (paths.has(path.id)) remove(path.id);
          place(path);
        }
        if (attempted.size >= 6) break;
      }
      const hint = !manual && hints?.get(edge.id);
      if (hint && hint.key === endpoints(record)) {
        const path = make(hint.points, true);
        const nearby = near(path.bounds);
        if (fits(path, nearby, tightGap)) return path;
      }
      const u = source?.center || a, v = target?.center || b;
      const d = dist(u,v);
      if (d < 1e-6 || !Number.isFinite(d)) return make([a,b]);
      const nx = (u.y - v.y) / d, ny = (v.x - u.x) / d;
      const control = (t, h) => ({ x: u.x + (v.x - u.x) * t + nx * h, y: u.y + (v.y - u.y) * t + ny * h });
      const region = near(area, d * .36 + 24);
      for (let h = Math.min(16, d * .1); h < d * .36; h *= 1.32) {
        for (const [left, right] of [[1,1], [1,.35], [.35,1], [1,-.6], [.6,-1]]) {
          for (const sign of [-1,1]) {
            const c1 = control(1/3, h * left * sign), c2 = control(2/3, h * right * sign);
            const p = facing(source, c1, a), q = facing(target, c2, b);
            for (const pair of [[p,q], [a,b], [p,b], [a,q]]) {
              const points = [pair[0], c1, c2, pair[1]];
              if (valid(points, region)) return make(points, true);
            }
          }
        }
      }
      function smooth(guide) {
        const start = guide[0], end = guide.at(-1), first = guide[1], last = guide.at(-2);
        const tryPath = points => {
          if (points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return;
          const path = make(points, true);
          const around = near(path.bounds);
          if (fits(path, around, tightGap)) return path;
        };
        const length = guide.slice(1).reduce((s,p,i)=>s+dist(p,guide[i]),0);
        if (length > d * 1.6) return;
        for (const k of [.82,1,1.15,1.35,1.55,1.8]) {
          const path = tryPath([start, mix(start,first,k), mix(end,last,k), end]);
          if (path) return path;
        }
        for (let j = 1; j < guide.length - 2; j++) {
          const x = guide[j], y = guide[j+1], mid = mix(x,y,.5);
          for (const k of [.85,1,1.15,1.35]) {
            const path = tryPath([start, mix(start,first,k), mix(mid,x,k), mid, mix(mid,y,k), mix(end,last,k), end]);
            if (path) return path;
          }
        }
        for (let j = 2; j < guide.length - 2; j++) {
          const m = guide[j], prev = guide[j-1], next = guide[j+1];
          const solve = (p, w, k) => {
            const t = dist(p,w) / (dist(p,w) + dist(w,m)), s = 1-t;
            const v = axis => (w[axis]-s*s*s*p[axis]-3*s*t*t*k[axis]-t*t*t*m[axis])/(3*s*s*t);
            return { x: v('x'), y: v('y') };
          };
          for (const weight of [.5,.25,.75,0,1]) {
            const dx = (m.x-prev.x)*(1-weight)/dist(prev,m) + (next.x-m.x)*weight/dist(next,m);
            const dy = (m.y-prev.y)*(1-weight)/dist(prev,m) + (next.y-m.y)*weight/dist(next,m);
            for (const k of [.35,.5,.2,.65,.1]) {
              const before = { x: m.x - k*dx*dist(m,start), y: m.y - k*dy*dist(m,start) };
              const after = { x: m.x + k*dx*dist(m,end), y: m.y + k*dy*dist(m,end) };
              const path = tryPath([start,solve(start,first,before),before,m,after,solve(end,last,after),end]);
              if (path) return path;
            }
          }
        }
      }

      function corridor(margin, gap, inset) {
        const area = pad(bounds([...starts,...ends]), margin);
        const obstacles = near(area);
        const vertices = [...starts, ...ends];
        for (const rect of obstacles) {
          if (rect.piece) continue;
          const r = pad(rect, inset);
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
            if (points.length > 2) {
              const path = smooth(points);
              if (path) return path;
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
      return corridor(225,wireGap,13) || corridor(680,wireGap,32) || corridor(760,2,9) || make([a,b]);
    }
    function simplify(path) {
      const record = records.get(path.id);
      const line = solve(record, true);
      if (line) return line;
      const { points } = path;
      const a = points[0], b = points.at(-1);
      const obstacles = near(path.bounds);
      const chord = route(record, [a, b]);
      if (fits(chord, obstacles)) return chord;
      const parts = points.length === 7 ? dist(points[2], points[3]) / (dist(points[2], points[4]) || 1) : 1;
      const straight = [0, parts / 3, 2 * parts / 3, parts, (1 + 2 * parts) / 3, (2 + parts) / 3, 1];
      let low = 0, high = 1, best = path;
      for (let i = 0; i < 6; i++) {
        const t = (low + high) / 2;
        const trial = route(record, points.map((p, j) => mix(p, mix(a, b, straight[j]), t)), true);
        if (fits(trial, obstacles)) { low = t; best = trial; }
        else high = t;
      }
      return best;
    }
    function endpoints({ edge, first, last }) {
      const a = byId.get(edge.from), b = byId.get(edge.to);
      return JSON.stringify([edge.from, edge.to, first, last, a?.left, a?.top, a?.right, a?.bottom,
        b?.left, b?.top, b?.right, b?.bottom]);
    }

    function aimEnds(path) {
      const { edge } = path, record = records.get(path.id);
      if (record.manual || !edge.from || !edge.to) return;
      const source = byId.get(edge.from), target = byId.get(edge.to);
      if (!source || !target) return;
      if (aimed(path.points, source, target)) return;
      remove(path.id);
      for (const [box, i, j] of [[target, path.points.length - 1, path.points.length - 2], [source, 0, 1]]) {
        const point = path.points[i], away = path.points[j];
        if (pointsInto(point, away, box)) continue;
        const ports = [facing(box, away, point), ...options(point, box, away, true)];
        if (point.x < box.left || point.x > box.right) {
          ports.splice(1, 0, { x: point.x < box.left ? box.left - 10 : box.right + 10,
            y: limit(point.y, box.top + 2, box.bottom - 2) });
        }
        for (const p of ports) {
          if (!pointsInto(p, away, box)) continue;
          const points = path.points.slice();
          points[i] = p;
          if (i === 0 && !path.curve && pointsInto(away, point, target) && !pointsInto(away, p, target)) continue;
          const candidate = route(record, points, path.curve);
          if (!fits(candidate, near(candidate.bounds))) continue;
          path = candidate;
          break;
        }
      }
      if (!aimed(path.points, source, target)) {
        const local = near(bounds([record.first, record.last, ...[source, target].flatMap(box =>
          [{ x: box.left, y: box.top }, { x: box.right, y: box.bottom }])]), 24);
        for (const line of sightLines(source, target)) {
          const candidate = route(record, line);
          if (!fits(candidate, local, tightGap)) continue;
          path = candidate;
          break;
        }
      }
      if (!aimed(path.points, source, target)) path.misaligned = true;
      place(path);
    }

    const nextHints = new Map();
    const ordered = [...records.values()].sort((a, b) => Number(!!locked(b.edge)) - Number(!!locked(a.edge)) ||
      Number(!!priority?.has(b.edge.id)) - Number(!!priority?.has(a.edge.id)) || a.length - b.length);
    for (const record of ordered) {
      const path = solve(record);
      if (path.curve && !record.manual && !priority) {
        nextHints.set(path.id, { points: path.points, key: endpoints(record) });
      }
      place(path);
    }
    for (const path of [...paths.values()]) {
      if (!path.curve || records.get(path.id).manual) continue;
      remove(path.id);
      place(simplify(path));
    }
    for (const path of [...paths.values()]) aimEnds(path);
    const routes = edges.map(e => paths.get(e.id)).filter(Boolean);
    const certified = routes.map(({ id, edge, points, pieces }) => ({ id, pieces: [...pieces, ...markers(edge, points)] }));
    const conflicts = check.audit(certified, boxes, 1.6);
    if (conflicts.length && !priority) {
      const retry = routeGraph(edges, entries, null, new Set(conflicts.map(c => c.edge)));
      if (retry.conflicts.length < conflicts.length) return retry;
    }
    for (const edge of edges) if (!paths.has(edge.id)) conflicts.push({ edge: edge.id, invalid: true });
    const occupied = window.LGFLayout.spatialIndex();
    for (const box of boxes) {
      const rect = { ...box, x: box.left, y: box.top };
      for (const other of occupied.overlaps(rect, { x: .01, y: .01 })) conflicts.push({ box: box.id, other: other.id });
      occupied.add(rect);
    }
    return { routes, conflicts, hints: conflicts.length ? new Map() : nextHints };
  }

  function openGraph(edges, entries, recovery) {
    if (recovery && needsSpacing(edges, entries)) {
      const { origins, settings } = recovery;
      const nodes = entries.map(({ node }) => {
        const ref = origins.get(node.id);
        return ref ? { ...node, x: ref.x + (ref.w - ref.width) / 2, y: ref.y + (ref.h - ref.height) / 2,
          w: ref.width, h: ref.height } : { ...node };
      });
      const graph = { nodes, edges, settings };
      const shift = deltas => {
        for (const node of nodes) {
          const d = deltas.get(node.id);
          if (d) { node.x += d.x; node.y += d.y; }
        }
      };
      shift(window.LGFLayout.straighten(graph, { origins }));
      shift(window.LGFLayout.settle(graph, { scope: origins, seeds: origins.keys() }));
      const trial = nodes.map((node, i) => origins.has(node.id) ? { node,
        bounds: { left: node.x, top: node.y, right: node.x + node.w, bottom: node.y + node.h } } : entries[i]);
      const plan = routeGraph(edges, trial);
      if (!plan.conflicts.length) {
        plan.positions = new Map();
        for (const { id, x, y, w, h } of nodes) if (origins.has(id)) plan.positions.set(id, { x, y, w, h });
        return plan;
      }
    }
    return routeGraph(edges, entries);
  }

  function needsSpacing(edges, entries) {
    const paths = previewGraph(edges, entries).map(({ id, edge, points, pieces }) =>
      ({ id, pieces: [...pieces, ...markers(edge, points)] }));
    const boxes = entries.filter(({ node }) => !ignored.has(node.kind)).map(({ node, bounds }) => ({ id: node.id, ...bounds }));
    return window.LGFPaths.audit(paths, boxes, 1.6).length > 0;
  }

  const previewGraph = (edges, entries) => routeGraph(edges, entries, null, null, true);
  window.LGFRoutes = { routeGraph, previewGraph, openGraph, manualPath, bends, roundedCorner, cornerAmount, arrowSize, arrowOutline, markers };
})();
