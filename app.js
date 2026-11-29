(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const format = window.LGFFormats;
  const bundles = window.LGFBundles;
  const layout = window.LGFLayout;
  const defaults = { nodeGap: 39, levelGap: 84, gridSize: 16, snap: true, autoSpace: true };
  const palette = ['#a78bfa', '#59cec8', '#f5b76b', '#a6a2fb', '#72bae9', '#ef8ab6'];
  const historyLimit = 70;
  const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const clone = value => globalThis.structuredClone ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  const isField = target => target instanceof HTMLElement && (target.matches('input, textarea, select, button') || target.isContentEditable);
  const setText = (id, value) => { if ($(id)) $(id).textContent = value; };
  const setValue = (id, value) => { if ($(id) && document.activeElement !== $(id)) $(id).value = value ?? ''; };
  const hide = (id, hidden) => { if ($(id)) $(id).hidden = hidden; };
  const listen = (id, name, callback) => { $(id)?.addEventListener(name, callback); };

  const blankGraph = () => ({ title: 'Untitled graph', nodes: [], edges: [], settings: { ...defaults }, assets: {} });

  let graph = blankGraph();
  let tree = layout.hierarchy(graph);
  let selection = { id: null, kind: 'node' };
  let tool = 'select';
  let collapsed = new Set();
  let outlineFolded = new Set();
  let past = [];
  let future = [];
  let preDrag;
  let clipboard;
  let statusTimer;
  let saveTimer;
  let importToken = 0;
  let saving = false;
  let savedAssets;
  let editing;
  let inlineEdit;
  let contextMenu;
  let generateSource;

  const canvas = new window.LGFCanvas($('graphCanvas'), {
    onSelect: (id, kind) => select(id, kind),
    onEdit: id => editNode(id),
    onCreate: position => addNode(null, position),
    onConnect: ({ from, to }) => addConnection(from, to),
    onBeforeChange: () => { preDrag = snapshot(); },
    onChange: () => {
      if (preDrag) record(preDrag);
      preDrag = null;
      refresh();
      scheduleSave();
    },
    onViewport: viewport => {
      setText('zoomValue', `${Math.round(viewport.zoom * 100)}%`);
      if (inlineEdit) placeInlineEditor(viewport);
      scheduleSave();
    },
    onTool: value => setTool(value),
    onContext: openContextMenu,
  });
  if ($('minimapCanvas')) canvas.setMinimap($('minimapCanvas'));

  function snapshot() {
    return {
      graph: { ...graph, viewport: canvas.getViewport(), nodes: clone(graph.nodes), edges: clone(graph.edges), settings: { ...graph.settings }, assets: { ...graph.assets } },
      selection: { ...selection }, collapsed: Array.from(collapsed),
    };
  }

  function record(previous = snapshot()) {
    past.push(previous);
    const limit = Math.max(12, Math.min(historyLimit, Math.floor(110000 / Math.max(1, graph.nodes.length + graph.edges.length))));
    if (past.length > limit) past.splice(0, past.length - limit);
    future = [];
  }

  function restore(state) {
    graph = state.graph;
    selection = state.selection;
    collapsed = new Set(state.collapsed);
    outlineFolded = new Set();
    canvas.setGraph(graph, { viewport: graph.viewport });
    refresh();
    scheduleSave();
  }

  function undo() {
    if (!past.length) return;
    future.push(snapshot());
    restore(past.pop());
    status('Undid last change');
  }

  function redo() {
    if (!future.length) return;
    past.push(snapshot());
    restore(future.pop());
    status('Redid last change');
  }

  function change(callback, message) {
    record();
    callback();
    refresh();
    scheduleSave();
    if (message) status(message);
  }

  function status(message) {
    setText('statusMessage', message);
    clearTimeout(statusTimer);
    if (message) statusTimer = setTimeout(() => setText('statusMessage', ''), 5500);
  }

  function database() {
    return new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) { reject(new Error('IndexedDB is unavailable')); return; }
      const request = indexedDB.open('yddgraph-workspace', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('workspaces');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  let dbPromise;
  function getDb() { return dbPromise ||= database(); }

  async function save() {
    try {
      const db = await getDb();
      const tx = db.transaction('workspaces', 'readwrite');
      const store = tx.objectStore('workspaces');
      const { assets, ...document } = graph;
      if (assets !== savedAssets) store.put(assets, 'assets');
      store.put({ graph: { ...document, viewport: canvas.getViewport() }, collapsed: Array.from(collapsed) }, 'latest');
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });
      savedAssets = assets;
      setText('graphInfo', 'Saved locally');
    } catch {
      setText('graphInfo', 'Session only');
    }
  }

  function scheduleSave() {
    if (!saving) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 550);
  }

  async function loadSaved() {
    try {
      const db = await getDb();
      const store = db.transaction('workspaces').objectStore('workspaces');
      const read = key => new Promise((resolve, reject) => {
        const request = store.get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const [saved, assets] = await Promise.all([read('latest'), read('assets')]);
      if (saved?.graph && assets) {
        saved.graph.assets = assets;
        savedAssets = assets;
      }
      return saved;
    } catch {
      setText('graphInfo', 'Session only');
      return null;
    }
  }

  function wantedHidden() {
    const hidden = new Set();
    for (const id of tree.order) {
      const parent = tree.parent.get(id);
      if (collapsed.has(parent) || hidden.has(parent)) hidden.add(id);
    }
    return hidden;
  }

  function refresh() {
    tree = layout.hierarchy(graph);
    if (selection.kind === 'node' && !tree.nodes.has(selection.id)) selection.id = null;
    if (selection.kind === 'edge' && !graph.edges.some(edge => edge.id === selection.id)) selection.id = null;
    canvas.setGraph(graph);
    canvas.setSelection(selection.id, selection.kind);
    if (canvas.setHidden) canvas.setHidden(wantedHidden());
    else canvas.setCollapsed(collapsed);
    renderOutline();
    renderProperties();
    hide('emptyCanvas', graph.nodes.length > 0 || graph.edges.length > 0);
    setValue('graphTitle', graph.title);
    setText('nodeCount', `${graph.nodes.length.toLocaleString()} ${graph.nodes.length === 1 ? 'node' : 'nodes'}`);
    setText('edgeCount', `${graph.edges.length.toLocaleString()} ${graph.edges.length === 1 ? 'connection' : 'connections'}`);
    setValue('nodeGap', graph.settings.nodeGap);
    setValue('levelGap', graph.settings.levelGap);
    if ($('snapToggle')) $('snapToggle').checked = graph.settings.snap;
    if ($('autoSpaceToggle')) $('autoSpaceToggle').checked = graph.settings.autoSpace;
    if ($('undoButton')) $('undoButton').disabled = !past.length;
    if ($('redoButton')) $('redoButton').disabled = !future.length;
  }

  function select(id, kind = 'node', focus = false) {
    if (inlineEdit && (kind !== 'node' || id !== inlineEdit.node.id)) finishInlineEdit();
    selection = { id, kind };
    canvas.setSelection(id, kind);
    if (id && focus) canvas.focus(id);
    markOutlineSelection();
    renderProperties();
  }

  function revealNode(id) {
    let expanded = false;
    for (let parent = tree.parent.get(id); parent; parent = tree.parent.get(parent)) {
      expanded = collapsed.delete(parent) || expanded;
      expanded = outlineFolded.delete(parent) || expanded;
    }
    if (expanded) {
      if (canvas.setHidden) canvas.setHidden(wantedHidden());
      else canvas.setCollapsed(collapsed);
      renderOutline();
    }
    select(id, 'node', true);
    scheduleSave();
  }

  function toggleBranch(id) {
    if (outlineFolded.has(id)) outlineFolded.delete(id);
    else if (collapsed.has(id)) collapsed.delete(id);
    else collapsed.add(id);
    if (wantedHidden().has(selection.id)) selection = { id, kind: 'node' };
    refresh();
    scheduleSave();
  }

  function nodeName(node) {
    return node?.label?.trim().split('\n')[0] || (node?.kind === 'image' ? 'Image' : 'Untitled node');
  }

  function markOutlineSelection() {
    const container = $('outlineTree');
    if (!container) return;
    const previous = container.querySelector('.outline-row.active');
    const current = selection.kind === 'node' && selection.id != null ? outlineRows.get(selection.id) : null;
    if (previous === current) return;
    previous?.classList.remove('active');
    previous?.querySelector('.outline-label')?.removeAttribute('aria-current');
    current?.classList.add('active');
    current?.querySelector('.outline-label')?.setAttribute('aria-current', 'true');
  }

  const outlineRows = new Map();

  function renderOutline() {
    const container = $('outlineTree');
    if (!container) return;
    const query = $('outlineSearch')?.value.trim().toLocaleLowerCase() || '';
    outlineRows.clear();
    const fragment = document.createDocumentFragment();
    const hidden = new Set();
    let matches = 0;
    let shown = 0;
    for (const id of tree.order) {
      const node = tree.nodes.get(id);
      const parent = tree.parent.get(id);
      if (!query && (hidden.has(parent) || collapsed.has(parent) || outlineFolded.has(parent))) {
        hidden.add(id);
        continue;
      }
      if (query && !`${node.label || ''}\n${node.body || ''}`.toLocaleLowerCase().includes(query)) continue;
      matches++;
      if (shown >= 1500) continue;
      shown++;
      const row = document.createElement('div');
      row.className = 'outline-row';
      outlineRows.set(id, row);
      row.style.setProperty('--depth', query ? 0 : Math.min(12, tree.depth.get(id)));
      const isActive = selection.kind === 'node' && selection.id === id;
      if (isActive) row.classList.add('active');

      const disclosure = document.createElement(tree.children.has(id) ? 'button' : 'span');
      disclosure.className = 'outline-disclosure';
      if (tree.children.has(id)) {
        const open = !collapsed.has(id) && !outlineFolded.has(id);
        disclosure.type = 'button';
        disclosure.textContent = open ? '⌄' : '›';
        disclosure.setAttribute('aria-label', `${open ? 'Collapse' : 'Expand'} ${nodeName(node)}`);
        disclosure.setAttribute('aria-expanded', String(open));
        disclosure.addEventListener('click', () => toggleBranch(id));
      }
      row.append(disclosure);

      const button = document.createElement('button');
      button.className = 'outline-label';
      button.type = 'button';
      button.title = nodeName(node);
      if (isActive) button.setAttribute('aria-current', 'true');
      const dot = document.createElement('span');
      dot.className = 'outline-dot';
      dot.style.setProperty('--branch-color', node.color || node.style?.strokeColor || palette[0]);
      const label = document.createElement('span');
      label.textContent = nodeName(node);
      button.append(dot, label);
      button.addEventListener('click', () => revealNode(id));
      row.append(button);
      fragment.append(row);
    }
    if (!matches || matches > shown) {
      const note = document.createElement('p');
      note.className = 'outline-note';
      note.textContent = matches > shown ? `Showing ${shown.toLocaleString()} of ${matches.toLocaleString()}. Search to narrow the list.` : query ? 'No matching nodes.' : 'Add a node to begin.';
      fragment.append(note);
    }
    container.replaceChildren(fragment);
    setText('outlineCount', (query ? matches : graph.nodes.length).toLocaleString());
  }

  function colorValue(value) { return /^#[0-9a-f]{6}$/i.test(value || '') ? value : palette[0]; }

  function selectedNode() { return selection.kind === 'node' ? tree.nodes.get(selection.id) : null; }
  function selectedEdge() { return selection.kind === 'edge' ? graph.edges.find(edge => edge.id === selection.id) : null; }

  function renderProperties() {
    const node = selectedNode();
    const edge = selectedEdge();
    hide('nodeProperties', !node);
    hide('edgeProperties', !edge);
    hide('emptyProperties', !!(node || edge));
    if (node) {
      setValue('nodeLabel', node.label);
      setValue('nodeBody', node.body);
      setValue('nodeColor', colorValue(node.color || node.style?.strokeColor));
      setText('nodePosition', `${Math.round(node.x)}, ${Math.round(node.y)}`);
      setText('nodeDimensions', `${Math.round(node.w)} × ${Math.round(node.h)}`);
      const kind = node.kind || 'node';
      if ($('nodeKind') instanceof HTMLSelectElement && !Array.from($('nodeKind').options).some(option => option.value === kind)) {
        $('nodeKind').add(new Option(kind.replace(/^./, symbol => symbol.toUpperCase()), kind));
      }
      if ($('nodeKind') instanceof HTMLSelectElement) setValue('nodeKind', kind);
      else setText('nodeKind', kind);
      if ($('splitButton')) $('splitButton').disabled = !findBulletBlock(node.body || node.label || '');
    }
    if (edge) {
      setValue('edgeLabel', edge.label);
      setValue('edgeKind', edge.kind);
      setValue('edgeColor', colorValue(edge.color || edge.style?.strokeColor));
      setText('edgeFrom', tree.nodes.has(edge.from) ? nodeName(tree.nodes.get(edge.from)) : 'Free endpoint');
      setText('edgeTo', tree.nodes.has(edge.to) ? nodeName(tree.nodes.get(edge.to)) : 'Free endpoint');
      if ($('edgeResetRoute')) $('edgeResetRoute').disabled = !(edge.points?.length || edge.waypoints?.length || Object.keys(edge.anchors || {}).length) || !edge.from || !edge.to;
    }
  }

  function showPanel(panel, toggle, open) {
    if (open && window.innerWidth <= 850) {
      const other = panel === 'outlinePanel' ? 'propertiesPanel' : 'outlinePanel';
      hide(other, true);
      $(panel === 'outlinePanel' ? 'toggleProperties' : 'toggleOutline')?.setAttribute('aria-expanded', 'false');
    }
    hide(panel, !open);
    $(toggle)?.setAttribute('aria-expanded', String(open));
  }

  function setTool(value) {
    tool = value;
    canvas.setTool(value);
    for (const button of document.querySelectorAll('[data-tool]')) {
      const active = button.dataset.tool === value;
      button.setAttribute('aria-pressed', String(active));
      button.classList.toggle('active', active);
    }
    $('addNodeButton')?.classList.toggle('active', value === 'node');
    if (value === 'connect') status('Choose the start and end nodes, or drag from a connection handle.');
  }

  function editNode(id) {
    const node = tree.nodes.get(id);
    if (!node) return;
    finishInlineEdit();
    select(id);
    const input = document.createElement('input');
    input.className = 'inline-editor';
    input.setAttribute('aria-label', 'Edit node label');
    input.value = node.label;
    input.placeholder = 'Node label';
    input.autocomplete = 'off';
    $('stage').append(input);
    inlineEdit = { input, node };
    placeInlineEditor(canvas.getViewport());
    input.addEventListener('blur', () => finishInlineEdit());
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      finishInlineEdit(event.key === 'Escape');
      $('graphCanvas').focus({ preventScroll: true });
    });
    input.focus({ preventScroll: true });
    input.select();
  }

  function placeInlineEditor({ x, y, zoom }) {
    const { input, node } = inlineEdit;
    const stage = $('stage');
    const width = Math.max(132, Math.min(stage.clientWidth - 24, node.w * zoom));
    const left = x + (node.x + node.w / 2) * zoom - width / 2;
    const top = y + (node.y + node.h / 2) * zoom;
    input.style.width = `${width}px`;
    input.style.left = `${Math.max(8, Math.min(stage.clientWidth - width - 8, left))}px`;
    input.style.top = `${Math.max(44, Math.min(stage.clientHeight - 25, top))}px`;
  }

  function finishInlineEdit(cancel = false) {
    if (!inlineEdit) return;
    const { input, node } = inlineEdit;
    inlineEdit = null;
    const label = input.value.trim();
    input.remove();
    if (cancel || node.label === label || !tree.nodes.has(node.id)) return;
    change(() => { node.label = label; growLabel(node); });
  }

  function closeContextMenu() {
    contextMenu?.remove();
    contextMenu = null;
  }

  function openContextMenu(hit) {
    closeContextMenu();
    if (hit.id) select(hit.id, hit.kind);
    const stage = $('stage');
    const box = stage.getBoundingClientRect();
    const popup = document.createElement('div');
    popup.className = 'canvas-context popover';
    popup.setAttribute('role', 'group');
    popup.setAttribute('aria-label', 'Canvas actions');
    const showProperties = () => showPanel('propertiesPanel', 'toggleProperties', true);
    const actions = hit.kind === 'node' ? [
      ['Edit label', () => editNode(hit.id)], ['Add child', () => addNode(tree.nodes.get(hit.id))],
      ['Notes and properties', showProperties], ['Delete node', removeSelection],
    ] : hit.kind === 'edge' ? [
      ['Connection properties', showProperties], ['Delete connection', removeSelection],
    ] : [['Add node here', () => addNode(null, { x: hit.x, y: hit.y })], ['Generate from outline', () => openGenerator()]];
    for (const [label, action] of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => { closeContextMenu(); action(); });
      popup.append(button);
    }
    stage.append(popup);
    popup.style.right = 'auto';
    popup.style.left = `${Math.max(4, Math.min(stage.clientWidth - popup.offsetWidth - 4, hit.clientX - box.left))}px`;
    popup.style.top = `${Math.max(4, Math.min(stage.clientHeight - popup.offsetHeight - 4, hit.clientY - box.top))}px`;
    contextMenu = popup;
    popup.firstElementChild.focus({ preventScroll: true });
  }

  function worldCenter() {
    const { x, y, zoom } = canvas.getViewport();
    return { x: ($('graphCanvas').clientWidth / 2 - x) / zoom, y: ($('graphCanvas').clientHeight / 2 - y) / zoom };
  }

  function snapped(value) {
    const size = graph.settings.gridSize || 16;
    return graph.settings.snap ? Math.round(value / size) * size : value;
  }

  function makeNode(label, color, extra = {}) {
    const length = label.split('\n').reduce((maximum, line) => Math.max(maximum, line.length), 0);
    const w = Math.max(150, Math.min(320, 45 + length * 7));
    const rows = label.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / Math.max(1, Math.floor((w - 36) / 7)))), 0);
    return { id: uid(), x: 0, y: 0, label, body: '', w, h: Math.max(46, rows * 17 + 24), kind: 'node', color, ...extra };
  }

  function branchLocation(parent) {
    const siblings = tree.children.get(parent.id) || [];
    const base = parent.y + parent.h / 2 - 23;
    let bottom = base - graph.settings.nodeGap;
    const stack = [...siblings];
    while (stack.length) {
      const id = stack.pop();
      const node = tree.nodes.get(id);
      bottom = Math.max(bottom, node.y + node.h);
      for (const child of tree.children.get(id) || []) stack.push(child);
    }
    return { x: parent.x + parent.w + graph.settings.levelGap, y: Math.max(base, bottom + graph.settings.nodeGap) };
  }

  function addNode(parent = null, position = null, extra = {}) {
    const node = makeNode(extra.label || 'New node', extra.color || parent?.color || palette[0], extra);
    const spot = position || (parent ? branchLocation(parent) : worldCenter());
    node.x = snapped(spot.x - (position || parent ? 0 : node.w / 2));
    node.y = snapped(spot.y - (position || parent ? 0 : node.h / 2));
    change(() => {
      graph.nodes.push(node);
      if (parent) {
        graph.edges.push({ id: uid(), from: parent.id, to: node.id, kind: 'tree', label: '', color: node.color });
        collapsed.delete(parent.id);
        outlineFolded.delete(parent.id);
      }
      if (graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, [node.id]));
      selection = { id: node.id, kind: 'node' };
    }, parent ? 'Child added' : 'Node added');
    setTool('select');
    if (parent) canvas.focus(node.id);
    if (node.kind !== 'image') editNode(node.id);
    return node;
  }

  function canParent(from, to) {
    if (!tree.nodes.has(from) || !tree.nodes.has(to) || from === to || tree.parent.has(to)) return false;
    for (let id = from; id; id = tree.parent.get(id)) if (id === to) return false;
    return true;
  }

  function addConnection(from, to) {
    if (!tree.nodes.has(from) || !tree.nodes.has(to)) return;
    const kind = canParent(from, to) ? 'tree' : 'link';
    const edge = { id: uid(), from, to, label: '', kind, color: tree.nodes.get(to).color || palette[0] };
    change(() => {
      graph.edges.push(edge);
      selection = { id: edge.id, kind: 'edge' };
    }, kind === 'tree' ? 'Child connection added' : 'Cross-link added');
    setTool('select');
  }

  function removeSelection() {
    const { id, kind } = selection;
    if (!id) return;
    change(() => {
      if (kind === 'node') {
        graph.nodes = graph.nodes.filter(node => node.id !== id);
        graph.edges = graph.edges.filter(edge => edge.from !== id && edge.to !== id);
        collapsed.delete(id);
        outlineFolded.delete(id);
      } else graph.edges = graph.edges.filter(edge => edge.id !== id);
      selection = { id: null, kind: 'node' };
    }, kind === 'node' ? 'Node deleted' : 'Connection deleted');
  }

  function applyLayout(settings) {
    if (!graph.nodes.length && !settings) return;
    change(() => {
      if (settings) Object.assign(graph.settings, settings);
      let left = Infinity;
      let top = Infinity;
      for (const node of graph.nodes) { left = Math.min(left, node.x); top = Math.min(top, node.y); }
      const positions = layout.branchPositions(graph, left, top);
      const deltas = new Map(graph.nodes.map(node => {
        const position = positions.get(node.id);
        return [node.id, { x: position.x - node.x, y: position.y - node.y }];
      }));
      canvas.moveNodes(deltas);
    }, 'Tree spacing applied');
    const hidden = wantedHidden();
    canvas.fit(graph.nodes.filter(node => !hidden.has(node.id)));
  }

  const bulletPattern = /^(\s*)(?:[-*+]|\d+[.)])\s+(\S.*)$/;

  function parseList(text, bulletsOnly = false) {
    const items = [];
    const stack = [];
    for (const line of text.split(/\r?\n/)) {
      const bullet = line.match(bulletPattern);
      if (!bullet && (bulletsOnly || !line.trim())) continue;
      const indent = bullet ? bullet[1].replaceAll('\t', '    ').length : 0;
      const label = bullet ? bullet[2].trim() : line.trim();
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const item = { indent, label, parent: stack.length ? stack[stack.length - 1].index : -1, index: items.length };
      stack.push(item);
      items.push(item);
    }
    return items;
  }

  function findBulletBlock(text) {
    const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [];
    let best;
    let current;
    let offset = 0;
    for (const line of lines) {
      if (bulletPattern.test(line.replace(/\r?\n$/, ''))) {
        current ||= { start: offset, end: offset, count: 0 };
        current.end = offset + line.length;
        current.count++;
        if (!best || current.count > best.count) best = { ...current };
      } else if (line.trim()) current = null;
      offset += line.length;
    }
    return best;
  }

  function openGenerator(source = null) {
    const dialog = $('generateDialog');
    generateSource = source;
    $('outlineInput').value = source?.text || '';
    $('generateAsChild').checked = !!selectedNode();
    $('generateAsChild').disabled = !selectedNode() || !!source;
    setText('generateTitle', source ? 'List to children' : 'Generate from outline');
    dialog.showModal();
    updateGenerator();
    $('outlineInput').focus();
  }

  function convertList() {
    const node = selectedNode();
    if (!node) return;
    const field = node.body ? 'body' : 'label';
    const value = node[field] || '';
    const textarea = field === 'body' ? $('nodeBody') : $('nodeLabel');
    const manualStart = textarea.selectionStart ?? 0;
    const manualEnd = textarea.selectionEnd ?? 0;
    const selectedText = value.slice(manualStart, manualEnd);
    const likesSelection = selectedText.trim() && selectedText.trim().split(/\r?\n/).filter(line => line.trim()).every(line => bulletPattern.test(line));
    const block = likesSelection ? { start: manualStart, end: manualEnd } : findBulletBlock(value);
    if (!block) { status('Add a Markdown list to the node notes first.'); return; }
    textarea.setSelectionRange(block.start, block.end);
    openGenerator({ id: node.id, field, ...block, text: value.slice(block.start, block.end) });
  }

  function updateGenerator() {
    const items = parseList($('outlineInput').value, !!generateSource);
    const roots = items.reduce((count, item) => count + Number(item.parent < 0), 0);
    $('generateConfirm').disabled = !items.length;
    setText('generatePreview', items.length ? `${items.length.toLocaleString()} ${items.length === 1 ? 'node' : 'nodes'} · ${roots.toLocaleString()} ${roots === 1 ? 'branch' : 'branches'}` : '');
  }

  function generateNodes() {
    const items = parseList($('outlineInput').value, !!generateSource);
    const parent = $('generateAsChild').checked ? selectedNode() : null;
    if (!items.length) return;
    const nodes = [];
    const edges = [];
    let rootCount = 0;
    for (const item of items) {
      const branchParent = nodes[item.parent];
      const node = makeNode(item.label, branchParent?.color || parent?.color || palette[rootCount++ % palette.length]);
      nodes.push(node);
      if (branchParent) edges.push({ id: uid(), from: branchParent.id, to: node.id, kind: 'tree', label: '', color: node.color });
    }
    const area = parent ? branchLocation(parent) : worldCenter();
    const positions = layout.branchPositions({ nodes, edges, settings: graph.settings }, area.x, area.y);
    for (const node of nodes) Object.assign(node, positions.get(node.id));
    change(() => {
      graph.nodes = graph.nodes.concat(nodes);
      graph.edges = graph.edges.concat(edges);
      if (parent) {
        for (const item of items) if (item.parent < 0) graph.edges.push({ id: uid(), from: parent.id, to: nodes[item.index].id, kind: 'tree', label: '', color: nodes[item.index].color });
        collapsed.delete(parent.id);
        outlineFolded.delete(parent.id);
      }
      const sourceNode = generateSource && tree.nodes.get(generateSource.id);
      if (sourceNode) {
        const { field, start, end } = generateSource;
        const value = sourceNode[field];
        sourceNode[field] = `${value.slice(0, start)}${value.slice(end)}`.trim() || (field === 'label' ? 'List' : '');
      }
      if (graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, nodes.map(node => node.id)));
      selection = { id: nodes[0].id, kind: 'node' };
    }, `Created ${nodes.length.toLocaleString()} ${nodes.length === 1 ? 'node' : 'nodes'}`);
    $('generateDialog').close();
    canvas.fit(parent ? [parent, ...nodes] : nodes);
  }

  function installGraph(incoming, savedState) {
    graph = { ...incoming, settings: { ...defaults, ...incoming.settings }, assets: incoming.assets || {} };
    for (const [key, maximum] of [['nodeGap', 1000], ['levelGap', 2000], ['gridSize', 1000]]) {
      const value = Number(graph.settings[key]);
      if (!Number.isFinite(value) || value <= 0 || value > maximum) graph.settings[key] = defaults[key];
    }
    collapsed = new Set(savedState?.collapsed || []);
    outlineFolded = new Set();
    tree = layout.hierarchy(graph);
    if (graph.nodes.length > 300) {
      for (const id of tree.order) if (tree.depth.get(id) >= 1 && tree.children.has(id)) outlineFolded.add(id);
    }
    selection = { id: tree.roots[0] || null, kind: 'node' };
    if ($('outlineSearch')) $('outlineSearch').value = '';
    canvas.setGraph(graph, { viewport: graph.viewport });
    refresh();
    if (!graph.viewport && graph.nodes.length) canvas.fit();
    setTool('select');
  }

  function newGraph() {
    importToken++;
    record();
    installGraph(blankGraph());
    canvas.setViewport({ x: 0, y: 0, zoom: 1 });
    scheduleSave();
    status('New graph');
  }

  async function importFiles(files) {
    if (!files.length) return;
    const token = ++importToken;
    const file = files.find(candidate => /\.(?:zip|lgf|excalidraw|json|md|dot|gv)$/i.test(candidate.name)) || files.find(candidate => !candidate.type.startsWith('image/'));
    if (!file) { status('Choose a graph file to open.'); return; }
    status(`Opening ${file.name}…`);
    try {
      const incoming = /\.zip$/i.test(file.name)
        ? await bundles.readBundle(file, file.name)
        : await format.readGraph(await file.text(), file.name, files.filter(candidate => candidate !== file));
      if (token !== importToken) return;
      record();
      installGraph(incoming);
      scheduleSave();
      const assets = Object.values(graph.assets);
      const missing = assets.filter(asset => asset?.reference && !asset.dataURL).length;
      const loaded = assets.filter(asset => asset?.dataURL).length;
      if (missing) status(`Opened ${file.name}. Use Open options to find ${missing} linked ${missing === 1 ? 'image' : 'images'}.`);
      else if (loaded) status(`Opened ${file.name} with ${loaded} ${loaded === 1 ? 'image' : 'images'}.`);
      else status(`Opened ${file.name}`);
    } catch (error) {
      if (token === importToken) status(error.message || 'Could not open this file.');
    }
  }

  async function attachFiles(files) {
    if (!files.length) return;
    const original = graph;
    const count = assets => Object.values(assets).filter(asset => asset.dataURL).length;
    try {
      status('Looking for linked images…');
      const assets = format.hydrateAssets
        ? await format.hydrateAssets(graph.assets, files)
        : (await format.readGraph(format.serializeGraph(graph), 'workspace.lgf', files)).assets;
      if (original !== graph) return;
      const added = count(assets) - count(graph.assets);
      if (added <= 0) { status('No linked images in the selected folder matched this graph.'); return; }
      change(() => { graph.assets = assets; }, `Loaded ${added.toLocaleString()} linked ${added === 1 ? 'image' : 'images'}`);
    } catch (error) {
      status(error.message || 'Could not read the linked images.');
    }
  }

  async function insertImage(file) {
    if (!file) return;
    const original = graph;
    try {
      const reference = URL.createObjectURL(file);
      const image = new Image();
      try { image.src = reference; await image.decode(); }
      finally { URL.revokeObjectURL(reference); }
      const dataURL = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      if (graph !== original) return;
      const assetId = uid();
      const ratio = Math.min(1, 320 / Math.max(image.naturalWidth, image.naturalHeight));
      const node = addNode(null, null, { kind: 'image', label: file.name.replace(/\.[^.]+$/, ''), assetId, w: image.naturalWidth * ratio, h: image.naturalHeight * ratio });
      graph.assets = { ...graph.assets, [assetId]: { dataURL, mimeType: file.type, reference: file.name } };
      canvas.setGraph(graph);
      canvas.focus(node.id);
      scheduleSave();
      status('Image inserted');
    } catch {
      status('Could not decode this image.');
    }
  }

  function download(data, name, type) {
    const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async function exportGraph(type) {
    finishInlineEdit();
    finishEditing();
    if (type !== 'lgf' && type !== 'portable') return;
    const name = graph.title.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '') || 'graph';
    menu('exportMenu', 'exportButton', false);
    const documentGraph = { ...graph, viewport: canvas.getViewport() };
    const extension = type === 'lgf' ? 'lgf' : 'graph.md';
    const images = Object.values(documentGraph.assets).filter(asset => /^data:image\//i.test(asset?.dataURL || '')).length;
    try {
      if (images) {
        status('Packaging images…');
        const archive = await bundles.createBundle(documentGraph, type);
        download(archive, `${name}.${extension}.zip`, 'application/zip');
        status(`Exported ${name}.${extension}.zip with ${images} ${images === 1 ? 'image' : 'images'}.`);
      } else {
        const text = type === 'lgf' ? format.serializeGraph(documentGraph) : format.toPortable(documentGraph);
        download(text, `${name}.${extension}`, type === 'lgf' ? 'application/json' : 'text/markdown');
        status(`Exported ${name}.${extension}`);
      }
    } catch (error) {
      status(error.message || 'Could not export this graph.');
    }
  }

  function menu(id, button, open) {
    if (!$(id)) return;
    const show = open ?? $(id).hidden;
    $(id).hidden = !show;
    $(button).setAttribute('aria-expanded', String(show));
  }

  function bindInput(id, property, getTarget, after) {
    listen(id, 'input', event => {
      const target = getTarget();
      if (!target) return;
      if (editing?.id !== id || editing.target !== target) {
        finishEditing();
        editing = { id, target, before: snapshot(), property, value: target[property], after };
      }
      target[property] = event.target.value;
      if (id === 'nodeBody') $('splitButton').disabled = !findBulletBlock(target.body || target.label || '');
      canvas.draw();
      scheduleSave();
    });
    listen(id, 'blur', () => { if (editing?.id === id) finishEditing(); });
    if (id !== 'nodeBody') listen(id, 'keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); event.target.blur(); $('graphCanvas').focus(); }
    });
  }

  function finishEditing() {
    if (!editing) return;
    const { target, before, property, value, after } = editing;
    editing = null;
    if (target[property] === value) return;
    record(before);
    after?.(target);
    refresh();
    scheduleSave();
  }

  function growLabel(node) {
    if (node.source) return;
    const size = makeNode(node.label, node.color);
    if (size.w <= node.w && size.h <= node.h) return;
    node.w = Math.max(node.w, size.w);
    node.h = Math.max(node.h, size.h);
    if (graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, [node.id]));
  }

  function spacingValue(id) {
    const input = $(id);
    return Math.max(Number(input.min), Math.min(Number(input.max), Number(input.value) || defaults[id]));
  }

  function duplicateNode(node) {
    const copy = { ...clone(node), id: uid(), x: node.x + 32, y: node.y + node.h + 32 };
    change(() => {
      graph.nodes.push(copy);
      if (graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, [copy.id]));
      selection = { id: copy.id, kind: 'node' };
    }, 'Node duplicated');
    canvas.focus(copy.id);
    editNode(copy.id);
  }

  for (const [panel, button] of [['outlinePanel', 'toggleOutline'], ['propertiesPanel', 'toggleProperties']]) {
    listen(button, 'click', () => showPanel(panel, button, $(panel).hidden));
    if (window.innerWidth <= 850) showPanel(panel, button, false);
  }

  listen('newGraphButton', 'click', newGraph);
  listen('importButton', 'click', () => $('importInput').click());
  listen('importInput', 'change', event => {
    const files = Array.from(event.target.files);
    event.target.value = '';
    importFiles(files);
  });
  listen('assetsFolderButton', 'click', () => {
    if ($('openOptions')) $('openOptions').open = false;
    $('assetsFolderInput').click();
  });
  listen('assetsFolderInput', 'change', event => {
    const files = Array.from(event.target.files);
    event.target.value = '';
    attachFiles(files);
  });
  listen('insertImageButton', 'click', () => $('assetInput').click());
  listen('assetInput', 'change', event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    insertImage(file);
  });
  listen('stage', 'dragover', event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
  listen('stage', 'drop', event => {
    const files = Array.from(event.dataTransfer.files);
    if (!files.length) return;
    event.preventDefault();
    if (files.length === 1 && files[0].type.startsWith('image/')) insertImage(files[0]);
    else importFiles(files);
  });

  for (const [id, keepOpen] of [['openOptions', []], ['canvasOptions', ['spacingButton', 'snapToggle', 'autoSpaceToggle']]]) {
    listen(id, 'click', event => {
      const button = event.target.closest('button');
      if (!button || keepOpen.includes(button.id)) return;
      $(id).open = false;
    });
  }

  listen('exportButton', 'click', () => menu('exportMenu', 'exportButton'));
  for (const button of document.querySelectorAll('[data-export]')) button.addEventListener('click', () => exportGraph(button.dataset.export));
  listen('spacingButton', 'click', () => menu('spacingMenu', 'spacingButton'));
  listen('applySpacingButton', 'click', () => {
    applyLayout({ nodeGap: spacingValue('nodeGap'), levelGap: spacingValue('levelGap') });
    menu('spacingMenu', 'spacingButton', false);
  });
  listen('repairButton', 'click', () => {
    const deltas = layout.repairSpacing(graph);
    if (deltas.size) change(() => canvas.moveNodes(deltas), `Repositioned ${deltas.size.toLocaleString()} ${deltas.size === 1 ? 'node' : 'nodes'}`);
    else status('No crowded nodes found');
    menu('spacingMenu', 'spacingButton', false);
  });
  listen('snapToggle', 'change', event => change(() => { graph.settings.snap = event.target.checked; }));
  listen('autoSpaceToggle', 'change', event => change(() => { graph.settings.autoSpace = event.target.checked; }));

  for (const button of document.querySelectorAll('[data-tool]')) button.addEventListener('click', () => setTool(button.dataset.tool));
  listen('addNodeButton', 'click', () => addNode());
  listen('undoButton', 'click', undo);
  listen('redoButton', 'click', redo);
  listen('layoutButton', 'click', () => applyLayout());
  listen('generateButton', 'click', () => openGenerator());
  listen('splitButton', 'click', convertList);
  listen('outlineInput', 'input', updateGenerator);
  listen('generateConfirm', 'click', generateNodes);
  listen('generateCancel', 'click', () => $('generateDialog').close());
  listen('generateDialog', 'close', () => { generateSource = null; });
  listen('outlineSearch', 'input', renderOutline);
  listen('outlineSearch', 'keydown', event => {
    if (event.key !== 'Enter') return;
    $('outlineTree').querySelector('.outline-label')?.click();
  });
  listen('childButton', 'click', () => { if (selectedNode()) addNode(selectedNode()); });
  listen('deleteNodeButton', 'click', removeSelection);
  listen('deleteEdgeButton', 'click', removeSelection);
  listen('edgeResetRoute', 'click', () => {
    const edge = selectedEdge();
    if (!edge) return;
    change(() => {
      delete edge.points;
      delete edge.waypoints;
      delete edge.anchors;
      delete edge.startAnchor;
      delete edge.endAnchor;
    }, 'Connection route reset');
  });
  listen('nodeKind', 'change', event => {
    const node = selectedNode();
    if (node) change(() => { node.kind = event.target.value; });
  });
  for (const [id, selected] of [['nodeColor', selectedNode], ['edgeColor', selectedEdge]]) {
    listen(id, 'change', event => {
      const item = selected();
      if (item) change(() => {
        item.color = event.target.value;
        if (item.style) item.style = { ...item.style, strokeColor: item.color };
      });
    });
  }
  listen('edgeKind', 'change', event => {
    const edge = selectedEdge();
    if (!edge) return;
    if (event.target.value === 'tree' && edge.kind !== 'tree' && !canParent(edge.from, edge.to)) {
      event.target.value = edge.kind;
      status('A child needs one parent, and a branch cannot loop back on itself.');
      return;
    }
    change(() => { edge.kind = event.target.value; });
  });
  bindInput('nodeLabel', 'label', selectedNode, growLabel);
  bindInput('nodeBody', 'body', selectedNode);
  bindInput('edgeLabel', 'label', selectedEdge);
  bindInput('graphTitle', 'title', () => graph, item => { item.title = item.title.trim() || 'Untitled graph'; });

  listen('zoomOut', 'click', () => canvas.zoomBy(1 / 1.2));
  listen('zoomIn', 'click', () => canvas.zoomBy(1.2));
  listen('zoomReset', 'click', () => canvas.zoomBy(1 / canvas.getViewport().zoom));
  listen('fitButton', 'click', () => canvas.fit());
  listen('helpButton', 'click', () => $('helpDialog').showModal());
  listen('helpClose', 'click', () => $('helpDialog').close());

  document.addEventListener('pointerdown', event => {
    for (const [id, button] of [['exportMenu', 'exportButton'], ['spacingMenu', 'spacingButton']]) {
      if (!$(id)?.hidden && !$(id).contains(event.target) && !$(button).contains(event.target)) menu(id, button, false);
    }
    for (const id of ['openOptions', 'canvasOptions']) if ($(id)?.open && !$(id).contains(event.target)) $(id).open = false;
    if (contextMenu && !contextMenu.contains(event.target)) closeContextMenu();
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      menu('exportMenu', 'exportButton', false);
      menu('spacingMenu', 'spacingButton', false);
      for (const id of ['openOptions', 'canvasOptions']) if ($(id)) $(id).open = false;
      closeContextMenu();
      setTool('select');
      return;
    }
    if ($('helpDialog')?.open || $('generateDialog')?.open) return;
    const key = event.key.toLowerCase();
    const command = event.ctrlKey || event.metaKey;
    if (command && key === 's') { event.preventDefault(); exportGraph('lgf'); return; }
    if (command && key === 'o') { event.preventDefault(); $('importInput').click(); return; }
    if (isField(event.target)) return;
    if (command) {
      if (key === 'z' || key === 'y') { event.preventDefault(); if (event.shiftKey || key === 'y') redo(); else undo(); }
      if (key === 'c' && selectedNode()) clipboard = clone(selectedNode());
      if (key === 'v' && clipboard) { event.preventDefault(); duplicateNode(clipboard); }
      if (key === 'd' && selectedNode()) { event.preventDefault(); duplicateNode(selectedNode()); }
      if (key === 'f') { event.preventDefault(); showPanel('outlinePanel', 'toggleOutline', true); $('outlineSearch').focus(); }
      return;
    }
    if (event.altKey) return;
    if (key === 'n') { event.preventDefault(); addNode(); }
    else if (key === 'v') setTool('select');
    else if (key === 'h') setTool('pan');
    else if (key === 'c') setTool('connect');
    else if (key === 'f') canvas.fit();
    else if (key === '/') { event.preventDefault(); showPanel('outlinePanel', 'toggleOutline', true); $('outlineSearch').focus(); }
    else if (key === 'delete' || key === 'backspace') { event.preventDefault(); removeSelection(); }
    else if (key === 'enter' && selectedNode()) { event.preventDefault(); editNode(selection.id); }
    else if (key === 'tab' && !event.shiftKey && event.target === $('graphCanvas') && selectedNode()) { event.preventDefault(); addNode(selectedNode()); }
    else if (event.key === '?') $('helpDialog').showModal();
  });

  async function start() {
    const saved = await loadSaved();
    if (saved?.graph?.nodes && past.length === 0 && importToken === 0) installGraph(saved.graph, saved);
    else if (past.length === 0 && importToken === 0) installGraph(graph);
    saving = true;
    if (saved) setText('graphInfo', 'Saved locally');
    else if (!$('graphInfo').textContent) setText('graphInfo', 'Local workspace');
  }

  document.addEventListener('visibilitychange', () => {
    if (saving && document.visibilityState === 'hidden') { clearTimeout(saveTimer); save(); }
  });
  refresh();
  start();
})();
