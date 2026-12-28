(() => {
  'use strict';

  const turn = Math.PI * 2;
  const degree = Math.PI / 180;
  const angleGap = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
  const center = n => ({ x: n.x + n.w / 2, y: n.y + n.h / 2 });
  const angle = (a, b) => Math.atan2(b.y - a.y, b.x - a.x);
  const box = n => ({ left: n.x, top: n.y, right: n.x + n.w, bottom: n.y + n.h });
  const close = (a, b, gap) => a.left < b.right + gap && a.right > b.left - gap &&
    a.top < b.bottom + gap && a.bottom > b.top - gap;

  const span = (a, b) => ({
    left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y)
  });

  function tip(node) {
    const p = node?.spoke;
    if (!Number.isFinite(p?.x) || !Number.isFinite(p.y) || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return null;
    return { x: node.x - 10 + p.x * (node.w + 20), y: node.y - 10 + p.y * (node.h + 20) };
  }

  function fanAnchor(node, x, y) {
    function inset(length, slope) {
      const corner = (10 + Math.min(8, length * .22) - 10 * Math.abs(slope)) / (length + 20);
      return .5 - Math.max(-1, Math.min(1, slope * 6)) * (.5 - corner);
    }
    return Math.abs(x) >= Math.abs(y)
      ? { x: x < 0 ? 1 : 0, y: inset(node.h, y / Math.abs(x)), fan: true }
      : { x: inset(node.w, x / Math.abs(y)), y: y < 0 ? 1 : 0, fan: true };
  }

  function position(origin, node, radius, theta, fan = false) {
    const x = Math.cos(theta), y = Math.sin(theta);
    const spoke = fan ? fanAnchor(node, x, y) : Math.abs(y) > .72 ?
      { x: .5 - .38 * Math.max(-1, Math.min(1, x * 4)), y: y < 0 ? 1 : 0 } :
      { x: x < 0 ? 1 : 0, y: .5 };
    const end = { x: origin.x + x * radius, y: origin.y + y * radius };
    const pos = { x: end.x + 10 - spoke.x * (node.w + 20), y: end.y + 10 - spoke.y * (node.h + 20), spoke };
    return { node, pos, theta, end, line: [origin, end], bounds: span(origin, end),
      rect: { left: pos.x, top: pos.y, right: pos.x + node.w, bottom: pos.y + node.h } };
  }

  function crowded(origin, nodes) {
    if (nodes.length < 3) return false;
    const angles = nodes.map(n => angle(origin, center(n))).sort((a, b) => a - b);
    const count = Math.max(3, Math.ceil(nodes.length * .65));
    return angles.some((a, i) => {
      const j = i + count - 1;
      return angles[j % angles.length] + (j >= angles.length ? turn : 0) - a < Math.PI * .48;
    });
  }

  function fanDirection(hub, parent, root, incoming) {
    if (!parent) return 0;
    const origin = center(hub);
    let axis = angle(center(parent), tip(hub) || origin);
    const end = incoming?.at(-1);
    if (end && (incoming.length > 1 || end.length > 2)) {
      for (let i = end.length - 2; i >= 0; i--) {
        if (Math.hypot(end[i].x - end.at(-1).x, end[i].y - end.at(-1).y) < .01) continue;
        axis = angle(end[i], end.at(-1));
        break;
      }
    }
    if (!root || root === parent) return axis;
    const outward = angle(center(root), origin) - axis;
    return axis + Math.sin(outward) * 4 * degree;
  }

  function fanPositions(origin, leaves, radii, bearings, fits, axis) {
    const dx = Math.cos(axis), dy = Math.sin(axis);
    const direction = Math.sign(Math.abs(dx) > Math.abs(dy) ? dx : -dy);
    const n = leaves.length;
    if (n === 1) {
      const slots = Array.from({ length: 33 }, (_, i) => {
        const theta = axis + (i - 16) * 5 * degree;
        let clearance = Math.PI / 2;
        for (const bearing of bearings) clearance = Math.min(clearance, angleGap(theta, bearing));
        return { theta, score: clearance - .08 * Math.abs(theta - axis) };
      }).sort((a, b) => b.score - a.score);
      for (const radius of radii) for (const { theta } of slots) {
        const item = position(origin, leaves[0], radius, theta, true);
        if (fits(item, [])) return [item];
      }
      return [];
    }
    for (const arc of [160, 144, 128, 112]) {
      let best, cost = Infinity;
      for (const radius of radii) for (const offset of [0, 6, -6]) {
        const score = radius * (offset ? 1.22 : 1);
        if (score >= cost) continue;
        const chosen = [];
        for (const node of leaves) {
          const theta = axis + (offset + direction * arc * (chosen.length / (n - 1) - .5)) * degree;
          const item = position(origin, node, radius, theta, true);
          if (!fits(item, chosen)) break;
          chosen.push(item);
        }
        if (chosen.length === n) {
          best = chosen;
          cost = score;
        }
      }
      if (best) return best;
    }
    return [];
  }

  function ring(hub, leaves, neighbors, boxes, lines, gap, level, radiusHint, axis) {
    const origin = center(hub), n = leaves.length;
    const bearings = neighbors.map(p => angle(origin, p));
    const initial = Math.max(hub.w, hub.h) / 2 + level;
    const count = n + bearings.length;
    const pitch = turn / count;
    const first = bearings.length ? bearings[0] + pitch : 0;
    const height = leaves.reduce((h, leaf) => h + leaf.h + gap, 0);
    const start = Math.max(initial, height / 4);
    const radii = radiusHint ? [1, 1.06, .94, 1.14, .86, 1.25, .75].map(scale => radiusHint * scale) : [];
    if (!radiusHint) for (let r = start; r <= start * 2.6 + 100 && radii.length < 18; r *= 1.095) radii.push(r);
    const parent = box(hub);
    if (boxes.some(b => close(b, parent, gap)) || lines.some(p => window.LGFPaths.intersectsBox(p, parent, 5))) return [];
    const reserved = neighbors.map(p => [origin, p]);
    function fits(candidate, chosen) {
      const { rect, line, bounds } = candidate;
      if (close(parent, rect, level - .001)) return false;
      for (const item of chosen) {
        if (close(item.rect, rect, gap) ||
            close(bounds, item.rect, 11) && window.LGFPaths.intersectsBox(line, item.rect, 10) ||
            close(item.bounds, rect, 11) && window.LGFPaths.intersectsBox(item.line, rect, 10)) return false;
      }
      if (reserved.some(l => window.LGFPaths.intersectsBox(l, rect, 12))) return false;
      for (const b of boxes) {
        if (close(rect, b, gap) || close(bounds, b, 11) && window.LGFPaths.intersectsBox(line, b, 10)) return false;
      }
      for (const piece of lines) {
        if (window.LGFPaths.intersectsBox(piece, rect, 14) || !window.LGFPaths.disjoint(line, piece, 4)) return false;
      }
      return true;
    }

    if (axis != null) return fanPositions(origin, leaves, radii, bearings, fits, axis);
    if (bearings.length <= 1) {
      for (const radius of radii.slice(0, 7)) {
        for (const offset of bearings.length ? [0] : [0, .5, .25, -.25]) {
          const chosen = [];
          for (const node of leaves) {
            const candidate = position(origin, node, radius, first + (chosen.length + offset) * pitch);
            if (!fits(candidate, chosen)) break;
            chosen.push(candidate);
          }
          if (chosen.length === n) return chosen;
        }
      }
    }

    if (n > 80) return [];
    const priority = leaves.slice().sort((a,b) => b.h - a.h || b.w - a.w);
    const samples = Math.min(720, Math.max(64, count * 8));
    for (const radius of radii) {
      const chosen = [];
      const slots = Array.from({ length: samples }, (_, i) => {
        const theta = turn * i / samples;
        let room = Math.PI;
        for (const a of bearings) room = Math.min(room, angleGap(theta, a));
        return { theta, room };
      });
      for (const node of priority) {
        const prior = angle(origin, tip(node) || center(node));
        for (const s of slots) s.score = s.room - Math.min(.18, pitch * .3) * angleGap(s.theta, prior) / Math.PI;
        slots.sort((a,b) => b.score - a.score);
        let found;
        for (const s of slots) {
          if (s.room < Math.min(.42, pitch * .42)) continue;
          const item = position(origin, node, radius, s.theta);
          if (!fits(item, chosen)) continue;
          found = item;
          break;
        }
        if (!found) break;
        chosen.push(found);
        for (const s of slots) s.room = Math.min(s.room, angleGap(s.theta, found.theta));
      }
      if (chosen.length === n) return chosen;
    }
    return [];
  }

  function arrange(graph, { fresh, scope, routes = [], single = false, fansOnly = false } = {}) {
    const { nodes, children, parent, order } = window.LGFLayout.hierarchy(graph);
    const roots = new Map();
    for (const id of order) roots.set(id, roots.get(parent.get(id)) ?? id);
    const incident = new Map();
    for (const edge of graph.edges) {
      for (const id of [edge.from, edge.to]) {
        if (!incident.has(id)) incident.set(id, []);
        incident.get(id).push(edge);
      }
    }
    const gap = Math.max(12, graph.settings?.nodeGap ?? 32);
    const level = Math.max(gap, graph.settings?.levelGap ?? 68);
    const em = graph.settings?.baseFontSize || 18;
    const result = new Map();
    const wires = new Map(routes.map(route => [route.id, route.pieces]));
    for (const [id, ids] of children) {
      if (scope && !scope.has(id) || fresh && !ids.some(i => fresh.has(i))) continue;
      const hub = nodes.get(id), origin = center(hub);
      if (hub.style?.angle || hub.frameId || hub.kind === 'frame') continue;
      const upstream = nodes.get(parent.get(id));
      const compact = ids.length >= 2 && ids.length <= (upstream ? 6 : 5) && ids.every(i => {
        const n = nodes.get(i);
        return ['text', 'node', 'branch'].includes(n.kind) && !n.continuationOf &&
          (n.spoke?.fan || n.w <= 20 * em && n.h <= 3.5 * em);
      });
      if (fansOnly && !compact) continue;
      const incoming = upstream && incident.get(id).find(e => e.kind === 'tree' && e.from === upstream.id && e.to === id);
      const axis = compact ? fanDirection(hub, upstream, nodes.get(roots.get(id)), wires.get(incoming?.id)) : null;
      const images = ids.filter(i => nodes.get(i).kind === 'image').length;
      const leaves = ids.map(i => nodes.get(i)).filter(node => {
        const links = incident.get(node.id);
        return links.length === 1 && !window.LGFRoutes.manualPath(links[0]) && !links[0].textContinuation &&
          !(node.locked ?? node.source?.locked) && !node.handPlaced && !node.style?.angle && !node.frameId &&
          (['text', 'node', 'branch'].includes(node.kind) || node.kind === 'image' && images === 1) &&
          (!scope || scope.has(node.id));
      });
      const existing = leaves.filter(n => !fresh?.has(n.id));
      const spread = !existing.some(n => n.spoke) && crowded(origin, existing);
      const formatFan = !fresh && compact && existing.length >= 2 &&
        (scope || spread || existing.some(n => n.spoke && !n.spoke.fan) || existing.length === ids.length);
      if (!fresh && !spread && !formatFan) continue;
      const additions = leaves.filter(n => fresh?.has(n.id));
      if (fresh && !additions.length) continue;
      const managed = existing.filter(n => n.spoke);
      const group = single || graph.settings?.autoSpace === false && fresh ? additions :
        leaves.filter(n => spread || formatFan || n.spoke || fresh?.has(n.id));
      function place(batch, radiusHint, direction = axis) {
        if (!batch.length) return [];
        const moving = new Set(batch.map(n => n.id));
        const neighbors = [];
        const range = Math.max(2 * Math.max(hub.w, hub.h) + 3 * (level + batch.reduce((s,n) => s + n.h + gap, 0) / 4),
          (radiusHint || 0) * 1.3) + batch.reduce((max,n) => Math.max(max, n.w + n.h), 0) + 160;
        const bounds = { left: origin.x - range, top: origin.y - range, right: origin.x + range, bottom: origin.y + range };
        const boxes = [], lines = [];
        for (const node of nodes.values()) {
          if (node === hub || moving.has(node.id) || ['frame','magicframe','freedraw'].includes(node.kind)) continue;
          const b = box(node);
          if (close(b, bounds, gap)) boxes.push(b);
        }
        for (const edge of graph.edges) {
          if (moving.has(edge.from) || moving.has(edge.to)) continue;
          const a = nodes.get(edge.from), b = nodes.get(edge.to);
          if (!a || !b) continue;
          const pieces = wires.get(edge.id) || [[center(a), tip(b) || center(b)]];
          if (a === hub || b === hub) {
            neighbors.push(a === hub ? tip(b) || center(b) : center(a));
            if (!wires.has(edge.id) || !fresh && !compact) continue;
          }
          for (const piece of pieces) {
            if (piece.every(p => p.x < bounds.left) || piece.every(p => p.x > bounds.right) ||
                piece.every(p => p.y < bounds.top) || piece.every(p => p.y > bounds.bottom)) continue;
            lines.push(piece);
          }
        }
        const at = n => ring(n, batch, neighbors, boxes, lines, gap, level, radiusHint, direction);
        const placed = at(hub);
        if (placed.length || compact || fresh || batch.length < 4 || hub.handPlaced || (hub.locked ?? hub.source?.locked) ||
            incident.get(id).some(e => e.kind !== 'tree' || window.LGFRoutes.manualPath(e))) return placed;
        const dx = batch.reduce((s, n) => s + center(n).x - origin.x, 0) / batch.length;
        const dy = batch.reduce((s, n) => s + center(n).y - origin.y, 0) / batch.length;
        for (const step of [.52, .8, 1, 1.15]) {
          const pos = { x: hub.x + dx * step, y: hub.y + dy * step };
          if (neighbors.length === 1) {
            const p = neighbors[0], link = [center({ ...hub, ...pos }), p];
            if (lines.some(line => Math.hypot(p.x - line[0].x, p.y - line[0].y) > 40 &&
                Math.hypot(p.x - line.at(-1).x, p.y - line.at(-1).y) > 40 &&
                !window.LGFPaths.disjoint(link, line, 1.6))) continue;
          }
          const moved = at({ ...hub, ...pos });
          if (moved.length) {
            result.set(hub.id, pos);
            nodes.set(hub.id, { ...hub, ...pos });
            Object.assign(origin, center(nodes.get(hub.id)));
            for (const edge of incident.get(id)) wires.delete(edge.id);
            return moved;
          }
        }
        return [];
      }
      let chosen = [];
      if (additions.length === 1 && (managed.length >= 6 || single)) {
        const radii = managed.map(n => tip(n)).filter(Boolean)
          .map(p => Math.hypot(p.x - origin.x, p.y - origin.y)).sort((a, b) => a - b);
        if (radii.length) {
          const radius = radii[radii.length >> 1], node = additions[0];
          if (!single && !node.spoke && node.kind !== 'image') {
            const draft = { ...node, w: Math.max(node.w, em * 13), h: Math.max(node.h, Math.ceil(em * 2.64) + 4) };
            chosen = place([draft], radius);
            if (chosen.length) {
              const { theta, end } = chosen[0];
              const distance = Math.hypot(end.x - origin.x, end.y - origin.y);
              chosen = Math.abs(distance - radius) < radius * .1 ? [position(origin, node, distance, theta)] : [];
            }
          }
          if (!chosen.length) chosen = place(additions, radius);
        }
      }
      if (!chosen.length) chosen = place(group);
      if (!chosen.length && additions.length < group.length) chosen = place(additions);
      if (!chosen.length && compact && additions.length) chosen = place(additions, undefined, null);
      for (const { node, pos, end } of chosen) {
        if (node.spoke?.fan && pos.spoke.fan && Math.abs(node.x - pos.x) < .01 && Math.abs(node.y - pos.y) < .01 &&
            Math.abs(node.spoke.x - pos.spoke.x) < 1e-6 && Math.abs(node.spoke.y - pos.spoke.y) < 1e-6) continue;
        result.set(node.id, pos);
        nodes.set(node.id, { ...node, ...pos });
        wires.set(incident.get(node.id)[0].id, [[origin, end]]);
      }
    }
    return result;
  }

  function apply(graph, positions) {
    if (!positions.size) return;
    const deltas = new Map();
    for (const node of graph.nodes) {
      const pos = positions.get(node.id);
      if (!pos) continue;
      deltas.set(node.id, { x: pos.x - node.x, y: pos.y - node.y });
      if (pos.spoke) node.spoke = pos.spoke;
    }
    window.LGFCanvas.moveNodes(graph, deltas, { carryLooseEnds: true });
  }

  function resize(node, box, previous = node) {
    const end = tip(previous), anchor = end && previous.spoke;
    if (anchor?.fan) {
      const keepInset = (p, before, after) => {
        if (Math.abs(p - .5) < 1e-6) return .5;
        const inset = Math.min(.5, Math.min(p, 1 - p) * (before + 20) / (after + 20));
        return p < .5 ? inset : 1 - inset;
      };
      const x = keepInset(anchor.x, previous.w, box.w), y = keepInset(anchor.y, previous.h, box.h);
      node.spoke = { x, y, fan: true };
      node.x = end.x + 10 - x * (box.w + 20);
      node.y = end.y + 10 - y * (box.h + 20);
    } else {
      node.x = previous.x + (previous.w - box.w) * (anchor?.x ?? .5);
      node.y = previous.y + (previous.h - box.h) * (anchor?.y ?? .5);
    }
    Object.assign(node, box);
  }

  function refit(graph, node, routes) {
    if (!(tip(node) || node.autoChild) || !graph.settings?.autoSpace || !routes ||
        node.handPlaced || (node.locked ?? node.source?.locked)) return;
    const links = graph.edges.filter(e => e.from === node.id || e.to === node.id);
    const edge = links[0];
    if (links.length !== 1 || edge.to !== node.id || edge.kind !== 'tree' || window.LGFRoutes.manualPath(edge)) return;
    const rect = box(node);
    const blocked = routes.some(route => route.edge.from !== node.id && route.edge.to !== node.id &&
      close(rect, route.bounds, 14) && route.pieces.some(piece => window.LGFPaths.intersectsBox(piece, rect, 14)));
    const gap = Math.max(12, graph.settings.nodeGap ?? 32);
    if (!blocked && !graph.nodes.some(n => n !== node && close(rect, box(n), gap))) return;
    const options = { fresh: new Set([node.id]), routes, single: !node.spoke?.fan };
    let positions = arrange(graph, options);
    if (!positions.size) positions = arrange(graph, { ...options, single: !options.single });
    if (positions.size) return apply(graph, positions);
    return () => {
      const rest = { ...graph, nodes: graph.nodes.filter(n => n !== node), edges: graph.edges.filter(e => e !== edge) };
      const offset = window.LGFLayout.planInsertion(rest, edge.from, [node], [], routes.filter(r => r.id !== edge.id));
      delete node.spoke;
      node.autoChild = true;
      window.LGFCanvas.moveNodes(graph, new Map([[node.id, offset]]));
    };
  }

  window.LGFRadial = { arrange, apply, resize, refit, tip };
})();
