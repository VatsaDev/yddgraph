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

  function constellationHierarchy(graph) {
    const base = hierarchy(graph);
    if (!base.parent.size && !graph.nodes.some(node => node.kind === 'root')) return base;
    const adjacent = new Map(graph.nodes.map(node => [node.id, []]));
    const groups = new Map();
    function representative(id) {
      let root = id;
      while (groups.has(root)) root = groups.get(root);
      while (id !== root) {
        const next = groups.get(id);
        groups.set(id, root);
        id = next;
      }
      return root;
    }
    function join(from, to) {
      const a = representative(from), b = representative(to);
      if (a === b) return;
      groups.set(b, a);
      adjacent.get(from).push(to);
      adjacent.get(to).push(from);
    }
    for (const [from, children] of base.children) for (const to of children) join(from, to);
    // A real cross-link between two imported trees can position them together without changing its type or arrowheads.
    for (const edge of graph.edges) {
      if (adjacent.has(edge.from) && adjacent.has(edge.to)) join(edge.from, edge.to);
    }

    const roots = base.roots.slice().sort((first, second) =>
      Number(base.nodes.get(second).kind === 'root') - Number(base.nodes.get(first).kind === 'root'));
    const edges = [];
    const visited = new Set();
    for (const root of roots) {
      if (visited.has(root)) continue;
      const queue = [root];
      visited.add(root);
      for (let i = 0; i < queue.length; i++) {
        for (const child of adjacent.get(queue[i])) {
          if (visited.has(child)) continue;
          visited.add(child);
          queue.push(child);
          edges.push({ from: queue[i], to: child, kind: 'tree' });
        }
      }
    }
    return hierarchy({ nodes: graph.nodes, edges });
  }

  const TAU = Math.PI * 2;

  function variation(id, seed) {
    let hash = seed;
    for (const char of String(id)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    hash ^= hash >>> 15;
    hash = Math.imul(hash, 0x85ebca6b);
    return ((hash ^ hash >>> 13) >>> 0) / 4294967296;
  }

  function segmentBox(from, to, padding, id) {
    return { id, x: Math.min(from.x, to.x) - padding, y: Math.min(from.y, to.y) - padding,
      right: Math.max(from.x, to.x) + padding, bottom: Math.max(from.y, to.y) + padding };
  }

  function segmentCrosses(from, to, box, padding) {
    let enter = 0, exit = 1;
    for (const [a, b, min, max] of [
      [from.x, to.x, box.x - padding, box.right + padding],
      [from.y, to.y, box.y - padding, box.bottom + padding],
    ]) {
      const shift = b - a;
      if (Math.abs(shift) < 1e-8) {
        if (a < min || a > max) return false;
        continue;
      }
      const first = (min - a) / shift, second = (max - a) / shift;
      enter = Math.max(enter, Math.min(first, second));
      exit = Math.min(exit, Math.max(first, second));
      if (enter > exit) return false;
    }
    return true;
  }

  function segmentsCross(a, b, c, d) {
    const side = (from, to, point) => (to.x - from.x) * (point.y - from.y) - (to.y - from.y) * (point.x - from.x);
    return side(a, b, c) * side(a, b, d) < -1e-8 && side(c, d, a) * side(c, d, b) < -1e-8;
  }

  function growBranch(tree, root, bearing, subtreeSizes, gap, levelGap) {
    const boxes = new Map();
    const placed = spatialIndex();
    const corridors = spatialIndex();
    const clearance = { x: gap, y: gap };
    const corridorWidth = Math.min(14, gap / 3);
    const pointBox = (node, point) => ({ id: node.id, x: point.x - node.w / 2, y: point.y - node.h / 2,
      right: point.x + node.w / 2, bottom: point.y + node.h / 2 });
    const reach = (node, dx, dy) => Math.min(node.w / (2 * Math.abs(dx)), node.h / (2 * Math.abs(dy)));

    function place(id, center, from) {
      const rect = pointBox(tree.nodes.get(id), center);
      boxes.set(id, rect);
      placed.add(rect);
      if (from) corridors.add({ ...segmentBox(from, center, corridorWidth, id), from, to: center });
    }

    const origin = { x: 0, y: 0 };
    place(root, origin);
    const inbound = { x: -Math.cos(bearing) * 1e5, y: -Math.sin(bearing) * 1e5 };
    corridors.add({ ...segmentBox(inbound, origin, corridorWidth, root), from: inbound, to: origin });
    const queue = [{ id: root, center: origin, bearing }];
    for (let index = 0; index < queue.length; index++) {
      const { id, center, bearing: outward } = queue[index];
      const children = tree.children.get(id) || [];
      if (!children.length) continue;
      const depth = tree.depth.get(id);
      const parent = tree.nodes.get(id);
      const heading = outward + (variation(id, 2957) - .5) * .75;
      const fan = Math.min(4.55, 2.1 + .46 * children.length);
      const weights = children.map(child => (1 + .34 * Math.sqrt(subtreeSizes.get(child))) *
        (.84 + .32 * variation(child, 6047)));
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      let angle = heading - fan / 2;
      const slots = children.map((child, index) => {
        const width = fan * weights[index] / total;
        const preferred = angle + width * (.30 + .40 * variation(child, 9133));
        angle += width;
        return { child, width, preferred, index };
      }).sort((a, b) => subtreeSizes.get(b.child) - subtreeSizes.get(a.child));
      for (const { child, width, preferred, index: slot } of slots) {
        const node = tree.nodes.get(child);
        const size = subtreeSizes.get(child);
        const smallLeaf = size === 1 && node.w < 315 && node.h < 90;
        // Interleave near and far leaves. Leave more room for hubs with descendants.
        const layer = smallLeaf && children.length >= 5 && slot % 3 === 1 ? gap * 1.15 : 0;
        const familySpace = smallLeaf ? Math.max(gap, levelGap * .54) : levelGap * (.78 + 1.12 / (depth + 1));
        const room = size === 1 ? 0 : Math.sqrt(size) * gap * .55;
        const radius = familySpace * (.86 + .28 * variation(child, 97)) + room + layer;
        const direction = variation(child, 877) < .5 ? -1 : 1;
        let destination, crossingFallback;

        for (let step = 0; step < 22 && !destination; step++) {
          if (step >= 5 && crossingFallback) {
            destination = crossingFallback;
            break;
          }
          const turnRange = Math.min(1.52, Math.max(.24, width * .36) + step * .125);
          for (const turn of [0, .32, -.32, .65, -.65, 1, -1]) {
            const heading = preferred + turnRange * turn * direction;
            const dx = Math.cos(heading), dy = Math.sin(heading);
            const length = radius + reach(parent, dx, dy) + reach(node, dx, dy) +
              step * (Math.max(gap * .53, levelGap * .20) + step * 1.5);
            const next = { x: center.x + dx * length, y: center.y + dy * length };
            // Give the incoming line a corridor into this little system.
            if (step < 18 && next.x * Math.cos(bearing) + next.y * Math.sin(bearing) < -Math.min(radius * .55, levelGap * 1.6)) continue;
            const rect = pointBox(node, next);
            if (placed.overlaps(rect, clearance).length) continue;
            if (corridors.overlaps(rect, clearance).some(line => segmentCrosses(line.from, line.to, rect, corridorWidth))) continue;
            const path = segmentBox(center, next, corridorWidth, child);
            if (placed.overlaps(path, clearance).some(other => other.id !== id &&
                segmentCrosses(center, next, other, corridorWidth))) continue;
            if (corridors.overlaps(path, clearance).some(line => segmentsCross(center, next, line.from, line.to))) {
              crossingFallback ??= next;
              continue;
            }
            destination = next;
            break;
          }
        }

        destination ??= crossingFallback;
        if (!destination) {
          const dx = Math.cos(preferred), dy = Math.sin(preferred);
          const length = radius + reach(parent, dx, dy) + reach(node, dx, dy);
          const x = center.x + dx * length, y = center.y + dy * length;
          const footprint = pointBox(node, { x, y });
          const down = clearY([footprint], placed, 0, 0, clearance, 1);
          const up = clearY([footprint], placed, 0, 0, clearance, -1);
          destination = { x, y: y + (Math.abs(up) < down ? up : down) };
        }

        place(child, destination, center);
        queue.push({ id: child, center: destination,
          bearing: Math.atan2(destination.y - center.y, destination.x - center.x) });
      }
    }
    return boxes;
  }

  function constellation(tree, root, subtreeSizes, subtreeAreas, gap, levelGap) {
    const { w, h } = tree.nodes.get(root);
    const rootBox = { id: root, x: -w / 2, y: -h / 2, right: w / 2, bottom: h / 2 };
    const positions = new Map([[root, rootBox]]);
    const children = tree.children.get(root) || [];
    if (!children.length) return positions;

    const placed = spatialIndex();
    const spokes = [];
    placed.add(rootBox);
    const heading = variation(root, 2357) * TAU;
    const weights = children.map(id => (2 + Math.sqrt(subtreeSizes.get(id)) * .46 +
      Math.sqrt(subtreeAreas.get(id)) / 290) * (.89 + .22 * variation(id, 2671)));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const padding = { x: gap * 1.3, y: gap * 1.3 };
    let sweep = heading - Math.PI;
    const sectors = children.map((child, i) => {
      const width = TAU * weights[i] / total;
      const angle = sweep + width * (.40 + .20 * variation(child, 1171));
      sweep += width;
      return { child, width, angle };
    }).sort((a, b) => subtreeAreas.get(b.child) - subtreeAreas.get(a.child));
    const offsets = [0, -.12, .12, -.24, .24, -.36, .36];
    const origin = { x: 0, y: 0 };
    const step = Math.max(gap, levelGap * .55);
    for (const { child, width, angle } of sectors) {
      const dx = Math.cos(angle), dy = Math.sin(angle);
      const branch = growBranch(tree, child, angle, subtreeSizes, gap, levelGap);
      const leaves = [...branch.values()].filter(box => box.id !== child);
      const footprint = [...branch.values()];
      const half = Math.min(1.45, width * .59 + .075);
      // Reserve room for the whole branch near the root. Descendants keep their local spacing.
      const acrossRatio = Math.tan(half);
      const single = footprint.length === 1;
      let radius = levelGap * ((single ? .85 : 2.1) + .32 * variation(child, 6229)) +
        Math.abs(dx) * w / 2 + Math.abs(dy) * h / 2;
      for (const box of footprint) {
        const x = (box.x + box.right) / 2, y = (box.y + box.bottom) / 2;
        const bw = (box.right - box.x) / 2 + gap / 2, bh = (box.bottom - box.y) / 2 + gap / 2;
        const front = x * dx + y * dy - Math.abs(dx) * bw - Math.abs(dy) * bh;
        const across = Math.abs(y * dx - x * dy) + Math.abs(dy) * bw + Math.abs(dx) * bh;
        radius = Math.max(radius, across / acrossRatio * .28 - front, -front + levelGap * (single ? .65 : 1.25));
      }
      for (let attempt = 0; ; attempt++) {
        const length = radius + Math.floor(attempt / offsets.length) * step;
        const bearing = angle + offsets[attempt % offsets.length] * width;
        const center = { x: Math.cos(bearing) * length, y: Math.sin(bearing) * length };
        const boxes = footprint.map(box => translate(box, center.x, center.y));
        if (boxes.some(box => placed.overlaps(box, padding).length ||
            spokes.some(end => segmentCrosses(origin, end, box, gap / 3)))) continue;
        const line = segmentBox(origin, center, gap / 2, child);
        if (attempt < 6 * offsets.length && (placed.overlaps(line, padding).some(box =>
          box.id !== root && segmentCrosses(origin, center, box, gap / 3)) || leaves.some(box =>
          segmentCrosses({ x: -center.x, y: -center.y }, origin, box, gap / 3)))) {
          // A little extra length opens the lane for separate systems when their envelopes graze.
          continue;
        }
        for (const box of boxes) {
          placed.add(box);
          positions.set(box.id, box);
        }
        spokes.push(center);
        break;
      }
    }
    return positions;
  }

  function radialPositions(graph) {
    const tree = constellationHierarchy(graph);
    if (!tree.parent.size) return new Map();
    const gap = Math.max(12, graph.settings?.nodeGap ?? 44);
    const levelGap = Math.max(24, graph.settings?.levelGap ?? 96);
    const subtreeSizes = new Map();
    const subtreeAreas = new Map();
    for (let i = tree.order.length - 1; i >= 0; i--) {
      const id = tree.order[i];
      const { w, h } = tree.nodes.get(id);
      const children = tree.children.get(id) || [];
      subtreeSizes.set(id, children.reduce((sum, child) => sum + subtreeSizes.get(child), 1));
      subtreeAreas.set(id, children.reduce((sum, child) => sum + subtreeAreas.get(child), (w + gap) * (h + gap)));
    }
    const explicit = id => Number(tree.nodes.get(id).kind === 'root' && subtreeSizes.get(id) > 1);
    const parts = tree.roots.slice().sort((a, b) => explicit(b) - explicit(a) || subtreeSizes.get(b) - subtreeSizes.get(a));
    const root = parts[0];
    const central = tree.nodes.get(root);
    const origin = { x: central.x + central.w / 2, y: central.y + central.h / 2 };
    const core = constellation(tree, root, subtreeSizes, subtreeAreas, gap, levelGap);
    const placed = spatialIndex();
    const corridors = spatialIndex();
    const positions = new Map();
    const corridor = Math.min(18, gap * .45);
    const center = box => ({ x: (box.x + box.right) / 2, y: (box.y + box.bottom) / 2 });
    function place(boxes, x, y) {
      for (const box of boxes.values()) {
        const rect = translate(box, x, y);
        placed.add(rect);
        positions.set(rect.id, { x: rect.x, y: rect.y });
        const parent = boxes.get(tree.parent.get(rect.id));
        if (!parent) continue;
        const from = center(translate(parent, x, y)), to = center(rect);
        corridors.add({ ...segmentBox(from, to, corridor, rect.id), from, to });
      }
    }
    place(core, origin.x, origin.y);

    const padding = { x: gap * 2, y: gap * 2 };
    const spread = [...core.values()].reduce((size, box) => ({
      x: Math.max(size.x, Math.abs(box.x), Math.abs(box.right)), y: Math.max(size.y, Math.abs(box.y), Math.abs(box.bottom)),
    }), { x: levelGap, y: levelGap });
    const small = levelGap + gap * 2;
    for (const id of parts.slice(1)) {
      const boxes = constellation(tree, id, subtreeSizes, subtreeAreas, gap, levelGap);
      const footprint = [...boxes.values()];
      const initial = variation(id, 1419) * TAU;
      for (let attempt = 0; ; attempt++) {
        // Pack other components as whole groups around the main tree, using open pockets on several bearings.
        const bearing = initial + (attempt % 16) * 2.3999632297;
        const scale = .42 + Math.floor(attempt / 16) * .12;
        const x = origin.x + Math.cos(bearing) * (spread.x + small) * scale;
        const y = origin.y + Math.sin(bearing) * (spread.y + small) * scale;
        if (footprint.some(box => {
          const rect = translate(box, x, y);
          return placed.overlaps(rect, padding).length ||
            corridors.overlaps(rect, padding).some(line => segmentCrosses(line.from, line.to, rect, corridor));
        })) continue;
        place(boxes, x, y);
        break;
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

  function planInsertion(graph, parentId, nodes, edges = []) {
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
    return { x, y: clearY(footprint, occupied, x, y, gap, 1, grid) };
  }

  function repairSpacing(graph, seedIds) {
    const placed = spatialIndex();
    const gap = spacing(graph);
    const deltas = new Map();
    const nodes = graph.nodes.filter(node => !isFrame(node));
    const rects = nodes.map(nodeRect);
    const locked = new Set(nodes.filter(isLocked).map(node => node.id));

    if (!seedIds) {
      for (const rect of rects) if (locked.has(rect.id)) placed.add(rect);
      rects.sort((left, right) => left.y - right.y || left.x - right.x);
      for (const original of rects) {
        if (locked.has(original.id)) continue;
        const y = clearY([original], placed, 0, 0, gap, 1);
        placed.add(translate(original, 0, y));
        if (y) deltas.set(original.id, { x: 0, y });
      }
      return deltas;
    }

    const seeds = new Set(seedIds);
    if (!seeds.size) return deltas;
    const { parent } = hierarchy(graph);
    const ancestors = new Set();
    for (const seed of seeds) {
      for (let id = parent.get(seed); id != null && !ancestors.has(id); id = parent.get(id)) ancestors.add(id);
    }
    const pending = spatialIndex();
    const footprint = [];
    for (const rect of rects) {
      if (seeds.has(rect.id)) footprint.push(rect);
      else if (ancestors.has(rect.id) || locked.has(rect.id)) placed.add(rect);
      else pending.add(rect);
    }
    // Move the seed as a unit if it overlaps an ancestor or locked node.
    let seedY = 0;
    if (footprint.length && !footprint.some(rect => locked.has(rect.id))) {
      const down = clearY(footprint, placed, 0, 0, gap, 1);
      if (down) {
        const up = clearY(footprint, placed, 0, 0, gap, -1);
        seedY = Math.abs(up) < down ? up : down;
      }
    }
    const wave = footprint.map(original => {
      const rect = translate(original, 0, seedY);
      placed.add(rect);
      if (seedY) deltas.set(rect.id, { x: 0, y: seedY });
      return { rect, direction: 0 };
    });
    for (let index = 0; index < wave.length; index++) {
      const { rect: current, direction } = wave[index];
      const center = middleY(current);
      const blockers = pending.overlaps(current, gap);
      blockers.sort((left, right) => Math.abs(middleY(left) - center) - Math.abs(middleY(right) - center));
      for (const original of blockers) {
        pending.remove(original);
        const push = direction || (middleY(original) < center ? -1 : 1);
        const y = clearY([original], placed, 0, 0, gap, push);
        const rect = translate(original, 0, y);
        placed.add(rect);
        wave.push({ rect, direction: push });
        if (y) deltas.set(rect.id, { x: 0, y });
      }
    }
    return deltas;
  }

  function formatNodes(graph, selectedIds, arrange = true) {
    const selected = selectedIds ? new Set(selectedIds) : null;
    const nodes = graph.nodes.filter(node => !isFrame(node));
    const movable = nodes.filter(node => (!selected || selected.has(node.id)) && !isLocked(node));
    if (!movable.length) return new Map();

    const bounds = new Map(movable.map(node => [node.id, nodeRect(node)]));
    const moving = new Set(bounds.keys());
    const placed = spatialIndex();
    for (const node of nodes) if (!moving.has(node.id)) placed.add(nodeRect(node));

    let positions = new Map();
    if (arrange) {
      const boxes = movable.map(node => {
        const { id, x, y, right, bottom } = bounds.get(node.id);
        return { id, kind: node.kind, x, y, w: right - x, h: bottom - y };
      });
      const edges = graph.edges.filter(edge => moving.has(edge.from) && moving.has(edge.to));
      positions = radialPositions({ nodes: boxes, edges, settings: graph.settings });
    }

    const onCanvas = [];
    for (const original of bounds.values()) {
      const position = positions.get(original.id);
      onCanvas.push({ original, target: position ? translate(original, position.x - original.x, position.y - original.y) : original });
    }
    onCanvas.sort((a, b) => a.target.y - b.target.y || a.target.x - b.target.x);
    const gap = spacing(graph);
    const deltas = new Map();
    for (const { original, target } of onCanvas) {
      const shift = clearY([target], placed, 0, 0, gap, 1);
      placed.add(translate(target, 0, shift));
      const x = target.x - original.x;
      const y = target.y - original.y + shift;
      if (Math.abs(x) > 1e-8 || Math.abs(y) > 1e-8) deltas.set(original.id, { x, y });
    }
    return deltas;
  }

  window.LGFLayout = { hierarchy, inferRootEdges, branchPositions, planInsertion, repairSpacing, formatNodes, spatialIndex };
})();
