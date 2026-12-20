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

  const MAX_WIDTH = 340, MAX_LINES = 7;
  const boxes = new WeakMap();
  const baseSize = graph => Math.max(12, Math.min(32, Number(graph?.settings?.baseFontSize) || 18));
  const textNode = node => !['image', 'frame', 'magicframe', 'freedraw'].includes(node.kind) && (node.label || node.body);
  const locked = node => node.locked ?? node.source?.locked;
  const weightFor = (node, size, base) => ['node', 'root', 'branch', 'card'].includes(node.kind) && !node.source
    ? node.kind === 'root' ? '600 ' : size > base ? '550 ' : '' : '';
  let measure, segmenter, graphemes;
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
    const tree = window.LGFLayout.hierarchy({ ...graph,
      edges: graph.edges.filter(edge => !edge.textContinuation && !continuations.has(edge.to)) });
    const heights = new Map(), sizes = new Map();
    for (let i = tree.order.length - 1; i >= 0; i--) {
      const id = tree.order[i], children = tree.children.get(id) || [];
      heights.set(id, Number(children.length > 1) + children.reduce((height, child) => Math.max(height, heights.get(child) || 0), 0));
    }
    const steps = new Map();
    for (const root of tree.roots) {
      const levels = heights.get(root) || 0;
      steps.set(root, Math.min(2, base * .8 / Math.max(1, levels)));
      sizes.set(root, base + levels * steps.get(root));
    }
    for (const id of tree.order) {
      const children = tree.children.get(id) || [];
      const size = sizes.get(id), step = steps.get(id);
      for (const child of children) {
        steps.set(child, step);
        sizes.set(child, Math.max(base, size - (children.length > 1 ? step : 0)));
      }
      sizes.set(id, children.length < 2 || continuations.has(id) ? base : Math.round(size * 2) / 2);
    }
    return sizes;
  }

  const bullet = /^\s*(?:[-*+•]|\d+[.)])\s+/u;

  function splitWord(measure, word, width) {
    return word.split(/(?<=[-\/_.?&=])(?![-\/_.?&=])/u).flatMap(part => {
      if (measure(part) <= width) return [part];
      graphemes ||= typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
      return graphemes ? Array.from(graphemes.segment(part), unit => unit.segment) : [...part];
    });
  }

  function balance(measure, paragraph, width) {
    const natural = measure(paragraph);
    if (natural <= width) return [{ text: paragraph, indent: 0, width: natural }];
    const marker = paragraph.match(bullet)?.[0] || '';
    const first = Math.min(width / 3, measure(paragraph.match(/^\s*/)[0]));
    const indent = marker ? Math.min(width / 3, measure(marker)) : first;
    const words = [], space = measure(' ');
    for (const word of paragraph.trim().split(/\s+/u)) {
      const parts = measure(word) > width - indent ? splitWord(measure, word, width - indent) : [word];
      for (const [i, text] of parts.entries()) words.push({ text, width: measure(text), gap: i ? '' : ' ' });
    }
    const n = words.length, cost = new Float64Array(n + 1), next = new Uint32Array(n);
    for (let i = n - 1; i >= 0; i--) {
      const room = width - (i ? indent : first);
      let used = 0;
      cost[i] = Infinity;
      for (let j = i; j < n && j < i + 256; j++) {
        const word = words[j];
        used += word.width + (j > i && word.gap ? space : 0);
        if (used > room && j > i) break;
        const last = j === n - 1, slack = Math.max(0, 1 - used / room);
        const orphan = i && last && i === j && slack > .55;
        const penalty = last ? 0 : /[.!?,;:]$/u.test(word.text) ? -.08 :
          /^(a|an|the|with|of|for|to|and|or)$/iu.test(word.text) ? .12 : 0;
        const score = cost[j + 1] + 1 + slack * slack * (last ? .65 : 1) + penalty +
          (orphan || marker && !j ? 1 : 0);
        if (score < cost[i]) { cost[i] = score; next[i] = j + 1; }
      }
    }
    const lines = [];
    for (let i = 0; i < n;) {
      const offset = i ? indent : first;
      let end = Math.max(i + 1, next[i]);
      const join = () => words.slice(i, end).map((word, index) => (index ? word.gap : '') + word.text).join('');
      let text = join();
      while (end > i + 1 && measure(text) > width - offset) { end--; text = join(); }
      lines.push({ text, indent: offset, width: measure(text) + offset });
      i = end;
    }
    return lines;
  }

  function layout(ctx, node, width, size, base, weight = '', metrics = new Map()) {
    const lines = [];
    let height = 0;
    if ('fontKerning' in ctx) ctx.fontKerning = 'normal';
    for (const [part, value, fontSize] of [['title', node.label || '', size], ['body', node.body || '', base]]) {
      if (!value) continue;
      const font = (part === 'title' ? weight : '') + fontSize + 'px Arial, system-ui, sans-serif';
      const leading = Math.round(fontSize * (fontSize > base ? 1.2 : 1.32));
      ctx.font = font;
      if (!metrics.has(font)) metrics.set(font, new Map());
      const widths = metrics.get(font);
      function measure(text) {
        if (!widths.has(text)) widths.set(text, ctx.measureText(text).width);
        return widths.get(text);
      }
      for (const paragraph of value.split(/\r?\n/)) {
        if (lines.length && part === 'body' && lines.at(-1).part === 'title' && (size > base || bullet.test(paragraph))) {
          height += Math.round(base * .28);
        } else if (lines.length && bullet.test(paragraph)) height += Math.round(base * .12);
        for (const line of balance(measure, paragraph, Math.max(1, width))) {
          lines.push({ ...line, font, size: fontSize, y: height, part, height: leading });
          height += leading;
        }
      }
    }
    return { lines, height, size, base };
  }

  function preferredBox(node, size = 18, base = 18) {
    const weight = weightFor(node, size, base);
    const cached = boxes.get(node);
    if (cached && cached.size === size && cached.base === base && cached.weight === weight &&
      cached.kind === node.kind && cached.label === node.label && cached.body === node.body) return { ...cached.box };
    const ctx = context(), padding = node.kind === 'text' ? 4 : 24;
    const length = (node.label?.length || 0) + (node.body?.length || 0);
    const widthEm = Math.min(41, 20 + Math.max(0, Math.sqrt(length) - 8));
    const limit = Math.ceil(Math.max(base * widthEm, size * 15));
    const metrics = new Map();
    let fitted = layout(ctx, node, limit, size, base, weight, metrics);
    const width = Math.ceil(fitted.lines.reduce((widest, line) => Math.max(widest, line.width), 0) + 2);
    if (width !== limit && fitted.lines.length > 1) fitted = layout(ctx, node, width, size, base, weight, metrics);
    const box = { w: width + padding, h: Math.max(Math.round(base * 1.32), fitted.height) + padding };
    boxes.set(node, { label: node.label, body: node.body, kind: node.kind, size, base, weight, box });
    return { ...box };
  }

  function splitText(value, base, maxLines = MAX_LINES) {
    const ctx = context();
    ctx.font = base + 'px Arial, system-ui, sans-serif';
    const chunks = [];
    let current = '';
    for (const sentence of sentences(value)) {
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
      if (graph.extras?.source === 'excalidraw') return node;
      const size = initialFonts.get(node.id) || base;
      if (size > base && node.label?.length > 42) {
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
      const chunks = splitText((node.label || '') + (node.body ? '\n' + node.body : ''), base,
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
      const resized = { ...node, ...box };
      boxes.set(resized, boxes.get(node));
      return resized;
    });
    return { graph: projected, updates, additions, links, edgeUpdates, sizes, scope: selected };
  }

  window.LGFText = { wrap, sentenceWrap, baseSize, fontSizes, layout, preferredBox, splitText, prepare, weightFor };
})();
