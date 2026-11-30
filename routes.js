(function () {
  "use strict";

  const EPS = .0001;
  const GAP = 7;
  const sidesteps = ["left", "right", "top", "bottom"];
  const skip = new Set(["frame", "magicframe", "line", "arrow", "freedraw"]);
  const clamp = (value, lower, upper) => Math.min(upper, Math.max(lower, value));
  const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const center = (box) => ({ x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 });
  const horizontal = (side) => side === "left" || side === "right";
  const same = (a, b) => Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS;
  const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

  function bounds(points, margin = 0) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const { x, y } of points) {
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }
    return { left: left - margin, top: top - margin, right: right + margin, bottom: bottom + margin };
  }

  function overlaps(a, b) {
    return a.left < b.right - EPS && a.right > b.left + EPS &&
      a.top < b.bottom - EPS && a.bottom > b.top + EPS;
  }

  function inside(point, rect) {
    return point.x > rect.left + EPS && point.x < rect.right - EPS &&
      point.y > rect.top + EPS && point.y < rect.bottom - EPS;
  }

  // Clip the parameter interval against the open interior of the rectangle.
  function crosses(a, b, rect) {
    let low = 0, high = 1;
    for (const [start, end, min, max] of [
      [a.x, b.x, rect.left + EPS, rect.right - EPS],
      [a.y, b.y, rect.top + EPS, rect.bottom - EPS],
    ]) {
      const delta = end - start;
      if (!delta) {
        if (start <= min || start >= max) return false;
        continue;
      }
      const first = (min - start) / delta, last = (max - start) / delta;
      low = Math.max(low, Math.min(first, last));
      high = Math.min(high, Math.max(first, last));
      if (high <= low) return false;
    }
    return true;
  }

  function index(entries) {
    if (!entries.length) return null;
    const box = entries.reduce((area, entry) => {
      const { left, top, right, bottom } = entry.bounds;
      return { left: Math.min(area.left, left), top: Math.min(area.top, top),
        right: Math.max(area.right, right), bottom: Math.max(area.bottom, bottom) };
    }, bounds([]));
    if (entries.length < 8) return { box, entries };
    const axis = box.right - box.left > box.bottom - box.top ? "x" : "y";
    entries.sort((a, b) => a.center[axis] - b.center[axis]);
    const split = entries.length >> 1;
    return { box, left: index(entries.slice(0, split)), right: index(entries.slice(split)) };
  }

  function search(tree, area, visit) {
    if (!tree || !overlaps(area, tree.box)) return false;
    if (!tree.entries) return search(tree.left, area, visit) || search(tree.right, area, visit);
    return tree.entries.some((entry) => overlaps(area, entry.bounds) && visit(entry));
  }

  function polynomial(values) {
    const [start, a, b, end] = values;
    return values.length === 3 ? [0, start - a * 2 + b, (a - start) * 2, start] :
      [end - b * 3 + a * 3 - start, (start - a * 2 + b) * 3, (a - start) * 3, start];
  }

  function criticalPoints([a, b, c]) {
    if (Math.abs(a) < EPS) return Math.abs(b) < EPS ? [] : [-c / (2 * b)];
    const discriminant = b * b - 3 * a * c;
    if (discriminant <= 0) return [];
    const root = Math.sqrt(discriminant);
    return [(-b - root) / (3 * a), (-b + root) / (3 * a)];
  }

  function evaluate([a, b, c, d], t) { return ((a * t + b) * t + c) * t + d; }

  function addCrossings(poly, limit, cuts) {
    const intervals = [0, ...criticalPoints(poly).filter((t) => t > 0 && t < 1).sort((a, b) => a - b), 1];
    for (let i = 1; i < intervals.length; i++) {
      let low = intervals[i - 1], high = intervals[i];
      const first = evaluate(poly, low), last = evaluate(poly, high);
      if (limit <= Math.min(first, last) || limit >= Math.max(first, last)) continue;
      const increasing = last > first;
      for (let step = 0; step < 26; step++) {
        const t = (low + high) / 2;
        if ((evaluate(poly, t) < limit) === increasing) low = t;
        else high = t;
      }
      cuts.push((low + high) / 2);
    }
    cuts.push(...intervals.slice(1, -1));
  }

  function curveCrosses(x, y, rect) {
    const cuts = [0, 1];
    addCrossings(x, rect.left + EPS, cuts);
    addCrossings(x, rect.right - EPS, cuts);
    addCrossings(y, rect.top + EPS, cuts);
    addCrossings(y, rect.bottom - EPS, cuts);
    cuts.sort((a, b) => a - b);
    return cuts.some((start, i) => {
      if (i === cuts.length - 1 || cuts[i + 1] <= start) return false;
      const t = (start + cuts[i + 1]) / 2;
      return inside({ x: evaluate(x, t), y: evaluate(y, t) }, rect);
    });
  }

  function roundedCorner(before, corner, after, amount) {
    const incoming = Math.hypot(before.x - corner.x, before.y - corner.y);
    const outgoing = Math.hypot(after.x - corner.x, after.y - corner.y);
    const radius = Math.min(incoming, outgoing) * amount;
    return [mix(corner, before, incoming ? radius / incoming : 0), corner,
      mix(corner, after, outgoing ? radius / outgoing : 0)];
  }

  function cornerAmount(rounding, index) {
    if (typeof rounding === "object") return rounding.index === index ? rounding.amount : 0;
    return rounding;
  }

  function splitCurve([start, first, last, end]) {
    const a = mix(start, first, .5), b = mix(first, last, .5), c = mix(last, end, .5);
    const left = mix(a, b, .5), right = mix(b, c, .5);
    return [start, a, left, mix(left, right, .5), right, c, end];
  }

  function routeHits(tree, edge, points, curve, visit, rounded = true) {
    const query = (piece) => {
      const area = bounds(piece);
      if (piece.length === 2) {
        return search(tree, area, (entry) => crosses(piece[0], piece[1], entry.bounds) && visit(entry));
      }
      const x = polynomial(piece.map((point) => point.x));
      const y = polynomial(piece.map((point) => point.y));
      return search(tree, area, (entry) => curveCrosses(x, y, entry.bounds) && visit(entry));
    };
    if (curve) {
      for (let i = 0; i + 3 < points.length; i += 3) {
        if (query(points.slice(i, i + 4))) return true;
      }
      return false;
    }
    let head = points[0];
    const corner = rounded === true ? (edge.style?.roundness && !edge.source?.elbowed ? .14 : 0) : rounded;
    if (corner) {
      for (let i = 1; i < points.length - 1; i++) {
        const amount = cornerAmount(corner, i);
        if (!amount) {
          if (query([head, points[i]])) return true;
          head = points[i];
          continue;
        }
        const smooth = roundedCorner(points[i - 1], points[i], points[i + 1], amount);
        if (query([head, smooth[0]]) || query(smooth)) return true;
        head = smooth[2];
      }
      return query([head, points.at(-1)]);
    }
    for (let i = 1; i < points.length; i++) {
      if (query([points[i - 1], points[i]])) return true;
    }
    return false;
  }

  function sideBetween(entry, target) {
    const { center: origin } = entry;
    const dx = target.x - origin.x, dy = target.y - origin.y;
    const { left, right, top, bottom } = entry.bounds;
    if (Math.abs(dx) * (bottom - top) >= Math.abs(dy) * (right - left)) return dx < 0 ? "left" : "right";
    return dy < 0 ? "top" : "bottom";
  }

  function borderPoint(rect, side, ratio) {
    const across = horizontal(side);
    return {
      x: across ? rect[side] : rect.left + (rect.right - rect.left) * ratio,
      y: across ? rect.top + (rect.bottom - rect.top) * ratio : rect[side],
    };
  }

  function outward(point, side, length) {
    const direction = side === "left" || side === "top" ? -1 : 1;
    return { x: point.x + (horizontal(side) ? length * direction : 0),
      y: point.y + (horizontal(side) ? 0 : length * direction) };
  }

  function nearestSide(rect, point) {
    let nearest = sidesteps[0], best = Infinity;
    for (const side of sidesteps) {
      const x = horizontal(side) ? rect[side] : clamp(point.x, rect.left, rect.right);
      const y = horizontal(side) ? clamp(point.y, rect.top, rect.bottom) : rect[side];
      const gap = Math.abs(point.x - x) + Math.abs(point.y - y);
      if (gap >= best) continue;
      best = gap;
      nearest = side;
    }
    return nearest;
  }

  function assignPorts(graphEdges, byId) {
    const groups = new Map(), ports = new Map();
    for (const edge of graphEdges) {
      const from = byId.get(edge.from), to = byId.get(edge.to);
      const imported = edge.points?.length > 1;
      for (const [entry, other, role, anchor, free, absolute] of [
        [from, to, "start", "from", edge.freeTo || (imported && edge.points.at(-1)), imported && edge.points[0]],
        [to, from, "end", "to", edge.freeFrom || (imported && edge.points[0]), imported && edge.points.at(-1)],
      ]) {
        if (!entry) continue;
        const local = edge.anchors?.[anchor];
        const explicit = local ? { x: entry.node.x + local.x, y: entry.node.y + local.y } : absolute || null;
        const target = other?.center || free;
        if (!target) continue;
        const side = explicit ? nearestSide(entry.bounds, explicit) : sideBetween(entry, target);
        const key = entry.node.id + "\u0000" + side;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ edge, entry, side, role, target, explicit });
      }
    }
    for (const attachments of groups.values()) {
      const { side, entry } = attachments[0];
      const axis = horizontal(side) ? "y" : "x";
      const authored = attachments.filter((item) => item.explicit);
      const group = attachments.filter((item) => !item.explicit ||
        authored.some((other) => other !== item && distance(item.explicit, other.explicit) <= 7));
      group.sort((a, b) => a.target[axis] - b.target[axis] ||
        String(a.edge.id).localeCompare(String(b.edge.id)));
      const rect = entry.bounds;
      const span = horizontal(side) ? rect.bottom - rect.top : rect.right - rect.left;
      const margin = Math.min(5, span * .09);
      const separation = Math.min(13, (span - 2 * margin) / Math.max(1, group.length - 1));
      let previous = margin - separation;
      group.forEach(({ edge, role, explicit, target }, rank) => {
        const offset = rank - (group.length - 1) / 2;
        const otherAxis = horizontal(side) ? "x" : "y";
        const advance = target[otherAxis] - entry.center[otherAxis];
        const fraction = advance ? Math.abs((rect[side] - entry.center[otherAxis]) / advance) : 0;
        const ideal = span / 2 + (target[axis] - entry.center[axis]) * fraction;
        previous = clamp(ideal, previous + separation, span - margin - (group.length - rank - 1) * separation);
        const point = borderPoint(rect, side, previous / span);
        const laneOffset = rank * Math.min(2.7, 24 / Math.max(1, group.length - 1));
        const port = { ...point, horizontal: horizontal(side), side, laneOffset,
          fanOffset: offset * Math.min(.055, .46 / Math.max(1, group.length - 1)),
          lead: outward(point, side, 9 + Math.min(24, Math.abs(offset) * 3)) };
        if (!ports.has(edge.id)) ports.set(edge.id, {});
        const assigned = ports.get(edge.id);
        assigned[role] = port;
        if (explicit) assigned[role === "start" ? "fanStart" : "fanEnd"] = true;
      });
    }
    return ports;
  }

  function simplify(points) {
    const result = [];
    for (const point of points) {
      if (result.length && same(result.at(-1), point)) continue;
      if (result.length > 1) {
        const [a, b] = result.slice(-2);
        const dx = b.x - a.x, dy = b.y - a.y;
        const ex = point.x - b.x, ey = point.y - b.y;
        if (Math.abs(dx * ey - dy * ex) < EPS && dx * ex + dy * ey >= 0) result.pop();
      }
      result.push(point);
    }
    return result;
  }

  function queue() {
    const heap = [];
    return {
      push(item) {
        let node = heap.length;
        heap.push(item);
        while (node) {
          const parent = (node - 1) >> 1;
          if (heap[parent].cost <= item.cost) break;
          heap[node] = heap[parent];
          node = parent;
        }
        heap[node] = item;
      },
      pop() {
        const first = heap[0], item = heap.pop();
        if (!heap.length) return first;
        let node = 0;
        while (node * 2 + 1 < heap.length) {
          let child = node * 2 + 1;
          if (child + 1 < heap.length && heap[child + 1].cost < heap[child].cost) child++;
          if (heap[child].cost >= item.cost) break;
          heap[node] = heap[child];
          node = child;
        }
        heap[node] = item;
        return first;
      },
      get size() { return heap.length; },
    };
  }

  function gridRoute(start, end, obstacles, blocked, clearance, budget) {
    const xs = new Set([start.x, end.x]), ys = new Set([start.y, end.y]);
    for (const entry of obstacles) {
      const { left, top, right, bottom } = entry.bounds;
      xs.add(left - clearance); xs.add(right + clearance);
      ys.add(top - clearance); ys.add(bottom + clearance);
    }
    const x = [...xs].sort((a, b) => a - b), y = [...ys].sort((a, b) => a - b);
    const width = x.length, height = y.length;
    const startId = x.indexOf(start.x) + y.indexOf(start.y) * width;
    const endId = x.indexOf(end.x) + y.indexOf(end.y) * width;
    const point = (id) => ({ x: x[id % width], y: y[Math.floor(id / width)] });
    const open = queue(), costs = new Map([[startId, 0]]), seen = new Set(), parent = new Map();
    open.push({ id: startId, cost: distance(start, end) });
    while (open.size && seen.size < budget) {
      const { id } = open.pop();
      if (seen.has(id)) continue;
      if (id === endId) {
        const path = [end];
        for (let previous = parent.get(id); previous !== undefined; previous = parent.get(previous)) path.push(point(previous));
        return path.reverse();
      }
      seen.add(id);
      const col = id % width, row = Math.floor(id / width);
      const neighbors = [];
      if (col > 0) neighbors.push(id - 1);
      if (col + 1 < width) neighbors.push(id + 1);
      if (row > 0) neighbors.push(id - width);
      if (row + 1 < height) neighbors.push(id + width);
      const here = point(id);
      for (const next of neighbors) {
        if (seen.has(next)) continue;
        const there = point(next);
        const traveled = costs.get(id) + distance(here, there);
        if (traveled >= (costs.get(next) ?? Infinity) || blocked(here, there)) continue;
        costs.set(next, traveled);
        parent.set(next, id);
        open.push({ id: next, cost: traveled + distance(there, end) * 1.00001 });
      }
    }
    return null;
  }

  function create(graphEdges, nodesWithBounds) {
    const entries = nodesWithBounds.filter(({ node, bounds: rect }) =>
      !skip.has(node.kind) && rect.right > rect.left && rect.bottom > rect.top)
      .map((entry) => ({ ...entry, center: center(entry.bounds) }));
    const byId = new Map(entries.map((entry) => [entry.node.id, entry]));
    const ports = assignPorts(graphEdges, byId);
    const tree = index(entries.slice());
    const pointBlocked = (point) => search(tree, bounds([point]), (entry) => inside(point, entry.bounds));
    const blocked = (a, b) => search(tree, bounds([a, b]), (entry) => crosses(a, b, entry.bounds));
    const collect = (area) => {
      const obstacles = [];
      search(tree, area, (entry) => { obstacles.push(entry); return false; });
      return obstacles;
    };

    function avoidanceClips(edge, points, curve, rounded = true, except) {
      if (!(points?.length >= 2)) return [];
      const clips = new Set();
      routeHits(tree, edge, points, curve, (entry) => {
        if (entry.node.id !== except) clips.add(entry.bounds);
        return false;
      }, rounded);
      return [...clips];
    }

    function terminalOptions(point, adjacent, entry, port) {
      if (!entry) {
        const options = pointBlocked(point) ? [] : [{ point, lead: point }];
        return { primary: options[0], expand: () => options };
      }
      const rect = entry.bounds;
      const options = [];
      const add = (candidate, side, preferred) => {
        if (pointBlocked(candidate) || options.some((option) => same(option.point, candidate))) return;
        const lead = [preferred, outward(candidate, side, 9), outward(candidate, side, 3),
          outward(candidate, side, .5), candidate].find((next) => next && !blocked(candidate, next));
        options.push({ point: candidate, lead });
      };
      const side = port?.side || (inside(point, rect) ? sideBetween(entry, adjacent) : nearestSide(rect, point));
      const span = horizontal(side) ? rect.bottom - rect.top : rect.right - rect.left;
      const along = horizontal(side) ? point.y - rect.top : point.x - rect.left;
      const ratio = clamp(along / span, .04, .96);
      add(inside(point, rect) ? borderPoint(rect, side, ratio) : point, side, port?.lead);
      return { primary: options[0], expand() {
        for (const alternate of [side, ...sidesteps.filter((item) => item !== side)]) {
          for (const offset of [.5, .14, .86]) {
            add(borderPoint(rect, alternate, clamp(offset + (port?.fanOffset || 0), .04, .96)), alternate);
          }
        }
        return options;
      } };
    }

    function route(edge, points, curve, bendMode) {
      const rounding = bendMode === "straight" ? 0 : true;
      if (!(points?.length >= 2) || !routeHits(tree, edge, points, curve, () => true, rounding)) return null;
      const assigned = ports.get(edge.id);
      const sourceOptions = terminalOptions(points[0], points[1], byId.get(edge.from), assigned?.start);
      const targetOptions = terminalOptions(points.at(-1), points.at(-2), byId.get(edge.to), assigned?.end);
      const laneGap = GAP + Math.max(assigned?.start?.laneOffset || 0, assigned?.end?.laneOffset || 0);
      const fallback = () => ({ points, curve, rounded: bendMode === "straight" ? 0 : undefined,
        clips: avoidanceClips(edge, points, curve, rounding) });

      function result(start, end, path) {
        // Grid routes find safe corridors. Skip intermediate corners where a diagonal is clear.
        const tightened = [path[0]];
        for (let i = 0; i < path.length - 1;) {
          let next = path.length - 1;
          while (next > i + 1 && blocked(path[i], path[next])) next--;
          tightened.push(path[next]);
          i = next;
        }
        const points = simplify([start.point, ...tightened, end.point]);
        const rounded = bendMode !== "straight" && points.length > 2 && [.46, .24, .12, .05]
          .map(amount => bendMode === "single" ? { amount, index: Math.floor(points.length / 2) } : amount)
          .find(corner => !routeHits(tree, edge, points, false, () => true, corner));
        return { points, curve: false, rounded: rounded || 0 };
      }

      function shortcut(start, end) {
        const a = start.lead, b = end.lead;
        if (same(start.point, end.point) && same(a, b)) return null;
        const clear = (candidate) => candidate.every((point, i) => !i || !blocked(candidate[i - 1], point));
        const direct = [[a, b], [a, { x: b.x, y: a.y }, b], [a, { x: a.x, y: b.y }, b]].find(clear);
        if (direct) return result(start, end, direct);
        const candidates = [];
        const area = bounds([a, b], laneGap * 2);
        const nearby = collect(area);
        const middleX = (a.x + b.x) / 2, middleY = (a.y + b.y) / 2;
        const x = [middleX], y = [middleY];
        for (const { bounds: box } of nearby) {
          x.push(box.left - laneGap, box.right + laneGap);
          y.push(box.top - laneGap, box.bottom + laneGap);
        }
        x.sort((first, last) => Math.abs(first - middleX) - Math.abs(last - middleX));
        y.sort((first, last) => Math.abs(first - middleY) - Math.abs(last - middleY));
        for (const lane of x.slice(0, 8)) candidates.push([a, { x: lane, y: a.y }, { x: lane, y: b.y }, b]);
        for (const lane of y.slice(0, 8)) candidates.push([a, { x: a.x, y: lane }, { x: b.x, y: lane }, b]);
        const path = candidates.find(clear);
        return path ? result(start, end, path) : null;
      }

      function smoothDetour(start, end) {
        const a = start.point, b = end.point;
        const dx = b.x - a.x, dy = b.y - a.y;
        const length = Math.hypot(dx, dy);
        if (length < EPS) return null;
        const x = -dy / length, y = dx / length;
        for (const offset of [5, -5, 14, -14, 30, -30, 58, -58, 100, -100, 164, -164, 252, -252]) {
          const bend = Math.min(Math.abs(offset), length * .32) * Math.sign(offset);
          const first = mix(start.lead, end.lead, .28);
          const last = mix(start.lead, end.lead, .72);
          const points = [a, { x: first.x + x * bend, y: first.y + y * bend },
            { x: last.x + x * bend, y: last.y + y * bend }, b];
          if (!routeHits(tree, edge, points, true, () => true)) {
            return { points: bendMode === "compound" ? splitCurve(points) : points, curve: true };
          }
        }
        return null;
      }

      function angledDetour(start, end) {
        const a = start.lead, b = end.lead;
        const candidates = [];
        for (const { bounds: box } of collect(bounds([a, b], laneGap))) {
          if (!crosses(a, b, box)) continue;
          for (const x of [box.left - laneGap, box.right + laneGap]) {
            for (const y of [box.top - laneGap, box.bottom + laneGap]) candidates.push({ x, y });
          }
        }
        const length = p => Math.hypot(p.x - a.x, p.y - a.y) + Math.hypot(p.x - b.x, p.y - b.y);
        candidates.sort((first, last) => length(first) - length(last));
        const corner = candidates.find(point => !blocked(a, point) && !blocked(point, b));
        return corner ? result(start, end, [a, corner, b]) : null;
      }

      const nearby = (start, end) => (curve && (smoothDetour(start, end) || angledDetour(start, end))) ||
        shortcut(start, end);

      function detour(start, end, depth) {
        const a = start.lead, b = end.lead;
        const local = depth < 2 ? collect(bounds([a, b], Math.max(110, Math.min(1100, distance(a, b) * (.23 + depth * .36))))) : entries;
        const path = gridRoute(a, b, local, blocked, depth === 2 ? EPS * 8 : laneGap, depth === 2 ? 40000 : 6500);
        return path?.length > 1 ? result(start, end, path) : null;
      }

      if (bendMode === "straight") {
        for (const start of sourceOptions.expand()) {
          for (const end of targetOptions.expand()) {
            if (!same(start.point, end.point) && !blocked(start.point, end.point)) {
              return { points: [start.point, end.point], curve: false, rounded: 0 };
            }
          }
        }
      }

      if (sourceOptions.primary && targetOptions.primary) {
        const start = sourceOptions.primary, end = targetOptions.primary;
        const primary = nearby(start, end) || detour(start, end, 0);
        if (primary) return primary;
      }
      const starts = sourceOptions.expand(), ends = targetOptions.expand();
      if (!starts.length || !ends.length) return fallback();
      const start = starts[0], end = ends[0];
      if (!sourceOptions.primary || !targetOptions.primary) {
        const exposed = nearby(start, end) || detour(start, end, 0);
        if (exposed) return exposed;
      }
      for (const alternative of starts.slice(1)) {
        const path = nearby(alternative, end);
        if (path) return path;
      }
      for (const alternative of ends.slice(1)) {
        const path = nearby(start, alternative);
        if (path) return path;
      }
      for (const source of starts.slice(1, 6)) {
        for (const target of ends.slice(1, 6)) {
          const path = shortcut(source, target);
          if (path) return path;
        }
      }
      const wide = detour(start, end, 1) || detour(start, end, 2);
      if (wide) return wide;
      for (const alternative of starts.slice(1, 4)) {
        const path = detour(alternative, end, 1);
        if (path) return path;
      }
      for (const alternative of ends.slice(1, 4)) {
        const path = detour(start, alternative, 1);
        if (path) return path;
      }
      return fallback();
    }

    return { ports: (edge) => ports.get(edge.id) || {}, route, avoidanceClips };
  }

  window.LGFRoutes = { create, roundedCorner, cornerAmount };
}());
