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
      const sorted = movable.map(node => bounds.get(node.id)).sort((a, b) => a.y - b.y || a.x - b.x);
      let left = Infinity;
      for (const rect of sorted) left = Math.min(left, rect.x);
      const boxes = sorted.map(rect => ({ id: rect.id, w: rect.right - rect.x, h: rect.bottom - rect.y }));
      const edges = graph.edges.filter(edge => moving.has(edge.from) && moving.has(edge.to))
        .sort((a, b) => middleY(bounds.get(a.to)) - middleY(bounds.get(b.to)));
      positions = branchPositions({ nodes: boxes, edges, settings: graph.settings }, left, sorted[0].y);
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
