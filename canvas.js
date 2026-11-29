(function () {
  "use strict";

  const BACKGROUND = "#ffffff";
  const ACCENT = "#6354a7";
  const LIGHT_ACCENT = "#b7a7fa";
  const MIN = .0125;
  const MAX = 5;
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
  const intersects = (a, b) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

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

  function buildRoute(edge, byId) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    const imported = edge.points?.length > 1;
    if (!imported && !from && !to && !edge.freeFrom && !edge.freeTo) return null;
    const first = imported ? edge.points[0] : edge.freeFrom;
    const last = imported ? edge.points.at(-1) : edge.freeTo;
    const fromCenter = from ? center(from) : first || last || ZERO;
    const toCenter = to ? center(to) : last || first || ZERO;
    const start = from ? endpoint(from, edge.anchors?.from, toCenter) : first || fromCenter;
    const end = to ? endpoint(to, edge.anchors?.to, fromCenter) : last || toCenter;
    let points;
    let curve = false;
    if (imported) {
      points = [edge.anchors?.from ? start : first, ...edge.points.slice(1, -1), edge.anchors?.to ? end : last];
    } else if (edge.waypoints?.length) {
      points = [start, ...edge.waypoints, end];
    } else {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const shift = clamp(Math.hypot(dx, dy) * (edge.kind === "link" ? .6 : .48), 16, 210);
      if (from && from === to) {
        const loop = Math.max(48, from.h / 2);
        points = [
          { x: from.x + from.w, y: from.y + from.h * .35 },
          { x: from.x + from.w + loop, y: from.y - loop },
          { x: from.x + from.w + loop, y: from.y + from.h + loop },
          { x: from.x + from.w, y: from.y + from.h * .65 },
        ];
      } else if ((start.horizontal ?? end.horizontal) !== false) {
        const direction = Math.sign(dx) || 1;
        points = [start, { x: start.x + shift * direction, y: start.y },
          { x: end.x - shift * direction, y: end.y }, end];
      } else {
        const direction = Math.sign(dy) || 1;
        points = [start, { x: start.x, y: start.y + shift * direction },
          { x: end.x, y: end.y - shift * direction }, end];
      }
      curve = true;
    }
    return { edge, from, to, points, curve, bounds: pointBounds(points) };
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

  function moveNodes(graph, deltas) {
    const get = deltas instanceof Map ? (id) => deltas.get(id) : (id) => Object.hasOwn(deltas, id) ? deltas[id] : undefined;
    for (const node of graph.nodes) {
      const delta = get(node.id);
      if (!delta) continue;
      node.x += delta.x;
      node.y += delta.y;
    }
    for (const edge of graph.edges) {
      const startDelta = edge.from != null && get(edge.from);
      const endDelta = edge.to != null && get(edge.to);
      if (!startDelta && !endDelta) continue;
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

  function arrow(ctx, kind, point, adjacent, size, color, background) {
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
      if (outlined) ctx.stroke();
    } else if (kind.startsWith("diamond")) {
      ctx.moveTo(0, 0);
      ctx.lineTo(-size * .6, -size * .36);
      ctx.lineTo(-size * 1.2, 0);
      ctx.lineTo(-size * .6, size * .36);
      ctx.closePath();
      ctx.fill();
      if (outlined) ctx.stroke();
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
      this.callbacks = callbacks;
      this.camera = { x: 0, y: 0, zoom: 1 };
      this.graph = { nodes: [], edges: [], settings: {} };
      this.byId = new Map();
      this.hidden = new Set();
      this.tool = "select";
      this.images = new Map();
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
      this.listen(canvas, "pointerleave", () => {
        if (!this.drag) {
          this.hover = null;
          this.hoverGrip = null;
          this.draw();
        }
      });
      this.listen(canvas, "contextmenu", (event) => this.contextMenu(event));
      this.listen(canvas, "dblclick", (event) => this.doubleClick(event));
      this.listen(canvas, "wheel", (event) => this.wheel(event), { passive: false });
      this.listen(window, "keydown", (event) => {
        if (event.code === "Space" && !event.target?.closest?.("input,textarea,select,button,[contenteditable]")) {
          this.space = true;
          event.preventDefault();
          this.syncCursor();
        }
        if (event.key === "Escape") this.cancelConnection();
      });
      this.listen(window, "keyup", (event) => {
        if (event.code === "Space") this.releaseSpace();
      });
      this.listen(window, "blur", () => this.releaseSpace());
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
      this.observer.disconnect();
      this.mapObserver?.disconnect();
      this.mapListener?.();
      this.listeners.forEach((remove) => remove());
      cancelAnimationFrame(this.frame);
    }

    setGraph(graph, { viewport } = {}) {
      if (this.graph.assets !== graph.assets) this.images.clear();
      this.graph = graph;
      this.byId = new Map(graph.nodes.map((node) => [node.id, node]));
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
      this.geometryDirty = true;
      this.draw();
    }

    setSelection(id, kind = "node") {
      this.selection = id == null ? null : { id, kind };
      this.draw();
    }

    setTool(tool) {
      if (tool !== this.tool) this.cancelConnection();
      this.tool = tool;
      this.syncCursor();
      this.draw();
    }

    getViewport() {
      return { ...this.camera };
    }

    setViewport(viewport) {
      this.camera = {
        x: number(viewport.x, this.camera.x), y: number(viewport.y, this.camera.y),
        zoom: clamp(number(viewport.zoom, this.camera.zoom), MIN, MAX),
      };
      this.callbacks.onViewport?.(this.getViewport());
      this.draw();
    }

    ensureGeometry() {
      if (!this.geometryDirty) return;
      this.visibleNodes = this.graph.nodes.filter((node) => !this.hidden.has(node.id));
      this.nodesWithBounds = this.visibleNodes.map((node) => ({ node, bounds: nodeBounds(node) }));
      this.boundsById = new Map(this.nodesWithBounds.map((entry) => [entry.node.id, entry]));
      this.edgesByNode = new Map();
      for (const edge of this.graph.edges) {
        for (const id of edge.from === edge.to ? [edge.from] : [edge.from, edge.to]) {
          if (id == null) continue;
          if (!this.edgesByNode.has(id)) this.edgesByNode.set(id, []);
          this.edgesByNode.get(id).push(edge);
        }
      }
      this.routes = this.graph.edges
        .filter((edge) => !this.hidden.has(edge.from) && !this.hidden.has(edge.to))
        .map((edge) => buildRoute(edge, this.byId)).filter(Boolean);
      this.routeById = new Map(this.routes.map((route) => [route.edge.id, route]));
      this.drawList = [...this.routes, ...this.nodesWithBounds];
      if (this.graph.extras?.source === "excalidraw") {
        const z = (entry) => entry.node?.z ?? entry.edge?.z ?? (entry.node ? Infinity : -1);
        this.drawList.sort((a, b) => z(a) - z(b));
      }
      this.fullBounds = combinedBounds(this.visibleNodes, this.routes);
      this.mapCache = null;
      this.geometryDirty = false;
    }

    fit(nodes) {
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
      const node = this.byId.get(id);
      if (!node) return;
      const position = center(node);
      const { width, height } = this.canvas.getBoundingClientRect();
      const targetZoom = Math.min(width * .75 / node.w, height * .75 / node.h, 1.4);
      const zoom = clamp(this.camera.zoom, Math.min(.74, targetZoom), targetZoom);
      this.setViewport({ x: width / 2 - position.x * zoom, y: height / 2 - position.y * zoom, zoom });
    }

    zoomBy(factor, origin) {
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

    moveNodes(deltas) {
      moveNodes(this.graph, deltas);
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
        if (route) Object.assign(route, buildRoute(edge, this.byId));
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
      const navigate = (event) => {
        if (!this.mapTransform) return;
        const rect = canvas.getBoundingClientRect();
        const { x, y, scale } = this.mapTransform;
        const world = { x: (event.clientX - rect.left - x) / scale, y: (event.clientY - rect.top - y) / scale };
        this.setViewport({ x: this.width / 2 - world.x * this.camera.zoom,
          y: this.height / 2 - world.y * this.camera.zoom, zoom: this.camera.zoom });
      };
      const start = (event) => {
        canvas.setPointerCapture(event.pointerId);
        navigate(event);
      };
      const move = (event) => {
        if (canvas.hasPointerCapture(event.pointerId)) navigate(event);
      };
      canvas.addEventListener("pointerdown", start);
      canvas.addEventListener("pointermove", move);
      this.mapListener = () => {
        canvas.removeEventListener("pointerdown", start);
        canvas.removeEventListener("pointermove", move);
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
      const padding = 8 / this.camera.zoom;
      const area = { left: point.x - padding, right: point.x + padding, top: point.y - padding, bottom: point.y + padding };
      for (let i = this.routes.length - 1; i >= 0; i--) {
        const route = this.routes[i];
        if (!intersects(route.bounds, area)) continue;
        const points = route.curve ? Array.from({ length: 17 }, (_, index) => cubicPoint(route.points, index / 16)) : route.points;
        for (let j = 1; j < points.length; j++) {
          if (distanceToLine(point, points[j - 1], points[j]) <= padding) return route.edge;
        }
      }
      return null;
    }

    nodeGrip(node) {
      const origin = center(node);
      const angle = node.style?.angle || 0;
      return { x: origin.x + Math.cos(angle) * node.w / 2, y: origin.y + Math.sin(angle) * node.w / 2 };
    }

    hitGrip(point) {
      if (this.selection?.kind !== "node" || this.tool === "node" || this.tool === "pan") return null;
      const node = this.byId.get(this.selection.id);
      if (!node || this.hidden.has(node.id) || node.w * this.camera.zoom < 18) return null;
      const grip = this.nodeGrip(node);
      return Math.hypot(grip.x - point.x, grip.y - point.y) <= 11 / this.camera.zoom ? node : null;
    }

    edgeGrips(route) {
      if (!route) return [];
      const { points, edge } = route;
      if (edge.points?.length > 2 || edge.waypoints?.length) return points.map((point, index) => ({ point, index }));
      return [
        { point: points[0], index: 0 },
        { point: route.curve ? cubicPoint(points, .5) : mix(points[0], points.at(-1), .5), index: 1 },
        { point: points.at(-1), index: 2 },
      ];
    }

    hitEdgeGrip(point) {
      if (this.selection?.kind !== "edge" || this.tool !== "select") return null;
      this.ensureGeometry();
      const route = this.routeById.get(this.selection.id);
      const handles = this.edgeGrips(route);
      const grip = handles.find(({ point: p }) => Math.hypot(p.x - point.x, p.y - point.y) <= 10 / this.camera.zoom);
      if (!grip) return null;
      const side = grip.index === 0 ? "from" : grip.index === handles.length - 1 ? "to" : null;
      return { edge: route.edge, grip, side };
    }

    select(id, kind = "node") {
      this.setSelection(id, kind);
      this.callbacks.onSelect?.(id, kind);
    }

    cancelConnection() {
      if (!this.connection) return;
      this.connection = null;
      this.draw();
    }

    syncCursor() {
      const pan = this.tool === "pan" || this.space;
      this.canvas.style.cursor = this.drag?.type === "pan" && this.drag.moved || this.drag?.type === "node" && this.drag.moved ? "grabbing" :
        pan ? "grab" : this.tool === "connect" || this.tool === "node" || this.hoverGrip ? "crosshair" :
        this.hover ? "pointer" : "default";
    }

    pointerDown(event) {
      const screen = this.pointerPosition(event);
      if (event.pointerType === "touch") {
        this.touches.set(event.pointerId, screen);
        if (this.touches.size === 2) {
          const [first, second] = this.touches.values();
          const middle = mix(first, second, .5);
          if (this.drag?.changed) this.callbacks.onChange?.();
          this.cancelConnection();
          this.drag = { type: "pinch", zoom: this.camera.zoom, origin: this.toWorld(middle),
            distance: Math.hypot(first.x - second.x, first.y - second.y) };
          this.canvas.setPointerCapture(event.pointerId);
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
        this.drag = { type: "pan", screen, camera: { ...this.camera }, clear: !edge };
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
        if (this.touches.size < 2) return;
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
      drag.moved = true;
      if (drag.type === "pan") {
        this.setViewport({ x: drag.camera.x + dx, y: drag.camera.y + dy, zoom: drag.camera.zoom });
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
      this.touches.delete(event.pointerId);
      if (this.drag?.type === "pinch") {
        this.drag = null;
        return;
      }
      if (!this.drag || this.drag.pointerId !== event.pointerId) return;
      const drag = this.drag;
      const point = this.toWorld(this.pointerPosition(event));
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
        this.select(null);
      }
      if (drag.type === "connect" && this.connection) {
        const target = this.hitNode(point);
        if (!cancelled && target && (target.id !== drag.from || !drag.moved && event.shiftKey)) {
          this.callbacks.onConnect?.({ from: drag.from, to: target.id });
          this.cancelConnection();
        } else if (cancelled || drag.moved || !target && !drag.startNew) {
          this.cancelConnection();
        }
      }
      this.syncCursor();
      this.draw();
    }

    moveEdgeGrip(drag, point) {
      const { edge, grip, side } = drag;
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
      this.geometryDirty = true;
      this.draw();
    }

    bindEdge(drag, point) {
      const node = this.hitNode(point);
      if (!node) return;
      const { edge, side } = drag;
      const other = this.byId.get(edge[side === "from" ? "to" : "from"]);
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
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? 360 : 1);
      if (event.shiftKey && !event.ctrlKey) {
        this.setViewport({ ...this.camera, x: this.camera.x - (event.deltaX || delta) });
        return;
      }
      this.zoomBy(Math.exp(-clamp(delta, -160, 160) * .0024), this.pointerPosition(event));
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

    draw() {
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

    paint() {
      this.ensureGeometry();
      const { width, height, dpr } = this.sizeCanvas(this.canvas);
      this.width = width;
      this.height = height;
      const { x, y, zoom } = this.camera;
      const ctx = this.ctx;
      const background = this.graph.settings?.background || BACKGROUND;
      const light = lightColor(background);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, width, height);
      if (this.graph.settings?.grid !== false) this.paintGrid(ctx, x, y, zoom, light);
      const area = cameraBounds(this.camera, width, height, 72);
      ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, x * dpr, y * dpr);
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (const entry of this.drawList) {
        if (!intersects(entry.bounds, area)) continue;
        if (entry.node) this.paintNode(entry.node, light);
        else this.paintEdge(entry, background, light);
      }
      if (this.guides) this.paintGuides(light);
      if (this.connection) this.paintConnection(light);
      if (!this.drag || this.drag.type !== "pan") this.paintControls(light, background);
      if (this.minimap) this.paintMinimap();
    }

    paintGrid(ctx, x, y, zoom, light) {
      let step = this.gridSize() * zoom;
      while (step < 20) step *= 2;
      const firstX = ((x % step) + step) % step;
      const firstY = ((y % step) + step) % step;
      ctx.fillStyle = light ? "#c9cdd85c" : "#ecedff23";
      const size = .9;
      for (let dotX = firstX; dotX < this.width; dotX += step) {
        for (let dotY = firstY; dotY < this.height; dotY += step) ctx.fillRect(dotX, dotY, size, size);
      }
    }

    paintNode(node, light) {
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const style = node.style || {};
      const selected = this.selection?.kind === "node" && this.selection.id === node.id;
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
      if (imported) this.paintImported(node, style, light);
      else this.paintCard(node, light, selected || target);
      if (imported && (selected || target)) {
        ctx.strokeStyle = light ? ACCENT : LIGHT_ACCENT;
        ctx.lineWidth = 1.35 / zoom;
        const outside = 2 / zoom;
        ctx.strokeRect(-outside, -outside, node.w + outside * 2, node.h + outside * 2);
      }
      ctx.restore();
    }

    paintCard(node, light, highlighted) {
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const root = node.kind === "root";
      const branch = node.kind === "branch";
      const middle = node.h / 2;
      const radius = Math.min(4, middle, node.w / 2);
      ctx.beginPath();
      ctx.roundRect(0, 0, node.w, node.h, radius);
      ctx.fillStyle = light ? highlighted ? "#f9f7ff" : "#ffffff" : highlighted ? "#29283a" : "#202330";
      ctx.fill();
      ctx.strokeStyle = highlighted ? light ? ACCENT : LIGHT_ACCENT : node.color ? colorOf(node) : light ? "#d6d8df" : "#545665";
      ctx.globalAlpha = highlighted || !node.color ? 1 : .55;
      ctx.lineWidth = (highlighted ? 1.35 : .75) / zoom;
      ctx.stroke();
      ctx.globalAlpha = 1;
      if (node.h * zoom < 15 || node.w * zoom < 28) return;
      const left = 12;
      const available = node.w - left * 2;
      if (available < 10) return;
      const hasBody = Boolean(node.body && node.h >= 55 && node.h * zoom >= 36);
      const size = root ? 16 : 14;
      const lineHeight = size + 3;
      ctx.font = (root ? "600 " : branch ? "550 " : "400 ") + size + "px system-ui, sans-serif";
      const titleLines = wrap(ctx, node.label || "Untitled", available, Math.max(1, Math.floor((node.h - 15) / lineHeight)));
      const showBody = hasBody && titleLines.length === 1;
      ctx.textBaseline = "middle";
      ctx.fillStyle = light ? "#25252c" : "#edeef2";
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, 0, available, node.h);
      ctx.clip();
      const titleY = showBody ? middle - 8 : middle - (titleLines.length - 1) * lineHeight / 2;
      titleLines.forEach((line, index) => ctx.fillText(line, left, titleY + index * lineHeight, available));
      if (showBody) {
        ctx.fillStyle = light ? "#646772" : "#a8aab7";
        ctx.font = "11px system-ui, sans-serif";
        ctx.fillText(String(node.body).split(/\r?\n/, 1)[0], left, middle + 10);
      }
      ctx.restore();
    }

    paintImported(node, style, light) {
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const stroke = style.strokeColor || (light ? "#25232e" : "#dcd7f4");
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
        if (node.kind === "frame" || node.kind === "magicframe") {
          ctx.font = "13px system-ui, sans-serif";
          ctx.fillStyle = stroke;
          ctx.fillText(node.label, 0, -7);
        }
      }
      if (!["image", "frame", "magicframe"].includes(node.kind) && (node.label || node.body)) {
        this.paintImportedText(node, stroke);
      }
      ctx.globalAlpha = 1;
    }

    paintImportedText(node, fallbackColor) {
      const ctx = this.ctx;
      const style = node.textStyle || node.style || {};
      const size = Math.max(1, number(style.fontSize, 18));
      if (size * this.camera.zoom < 4.5) return;
      const textOnly = node.kind === "text";
      const align = style.textAlign || (textOnly ? "left" : "center");
      const lineHeight = size * number(style.lineHeight, 1.18);
      const inset = textOnly ? 0 : Math.min(8, node.w * .1);
      const color = style.strokeColor || fallbackColor;
      const value = node.body ? node.label + "\n" + node.body : node.label;
      const source = node.textSource || (textOnly ? node.source : null);
      const unchanged = value.replace(/\r\n/g, "\n").trim() === String(source?.originalText ?? source?.text ?? "").replace(/\r\n/g, "\n").trim();
      ctx.font = size + "px Arial, system-ui, sans-serif";
      const lines = unchanged && source?.text ? source.text.split(/\r?\n/) : wrap(ctx, value, Math.max(4, node.w - inset * 2));
      ctx.fillStyle = color;
      ctx.textBaseline = "top";
      ctx.textAlign = align;
      const textHeight = lineHeight * lines.length;
      const startY = style.verticalAlign === "bottom" ? node.h - textHeight - inset :
        style.verticalAlign === "middle" || !textOnly && !style.verticalAlign ? (node.h - textHeight) / 2 : inset;
      const startX = align === "center" ? node.w / 2 : align === "right" ? node.w - inset : inset;
      lines.forEach((line, index) => ctx.fillText(line, startX, startY + index * lineHeight));
    }

    paintImage(node) {
      const ctx = this.ctx;
      const file = this.graph.assets?.[node.assetId];
      const candidate = typeof file === "string" ? file : file?.dataURL;
      const url = typeof candidate === "string" && /^data:image\//i.test(candidate) ? candidate : null;
      let cached = this.images.get(node.assetId);
      if (url && cached?.url !== url) {
        const image = new Image();
        image.onload = () => this.draw();
        cached = { image, url };
        this.images.set(node.assetId, cached);
        image.src = url;
      }
      const image = url ? cached?.image : null;
      if (!image?.complete || !image.naturalWidth) {
        ctx.fillStyle = "#8c8e9a22";
        ctx.fillRect(0, 0, node.w, node.h);
        if (node.w * this.camera.zoom > 69 && node.h * this.camera.zoom > 24) {
          ctx.fillStyle = "#696b76";
          ctx.font = Math.min(15, node.h / 3) + "px system-ui, sans-serif";
          ctx.textBaseline = "middle";
          ctx.fillText(node.label || "Image", 8, node.h / 2, Math.max(1, node.w - 16));
        }
        return;
      }
      const flip = node.style?.scale;
      if (flip) {
        ctx.translate(flip[0] < 0 ? node.w : 0, flip[1] < 0 ? node.h : 0);
        ctx.scale(flip[0] < 0 ? -1 : 1, flip[1] < 0 ? -1 : 1);
      }
      const crop = node.source?.crop;
      if (crop?.width > 0 && crop.height > 0) {
        ctx.drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, node.w, node.h);
      } else {
        ctx.drawImage(image, 0, 0, node.w, node.h);
      }
    }

    paintEdge(route, background, light) {
      const ctx = this.ctx;
      const { edge, points, curve } = route;
      const zoom = this.camera.zoom;
      const selected = this.selection?.kind === "edge" && this.selection.id === edge.id;
      const style = edge.style || {};
      const imported = Boolean(edge.style || edge.points);
      const normalColor = light ? "#a2a6b1" : "#858793";
      const color = selected ? light ? ACCENT : LIGHT_ACCENT : style.strokeColor || edge.color || normalColor;
      const lineWidth = selected ? 1.7 / zoom : Math.max(.7 / zoom, number(style.strokeWidth, 1));
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.globalAlpha = selected ? 1 : imported ? clamp(number(style.opacity, 100) / 100, 0, 1) : .76;
      dash(ctx, style.strokeStyle || (!imported && edge.kind === "link" ? "dashed" : null), lineWidth);
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      if (curve) {
        ctx.bezierCurveTo(points[1].x, points[1].y, points[2].x, points[2].y, points[3].x, points[3].y);
      } else if (style.roundness && points.length > 2 && !edge.source?.elbowed) {
        for (let i = 1; i < points.length - 1; i++) {
          const before = mix(points[i], points[i - 1], .14);
          const after = mix(points[i], points[i + 1], .14);
          ctx.lineTo(before.x, before.y);
          ctx.quadraticCurveTo(points[i].x, points[i].y, after.x, after.y);
        }
        ctx.lineTo(points.at(-1).x, points.at(-1).y);
      } else {
        for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      }
      ctx.stroke();
      if (imported) {
        const size = Math.max(7.5, lineWidth * 4.8);
        arrow(ctx, style.startArrowhead, points[0], points[1], size, color, background);
        arrow(ctx, style.endArrowhead, points.at(-1), points.at(-2), size, color, background);
      }
      if (edge.label && zoom > .19) this.paintEdgeLabel(route, background, light);
      ctx.restore();
    }

    paintEdgeLabel(route, background, light) {
      const ctx = this.ctx;
      const { points, curve, edge } = route;
      const mid = curve ? cubicPoint(points, .5) : points.length % 2 === 0 ?
        mix(points[points.length / 2 - 1], points[points.length / 2], .5) : points[(points.length - 1) / 2];
      const style = edge.textStyle || {};
      const size = number(style.fontSize, 12);
      const lineSize = size * number(style.lineHeight, 1.16);
      const lines = String(edge.label).split(/\r?\n/);
      ctx.globalAlpha = clamp(number(style.opacity, 100) / 100, 0, 1);
      ctx.fillStyle = background;
      ctx.font = size + "px Arial, system-ui, sans-serif";
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      const labelWidth = Math.max(...lines.map((line) => ctx.measureText(line).width)) + 10;
      const labelHeight = lineSize * lines.length + 4;
      ctx.fillRect(mid.x - labelWidth / 2, mid.y - labelHeight / 2, labelWidth, labelHeight);
      ctx.fillStyle = style.strokeColor || (light ? "#545664" : "#c8cad3");
      lines.forEach((line, i) => ctx.fillText(line, mid.x, mid.y + (i - (lines.length - 1) / 2) * lineSize));
    }

    paintGuides(light) {
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const outset = 13 / zoom;
      ctx.save();
      ctx.strokeStyle = light ? "#9c8fd0" : LIGHT_ACCENT;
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

    paintControls(light, background) {
      if (!this.selection || this.tool === "pan") return;
      const ctx = this.ctx;
      const zoom = this.camera.zoom;
      const accent = light ? ACCENT : LIGHT_ACCENT;
      ctx.save();
      if (this.selection.kind === "node" && this.tool !== "node") {
        const node = this.byId.get(this.selection.id);
        if (node && !this.hidden.has(node.id) && node.w * zoom >= 18) {
          const { x, y } = this.nodeGrip(node);
          const radius = 5 / zoom;
          ctx.lineWidth = 1.15 / zoom;
          ctx.strokeStyle = accent;
          ctx.fillStyle = this.hoverGrip === node ? light ? "#e9e2fc" : "#3b3457" : background;
          ctx.beginPath();
          ctx.arc(x, y, radius, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(x - 2.5 / zoom, y);
          ctx.lineTo(x + 2.5 / zoom, y);
          ctx.moveTo(x, y - 2.5 / zoom);
          ctx.lineTo(x, y + 2.5 / zoom);
          ctx.stroke();
        }
      }
      if (this.selection.kind === "edge" && this.tool === "select") {
        const handles = this.edgeGrips(this.routeById.get(this.selection.id));
        ctx.fillStyle = background;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.2 / zoom;
        for (const { point: { x, y }, index } of handles) {
          ctx.beginPath();
          if (index === 0 || index === handles.length - 1) ctx.arc(x, y, 4.5 / zoom, 0, 2 * Math.PI);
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
      ctx.fillStyle = "#f7f8fa";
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
        map.strokeStyle = "#a7abb5";
        map.lineWidth = .65 / scale;
        map.beginPath();
        for (const { points } of this.routes) {
          map.moveTo(points[0].x, points[0].y);
          map.lineTo(points.at(-1).x, points.at(-1).y);
        }
        map.stroke();
        for (const node of this.visibleNodes) {
          const color = colorOf(node);
          map.fillStyle = node.source && lightColor(color) ? "#868997" : color;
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
      ctx.strokeStyle = "#8775c4";
      ctx.fillStyle = "#8573c419";
      ctx.lineWidth = dpr;
      ctx.fillRect(rectX, rectY, rectW, rectH);
      ctx.strokeRect(rectX, rectY, rectW, rectH);
    }
  }

  window.LGFCanvas = LGFCanvas;
})();
