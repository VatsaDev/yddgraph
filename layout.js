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
    // Upper levels separate whole subtrees and need wider routing corridors.
    const spread = level => 1 + 4 / ((level + 1) ** 2);
    const siblingGap = level => rowGap * spread(level);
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
    for (let level = 1; level < widths.length; level++) columns[level] = columns[level - 1] + widths[level - 1] + columnGap * spread(level - 1);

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

  function repairSpacing(graph, seeds) {
    return settle(graph, { seeds });
  }

  function formatNodes(graph, scope) {
    return settle(graph, { scope });
  }

  window.LGFLayout = { hierarchy, inferRootEdges, branchPositions, planInsertion, repairSpacing, formatNodes, spatialIndex, settle };
})();
