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

  function branchPositions(graph, startX, startY) {
    const tree = hierarchy(graph);
    const rowGap = graph.settings?.nodeGap ?? 44;
    const columnGap = graph.settings?.levelGap ?? 96;
    const sizes = new Map();
    const widths = [];
    const columns = [startX];
    const positions = new Map();
    for (let index = tree.order.length - 1; index >= 0; index--) {
      const id = tree.order[index];
      const node = tree.nodes.get(id);
      const level = tree.depth.get(id);
      const children = tree.children.get(id) || [];
      const childHeight = children.reduce((sum, child) => sum + sizes.get(child), 0) + rowGap * Math.max(0, children.length - 1);
      sizes.set(id, Math.max(node.h, childHeight));
      widths[level] = Math.max(widths[level] || 0, node.w);
    }
    for (let level = 1; level < widths.length; level++) columns[level] = columns[level - 1] + widths[level - 1] + columnGap;

    let top = startY;
    const stack = [];
    for (const id of tree.roots) {
      stack.push([id, top]);
      top += sizes.get(id) + rowGap * 2;
    }
    while (stack.length) {
      const [id, y] = stack.pop();
      const node = tree.nodes.get(id);
      const extent = sizes.get(id);
      positions.set(id, { x: columns[tree.depth.get(id)], y: y + (extent - node.h) / 2 });
      const children = tree.children.get(id) || [];
      const childHeight = children.reduce((sum, child) => sum + sizes.get(child), 0) + rowGap * Math.max(0, children.length - 1);
      let childY = y + (extent - childHeight) / 2;
      for (const child of children) {
        stack.push([child, childY]);
        childY += sizes.get(child) + rowGap;
      }
    }
    return positions;
  }

  const nodeRect = node => ({ id: node.id, x: node.x, y: node.y, right: node.x + node.w, bottom: node.y + node.h });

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
        const keys = tileKeys(rect, gap);
        const nearby = keys ? new Set(wide) : all;
        if (keys) for (const key of keys) for (const candidate of tiles.get(key) || []) nearby.add(candidate);
        return Array.from(nearby).filter(candidate => candidate.id !== rect.id &&
          candidate.x < rect.right + gap && candidate.right > rect.x - gap &&
          candidate.y < rect.bottom + gap && candidate.bottom > rect.y - gap);
      },
    };
  }

  function moveBelow(rect, blockers, gap) {
    const y = blockers.reduce((next, blocker) => Math.max(next, blocker.bottom + gap), rect.y);
    return { ...rect, y, bottom: y + rect.bottom - rect.y };
  }

  function repairSpacing(graph, seedIds) {
    const placed = spatialIndex();
    const gap = seedIds ? Math.min(24, (graph.settings?.nodeGap ?? 44) / 2) : graph.settings?.nodeGap ?? 44;
    const deltas = new Map();
    const rects = graph.nodes.map(nodeRect);

    if (!seedIds) {
      rects.sort((left, right) => left.y - right.y || left.x - right.x);
      for (const original of rects) {
        let rect = original;
        let blockers = placed.overlaps(rect, gap);
        while (blockers.length) {
          rect = moveBelow(rect, blockers, gap);
          blockers = placed.overlaps(rect, gap);
        }
        placed.add(rect);
        if (rect.y !== original.y) deltas.set(rect.id, { x: 0, y: rect.y - original.y });
      }
      return deltas;
    }

    const seeds = new Set(seedIds);
    const pending = spatialIndex();
    const wave = [];
    for (const rect of rects) {
      if (seeds.has(rect.id)) {
        placed.add(rect);
        wave.push(rect);
      } else pending.add(rect);
    }
    for (let index = 0; index < wave.length; index++) {
      const current = wave[index];
      for (const original of pending.overlaps(current, gap).sort((left, right) => left.y - right.y)) {
        pending.remove(original);
        let rect = moveBelow(original, [current], gap);
        let blockers = placed.overlaps(rect, gap);
        while (blockers.length) {
          rect = moveBelow(rect, blockers, gap);
          blockers = placed.overlaps(rect, gap);
        }
        placed.add(rect);
        wave.push(rect);
        deltas.set(rect.id, { x: 0, y: rect.y - original.y });
      }
    }
    return deltas;
  }

  window.LGFLayout = { hierarchy, branchPositions, repairSpacing };
})();
