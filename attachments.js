((root) => {
  'use strict';

  const REACH = 48;
  const TILE = 256;
  const EPS = 1e-7;
  const sides = ['from', 'to'];
  const otherSide = side => side === 'from' ? 'to' : 'from';
  const freeKey = side => side === 'from' ? 'freeFrom' : 'freeTo';
  const dot = (a, b) => a.x * b.x + a.y * b.y;
  const point = value => {
    const x = Array.isArray(value) ? value[0] : value?.x;
    const y = Array.isArray(value) ? value[1] : value?.y;
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  };

  function outline(node) {
    const w = node.w / 2;
    const h = node.h / 2;
    const angle = Number.isFinite(node.style?.angle) ? node.style.angle : 0;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const cx = node.x + w;
    const cy = node.y + h;
    const ellipse = node.kind === 'ellipse';
    const vertices = ellipse ? [] : node.kind === 'diamond'
      ? [{ x: 0, y: -h }, { x: w, y: 0 }, { x: 0, y: h }, { x: -w, y: 0 }]
      : [{ x: -w, y: -h }, { x: w, y: -h }, { x: w, y: h }, { x: -w, y: h }];
    const sides = vertices.map((start, index) => {
      const end = vertices[(index + 1) % vertices.length];
      const direction = { x: end.x - start.x, y: end.y - start.y };
      const normal = { x: direction.y, y: -direction.x };
      return { start, direction, normal, limit: dot(normal, start) };
    });
    return { node, w, h, cx, cy, cos, sin, ellipse, sides,
      halfWidth: Math.abs(cos) * w + Math.abs(sin) * h,
      halfHeight: Math.abs(sin) * w + Math.abs(cos) * h };
  }

  function localVector(geometry, vector) {
    return { x: geometry.cos * vector.x + geometry.sin * vector.y,
      y: geometry.cos * vector.y - geometry.sin * vector.x };
  }

  function worldPoint(geometry, local) {
    return { x: geometry.cx + geometry.cos * local.x - geometry.sin * local.y,
      y: geometry.cy + geometry.sin * local.x + geometry.cos * local.y };
  }

  function rayInterval(shape, origin, heading) {
    if (shape.ellipse) {
      const q = { x: origin.x / shape.w, y: origin.y / shape.h };
      const d = { x: heading.x / shape.w, y: heading.y / shape.h };
      const a = dot(d, d);
      const b = dot(q, d);
      const discriminant = b ** 2 - a * (dot(q, q) - 1);
      if (discriminant < 0) return null;
      const radius = Math.sqrt(discriminant);
      return { enter: (-b - radius) / a, exit: (-b + radius) / a };
    }
    let enter = -Infinity;
    let exit = Infinity;
    for (const { normal, limit } of shape.sides) {
      const advance = dot(normal, heading);
      const remain = limit - dot(normal, origin);
      if (Math.abs(advance) < EPS) {
        if (remain < -EPS) return null;
      } else if (advance > 0) exit = Math.min(exit, remain / advance);
      else enter = Math.max(enter, remain / advance);
    }
    return enter <= exit ? { enter, exit } : null;
  }

  function nearestBoundary(shape, origin) {
    if (shape.ellipse) {
      const radius = Math.hypot(origin.x / shape.w, origin.y / shape.h);
      return radius ? { x: origin.x / radius, y: origin.y / radius } : { x: shape.w, y: 0 };
    }
    let nearest;
    let distance = Infinity;
    for (const { start, direction } of shape.sides) {
      const relative = { x: origin.x - start.x, y: origin.y - start.y };
      const progress = Math.max(0, Math.min(1, dot(relative, direction) / dot(direction, direction)));
      const position = { x: start.x + progress * direction.x, y: start.y + progress * direction.y };
      const span = Math.hypot(position.x - origin.x, position.y - origin.y);
      if (span < distance) { nearest = position; distance = span; }
    }
    return nearest;
  }

  function candidate(shape, route) {
    const { tip, direction, length } = route;
    const origin = localVector(shape, { x: tip.x - shape.cx, y: tip.y - shape.cy });
    const heading = localVector(shape, direction);
    const interval = rayInterval(shape, origin, heading);
    if (interval && interval.enter <= 0 && interval.exit >= 0) {
      // An arrow contained inside a shape, or leaving it, is not evidence of a binding.
      if (interval.enter < -length - EPS || interval.exit < EPS) return null;
      return { shape, point: tip, score: 0 };
    }

    const reach = Math.min(REACH, Math.max(24, length * .45 + 6));
    if (interval && interval.enter > 0 && interval.enter <= reach) {
      return { shape, point: { x: tip.x + direction.x * interval.enter, y: tip.y + direction.y * interval.enter }, score: interval.enter };
    }

    // A short, forward miss can occur where a hand-drawn arrow aims just beside a corner.
    const boundary = nearestBoundary(shape, origin);
    const delta = { x: boundary.x - origin.x, y: boundary.y - origin.y };
    const distance = Math.hypot(delta.x, delta.y);
    const forward = dot(delta, heading);
    if (distance > 12 || forward <= EPS || forward < distance * .78) return null;
    return { shape, point: worldPoint(shape, boundary), score: distance + 8 };
  }

  function nearbyShapes(shapes) {
    const cells = new Map();
    const large = [];
    for (const shape of shapes) {
      const left = Math.floor((shape.cx - shape.halfWidth - REACH) / TILE);
      const right = Math.floor((shape.cx + shape.halfWidth + REACH) / TILE);
      const top = Math.floor((shape.cy - shape.halfHeight - REACH) / TILE);
      const bottom = Math.floor((shape.cy + shape.halfHeight + REACH) / TILE);
      if ((right - left + 1) * (bottom - top + 1) > 64) {
        large.push(shape);
        continue;
      }
      for (let x = left; x <= right; x += 1) {
        for (let y = top; y <= bottom; y += 1) {
          const key = `${x},${y}`;
          if (!cells.has(key)) cells.set(key, []);
          cells.get(key).push(shape);
        }
      }
    }
    return ({ x, y }) => (cells.get(`${Math.floor(x / TILE)},${Math.floor(y / TILE)}`) || []).concat(large);
  }

  function approach(edge, side, otherNode, bound) {
    const path = Array.isArray(edge.points) && edge.points.length > 1 ? edge.points : null;
    const anchor = bound && point(edge.anchors?.[side]);
    const tip = anchor ? { x: bound.x + anchor.x, y: bound.y + anchor.y }
      : point(path ? (side === 'from' ? path[0] : path.at(-1)) : edge[freeKey(side)]);
    if (!tip) return null;
    const route = path || (Array.isArray(edge.waypoints) ? edge.waypoints : []);
    const step = side === 'from' ? 1 : -1;
    const sample = adjacent => {
      if (!adjacent) return null;
      const dx = tip.x - adjacent.x;
      const dy = tip.y - adjacent.y;
      const length = Math.hypot(dx, dy);
      return length > EPS ? { tip, direction: { x: dx / length, y: dy / length }, length } : null;
    };
    for (let i = step > 0 ? (path ? 1 : 0) : route.length - (path ? 2 : 1); i >= 0 && i < route.length; i += step) {
      const result = sample(point(route[i]));
      if (result) return result;
    }
    const opposite = otherSide(side);
    if (!otherNode) return sample(point(edge[freeKey(opposite)]));
    const oppositeAnchor = point(edge.anchors?.[opposite]) || { x: otherNode.w / 2, y: otherNode.h / 2 };
    return sample({ x: otherNode.x + oppositeAnchor.x, y: otherNode.y + oppositeAnchor.y });
  }

  function bestMatch(route, nearby, excludedId) {
    let first;
    let second;
    for (const shape of nearby(route.tip)) {
      if (shape.node.id === excludedId) continue;
      const hit = candidate(shape, route);
      if (!hit) continue;
      if (!first || hit.score < first.score) {
        second = first;
        first = hit;
      } else if (!second || hit.score < second.score) second = hit;
    }
    if (first && (!second || second.score - first.score >= Math.max(5, first.score * .15))) return first;
    return null;
  }

  function plan(graph, selectedIds = null, { includeBound = true } = {}) {
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    const edges = includeBound ? graph.edges : graph.edges.filter(edge => edge.from === edge.to || !nodes.has(edge.from) || !nodes.has(edge.to));
    if (!edges.length) return [];
    const selected = selectedIds == null ? null : new Set(typeof selectedIds === 'string' ? [selectedIds] : selectedIds);
    if (selected && !selected.size) return [];
    const shapes = new Map();
    for (const node of graph.nodes) {
      if (['frame', 'magicframe', 'freedraw', 'selection'].includes(node.kind) ||
          !Number.isFinite(node.x) || !Number.isFinite(node.y) ||
          !Number.isFinite(node.w) || !Number.isFinite(node.h) || node.w <= 0 || node.h <= 0) continue;
      shapes.set(node.id, outline(node));
    }
    const nearby = nearbyShapes(shapes.values());
    const changes = [];
    for (const edge of edges) {
      if (edge.locked ?? edge.source?.locked) continue;
      if (edge.source?.type === 'line' && !edge.style?.startArrowhead && !edge.style?.endArrowhead &&
          !nodes.has(edge.from) && !nodes.has(edge.to)) continue;
      const matches = [];
      const loop = edge.from != null && edge.from === edge.to;
      for (const side of sides) {
        const bound = nodes.get(edge[side]);
        const boundShape = bound && shapes.get(bound.id);
        if (loop && boundShape) {
          if (selected && !selected.has(bound.id)) continue;
          // Some Excalidraw arrows carry the same binding at both ends even though a tip sits on another box.
          const route = approach({ ...edge, anchors: undefined }, side, bound, null);
          if (!route) continue;
          const nearest = shape => {
            const local = localVector(shape, { x: route.tip.x - shape.cx, y: route.tip.y - shape.cy });
            const boundary = nearestBoundary(shape, local);
            return { shape, point: worldPoint(shape, boundary), distance: Math.hypot(local.x - boundary.x, local.y - boundary.y) };
          };
          const own = nearest(boundShape);
          const candidates = nearby(route.tip).filter(shape => shape !== boundShape &&
            (!selected || selected.has(shape.node.id))).map(nearest).sort((a, b) => a.distance - b.distance);
          const [first, second] = candidates;
          if (!first || first.distance > 28 || own.distance - first.distance < 18 ||
              (second && second.distance - first.distance < 10)) continue;
          const { node } = first.shape;
          matches.push({ edge, side, nodeId: node.id, point: first.point,
            anchor: { x: first.point.x - node.x, y: first.point.y - node.y }, gain: own.distance - first.distance });
          continue;
        }
        if (bound && (!includeBound || !boundShape || (selected && !selected.has(bound.id)))) continue;
        const other = nodes.get(edge[otherSide(side)]);
        const route = approach(edge, side, other, bound);
        const match = route && (bound ? candidate(boundShape, route) : bestMatch(route, nearby, other?.id));
        if (!match) continue;
        const { shape: { node }, point } = match;
        if (bound && Math.hypot(point.x - route.tip.x, point.y - route.tip.y) < 2) continue;
        matches.push({ edge, side, nodeId: node.id, anchor: { x: point.x - node.x, y: point.y - node.y }, point });
      }
      if (loop) {
        matches.sort((a, b) => b.gain - a.gain);
        if (matches.length === 1 || (matches.length === 2 && matches[0].gain - matches[1].gain >= 10)) changes.push(matches[0]);
        continue;
      }
      if (matches.length === 2 && matches[0].nodeId === matches[1].nodeId && !nodes.has(edge.from) && !nodes.has(edge.to)) continue;
      for (const match of matches) if (!selected || selected.has(match.nodeId)) changes.push(match);
    }
    return changes;
  }

  function redundantEdges(edges, selected) {
    const redundant = new Set();
    const seen = new Map();
    for (const edge of edges) {
      const { from, to, source, style = {} } = edge;
      if (!from || !to || (edge.locked ?? source?.locked) || (selected && (!selected.has(from) || !selected.has(to)))) continue;
      if (from === to) {
        redundant.add(edge.id);
        continue;
      }
      if (source?.type !== 'arrow' || edge.label) continue;
      const key = JSON.stringify([from, to, style.startArrowhead, style.endArrowhead, style.strokeColor,
        style.strokeWidth, style.strokeStyle, style.opacity]);
      const earlier = seen.get(key);
      if (earlier && (earlier.kind === 'tree' || edge.kind !== 'tree')) redundant.add(edge.id);
      else {
        if (earlier) redundant.add(earlier.id);
        seen.set(key, edge);
      }
    }
    return redundant;
  }

  function apply(changes) {
    for (const { edge, side, nodeId, anchor, point } of changes) {
      edge[side] = nodeId;
      if (!edge.anchors || typeof edge.anchors !== 'object' || Array.isArray(edge.anchors)) edge.anchors = {};
      edge.anchors[side] = anchor;
      if (Array.isArray(edge.points) && edge.points.length > 1) edge.points[side === 'from' ? 0 : edge.points.length - 1] = point;
      delete edge[freeKey(side)];
    }
    return changes.length;
  }

  root.LGFAttachments = Object.freeze({ plan, apply, redundantEdges });
})(typeof window === 'undefined' ? globalThis : window);
