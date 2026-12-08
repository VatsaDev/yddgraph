(function () {
  "use strict";

  const BACKGROUND = "#ffffff";
  const ACCENT = "#2a704e";
  const LIGHT_ACCENT = "#a9d5ba";
  const MIN = .0001;
  const MAX = 5;
  const DOUBLE_TAP_DELAY = 450;
  const STRAIGHT_ARROW_LIMIT = 260;
  const SINGLE_CURVE_LIMIT = 600;
  const ZERO = { x: 0, y: 0 };
  const palette = {
    purple: "#aa9af5", violet: "#aa9af5", blue: "#76adf2", teal: "#6acbb6",
    green: "#86c982", amber: "#e8b678", orange: "#eea785", pink: "#e498bb",
  };
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const number = (value, fallback) => Number.isFinite(value) ? value : fallback;
  const mix = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  const center = (node) => ({ x: node.x + node.w / 2, y: node.y + node.h / 2 });
  const colorOf = (node) => palette[node?.color] || node?.color || ACCENT;
  const blank = (color) => !color || color === "transparent" || color === "#00000000";
  const isFrame = (node) => node.kind === "frame" || node.kind === "magicframe";
  const intersects = (a, b) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

  function hitsMarquee({ node, bounds }, box) {
    if (node.kind === "frame" || node.kind === "magicframe") {
      return bounds.left >= box.left && bounds.right <= box.right && bounds.top >= box.top && bounds.bottom <= box.bottom;
    }
    return intersects(bounds, box);
  }

  function extend(bounds, left, top, right, bottom) {
    bounds.left = Math.min(bounds.left, left);
    bounds.right = Math.max(bounds.right, right);
    bounds.top = Math.min(bounds.top, top);
    bounds.bottom = Math.max(bounds.bottom, bottom);
  }

  function pointBounds(points) {
    const bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (const { x, y } of points) extend(bounds, x, y, x, y);
    return bounds;
  }

  function nodeBounds(node) {
    const angle = node.style?.angle;
    if (!angle) return { left: node.x, top: node.y, right: node.x + node.w, bottom: node.y + node.h };
    const origin = center(node);
    const cosine = Math.abs(Math.cos(angle));
    const sine = Math.abs(Math.sin(angle));
    const halfW = (node.w * cosine + node.h * sine) / 2;
    const halfH = (node.h * cosine + node.w * sine) / 2;
    return { left: origin.x - halfW, right: origin.x + halfW, top: origin.y - halfH, bottom: origin.y + halfH };
  }

  function combinedBounds(nodes, routes = []) {
    const bounds = pointBounds([]);
    for (const node of nodes) {
      const { left, top, right, bottom } = nodeBounds(node);
      extend(bounds, left, top, right, bottom);
    }
    for (const { bounds: { left, top, right, bottom } } of routes) extend(bounds, left, top, right, bottom);
    return Number.isFinite(bounds.left) ? bounds : null;
  }

  function distanceToLine(point, start, end) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = dx * dx + dy * dy;
    const t = length ? clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / length, 0, 1) : 0;
    return Math.hypot(point.x - start.x - t * dx, point.y - start.y - t * dy);
  }

  function lightColor(color) {
    if (color === "white") return true;
    if (!/^#[a-f\d]{3}([a-f\d]{3})?$/i.test(color)) return false;
    const hex = color.length === 4 ? color.slice(1).replace(/./g, (part) => part.repeat(2)) : color.slice(1);
    return .21 * parseInt(hex.slice(0, 2), 16) + .72 * parseInt(hex.slice(2, 4), 16) +
      .07 * parseInt(hex.slice(4, 6), 16) > 145;
  }

  function port(node, other) {
    const origin = center(node);
    const dx = other.x - origin.x;
    const dy = other.y - origin.y;
    if (Math.abs(dx) > Math.abs(dy) * .7) {
      return { x: dx < 0 ? node.x : node.x + node.w, y: origin.y, horizontal: true };
    }
    return { x: origin.x, y: dy < 0 ? node.y : node.y + node.h, horizontal: false };
  }

  function endpoint(node, anchor, other) {
    return anchor ? { x: node.x + anchor.x, y: node.y + anchor.y } : port(node, other);
  }

  function cubicPoint([start, a, b, end], t) {
    const sa = mix(start, a, t);
    const ab = mix(a, b, t);
    const be = mix(b, end, t);
    return mix(mix(sa, ab, t), mix(ab, be, t), t);
  }

  function curvePoint(points, t) {
    const count = (points.length - 1) / 3;
    const progress = t * count;
    const part = Math.min(count - 1, Math.floor(progress));
    return cubicPoint(points.slice(part * 3, part * 3 + 4), progress - part);
  }

  function compoundCurve([start, first, last, end]) {
    return [start, mix(start, first, .62), mix(start, end, .34),
      mix(start, end, .5), mix(start, end, .66), mix(end, last, .62), end];
  }

  function buildRoute(edge, byId, routing) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    const imported = edge.points?.length > 1;
    if ((from && from === to) || (!imported && !from && !to && !edge.freeFrom && !edge.freeTo)) return null;
    const planned = edge.layoutPath;
    if (Array.isArray(planned?.points) && planned.points.length >= 2 && from && to) {
      const matches = (node, stamp) => Array.isArray(stamp) &&
        [node.x, node.y, node.w, node.h, Number(node.style?.angle) || 0]
          .every((value, index) => Math.abs(value - stamp[index]) < 1e-6);
      const { points, curve, maxWidth } = planned;
      if (matches(from, planned.from) && matches(to, planned.to) &&
          (!curve || (points.length - 1) % 3 === 0) &&
          points.every(point => Number.isFinite(point?.x) && Number.isFinite(point?.y)) &&
          !routing?.avoidanceClips(edge, points, curve, 0).length) {
        return { edge, from, to, points, curve, maxWidth, planned: true, rounded: 0, bounds: pointBounds(points) };
      }
    }
    const first = imported ? edge.points[0] : edge.freeFrom;
    const last = imported ? edge.points.at(-1) : edge.freeTo;
    const fromCenter = from ? center(from) : first || last || ZERO;
    const toCenter = to ? center(to) : last || first || ZERO;
    const ports = routing?.ports(edge) || {};
    const start = from ? (ports.fanStart || !edge.anchors?.from ? ports.start : null) || endpoint(from, edge.anchors?.from, toCenter) : first || fromCenter;
    const end = to ? (ports.fanEnd || !edge.anchors?.to ? ports.end : null) || endpoint(to, edge.anchors?.to, fromCenter) : last || toCenter;
    let points;
    let curve = false;
    let bendMode = null;
    if (imported) {
      points = [edge.anchors?.from || ports.fanStart ? start : first,
        ...edge.points.slice(1, -1), edge.anchors?.to || ports.fanEnd ? end : last];
    } else if (edge.waypoints?.length) {
      points = [start, ...edge.waypoints, end];
    } else {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = Math.hypot(dx, dy);
      const shift = clamp(length * .48, 10, 210);
      if (length < STRAIGHT_ARROW_LIMIT) {
        bendMode = "straight";
        points = [start, end];
      } else if (start.lead && end.lead) {
        const bow = Math.min(length < SINGLE_CURVE_LIMIT ? 26 : 100, length * .065) * (dx * dy < 0 ? -1 : 1);
        function handle(point, other) {
          const control = mix(point, other, .31);
          control.x -= dy / length * bow;
          control.y += dx / length * bow;
          const axis = point.horizontal ? "x" : "y";
          const sign = Math.sign(point.lead[axis] - point[axis]);
          if ((control[axis] - point[axis]) * sign < 2) control[axis] = point[axis] + sign * 2;
          return control;
        }
        points = [start, handle(start, end), handle(end, start), end];
      } else {
        const sameAxis = start.horizontal === end.horizontal;
        const bend = sameAxis ? Math.min(shift, Math.max(2, Math.abs(start.horizontal ? dx : dy) * .49)) : shift;
        const control = (point, other) => {
          if (point.lead) return {
            x: point.x + Math.sign(point.lead.x - point.x) * bend,
            y: point.y + Math.sign(point.lead.y - point.y) * bend,
          };
          if (point.horizontal ?? other.horizontal ?? true) return { x: point.x + (Math.sign(other.x - point.x) || 1) * bend, y: point.y };
          return { x: point.x, y: point.y + (Math.sign(other.y - point.y) || 1) * bend };
        };
        points = [start, control(start, end), control(end, start), end];
      }
      curve = bendMode !== "straight";
      if (curve) {
        bendMode = length < SINGLE_CURVE_LIMIT ? "single" : "compound";
        if (bendMode === "compound") points = compoundCurve(points);
      }
    }
    const detour = routing?.route(edge, points, curve, bendMode);
    const path = detour || { points, curve, rounded: bendMode === "straight" ? 0 : undefined };
    return { edge, from, to, ...path, rerouted: Boolean(detour && detour.points !== points), bounds: pointBounds(path.points) };
  }

  function routeMiddle(points, curve) {
    if (curve) return curvePoint(points, .5);
    let length = 0;
    const segments = [];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const distance = Math.hypot(b.x - a.x, b.y - a.y);
      segments.push(distance);
      length += distance;
    }
    let remaining = length / 2;
    for (let i = 0; i < segments.length; i++) {
      if (segments[i] > 0 && remaining <= segments[i]) return mix(points[i], points[i + 1], remaining / segments[i]);
      remaining -= segments[i];
    }
    return points[0];
  }

  function shiftRoute(points, sourceDelta, targetDelta, withEndpoints) {
    if (!points?.length) return;
    const divisor = withEndpoints ? Math.max(1, points.length - 1) : points.length + 1;
    for (let i = 0; i < points.length; i++) {
      const delta = mix(sourceDelta, targetDelta, (withEndpoints ? i : i + 1) / divisor);
      points[i].x += delta.x;
      points[i].y += delta.y;
    }
  }

  function moveNodes(graph, deltas, { carryLooseEnds = false } = {}) {
    const get = deltas instanceof Map ? (id) => deltas.get(id) : (id) => Object.hasOwn(deltas, id) ? deltas[id] : undefined;
    for (const node of graph.nodes) {
      const delta = get(node.id);
      if (!delta) continue;
      node.x += delta.x;
      node.y += delta.y;
    }
    for (const edge of graph.edges) {
      let startDelta = edge.from != null && get(edge.from);
      let endDelta = edge.to != null && get(edge.to);
      if (!startDelta && !endDelta) continue;
      if (carryLooseEnds && !(edge.locked ?? edge.source?.locked)) {
        if (edge.from == null) {
          startDelta = endDelta;
          if (edge.freeFrom) edge.freeFrom = { x: edge.freeFrom.x + startDelta.x, y: edge.freeFrom.y + startDelta.y };
        }
        if (edge.to == null) {
          endDelta = startDelta;
          if (edge.freeTo) edge.freeTo = { x: edge.freeTo.x + endDelta.x, y: edge.freeTo.y + endDelta.y };
        }
      }
      shiftRoute(edge.points, startDelta || ZERO, endDelta || ZERO, true);
      shiftRoute(edge.waypoints, startDelta || ZERO, endDelta || ZERO, false);
    }
  }

  function wrap(ctx, text, width, limit = Infinity) {
    const lines = [];
    for (const paragraph of String(text || "").split(/\r?\n/)) {
      if (lines.length >= limit) break;
      if (ctx.measureText(paragraph).width <= width) {
        lines.push(paragraph);
        continue;
      }
      let line = "";
      for (const word of paragraph.split(/\s+/)) {
        if (lines.length >= limit) break;
        const candidate = line ? line + " " + word : word;
        if (line && ctx.measureText(candidate).width > width) {
          lines.push(line);
          line = "";
          if (lines.length >= limit) break;
        }
        if (ctx.measureText(word).width <= width) {
          line = line ? line + " " + word : word;
          continue;
        }
        for (const char of word) {
          if (line && ctx.measureText(line + char).width > width) {
            lines.push(line);
            line = "";
            if (lines.length >= limit) break;
          }
          line += char;
        }
      }
      if (line && lines.length < limit) lines.push(line);
    }
    return lines;
  }

  function dash(ctx, style, lineWidth) {
    const width = Math.max(1, lineWidth);
    if (style === "dashed") ctx.setLineDash([width * 5, width * 4]);
    if (style === "dotted") ctx.setLineDash([width, width * 3]);
  }

  function arrow(ctx, kind, point, adjacent, size, color, background, clearance = false) {
    if (typeof kind !== "string" || !kind || !adjacent) return;
    ctx.save();
    ctx.translate(point.x, point.y);
    ctx.rotate(Math.atan2(point.y - adjacent.y, point.x - adjacent.x));
    ctx.setLineDash([]);
    ctx.strokeStyle = color;
    const outlined = kind.includes("outline");
    ctx.fillStyle = outlined ? background : color;
    ctx.beginPath();
    if (kind.startsWith("circle") || kind === "dot") {
      ctx.arc(-size * .43, 0, size * .45, 0, 2 * Math.PI);
      ctx.fill();
      if (outlined || clearance) ctx.stroke();
    } else if (kind.startsWith("diamond")) {
      ctx.moveTo(0, 0);
      ctx.lineTo(-size * .6, -size * .36);
      ctx.lineTo(-size * 1.2, 0);
      ctx.lineTo(-size * .6, size * .36);
      ctx.closePath();
      ctx.fill();
      if (outlined || clearance) ctx.stroke();
    } else if (kind === "bar") {
      ctx.moveTo(0, -size * .5);
      ctx.lineTo(0, size * .5);
      ctx.stroke();
    } else if (kind.startsWith("crowfoot")) {
      ctx.moveTo(0, -size * .5);
      ctx.lineTo(-size * .55, 0);
      ctx.lineTo(0, size * .5);
      ctx.stroke();
    } else {
      ctx.moveTo(-size, -size * .4);
      ctx.lineTo(0, 0);
      ctx.lineTo(-size, size * .4);
      if (kind.startsWith("triangle")) {
        ctx.closePath();
        ctx.fill();
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  function importShape(ctx, node, style) {
    const halfW = node.w / 2;
    const halfH = node.h / 2;
    ctx.beginPath();
    if (node.kind === "ellipse") {
      ctx.ellipse(halfW, halfH, halfW, halfH, 0, 0, 2 * Math.PI);
    } else if (node.kind === "diamond") {
      ctx.moveTo(halfW, 0);
      ctx.lineTo(node.w, halfH);
      ctx.lineTo(halfW, node.h);
      ctx.lineTo(0, halfH);
      ctx.closePath();
    } else if (node.kind === "freedraw" && node.source?.points?.length) {
      ctx.moveTo(...node.source.points[0]);
      for (const point of node.source.points.slice(1)) ctx.lineTo(...point);
    } else {
      ctx.roundRect(0, 0, node.w, node.h, style.roundness ? Math.min(16, halfW, halfH) : 0);
    }
  }

  function fillShape(ctx, style, width, height) {
    const background = style.backgroundColor;
    if (blank(background)) return;
    if (!style.fillStyle || style.fillStyle === "solid") {
      ctx.fillStyle = background;
      ctx.fill();
      return;
    }
    ctx.save();
    ctx.clip();
    ctx.beginPath();
    const step = Math.max(5, Math.max(width, height) / 260, number(style.strokeWidth, 1) * 4);
    for (let x = -height; x <= width; x += step) {
      ctx.moveTo(x, height);
      ctx.lineTo(x + height, 0);
      if (style.fillStyle === "cross-hatch") {
        ctx.moveTo(x, 0);
        ctx.lineTo(x + height, height);
      }
    }
    ctx.strokeStyle = background;
    ctx.lineWidth = number(style.strokeWidth, 1);
    ctx.stroke();
    ctx.restore();
  }

  function cameraBounds(camera, width, height, padding = 0) {
    return {
      left: (-camera.x - padding) / camera.zoom, right: (width - camera.x + padding) / camera.zoom,
      top: (-camera.y - padding) / camera.zoom, bottom: (height - camera.y + padding) / camera.zoom,
    };
  }

  class LGFCanvas {
    static moveNodes = moveNodes;

    constructor(canvas, callbacks = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d", { alpha: false });
      this.edgeLayer = document.createElement("canvas");
      this.callbacks = callbacks;
      this.camera = { x: 0, y: 0, zoom: 1 };
      this.graph = { nodes: [], edges: [], settings: {} };
      this.byId = new Map();
      this.hidden = new Set();
      this.groupSelection = new Set();
      this.tool = "select";
      this.images = new Map();
      this.textLayouts = new WeakMap();
      this.hoverNodeId = null;
      this.width = 0;
      this.height = 0;
      this.touches = new Map();
      this.geometryDirty = true;
      this.listeners = [];
      this.observer = new ResizeObserver(() => this.draw());
      this.observer.observe(canvas);
      this.listen(canvas, "pointerdown", (event) => this.pointerDown(event));
      this.listen(canvas, "pointermove", (event) => this.pointerMove(event));
      this.listen(canvas, "pointerup", (event) => this.pointerUp(event));
      this.listen(canvas, "pointercancel", (event) => this.pointerUp(event, true));
      this.listen(canvas, "pointerleave", (event) => {
        if (!this.drag) {
          this.hover = null;
          this.hoverGrip = null;
          if (!event.relatedTarget?.closest?.("[data-canvas-hover-add]")) this.setNodeHover(null);
          this.syncCursor();
          this.draw();
        }
      });
      this.listen(canvas, "contextmenu", (event) => this.contextMenu(event));
      this.listen(canvas, "dblclick", (event) => this.doubleClick(event));
      this.listen(canvas, "wheel", (event) => this.wheel(event), { passive: false });
      this.listen(window, "keydown", (event) => {
        if (event.code === "Space" && !event.target?.closest?.("input,textarea,select,button,summary,a,[contenteditable]")) {
          this.space = true;
          this.clearNodeHover();
          event.preventDefault();
          this.syncCursor();
        }
        if (event.key === "Escape") {
          this.cancelNavigation();
          this.cancelConnection();
          this.cancelMarquee();
          this.blankTap = null;
        }
      });
      this.listen(window, "keyup", (event) => {
        if (event.code === "Space") this.releaseSpace();
      });
      this.listen(window, "blur", () => {
        this.releaseSpace();
        this.clearNodeHover();
        this.cancelMarquee();
        this.blankTap = null;
      });
      this.draw();
    }

    releaseSpace() {
      this.space = false;
      this.syncCursor();
    }

    listen(target, name, listener, options) {
      target.addEventListener(name, listener, options);
      this.listeners.push(() => target.removeEventListener(name, listener, options));
    }

    destroy() {
      this.destroyed = true;
      this.cancelNavigation();
      for (const cached of this.images.values()) cached.preview?.close();
      this.images.clear();
      clearTimeout(this.viewportTimer);
      this.observer.disconnect();
      this.mapObserver?.disconnect();
      this.mapListener?.();
      this.listeners.forEach((remove) => remove());
      cancelAnimationFrame(this.frame);
    }

    setGraph(graph, { viewport } = {}) {
      this.cancelNavigation();
      if (this.graph.assets !== graph.assets) {
        for (const cached of this.images.values()) cached.preview?.close();
        this.images.clear();
      }
      if (this.graph !== graph) this.blankTap = null;
      this.graph = graph;
      this.fontSizes = window.LGFText.fontSizes(graph);      // Existing files keep their geometry until Auto format has sized their      // boxes for the hierarchy. This avoids clipping larger new headings.      for (const node of graph.nodes) if (node.textLayoutVersion !== 1) this.fontSizes.set(node.id, window.LGFText.baseSize(graph));
      this.byId = new Map(graph.nodes.map((node) => [node.id, node]));
      this.syncTextBounds();
      if (this.hoverNodeId != null && !this.byId.has(this.hoverNodeId)) this.clearNodeHover();
      this.geometryDirty = true;
      if (viewport && typeof viewport === "object") this.setViewport(viewport);
      if (viewport === true && graph.viewport) this.setViewport(graph.viewport);
      this.draw();
    }

    setCollapsed(collapsed) {
      const collapsedIds = new Set(collapsed || []);
      const children = new Map();
      for (const edge of this.graph.edges) {
        if (edge.kind !== "tree" || !edge.from || !edge.to) continue;
        if (!children.has(edge.from)) children.set(edge.from, []);
        children.get(edge.from).push(edge.to);
      }
      const hidden = new Set();
      const queue = [];
      for (const id of collapsedIds) queue.push(...(children.get(id) || []));
      for (let i = 0; i < queue.length; i++) {
        const id = queue[i];
        if (hidden.has(id) || collapsedIds.has(id)) continue;
        hidden.add(id);
        queue.push(...(children.get(id) || []));
      }
      this.setHidden(hidden);
    }

    setHidden(ids) {
      this.hidden = ids instanceof Set ? ids : new Set(ids || []);
      if (this.hidden.has(this.hoverNodeId)) this.clearNodeHover();
      this.geometryDirty = true;
      this.draw();
    }

    setSelection(id, kind = "node") {
      this.cancelNavigation();
      this.selection = id == null ? null : { id, kind };
      this.draw();
    }

    setGroupSelection(ids) {
      this.groupSelection = new Set(ids || []);
      this.draw();
    }

    setEditingNode(id) {
      this.editingNode = id;
      this.draw();
    }

    setTool(tool) {
      if (tool !== this.tool) {
        this.cancelConnection();
        this.cancelMarquee();
        this.blankTap = null;
      }
      this.tool = tool;
      if (tool !== "select") this.clearNodeHover();
      this.syncCursor();
      this.draw();
    }

    getViewport() {
      return { ...this.camera };
    }

    nodeScreenRect(id) {
      const node = this.byId.get(id);
      if (!node || this.hidden.has(id)) return null;
      const bounds = nodeBounds(node);
      const { x, y, zoom } = this.camera;
      const left = bounds.left * zoom + x;
      const top = bounds.top * zoom + y;
      const right = bounds.right * zoom + x;
      const bottom = bounds.bottom * zoom + y;
      return { x: left, y: top, left, top, right, bottom, width: right - left, height: bottom - top };
    }

    setViewport(viewport) {
      if (this.geometryDirty) this.sceneCache = null;
      this.viewportActive = true;
      clearTimeout(this.viewportTimer);
      this.viewportTimer = setTimeout(() => {
        this.viewportActive = false;
        this.draw();
      }, 120);
      this.camera = {
        x: number(viewport.x, this.camera.x), y: number(viewport.y, this.camera.y),
        zoom: clamp(number(viewport.zoom, this.camera.zoom), MIN, MAX),
      };
      this.callbacks.onViewport?.(this.getViewport());
      this.draw(true);
    }

    ensureGeometry() {
      if (!this.geometryDirty) return;
      this.navigationOverview = null;
      this.visibleNodes = this.graph.nodes.filter((node) => !this.hidden.has(node.id));
      this.nodesWithBounds = this.visibleNodes.map((node) => ({ node, bounds: nodeBounds(node) }));
      this.imageEntries = this.nodesWithBounds.filter(entry => entry.node.kind === 'image');
      this.boundsById = new Map(this.nodesWithBounds.map((entry) => [entry.node.id, entry]));
      this.edgesByNode = new Map();
      for (const edge of this.graph.edges) {
        for (const id of edge.from === edge.to ? [edge.from] : [edge.from, edge.to]) {
          if (id == null) continue;
          if (!this.edgesByNode.has(id)) this.edgesByNode.set(id, []);
          this.edgesByNode.get(id).push(edge);
        }
      }
      const visibleEdges = this.graph.edges.filter((edge) => !this.hidden.has(edge.from) && !this.hidden.has(edge.to));
      this.routing = window.LGFRoutes.create(visibleEdges, this.nodesWithBounds);
      this.routes = visibleEdges.map((edge) => buildRoute(edge, this.byId, this.routing)).filter(Boolean);
      this.routeById = new Map(this.routes.map((route) => [route.edge.id, route]));
      this.drawList = this.nodesWithBounds.slice();
      this.edgeStack = this.routes.slice().sort((a, b) =>
        Number(a.edge.kind === "tree") - Number(b.edge.kind === "tree") || (a.edge.z ?? -1) - (b.edge.z ?? -1));
      if (this.graph.extras?.source === "excalidraw") {
        const z = (entry) => entry.node.z ?? Infinity;
        this.drawList.sort((a, b) => z(a) - z(b));
      }
      this.fullBounds = combinedBounds(this.visibleNodes, this.routes);
      this.mapCache = null;
      this.geometryDirty = false;
    }

    fit(nodes) {
      this.cancelNavigation();
      this.ensureGeometry();
      const targets = Array.isArray(nodes) ? nodes : [nodes];
      const bounds = nodes == null ? this.fullBounds : combinedBounds(targets
        .map((entry) => typeof entry === "string" ? this.byId.get(entry) : entry).filter(Boolean));
      if (!bounds) return;
      const { width, height } = this.canvas.getBoundingClientRect();
      const marginX = Math.min(84, width * .1);
      const marginY = Math.min(78, height * .1);
      const zoom = clamp(Math.min((width - marginX * 2) / Math.max(1, bounds.right - bounds.left),
        (height - marginY * 2) / Math.max(1, bounds.bottom - bounds.top), 1.35), MIN, MAX);
      this.setViewport({ x: width / 2 - (bounds.left + bounds.right) * zoom / 2,
        y: height / 2 - (bounds.top + bounds.bottom) * zoom / 2, zoom });
    }

    focus(id) {
      this.cancelNavigation();
      const node = this.byId.get(id);
      if (!node) return;
      const position = center(node);
      const { width, height } = this.canvas.getBoundingClientRect();
      const targetZoom = Math.min(width * .75 / node.w, height * .75 / node.h, 1.4);
      const zoom = clamp(this.camera.zoom, Math.min(.74, targetZoom), targetZoom);
      this.setViewport({ x: width / 2 - position.x * zoom, y: height / 2 - position.y * zoom, zoom });
    }

    cancelNavigation() {
      cancelAnimationFrame(this.navigationFrame);
      this.navigationFrame = 0;
      this.navigationScene = null;
    }

    prepareNavigationScene(referenceZoom) {
      if (this.navigationOverview) {
        this.navigationScene = this.navigationOverview;
        return;
      }
      const bounds = this.fullBounds;
      if (!bounds) return;
      const worldWidth = Math.max(1, bounds.right - bounds.left + 80);
      const worldHeight = Math.max(1, bounds.bottom - bounds.top + 80);
      const scale = Math.min(2, 4096 / worldWidth, 4096 / worldHeight,
        Math.sqrt(8_000_000 / (worldWidth * worldHeight)));
      const surface = document.createElement('canvas');
      surface.width = Math.ceil(worldWidth * scale);
      surface.height = Math.ceil(worldHeight * scale);
      const camera = { x: (40 - bounds.left) * scale, y: (40 - bounds.top) * scale, zoom: scale };
      const saved = { canvas: this.canvas, ctx: this.ctx, camera: this.camera,
        selection: this.selection, groupSelection: this.groupSelection, navigationRasterizing: this.navigationRasterizing };
      const ctx = surface.getContext('2d');
      const background = this.graph.settings?.background || BACKGROUND;
      const light = lightColor(background);
      try {
        this.canvas = surface;
        this.ctx = ctx;
        this.selection = null;
        this.groupSelection = new Set();
        this.navigationRasterizing = true;
        // Raster scale controls memory, while line widths retain the trip's
        // normal viewing scale instead of growing with the overview bitmap.
        this.camera = { ...camera, zoom: Math.max(scale, referenceZoom) };
        ctx.setTransform(scale, 0, 0, scale, camera.x, camera.y);
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        for (const entry of this.drawList) if (isFrame(entry.node)) this.paintNode(entry.node, light, undefined, true);
        this.paintRoutes(bounds, this.drawList, background, light, true);
        for (const entry of this.drawList) if (!isFrame(entry.node)) this.paintNode(entry.node, light, undefined, true);
      } finally {
        Object.assign(this, saved);
      }
      this.navigationScene = this.navigationOverview = { canvas: surface, camera };
    }

    navigate(id, fromId, { startAtNode = false } = {}) {
      this.cancelNavigation();
      const target = this.byId.get(id);
      if (!target) return;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        this.focus(id);
        return;
      }
      this.ensureGeometry();
      if (startAtNode && this.byId.has(fromId)) this.focus(fromId);
      const parents = new Map([[fromId, null]]);
      const queue = this.byId.has(fromId) ? [fromId] : [];
      // Connections are traversable in both directions, including graph links.
      for (let index = 0; index < queue.length && !parents.has(id); index++) {
        const here = queue[index];
        for (const edge of this.edgesByNode.get(here) || []) {
          const next = edge.from === here ? edge.to : edge.from;
          if (!this.byId.has(next) || this.hidden.has(next) || parents.has(next)) continue;
          parents.set(next, here);
          queue.push(next);
        }
      }
      const path = [];
      if (parents.has(id) && id !== fromId) {
        for (let next = id; next !== fromId; next = parents.get(next)) path.push(this.byId.get(next));
        path.reverse();
      } else path.push(target);
      const { width, height } = this.canvas.getBoundingClientRect();
      const start = { point: this.toWorld({ x: width / 2, y: height / 2 }), zoom: this.camera.zoom };
      const stops = [start, ...path.map(node => ({ point: center(node),
        zoom: clamp(start.zoom, Math.min(.74, width * .75 / node.w, height * .75 / node.h),
          Math.min(width * .75 / node.w, height * .75 / node.h, 1.4)) }))];
      const times = [0];
      for (let index = 1; index < stops.length; index++) {
        const a = stops[index - 1], b = stops[index];
        const pixels = Math.hypot(b.point.x - a.point.x, b.point.y - a.point.y) * Math.min(a.zoom, b.zoom);
        const zoomTravel = Math.abs(Math.log(b.zoom / a.zoom));
        times.push(times.at(-1) + clamp(180 + 500 * Math.log1p(pixels / (Math.min(width, height) * .5)) +
          zoomTravel * 150, 180, 3000));
      }
      const duration = times.at(-1);
      const cruise = stops.slice(1).map((stop, index) => Math.max(MIN, Math.min(stops[index].zoom, stop.zoom,
        Math.min(width, height) * .65 / Math.max(1, Math.hypot(stop.point.x - stops[index].point.x,
          stop.point.y - stops[index].point.y)))));
      // Stay pulled back across long branches, rather than zooming all the way
      // in and out at every intermediate node.
      for (let index = 1; index < stops.length - 1; index++) {
        stops[index].zoom = Math.min(stops[index].zoom, cruise[index - 1], cruise[index]);
      }
      const velocity = index => {
        if (!index || index === stops.length - 1) return { x: 0, y: 0 };
        const result = {};
        for (const axis of ['x', 'y']) {
          const before = (stops[index].point[axis] - stops[index - 1].point[axis]) / (times[index] - times[index - 1]);
          const after = (stops[index + 1].point[axis] - stops[index].point[axis]) / (times[index + 1] - times[index]);
          // Monotone tangents keep unevenly spaced hops from overshooting.
          result[axis] = before * after > 0 ? 2 * before * after / (before + after) : 0;
        }
        return result;
      };
      const velocities = stops.map((_, index) => velocity(index));
      this.prepareNavigationScene(Math.max(...stops.map(stop => stop.zoom)));
      const started = performance.now();
      const tick = now => {
        const elapsed = Math.min(duration, Math.max(0, now - started));
        let hop = 0;
        while (hop < path.length - 1 && elapsed >= times[hop + 1]) hop++;
        const hopDuration = times[hop + 1] - times[hop];
        const progress = elapsed === duration ? 1 : (elapsed - times[hop]) / hopDuration;
        const a = stops[hop], b = stops[hop + 1];
        const squared = progress * progress, cubed = squared * progress;
        const amount = 3 * squared - 2 * cubed;
        const point = {};
        for (const axis of ['x', 'y']) point[axis] = a.point[axis] * (1 - amount) + b.point[axis] * amount +
          hopDuration * (velocities[hop][axis] * (cubed - 2 * squared + progress) +
            velocities[hop + 1][axis] * (cubed - squared));
        const base = Math.exp(Math.log(a.zoom) * (1 - amount) + Math.log(b.zoom) * amount);
        const pullback = Math.max(0, Math.log(Math.min(a.zoom, b.zoom) / cruise[hop]));
        const zoom = base * Math.exp(-(Math.sin(Math.PI * progress) ** 2) * pullback);
        this.setViewport({ x: width / 2 - point.x * zoom, y: height / 2 - point.y * zoom, zoom });
        this.navigationFrame = elapsed < duration ? requestAnimationFrame(tick) : 0;
        if (!this.navigationFrame) {
          this.navigationScene = null;
          this.sceneCache = null;
        }
      };
      this.navigationFrame = requestAnimationFrame(tick);
    }

    zoomBy(factor, origin) {
      this.cancelNavigation();
      const { width, height } = this.canvas.getBoundingClientRect();
      const point = origin || { x: width / 2, y: height / 2 };
      const world = this.toWorld(point);
      const zoom = clamp(this.camera.zoom * factor, MIN, MAX);
      this.setViewport({ x: point.x - world.x * zoom, y: point.y - world.y * zoom, zoom });
    }

    getCenter() {
      const { width, height } = this.canvas.getBoundingClientRect();
      return this.toWorld({ x: width / 2, y: height / 2 });
    }

    moveNodes(deltas, options) {
      moveNodes(this.graph, deltas, options);
      this.geometryDirty = true;
      this.draw();
    }

    moveDraggingNode(node, target) {
      this.ensureGeometry();
      const delta = { x: target.x - node.x, y: target.y - node.y };
      if (!delta.x && !delta.y) return;
      node.x = target.x;
      node.y = target.y;
      const entry = this.boundsById.get(node.id);
      if (entry) entry.bounds = nodeBounds(node);
      for (const edge of this.edgesByNode.get(node.id) || []) {
        const startDelta = edge.from === node.id ? delta : ZERO;
        const endDelta = edge.to === node.id ? delta : ZERO;
        shiftRoute(edge.points, startDelta, endDelta, true);
        shiftRoute(edge.waypoints, startDelta, endDelta, false);
        const route = this.routeById.get(edge.id);
        if (route) {
          const preview = buildRoute(edge, this.byId);
          if (!preview) continue;
          const clips = this.routing.avoidanceClips(edge, preview.points, preview.curve, preview.rounded, node.id);
          Object.assign(route, { ...preview, clips });
        }
      }
      this.draw();
    }

    setMinimap(canvas) {
      this.mapListener?.();
      this.mapObserver?.disconnect();
      this.minimap = canvas;
      if (!canvas) return;
      this.mapObserver = new ResizeObserver(() => this.draw());
      this.mapObserver.observe(canvas);
      let drag;
      const mapPoint = (event) => {
        if (!this.mapTransform || !this.fullBounds) return null;
        const rect = canvas.getBoundingClientRect();
        const { x, y, scale } = this.mapTransform;
        return { x: (event.clientX - rect.left - x) / scale, y: (event.clientY - rect.top - y) / scale };
      };
      const navigate = (world, offset) => {
        const { zoom } = this.camera;
        this.setViewport({ x: this.width / 2 - (world.x + offset.x) * zoom,
          y: this.height / 2 - (world.y + offset.y) * zoom, zoom });
      };
      const start = (event) => {
        if (event.button !== 0 || drag) return;
        const world = mapPoint(event);
        if (!world) return;
        const { left, top, right, bottom } = cameraBounds(this.camera, this.width, this.height);
        const inside = world.x >= left && world.x <= right && world.y >= top && world.y <= bottom;
        const offset = inside ? { x: (left + right) / 2 - world.x, y: (top + bottom) / 2 - world.y } : ZERO;
        drag = { pointerId: event.pointerId, offset };
        canvas.setPointerCapture(event.pointerId);
        if (!inside) navigate(world, offset);
        event.preventDefault();
      };
      const move = (event) => {
        if (drag?.pointerId !== event.pointerId) return;
        const world = mapPoint(event);
        if (world) navigate(world, drag.offset);
      };
      const end = (event) => {
        if (drag?.pointerId === event.pointerId) drag = null;
      };
      const listeners = [["pointerdown", start], ["pointermove", move], ["pointerup", end],
        ["pointercancel", end], ["lostpointercapture", end]];
      for (const [type, handler] of listeners) canvas.addEventListener(type, handler);
      this.mapListener = () => {
        for (const [type, handler] of listeners) canvas.removeEventListener(type, handler);
      };
      this.draw();
    }

    toWorld(point) {
      return { x: (point.x - this.camera.x) / this.camera.zoom, y: (point.y - this.camera.y) / this.camera.zoom };
    }

    pointerPosition(event) {
      const rect = this.canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    }

    setNodeHover(id) {
      if (id === this.hoverNodeId) return;
      this.hoverNodeId = id;
      this.callbacks.onHoverNode?.(id);
    }

    clearNodeHover() {
      this.hover = null;
      this.hoverGrip = null;
      this.setNodeHover(null);
      this.syncCursor();
      this.draw();
    }

    updateNodeHover(screen, event) {
      if (this.tool !== "select" || this.space || event.pointerType === "touch") {
        this.setNodeHover(null);
        return;
      }
      if (this.hover) {
        this.setNodeHover(this.hover.id);
        return;
      }
      const previous = this.nodeScreenRect(this.hoverNodeId);
      const gap = 12;
      const nearButton = previous && Math.abs(screen.x - previous.right) <= gap &&
        Math.abs(screen.y - previous.top) <= gap;
      if (!nearButton) this.setNodeHover(null);
    }

    hitNode(point) {
      this.ensureGeometry();
      const padding = Math.min(12, 3 / this.camera.zoom);
      for (let i = this.visibleNodes.length - 1; i >= 0; i--) {
        const node = this.visibleNodes[i];
        let local = point;
        const angle = node.style?.angle;
        if (angle) {
          const origin = center(node);
          const dx = point.x - origin.x;
          const dy = point.y - origin.y;
          local = { x: origin.x + dx * Math.cos(angle) + dy * Math.sin(angle),
            y: origin.y - dx * Math.sin(angle) + dy * Math.cos(angle) };
        }
        const x = local.x - node.x;
        const y = local.y - node.y;
        if (x < -padding || x > node.w + padding || y < -padding || y > node.h + padding) continue;
        if (["frame", "magicframe"].includes(node.kind) && Math.min(x, y, node.w - x, node.h - y) > padding + 4) continue;
        if (node.kind === "diamond" || node.kind === "ellipse") {
          const dx = Math.abs(x - node.w / 2) / (node.w / 2 + padding);
          const dy = Math.abs(y - node.h / 2) / (node.h / 2 + padding);
          if ((node.kind === "diamond" ? dx + dy : dx * dx + dy * dy) > 1) continue;
        }
        return node;
      }
      return null;
    }

    hitEdge(point) {
      this.ensureGeometry();
      const padding = 7 / this.camera.zoom;
      const area = { left: point.x - padding, right: point.x + padding, top: point.y - padding, bottom: point.y + padding };
      let nearest = null;
      let distance = padding;
      for (let i = this.edgeStack.length - 1; i >= 0; i--) {
        const route = this.edgeStack[i];
        if (!intersects(route.bounds, area)) continue;
        if (route.clips?.some((box) => point.x > box.left && point.x < box.right && point.y > box.top && point.y < box.bottom)) continue;
        const samples = (route.points.length - 1) / 3 * 16;
        const points = route.curve ? Array.from({ length: samples + 1 }, (_, index) => curvePoint(route.points, index / samples)) : route.points;
        for (let j = 1; j < points.length; j++) {
          const offset = distanceToLine(point, points[j - 1], points[j]);
          if (offset >= distance) continue;
          nearest = route.edge;
          distance = offset;
        }
      }
      return nearest;
    }

    nodeGrip(node) {
      const origin = center(node);
      const angle = node.style?.angle || 0;
      return { x: origin.x + Math.cos(angle) * node.w / 2, y: origin.y + Math.sin(angle) * node.w / 2 };
    }

    hitGrip(point) {
      if (this.groupSelection.size > 1 || this.selection?.kind !== "node" || this.tool === "node" || this.tool === "pan") return null;
      const node = this.byId.get(this.selection.id);
      if (!node || this.editingNode === node.id || this.hidden.has(node.id) || node.w * this.camera.zoom < 18) return null;
      const grip = this.nodeGrip(node);
      return Math.hypot(grip.x - point.x, grip.y - point.y) <= 7 / this.camera.zoom ? node : null;
    }

    edgeGrips(route) {
      if (!route) return [];
      const { points, edge } = route;
      if (route.rerouted) {
        const routePoints = route.curve ? [points[0], routeMiddle(points, true), points.at(-1)] : points;
        const index = Math.max(1, Math.floor(routePoints.length / 2));
        return [{ point: routePoints[0], index: 0, routePoints },
          { point: routePoints.length > 2 ? routePoints[index] : routeMiddle(routePoints, false), index, routePoints },
          { point: routePoints.at(-1), index: routePoints.length - 1, routePoints }];
      }
      if (edge.points?.length > 2 || edge.waypoints?.length) return points.map((point, index) => ({ point, index }));
      return [
        { point: points[0], index: 0 },
        { point: routeMiddle(points, route.curve), index: 1 },
        { point: points.at(-1), index: 2 },
      ];
    }

    hitEdgeGrip(point) {
      if (this.groupSelection.size > 1 || this.selection?.kind !== "edge" || this.tool !== "select") return null;
      this.ensureGeometry();
      const route = this.routeById.get(this.selection.id);
      const handles = this.edgeGrips(route);
      let grip;
      let distance = 8 / this.camera.zoom;
      for (const item of handles) {
        const offset = Math.hypot(item.point.x - point.x, item.point.y - point.y);
        if (offset >= distance) continue;
        grip = item;
        distance = offset;
      }
      if (!grip) return null;
      const side = grip === handles[0] ? "from" : grip === handles.at(-1) ? "to" : null;
      return { edge: route.edge, grip, side };
    }

    select(id, kind = "node") {
      if (id == null) this.groupSelection.clear();
      this.setSelection(id, kind);
      this.callbacks.onSelect?.(id, kind);
    }

    cancelConnection() {
      if (!this.connection) return;
      this.connection = null;
      this.draw();
    }

    cancelMarquee() {
      if (this.drag?.type !== "marquee") return;
      const { pointerId } = this.drag;
      this.drag = null;
      this.touches.delete(pointerId);
      this.suppressDoubleClick = true;
      if (this.canvas.hasPointerCapture?.(pointerId)) this.canvas.releasePointerCapture(pointerId);
      this.syncCursor();
      this.draw();
    }

    syncCursor() {
      const pan = this.tool === "pan" || this.space;
      this.canvas.style.cursor = this.drag?.type === "pan" && this.drag.moved || this.drag?.type === "node" && this.drag.moved ? "grabbing" :
        pan ? "grab" : this.drag?.type === "marquee" || this.tool === "connect" || this.tool === "node" || this.hoverGrip ? "crosshair" :
        this.hover ? "pointer" : "default";
    }

    pointerDown(event) {
      this.cancelNavigation();
      const screen = this.pointerPosition(event);
      const time = number(event.timeStamp, performance.now());
      const firstTap = this.blankTap;
      this.blankTap = null;
      this.suppressDoubleClick = false;
      if (event.pointerType === "touch") {
        if (this.touches.size >= 2) return;
        this.touches.set(event.pointerId, screen);
        if (this.touches.size === 2) {
          const [first, second] = this.touches.values();
          const middle = mix(first, second, .5);
          if (this.drag?.changed) this.callbacks.onChange?.();
          this.cancelConnection();
          this.guides = null;
          this.drag = { type: "pinch", zoom: this.camera.zoom, origin: this.toWorld(middle),
            distance: Math.hypot(first.x - second.x, first.y - second.y) };
          this.canvas.setPointerCapture(event.pointerId);
          event.preventDefault();
          return;
        }
      }
      if (event.button !== 0 && event.button !== 1) return;
      this.canvas.focus({ preventScroll: true });
      const point = this.toWorld(screen);
      const node = this.hitNode(point);
      const grip = this.hitGrip(point);
      const edgeGrip = this.hitEdgeGrip(point);
      if (this.space || this.tool === "pan" || event.button === 1) {
        this.drag = { type: "pan", screen, camera: { ...this.camera } };
      } else if (edgeGrip && !this.connection && this.tool === "select") {
        this.drag = { type: "edge", screen, ...edgeGrip };
      } else if ((this.tool === "connect" || grip || this.connection) && (node || grip || this.connection)) {
        this.drag = { type: "connect", screen, from: this.connection?.from || grip?.id || node?.id,
          startNew: !this.connection };
        this.connection ??= { from: this.drag.from };
        this.connection.point = point;
      } else if (this.tool === "node" && !node) {
        this.drag = { type: "create", screen, point };
      } else if (node) {
        this.select(node.id);
        this.drag = { type: "node", node, screen, x: node.x, y: node.y, point };
      } else {
        const edge = this.hitEdge(point);
        if (edge) this.select(edge.id, "edge");
        const slop = event.pointerType === "touch" ? 24 : 14;
        const doubleTap = firstTap && firstTap.pointerType === event.pointerType && time >= firstTap.time && time - firstTap.time <= DOUBLE_TAP_DELAY &&
          Math.hypot(screen.x - firstTap.screen.x, screen.y - firstTap.screen.y) <= slop;
        if (!edge && this.tool === "select" && (event.shiftKey || doubleTap)) {
          this.drag = { type: "marquee", screen, point, doubleTap };
        } else {
          this.drag = { type: "pan", screen, camera: { ...this.camera }, clear: !edge,
            blankTap: !edge && this.tool === "select", time };
        }
      }
      this.drag.pointerId = event.pointerId;
      this.canvas.setPointerCapture(event.pointerId);
      this.syncCursor();
      this.draw();
      event.preventDefault();
    }

    pointerMove(event) {
      const screen = this.pointerPosition(event);
      if (this.touches.has(event.pointerId)) this.touches.set(event.pointerId, screen);
      if (this.drag?.type === "pinch") {
        if (!this.touches.has(event.pointerId) || this.touches.size < 2) return;
        const [first, second] = this.touches.values();
        const middle = mix(first, second, .5);
        const distance = Math.hypot(first.x - second.x, first.y - second.y);
        const zoom = clamp(this.drag.zoom * distance / Math.max(1, this.drag.distance), MIN, MAX);
        this.setViewport({ x: middle.x - this.drag.origin.x * zoom, y: middle.y - this.drag.origin.y * zoom, zoom });
        return;
      }
      if (this.drag && event.pointerId !== this.drag.pointerId) return;
      const point = this.toWorld(screen);
      if (!this.drag) {
        const previousGrip = this.hoverGrip;
        this.hover = this.hitNode(point);
        this.hoverGrip = this.hitGrip(point) || this.hitEdgeGrip(point);
        this.updateNodeHover(screen, event);
        if (this.connection) {
          this.connection.point = point;
          this.connection.target = this.hover?.id;
          this.draw();
        } else if (Boolean(previousGrip) !== Boolean(this.hoverGrip)) {
          this.draw();
        }
        this.syncCursor();
        return;
      }
      const drag = this.drag;
      const dx = screen.x - drag.screen.x;
      const dy = screen.y - drag.screen.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      if (!drag.moved) this.setNodeHover(null);
      drag.moved = true;
      if (drag.type === "pan") {
        this.setViewport({ x: drag.camera.x + dx, y: drag.camera.y + dy, zoom: drag.camera.zoom });
      } else if (drag.type === "marquee") {
        drag.box = pointBounds([drag.point, point]);
        this.draw();
      } else if (drag.type === "node") {
        const target = this.snapped(drag.node, drag.x + point.x - drag.point.x, drag.y + point.y - drag.point.y,
          event.shiftKey || event.altKey);
        if (target.x !== drag.node.x || target.y !== drag.node.y) {
          if (!drag.changed) this.callbacks.onBeforeChange?.();
          drag.changed = true;
          this.moveDraggingNode(drag.node, target);
        }
        this.draw();
      } else if (drag.type === "connect" && this.connection) {
        this.connection.point = point;
        this.connection.target = this.hitNode(point)?.id;
        this.draw();
      } else if (drag.type === "edge") {
        if (!drag.changed) this.callbacks.onBeforeChange?.();
        drag.changed = true;
        this.moveEdgeGrip(drag, point);
      }
      this.syncCursor();
    }

    pointerUp(event, cancelled = false) {
      const trackedTouch = this.touches.delete(event.pointerId);
      if (this.drag?.type === "pinch") {
        if (!trackedTouch) return;
        const remaining = this.touches.entries().next().value;
        this.drag = remaining ? { type: "pan", pointerId: remaining[0], screen: remaining[1],
          camera: { ...this.camera }, moved: true } : null;
        this.syncCursor();
        this.draw();
        return;
      }
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      const drag = this.drag;
      const screen = this.pointerPosition(event);
      const point = this.toWorld(screen);
      this.drag = null;
      this.guides = null;
      if (drag.changed) {
        if (drag.type === "edge" && drag.side && !cancelled) this.bindEdge(drag, point);
        this.geometryDirty = true;
        this.callbacks.onChange?.();
      } else if (drag.type === "create" && !drag.moved && !cancelled) {
        const grid = this.gridSize();
        const snapped = this.graph.settings?.snap === false || event.shiftKey ? point : {
          x: Math.round(point.x / grid) * grid, y: Math.round(point.y / grid) * grid,
        };
        this.callbacks.onCreate?.(snapped);
      } else if (drag.type === "pan" && drag.clear && !drag.moved && !cancelled) {
        const time = number(event.timeStamp, performance.now());
        if (drag.blankTap && time - drag.time <= DOUBLE_TAP_DELAY) {
          this.blankTap = { time, screen, pointerType: event.pointerType };
        }
        this.select(null);
      } else if (drag.type === "marquee" && !cancelled) {
        const moved = drag.moved || Math.hypot(screen.x - drag.screen.x, screen.y - drag.screen.y) >= 4;
        if (moved) {
          this.suppressDoubleClick = true;
          const box = pointBounds([drag.point, point]);
          this.ensureGeometry();
          const ids = this.nodesWithBounds.filter((entry) => hitsMarquee(entry, box)).map(({ node }) => node.id);
          this.setSelection(ids.length === 1 ? ids[0] : null);
          this.setGroupSelection(ids);
          this.callbacks.onMarquee?.(ids);
        } else if (drag.doubleTap && event.pointerType === "touch") {
          this.suppressDoubleClick = true;
          this.callbacks.onCreate?.(point);
        } else {
          this.select(null);
        }
      }
      if (drag.type === "connect" && this.connection) {
        const target = this.hitNode(point);
        if (!cancelled && target && target.id !== drag.from) {
          this.callbacks.onConnect?.({ from: drag.from, to: target.id });
          this.cancelConnection();
        } else if (cancelled || drag.moved || !target && !drag.startNew) {
          this.cancelConnection();
        }
      }
      if (!cancelled && this.tool === "select" && !this.connection && event.pointerType !== "touch") {
        this.hover = this.hitNode(point);
        this.updateNodeHover(screen, event);
      }
      this.syncCursor();
      this.draw();
    }

    moveEdgeGrip(drag, point) {
      const { edge, grip, side } = drag;
      delete edge.layoutPath;
      if (grip.routePoints && !drag.materialized) {
        edge.points = grip.routePoints.map(({ x, y }) => ({ x, y }));
        delete edge.waypoints;
        delete edge.anchors;
        drag.materialized = true;
      }
      if (side) {
        edge[side] = null;
        if (edge.anchors) delete edge.anchors[side];
        if (edge.points?.length) edge.points[side === "from" ? 0 : edge.points.length - 1] = point;
        else edge[side === "from" ? "freeFrom" : "freeTo"] = point;
      } else if (edge.points?.length > 1) {
        if (edge.points.length === 2) edge.points.splice(1, 0, point);
        else edge.points[grip.index] = point;
      } else {
        edge.waypoints ??= [];
        edge.waypoints[grip.index - 1] = point;
      }
      const route = this.routeById.get(edge.id);
      const preview = route && buildRoute(edge, this.byId);
      if (preview) {
        const clips = this.routing.avoidanceClips(edge, preview.points, preview.curve, preview.rounded);
        Object.assign(route, { ...preview, clips });
      } else {
        this.geometryDirty = true;
      }
      this.draw();
    }

    bindEdge(drag, point) {
      const node = this.hitNode(point);
      if (!node) return;
      const { edge, side } = drag;
      const other = this.byId.get(edge[side === "from" ? "to" : "from"]);
      if (other?.id === node.id) return;
      edge[side] = node.id;
      if (edge.points?.length) {
        const anchor = port(node, other ? center(other) : point);
        edge.anchors ??= {};
        edge.anchors[side] = { x: anchor.x - node.x, y: anchor.y - node.y };
        edge.points[side === "from" ? 0 : edge.points.length - 1] = { x: anchor.x, y: anchor.y };
      }
      delete edge[side === "from" ? "freeFrom" : "freeTo"];
      this.geometryDirty = true;
    }

    doubleClick(event) {
      if (this.suppressDoubleClick) {
        this.suppressDoubleClick = false;
        event.preventDefault();
        return;
      }
      this.blankTap = null;
      if (this.tool === "pan" || this.tool === "connect") return;
      const point = this.toWorld(this.pointerPosition(event));
      const node = this.hitNode(point);
      if (node) this.callbacks.onEdit?.(node.id);
      else if (!this.hitEdge(point) && this.tool !== "node") this.callbacks.onCreate?.(point);
    }

    contextMenu(event) {
      if (!this.callbacks.onContext) return;
      event.preventDefault();
      const point = this.toWorld(this.pointerPosition(event));
      const node = this.hitNode(point);
      const edge = node ? null : this.hitEdge(point);
      if (node) this.select(node.id);
      if (edge) this.select(edge.id, "edge");
      this.callbacks.onContext({ id: node?.id || edge?.id, kind: node ? "node" : edge ? "edge" : null,
        ...point, clientX: event.clientX, clientY: event.clientY });
    }

    wheel(event) {
      this.cancelNavigation();
      event.preventDefault();
      this.blankTap = null;
      const unit = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? 360 : 1;
      const dx = number(event.deltaX, 0) * unit;
      const dy = number(event.deltaY, 0) * unit;
      const mouseWheel = event.deltaMode !== 0 || !dx && Number.isInteger(dy) && Math.abs(dy) >= 100 && dy % 50 === 0;
      if (event.ctrlKey || mouseWheel && !event.shiftKey) {
        if (dy) this.zoomBy(Math.exp(-clamp(dy, -160, 160) * .0024), this.pointerPosition(event));
      } else if (dx || dy) {
        const shift = event.shiftKey && !dx;
        this.setViewport({ ...this.camera, x: this.camera.x - (shift ? dy : dx), y: this.camera.y - (shift ? 0 : dy) });
      }
    }

    gridSize() {
      return clamp(number(this.graph.settings?.gridSize, 20), 4, 512);
    }

    snapped(node, x, y, ignore) {
      this.guides = null;
      if (ignore || this.graph.settings?.snap === false) return { x, y };
      this.ensureGeometry();
      const threshold = Math.min(50, 8 / this.camera.zoom);
      const grid = this.gridSize();
      let sx = { offset: Infinity };
      let sy = { offset: Infinity };
      for (const other of this.visibleNodes) {
        if (other.id === node.id) continue;
        if (Math.abs(other.y + other.h / 2 - y - node.h / 2) < 320 / this.camera.zoom) {
          for (const ratio of [0, .5, 1]) {
            const line = other.x + other.w * ratio;
            const offset = line - x - node.w * ratio;
            if (Math.abs(offset) < Math.abs(sx.offset) && Math.abs(offset) <= threshold) {
              sx = { offset, line, min: Math.min(y, other.y), max: Math.max(y + node.h, other.y + other.h) };
            }
          }
        }
        if (Math.abs(other.x + other.w / 2 - x - node.w / 2) < 440 / this.camera.zoom) {
          for (const ratio of [0, .5, 1]) {
            const line = other.y + other.h * ratio;
            const offset = line - y - node.h * ratio;
            if (Math.abs(offset) < Math.abs(sy.offset) && Math.abs(offset) <= threshold) {
              sy = { offset, line, min: Math.min(x, other.x), max: Math.max(x + node.w, other.x + other.w) };
            }
          }
        }
      }
      const gx = Math.round(x / grid) * grid - x;
      const gy = Math.round(y / grid) * grid - y;
      const xGuide = Number.isFinite(sx.offset);
      const yGuide = Number.isFinite(sy.offset);
      this.guides = { x: xGuide ? sx : null, y: yGuide ? sy : null };
      return { x: x + (xGuide ? sx.offset : Math.abs(gx) <= threshold ? gx : 0),
        y: y + (yGuide ? sy.offset : Math.abs(gy) <= threshold ? gy : 0) };
    }

    draw(cameraOnly = false) {
      if (this.destroyed) return;
      // Content and selection redraws invalidate the camera-only bitmap.
      if (!cameraOnly || this.geometryDirty) this.sceneCache = null;
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.paint();
      });
    }

    sizeCanvas(canvas) {
      const dpr = Math.min(devicePixelRatio || 1, 2.5);
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, rect.width);
      const height = Math.max(1, rect.height);
      const pixelWidth = Math.round(width * dpr);
      const pixelHeight = Math.round(height * dpr);
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      return { width, height, dpr };
    }

    prepareViewportScene(width, height, dpr, background, light) {
      const desired = Math.min(512, Math.max(256, Math.min(width, height) * .65));
      const budget = 16_000_000 / (dpr * dpr);
      const allowed = (Math.sqrt((width - height) ** 2 + 4 * budget) - width - height) / 4;
      const margin = Math.max(96, Math.min(desired, allowed));
      const renderWidth = width + margin * 2, renderHeight = height + margin * 2;
      const renderDpr = Math.min(dpr, Math.sqrt(16_000_000 / (renderWidth * renderHeight)));
      const surface = this.sceneCache?.canvas || document.createElement('canvas');
      const pixelWidth = Math.ceil(renderWidth * renderDpr), pixelHeight = Math.ceil(renderHeight * renderDpr);
      if (surface.width !== pixelWidth) surface.width = pixelWidth;
      if (surface.height !== pixelHeight) surface.height = pixelHeight;
      const ctx = surface.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);ctx.clearRect(0, 0, surface.width, surface.height);
      const camera = { ...this.camera }, bounds = cameraBounds(camera, width, height, margin);
      const entries = this.drawList.filter(entry => intersects(entry.bounds, bounds));
      const saved = { canvas: this.canvas, ctx: this.ctx, camera: this.camera, navigationRasterizing: this.navigationRasterizing };
      try {
        this.canvas = surface;this.ctx = ctx;
        this.camera = { ...camera, x: camera.x + margin, y: camera.y + margin };
        this.navigationRasterizing = this.viewportActive;
        ctx.setTransform(renderDpr * camera.zoom, 0, 0, renderDpr * camera.zoom,
          (camera.x + margin) * renderDpr, (camera.y + margin) * renderDpr);
        ctx.lineJoin = 'round';ctx.lineCap = 'round';
        for (const entry of entries) if (isFrame(entry.node)) this.paintNode(entry.node, light, undefined, true);
        this.paintRoutes(bounds, entries, background, light, true);
        for (const entry of entries) if (!isFrame(entry.node)) this.paintNode(entry.node, light, undefined, true);
      } finally { Object.assign(this, saved); }
      return this.sceneCache = { canvas: surface, camera, width, height, dpr, margin, bounds };
    }

    paintViewportScene(cache, dpr) {
      const { x, y, zoom } = this.camera, ratio = zoom / cache.camera.zoom;
      this.ctx.setTransform(dpr * ratio, 0, 0, dpr * ratio,
        (x - (cache.camera.x + cache.margin) * ratio) * dpr,
        (y - (cache.camera.y + cache.margin) * ratio) * dpr);
      this.ctx.drawImage(cache.canvas, 0, 0, cache.width + cache.margin * 2, cache.height + cache.margin * 2);
    }

    paint() {
      this.ensureGeometry();
      const { width, height, dpr } = this.sizeCanvas(this.canvas);
      this.width = width;this.height = height;
      const { x, y, zoom } = this.camera, ctx = this.ctx;
      const background = this.graph.settings?.background || BACKGROUND, light = lightColor(background);
      const area = cameraBounds(this.camera, width, height, 160);
      const visible = this.drawList.filter(entry => intersects(entry.bounds, area));
      // Start image decoding well before a picture approaches the padded cache.
      const preload = cameraBounds(this.camera, width, height, Math.max(width, height) * 1.25);
      for (const entry of this.imageEntries) if (intersects(entry.bounds, preload)) this.imageRecord(entry.node);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = background;ctx.fillRect(0, 0, width, height);
      if (this.graph.settings?.grid !== false) this.paintGrid(ctx, x, y, zoom, light);
      if (this.navigationScene) {
        const scene = this.navigationScene, scale = zoom / scene.camera.zoom;
        ctx.setTransform(dpr * scale, 0, 0, dpr * scale,
          (x - scene.camera.x * scale) * dpr, (y - scene.camera.y * scale) * dpr);
        ctx.drawImage(scene.canvas, 0, 0);
      } else if (!this.drag || ['pan', 'pinch'].includes(this.drag.type)) {
        let cached = this.sceneCache;
        const ratio = cached ? zoom / cached.camera.zoom : 0;
        const guard = cameraBounds(this.camera, width, height, 64);
        const covered = cached && guard.left >= cached.bounds.left && guard.right <= cached.bounds.right &&
          guard.top >= cached.bounds.top && guard.bottom <= cached.bounds.bottom;
        if (!(this.viewportActive && covered && cached.dpr === dpr && cached.width === width && cached.height === height && ratio >= .5 && ratio <= 2)) {
          cached = this.prepareViewportScene(width, height, dpr, background, light);
        }
        this.paintViewportScene(cached, dpr);
      } else {
        const marquee = this.drag.type === 'marquee' ? this.drag.box : null;
        ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, x * dpr, y * dpr);
        const paint = entry => this.paintNode(entry.node, light, marquee ? hitsMarquee(entry, marquee) : undefined, true);
        for (const entry of visible) if (isFrame(entry.node)) paint(entry);
        this.paintRoutes(area, visible, background, light, true);
        for (const entry of visible) if (!isFrame(entry.node)) paint(entry);
      }
      ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, x * dpr, y * dpr);
      this.paintTextLayer(area, visible, light, background);
      if (this.guides) this.paintGuides(light);
      if (this.connection) this.paintConnection(light);
      if (this.drag?.type === 'marquee') this.paintMarquee(this.drag.box, light);
      else if (!this.drag || this.drag.type !== 'pan') this.paintControls(light, background);
      if (this.minimap) this.paintMinimap();
    }

    paintGrid(ctx, x, y, zoom, light) {
      let step = this.gridSize() * zoom;
      while (step < 20) step *= 2;
      const firstX = ((x % step) + step) % step;
      const firstY = ((y % step) + step) % step;
      ctx.fillStyle = light ? "#cdcdcd5c" : "#eeeeee23";
      const size = .9;
      for (let dotX = firstX; dotX < this.width; dotX += step) {
        for (let dotY = firstY; dotY < this.height; dotY += step) ctx.fillRect(dotX, dotY, size, size);
      }
    }

    paintNode(node, light, inMarquee, geometryOnly = false) {
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const style = node.style || {};
      const selectedNode = this.groupSelection.has(node.id) || this.selection?.kind === "node" && this.selection.id === node.id;
      const selected = (inMarquee ?? selectedNode) && this.editingNode !== node.id;
      const target = this.connection?.target === node.id && this.connection.from !== node.id;
      const imported = node.kind === "image" || Boolean(node.source) ||
        (node.style && !["node", "branch", "root", "card"].includes(node.kind));
      ctx.save();
      ctx.translate(node.x, node.y);
      if (style.angle) {
        ctx.translate(node.w / 2, node.h / 2);
        ctx.rotate(style.angle);
        ctx.translate(-node.w / 2, -node.h / 2);
      }
      if (imported) this.paintImported(node, style, light, geometryOnly);
      else this.paintCard(node, light, selected || target, geometryOnly);
      if (imported && (selected || target)) {
        ctx.strokeStyle = light ? ACCENT : LIGHT_ACCENT;
        ctx.lineWidth = 1.35 / zoom;
        const outside = 2 / zoom;
        ctx.strokeRect(-outside, -outside, node.w + outside * 2, node.h + outside * 2);
      }
      ctx.restore();
    }

    paintTextLayer(area, visible, light, background) {
      for (const route of this.edgeStack) if (route.edge.label && intersects(route.bounds, area) &&
        number(route.edge.textStyle?.opacity, 100) > 0) this.paintEdgeLabel(this.ctx, route, background, light);
      for (const { node } of visible) {
        if (node.kind === 'image' || !(node.label || node.body)) continue;
        const ctx = this.ctx, style = node.style || {};
        const imported = Boolean(node.source) || style && !['node', 'branch', 'root', 'card'].includes(node.kind);
        ctx.save();
        ctx.translate(node.x, node.y);
        if (style.angle) {
          ctx.translate(node.w / 2, node.h / 2);
          ctx.rotate(style.angle);
          ctx.translate(-node.w / 2, -node.h / 2);
        }
        if (imported) {
          const color = style.strokeColor || (light ? '#262626' : '#dddddd');
          ctx.globalAlpha = clamp(number(style.opacity, 100) / 100, 0, 1);
          if (isFrame(node)) {
            ctx.font = '13px system-ui, sans-serif';
            ctx.fillStyle = color;
            ctx.fillText(node.label, 0, -7);
          } else this.paintImportedText(node, color);
        } else this.paintCardText(node, light);
        ctx.restore();
      }
    }

    paintCard(node, light, highlighted, geometryOnly = false) {
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const root = node.kind === "root";
      const branch = node.kind === "branch";
      const middle = node.h / 2;
      const radius = Math.min(4, middle, node.w / 2);
      ctx.beginPath();
      ctx.roundRect(0, 0, node.w, node.h, radius);
      ctx.fillStyle = light ? highlighted ? "#f5f5f5" : "#ffffff" : highlighted ? "#2b2b2b" : "#222222";
      ctx.fill();
      ctx.strokeStyle = highlighted ? light ? ACCENT : LIGHT_ACCENT : node.color ? colorOf(node) : light ? "#d8d8d8" : "#565656";
      ctx.globalAlpha = highlighted || !node.color ? 1 : .55;
      ctx.lineWidth = (highlighted ? 1.35 : .75) / zoom;
      ctx.stroke();
      ctx.globalAlpha = 1;
      if (!geometryOnly) this.paintCardText(node, light);
    }

    getTextLayout(node, width, weight = '') {
      const base = window.LGFText.baseSize(this.graph);
      const size = this.fontSizes?.get(node.id) || base;
      let cached = this.textLayouts.get(node);
      if (cached?.label !== node.label || cached?.body !== node.body || cached?.width !== width ||
        cached?.size !== size || cached?.base !== base || cached?.weight !== weight) {
        cached = { ...window.LGFText.layout(this.ctx, node, width, size, base, weight),
          label: node.label, body: node.body, width, weight };
        this.textLayouts.set(node, cached);
      }
      return cached;
    }

    visibleTextLines(layout, width) {
      // A stale height must never hide a heading. Notes stay compact, while
      // every line of the actual label is always present.
      const titleCount = layout.lines.filter(line => line.part === 'title').length;
      const lines = layout.lines.slice(0, Math.max(7, titleCount));
      if (lines.length && lines.length < layout.lines.length) {
        const last = { ...lines.at(-1) };
        this.ctx.font = last.font;
        while (last.text && this.ctx.measureText(last.text + '…').width > width) last.text = last.text.slice(0, -1);
        last.text += '…';
        lines[lines.length - 1] = last;
      }
      return lines;
    }

    syncTextBounds() {
      const grown = new Set();
      for (const node of this.graph.nodes) {
        if (['image', 'frame', 'magicframe', 'freedraw'].includes(node.kind) || !(node.label || node.body) ||
          (node.locked ?? node.source?.locked)) continue;
        const preferred = window.LGFText.preferredBox(node, this.fontSizes.get(node.id), window.LGFText.baseSize(this.graph));
        const width = Math.max(node.w, preferred.w);
        if (width > node.w) { node.w = width; grown.add(node.id); }
        const bare = node.kind === 'text', inset = bare ? 2 : Math.min(12, node.w * .1);
        const weight = window.LGFText.weightFor(node, this.fontSizes.get(node.id), window.LGFText.baseSize(this.graph));
        const layout = this.getTextLayout(node, Math.max(1, node.w - inset * 2), weight);
        const lines = this.visibleTextLines(layout, Math.max(1, node.w - inset * 2));
        const needed = Math.ceil((lines.length ? lines.at(-1).y + lines.at(-1).height : 0) + inset * 2);
        if (needed > node.h) { node.h = needed; grown.add(node.id); }
      }
      if (!grown.size) return;
      // Keep bound arrow ends on the enlarged box, rather than in its text.
      for (const edge of this.graph.edges) for (const [side, id, otherId] of [
        ['from', edge.from, edge.to], ['to', edge.to, edge.from]]) {
        if (!grown.has(id) || !edge.anchors?.[side] || (edge.locked ?? edge.source?.locked)) continue;
        const node = this.byId.get(id), other = this.byId.get(otherId);
        if (!other) continue;
        const end = port(node, center(other));
        edge.anchors[side] = { x: end.x - node.x, y: end.y - node.y };
      }
      if (this.graph.settings?.autoSpace && window.LGFLayout?.repairSpacing) {
        moveNodes(this.graph, window.LGFLayout.repairSpacing(this.graph, [...grown]), { carryLooseEnds: true });
      }
    }

    paintCardText(node, light) {
      const ctx = this.ctx, left = Math.min(12, node.w * .15), available = Math.max(1, node.w - left * 2);
      const weight = node.kind === 'root' ? '600 ' : (this.fontSizes?.get(node.id) || 18) > window.LGFText.baseSize(this.graph) ? '550 ' : '';
      const layout = this.getTextLayout(node, available, weight);
      const height = Math.max(1, node.h - 12);
      const lines = this.visibleTextLines(layout, available, height);
      const shownHeight = lines.length ? lines.at(-1).y + lines.at(-1).height : 0;
      const startY = Math.max(6, (node.h - shownHeight) / 2);
      ctx.save();
      ctx.beginPath();ctx.rect(left, 0, available, Math.max(node.h, shownHeight + 12));ctx.clip();
      ctx.textBaseline = 'top';ctx.textAlign = 'left';
      for (const line of lines) {
        ctx.font = line.font;
        ctx.fillStyle = line.part === 'body' ? light ? '#666666' : '#aaaaaa' : light ? '#262626' : '#eeeeee';
        ctx.fillText(line.text, left, startY + line.y);
      }
      ctx.restore();
    }

    paintImported(node, style, light, geometryOnly = false) {
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const stroke = style.strokeColor || (light ? "#262626" : "#dddddd");
      ctx.globalAlpha = clamp(number(style.opacity, 100) / 100, 0, 1);
      ctx.lineWidth = Math.max(.45 / zoom, number(style.strokeWidth, 1));
      ctx.strokeStyle = stroke;
      dash(ctx, style.strokeStyle, ctx.lineWidth);
      if (node.kind === "image") {
        this.paintImage(node);
      } else if (node.kind !== "text") {
        importShape(ctx, node, style);
        fillShape(ctx, style, node.w, node.h);
        if (!blank(stroke) && node.kind !== "embeddable") {
          importShape(ctx, node, style);
          ctx.stroke();
        }
        if (!geometryOnly && (node.kind === "frame" || node.kind === "magicframe")) {
          ctx.font = "13px system-ui, sans-serif";
          ctx.fillStyle = stroke;
          ctx.fillText(node.label, 0, -7);
        }
      }
      if (!geometryOnly && !["image", "frame", "magicframe"].includes(node.kind) && (node.label || node.body)) {
        this.paintImportedText(node, stroke);
      }
      ctx.globalAlpha = 1;
    }

    paintImportedText(node, fallbackColor) {
      const ctx = this.ctx, style = node.textStyle || node.style || {};
      if (Number.isFinite(style.fontSize) && style.fontSize <= 0) return;
      const textOnly = node.kind === 'text';
      const align = style.textAlign || (textOnly ? 'left' : 'center');
      const inset = textOnly ? 2 : Math.min(12, node.w * .1);
      const available = Math.max(1, node.w - inset * 2);
      const availableHeight = Math.max(1, node.h - inset * 2, textOnly ? window.LGFText.baseSize(this.graph) * 1.25 : 0);
      const layout = this.getTextLayout(node, available);
      const lines = this.visibleTextLines(layout, available, availableHeight);
      const height = lines.length ? lines.at(-1).y + lines.at(-1).height : 0;
      const startY = style.verticalAlign === 'bottom' ? node.h - height - inset :
        style.verticalAlign === 'middle' || !textOnly && !style.verticalAlign ? (node.h - height) / 2 : inset;
      const startX = align === 'center' ? node.w / 2 : align === 'right' ? node.w - inset : inset;
      ctx.save();
      ctx.beginPath();ctx.rect(0, 0, node.w, Math.max(node.h, height + inset * 2));ctx.clip();
      ctx.fillStyle = style.strokeColor || fallbackColor;
      ctx.textBaseline = 'top';ctx.textAlign = align;
      for (const line of lines) {
        ctx.font = line.font;
        ctx.fillText(line.text, startX, startY + line.y);
      }
      ctx.restore();
    }

    imageRecord(node) {
      const file = this.graph.assets?.[node.assetId];
      const candidate = typeof file === "string" ? file : file?.dataURL;
      const url = typeof candidate === "string" && /^data:image\//i.test(candidate) ? candidate : null;
      let cached = this.images.get(node.assetId);
      if (url && cached?.url !== url) {
        const image = new Image();
        image.onload = () => {
          if (this.images.get(node.assetId) !== cached) return;
          this.navigationOverview = null;
          // Decode a small travel preview ahead of time. Drawing the original
          // multi-megapixel images during a jump can block the main thread.
          if (window.createImageBitmap) {
            const ratio = Math.min(1, 768 / Math.max(image.naturalWidth, image.naturalHeight));
            cached.previewReady = window.createImageBitmap(image, {
              resizeWidth: Math.max(1, Math.round(image.naturalWidth * ratio)),
              resizeHeight: Math.max(1, Math.round(image.naturalHeight * ratio)), resizeQuality: 'low',
            }).then(preview => {
              if (this.images.get(node.assetId) !== cached) { preview.close(); return; }
              cached.preview = preview;
              this.navigationOverview = null;
            }).catch(() => {});
          }
          this.draw();
        };
        cached = { image, url };
        this.images.set(node.assetId, cached);
        image.src = url;
      }
      return url ? cached : null;
    }

    paintImage(node) {
      const ctx = this.ctx, cached = this.imageRecord(node);
      const original = cached?.image;
      const image = this.navigationRasterizing && cached?.preview || original;
      if (!original?.complete || !original.naturalWidth) {
        ctx.fillStyle = "#8f8f8f22";
        ctx.fillRect(0, 0, node.w, node.h);
        const inset = Math.min(8, node.w * .1);
        ctx.fillStyle = "#6a6a6a";
        ctx.font = Math.min(15, node.h / 3) + "px system-ui, sans-serif";
        ctx.textBaseline = "middle";
        ctx.fillText(node.label || "Image", inset, node.h / 2, node.w - inset * 2);
        return;
      }
      const flip = node.style?.scale;
      if (flip) {
        ctx.translate(flip[0] < 0 ? node.w : 0, flip[1] < 0 ? node.h : 0);
        ctx.scale(flip[0] < 0 ? -1 : 1, flip[1] < 0 ? -1 : 1);
      }
      const crop = node.source?.crop;
      if (crop?.width > 0 && crop.height > 0) {
        const ratioX = image.width / original.naturalWidth, ratioY = image.height / original.naturalHeight;
        ctx.drawImage(image, crop.x * ratioX, crop.y * ratioY, crop.width * ratioX, crop.height * ratioY, 0, 0, node.w, node.h);
      } else {
        ctx.drawImage(image, 0, 0, node.w, node.h);
      }
    }

    paintRoutes(area, nodes, background, light, geometryOnly = false) {
      const routes = this.edgeStack.filter((route) => intersects(route.bounds, area));
      if (!routes.length) return;
      const layer = this.edgeLayer;
      if (layer.width !== this.canvas.width) layer.width = this.canvas.width;
      if (layer.height !== this.canvas.height) layer.height = this.canvas.height;
      const ctx = layer.getContext("2d");
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, layer.width, layer.height);
      ctx.setTransform(this.ctx.getTransform());
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (const route of routes) this.paintEdge(ctx, route, background, light);
      for (const route of routes) if (!geometryOnly && route.edge.label && number(route.edge.textStyle?.opacity, 100) > 0) {
        this.paintEdgeLabel(ctx, route, background, light);
      }

      // This is an edge-only layer, so clearing the clearance never erases graph content.
      const padding = Math.min(4, .85 / this.camera.zoom);
      ctx.save();
      ctx.globalCompositeOperation = "destination-out";
      ctx.fillStyle = "black";
      for (const { node, bounds: { left, top, right, bottom } } of nodes) {
        if (!isFrame(node)) ctx.fillRect(left - padding, top - padding, right - left + 2 * padding, bottom - top + 2 * padding);
      }
      ctx.restore();
      this.ctx.save();
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.drawImage(layer, 0, 0);
      this.ctx.restore();
    }

    paintEdge(ctx, route, background, light) {
      const { edge, points, curve } = route;
      const zoom = this.camera.zoom;
      const selected = this.selection?.kind === "edge" && this.selection.id === edge.id;
      const style = edge.style || {};
      const imported = Boolean(edge.style || edge.source);
      const normalColor = light ? "#a6a6a6" : "#888888";
      const color = selected ? light ? ACCENT : LIGHT_ACCENT : style.strokeColor || edge.color || normalColor;
      const desiredWidth = selected ? 1.7 / zoom : Math.max(.55 / zoom, number(style.strokeWidth, 1));
      const lineWidth = route.planned && route.maxWidth > 0 ? Math.min(desiredWidth, route.maxWidth) : desiredWidth;
      const alpha = selected ? 1 : imported ? clamp(number(style.opacity, 100) / 100, 0, 1) : .76;
      if (!alpha || blank(color)) return;
      const corner = route.rounded ?? (style.roundness && !edge.source?.elbowed ? .14 : 0);
      let path = route.path;
      if (!path || route.pathPoints !== points || route.pathCorner !== corner) {
        path = new Path2D();
        path.moveTo(points[0].x, points[0].y);
        if (curve) {
          for (let i = 1; i + 2 < points.length; i += 3) {
            const [first, last, end] = points.slice(i, i + 3);
            path.bezierCurveTo(first.x, first.y, last.x, last.y, end.x, end.y);
          }
        } else if (corner && points.length > 2) {
          for (let i = 1; i < points.length - 1; i++) {
            const amount = window.LGFRoutes.cornerAmount(corner, i);
            if (!amount) {
              path.lineTo(points[i].x, points[i].y);
              continue;
            }
            const [before, turn, after] = window.LGFRoutes.roundedCorner(points[i - 1], points[i], points[i + 1], amount);
            path.lineTo(before.x, before.y);
            path.quadraticCurveTo(turn.x, turn.y, after.x, after.y);
          }
          path.lineTo(points.at(-1).x, points.at(-1).y);
        } else {
          for (let i = 1; i < points.length; i++) path.lineTo(points[i].x, points[i].y);
        }
        route.path = path;
        route.pathPoints = points;
        route.pathCorner = corner;
      }
      const arrowLength = Math.hypot(points.at(-1).x - points[0].x, points.at(-1).y - points[0].y);
      const size = Math.min(Math.max(7.5, lineWidth * 4.8), Math.max(7.5, arrowLength * .32),
        zoom < .18 ? 2.3 / zoom : Infinity);
      const start = style.startArrowhead, end = imported ? style.endArrowhead : "arrow";
      ctx.save();
      if (!route.planned && zoom >= .075) {
        ctx.globalCompositeOperation = "destination-out";
        ctx.strokeStyle = "black";
        ctx.lineWidth = lineWidth + Math.min(6, 1 / zoom);
        ctx.setLineDash([]);
        ctx.stroke(path);
        arrow(ctx, start, points[0], points[1], size, "black", "black", true);
        arrow(ctx, end, points.at(-1), points.at(-2), size, "black", "black", true);
      }
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.globalAlpha = alpha;
      dash(ctx, style.strokeStyle || (!imported && edge.kind === "link" ? "dashed" : null), lineWidth);
      ctx.stroke(path);
      arrow(ctx, start, points[0], points[1], size, color, background);
      arrow(ctx, end, points.at(-1), points.at(-2), size, color, background);
      ctx.restore();
    }

    paintEdgeLabel(ctx, route, background, light) {
      const { points, curve, edge } = route;
      const mid = routeMiddle(points, curve);
      const style = edge.textStyle || {};
      const size = number(style.fontSize, 12);
      const lineSize = size * number(style.lineHeight, 1.16);
      const lines = String(edge.label).split(/\r?\n/);
      ctx.save();
      ctx.fillStyle = background;
      ctx.font = size + "px Arial, system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      const labelWidth = Math.max(...lines.map((line) => ctx.measureText(line).width)) + 10;
      const labelHeight = lineSize * lines.length + 4;
      ctx.fillRect(mid.x - labelWidth / 2, mid.y - labelHeight / 2, labelWidth, labelHeight);
      ctx.globalAlpha = clamp(number(style.opacity, 100) / 100, 0, 1);
      ctx.fillStyle = style.strokeColor || (light ? "#565656" : "#cacaca");
      lines.forEach((line, i) => ctx.fillText(line, mid.x, mid.y + (i - (lines.length - 1) / 2) * lineSize));
      ctx.restore();
    }

    paintGuides(light) {
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const outset = 13 / zoom;
      ctx.save();
      ctx.strokeStyle = light ? "#929292" : LIGHT_ACCENT;
      ctx.lineWidth = 1 / zoom;
      ctx.setLineDash([4 / zoom, 4 / zoom]);
      ctx.beginPath();
      const { x, y } = this.guides;
      if (x) {
        ctx.moveTo(x.line, x.min - outset);
        ctx.lineTo(x.line, x.max + outset);
      }
      if (y) {
        ctx.moveTo(y.min - outset, y.line);
        ctx.lineTo(y.max + outset, y.line);
      }
      ctx.stroke();
      ctx.restore();
    }

    paintConnection(light) {
      const { from, target, point } = this.connection;
      const node = this.byId.get(from);
      if (!node || !point) return;
      const other = target && target !== from ? this.byId.get(target) : null;
      const start = port(node, other ? center(other) : point);
      const end = other ? port(other, center(node)) : point;
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      ctx.save();
      ctx.strokeStyle = light ? ACCENT : LIGHT_ACCENT;
      ctx.lineWidth = 1.5 / zoom;
      ctx.setLineDash([6 / zoom, 5 / zoom]);
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      const middle = (start.x + end.x) / 2;
      ctx.bezierCurveTo(middle, start.y, middle, end.y, end.x, end.y);
      ctx.stroke();
      ctx.restore();
    }

    paintMarquee(box, light) {
      const { left, top, right, bottom } = box;
      const ctx = this.ctx;
      ctx.save();
      ctx.fillStyle = light ? "#3636361a" : "#d3d3d325";
      ctx.strokeStyle = light ? ACCENT : LIGHT_ACCENT;
      ctx.lineWidth = 1 / this.camera.zoom;
      ctx.fillRect(left, top, right - left, bottom - top);
      ctx.strokeRect(left, top, right - left, bottom - top);
      ctx.restore();
    }

    paintControls(light, background) {
      if (!this.selection || this.tool === "pan" || this.groupSelection.size > 1) return;
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const accent = light ? ACCENT : LIGHT_ACCENT;
      ctx.save();
      if (this.selection.kind === "node" && this.tool !== "node") {
        const node = this.byId.get(this.selection.id);
        if (node && this.editingNode !== node.id && !this.hidden.has(node.id) && node.w * zoom >= 18) {
          const { x, y } = this.nodeGrip(node);
          const radius = 5 / zoom;
          ctx.lineWidth = 1.15 / zoom;
          ctx.strokeStyle = accent;
          ctx.fillStyle = this.hoverGrip === node ? light ? "#e5e5e5" : "#3a3a3a" : background;
          ctx.beginPath();
          ctx.arc(x, y, radius, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.beginPath();
          ctx.fillStyle = accent;
          ctx.arc(x, y, 1.45 / zoom, 0, 2 * Math.PI);
          ctx.fill();
        }
      }
      if (this.selection.kind === "edge" && this.tool === "select") {
        const handles = this.edgeGrips(this.routeById.get(this.selection.id));
        ctx.fillStyle = background;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.2 / zoom;
        for (const [i, { point: { x, y } }] of handles.entries()) {
          ctx.beginPath();
          if (i === 0 || i === handles.length - 1) ctx.arc(x, y, 4.5 / zoom, 0, 2 * Math.PI);
          else ctx.rect(x - 3.5 / zoom, y - 3.5 / zoom, 7 / zoom, 7 / zoom);
          ctx.fill();
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    paintMinimap() {
      const canvas = this.minimap;
      const ctx = canvas.getContext("2d");
      const { width, height, dpr } = this.sizeCanvas(canvas);
      const pixelWidth = canvas.width;
      const pixelHeight = canvas.height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#f8f8f8";
      ctx.fillRect(0, 0, pixelWidth, pixelHeight);
      if (!this.fullBounds) return;
      if (!this.mapCache || this.mapCache.width !== pixelWidth || this.mapCache.height !== pixelHeight) {
        const { left, right, top, bottom } = this.fullBounds;
        const scale = Math.min((width - 16) / Math.max(1, right - left), (height - 14) / Math.max(1, bottom - top));
        if (scale <= 0) return;
        const x = width / 2 - (left + right) / 2 * scale;
        const y = height / 2 - (top + bottom) / 2 * scale;
        const cache = document.createElement("canvas");
        cache.width = pixelWidth;
        cache.height = pixelHeight;
        const map = cache.getContext("2d");
        map.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * x, dpr * y);
        map.strokeStyle = "#ababab";
        map.lineWidth = .65 / scale;
        map.beginPath();
        for (const { points } of this.routes) {
          map.moveTo(points[0].x, points[0].y);
          map.lineTo(points.at(-1).x, points.at(-1).y);
        }
        map.stroke();
        for (const node of this.visibleNodes) {
          const color = colorOf(node);
          map.fillStyle = node.source && lightColor(color) ? "#888888" : color;
          map.fillRect(node.x, node.y, Math.max(1 / scale, node.w), Math.max(1 / scale, node.h));
        }
        this.mapCache = cache;
        this.mapTransform = { scale, x, y };
      }
      ctx.drawImage(this.mapCache, 0, 0);
      const { scale, x, y } = this.mapTransform;
      const view = cameraBounds(this.camera, this.width, this.height);
      const rectX = (x + view.left * scale) * dpr;
      const rectY = (y + view.top * scale) * dpr;
      const rectW = (view.right - view.left) * scale * dpr;
      const rectH = (view.bottom - view.top) * scale * dpr;
      ctx.strokeStyle = ACCENT;
      ctx.fillStyle = "#2a704e19";
      ctx.lineWidth = dpr;
      ctx.fillRect(rectX, rectY, rectW, rectH);
      ctx.strokeRect(rectX, rectY, rectW, rectH);
    }
  }

  window.LGFCanvas = LGFCanvas;
})();
