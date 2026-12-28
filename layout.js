(() => {
  'use strict';

  function hierarchy(graph) {
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    const children = new Map();
    const parent = new Map();
    const groups = new Map();
    const representative = id => {
      let root = id;
      while (groups.has(root)) root = groups.get(root);
      while (id !== root) {
        const next = groups.get(id);
        groups.set(id, root);
        id = next;
      }
      return root;
    };

    for (const edge of graph.edges) {
      if (edge.kind !== 'tree' || !nodes.has(edge.from) || !nodes.has(edge.to) || parent.has(edge.to)) continue;
      const fromGroup = representative(edge.from);
      const toGroup = representative(edge.to);
      if (fromGroup === toGroup) continue;
      groups.set(toGroup, fromGroup);
      parent.set(edge.to, edge.from);
      if (!children.has(edge.from)) children.set(edge.from, []);
      children.get(edge.from).push(edge.to);
    }

    const roots = graph.nodes.filter(node => !parent.has(node.id)).map(node => node.id);
    const order = [];
    const depth = new Map();
    const stack = roots.slice().reverse().map(id => [id, 0]);
    while (stack.length) {
      const [id, level] = stack.pop();
      order.push(id);
      depth.set(id, level);
      const branch = children.get(id) || [];
      for (let index = branch.length - 1; index >= 0; index--) stack.push([branch[index], level + 1]);
    }
    return { nodes, children, parent, roots, order, depth };
  }

  function inferRootEdges(graph, selected, reattached = new Map()) {
    const { nodes, parent, children } = hierarchy(graph);
    const outgoing = new Map();
    for (const edge of graph.edges) {
      if (edge.kind === 'tree' || (edge.locked ?? edge.source?.locked) ||
          !nodes.has(edge.from) || !nodes.has(edge.to) ||
          (selected && (!selected.has(edge.from) || !selected.has(edge.to)))) continue;
      if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
      outgoing.get(edge.from).push(edge);
    }
    const inferred = new Set();
    function attach(edge) {
      if (parent.has(edge.to)) return false;
      for (let id = edge.from; id != null; id = parent.get(id)) if (id === edge.to) return false;
      inferred.add(edge.id);
      parent.set(edge.to, edge.from);
      return true;
    }
    for (const edges of outgoing.values()) {
      for (const edge of edges) if (reattached.has(edge.id)) attach(edge);
    }
    const queue = graph.nodes.filter(node => node.kind === 'root' && !parent.has(node.id) &&
      !children.has(node.id) && (!selected || selected.has(node.id))).map(node => node.id);
    for (let index = 0; index < queue.length; index++) {
      for (const edge of outgoing.get(queue[index]) || []) {
        if (parent.has(edge.to) || children.has(edge.to) || nodes.get(edge.to).kind === 'root') continue;
        if (attach(edge)) queue.push(edge.to);
      }
    }
    return inferred;
  }

  function branchPositions(graph, startX, startY) {
    const tree = hierarchy(graph);
    const rowGap = Math.max(12, graph.settings?.nodeGap ?? 44);
    const columnGap = Math.max(24, graph.settings?.levelGap ?? 96);
    const siblingGap = level => rowGap * (1 + .35 / (level + 1));
    const sizes = new Map();
    const childSpans = new Map();
    const widths = [];
    const columns = [startX];
    const positions = new Map();
    for (let index = tree.order.length - 1; index >= 0; index--) {
      const id = tree.order[index];
      const node = tree.nodes.get(id);
      const level = tree.depth.get(id);
      const children = tree.children.get(id) || [];
      const childHeight = children.reduce((sum, child) => sum + sizes.get(child), 0) + siblingGap(level) * Math.max(0, children.length - 1);
      childSpans.set(id, childHeight);
      sizes.set(id, Math.max(node.h, childHeight));
      widths[level] = Math.max(widths[level] || 0, node.w);
    }
    for (let level = 1; level < widths.length; level++) columns[level] = columns[level - 1] + widths[level - 1] + columnGap;

    let top = startY;
    const stack = [];
    for (const id of tree.roots) {
      stack.push([id, top]);
      top += sizes.get(id) + siblingGap(0);
    }
    while (stack.length) {
      const [id, y] = stack.pop();
      const node = tree.nodes.get(id);
      const extent = sizes.get(id);
      const level = tree.depth.get(id);
      positions.set(id, { x: columns[level], y: y + (extent - node.h) / 2 });
      const children = tree.children.get(id) || [];
      let childY = y + (extent - childSpans.get(id)) / 2;
      for (const child of children) {
        stack.push([child, childY]);
        childY += sizes.get(child) + siblingGap(level);
      }
    }
    return positions;
  }

  function nodeRect(node) {
    const angle = Number(node.style?.angle) || 0;
    if (!angle) return { id: node.id, x: node.x, y: node.y, right: node.x + node.w, bottom: node.y + node.h };
    const x = node.x + node.w / 2;
    const y = node.y + node.h / 2;
    const cosine = Math.abs(Math.cos(angle));
    const sine = Math.abs(Math.sin(angle));
    const halfWidth = (cosine * node.w + sine * node.h) / 2;
    const halfHeight = (cosine * node.h + sine * node.w) / 2;
    return { id: node.id, x: x - halfWidth, y: y - halfHeight, right: x + halfWidth, bottom: y + halfHeight };
  }

  const isFrame = node => node.kind === 'frame' || node.kind === 'magicframe';
  const isLocked = node => node.locked ?? node.source?.locked;
  const middleY = rect => (rect.y + rect.bottom) / 2;
  const translate = (rect, x, y) => ({ ...rect, x: rect.x + x, right: rect.right + x, y: rect.y + y, bottom: rect.bottom + y });

  function spacing(graph) {
    const y = Math.max(8, graph.settings?.nodeGap ?? 44);
    return { x: Math.min(y, Math.max(8, graph.settings?.levelGap ?? 96)), y };
  }

  function spatialIndex() {
    const tiles = new Map();
    const wide = new Set();
    const all = new Set();
    const tileSize = 256;

    function tileKeys(rect, padding) {
      const left = Math.floor((rect.x - padding) / tileSize);
      const top = Math.floor((rect.y - padding) / tileSize);
      const right = Math.floor((rect.right + padding) / tileSize);
      const bottom = Math.floor((rect.bottom + padding) / tileSize);
      if ((right - left + 1) * (bottom - top + 1) > 64) return null;
      const keys = [];
      for (let x = left; x <= right; x++) for (let y = top; y <= bottom; y++) keys.push(`${x},${y}`);
      return keys;
    }

    return {
      add(rect) {
        all.add(rect);
        const keys = tileKeys(rect, 0);
        if (!keys) { wide.add(rect); return; }
        for (const key of keys) {
          if (!tiles.has(key)) tiles.set(key, new Set());
          tiles.get(key).add(rect);
        }
      },
      remove(rect) {
        all.delete(rect);
        const keys = tileKeys(rect, 0);
        if (!keys) { wide.delete(rect); return; }
        for (const key of keys) {
          const tile = tiles.get(key);
          tile?.delete(rect);
          if (tile?.size === 0) tiles.delete(key);
        }
      },
      overlaps(rect, gap) {
        const keys = tileKeys(rect, Math.max(gap.x, gap.y));
        const nearby = keys ? new Set(wide) : all;
        if (keys) for (const key of keys) for (const candidate of tiles.get(key) || []) nearby.add(candidate);
        return Array.from(nearby).filter(candidate => candidate.id !== rect.id &&
          candidate.x < rect.right + gap.x - 1e-8 && candidate.right > rect.x - gap.x + 1e-8 &&
          candidate.y < rect.bottom + gap.y - 1e-8 && candidate.bottom > rect.y - gap.y + 1e-8);
      },
    };
  }

  function clearY(rects, occupied, x, y, gap, direction, grid = 0) {
    while (true) {
      let next = y;
      for (const rect of rects) {
        for (const blocker of occupied.overlaps(translate(rect, x, y), gap)) {
          next = direction > 0 ? Math.max(next, blocker.bottom + gap.y - rect.y)
            : Math.min(next, blocker.y - gap.y - rect.bottom);
        }
      }
      if (Math.abs(next - y) < 1e-8) return y;
      y = grid ? (direction > 0 ? Math.ceil(next / grid) : Math.floor(next / grid)) * grid : next;
    }
  }

  function insertionObstacles(graph, footprint, x, gap) {
    const occupied = spatialIndex();
    let left = Infinity;
    let innerLeft = -Infinity;
    let right = -Infinity;
    let innerRight = Infinity;
    let height = Infinity;
    for (const rect of footprint) {
      left = Math.min(left, rect.x + x);
      innerLeft = Math.max(innerLeft, rect.x + x);
      right = Math.max(right, rect.right + x);
      innerRight = Math.min(innerRight, rect.right + x);
      height = Math.min(height, rect.bottom - rect.y);
    }
    const lanes = new Map();
    for (const node of graph.nodes) {
      if (isFrame(node)) continue;
      const rect = nodeRect(node);
      if (rect.x >= right + gap.x || rect.right <= left - gap.x) continue;
      const hitsWholeFootprint = rect.x < innerRight + gap.x && rect.right > innerLeft - gap.x;
      const lane = hitsWholeFootprint ? 'all' : `${rect.x},${rect.right}`;
      if (!lanes.has(lane)) lanes.set(lane, []);
      lanes.get(lane).push(rect);
    }
    // A vertical gap smaller than every incoming rectangle cannot be a usable slot.
    const minSlot = height + 2 * gap.y;
    for (const lane of lanes.values()) {
      lane.sort((first, second) => first.y - second.y);
      let run;
      for (const rect of lane) {
        if (run && rect.y - run.bottom < minSlot) {
          run.x = Math.min(run.x, rect.x);
          run.right = Math.max(run.right, rect.right);
          run.bottom = Math.max(run.bottom, rect.bottom);
        } else {
          if (run) occupied.add(run);
          run = rect;
        }
      }
      if (run) occupied.add(run);
    }
    return occupied;
  }

  function freeSlot(graph, parent, node, routes, preferred) {
    const gap = spacing(graph), level = Math.max(gap.x, graph.settings?.levelGap ?? 68);
    const placed = spatialIndex(), wires = spatialIndex();
    for (const other of graph.nodes) if (!isFrame(other)) placed.add(nodeRect(other));
    for (const route of routes) {
      const bounds = route.bounds;
      wires.add({ ...bounds, x: bounds.left, y: bounds.top, id: route.id, pieces: route.pieces });
    }
    const x = (parent.right + parent.x) / 2, y = middleY(parent);
    const candidates = [preferred];
    for (const extra of [0, 64, 140, 240, 380]) {
      const rx = (parent.right - parent.x + node.w) / 2 + level + extra;
      const ry = (parent.bottom - parent.y + node.h) / 2 + level + extra;
      for (let step = 0; step <= 8; step++) for (const sign of step ? [1,-1] : [1]) {
        for (const side of [1,-1]) {
          const t = step * sign / 8;
          for (const [dx,dy] of [[rx * side, ry * t], [rx * t, ry * side]]) {
            candidates.push({ x: x + dx - node.w / 2 - node.x, y: y + dy - node.h / 2 - node.y });
          }
        }
      }
    }
    const reach = delta => Math.hypot(node.x + delta.x + node.w / 2 - x, node.y + delta.y + node.h / 2 - y);
    if (reach(preferred) > reach(candidates[1]) + level) candidates.sort((a,b) => reach(a) - reach(b));
    for (const delta of candidates) {
      const box = translate(nodeRect(node), delta.x, delta.y);
      if (placed.overlaps(box, gap).length) continue;
      const region = { ...box, left: box.x, top: box.y };
      const nearby = wires.overlaps(box, { x: 14, y: 14 });
      if (nearby.some(route => route.pieces.some(piece => window.LGFPaths.intersectsBox(piece, region, 14)))) continue;
      const target = { x: (box.x + box.right) / 2, y: middleY(box) };
      const dx = target.x - x, dy = target.y - y;
      const t = Math.min((parent.right - parent.x + 20) / (2 * Math.abs(dx)), (parent.bottom - parent.y + 20) / (2 * Math.abs(dy)));
      const line = [{ x: x + dx*t, y: y + dy*t },target];
      const lane = { x: Math.min(x,target.x), y: Math.min(y,target.y), right: Math.max(x,target.x), bottom: Math.max(y,target.y) };
      if (wires.overlaps(lane, { x: 5, y: 5 }).some(route => route.pieces.some(piece => !window.LGFPaths.disjoint(piece,line,5)))) continue;
      if (placed.overlaps(lane, gap).some(r => r.id !== node.id && r.id !== parent.id &&
        window.LGFPaths.intersectsBox(line, { ...r, left:r.x, top:r.y }, 8))) continue;
      return delta;
    }
    const incoming = routes.find(r => r.edge?.kind === 'tree' && r.to?.id === parent.id);
    if (incoming && graph.settings?.autoSpace && !routes.some(r => r.from?.id === parent.id)) {
      const [a, b] = incoming.points.slice(-2);
      const dx = b.x - a.x, dy = b.y - a.y;
      const across = Math.abs(dx) > Math.abs(dy);
      return { x: x - node.w / 2 - node.x + (across ? Math.sign(dx) * ((parent.right - parent.x + node.w) / 2 + level) : 0),
        y: y - node.h / 2 - node.y + (across ? 0 : Math.sign(dy) * ((parent.bottom - parent.y + node.h) / 2 + level)) };
    }
    return preferred;
  }

  function planInsertion(graph, parentId, nodes, edges = [], routes) {
    const parent = graph.nodes.find(node => node.id === parentId);
    if (!parent || !nodes.length) return { x: 0, y: 0 };
    const footprint = nodes.filter(node => !isFrame(node)).map(nodeRect);
    if (!footprint.length) footprint.push(nodeRect(nodes[0]));

    const childIds = new Set(edges.filter(edge => edge.kind === 'tree').map(edge => edge.to));
    const first = nodes.find(node => !childIds.has(node.id)) || nodes[0];
    const left = footprint.reduce((minimum, rect) => Math.min(minimum, rect.x), Infinity);
    const parentBounds = nodeRect(parent);
    const grid = graph.settings?.snap ? Math.max(1, graph.settings.gridSize || 16) : 0;
    const levelGap = Math.max(0, graph.settings?.levelGap ?? 96);
    const column = parentBounds.right + levelGap;
    const siblings = new Set(graph.edges.filter(edge => edge.kind === 'tree' && edge.from === parentId).map(edge => edge.to));
    const siblingColumn = graph.nodes.filter(node => siblings.has(node.id)).map(node => nodeRect(node).x)
      .filter(left => left > parentBounds.right && Math.abs(left - column) <= Math.min(36, levelGap * .2))
      .sort((first, second) => Math.abs(first - column) - Math.abs(second - column))[0];
    const destination = siblingColumn ?? (grid ? Math.ceil(column / grid) * grid : column);
    const x = destination - left;
    const alignment = middleY(parentBounds) - (first.y + first.h / 2);
    const y = grid ? Math.round(alignment / grid) * grid : alignment;
    const gap = spacing(graph);
    const occupied = insertionObstacles(graph, footprint, x, gap);
    const preferred = { x, y: clearY(footprint, occupied, x, y, gap, 1, grid) };
    return routes && nodes.length === 1 ? freeSlot(graph, parentBounds, first, routes, preferred) : preferred;
  }

  function settle(graph, { scope, seeds } = {}) {
    const gap = Math.max(12, graph.settings?.nodeGap ?? 32);
    const level = Math.max(gap, graph.settings?.levelGap ?? 68);
    const linked = new Map(), roots = new Set();
    for (const { from, to, kind } of graph.edges) {
      if (!from || !to || kind !== 'tree') continue;
      if (!linked.has(from)) linked.set(from, new Set());
      linked.get(from).add(to);
    }
    for (const id of hierarchy(graph).roots) if (linked.has(id)) roots.add(id);
    const boxes = graph.nodes.filter(node => !isFrame(node) && node.kind !== 'freedraw').map(node => {
      const r = nodeRect(node);
      const fixed = isLocked(node) || scope && !scope.has(node.id);
      return { ...r, ox: r.x, oy: r.y, cx: r.x + r.right, cy: r.y + r.bottom, image: node.kind === 'image', fixed,
        weight: fixed ? 0 : roots.has(node.id) ? .025 : linked.has(node.id) ? .28 : node.kind === 'image' ? .6 : 1 };
    });
    const byId = new Map(boxes.map(r => [r.id, r]));
    const active = seeds && new Set(seeds);
    const range = level;
    function distance(a, b) {
      if (linked.get(a.id)?.has(b.id) || linked.get(b.id)?.has(a.id)) return range;
      return a.image && b.image ? Math.round(gap * .75) : gap;
    }
    function move(box, dx, dy) {
      box.x += dx; box.y += dy; box.right += dx; box.bottom += dy;
      active?.add(box.id);
    }
    if (!active) {
      const crowded = new Set(), seen = spatialIndex();
      for (const box of boxes) {
        for (const other of seen.overlaps(box, { x: range, y: range })) {
          const d = distance(box, other) - 1e-6;
          if (box.x < other.right + d && other.x < box.right + d && box.y < other.bottom + d && other.y < box.bottom + d) {
            crowded.add(box.id); crowded.add(other.id);
          }
        }
        seen.add(box);
      }
      if (!crowded.size) return new Map();
      for (const [parentId, ids] of linked) {
        const parent = byId.get(parentId);
        if (!parent || ids.size < 3) continue;
        for (const side of [-1, 1]) {
          const edge = r => side === 1 ? r.x : -r.right;
          const candidates = [...ids].map(id => byId.get(id)).filter(r => r && !r.fixed && !r.image &&
            (side === 1 ? r.x - parent.right : parent.x - r.right) > 0);
          candidates.sort((a,b) => a.oy - b.oy);
          while (candidates.length >= 3) {
            const run = [candidates.shift()];
            let lo = edge(run[0]), hi = lo;
            for (let i = 0; i < candidates.length; i++) {
              const r = candidates[i];
              if (r.y - run.at(-1).bottom > Math.max(72, gap * 2)) break;
              const v = edge(r);
              if (Math.max(hi,v) - Math.min(lo,v) > Math.min(480, 180 + ids.size * 11)) continue;
              run.push(r); hi = Math.max(hi,v); lo = Math.min(lo,v);
            }
            if (run.length < 3 || !run.some((r,i) => i && crowded.has(r.id) && r.y < run[i-1].bottom + gap - 1e-6)) continue;
            const target = run.map(edge).sort((a,b) => a-b)[run.length >> 1];
            const height = run.reduce((sum,r) => sum + r.bottom - r.y, 0) + (run.length - 1) * gap;
            let y = (run[0].y + run.at(-1).bottom - height) / 2;
            for (const r of run) {
              const i = candidates.indexOf(r);
              if (i >= 0) candidates.splice(i,1);
              move(r, (target - edge(r)) * side, y - r.y);
              y = r.bottom + gap;
            }
          }
        }
      }
    }
    for (let pass = 0; pass < 140; pass++) {
      let changed = false;
      const placed = spatialIndex();
      for (const a of boxes) {
        for (const b of placed.overlaps(a, { x: range, y: range })) {
          if (active && !active.has(a.id) && !active.has(b.id)) continue;
          const margin = distance(a, b);
          const dx = a.cx < b.cx ? a.right + margin - b.x : b.right + margin - a.x;
          const dy = a.cy < b.cy ? a.bottom + margin - b.y : b.bottom + margin - a.y;
          if (dx < 1e-6 || dy < 1e-6 || !a.weight && !b.weight) continue;
          const x = dx < dy ? (a.cx < b.cx ? -1 : 1) * (dx + .4) : 0;
          const y = dx < dy ? 0 : (a.cy < b.cy ? -1 : 1) * (dy + .4);
          const portion = a.weight / (a.weight + b.weight);
          placed.remove(b);
          if (!a.fixed) move(a, x * portion, y * portion);
          if (!b.fixed) move(b, -x * (1 - portion), -y * (1 - portion));
          placed.add(b);
          changed = true;
        }
        placed.add(a);
      }
      if (!changed) break;
    }
    const placed = spatialIndex();
    boxes.sort((a, b) => a.weight - b.weight);
    for (const a of boxes) if (a.fixed || active && !active.has(a.id)) placed.add(a);
    for (const a of boxes) {
      if (a.fixed || active && !active.has(a.id)) continue;
      const blockers = r => placed.overlaps(r, { x: range, y: range }).filter(b => {
        const pad = distance(b, a) - 1e-6;
        return r.x < b.right + pad && r.right > b.x - pad && r.y < b.bottom + pad && r.bottom > b.y - pad;
      });
      if (blockers(a).length) {
        const options = [];
        for (const [x, y] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
          let shift = 0, hits = blockers(a);
          while (hits.length) {
            for (const b of hits) {
              const delta = x > 0 ? b.right - a.x : x < 0 ? a.right - b.x : y > 0 ? b.bottom - a.y : a.bottom - b.y;
              shift = Math.max(shift, delta + distance(a, b) + .01);
            }
            hits = blockers(translate(a, x * shift, y * shift));
          }
          options.push({ x, y, shift });
        }
        const best = options.sort((a, b) => a.shift - b.shift)[0];
        move(a, best.x * best.shift, best.y * best.shift);
      }
      placed.add(a);
    }
    const deltas = new Map();
    for (const box of byId.values()) {
      const x = box.x - box.ox, y = box.y - box.oy;
      if (Math.abs(x) + Math.abs(y) > 1e-7) deltas.set(box.id, { x, y });
    }
    return deltas;
  }

  function straighten(graph, { origins, scope, focus } = {}) {
    const gap = Math.max(12, graph.settings?.nodeGap ?? 32);
    const level = Math.max(gap, graph.settings?.levelGap ?? 68);
    const clearance = Math.min(24, Math.max(12, gap * .625));
    const { parent, roots } = hierarchy(graph);
    const fixed = new Set(roots);
    const links = [], boxes = new Map();
    for (const node of graph.nodes) {
      if (isFrame(node) || ['freedraw', 'line', 'arrow'].includes(node.kind)) continue;
      const { x, y, right, bottom } = nodeRect(node);
      const w = (right - x) / 2, h = (bottom - y) / 2;
      const ref = origins?.get(node.id) || node;
      if (isLocked(node) || node.handPlaced || node.frameId || node.style?.angle || node.spoke ||
          scope && !scope.has(node.id) || origins && !origins.has(node.id)) fixed.add(node.id);
      boxes.set(node.id, { id: node.id, x: x + w, y: y + h, w, h, startX: x + w, startY: y + h,
        ox: ref.x + ref.w / 2, oy: ref.y + ref.h / 2, ow: Math.min(w, ref.w / 2), oh: Math.min(h, ref.h / 2),
        image: node.kind === 'image', degree: 0, spoke: node.spoke });
    }
    for (const edge of graph.edges) {
      const a = boxes.get(edge.from), b = boxes.get(edge.to);
      if (!a || !b || edge.kind !== 'tree' || parent.get(b.id) !== a.id || window.LGFRoutes.manualPath(edge)) {
        fixed.add(edge.from); fixed.add(edge.to);
        continue;
      }
      if (b.spoke) fixed.add(a.id);
      a.degree++; b.degree++;
      if (focus ? focus.has(edge.id) : !scope || scope.has(a.id) || scope.has(b.id)) links.push({ a, b });
    }
    if (!links.length) return new Map();
    const active = focus && new Set();
    const mark = box => { if (box.weight) active?.add(box.id); };
    const all = [...boxes.values()];
    for (const box of all) {
      box.weight = fixed.has(box.id) ? 0 : (box.image ? .65 : 1) / Math.sqrt(box.degree || 1);
    }
    const byLeft = (a, b) => a.x - a.w - b.x + b.w;
    const rightmost = new Float64Array(all.length);
    for (let pass = 0; pass < 72; pass++) {
      let moved = false;
      all.sort(byLeft);
      let right = -Infinity;
      for (let i = 0; i < all.length; i++) rightmost[i] = right = Math.max(right, all[i].x + all[i].w);
      for (const { a, b } of links) {
        const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
        if (!length) continue;
        const nx = -dy / length, ny = dx / length;
        const left = Math.min(a.x, b.x) - clearance, right = Math.max(a.x, b.x) + clearance;
        const top = Math.min(a.y, b.y) - clearance, bottom = Math.max(a.y, b.y) + clearance;
        let lo = 0, hi = all.length;
        while (lo < hi) {
          const j = (lo + hi) >> 1;
          if (rightmost[j] <= left) lo = j + 1;
          else hi = j;
        }
        for (let i = lo; i < all.length; i++) {
          const c = all[i];
          if (c.x - c.w >= right) break;
          if (c === a || c === b || c.x + c.w <= left || c.y + c.h <= top || c.y - c.h >= bottom) continue;
          const x = c.x - a.x, y = c.y - a.y, signed = x * nx + y * ny;
          const depth = clearance + c.w * Math.abs(nx) + c.h * Math.abs(ny) - Math.abs(signed);
          if (depth < .01) continue;
          const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (length * length)));
          const wa = (1 - t) * a.weight, wb = t * b.weight;
          const sum = c.weight + (1 - t) * wa + t * wb;
          if (!sum) continue;
          const offset = (depth + .1) * (signed < 0 ? -1 : 1) / sum;
          a.x -= nx * offset * wa; a.y -= ny * offset * wa;
          b.x -= nx * offset * wb; b.y -= ny * offset * wb;
          c.x += nx * offset * c.weight; c.y += ny * offset * c.weight;
          mark(a); mark(b); mark(c);
          moved = true;
        }
      }
      all.sort(byLeft);
      for (let i = 0; i < all.length; i++) {
        const a = all[i];
        for (let j = i + 1; j < all.length; j++) {
          const b = all[j];
          if (b.x - b.w >= a.x + a.w + level + 1) break;
          if (!(a.weight + b.weight)) continue;
          if (active && !active.has(a.id) && !active.has(b.id)) continue;
          const d = parent.get(a.id) === b.id || parent.get(b.id) === a.id ? level :
            a.image && b.image ? gap * .75 : gap;
          if (Math.abs(a.x - b.x) >= a.w + b.w + d || Math.abs(a.y - b.y) >= a.h + b.h + d) continue;
          const horizontal = a.ow + b.ow - Math.abs(a.ox - b.ox) < a.oh + b.oh - Math.abs(a.oy - b.oy);
          const axis = horizontal ? 'x' : 'y';
          const sign = horizontal ? a.ox > b.ox : a.oy > b.oy;
          const distance = (horizontal ? a.w + b.w : a.h + b.h) + d + .1;
          const offset = ((sign ? distance : -distance) - (a[axis] - b[axis])) / (a.weight + b.weight);
          a[axis] += a.weight * offset;
          b[axis] -= b.weight * offset;
          mark(a); mark(b);
          moved = true;
        }
      }
      if (!moved) break;
    }
    const deltas = new Map();
    for (const box of boxes.values()) {
      const x = box.x - box.startX, y = box.y - box.startY;
      if (Math.abs(x) + Math.abs(y) > 1e-6) deltas.set(box.id, { x, y });
    }
    return deltas;
  }

  function travelLimit(a, b, dx, dy, clearance) {
    const interval = (lo, hi, delta) => {
      if (!delta) return [-Infinity, Infinity];
      return delta > 0 ? [lo / delta, hi / delta] : [hi / delta, lo / delta];
    };
    const [left, right] = interval(b.x - a.right - clearance, b.right - a.x + clearance, dx);
    const [top, bottom] = interval(b.y - a.bottom - clearance, b.bottom - a.y + clearance, dy);
    const start = Math.max(left, top), end = Math.min(right, bottom);
    if (start > end || end <= 0) return 1;
    if (start < 0 && (a.x >= b.right && dx >= 0 || a.right <= b.x && dx <= 0 ||
        a.y >= b.bottom && dy >= 0 || a.bottom <= b.y && dy <= 0)) return 1;
    return Math.max(0, start);
  }

  function tightenBranches(graph, settled, scope) {
    const { nodes, order, parent, children } = hierarchy(graph);
    const gap = Math.max(12, graph.settings?.nodeGap ?? 32);
    const level = Math.max(gap, graph.settings?.levelGap ?? 68);
    const index = spatialIndex(), rects = new Map(), fixed = new Set(), aligned = new Set();
    const end = new Map();
    for (const edge of graph.edges) {
      if (edge.kind !== 'tree' || parent.get(edge.to) !== edge.from || window.LGFRoutes.manualPath(edge)) {
        fixed.add(edge.from);
        fixed.add(edge.to);
      }
    }
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i], node = nodes.get(id), delta = settled.get(id);
      const rect = translate(nodeRect(node), delta?.x || 0, delta?.y || 0);
      rects.set(id, rect);
      if (!isFrame(node)) index.add(rect);
      const kids = children.get(id) || [];
      end.set(id, kids.length ? end.get(kids.at(-1)) : i + 1);
      if (isLocked(node) || isFrame(node) || node.frameId || scope && !scope.has(id) || kids.some(c => fixed.has(c))) fixed.add(id);
      if (kids.length < 3) continue;
      for (const side of ['x', 'right']) {
        const row = kids.map(child => rects.get(child)).filter(r => side === 'x' ? r.x > rect.right : r.right < rect.x);
        row.sort((a,b) => a[side] - b[side]);
        for (let j = 2; j < row.length; j++) {
          if (row[j][side] - row[j-2][side] < 6) for (let k = j-2; k <= j; k++) aligned.add(row[k].id);
        }
      }
    }
    const deltas = new Map(settled);
    function pull(ids, dx, dy, padding, side, column) {
      const group = new Set(ids);
      const shiftX = r => side ? dx + column - r[side] : dx;
      let scale = 1;
      for (const id of ids) {
        const r = rects.get(id), x = shiftX(r);
        const sweep = { x: r.x + Math.min(0, x), y: r.y + Math.min(0, dy),
          right: r.right + Math.max(0, x), bottom: r.bottom + Math.max(0, dy) };
        for (const other of index.overlaps(sweep, { x: padding, y: padding })) {
          if (group.has(other.id)) continue;
          scale = Math.min(scale, travelLimit(r, other, x, dy, padding + .05));
          if (!scale) return;
        }
      }
      if (Math.hypot(dx, dy) * scale < 12) return;
      for (const id of ids) {
        const rect = rects.get(id), delta = deltas.get(id);
        const x = shiftX(rect) * scale, y = dy * scale;
        index.remove(rect);
        const moved = translate(rect, x, y);
        rects.set(id, moved);
        index.add(moved);
        deltas.set(id, { x: (delta?.x || 0) + x, y: (delta?.y || 0) + y });
        if (side) aligned.add(id);
      }
    }

    function pullColumn(row, hub, side) {
      if (row.length < 3) return;
      const inner = row.map(r => r[side]).sort((a, b) => a - b);
      const x = side === 'x' ? hub.right - inner[0] : hub.x - inner.at(-1);
      const y = Math.max(0, hub.y - row.at(-1).bottom) + Math.min(0, hub.bottom - row[0].y);
      const distance = Math.hypot(x, y);
      const reserve = level * Math.max(2, Math.min(10, row.length * .44));
      if (distance <= reserve) return;
      const amount = (1 - reserve / distance) * .48;
      pull(row.map(r => r.id), x * amount, y * amount, gap, side, inner[row.length >> 1]);
    }

    for (const [parentId, kids] of children) {
      if (kids.length < 3 || scope && !scope.has(parentId)) continue;
      const hub = rects.get(parentId);
      const leaves = kids.filter(id => !children.has(id) && !fixed.has(id) && nodes.get(id).kind === 'text')
        .map(id => rects.get(id)).sort((a, b) => a.y - b.y);
      for (const side of ['x', 'right']) {
        let row = [], lo = Infinity, hi = -Infinity;
        for (const r of leaves) {
          if (side === 'x' ? r.x <= hub.right : r.right >= hub.x) continue;
          const last = row.at(-1);
          if (last && (r.y < last.bottom || r.y - last.bottom > level * 2.2 ||
              Math.max(hi, r[side]) - Math.min(lo, r[side]) > gap * 6)) {
            pullColumn(row, hub, side);
            row = []; lo = Infinity; hi = -Infinity;
          }
          row.push(r);
          lo = Math.min(lo, r[side]); hi = Math.max(hi, r[side]);
        }
        pullColumn(row, hub, side);
      }
    }

    let budget = order.length * 24;
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i], parentId = parent.get(id);
      if (parentId == null || fixed.has(id) || aligned.has(id) || scope && !scope.has(parentId)) continue;
      const a = rects.get(id), b = rects.get(parentId);
      const free = Math.hypot(Math.max(a.x - b.right, b.x - a.right, 0), Math.max(a.y - b.bottom, b.y - a.bottom, 0));
      const reserve = level * Math.max(1.6, Math.min(20, children.get(parentId).length * .52));
      const step = (free - reserve) * .45;
      const stop = end.get(id), count = stop - i;
      if (step < 12 || count > budget) continue;
      budget -= count;
      const vx = (b.x + b.right - a.x - a.right) / 2, vy = middleY(b) - middleY(a);
      const amount = step / Math.hypot(vx, vy);
      const broad = count >= 10 && free > 10 * level;
      const trunk = broad && free > 32 * level;
      const lateral = trunk ? 0 : broad ? .6 : 1;
      const aspect = trunk ? 2 : 1.5;
      const dx = vx * amount * (Math.abs(vx) * aspect < Math.abs(vy) ? lateral : 1);
      const dy = vy * amount * (Math.abs(vy) * aspect < Math.abs(vx) ? lateral : 1);
      pull(order.slice(i, stop), dx, dy, Math.max(level, count > 1 ? gap * 2.5 : gap + 8));
    }
    return deltas;
  }

  function scaleSpacing(graph, factor) {
    const { nodes, roots } = hierarchy(graph);
    const root = nodes.get(roots[0]);
    const deltas = new Map();
    if (!root || !(factor > 0) || !Number.isFinite(factor)) return deltas;
    for (const node of graph.nodes) {
      if (node === root || isLocked(node) || isFrame(node) || node.frameId) continue;
      const x = (node.x - root.x + (node.w - root.w) / 2) * (factor - 1);
      const y = (node.y - root.y + (node.h - root.h) / 2) * (factor - 1);
      deltas.set(node.id, { x, y });
    }
    return deltas;
  }

  function repairSpacing(graph, seeds) {
    return settle(graph, { seeds });
  }

  function formatNodes(graph, scope) {
    return settle(graph, { scope });
  }

  window.LGFLayout = { hierarchy, inferRootEdges, branchPositions, planInsertion, repairSpacing, formatNodes,
    tightenBranches, scaleSpacing, spatialIndex, settle, straighten };
})();
