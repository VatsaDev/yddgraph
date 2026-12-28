(() => {
  'use strict';

  const invalidEdge = edge => edge.from == null || edge.to == null || edge.from === edge.to;
  const locked = item => item.locked ?? item.source?.locked;
  const frame = node => node.kind === 'frame' || node.kind === 'magicframe';
  const original = node => node.source?.type && Number.isFinite(node.source.x) && Number.isFinite(node.source.y)
    ? { x: node.source.x, y: node.source.y, w: node.source.width || node.w, h: node.source.height || node.h } : null;

  function forest(graph) {
    const nodes = new Map(graph.nodes.filter(node => !frame(node)).map(node => [node.id, node]));
    const directed = window.LGFLayout.hierarchy({ nodes: [...nodes.values()], edges: graph.edges });
    const adjacent = new Map([...nodes].map(([id]) => [id, []]));
    for (const edge of graph.edges) {
      if (invalidEdge(edge) || !adjacent.has(edge.from) || !adjacent.has(edge.to)) continue;
      adjacent.get(edge.from).push(edge);
      adjacent.get(edge.to).push(edge);
    }
    const order = [...nodes.values()].sort((a, b) => {
      const score = node => Number(node.kind === 'root') * 1e5 +
        (directed.parent.has(node.id) ? 0 : 1e3 + (directed.children.get(node.id)?.length || 0));
      return score(b) - score(a);
    });
    const visited = new Set();
    const components = [];
    const children = new Map();
    const parent = new Map();
    const edges = new Map();
    for (const root of order) {
      if (visited.has(root.id)) continue;
      const ids = [root.id];
      visited.add(root.id);
      for (let index = 0; index < ids.length; index++) {
        const id = ids[index];
        const neighbors = adjacent.get(id).slice().sort((a, b) => Number(b.kind === 'tree') - Number(a.kind === 'tree'));
        for (const edge of neighbors) {
          const child = edge.from === id ? edge.to : edge.from;
          if (visited.has(child)) continue;
          visited.add(child);
          ids.push(child);
          parent.set(child, id);
          edges.set(child, edge);
          if (!children.has(id)) children.set(id, []);
          children.get(id).push(child);
        }
      }
      components.push(ids);
    }
    components.sort((a, b) => b.length - a.length);
    return { components, nodes, parent, children, edges };
  }

  function distanceBetween(a, b) {
    return Math.hypot(Math.max(a.x - b.x - b.w, b.x - a.x - a.w, 0),
      Math.max(a.y - b.y - b.h, b.y - a.y - a.h, 0));
  }

  function rootOrphans(graph) {
    if (graph.extras?.source !== 'excalidraw') return [];
    const tree = forest(graph);
    if (tree.components.length < 2 || tree.components[0].length < 2) return [];
    const originalNodes = new Map([...tree.nodes].map(([id, node]) => [id, original(node)]).filter(([, box]) => box));
    const usedIds = new Set(graph.edges.map(edge => edge.id));
    const attached = new Set(tree.components[0]);
    const inferred = [];
    for (const component of tree.components.slice(1)) {
      const [child] = component;
      const box = originalNodes.get(child);
      if (!box) continue;
      const nearby = [...attached].filter(id => originalNodes.has(id)).map(id => ({
        id, distance: distanceBetween(box, originalNodes.get(id)),
      })).sort((a, b) => a.distance - b.distance).slice(0, 6);
      const votes = new Map();
      for (const [index, sample] of nearby.entries()) {
        const weight = 1 / (85 + sample.distance) / (1 + index * .2);
        const parent = tree.parent.get(sample.id);
        const hub = tree.children.has(sample.id) ? sample.id : parent;
        if (!hub) continue;
        votes.set(hub, (votes.get(hub) || 0) + weight);
        if (parent && parent !== hub) votes.set(parent, (votes.get(parent) || 0) + weight * .35);
      }
      const from = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] || tree.components[0][0];
      let id = 'layout-parent:' + child;
      while (usedIds.has(id)) id += ':';
      usedIds.add(id);
      inferred.push({ id, from, to: child, kind: 'tree', label: '', color: '#656565', inferred: 'original-position' });
      tree.parent.set(child, from);
      for (const member of component) attached.add(member);
    }
    return inferred;
  }

  function directedEdges(graph) {
    const tree = forest(graph);
    const overrides = new Map();
    for (const [child, edge] of tree.edges) {
      if (locked(edge)) continue;
      if (edge.to === child) {
        if (edge.kind !== 'tree') overrides.set(edge.id, { ...edge, kind: 'tree' });
      } else {
        const style = edge.style || { endArrowhead: 'arrow' };
        const reverse = points => points?.slice().reverse();
        overrides.set(edge.id, { ...edge, from: edge.to, to: edge.from, kind: 'tree',
          style: { ...style, startArrowhead: style.endArrowhead, endArrowhead: style.startArrowhead },
          points: reverse(edge.points), waypoints: reverse(edge.waypoints),
          anchors: edge.anchors && { from: edge.anchors.to, to: edge.anchors.from },
          freeFrom: edge.freeTo, freeTo: edge.freeFrom, layoutPath: undefined });
      }
    }
    return overrides;
  }

  function spacingTree(graph) {
    const extra = rootOrphans(graph);
    if (!extra.length) return graph;
    const joined = { ...graph, edges: [...graph.edges, ...extra] };
    const directed = directedEdges(joined);
    return { ...joined, edges: joined.edges.map(edge => directed.get(edge.id) || edge) };
  }

  function savedSpacing(graph, fonts) {
    if (graph.settings?.autoSpace === false || graph.extras?.source !== 'excalidraw' ||
        graph.extras.drawingLayout || graph.extras.straightened) return;
    const origins = new Map(), fixed = new Set();
    for (const edge of graph.edges) {
      for (const side of ['from', 'to']) {
        const id = edge[side], rect = edge.layoutPath?.[side];
        if (edge.kind !== 'tree' || !Array.isArray(rect) || rect.length < 4 || !rect.slice(0, 4).every(Number.isFinite) ||
            rect[2] <= 0 || rect[3] <= 0 || rect[4] || window.LGFRoutes.manualPath(edge)) {
          fixed.add(id);
          continue;
        }
        const [x, y, w, h] = rect;
        origins.set(id, { x, y, w, h });
      }
    }
    if (!origins.size) return;
    const base = window.LGFText.baseSize(graph);
    let changed = false;
    for (const node of graph.nodes) {
      const ref = origins.get(node.id);
      if (!ref) continue;
      if (fixed.has(node.id) || locked(node) || node.handPlaced || node.frameId || node.spoke ||
          node.style?.angle || !['text','image'].includes(node.kind)) {
        origins.delete(node.id);
        continue;
      }
      const size = node.kind === 'text' ? window.LGFText.preferredBox(node, fonts.get(node.id), base) : node;
      ref.width = size.w; ref.height = size.h;
      if (Math.abs(ref.w - node.w) > .01 || Math.abs(ref.h - node.h) > .01) changed = true;
    }
    if (changed) return { origins, settings: graph.settings };
  }

  function restoreDrawing(graph) {
    if (graph.extras?.source !== 'excalidraw' || graph.extras?.drawingLayout ||
        !graph.edges.some(edge => edge.layoutPath)) return graph;
    const continuations = new Map(), marked = new Set(), removed = new Set();
    const manual = new Set();
    for (const edge of graph.edges) {
      if (edge.textContinuation) continuations.set(edge.from, edge.to);
      else { manual.add(edge.from); manual.add(edge.to); }
    }
    const map = new Map(graph.nodes.map(node => [node.id, node]));
    const text = n => n.label + (n.body ? '\n' + n.body : '');
    const normalize = value => value.replace(/\s+/g, ' ').trim();
    const nodes = graph.nodes.map(node => {
      const box = original(node);
      if (!box || locked(node) || frame(node)) return node;
      const source = node.source.originalText ?? node.source.text;
      if (node.kind === 'text' && typeof source === 'string') {
        let merged = text(node);
        const ids = new Set();
        for (let id = continuations.get(node.id); id && !ids.has(id); id = continuations.get(id)) {
          const child = map.get(id);
          if (!child || child.continuationOf !== node.id || manual.has(id) || locked(child) || child.link || child.assetId) break;
          ids.add(id);
          merged += '\n' + text(child);
        }
        if (normalize(merged) === normalize(source) ||
            ids.size && /^\s*https?:\/\//.test(source) && merged.replace(/\s/g, '') === source.replace(/\s/g, '')) {
          for (const id of ids) removed.add(id);
          const [label, ...body] = source.split('\n');
          node = { ...node, label, body: body.join('\n') };
        }
      }
      marked.add(node.id);
      return { ...node, ...box };
    }).filter(node => !removed.has(node.id));
    const projected = new Map(nodes.map(node => [node.id, node]));
    for (const node of nodes) {
      const parent = projected.get(node.continuationOf);
      if (!parent || !marked.has(parent.id) || locked(node)) continue;
      const old = map.get(parent.id);
      projected.set(node.id, { ...node, x: parent.x + node.x - old.x, y: parent.y + node.y - old.y });
    }
    const edges = graph.edges.filter(e => !removed.has(e.from) && !removed.has(e.to)).map(edge => {
      if (!edge.layoutPath || locked(edge)) return edge;
      const { layoutPath, ...rest } = edge;
      if (!rest.points && !rest.waypoints && rest.source?.points?.length > 2) {
        rest.points = window.LGFFormats.absolutePath(rest.source);
        if (rest.source.endBinding?.elementId === rest.from || rest.source.startBinding?.elementId === rest.to) rest.points.reverse();
      }
      return rest;
    });
    return { ...graph, nodes: [...projected.values()], edges, extras: { ...graph.extras, drawingLayout: 1 } };
  }

  window.LGFRootedLayout = { rootOrphans, directedEdges, spacingTree, restoreDrawing, savedSpacing };
})();
