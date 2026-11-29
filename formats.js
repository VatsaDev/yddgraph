(function (root) {
  'use strict';

  const FORMAT = 'LGF';
  const VERSION = 1;
  const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const STYLE_KEYS = [
    'strokeColor', 'backgroundColor', 'fillStyle', 'strokeWidth', 'strokeStyle',
    'roughness', 'opacity', 'angle', 'roundness', 'fontSize', 'fontFamily',
    'textAlign', 'verticalAlign', 'lineHeight', 'scale', 'crop', 'startArrowhead',
    'endArrowhead', 'elbowed', 'seed', 'labelPosition',
  ];

  const object = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const record = (value) => Object.keys(object(value)).length > 0;
  const number = (value, fallback = 0) => Number.isFinite(value) ? value : fallback;
  const string = (value) => typeof value === 'string' ? value : '';
  const filenameTitle = (filename) => String(filename || 'Untitled graph')
    .split(/[\\/]/).pop().replace(/(?:\.excalidraw)?\.md$|\.(?:excalidraw|json|lgf|dot|gv)$/i, '')
    .replace(/_/g, ' ');
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

  function normalizedPoints(points) {
    return Array.isArray(points) ? points.map((point) => Array.isArray(point)
      ? { x: number(point[0]), y: number(point[1]) }
      : { x: number(point?.x), y: number(point?.y) }) : undefined;
  }

  function normalizeGraph(graph, filename) {
    if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.edges)) {
      throw new Error('An LGF file needs a nodes array and an edges array.');
    }
    const nodeIds = new Set();
    const edgeIds = new Set();
    const nodes = graph.nodes.map((node, index) => {
      if (!node || typeof node !== 'object') throw new Error(`Node ${index + 1} is invalid.`);
      const id = String(node.id ?? `node-${index + 1}`);
      if (nodeIds.has(id)) throw new Error(`Duplicate node ID: ${id}`);
      nodeIds.add(id);
      return {
        ...node,
        id,
        x: number(node.x),
        y: number(node.y),
        w: Math.max(1, number(node.w, number(node.width, 210))),
        h: Math.max(1, number(node.h, number(node.height, 72))),
        label: string(node.label),
        body: string(node.body),
      };
    });
    const edges = graph.edges.map((edge, index) => {
      if (!edge || typeof edge !== 'object') throw new Error(`Connection ${index + 1} is invalid.`);
      const id = String(edge.id ?? `edge-${index + 1}`);
      if (edgeIds.has(id)) throw new Error(`Duplicate connection ID: ${id}`);
      edgeIds.add(id);
      const from = edge.from == null ? null : String(edge.from);
      const to = edge.to == null ? null : String(edge.to);
      const points = normalizedPoints(edge.points);
      return {
        ...edge,
        id,
        from: nodeIds.has(from) ? from : null,
        to: nodeIds.has(to) ? to : null,
        label: string(edge.label),
        kind: edge.kind === 'tree' ? 'tree' : 'link',
        ...(points ? { points } : {}),
      };
    });
    return {
      ...graph,
      title: string(graph.title).trim() || filenameTitle(filename),
      nodes,
      edges,
      settings: object(graph.settings),
      assets: object(graph.assets),
    };
  }

  function serializeGraph(graph) {
    const normalized = normalizeGraph(graph);
    return JSON.stringify({ ...normalized, format: FORMAT, version: VERSION }, null, 2) + '\n';
  }

  // Obsidian's Excalidraw plugin writes LZ-String streams as six-bit base64 symbols.
  function unpackDrawing(compressed) {
    const packed = compressed.replace(/\s+/g, '').replace(/=+$/, '');
    if (!packed || /[^A-Za-z0-9+/]/.test(packed)) throw new Error('Invalid compressed drawing.');
    const lookup = new Map(Array.from(BASE64, (char, index) => [char, index]));
    let offset = 0;
    const read = (length) => {
      let value = 0;
      for (let bit = 0; bit < length; bit += 1) {
        if (offset >= packed.length * 6) throw new Error('The compressed drawing ended unexpectedly.');
        const symbol = lookup.get(packed[Math.floor(offset / 6)]);
        value += ((symbol >> (5 - offset % 6)) & 1) * (2 ** bit);
        offset += 1;
      }
      return value;
    };
    const initial = read(2);
    if (initial > 1) throw new Error('The compressed drawing is empty.');
    let previous = String.fromCharCode(read(initial === 0 ? 8 : 16));
    const dictionary = [null, null, null, previous];
    const output = [previous];
    let outputLength = previous.length;
    let width = 3;
    let available = 4;
    const add = (entry) => {
      dictionary.push(entry);
      available -= 1;
      if (available === 0) {
        available = 2 ** width;
        width += 1;
      }
    };
    while (true) {
      let code = read(width);
      if (code === 2) return output.join('');
      if (code === 0 || code === 1) {
        const char = String.fromCharCode(read(code === 0 ? 8 : 16));
        code = dictionary.length;
        add(char);
      }
      const entry = dictionary[code] ?? (code === dictionary.length ? previous + previous[0] : null);
      if (!entry) throw new Error('Invalid entry in the compressed drawing.');
      outputLength += entry.length;
      if (outputLength > 128 * 1024 * 1024) throw new Error('The expanded drawing exceeds 128 MiB.');
      output.push(entry);
      add(previous + entry[0]);
      previous = entry;
    }
  }

  function sceneFromMarkdown(markdown) {
    const marker = /^#{1,6}\s+Drawing\s*\r?$/gmi;
    const fences = /^[ \t]*(`{3,}|~{3,})(compressed-json|json|excalidraw)\s*\r?\n([\s\S]*?)^[ \t]*\1[ \t]*\r?$/gmi;
    const drawing = Array.from(markdown.matchAll(marker)).at(-1);
    const sceneText = drawing ? markdown.slice(drawing.index) : markdown;
    for (const match of sceneText.matchAll(fences)) {
      try {
        const json = match[2].toLowerCase() === 'compressed-json' ? unpackDrawing(match[3]) : match[3];
        const scene = JSON.parse(json);
        if (Array.isArray(scene.elements)) return scene;
      } catch (error) {
        if (drawing || match[2].toLowerCase() === 'compressed-json') {
          throw new Error(`Could not read the Obsidian drawing: ${error.message}`);
        }
      }
    }
    if (drawing && /excalidraw-plugin|Excalidraw Data/i.test(markdown)) {
      throw new Error('This Obsidian note has no readable Excalidraw Drawing block.');
    }
    return null;
  }

  function referencedFiles(markdown) {
    const section = /^#{1,6}[ \t]+Embedded Files[ \t]*\r?\n([\s\S]*?)(?=^#{1,6}[ \t]|$(?![\s\S]))/mi.exec(markdown);
    const references = new Map();
    for (const line of (section?.[1] || '').split(/\r?\n/)) {
      const match = /^\s*([^\s:]+):\s*(.+?)\s*$/.exec(line);
      if (!match) continue;
      const wikiLink = /^!?\[\[([^\]]+)\]\]/.exec(match[2]);
      const markdownLink = /^!?\[[^\]]*\]\(<?([^)>]+)>?\)/.exec(match[2]);
      const reference = (wikiLink?.[1] || markdownLink?.[1] || match[2]).split('|')[0];
      references.set(match[1], reference);
    }
    return references;
  }

  function normalizePath(value) {
    const path = string(value).replace(/\\/g, '/').replace(/^\.\//, '');
    try {
      return decodeURIComponent(path).toLowerCase();
    } catch {
      return path.toLowerCase();
    }
  }

  function indexAttachments(attachments) {
    const entries = attachments instanceof Map ? [...attachments]
      : Array.isArray(attachments) || typeof attachments?.item === 'function'
        ? Array.from(attachments, (file) => [file.webkitRelativePath || file.name, file])
        : Object.entries(object(attachments));
    const paths = new Map();
    const names = new Map();
    for (const [key, value] of entries) {
      const path = normalizePath(key);
      if (!path) continue;
      paths.set(path, value);
      const name = path.split('/').pop();
      if (!names.has(name)) names.set(name, value);
      else if (names.get(name) !== value) names.set(name, null);
    }
    return { paths, names };
  }

  const IMAGE_TYPES = {
    avif: 'image/avif', apng: 'image/apng', bmp: 'image/bmp', gif: 'image/gif',
    heic: 'image/heic', heif: 'image/heif', ico: 'image/x-icon', jpeg: 'image/jpeg',
    jfif: 'image/jpeg', jpg: 'image/jpeg', jxl: 'image/jxl', png: 'image/png',
    svg: 'image/svg+xml', tif: 'image/tiff', tiff: 'image/tiff', webp: 'image/webp',
  };
  const imageUrl = (value) => /^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/i.test(string(value)) ? value : '';

  async function attachmentData(value, reference, declaredMime) {
    const direct = imageUrl(typeof value === 'string' ? value : value?.dataURL);
    if (direct) return { dataURL: direct, mimeType: direct.slice(5).split(/[;,]/, 1)[0] };
    if (typeof value?.arrayBuffer !== 'function') return {};
    const mimeType = [value.type, declaredMime, IMAGE_TYPES[normalizePath(value.name || reference).split('.').pop()]]
      .find((type) => typeof type === 'string' && /^image\/[a-z0-9.+-]+$/i.test(type));
    if (!mimeType) return {};
    const bytes = new Uint8Array(await value.arrayBuffer());
    if (typeof bytes.toBase64 === 'function') return { dataURL: `data:${mimeType};base64,${bytes.toBase64()}`, mimeType };
    const chunks = [];
    for (let index = 0; index < bytes.length; index += 16384) {
      chunks.push(String.fromCharCode(...bytes.subarray(index, index + 16384)));
    }
    return { dataURL: `data:${mimeType};base64,${btoa(chunks.join(''))}`, mimeType };
  }

  async function hydrateAssets(assets, attachments) {
    if (!attachments) return assets;
    const { paths, names } = indexAttachments(attachments);
    if (!paths.size) return assets;
    const pending = Object.entries(assets);
    const results = [];
    // Limit work in flight when the file picker supplies a large asset folder.
    for (let index = 0; index < pending.length; index += 16) {
      const batch = pending.slice(index, index + 16);
      results.push(...await Promise.all(batch.map(async ([id, assetValue]) => {
        const asset = object(assetValue);
        if (imageUrl(asset.dataURL)) return [id, asset];
        const reference = normalizePath(asset.reference).split('#')[0];
        const file = paths.get(normalizePath(id)) || paths.get(reference) || names.get(reference.split('/').pop());
        return [id, file ? { ...asset, ...await attachmentData(file, reference, asset.mimeType) } : asset];
      })));
    }
    return Object.fromEntries(results);
  }

  function extractStyle(element) {
    return Object.fromEntries(STYLE_KEYS.filter((key) => own(element, key)).map((key) => [key, element[key]]));
  }

  function splitNote(text) {
    const firstBreak = text.indexOf('\n');
    if (firstBreak < 0) return { label: text, body: '' };
    return { label: text.slice(0, firstBreak), body: text.slice(firstBreak + 1) };
  }

  function absolutePath(element) {
    const x = number(element.x);
    const y = number(element.y);
    const raw = normalizedPoints(element.points) || [];
    const points = raw.length >= 2 ? raw : [{ x: 0, y: 0 }, { x: number(element.width), y: number(element.height) }];
    const angle = number(element.angle);
    if (!angle) return points.map((point) => ({ x: x + point.x, y: y + point.y }));
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    return points.map((point) => ({
      x: x + cx + (point.x - cx) * cosine - (point.y - cy) * sine,
      y: y + cy + (point.x - cx) * sine + (point.y - cy) * cosine,
    }));
  }

  function endpointMatcher(nodes) {
    const tile = 256;
    const tolerance = 32;
    const cells = new Map();
    const large = [];
    for (const node of nodes) {
      if (['frame', 'magicframe', 'freedraw'].includes(node.kind)) continue;
      const angle = number(node.style?.angle);
      const cx = node.x + node.w / 2;
      const cy = node.y + node.h / 2;
      const hw = (Math.abs(Math.cos(angle)) * node.w + Math.abs(Math.sin(angle)) * node.h) / 2;
      const hh = (Math.abs(Math.sin(angle)) * node.w + Math.abs(Math.cos(angle)) * node.h) / 2;
      const left = Math.floor((cx - hw - tolerance) / tile);
      const right = Math.floor((cx + hw + tolerance) / tile);
      const top = Math.floor((cy - hh - tolerance) / tile);
      const bottom = Math.floor((cy + hh + tolerance) / tile);
      if ((right - left + 1) * (bottom - top + 1) > 100) {
        large.push(node);
        continue;
      }
      for (let x = left; x <= right; x += 1) {
        for (let y = top; y <= bottom; y += 1) {
          const key = `${x},${y}`;
          if (!cells.has(key)) cells.set(key, []);
          cells.get(key).push(node);
        }
      }
    }
    return (point, excluded) => {
      const candidates = cells.get(`${Math.floor(point.x / tile)},${Math.floor(point.y / tile)}`) || [];
      let best = null;
      let bestScore = Infinity;
      for (const node of candidates.concat(large)) {
        if (node.id === excluded) continue;
        const angle = number(node.style?.angle);
        const dx = point.x - (node.x + node.w / 2);
        const dy = point.y - (node.y + node.h / 2);
        const x = Math.abs(dx * Math.cos(angle) + dy * Math.sin(angle)) - node.w / 2;
        const y = Math.abs(dy * Math.cos(angle) - dx * Math.sin(angle)) - node.h / 2;
        const distance = Math.hypot(Math.max(x, 0), Math.max(y, 0));
        if (distance > tolerance) continue;
        const score = distance + Math.log1p(node.w * node.h) * 0.125;
        if (score < bestScore) {
          best = node;
          bestScore = score;
        }
      }
      return best;
    };
  }

  function chooseTreeEdges(edges, isCandidate) {
    const parents = new Set();
    const components = new Map();
    const find = (id) => {
      let head = id;
      while (components.has(head)) head = components.get(head);
      while (id !== head) {
        const next = components.get(id);
        components.set(id, head);
        id = next;
      }
      return head;
    };
    for (const edge of edges) {
      if (!edge.from || !edge.to || parents.has(edge.to) || !isCandidate(edge)) continue;
      const start = find(edge.from);
      const end = find(edge.to);
      if (start === end) continue;
      parents.add(edge.to);
      components.set(end, start);
      edge.kind = 'tree';
    }
  }

  async function importScene(scene, filename, markdown, attachments) {
    const elements = scene.elements.filter((element) => element && !element.isDeleted && element.type !== 'selection');
    const byId = new Map(elements.map((element) => [element.id, element]));
    const labels = new Map();
    const claimed = new Set();
    for (const element of elements) {
      if (element.type === 'text' && byId.has(element.containerId)) {
        labels.set(element.containerId, element);
        claimed.add(element.id);
      } else if (Array.isArray(element.boundElements)) {
        const bound = element.boundElements.find((binding) => binding.type === 'text' && byId.has(binding.id));
        if (bound) {
          labels.set(element.id, byId.get(bound.id));
          claimed.add(bound.id);
        }
      }
    }
    const assets = new Map();
    for (const [id, file] of Object.entries(object(scene.files))) {
      if (file && typeof file === 'object') assets.set(id, { ...file, dataURL: imageUrl(file.dataURL) });
    }
    if (markdown) {
      for (const [id, reference] of referencedFiles(markdown)) {
        assets.set(id, { ...assets.get(id), reference });
      }
    }
    const nodes = [];
    const edges = [];
    for (const [z, element] of elements.entries()) {
      if (claimed.has(element.id) || ['line', 'arrow'].includes(element.type)) continue;
      const text = labels.get(element.id) || (element.type === 'text' ? element : null);
      const assetId = element.fileId == null ? undefined : String(element.fileId);
      const reference = assetId ? string(assets.get(assetId)?.reference) : '';
      const fallbackLabel = string(element.name) || (element.type === 'image'
        ? reference.split('/').at(-1) || 'Image'
        : '');
      const content = splitNote(string(text?.originalText ?? text?.text ?? fallbackLabel));
      if (assetId && !assets.has(assetId)) assets.set(assetId, {});
      const style = extractStyle(element);
      nodes.push({
        id: String(element.id), x: number(element.x), y: number(element.y),
        w: Math.max(1, number(element.width, 210)), h: Math.max(1, number(element.height, 72)),
        ...content,
        kind: element.type || 'rectangle',
        color: style.strokeColor,
        style,
        z,
        ...(assetId ? { assetId } : {}),
        ...(text && text !== element ? { textStyle: extractStyle(text), textSource: text } : {}),
        ...(element.link ? { link: element.link } : {}),
        ...(element.locked ? { locked: true } : {}),
        ...(Array.isArray(element.groupIds) ? { groupIds: element.groupIds } : {}),
        ...(element.frameId ? { frameId: element.frameId } : {}),
        source: element,
      });
    }
    const nodeMap = new Map(nodes.map((node) => [node.id, node]));
    const nearest = endpointMatcher(nodes);
    for (const [z, element] of elements.entries()) {
      if (!['line', 'arrow'].includes(element.type)) continue;
      const points = absolutePath(element);
      const first = points[0];
      const last = points.at(-1);
      const explicitFrom = nodeMap.get(element.startBinding?.elementId);
      const explicitTo = nodeMap.get(element.endBinding?.elementId);
      const infer = element.type === 'arrow';
      const from = explicitFrom || (infer ? nearest(first, explicitTo?.id) : null);
      const to = explicitTo || (infer ? nearest(last, from?.id) : null);
      const text = labels.get(element.id);
      const anchors = {};
      if (from) anchors.from = { x: first.x - from.x, y: first.y - from.y };
      if (to) anchors.to = { x: last.x - to.x, y: last.y - to.y };
      edges.push({
        id: String(element.id), from: from?.id ?? null, to: to?.id ?? null,
        label: string(text?.originalText ?? text?.text), kind: 'link', points, anchors, z,
        style: { ...extractStyle(element), startArrowhead: element.startArrowhead ?? null,
          endArrowhead: own(element, 'endArrowhead') ? element.endArrowhead : (infer ? 'arrow' : null) },
        ...(text ? { textStyle: extractStyle(text), textSource: text } : {}),
        ...(element.locked ? { locked: true } : {}),
        source: element,
      });
    }
    chooseTreeEdges(edges, (edge) => edge.source.type === 'arrow');
    const sourceState = object(scene.appState);
    return normalizeGraph({
      title: string(scene.name) || filenameTitle(filename),
      nodes,
      edges,
      assets: await hydrateAssets(Object.fromEntries(assets), attachments),
      settings: { background: string(sourceState.viewBackgroundColor) || '#ffffff' },
      extras: { source: 'excalidraw', appState: sourceState, sourceVersion: scene.version },
    }, filename);
  }

  function placeOutline(nodes, edges) {
    const siblingGap = 34;
    const columnGap = 116;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const children = new Map();
    const childIds = new Set();
    const spans = new Map();
    for (const edge of edges) {
      if (edge.kind !== 'tree' || !byId.has(edge.from) || !byId.has(edge.to) || childIds.has(edge.to)) continue;
      childIds.add(edge.to);
      if (!children.has(edge.from)) children.set(edge.from, []);
      children.get(edge.from).push(byId.get(edge.to));
    }
    const roots = nodes.filter((node) => !childIds.has(node.id));
    const queue = [...roots];
    for (let index = 0; index < queue.length; index += 1) {
      for (const child of children.get(queue[index].id) || []) queue.push(child);
    }
    const columnWidths = [];
    for (const root of roots) root.depth = 0;
    for (const node of queue) {
      columnWidths[node.depth] = Math.max(columnWidths[node.depth] || 0, node.w);
      for (const child of children.get(node.id) || []) child.depth = node.depth + 1;
    }
    const columns = [];
    let cursor = 0;
    for (const width of columnWidths) {
      columns.push(cursor);
      cursor += width + columnGap;
    }
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const node = queue[index];
      const branch = children.get(node.id) || [];
      const occupied = branch.reduce((height, child) => height + spans.get(child.id) + siblingGap, -siblingGap);
      spans.set(node.id, Math.max(node.h, occupied));
    }
    cursor = 0;
    const positions = [];
    for (const node of roots) {
      positions.push({ node, start: cursor });
      cursor += spans.get(node.id) + siblingGap;
    }
    for (let index = 0; index < positions.length; index += 1) {
      const { node, start } = positions[index];
      node.x = columns[node.depth];
      node.y = start + (spans.get(node.id) - node.h) / 2;
      const branch = children.get(node.id) || [];
      const occupied = branch.reduce((height, child) => height + spans.get(child.id) + siblingGap, -siblingGap);
      let next = start + (spans.get(node.id) - occupied) / 2;
      for (const child of branch) {
        positions.push({ node: child, start: next });
        next += spans.get(child.id) + siblingGap;
      }
      delete node.depth;
    }
  }

  function readOutline(markdown, title) {
    const nodes = [];
    const edges = [];
    const assets = new Map();
    const assetReferences = new Map();
    const headings = [];
    const bullets = [];
    const lines = String(markdown).replace(/^---\s*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').split(/\r?\n/);
    while (lines.length && !lines[0].trim()) lines.shift();
    const documentHeading = /^#\s+(.+?)\s*#*$/.exec(lines[0] || '');
    if (documentHeading) lines.shift();
    const graphTitle = string(title) || documentHeading?.[1] || 'Markdown outline';
    const add = (label, parent) => {
      const media = /^!\[\[([^\]#|]+)(?:[|#][^\]]*)?\]\]$/.exec(label)
        || /^!\[[^\]]*\]\(<?([^)>]+)>?\)$/.exec(label);
      const reference = media?.[1];
      const isImage = reference && own(IMAGE_TYPES, normalizePath(reference).split('.').pop());
      const node = {
        id: `outline-${nodes.length + 1}`,
        x: 0, y: 0, w: isImage ? 240 : 234, h: isImage ? 150 : 66,
        label: isImage ? reference.split(/[\\/]/).pop() : label,
        body: '',
      };
      if (isImage) {
        const normalized = normalizePath(reference);
        if (!assetReferences.has(normalized)) {
          const id = `outline-asset-${assetReferences.size + 1}`;
          assetReferences.set(normalized, id);
          assets.set(id, { reference });
        }
        node.kind = 'image';
        node.assetId = assetReferences.get(normalized);
      }
      nodes.push(node);
      if (parent) edges.push({ id: `outline-edge-${edges.length + 1}`, from: parent.id, to: node.id, kind: 'tree', label: '' });
      return node;
    };
    const rootNode = add(documentHeading?.[1] || graphTitle);
    let current = rootNode;
    let fence = null;
    for (const line of lines) {
      const newFence = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence || newFence) {
        current.body += (current.body ? '\n' : '') + line;
        if (fence && newFence?.[0] === fence[0] && newFence.length >= fence.length) fence = null;
        else if (!fence) fence = newFence;
        continue;
      }
      const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (heading) {
        const level = heading[1].length;
        while (headings.length && headings.at(-1).level >= level) headings.pop();
        bullets.length = 0;
        current = add(heading[2], headings.at(-1)?.node || rootNode);
        headings.push({ level, node: current });
        continue;
      }
      const bullet = /^([ \t]*)(?:[-+*]|\d+[.)])[ \t]+(.+?)\s*$/.exec(line);
      if (bullet) {
        const indent = bullet[1].replace(/\t/g, '    ').length;
        while (bullets.length && bullets.at(-1).indent >= indent) bullets.pop();
        current = add(bullet[2], bullets.at(-1)?.node || headings.at(-1)?.node || rootNode);
        bullets.push({ indent, node: current });
        continue;
      }
      if (line || current.body) current.body += (current.body ? '\n' : '') + line;
    }
    for (const node of nodes) {
      node.body = node.body.trimEnd();
      if (node.kind !== 'image') {
        const labelHeight = Math.ceil(node.label.length / 31) * 19;
        const bodyHeight = Math.min(136, node.body.length ? Math.ceil(node.body.length / 37) * 17 + 10 : 0);
        node.h = Math.max(node.h, labelHeight + bodyHeight + 28);
      }
    }
    placeOutline(nodes, edges);
    return normalizeGraph({ title: graphTitle, nodes, edges, assets: Object.fromEntries(assets), settings: {},
      extras: { source: 'markdown' } });
  }

  const dotQuote = (value) => JSON.stringify(String(value));
  const dotAttributes = (attributes) => `[${Object.entries(attributes).map(([key, value]) => `${key}=${dotQuote(value)}`).join(', ')}]`;
  const pointPairs = (points) => JSON.stringify(points.map((point) => [point.x, point.y]));

  function parseDotJson(value) {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  function toDot(graph) {
    const graphAttributes = { layout: 'neato', overlap: true, splines: true };
    if (record(graph.settings)) graphAttributes.lgf_settings = JSON.stringify(graph.settings);
    if (record(graph.viewport)) graphAttributes.lgf_viewport = JSON.stringify(graph.viewport);
    const usedAssets = new Set(graph.nodes.map((node) => node.assetId));
    const unusedAssets = Object.entries(graph.assets || {}).filter(([id]) => !usedAssets.has(id))
      .map(([id, asset]) => {
        const { dataURL, ...metadata } = object(asset);
        return [id, metadata];
      });
    if (unusedAssets.length) graphAttributes.lgf_assets = JSON.stringify(Object.fromEntries(unusedAssets));
    const lines = [`digraph ${dotQuote(graph.title || 'Untitled graph')} {`, `  graph ${dotAttributes(graphAttributes)};`, '  node [shape=box];'];
    const ids = new Set(graph.nodes.map((node) => node.id));
    for (const node of graph.nodes) {
      const attributes = {
        label: node.label,
        pos: `${node.x + node.w / 2},${-(node.y + node.h / 2)}!`,
        width: node.w / 72,
        height: node.h / 72,
        fixedsize: true,
      };
      if (node.kind) attributes.lgf_kind = node.kind;
      if (node.color) attributes.color = node.color;
      if (record(node.style)) attributes.lgf_style = JSON.stringify(node.style);
      if (record(node.textStyle)) attributes.lgf_text_style = JSON.stringify(node.textStyle);
      if (node.kind === 'ellipse' || node.kind === 'diamond') attributes.shape = node.kind;
      if (node.assetId) {
        attributes.lgf_asset_id = node.assetId;
        const { reference, mimeType } = graph.assets?.[node.assetId] || {};
        if (reference) attributes.lgf_asset = reference;
        if (mimeType) attributes.lgf_asset_mime = mimeType;
      }
      if (node.link) attributes.URL = node.link;
      lines.push(`  ${dotQuote(node.id)} ${dotAttributes(attributes)};`);
    }
    for (const [index, edge] of graph.edges.entries()) {
      const stub = (side, point) => {
        let id = `__lgf_endpoint_${index + 1}_${side}`;
        while (ids.has(id)) id = '_' + id;
        ids.add(id);
        lines.push(`  ${dotQuote(id)} ${dotAttributes({ label: '', shape: 'point', width: 0, height: 0, pos: `${number(point?.x)},${-number(point?.y)}!`, lgf_stub: true })};`);
        return id;
      };
      const from = edge.from ?? stub('start', edge.points?.[0] || edge.freeFrom);
      const to = edge.to ?? stub('end', edge.points?.at(-1) || edge.freeTo);
      const attributes = { id: edge.id, lgf_kind: edge.kind };
      if (edge.label) attributes.label = edge.label;
      if (edge.points?.length) attributes.lgf_points = pointPairs(edge.points);
      if (edge.waypoints?.length) attributes.lgf_waypoints = pointPairs(edge.waypoints);
      if (record(edge.anchors)) attributes.lgf_anchors = JSON.stringify(edge.anchors);
      if (record(edge.style)) attributes.lgf_style = JSON.stringify(edge.style);
      if (record(edge.textStyle)) attributes.lgf_text_style = JSON.stringify(edge.textStyle);
      if (edge.kind === 'link') attributes.constraint = false;
      if (edge.style?.backgroundColor) attributes.fillcolor = edge.style.backgroundColor;
      if (edge.style?.strokeColor) attributes.color = edge.style.strokeColor;
      if (edge.style && !edge.style.startArrowhead && !edge.style.endArrowhead) attributes.dir = 'none';
      lines.push(`  ${dotQuote(from)} -> ${dotQuote(to)} ${dotAttributes(attributes)};`);
    }
    lines.push('}', '');
    return lines.join('\n');
  }

  function toMarkdown(graph) {
    const lines = [`# ${string(graph.title).replace(/\r?\n/g, ' ') || 'Untitled graph'}`, ''];
    for (const node of graph.nodes) {
      const id = encodeURIComponent(node.id);
      const end = `<!-- lgf-end: ${id} -->`;
      lines.push(`## ${string(node.label).replace(/\r?\n/g, ' ') || 'Untitled node'}`, '', `<!-- lgf-node: ${id} -->`);
      if (node.body) lines.push(node.body.replaceAll(end, `\\${end}`));
      lines.push(end, '');
      const reference = graph.assets?.[node.assetId]?.reference;
      if (typeof reference === 'string' && reference) lines.push(`Attachment: ${reference}`, '');
    }
    return lines.join('\n') + '\n';
  }

  function toPortable(graph) {
    return `<!-- lgf-portable: 1 -->\n\n\`\`\`dot\n${toDot(graph)}\`\`\`\n\n${toMarkdown(graph)}`;
  }

  function mergeMarkdownNotes(graph, markdown) {
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const start = /^<!-- lgf-node: (\S*) -->\r?\n/gm;
    for (let match = start.exec(markdown); match; match = start.exec(markdown)) {
      const end = `<!-- lgf-end: ${match[1]} -->`;
      const close = markdown.indexOf(`\n${end}`, start.lastIndex - 1);
      if (close < 0) continue;
      let id;
      try { id = decodeURIComponent(match[1]); } catch { continue; }
      const node = nodes.get(id);
      if (node) node.body = markdown.slice(start.lastIndex, close).replace(/\r$/, '').replaceAll(`\\${end}`, end);
      start.lastIndex = close + end.length + 1;
    }
    return graph;
  }

  function dotTokens(text) {
    const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|"(?:\\[\s\S]|[^"\\])*"|->|--|[{}\[\],;:=]|-?(?:\d+(?:\.\d*)?|\.\d+)|[a-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*/gi;
    return [...text.matchAll(tokens)].map((match) => match[0]).filter((token) => !/^(?:\/\/|\/\*|#)/.test(token));
  }

  function readDot(text, filename) {
    const tokens = dotTokens(text);
    let index = 0;
    const peek = () => tokens[index];
    const take = () => tokens[index++];
    const value = () => {
      const token = take();
      if (token == null) throw new Error('The DOT file ended unexpectedly.');
      if (token[0] !== '"') return token;
      try {
        return JSON.parse(token);
      } catch {
        return token.slice(1, -1).replace(/\\\r?\n/g, '').replace(/\\"/g, '"');
      }
    };
    const attributes = () => {
      const result = Object.create(null);
      while (peek() === '[') {
        take();
        while (peek() && peek() !== ']') {
          if (peek() === ',' || peek() === ';') {
            take();
            continue;
          }
          const key = value();
          result[key] = 'true';
          if (peek() === '=') {
            take();
            result[key] = value();
          }
        }
        if (take() !== ']') throw new Error('A DOT attribute list is missing its closing bracket.');
      }
      return result;
    };
    if (peek()?.toLowerCase() === 'strict') take();
    if (!/^(di)?graph$/i.test(take() || '')) throw new Error('The DOT file needs a graph or digraph declaration.');
    const title = peek() === '{' ? filenameTitle(filename) : value();
    if (take() !== '{') throw new Error('The DOT graph is missing its opening brace.');
    const nodeAttributes = new Map();
    const graphAttributes = Object.create(null);
    const connections = [];
    const ensure = (id) => {
      if (!nodeAttributes.has(id)) nodeAttributes.set(id, {});
    };
    let braces = 1;
    while (peek() && braces) {
      if (peek() === ';' || peek() === ',') {
        take();
        continue;
      }
      if (peek() === '{' || peek() === '}') {
        braces += take() === '{' ? 1 : -1;
        continue;
      }
      if (peek().toLowerCase() === 'subgraph') {
        take();
        if (peek() !== '{') value();
        continue;
      }
      const quoted = peek().startsWith('"');
      const id = value();
      while (peek() === ':') {
        take();
        value();
      }
      if (peek() === '=') {
        take();
        value();
      } else if (peek() === '->' || peek() === '--') {
        const chain = [id];
        while (peek() === '->' || peek() === '--') {
          take();
          chain.push(value());
          while (peek() === ':') {
            take();
            value();
          }
        }
        const style = attributes();
        for (let child = 1; child < chain.length; child += 1) {
          ensure(chain[child - 1]);
          ensure(chain[child]);
          connections.push({ from: chain[child - 1], to: chain[child], style });
        }
      } else if (!quoted && ['graph', 'node', 'edge'].includes(id.toLowerCase()) && peek() === '[') {
        const defaults = attributes();
        if (id.toLowerCase() === 'graph') Object.assign(graphAttributes, defaults);
      } else {
        ensure(id);
        nodeAttributes.set(id, { ...nodeAttributes.get(id), ...attributes() });
      }
    }
    if (braces) throw new Error('The DOT graph is missing its closing brace.');
    const stubs = new Map();
    const explicitlyPlaced = new Map();
    const nodes = [];
    const assets = new Map(Object.entries(object(parseDotJson(graphAttributes.lgf_assets))));
    for (const [id, style] of nodeAttributes) {
      const [cx, cy] = string(style.pos).replace(/!$/, '').split(',').map((coordinate) => Number.parseFloat(coordinate));
      if (style.lgf_stub === 'true') {
        stubs.set(id, { x: number(cx), y: -number(cy) });
        continue;
      }
      const w = Math.max(1, number(Number.parseFloat(style.width) * 72, 234));
      const h = Math.max(1, number(Number.parseFloat(style.height) * 72, 66));
      const position = Number.isFinite(cx) && Number.isFinite(cy) ? { x: cx - w / 2, y: -cy - h / 2 } : null;
      if (position) explicitlyPlaced.set(id, position);
      const nodeStyle = parseDotJson(style.lgf_style);
      const textStyle = parseDotJson(style.lgf_text_style);
      if (style.lgf_asset_id) {
        assets.set(style.lgf_asset_id, {
          ...(style.lgf_asset ? { reference: style.lgf_asset } : {}),
          ...(style.lgf_asset_mime ? { mimeType: style.lgf_asset_mime } : {}),
        });
      }
      nodes.push({ id, label: style.label ?? id, body: '', x: 0, y: 0, w, h,
        ...(style.lgf_kind ? { kind: style.lgf_kind } : {}), ...(style.color ? { color: style.color } : {}),
        ...(record(nodeStyle) ? { style: nodeStyle } : {}), ...(record(textStyle) ? { textStyle } : {}),
        ...(style.lgf_asset_id ? { assetId: style.lgf_asset_id } : {}), ...(style.URL ? { link: style.URL } : {}) });
    }
    const ids = new Set();
    const edges = connections.map(({ from, to, style }, connectionIndex) => {
      let id = style.id || `dot-edge-${connectionIndex + 1}`;
      while (ids.has(id)) id = '_' + id;
      ids.add(id);
      const points = normalizedPoints(parseDotJson(style.lgf_points));
      const waypoints = normalizedPoints(parseDotJson(style.lgf_waypoints));
      const anchors = parseDotJson(style.lgf_anchors);
      const edgeStyle = parseDotJson(style.lgf_style) || (style.color || style.dir === 'none' ? {
        ...(style.color ? { strokeColor: style.color } : {}),
        ...(style.dir === 'none' ? { startArrowhead: null, endArrowhead: null } : { endArrowhead: 'arrow' }),
      } : undefined);
      const textStyle = parseDotJson(style.lgf_text_style);
      return { id, from: stubs.has(from) ? null : from, to: stubs.has(to) ? null : to, label: style.label || '',
        kind: 'link', ...(points ? { points } : {}),
        ...(stubs.has(from) ? { freeFrom: stubs.get(from) } : {}), ...(stubs.has(to) ? { freeTo: stubs.get(to) } : {}),
        ...(waypoints ? { waypoints } : {}), ...(record(anchors) ? { anchors } : {}),
        ...(record(edgeStyle) ? { style: edgeStyle } : {}), ...(record(textStyle) ? { textStyle } : {}),
        importedKind: style.lgf_kind };
    });
    chooseTreeEdges(edges, (edge) => edge.importedKind !== 'link');
    for (const edge of edges) delete edge.importedKind;
    placeOutline(nodes, edges);
    for (const node of nodes) if (explicitlyPlaced.has(node.id)) Object.assign(node, explicitlyPlaced.get(node.id));
    return normalizeGraph({ title, nodes, edges, assets: Object.fromEntries(assets),
      settings: object(parseDotJson(graphAttributes.lgf_settings)),
      viewport: parseDotJson(graphAttributes.lgf_viewport), extras: { source: 'dot' } }, filename);
  }

  async function readGraph(source, filename, attachments) {
    const text = String(source).replace(/^\uFEFF/, '').trim();
    if (!text) throw new Error('This file is empty.');
    const name = string(filename);
    if (/^<!-- lgf-portable: 1 -->/i.test(text)) {
      const block = /^(`{3,}|~{3,})dot[ \t]*\r?\n([\s\S]*?)^\1[ \t]*\r?$/im.exec(text);
      if (!block) throw new Error('This portable graph is missing its DOT block.');
      const graph = mergeMarkdownNotes(readDot(block[2], filename), text.slice(block.index + block[0].length));
      graph.assets = await hydrateAssets(graph.assets, attachments);
      return graph;
    }
    if (/^(?:strict\s+)?(?:di)?graph\b/i.test(text) || /\.(?:dot|gv)$/i.test(name)) {
      const graph = readDot(text, filename);
      graph.assets = await hydrateAssets(graph.assets, attachments);
      return graph;
    }
    if (text[0] === '{' || /\.(?:lgf|excalidraw|json)$/i.test(name)) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        if (!/\.md$/i.test(name)) throw new Error(`Could not read the graph JSON: ${error.message}`);
      }
      if (Array.isArray(parsed?.elements)) return importScene(parsed, filename, '', attachments);
      if (parsed && (Array.isArray(parsed.nodes) || parsed.format === FORMAT || /\.lgf$/i.test(name))) {
        if (Number.isFinite(parsed.version) && parsed.version > VERSION) {
          throw new Error(`This file uses LGF version ${parsed.version}. This editor opens version ${VERSION}.`);
        }
        const graph = normalizeGraph(parsed, filename);
        graph.assets = await hydrateAssets(graph.assets, attachments);
        return graph;
      }
      if (parsed || !/\.md$/i.test(name)) throw new Error('This JSON file is neither an LGF graph nor an Excalidraw scene.');
    }
    const scene = sceneFromMarkdown(text);
    if (scene) return importScene(scene, filename, text, attachments);
    if (/\.md$/i.test(name)) {
      const graph = readOutline(text, filenameTitle(filename));
      graph.assets = await hydrateAssets(graph.assets, attachments);
      return graph;
    }
    throw new Error('Choose an LGF, Excalidraw, Obsidian Markdown, or DOT file.');
  }

  root.LGFFormats = Object.freeze({ readGraph, normalizeGraph, serializeGraph, toDot, toMarkdown, toPortable,
    mergeMarkdownNotes, hydrateAssets, readOutline });
}(typeof window === 'undefined' ? globalThis : window));
