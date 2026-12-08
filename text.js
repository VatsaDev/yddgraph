(() => {
  'use strict';

  function wrap(ctx, text, width, limit = Infinity) {
    const lines = [];
    for (const paragraph of String(text || '').split(/\r?\n/)) {
      if (lines.length >= limit) break;
      if (ctx.measureText(paragraph).width <= width) { lines.push(paragraph); continue; }
      let line = '';
      for (const word of paragraph.split(/\s+/)) {
        if (lines.length >= limit) break;
        if (line && ctx.measureText(line + ' ' + word).width > width) {
          lines.push(line); line = '';
          if (lines.length >= limit) break;
        }
        if (ctx.measureText(word).width <= width) {
          line = line ? line + ' ' + word : word;
        } else {
          for (const char of word) {
            if (line && ctx.measureText(line + char).width > width) {
              lines.push(line); line = '';
              if (lines.length >= limit) break;
            }
            line += char;
          }
        }
      }
      if (line && lines.length < limit) lines.push(line);
    }
    return lines;
  }

  const MAX_WIDTH = 340, MAX_LINES = 7, LINE_HEIGHT = 1.25;
  const baseSize = graph => Math.max(12, Math.min(32, Number(graph?.settings?.baseFontSize) || 18));
  const textNode = node => !['image', 'frame', 'magicframe', 'freedraw'].includes(node.kind) && (node.label || node.body);
  const locked = node => node.locked ?? node.source?.locked;
  const weightFor = (node, size, base) => ['node', 'root', 'branch', 'card'].includes(node.kind) && !node.source
    ? node.kind === 'root' ? '600 ' : size > base ? '550 ' : '' : '';
  let measure, segmenter;
  const context = () => measure ||= document.createElement('canvas').getContext('2d');

  function sentences(text) {
    segmenter ||= typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('en', { granularity: 'sentence' }) : null;
    return String(text || '').split(/\r?\n/).flatMap(paragraph => {
      if (!paragraph) return [''];
      const urls = [];
      const protectedText = paragraph.replace(/https?:\/\/\S+/g, url => { urls.push(url); return '\ue000' + (urls.length - 1) + '\ue001'; });
      const parts = segmenter ? [...segmenter.segment(protectedText)].map(part => part.segment.trim()) :
        protectedText.split(/(?<=[.!?;])\s+(?=[A-Z])/);
      return parts.map(part => part.replace(/\ue000(\d+)\ue001/g, (_, index) => urls[Number(index)]));
    });
  }

  function sentenceWrap(ctx, text, width) {
    return sentences(text).flatMap(sentence => wrap(ctx, sentence, width));
  }

  function fontSizes(graph) {
    const base = baseSize(graph);
    const continuations = new Set(graph.nodes.filter(node => node.continuationOf).map(node => node.id));
    // Only the tree determines hierarchy. Graph cross-links do not promote a
    // node, and generated text continuations do not count as extra children.
    const tree = window.LGFLayout.hierarchy({ ...graph,
      edges: graph.edges.filter(edge => !edge.textContinuation && !continuations.has(edge.to)) });
    const heights = new Map(), sizes = new Map();
    for (let i = tree.order.length - 1; i >= 0; i--) {
      const id = tree.order[i], children = tree.children.get(id) || [];
      heights.set(id, Number(children.length > 1) + children.reduce((height, child) => Math.max(height, heights.get(child) || 0), 0));
    }
    for (const root of tree.roots) sizes.set(root, base + (heights.get(root) || 0) * 4);
    for (const id of tree.order) {
      const children = tree.children.get(id) || [];
      for (const child of children) sizes.set(child, Math.max(base, sizes.get(id) - (children.length > 1 ? 4 : 0)));
    }
    for (const node of graph.nodes) if (node.continuationOf || (tree.children.get(node.id)?.length || 0) < 2) sizes.set(node.id, base);
    return sizes;
  }

  function layout(ctx, node, width, size, base, weight = '') {
    const lines = [];
    let height = 0;
    for (const [part, value, fontSize] of [['title', node.label || '', size], ['body', node.body || '', base]]) {
      if (!value) continue;
      const font = (part === 'title' ? weight : '') + fontSize + 'px Arial, system-ui, sans-serif';
      ctx.font = font;
      for (const text of sentenceWrap(ctx, value, Math.max(1, width))) {
        lines.push({ text, font, size: fontSize, y: height, part, height: fontSize * LINE_HEIGHT });
        height += fontSize * LINE_HEIGHT;
      }
    }
    return { lines, height, size, base };
  }

  function preferredBox(node, size = 18, base = 18) {
    const ctx = context(), padding = node.kind === 'text' ? 4 : 24;
    const value = node.label + (node.body ? '\n' + node.body : '');
    const weight = weightFor(node, size, base);
    ctx.font = weight + size + 'px Arial, system-ui, sans-serif';
    const natural = Math.max(1, ...sentences(node.label || '').map(line => ctx.measureText(line).width));
    let width = value.length < 35 && !node.body ? Math.min(MAX_WIDTH, natural + 2) :
      Math.min(MAX_WIDTH, Math.max(180, Math.sqrt((node.label.length * size * size + (node.body?.length || 0) * base * base) * .7 * 1.7)));
    let fitted = layout(ctx, node, width, size, base, weight);
    while (fitted.lines.length > MAX_LINES && width < MAX_WIDTH) {
      width = Math.min(MAX_WIDTH, width + 20);
      fitted = layout(ctx, node, width, size, base, weight);
    }
    return { w: Math.ceil(width + padding), h: Math.ceil(Math.max(base * LINE_HEIGHT, fitted.height) + padding) };
  }

  function splitText(value, base, maxLines = MAX_LINES) {
    const ctx = context();
    ctx.font = base + 'px Arial, system-ui, sans-serif';
    const chunks = [];
    let current = '';
    for (const sentence of sentences(value)) {
      // Clause/word boundaries also handle informal run-on notes. No content
      // is discarded, and long URLs remain intact and wrap by character.
      const words = sentence.match(/\S+/g) || [''];
      let fragment = '';
      for (const word of words) {
        const candidate = fragment ? fragment + ' ' + word : word;
        if (fragment && (candidate.length > 240 || wrap(ctx, candidate, MAX_WIDTH).length > maxLines)) {
          append(fragment); fragment = word;
        } else fragment = candidate;
      }
      append(fragment);
    }
    function append(fragment) {
      const next = current ? current + '\n' + fragment : fragment;
      if (current && (next.length > 240 || sentenceWrap(ctx, next, MAX_WIDTH).length > maxLines)) {
        chunks.push(current.trim()); current = fragment;
      } else current = next;
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks.length ? chunks : [String(value || '')];
  }

  function prepare(graph, scope, uid) {
    const base = baseSize(graph), updates = new Map(), sizes = new Map(), edgeUpdates = new Map();
    const initialFonts = fontSizes(graph), ctx = context();
    const continuations = new Map();
    for (const edge of graph.edges) if (edge.textContinuation) {
      if (!continuations.has(edge.from)) continuations.set(edge.from, []);
      continuations.get(edge.from).push(edge);
    }
    const additions = [], links = [], selected = scope ? new Set(scope) : null;
    const nodes = graph.nodes.map(node => {
      if (!textNode(node) || locked(node) || scope && !scope.has(node.id)) return node;
      if (node.textLayoutVersion !== 1) updates.set(node.id, { textLayoutVersion: 1 });
      const size = initialFonts.get(node.id) || base;
      if (size > base && node.label.length > 42) {
        const clause = node.label.slice(18, 42).search(/[,;:]\s/);
        const end = clause >= 0 ? clause + 19 : node.label.lastIndexOf(' ', 42);
        if (end > 0) {
          const label = node.label.slice(0, end), body = node.label.slice(end).trimStart() + (node.body ? '\n' + node.body : '');
          updates.set(node.id, { ...updates.get(node.id), label, body });
          node = { ...node, label, body };
        }
      }
      ctx.font = (initialFonts.get(node.id) || base) + 'px Arial';
      const headingLines = sentenceWrap(ctx, node.label, MAX_WIDTH).length;
      ctx.font = base + 'px Arial';
      const baseLines = sentenceWrap(ctx, node.label, MAX_WIDTH).length;
      const chunks = splitText(node.label + (node.body ? '\n' + node.body : ''), base,
        Math.max(2, MAX_LINES - Math.max(0, headingLines - baseLines)));
      let first = node, previous = node.id;
      if (chunks.length > 1) {
        chunks.forEach((chunk, index) => {
          const [label, ...body] = chunk.split('\n');
          if (!index) {
            first = { ...node, label, body: body.join('\n') };
            updates.set(node.id, { ...updates.get(node.id), label: first.label, body: first.body });
          } else {
            const id = uid();
            additions.push({ id, label, body: body.join('\n'), kind: 'text', color: node.color,
              style: { strokeColor: node.style?.strokeColor || node.color, textAlign: 'left' },
              x: node.x, y: node.y + index * 180, w: 260, h: 100,
              continuationOf: node.continuationOf || node.id, textLayoutVersion: 1 });
            links.push({ id: uid(), from: previous, to: id, kind: 'tree', label: '', textContinuation: true });
            selected?.add(id);
            previous = id;
          }
        });
        for (const edge of continuations.get(node.id) || []) edgeUpdates.set(edge.id, { from: previous });
      }
      return first;
    });
    const projected = { ...graph, nodes: [...nodes, ...additions],
      edges: [...graph.edges.map(edge => edgeUpdates.has(edge.id) ? { ...edge, ...edgeUpdates.get(edge.id), layoutPath: undefined } : edge), ...links] };
    const fonts = fontSizes(projected);
    projected.nodes = projected.nodes.map(node => {
      if (updates.has(node.id)) node = { ...node, ...updates.get(node.id) };
      if (!textNode(node) || locked(node) || selected && !selected.has(node.id)) return node;
      const box = preferredBox(node, fonts.get(node.id), base);
      if (box.w === node.w && box.h === node.h) return node;
      sizes.set(node.id, box);
      return { ...node, ...box };
    });
    return { graph: projected, updates, additions, links, edgeUpdates, sizes, scope: selected };
  }

  window.LGFText = { wrap, sentenceWrap, baseSize, fontSizes, layout, preferredBox, splitText, prepare, weightFor };
})();
