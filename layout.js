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

  function inferRootEdges(graph, selected) {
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
    const queue = graph.nodes.filter(node => node.kind === 'root' && !parent.has(node.id) &&
      !children.has(node.id) && (!selected || selected.has(node.id))).map(node => node.id);
    for (let index = 0; index < queue.length; index++) {
      for (const edge of outgoing.get(queue[index]) || []) {
        if (parent.has(edge.to) || children.has(edge.to) || nodes.get(edge.to).kind === 'root') continue;
        inferred.add(edge.id);
        parent.set(edge.to, edge.from);
        queue.push(edge.to);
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

  function radialTree(tree, root, gap, levelGap) {
    const turn = Math.PI * 2;
    const order = [root];
    const levels = [];
    const ink = new Map(), padded = new Map(), branchOf = new Map();
    for (let index = 0; index < order.length; index++) {
      const id = order[index];
      const level = tree.depth.get(id);
      const { w, h } = tree.nodes.get(id);
      (levels[level] ||= []).push(id);
      ink.set(id, Math.hypot(w, h) / 2);
      padded.set(id, Math.hypot(w + gap, h + gap) / 2);
      for (const child of tree.children.get(id) || []) {
        branchOf.set(child, id === root ? child : branchOf.get(id));
        order.push(child);
      }
    }

    const branches = tree.children.get(root) || [];
    const seam = -Math.PI / 2;
    const branchGap = branches.length > 1 ? Math.min(.1, .78 / branches.length) : 0;
    const usable = turn - branches.length * branchGap;
    const thickness = levels.map(ids => ids.reduce((largest, id) => Math.max(largest, ink.get(id)), 0));
    const branchIndex = new Map(branches.map((id, index) => [id, index]));
    const rings = levels.slice(1).map(ids => {
      const groups = new Map();
      for (const id of ids) {
        const branch = branchIndex.get(branchOf.get(id));
        if (!groups.has(branch)) groups.set(branch, []);
        groups.get(branch).push(id);
      }
      return [...groups].map(([branch, ids]) => ({ branch, ids }));
    });
    const preferences = branches.map(() => 0);
    for (const ring of rings) {
      const weights = ring.map(({ ids }) => ids.reduce((total, id) => total + padded.get(id), 0));
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      ring.forEach(({ branch }, index) => { preferences[branch] += weights[index] / total; });
    }
    const shares = preferences.map(value => .35 / branches.length + .65 * value / rings.length);
    const priorShares = [0];
    for (const share of shares) priorShares.push(priorShares.at(-1) + share);
    const radii = [0];
    const angles = new Map([[root, 0]]);
    for (const [index, groups] of rings.entries()) {
      const level = index + 1;
      const gaps = groups.map(({ ids }) => ids.map((id, i) =>
        i && tree.parent.get(id) !== tree.parent.get(ids[i - 1]) ? gap : 0));
      const size = (id, radius) => 2 * Math.asin(Math.min(1, padded.get(id) / radius));
      const measure = radius => groups.map(({ ids }, g) => ids.reduce((total, id, i) =>
        total + size(id, radius) + gaps[g][i] / radius, 0));
      const available = usable - .24;
      const fits = radius => measure(radius).reduce((sum, width) => sum + width, 0) <= available;
      const depthGap = levelGap * (1 + 3 / (level ** 1.5));
      let low = radii[index] + thickness[index] + thickness[level] + depthGap;
      if (level === 1 && levels[2]) {
        const nextWidth = levels[2].reduce((total, id) => total + 2 * padded.get(id), 0);
        low = Math.max(low, .38 * nextWidth / available);
      }
      let high = low;
      while (!fits(high)) high *= 2;
      for (let iteration = 0; iteration < 20 && high - low > .015; iteration++) {
        const middle = (high + low) / 2;
        if (fits(middle)) high = middle;
        else low = middle;
      }
      radii[level] = high;

      const widths = measure(high);
      const spare = usable - widths.reduce((sum, width) => sum + width, 0);
      let used = 0;
      for (const [g, { branch, ids }] of groups.entries()) {
        const start = seam + branchGap * (branch + .5) + spare * priorShares[branch] + used;
        const room = spare * shares[branch];
        const center = start + (widths[g] + room) / 2;
        let offset = 0, next = start;
        for (const [i, id] of ids.entries()) {
          const width = size(id, high);
          const earliest = next + gaps[g][i] / high + width / 2;
          const target = level === 1 ? center : angles.get(tree.parent.get(id));
          // Slide the ordered nodes toward their parents without spending the same gap twice.
          offset = Math.max(offset, Math.min(room, target - earliest));
          angles.set(id, earliest + offset);
          next = earliest + width / 2;
        }
        used += widths[g];
      }
    }

    return new Map(order.map(id => {
      const angle = angles.get(id);
      const radius = radii[tree.depth.get(id)];
      const { w, h } = tree.nodes.get(id);
      return [id, { x: radius * Math.cos(angle) - w / 2, y: radius * Math.sin(angle) - h / 2 }];
    }));
  }

  function radialPositions(graph) {
    const tree = hierarchy(graph);
    const rowGap = Math.max(12, graph.settings?.nodeGap ?? 44);
    const levelGap = Math.max(24, graph.settings?.levelGap ?? 96);
    const gutter = Math.max(85, levelGap * 2);
    const measure = positions => {
      const rect = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
      for (const [id, { x, y }] of positions) {
        const { w, h } = tree.nodes.get(id);
        rect.left = Math.min(rect.left, x);
        rect.right = Math.max(rect.right, x + w);
        rect.top = Math.min(rect.top, y);
        rect.bottom = Math.max(rect.bottom, y + h);
      }
      return rect;
    };
    const parts = tree.roots.map(root => {
      const positions = radialTree(tree, root, rowGap, levelGap);
      return { root, positions, bounds: measure(positions) };
    }).sort((a, b) => b.positions.size - a.positions.size);
    if (!parts.length || parts[0].positions.size === 1) return new Map();
    const [main, ...others] = parts;
    const root = tree.nodes.get(main.root);
    const centerX = root.x + root.w / 2;
    const centerY = root.y + root.h / 2;
    const positions = new Map();
    const place = (component, x, y) => {
      for (const [id, point] of component.positions) positions.set(id, { x: x + point.x, y: y + point.y });
    };
    place(main, centerX, centerY);
    const left = centerX + main.bounds.left;
    const right = centerX + main.bounds.right;
    let x = left, y = centerY + main.bounds.bottom + gutter, height = 0;
    for (const part of others) {
      const width = part.bounds.right - part.bounds.left;
      if (x > left && x + width > right) { x = left; y += height + gutter; height = 0; }
      place(part, x - part.bounds.left, y - part.bounds.top);
      x += width + gutter;
      height = Math.max(height, part.bounds.bottom - part.bounds.top);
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
          candidate.x < rect.right + gap.x && candidate.right > rect.x - gap.x &&
          candidate.y < rect.bottom + gap.y && candidate.bottom > rect.y - gap.y);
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
        return { id, x, y, w: right - x, h: bottom - y };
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

  window.LGFLayout = { hierarchy, inferRootEdges, branchPositions, planInsertion, repairSpacing, formatNodes };
})();
