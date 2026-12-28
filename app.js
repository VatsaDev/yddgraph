(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const format = window.LGFFormats;
  const bundles = window.LGFBundles;
  const layout = window.LGFLayout;
  const radial = window.LGFRadial;
  const rootedLayout = window.LGFRootedLayout;
  const attachments = window.LGFAttachments;
  const defaults = { nodeGap: 32, levelGap: 68, baseFontSize: 18, gridSize: 16, snap: true, autoSpace: true };
  const palette = ['#585858', '#747474', '#8b8b8b', '#444444', '#696969', '#929292'];
  const historyLimit = 70;
  const uid = () => globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const clone = value => globalThis.structuredClone ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  const isField = target => target instanceof HTMLElement && (target.matches('input, textarea, select') || target.isContentEditable);
  const setText = (id, value) => { if ($(id)) $(id).textContent = value; };
  const setValue = (id, value) => { if ($(id) && document.activeElement !== $(id)) $(id).value = value ?? ''; };
  const hide = (id, hidden) => { if ($(id)) $(id).hidden = hidden; };
  const listen = (id, name, callback) => { $(id)?.addEventListener(name, callback); };
  const editorMeasure = document.createElement('canvas').getContext('2d');

  const blankGraph = () => ({ title: 'Untitled graph', nodes: [], edges: [], settings: { ...defaults }, assets: {} });

  let graph = blankGraph();
  let tree = layout.hierarchy(graph);
  let selection = { id: null, kind: 'node' };
  let boxedNodes = new Set();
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
  const savedAssets = new Map();
  let editing;
  let inlineEdit;
  let contextMenu;
  let generateSource;
  let hoveredNodeId;
  let searchCorpus;
  let searchJob;
  let shownSearch;
  let searchTimer;
  let semanticEnginePromise;
  let visualEnginePromise;
  let lastVisualAssets = [];
  let imageQueryNodeId = null;
  const drive = window.LGFDrive;
  const freshDriveFile = () => ({ key: uid(), ref: {}, pack: null });
  let driveFile = freshDriveFile();
  let driveClient, driveAccount;
  let openingDrive;
  const mediaLoads = new Map();
  let localInfo = 'Local workspace', driveInfo = '';
  let tabs = [{ id: uid(), graph }];
  let activeTabId = tabs[0].id;
  let closedTabs = [];
  let renderedTabs;
  const queuedDocuments = new Set();
  const assetHashes = new WeakMap();
  const driveQueue = drive.createQueue({ write: writeDrive, status: updateDriveSave, available: () => driveClient?.active() });

  const canvas = new window.LGFCanvas($('graphCanvas'), {
    onSelect: (id, kind) => select(id, kind),
    onMarquee: selectBox,
    onEdit: id => editNode(id),
    onCreate: position => addNode(null, position),
    onConnect: ({ from, to }) => addConnection(from, to),
    onBeforeChange: () => { preDrag = snapshot(); },
    onChange: moved => {
      const before = preDrag;
      preDrag = null;
      if (moved) {
        const node = tree.nodes.get(moved);
        node.handPlaced = true;
        delete node.spoke;
        delete node.autoChild;
      }
      if (moved && graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, [moved]));
      finishChange(before);
    },
    onViewport: viewport => {
      const percent = viewport.zoom * 100;
      setText('zoomValue', `${Number(percent.toFixed(percent < 1 ? 2 : percent < 10 ? 1 : 0))}%`);
      if (inlineEdit) placeInlineEditor(viewport);
      if (hoveredNodeId != null) positionHoverChild();
      scheduleSave(false);
    },
    onHoverNode: id => {
      hoveredNodeId = id;
      positionHoverChild();
    },
    onGeometry: () => renderSaveState(),
    onRecoverSpacing: () => {
      graph.extras = { ...graph.extras, straightened: true };
      record();
      graph.extras = { ...graph.extras, drawingLayout: 3 };
      scheduleSave(false);
    },
    onTool: value => setTool(value),
    onContext: openContextMenu,
  });
  if ($('minimapCanvas')) canvas.setMinimap($('minimapCanvas'));

  function snapshot() {
    return {
      graph: { ...graph, viewport: canvas.getViewport(), nodes: clone(graph.nodes), edges: clone(graph.edges), settings: { ...graph.settings }, assets: { ...graph.assets } },
      selection: { ...selection }, boxedNodes: Array.from(boxedNodes), collapsed: Array.from(collapsed), outlineFolded: [...outlineFolded], drive: driveFile,
    };
  }

  function record(previous = snapshot()) {
    past.push(previous);
    const limit = Math.max(12, Math.min(historyLimit, Math.floor(110000 / Math.max(1, graph.nodes.length + graph.edges.length))));
    if (past.length > limit) past.splice(0, past.length - limit);
    future = [];
    $('undoButton').disabled = false;
    $('redoButton').disabled = true;
  }

  function restore(state) {
    if (state.drive && state.drive !== driveFile) {
      preserveDriveDraft();
      driveFile = state.drive;
      driveInfo = '';
    }
    graph = state.graph;
    selection = state.selection;
    boxedNodes = new Set(state.boxedNodes || []);
    collapsed = new Set(state.collapsed);
    outlineFolded = new Set(state.outlineFolded);
    refresh(graph.viewport);
    canvas.prepareRoutes();
    renderSaveState();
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

  function finishChange(before, message, retry, formatScope) {
    refresh();
    canvas.ensureGeometry();
    if (canvas.checkedGeometry.conflicts.length && retry) {
      retry();
      refresh();
      canvas.ensureGeometry();
    }
    const formatting = formatScope !== undefined;
    if (formatting || graph.settings.autoSpace && before) tryStraighten(formatScope, before, formatting);
    const conflicts = canvas.checkedGeometry.conflicts;
    if (conflicts.length) {
      if (before) restore(before);
      status('Change cancelled. Could not separate every path and box. Try Auto format or move the nodes farther apart.');
      return false;
    }
    record(before);
    scheduleSave();
    if (message) status(message);
    return true;
  }

  function change(callback, message, formatScope) {
    const before = snapshot();
    callback();
    return finishChange(before, message, null, formatScope);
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

  function renderSaveState() {
    const count = canvas.checkedGeometry?.conflicts.length;
    const pending = !!driveFile.pack?.pending;
    const loading = mediaLoads.get(driveFile);
    hide('driveMedia', !pending);
    hide('graphInfo', pending);
    $('exportButton').disabled = pending;
    if (pending) {
      const button = $('driveMedia');
      const connected = driveClient?.active() && driveAccount?.permissionId === driveFile.owner;
      button.disabled = !!loading;
      button.textContent = loading?.message || (connected ? 'Retry images' : 'Reconnect for images');
      button.title = 'Drive sync and export resume when all images are loaded.';
    }
    setText('graphInfo', canvas.routeWorker ? 'Checking connections…' :
      count ? count + ' unresolved ' + (count === 1 ? 'overlap' : 'overlaps') + ' · Try Auto format' : driveInfo || localInfo);
  }

  async function save() {
    try {
      const db = await getDb();
      if (preDrag || editing) return;
      captureActiveTab();
      const tx = db.transaction('workspaces', 'readwrite');
      const store = tx.objectStore('workspaces');
      const changed = new Map();
      function serializeTab(tab) {
        const { assets, ...document } = tab.graph;
        if (assets !== savedAssets.get(tab.id)) {
          store.put(assets || {}, 'tab-assets/' + tab.id);
          changed.set(tab.id, assets);
        }
        return { id: tab.id, graph: document, collapsed: tab.collapsed, outlineFolded: tab.outlineFolded,
          selection: tab.selection, query: tab.query, drive: tab.drive };
      }
      const open = tabs.map(serializeTab), closed = closedTabs.map(serializeTab);
      const present = new Set([...open, ...closed].map(tab => tab.id));
      const unused = [...savedAssets.keys()].filter(id => !present.has(id));
      for (const id of unused) store.delete('tab-assets/' + id);
      store.put({ active: activeTabId, open, closed }, 'tabs-v1');
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });
      for (const [id, assets] of changed) savedAssets.set(id, assets);
      for (const id of unused) savedAssets.delete(id);
      localInfo = 'Saved locally';
    } catch {
      localInfo = 'Session only';
    }
    renderSaveState();
  }

  function scheduleSave(contentChange = true) {
    if (!saving) return;
    if (contentChange) queueDriveSave();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 550);
  }

  async function loadSaved() {
    try {
      const db = await getDb();
      const read = (store, key) => new Promise((resolve, reject) => {
        const request = store.get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const store = db.transaction('workspaces').objectStore('workspaces');
      const [session, saved, assets] = await Promise.all(['tabs-v1', 'latest', 'assets'].map(key => read(store, key)));
      if (session?.open?.length) {
        const assetStore = db.transaction('workspaces').objectStore('workspaces');
        await Promise.all([...session.open, ...(session.closed || [])].map(async tab => {
          tab.graph.assets = await read(assetStore, 'tab-assets/' + tab.id) || {};
          savedAssets.set(tab.id, tab.graph.assets);
        }));
        return session;
      }
      if (!saved?.graph) return null;
      const id = uid();
      saved.graph.assets = assets || {};
      return { active: id, open: [{ id, ...saved }], closed: [] };
    } catch {
      localInfo = 'Session only';
      renderSaveState();
      return null;
    }
  }

  function driveSnapshot() {
    return copyDriveGraph(preDrag?.graph || editing?.before.graph || graph, canvas.getViewport());
  }

  function copyDriveGraph(source, viewport = source.viewport) {
    return { ...source, viewport, nodes: clone(source.nodes), edges: clone(source.edges),
      settings: { ...source.settings }, assets: source.assets };
  }

  function saveDriveDraft(doc, graphSnapshot) {
    void getDb().then(db => {
      const store = db.transaction('workspaces', 'readwrite').objectStore('workspaces');
      const key = 'drive/' + doc.key;
      if (!graphSnapshot) store.delete(key);
      else if (doc.dirty) store.put({ doc, graph: graphSnapshot }, key);
    }).catch(() => {});
  }

  function queueDriveSave(force = false) {
    if (!force && !driveFile.ref.id && !graph.nodes.length && !graph.edges.length && graph.title === 'Untitled graph') return;
    driveFile.dirty = true;
    if (!driveClient && !driveFile.owner) return;
    if (driveFile.conflict || driveFile.pack?.pending) return;
    const doc = driveFile;
    if (driveAccount && !doc.owner) doc.owner = driveAccount.permissionId;
    queuedDocuments.add(doc.key);
    driveQueue.enqueue(doc, driveSnapshot);
    driveInfo = driveClient?.active() ? 'Drive save queued' : 'Reconnect Drive to sync';
    renderSaveState();
  }

  function preserveDriveDraft() {
    if (!driveFile.dirty || !driveFile.owner) return;
    const doc = driveFile;
    const snapshot = driveSnapshot();
    driveQueue.freeze(doc, snapshot);
    saveDriveDraft(doc, snapshot);
  }

  function queueOtherDriveTabs() {
    for (const tab of [...tabs, ...closedTabs]) {
      const doc = tab.drive;
      if (tab.id === activeTabId || !doc?.dirty || doc.conflict || doc.pack?.pending || doc.owner !== driveAccount?.permissionId ||
          queuedDocuments.has(doc.key)) continue;
      queuedDocuments.add(doc.key);
      driveQueue.enqueue(doc, () => copyDriveGraph(tab.graph));
    }
  }

  async function loadDriveDrafts() {
    try {
      const store = (await getDb()).transaction('workspaces').objectStore('workspaces');
      const get = store.getAll(IDBKeyRange.bound('drive/', 'drive/\uffff'));
      const drafts = await new Promise((resolve, reject) => {
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => reject(get.error);
      });
      for (const { doc, graph } of drafts) {
        if (!doc.dirty || doc.conflict || doc.pack?.pending || doc.owner !== driveAccount?.permissionId ||
            doc.key === driveFile.key || queuedDocuments.has(doc.key)) continue;
        queuedDocuments.add(doc.key);
        driveQueue.enqueue(doc, () => graph);
      }
    } catch { /* The current draft can still save without a local database. */ }
  }

  function assetHash(assets) {
    if (!assetHashes.has(assets)) {
      const values = Object.keys(assets).sort().map(id => [id, typeof assets[id] === 'string' ? assets[id] : assets[id]?.dataURL])
        .filter(([, url]) => /^data:image\//i.test(url || ''));
      assetHashes.set(assets, values.length ? crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(values)))
        .then(data => [...new Uint8Array(data)].map(byte => byte.toString(16).padStart(2, '0')).join('')) : Promise.resolve(''));
    }
    return assetHashes.get(assets);
  }

  async function writeDrive(doc, content) {
    if (doc.pack?.pending) throw new Error('Waiting for Drive images before saving.');
    const client = driveClient, account = driveAccount;
    if (!client?.active() || !account) throw new Error('Reconnect Google Drive to finish saving.');
    if (doc.owner && doc.owner !== account.permissionId) {
      throw Object.assign(new Error('This graph belongs to a different Drive account. Save a separate copy to this account.'), { status: 409 });
    }
    doc.owner = account.permissionId;
    const name = content.title.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '') || 'Untitled graph';
    const signature = await assetHash(content.assets);
    const media = Object.fromEntries(Object.entries(content.assets).map(([id, asset]) => [id,
      typeof asset === 'string' ? { dataURL: asset } : asset]));
    if (signature && doc.pack?.signature !== signature) doc.pack = { signature, ref: {} };
    if (signature && !doc.pack.ref.version) {
      const images = await bundles.createBundle({ title: 'Graph images', nodes: [], edges: [], assets: media });
      await client.write(doc.pack.ref, images, { name: name + ' · images.lgf.zip', appProperties: { yddgraph: 'media-v1' } });
    } else if (signature) await client.organize(doc.pack.ref, 'media-v1');
    if (!signature) doc.pack = null;
    const assets = Object.fromEntries(Object.entries(media).map(([id, asset]) => {
      const { dataURL, ...metadata } = asset || {};
      return [id, metadata];
    }));
    const payload = new Blob([format.serializeGraph({ ...content, assets })], { type: 'application/json' });
    const appProperties = { yddgraph: drive.marker };
    if (doc.pack || doc.ref.version) Object.assign(appProperties, { media: doc.pack?.ref.id ?? null, assetHash: signature || null });
    const saved = await client.write(doc.ref, payload, { name: name + '.lgf', appProperties });
    doc.storedName = saved.name;
  }

  function updateDriveSave(doc, phase, error) {
    if (phase === 'saved') {
      doc.dirty = false;
      queuedDocuments.delete(doc.key);
      saveDriveDraft(doc, null);
    } else if (phase === 'error') {
      if (error.status === 409) doc.conflict = true;
      if (!driveQueue.has(doc)) queuedDocuments.delete(doc.key);
      const tab = [...tabs, ...closedTabs].find(item => item.drive === doc);
      if (doc === driveFile) saveDriveDraft(doc, driveSnapshot());
      else if (tab) saveDriveDraft(doc, copyDriveGraph(tab.graph));
    }
    if (phase === 'saved' || phase === 'error') scheduleSave(false);
    if (doc !== driveFile) return;
    driveInfo = phase === 'saved' ? 'Saved to Drive' : phase === 'syncing' ? 'Saving to Drive…' :
      phase === 'queued' ? 'Drive save queued' : driveClient?.active() ? 'Drive save paused' : 'Reconnect Drive to sync';
    renderSaveState();
    if (error) {
      driveMessage(error.message);
      status(error.message);
      renderDriveAccess();
    }
    if (phase === 'saved' && $('driveDialog').open) void refreshDriveList();
  }

  function driveMessage(message = '') {
    setText('driveStatus', message);
    hide('driveStatus', !message);
  }

  function renderDriveAccess() {
    const connected = !!driveClient?.active();
    $('driveButton').dataset.active = String(connected);
    hide('driveSetup', connected);
    hide('driveFiles', !connected);
    hide('driveCopy', !driveFile.conflict);
    $('driveSave').disabled = !!driveFile.conflict || !!driveFile.pack?.pending || !!openingDrive;
    $('driveCopy').disabled = !!driveFile.pack?.pending || !!openingDrive;
    setText('driveAccount', connected ? `${driveAccount?.displayName || 'Google Drive'} · .yddgraph` :
      'Graphs and their images are saved in .yddgraph.');
  }

  async function refreshDriveList() {
    const client = driveClient;
    if (!client?.active()) { renderDriveAccess(); return; }
    const list = $('driveList');
    try {
      const files = await client.list();
      if (driveClient !== client) return;
      const entries = files.map(file => {
        const button = document.createElement('button');
        const name = document.createElement('span');
        const time = document.createElement('small');
        name.textContent = file.name.replace(/\.lgf$/i, '');
        time.textContent = file.modifiedTime ? new Date(file.modifiedTime).toLocaleString() : '';
        button.type = 'button';
        button.disabled = openingDrive?.id === file.id;
        if (button.disabled) openingDrive.button = button;
        if (driveFile.ref.id === file.id) button.setAttribute('aria-current', 'true');
        button.append(name, time);
        button.addEventListener('click', () => openDriveGraph(file, button));
        return button;
      });
      if (!entries.length) {
        const empty = document.createElement('p');
        empty.className = 'drive-hint';
        empty.textContent = 'No graphs saved to this account yet.';
        entries.push(empty);
      }
      list.replaceChildren(...entries);
    } catch (error) {
      if (driveClient === client) { driveMessage(error.message); renderDriveAccess(); }
    }
  }

  function cancelDriveOpen() {
    if (!openingDrive) return;
    openingDrive.controller.abort();
    openingDrive.button.disabled = false;
    openingDrive = null;
    renderDriveAccess();
  }

  function transferLabel(label, bytes, total) {
    const mb = (bytes / 1e6).toFixed(1);
    return total ? `${label} · ${mb} / ${(total / 1e6).toFixed(1)} MB` : `${label} · ${mb} MB`;
  }

  async function loadDriveImages() {
    const doc = driveFile, client = driveClient, pack = doc.pack;
    if (!pack?.pending || !client?.active() || doc.owner !== driveAccount?.permissionId) return;
    const previous = mediaLoads.get(doc);
    if (previous && !previous.controller.signal.aborted) return;
    const tabId = activeTabId, assets = graph.assets;
    const controller = new AbortController(), { signal } = controller;
    const job = { controller, message: 'Loading images…' };
    mediaLoads.set(doc, job);
    const current = () => client === driveClient && !signal.aborted && mediaLoads.get(doc) === job;
    let loadedImages = 0, totalImages = 0;
    const update = message => {
      if (job.message === message) return;
      job.message = message;
      if (doc === driveFile && current()) setText('driveMedia', message);
    };
    const progress = (loaded, total) => {
      if (!totalImages) update(transferLabel('Images', loaded, total));
    };
    const showCount = () => update(`Images · ${loadedImages} / ${totalImages}`);
    renderSaveState();
    try {
      const source = await client.archive(pack.ref.id, { signal, progress });
      if (!current()) return;
      const visible = new Set();
      if (doc === driveFile) {
        const { clientWidth, clientHeight } = $('graphCanvas');
        for (const node of graph.nodes) {
          if (!node.assetId) continue;
          const r = canvas.nodeScreenRect(node.id);
          if (r && r.right >= 0 && r.bottom >= 0 && r.left <= clientWidth && r.top <= clientHeight) visible.add(node.assetId);
        }
      }
      await bundles.streamImages(source, {
        signal, assets, visible: id => visible.has(id),
        onPlan(loaded, total) {
          loadedImages = loaded;
          totalImages = total;
          showCount();
        },
        onImage(id, image) {
          if (!current()) return;
          Object.assign(assets[id], image);
          loadedImages++;
          showCount();
          if (doc === driveFile) {
            if (searchCorpus) searchCorpus.visual = null;
            if (shownSearch) {
              for (const thumb of $('outlineTree').querySelectorAll('img[data-waiting]')) {
                if (thumb.dataset.waiting !== id) continue;
                thumb.src = image.dataURL;
                delete thumb.dataset.waiting;
              }
            }
            canvas.draw();
          }
        },
      });
      if (!current()) return;
      delete pack.pending;
      if (doc === driveFile) {
        driveInfo = 'Saved to Drive';
        if (doc.dirty) queueDriveSave();
        if ($('outlineSearch').value) renderOutline();
      } else if (doc.dirty) queueOtherDriveTabs();
    } catch (error) {
      if (current() && doc === driveFile) status('Images paused. ' + error.message);
    } finally {
      controller.abort();
      if (mediaLoads.get(doc) === job) {
        mediaLoads.delete(doc);
        const tab = [...tabs, ...closedTabs].find(t => t.id === tabId);
        const target = doc === driveFile ? graph : tab?.graph;
        if (target) target.assets = { ...target.assets };
        if (doc === driveFile) {
          renderSaveState();
          renderDriveAccess();
        }
        scheduleSave(false);
      }
    }
  }

  async function openDriveGraph(listItem, button) {
    if (openingDrive?.id === listItem.id) return;
    cancelDriveOpen();
    const matches = tab => {
      const doc = tab.id === activeTabId ? driveFile : tab.drive;
      return doc?.ref.id === listItem.id && doc.owner === driveAccount?.permissionId && !doc.conflict;
    };
    const existing = tabs.find(matches);
    if (existing) {
      importToken++;
      switchTab(existing);
      void loadDriveImages();
      $('driveDialog').close();
      return;
    }
    const closed = closedTabs.find(matches);
    if (closed) {
      importToken++;
      restoreClosedTab(closed);
      $('driveDialog').close();
      return;
    }
    const client = driveClient, account = driveAccount, token = ++importToken;
    if (!client?.active() || !account) return;
    const controller = new AbortController(), { signal } = controller;
    openingDrive = { id: listItem.id, button, controller };
    button.disabled = true;
    renderDriveAccess();
    const current = () => !signal.aborted && token === importToken && client === driveClient;
    const title = listItem.name.replace(/\.lgf$/i, '');
    driveMessage(`Opening ${title}…`);
    try {
      const body = await client.download(listItem.id, { signal, progress(loaded, total) {
        if (current()) driveMessage(transferLabel('Opening ' + title, loaded, total || Number(listItem.size)));
      } });
      if (!current()) return;
      const [incoming, { file }] = await Promise.all([
        body.text().then(text => format.readGraph(text, listItem.name)), client.meta(listItem.id, signal),
      ]);
      if (!current()) return;
      if (file.trashed || file.version !== listItem.version) {
        void refreshDriveList();
        throw new Error('This graph changed while opening. Open it again for the latest version.');
      }
      const assetId = file.appProperties?.media;
      openTab(incoming, { drive: { ...freshDriveFile(), owner: account.permissionId,
        ref: { id: file.id, version: file.version }, pack: assetId ?
          { pending: true, signature: file.appProperties.assetHash, ref: { id: assetId, version: 'stored' } } : null } });
      driveInfo = 'Saved to Drive';
      renderSaveState();
      scheduleSave(false);
      $('driveDialog').close();
      if (!assetId) status('Opened from Google Drive');
    } catch (error) {
      if (current()) driveMessage(error.message);
    } finally {
      if (openingDrive?.controller === controller) cancelDriveOpen();
    }
  }

  function openDriveDialog() {
    driveMessage();
    renderDriveAccess();
    $('driveDialog').showModal();
    if (driveClient?.active()) void refreshDriveList();
    else {
      $('driveConnect').disabled = true;
      driveMessage('Loading Google sign-in…');
      drive.prepare().then(() => { $('driveConnect').disabled = false; driveMessage(); })
        .catch(error => driveMessage(error.message));
    }
  }

  async function connectDrive() {
    $('driveConnect').disabled = true;
    let client;
    try {
      client = await drive.connect();
      const account = await client.identity();
      if (!account?.permissionId) throw new Error('Google Drive did not return an account identity.');
      driveClient?.disconnect();
      driveClient = client;
      driveAccount = account;
      driveMessage();
      renderDriveAccess();
      queueOtherDriveTabs();
      void loadDriveImages();
      await loadDriveDrafts();
      if (driveFile.dirty || !driveFile.ref.version) queueDriveSave();
      else driveInfo = 'Drive connected';
      renderSaveState();
      driveQueue.resume();
      void refreshDriveList();
    } catch (error) {
      client?.disconnect();
      driveMessage(error.message);
    } finally {
      $('driveConnect').disabled = false;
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

  function refresh(viewport) {
    tree = layout.hierarchy(graph);
    searchCorpus = null;
    if (selection.kind === 'node' && !tree.nodes.has(selection.id)) selection.id = null;
    if (selection.kind === 'edge' && !graph.edges.some(edge => edge.id === selection.id)) selection.id = null;
    const hidden = wantedHidden();
    for (const id of boxedNodes) if (!tree.nodes.has(id) || hidden.has(id)) boxedNodes.delete(id);
    canvas.setGraph(graph, { viewport });
    canvas.setSelection(selection.id, selection.kind);
    canvas.setGroupSelection(boxedNodes);
    if (canvas.setHidden) canvas.setHidden(hidden);
    else canvas.setCollapsed(collapsed);
    positionHoverChild();
    renderOutline();
    renderProperties();
    hide('emptyCanvas', graph.nodes.length > 0 || graph.edges.length > 0);
    setValue('graphTitle', graph.title);
    renderGraphTabs();
    setText('nodeCount', `${graph.nodes.length.toLocaleString()} ${graph.nodes.length === 1 ? 'node' : 'nodes'}`);
    setText('edgeCount', `${graph.edges.length.toLocaleString()} ${graph.edges.length === 1 ? 'connection' : 'connections'}`);
    setValue('nodeGap', graph.settings.nodeGap);
    setValue('levelGap', graph.settings.levelGap);
    setValue('baseFontSize', graph.settings.baseFontSize);
    if ($('snapToggle')) $('snapToggle').checked = graph.settings.snap;
    if ($('autoSpaceToggle')) $('autoSpaceToggle').checked = graph.settings.autoSpace;
    if ($('undoButton')) $('undoButton').disabled = !past.length;
    if ($('redoButton')) $('redoButton').disabled = !future.length;
  }

  function select(id, kind = 'node', focus = false) {
    if (inlineEdit && (kind !== 'node' || id !== inlineEdit.node.id)) finishInlineEdit();
    boxedNodes.clear();
    selection = { id, kind };
    canvas.setSelection(id, kind);
    canvas.setGroupSelection(boxedNodes);
    if (id && focus) canvas.focus(id);
    markOutlineSelection();
    renderProperties();
  }

  function selectBox(ids) {
    finishInlineEdit();
    boxedNodes = new Set(ids.filter(id => tree.nodes.has(id)));
    selection = { id: null, kind: 'node' };
    canvas.setSelection(null);
    canvas.setGroupSelection(boxedNodes);
    markOutlineSelection();
    renderProperties();
    const count = boxedNodes.size;
    status(count ? `Selected ${count.toLocaleString()} ${count === 1 ? 'box' : 'boxes'}` : 'Selection cleared');
  }

  function revealNode(id, animate = false) {
    let from = selection.kind === 'node' ? selection.id : null;
    const startAtRoot = !tree.nodes.has(from);
    if (startAtRoot) {
      from = id;
      for (let parent = tree.parent.get(from); parent; parent = tree.parent.get(from)) from = parent;
    }
    let expanded = false;
    for (let parent = tree.parent.get(id); parent; parent = tree.parent.get(parent)) {
      expanded = collapsed.delete(parent) || expanded;
      expanded = outlineFolded.delete(parent) || expanded;
    }
    if (expanded) {
      if (canvas.setHidden) canvas.setHidden(wantedHidden());
      else canvas.setCollapsed(collapsed);
      if (!$('outlineSearch').value && imageQueryNodeId == null) renderOutline();
    }
    select(id, 'node', !animate);
    if (animate) canvas.navigate(id, from, { startAtNode: startAtRoot });
    scheduleSave(false);
  }

  function toggleBranch(id) {
    if (outlineFolded.has(id)) outlineFolded.delete(id);
    else if (collapsed.has(id)) collapsed.delete(id);
    else collapsed.add(id);
    const hidden = wantedHidden();
    if (hidden.has(selection.id)) selection = { id, kind: 'node' };
    for (const key of boxedNodes) if (hidden.has(key)) boxedNodes.delete(key);
    canvas.setHidden(hidden);
    canvas.setSelection(selection.id, selection.kind);
    canvas.setGroupSelection(boxedNodes);
    renderOutline();
    renderProperties();
    scheduleSave(false);
  }

  function nodeName(node) {
    return node?.label?.trim().split('\n')[0] || (node?.kind === 'image' ? 'Image' : 'Untitled node');
  }

  function markOutlineSelection() {
    const current = selection.kind === 'node' ? selection.id : null;
    for (const [id, row] of outlineRows) {
      row.classList.toggle('active', id === current || boxedNodes.has(id));
      const label = row.matches('button') ? row : row.lastElementChild;
      if (id === current) label.setAttribute('aria-current', 'true');
      else if (label.hasAttribute('aria-current')) label.removeAttribute('aria-current');
    }
  }

  const outlineRows = new Map();

  function renderOutline() {
    const container = $('outlineTree');
    const input = $('outlineSearch');
    if (!container) return;
    const searchMode = $('outlineSearchMode').value;
    const imagesOnly = searchMode === 'images';
    const example = imagesOnly ? tree.nodes.get(imageQueryNodeId) : null;
    if (!imageData(example?.assetId)) imageQueryNodeId = null;
    const action = searchMode === 'image-categories' ? 'Search image categories' : imagesOnly ? 'Describe an image' : 'Search nodes';
    input.placeholder = imageQueryNodeId == null ? action : `Similar to ${nodeName(example)}`;
    input.setAttribute('aria-label', input.placeholder);
    hide('clearImageQuery', imageQueryNodeId == null);
    if (input.value || imageQueryNodeId != null) {
      queueSearch();
      return;
    }
    cancelSearch();
    shownSearch = null;
    searchStatus('');
    container.classList.remove('search-results');
    container.inert = false;
    container.removeAttribute('aria-busy');
    outlineRows.clear();
    const fragment = document.createDocumentFragment();
    const hidden = new Set();
    let matches = 0;
    let shown = 0;
    for (const id of tree.order) {
      const node = tree.nodes.get(id);
      const parent = tree.parent.get(id);
      if (hidden.has(parent) || collapsed.has(parent) || outlineFolded.has(parent)) {
        hidden.add(id);
        continue;
      }
      matches++;
      if (shown >= 1500) continue;
      shown++;
      const row = document.createElement('div');
      row.className = 'outline-row';
      outlineRows.set(id, row);
      row.style.setProperty('--depth', tree.depth.get(id));
      const isActive = selection.kind === 'node' && selection.id === id;
      if (isActive || boxedNodes.has(id)) row.classList.add('active');

      const disclosure = document.createElement(tree.children.has(id) ? 'button' : 'span');
      disclosure.className = 'outline-disclosure';
      if (tree.children.has(id)) {
        const open = !collapsed.has(id) && !outlineFolded.has(id);
        disclosure.type = 'button';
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
      const label = document.createElement('span');
      label.textContent = nodeName(node);
      button.append(label);
      button.addEventListener('click', () => revealNode(id));
      row.append(button);
      fragment.append(row);
    }
    if (!matches || matches > shown) {
      const note = document.createElement('p');
      note.className = 'outline-note';
      note.textContent = matches > shown ? `Showing ${shown.toLocaleString()} of ${matches.toLocaleString()}. Search to narrow the list.` : 'Add a node to begin.';
      fragment.append(note);
    }
    container.replaceChildren(fragment);
    setText('outlineCount', graph.nodes.length.toLocaleString());
  }

  function getSearchCorpus() {
    if (searchCorpus) return searchCorpus;
    const neighbors = new Map();
    const edgeLabels = new Map();
    const addNeighbor = (from, to, edge) => {
      const other = tree.nodes.get(to);
      if (!tree.nodes.has(from) || !other || from === to) return;
      if (!neighbors.has(from)) neighbors.set(from, new Set());
      const links = neighbors.get(from);
      if (links.size < 16) links.add(nodeName(other));
      if (edge.label) {
        if (!edgeLabels.has(from)) edgeLabels.set(from, new Set());
        edgeLabels.get(from).add(edge.label);
      }
    };
    for (const edge of graph.edges) {
      addNeighbor(edge.from, edge.to, edge);
      addNeighbor(edge.to, edge.from, edge);
    }
    const trails = new Map();
    const records = tree.order.map(id => {
      const node = tree.nodes.get(id);
      const parent = tree.parent.get(id);
      const context = parent == null ? '' : trails.get(parent) || '';
      const fullPath = context ? `${context} › ${nodeName(node)}` : nodeName(node);
      const rootName = fullPath.split(' › ', 1)[0].slice(0, 130);
      trails.set(id, fullPath.length > 1800 ? `${rootName} › … › ${fullPath.slice(-1640).replace(/^.*? › /, '')}` : fullPath);
      const asset = graph.assets[node.assetId];
      const links = [node.link, asset?.reference, ...(edgeLabels.get(id) || []), ...(neighbors.get(id) || [])].filter(Boolean).join('\n');
      return { id, label: node.label || nodeName(node), body: node.body || '', context, links, kind: node.kind || 'node' };
    });
    let index;
    searchCorpus = {
      records, byId: new Map(records.map(item => [item.id, item])),
      get index() { return index ||= window.LGFSearch.create(records); }
    };
    return searchCorpus;
  }

  function localImageData(value) {
    return typeof value === 'string' && /^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/i.test(value) ? value : '';
  }

  function imageData(assetId) {
    if (assetId == null) return '';
    const asset = graph.assets[assetId];
    return localImageData(typeof asset === 'string' ? asset : asset?.dataURL);
  }

  function visualCatalog(corpus) {
    if (corpus.visual) return corpus.visual;
    const owners = new Map();
    for (const [id, node] of tree.nodes) {
      if (node.assetId == null) continue;
      const assetId = String(node.assetId);
      if (!owners.has(assetId)) owners.set(assetId, []);
      owners.get(assetId).push(id);
    }
    const available = new Map();
    let missing = 0;
    for (const id of [...owners.keys()].sort()) {
      const dataURL = imageData(id);
      if (dataURL) available.set(id, dataURL);
      else missing++;
    }
    if (available.size !== lastVisualAssets.length ||
      lastVisualAssets.some(({ id, dataURL }) => available.get(id) !== dataURL)) {
      lastVisualAssets = [...available].map(([id, dataURL]) => ({ id, dataURL }));
    }
    return corpus.visual = { assets: lastVisualAssets, available, owners, missing };
  }

  function searchPassages(corpus) {
    if (corpus.passages) return corpus.passages;
    const entries = [];
    const byId = new Map();
    const add = (record, body, index) => {
      const id = JSON.stringify([record.id, index]);
      const context = record.context.split(' › ').slice(-2).join(' ').split(/\s+/).slice(-10).join(' ');
      const label = record.label.split(/\s+/).slice(0, 10).join(' ');
      entries.push({ id, label, body, context });
      byId.set(id, { id: record.id, preview: body });
    };
    for (const record of corpus.records) {
      const tokens = record.body.trim().split(/\s+/).filter(Boolean);
      if (!tokens.length) add(record, '', 0);
      for (let i = 0; i < tokens.length; i += 24) {
        add(record, tokens.slice(i, i + 30).join(' '), i);
        if (i + 30 >= tokens.length) break;
      }
    }
    return corpus.passages = { entries, byId };
  }

  function cancelSearch() {
    clearTimeout(searchTimer);
    searchJob?.controller.abort();
    searchJob = null;
  }

  function searchStatus(message, error = false) {
    const output = $('outlineSearchStatus');
    output.textContent = message;
    output.hidden = !message;
    if (error) output.dataset.state = 'error';
    else delete output.dataset.state;
  }

  function queueSearch() {
    cancelSearch();
    const query = $('outlineSearch').value;
    const assetId = tree.nodes.get(imageQueryNodeId)?.assetId;
    const image = imageData(assetId);
    if (!query && !image) { renderOutline(); return null; }
    const spec = image ? { mode: 'images', query: { image, excludeId: String(assetId) }, meaning: true } :
      window.LGFSearch.plan(query, $('outlineSearchMode').value);
    const job = { spec, controller: new AbortController(), shown: 90 };
    searchJob = job;
    const container = $('outlineTree');
    container.inert = true;
    container.setAttribute('aria-busy', 'true');
    searchTimer = setTimeout(() => runSearch(job), 115);
    return job;
  }

  function labelFragment(value, className, match) {
    const span = document.createElement('span');
    span.className = className;
    if (match?.start >= 0 && match.end > match.start && match.start < value.length) {
      const mark = document.createElement('mark');
      mark.textContent = value.slice(match.start, match.end);
      span.append(value.slice(0, match.start), mark, value.slice(match.end));
    } else span.textContent = value;
    return span;
  }

  function drawSearch(job, corpus, response, message = '', error = false) {
    if (job !== searchJob) return;
    const container = $('outlineTree');
    const resultRows = document.createDocumentFragment();
    const previous = shownSearch === job ? container.scrollTop : 0;
    const focusedId = container.contains(document.activeElement) ? document.activeElement.dataset?.nodeId : undefined;
    outlineRows.clear();
    container.classList.add('search-results');
    container.inert = false;
    container.removeAttribute('aria-busy');
    for (const result of response.results.slice(0, job.shown)) {
      const entry = corpus.byId.get(result.id);
      if (!entry) continue;
      const detail = result.image && !result.hit && !result.preview
        ? { path: entry.context }
        : corpus.index.display(result);
      const assetId = entry.kind === 'image' ? tree.nodes.get(result.id)?.assetId : null;
      const imageURL = result.image?.url || imageData(assetId);
      const withImage = imageURL || (assetId != null && driveFile.pack?.pending);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'search-result outline-label';
      button.dataset.nodeId = result.id;
      button.title = detail.path ? `${detail.path} › ${entry.label}` : entry.label;
      const copy = withImage ? document.createElement('span') : button;
      if (withImage) {
        button.classList.add('has-image');
        copy.className = 'search-result-copy';
        const thumbnail = document.createElement('img');
        thumbnail.className = 'search-result-thumbnail';
        thumbnail.alt = '';
        thumbnail.loading = 'lazy';
        thumbnail.decoding = 'async';
        if (imageURL) thumbnail.src = imageURL;
        else thumbnail.dataset.waiting = assetId;
        button.append(thumbnail, copy);
      }
      copy.append(labelFragment(entry.label, 'search-result-label', detail.labelHit));
      if (detail.path) copy.append(labelFragment(detail.path, 'search-result-path', detail.pathHit));
      if (detail.snippet && detail.snippet !== detail.path) copy.append(labelFragment(detail.snippet, 'search-result-snippet', detail.snippetHit));
      if (result.image) {
        const score = document.createElement('span');
        score.className = 'search-result-score';
        score.textContent = `Image · similarity ${result.image.score.toFixed(2)}`;
        copy.append(score);
      }
      button.addEventListener('click', () => { if (job === searchJob) revealNode(result.id, true); });
      outlineRows.set(result.id, button);
      resultRows.append(button);
    }
    if (response.results.length > job.shown) {
      const more = document.createElement('button');
      more.className = 'search-result search-more';
      more.type = 'button';
      more.textContent = `Show ${Math.min(90, response.results.length - job.shown).toLocaleString()} more`;
      more.addEventListener('click', () => {
        const next = response.results[job.shown];
        job.shown += 90;
        drawSearch(job, corpus, response, message, error);
        outlineRows.get(next.id)?.focus();
      });
      resultRows.append(more);
    }
    container.replaceChildren(resultRows);
    container.scrollTop = previous;
    if (focusedId !== undefined) (outlineRows.get(focusedId) || $('outlineSearch')).focus({ preventScroll: true });
    markOutlineSelection();
    shownSearch = job;
    setText('outlineCount', response.total.toLocaleString());
    const count = response.total ? `${response.total.toLocaleString()} ${response.total === 1 ? 'result' : 'results'}` : 'No matches';
    searchStatus(message || count, error);
    if (job.activate && response.results.length) {
      const first = container.querySelector('.outline-label');
      const action = job.activate;
      job.activate = null;
      if (action === 'click') first?.click();
      else first?.focus();
    }
  }

  function getSemantic() {
    if (!semanticEnginePromise) {
      semanticEnginePromise = window.LGFSemantic.createSemantic().catch(error => { semanticEnginePromise = null; throw error; });
    }
    return semanticEnginePromise;
  }

  function getVisual() {
    if (!visualEnginePromise) {
      visualEnginePromise = Promise.resolve()
        .then(() => window.LGFVisualSearch.createVisualSearch())
        .catch(error => { visualEnginePromise = null; throw error; });
    }
    return visualEnginePromise;
  }

  const searchBackend = backend => ({
    webgpu: 'WebGPU', hybrid: 'WebGPU + CPU', wasm: 'CPU', cpu: 'CPU',
  })[backend] || '';
  const withBackend = (message, backend) => backend ? `${message} · ${backend}` : message;

  async function findNotes(corpus, spec, signal) {
    const engine = await getSemantic();
    signal.throwIfAborted();
    const passages = searchPassages(corpus);
    const ranked = await engine.search(spec.query, passages.entries, { signal });
    const seen = new Set();
    const results = [];
    for (const row of ranked) {
      const found = passages.byId.get(row.id);
      if (!found || seen.has(found.id) || !Number.isFinite(row.score)) continue;
      seen.add(found.id);
      results.push({ id: found.id, preview: found.preview, score: row.score });
      if (results.length >= (spec.mode === 'semantic' ? 60 : 24)) break;
    }
    return { results, backend: searchBackend(engine.backend) };
  }

  async function findImages(catalog, query, { limit, ranking, minimum, signal, onProgress }) {
    const engine = await getVisual();
    signal.throwIfAborted();
    const response = await engine.search(query, catalog.assets, { limit, ranking, signal, onProgress });
    const results = [];
    const seen = new Set();
    for (const row of response.results) {
      const id = catalog.owners.get(row.id)?.[0];
      const url = localImageData(row.thumbnail) || catalog.available.get(row.id);
      if (id == null || !url || seen.has(id) || !Number.isFinite(row.score) || row.score < minimum) continue;
      seen.add(id);
      results.push({ id, image: { url, score: row.score } });
    }
    return { results, failed: response.failed || 0, backend: searchBackend(engine.backend) };
  }

  function combineSmart(lexical, notes, images) {
    return window.LGFSearch.fuse(lexical, notes, images);
  }

  function imageProgress({ phase, completed, total, backend }) {
    if (phase === 'loading') return 'Loading image search…';
    const label = searchBackend(backend);
    if (phase === 'ranking') return withBackend('Finding images…', label);
    const count = Number.isFinite(completed) && Number.isFinite(total) ? ` ${completed.toLocaleString()}/${total.toLocaleString()}` : '';
    return withBackend(`Indexing images${count}`, label);
  }

  async function runSearch(job) {
    const { spec, controller } = job;
    const { signal } = controller;
    if (signal.aborted || job.started) return;
    job.started = true;
    const corpus = getSearchCorpus();
    const empty = { total: 0, results: [] };
    if (spec.mode === 'regex') {
      searchStatus('Matching regular expression…');
      try {
        const response = await corpus.index.regex(spec, { signal, limit: corpus.records.length });
        drawSearch(job, corpus, response);
      } catch (error) {
        if (!signal.aborted) drawSearch(job, corpus, empty, error.message, true);
      }
      return;
    }

    const categories = spec.mode === 'image-categories';
    const imagesOnly = spec.mode === 'images' || categories;
    const semanticOnly = spec.mode === 'semantic';
    const lexical = imagesOnly || semanticOnly ? empty : corpus.index.query(spec, corpus.records.length);
    const direct = lexical.results.filter(window.LGFSearch.direct).length;
    const catalog = spec.meaning && (imagesOnly || spec.mode === 'any' && direct < 20) ? visualCatalog(corpus) : null;
    if (imagesOnly && spec.query.excludeId && catalog.assets.length < 2) {
      drawSearch(job, corpus, empty, 'Add another image to find similar pictures.');
      return;
    }
    const wantsImages = Boolean(catalog?.assets.length);
    const wantsNotes = !imagesOnly && spec.meaning && corpus.records.length && (semanticOnly || direct < 20);
    if (!wantsImages && !wantsNotes) {
      let message = '';
      if (imagesOnly) message = !spec.meaning ? categories ? 'Enter an image category.' : 'Enter words that describe the image.' :
        catalog.missing ? 'Open options and choose Find linked images to load the image files.' : 'Add or open images to search by what they show.';
      if (semanticOnly && !spec.meaning) message = 'Enter words to search by meaning.';
      drawSearch(job, corpus, lexical, message);
      return;
    }

    let notes = [], images = [];
    let noteStatus = wantsNotes ? 'Searching notes…' : '';
    let visualStatus = wantsImages ? 'Loading image search…' : '';
    let failed = false;
    function combinedStatus() {
      return [lexical.total ? `${lexical.total.toLocaleString()} text` : '', noteStatus, visualStatus].filter(Boolean).join(' · ');
    }
    function showResults() {
      if (signal.aborted) return;
      const results = imagesOnly ? images : combineSmart(lexical.results, notes, images);
      drawSearch(job, corpus, { total: results.length, results }, combinedStatus(), failed && !results.length);
    }
    showResults();
    const pending = [];
    if (wantsNotes) pending.push(findNotes(corpus, spec, signal).then(result => {
      notes = result.results;
      noteStatus = notes.length ? withBackend(`${notes.length} closest notes`, result.backend) : '';
      showResults();
    }, () => {
      if (signal.aborted) return;
      failed = true;
      noteStatus = 'Note search unavailable. Text search still works.';
      showResults();
    }));
    if (wantsImages) {
      const report = progress => {
        if (job !== searchJob || signal.aborted) return;
        visualStatus = imageProgress(progress);
        searchStatus(combinedStatus());
      };
      const limit = imagesOnly ? catalog.assets.length : 3;
      // Keep automatic visual suggestions conservative. The dedicated modes show all ranked images.
      const minimum = imagesOnly ? -Infinity : lexical.total ? .39 : .36;
      pending.push(findImages(catalog, spec.query, { limit, ranking: categories ? 'categories' : 'base',
        minimum, signal, onProgress: report }).then(result => {
        images = result.results;
        const count = images.length.toLocaleString();
        visualStatus = images.length ? withBackend(`${count} closest ${images.length === 1 ? 'image' : 'images'}`, result.backend) :
          imagesOnly ? withBackend('No images ranked', result.backend) : '';
        if (imagesOnly && result.failed) visualStatus += ` · ${result.failed.toLocaleString()} could not be read`;
        if (imagesOnly && catalog.missing) visualStatus += ` · ${catalog.missing.toLocaleString()} missing. Use Open options to find linked images.`;
        showResults();
      }, () => {
        if (signal.aborted) return;
        failed = true;
        visualStatus = imagesOnly ? 'Image search could not load. Try again or use Text to find image labels.' : 'Image search unavailable.';
        showResults();
      }));
    }
    await Promise.all(pending);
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
    const emptyHint = $('emptyProperties').querySelector('p');
    const count = boxedNodes.size;
    emptyHint.textContent = count ? `${count.toLocaleString()} ${count === 1 ? 'box' : 'boxes'} selected. Auto fix and Auto format apply here.` : 'Select a node or connection to edit it.';
    $('autoFixButton').title = count ? 'Space the selected boxes and rebuild their connections' : 'Space the graph and rebuild its connections';
    $('layoutButton').title = count ? 'Arrange the selected boxes' : 'Arrange the whole graph';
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
      if ($('edgeResetRoute')) $('edgeResetRoute').disabled = !(edge.layoutPath || edge.points?.length ||
        edge.waypoints?.length || Object.keys(edge.anchors || {}).length) || !edge.from || !edge.to;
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
    if (hoveredNodeId != null) positionHoverChild();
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
    positionHoverChild();
  }

  function positionHoverChild() {
    const button = $('hoverChildButton');
    if (!button) return;
    const rect = tool === 'select' && hoveredNodeId != null ? canvas.nodeScreenRect(hoveredNodeId) : null;
    const stage = $('stage');
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    if (!rect || rect.right < 0 || rect.left > width || rect.bottom < 0 || rect.top > height) {
      button.hidden = true;
      return;
    }
    button.style.left = `${Math.max(12, Math.min(width - 12, rect.right + 7))}px`;
    const lift = rect.height < 26 ? 10 : 4;
    button.style.top = `${Math.max(12, Math.min(height - 12, rect.top - lift))}px`;
    button.hidden = false;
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
    canvas.setEditingNode(node.id);
    placeInlineEditor(canvas.getViewport());
    input.addEventListener('input', () => placeInlineEditor(canvas.getViewport()));
    input.addEventListener('wheel', event => canvas.wheel(event), { passive: false });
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
    const textOnly = node.kind === 'text';
    const nativeFont = canvas.fontSizes.get(node.id) || window.LGFText.baseSize(graph);
    const fontSize = Math.max(11, Math.min(18, nativeFont * zoom));
    editorMeasure.font = `${fontSize}px system-ui, sans-serif`;
    const measured = editorMeasure.measureText(input.value || input.placeholder).width;
    const maxWidth = Math.min(Math.max(56, stage.clientWidth - 12), Math.max(80, Math.min(220, node.w * zoom)));
    const width = Math.min(maxWidth, Math.max(48, Math.ceil(measured) + 12));
    const inset = textOnly ? 0 : Math.min(12, node.w * .15);
    const center = node.body && textOnly ? Math.min(node.h / 2, nativeFont * .6) : node.body ? node.h / 2 - 8 : node.h / 2;
    const left = x + (node.x + inset) * zoom - 4;
    const top = y + (node.y + center) * zoom;
    const editorLeft = Math.max(6, Math.min(stage.clientWidth - width - 6, left));
    const stageBounds = stage.getBoundingClientRect();
    const toolbar = stage.querySelector('.tools').getBoundingClientRect();
    const coversToolbar = editorLeft + stageBounds.left < toolbar.right && editorLeft + stageBounds.left + width > toolbar.left;
    const halfHeight = Math.ceil(fontSize * .58 + 3);
    const minimumTop = coversToolbar ? toolbar.bottom - stageBounds.top + halfHeight : halfHeight + 4;
    input.style.fontSize = `${fontSize}px`;
    input.style.width = `${width}px`;
    input.style.left = `${editorLeft}px`;
    input.style.top = `${Math.max(minimumTop, Math.min(stage.clientHeight - halfHeight - 4, top))}px`;
  }

  function finishInlineEdit(cancel = false) {
    if (!inlineEdit) return;
    const { input, node } = inlineEdit;
    inlineEdit = null;
    canvas.setEditingNode(null);
    const label = input.value.trim();
    input.remove();
    if (cancel || node.label === label || !tree.nodes.has(node.id)) return;
    const before = snapshot();
    node.label = label;
    finishChange(before, undefined, growLabel(node));
  }

  function closeContextMenu() {
    contextMenu?.remove();
    contextMenu = null;
  }

  function findSimilarImages(id) {
    if (!imageData(tree.nodes.get(id)?.assetId)) return;
    imageQueryNodeId = id;
    $('outlineSearchMode').value = 'images';
    $('outlineSearch').value = '';
    showPanel('outlinePanel', 'toggleOutline', true);
    renderOutline();
    $('outlineSearch').focus();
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
    if (hit.kind === 'node' && window.LGFVisualSearch && imageData(tree.nodes.get(hit.id)?.assetId)) {
      actions.splice(2, 0, ['Find similar images', () => findSimilarImages(hit.id)]);
    }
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
    return { id: uid(), x: 0, y: 0, label, body: '', w, h: Math.max(46, rows * 17 + 24), kind: 'node', color, textLayoutVersion: 1, ...extra };
  }

  function matchParent(node, parent) {
    if (parent?.kind !== 'text' || node.kind !== 'node') return;
    node.kind = 'text';
    node.style = { strokeColor: parent.style?.strokeColor || node.color, textAlign: 'left' };
    const base = window.LGFText.baseSize(graph);
    Object.assign(node, window.LGFText.preferredBox(node, base, base));
  }

  function revealNewChild(node) {
    const rect = canvas.nodeScreenRect(node.id);
    if (!rect) return;
    const stage = $('stage');
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const x = (rect.left + rect.right) / 2;
    const y = (rect.top + rect.bottom) / 2;
    const shiftX = Math.max(76, Math.min(width - 76, x)) - x;
    const shiftY = Math.max(76, Math.min(height - 58, y)) - y;
    if (!shiftX && !shiftY) return;
    const camera = canvas.getViewport();
    canvas.setViewport({ x: camera.x + shiftX, y: camera.y + shiftY, zoom: camera.zoom });
  }

  function addNode(parent = null, position = null, extra = {}, asset = null) {
    const node = makeNode(extra.label || 'New node', extra.color || parent?.color || palette[0], extra);
    let edge, placements;
    if (parent) {
      canvas.ensureGeometry();
      matchParent(node, parent);
      edge = { id: uid(), from: parent.id, to: node.id, kind: 'tree', label: '', color: node.color };
      const routes = canvas.checkedGeometry.routes;
      placements = radial.arrange({ ...graph, nodes: [...graph.nodes, node], edges: [...graph.edges, edge] },
        { fresh: new Set([node.id]), routes });
      if (!placements.has(node.id)) {
        const spot = layout.planInsertion(graph, parent.id, [node], [], routes);
        node.autoChild = true;
        node.x += spot.x;
        node.y += spot.y;
      }
    } else {
      const spot = position || worldCenter();
      node.x = snapped(spot.x - (position ? 0 : node.w / 2));
      node.y = snapped(spot.y - (position ? 0 : node.h / 2));
    }
    const added = change(() => {
      graph.nodes.push(node);
      if (asset) graph.assets = { ...graph.assets, [node.assetId]: asset };
      if (parent) {
        graph.edges.push(edge);
        radial.apply(graph, placements);
        collapsed.delete(parent.id);
        outlineFolded.delete(parent.id);
      }
      if (graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, [node.id]));
      boxedNodes.clear();
      selection = { id: node.id, kind: 'node' };
    }, parent ? 'Child added' : 'Node added');
    setTool('select');
    if (!added) return null;
    if (parent) revealNewChild(node);
    if (node.kind !== 'image') editNode(node.id);
    return node;
  }

  function canParent(from, to) {
    if (!tree.nodes.has(from) || !tree.nodes.has(to) || from === to || tree.parent.has(to)) return false;
    for (let id = from; id; id = tree.parent.get(id)) if (id === to) return false;
    return true;
  }

  function addConnection(from, to) {
    if (from === to || !tree.nodes.has(from) || !tree.nodes.has(to)) return;
    const kind = canParent(from, to) ? 'tree' : 'link';
    const edge = { id: uid(), from, to, label: '', kind, color: tree.nodes.get(to).color || palette[0] };
    change(() => {
      graph.edges.push(edge);
      boxedNodes.clear();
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

  function shiftedGraph(input, deltas) {
    const trial = { ...input, nodes: input.nodes.map(node => ({ ...node })), edges: structuredClone(input.edges) };
    window.LGFCanvas.moveNodes(trial, deltas, { carryLooseEnds: true });
    return trial;
  }

  function prepareLayout(input, scope) {
    const prepared = window.LGFText.prepare(input, scope, uid);
    const projected = prepared.graph;
    const source = new Map(input.nodes.map(node => [node.id, node]));
    for (const node of projected.nodes) {
      if (!prepared.sizes.has(node.id) || !source.has(node.id)) continue;
      radial.resize(node, prepared.sizes.get(node.id), source.get(node.id));
    }
    const tighten = !scope && projected.extras?.source === 'excalidraw' && !(projected.extras.drawingLayout >= 2);
    const tree = tighten ? rootedLayout.spacingTree(projected) : projected;
    const settled = layout.formatNodes(tree, prepared.scope);
    if (scope || !(projected.extras?.drawingLayout >= 4)) {
      const deltas = tighten ? layout.tightenBranches(tree, settled) : settled;
      const trial = shiftedGraph(tree, deltas);
      const plan = window.LGFCanvas.plan(trial);
      const placements = radial.arrange(trial, { scope: prepared.scope, routes: plan.routes,
        fansOnly: !scope && projected.extras?.drawingLayout >= 3 });
      if (placements.size) {
        radial.apply(trial, placements);
        if (window.LGFCanvas.plan(trial, undefined, plan.hints).conflicts.length) placements.clear();
      }
      if (placements.size || tighten && !plan.conflicts.length) {
        if (placements.size) {
          projected.nodes = projected.nodes.map(node => {
            const pos = placements.get(node.id);
            if (!pos) return node;
            deltas.set(node.id, { x: pos.x - node.x, y: pos.y - node.y });
            return pos.spoke ? { ...node, spoke: pos.spoke } : node;
          });
        }
        if (!scope && projected.extras?.source === 'excalidraw') {
          projected.extras = { ...projected.extras, drawingLayout: 4 };
        }
        return { ...prepared, deltas };
      }
    }
    return { ...prepared, deltas: settled };
  }

  function applyLayout(settings) {
    const scope = boxedNodes.size ? boxedNodes : null;
    const original = scope ? graph : rootedLayout.restoreDrawing(graph);
    let requested = settings ? { ...original, settings: { ...original.settings, ...settings } } : original;
    if (!scope && settings && original.extras?.source === 'excalidraw') {
      const scale = Math.max(defaults.baseFontSize, settings.baseFontSize) /
        Math.max(defaults.baseFontSize, window.LGFText.baseSize(original));
      if (scale !== 1) requested = shiftedGraph(requested, layout.scaleSpacing(original, scale));
    }
    const prepared = prepareLayout(requested, scope);
    const refit = !scope && (original !== graph ||
      (prepared.graph.extras !== graph.extras && !(graph.extras?.drawingLayout >= 3)));
    const { deltas, sizes, updates, additions } = prepared;
    const changedSettings = settings && Object.keys(settings).some(key => graph.settings[key] !== settings[key]);
    if (original === graph && !deltas.size && !sizes.size && !updates.size && !additions.length && !changedSettings) {
      canvas.ensureGeometry();
      if (!tryStraighten(scope)) status(canvas.checkedGeometry.conflicts.length ? 'Some paths are blocked. Move the surrounding nodes farther apart.' :
        'Spacing and paths are clear');
      return;
    }
    const applied = change(() => {
      Object.assign(graph, prepared.graph);
      if (scope) boxedNodes = new Set(prepared.scope);
      canvas.moveNodes(deltas, { carryLooseEnds: true });
    }, scope ? 'Formatted selection' : settings ? 'Updated spacing' :
      original !== graph ? 'Restored Excalidraw positions and checked all paths' : 'Formatted graph and checked all paths', prepared.scope);
    if (applied && refit) canvas.fit();
  }

  function tryStraighten(scope, before, formatting = true) {
    const direct = window.LGFCanvas.straighten(graph, canvas.checkedGeometry, formatting ? null : before.graph, scope);
    if (!direct) return false;
    if (!before) record();
    canvas.moveNodes(direct.deltas);
    canvas.acceptGeometry(direct.plan);
    renderProperties();
    if (!before) {
      scheduleSave();
      status('Straightened connections');
    }
    return true;
  }

  function autoFix() {
    const scope = boxedNodes.size ? boxedNodes : null;
    const originals = format.planOriginalAttachments(graph, scope);
    const repaired = new Map();
    function applyProjected(fixes) {
      for (const fix of fixes) {
        if (!repaired.has(fix.edge.id)) repaired.set(fix.edge.id, structuredClone(fix.edge));
        attachments.apply([{ ...fix, edge: repaired.get(fix.edge.id) }]);
      }
    }
    applyProjected(originals);
    const live = attachments.plan({ ...graph, edges: graph.edges.filter(edge => !repaired.has(edge.id) &&
      (!edge.from || edge.from !== edge.to)) }, scope, { includeBound: false });
    applyProjected(live);
    const fixed = graph.edges.map(edge => repaired.get(edge.id) || edge);
    const redundant = attachments.redundantEdges(fixed, scope);
    const projected = { ...graph, edges: fixed.filter(edge => !redundant.has(edge.id)) };
    const inferred = layout.inferRootEdges(projected, scope, repaired);
    if (inferred.size) projected.edges = projected.edges.map(edge => inferred.has(edge.id) ? { ...edge, kind: 'tree' } : edge);
    const attached = scope ? [] : rootedLayout.rootOrphans(projected);
    if (attached.length) projected.edges = [...projected.edges, ...attached];
    const oriented = !scope && projected.extras?.source === 'excalidraw' ? rootedLayout.directedEdges(projected) : new Map();
    if (oriented.size) projected.edges = projected.edges.map(edge => oriented.get(edge.id) || edge);
    const deltas = layout.formatNodes(projected, scope);
    if (!repaired.size && !redundant.size && !deltas.size && !inferred.size && !attached.length && !oriented.size) {
      canvas.ensureGeometry();
      if (!tryStraighten(scope)) status(canvas.checkedGeometry.conflicts.length ? 'Some paths are blocked. Try Auto format.' : 'No graph fixes needed');
      return;
    }
    change(() => {
      graph.edges = projected.edges;
      if (selection.kind === 'edge' && redundant.has(selection.id)) selection = { kind: 'node', id: null };
      canvas.moveNodes(deltas, { carryLooseEnds: true });
    }, 'Checked all paths' +
      (repaired.size ? ' · ' + repaired.size + ' arrows reattached' : '') +
      (attached.length ? ' · ' + attached.length + ' groups connected' : '') +
      (redundant.size ? ' · ' + redundant.size + ' duplicates removed' : ''), scope);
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
      matchParent(node, branchParent || parent);
      nodes.push(node);
      if (branchParent) edges.push({ id: uid(), from: branchParent.id, to: node.id, kind: 'tree', label: '', color: node.color });
    }
    const area = parent ? { x: 0, y: 0 } : worldCenter();
    const positions = layout.branchPositions({ nodes, edges, settings: graph.settings }, area.x, area.y);
    for (const node of nodes) Object.assign(node, positions.get(node.id));
    if (parent) {
      const translation = layout.planInsertion(graph, parent.id, nodes, edges);
      for (const node of nodes) {
        node.x += translation.x;
        node.y += translation.y;
      }
    }
    canvas.ensureGeometry();
    const added = change(() => {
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
      const fresh = new Set(nodes.map(node => node.id));
      radial.apply(graph, radial.arrange(graph, { fresh, routes: canvas.checkedGeometry.routes }));
      if (graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, fresh));
      boxedNodes.clear();
      selection = { id: nodes[0].id, kind: 'node' };
    }, `Created ${nodes.length.toLocaleString()} ${nodes.length === 1 ? 'node' : 'nodes'}`);
    if (!added) return;
    $('generateDialog').close();
    canvas.fit(parent ? [parent, ...nodes] : nodes);
  }

  function captureActiveTab() {
    const tab = tabs.find(item => item.id === activeTabId);
    if (!tab) return;
    graph.viewport = canvas.getViewport();
    Object.assign(tab, {
      graph, drive: driveFile, past, future,
      selection: { ...selection }, boxed: [...boxedNodes],
      collapsed: [...collapsed], outlineFolded: [...outlineFolded], query: $('outlineSearch').value,
    });
  }

  function finishTab() {
    finishInlineEdit();
    finishEditing();
    closeContextMenu();
    canvas.cancelConnection();
    canvas.cancelMarquee();
    captureActiveTab();
    preserveDriveDraft();
  }

  function activateTab(tab, focus = false) {
    activeTabId = tab.id;
    installGraph(tab.graph, tab);
    void loadDriveImages();
    scheduleSave(false);
    if (driveClient?.active() && driveFile.dirty && !driveFile.conflict) queueDriveSave();
    if (focus) $('graph-tab-' + tab.id)?.focus({ preventScroll: true });
    $('graph-tab-' + tab.id)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function switchTab(tab, focus = false) {
    if (!tab) return;
    if (tab.id === activeTabId) {
      if (focus) $('graph-tab-' + tab.id)?.focus({ preventScroll: true });
      return;
    }
    finishTab();
    activateTab(tab, focus);
  }

  function emptyWorkspace() {
    return !graph.nodes.length && !graph.edges.length && !Object.keys(graph.assets).length &&
      graph.title === 'Untitled graph' && !driveFile.ref.id && !past.length;
  }

  function openTab(incoming, state = {}, reuseEmpty = true) {
    finishTab();
    const tab = { id: uid(), graph: incoming, ...state };
    const at = tabs.findIndex(item => item.id === activeTabId);
    if (reuseEmpty && emptyWorkspace()) tabs.splice(at, 1, tab);
    else tabs.splice(at + 1, 0, tab);
    activateTab(tab);
  }

  function closeGraphTab(tab) {
    const index = tabs.indexOf(tab);
    if (index < 0) return;
    const wasActive = tab.id === activeTabId;
    if (wasActive) finishTab();
    mediaLoads.get(tab.drive)?.controller.abort();
    if (tab.graph.nodes.length || tab.graph.edges.length || Object.keys(tab.graph.assets || {}).length ||
      tab.graph.title !== 'Untitled graph' || tab.drive?.ref.id) closedTabs.push(tab);
    tabs.splice(index, 1);
    if (!tabs.length) tabs.push({ id: uid(), graph: blankGraph() });
    if (wasActive) activateTab(tabs[Math.min(index, tabs.length - 1)], true);
    else {
      renderGraphTabs();
      scheduleSave(false);
    }
  }

  function reopenGraphTab() {
    const tab = closedTabs.at(-1);
    if (tab) restoreClosedTab(tab);
  }

  function restoreClosedTab(tab) {
    finishTab();
    closedTabs.splice(closedTabs.indexOf(tab), 1);
    if (emptyWorkspace()) tabs.splice(tabs.findIndex(item => item.id === activeTabId), 1, tab);
    else tabs.push(tab);
    activateTab(tab, true);
  }

  function renderGraphTabs() {
    const titles = tabs.map(tab => [tab.id, (tab.id === activeTabId ? graph : tab.graph).title || 'Untitled graph']);
    const signature = JSON.stringify([activeTabId, titles, !!closedTabs.length]);
    if (renderedTabs === signature) return;
    renderedTabs = signature;
    const list = $('graphTabs');
    const focus = list.contains(document.activeElement) ? document.activeElement.id : '';
    list.replaceChildren(...titles.map(([id, title], index) => {
      const tab = tabs[index];
      const wrapper = document.createElement('div'), name = document.createElement('button'), close = document.createElement('button');
      wrapper.className = 'graph-tab';
      wrapper.setAttribute('role', 'presentation');
      name.id = 'graph-tab-' + id;
      name.type = close.type = 'button';
      name.className = 'graph-tab-name';
      close.className = 'graph-tab-close';
      name.textContent = name.title = title;
      close.textContent = '×';
      close.setAttribute('aria-label', 'Close ' + title);
      close.title = 'Close graph tab';
      name.setAttribute('role', 'tab');
      name.setAttribute('aria-selected', String(id === activeTabId));
      name.setAttribute('aria-controls', 'graphWorkspace');
      name.tabIndex = id === activeTabId ? 0 : -1;
      close.tabIndex = -1;
      name.addEventListener('click', () => switchTab(tab, true));
      close.addEventListener('click', () => closeGraphTab(tab));
      name.addEventListener('keydown', event => {
        const keys = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
          Home: 0, End: tabs.length - 1 };
        if (!Object.hasOwn(keys, event.key) && event.key !== 'Delete') return;
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Delete') closeGraphTab(tab);
        else switchTab(tabs[keys[event.key]], true);
      });
      wrapper.append(name, close);
      return wrapper;
    }));
    $('graphWorkspace').setAttribute('aria-labelledby', 'graph-tab-' + activeTabId);
    hide('reopenGraphButton', !closedTabs.length);
    if (focus) $(focus)?.focus({ preventScroll: true });
  }

  function installGraph(incoming, savedState) {
    driveFile = savedState?.drive || freshDriveFile();
    driveInfo = driveFile.owner && !driveClient?.active() ? 'Reconnect Drive to sync' :
      driveFile.conflict ? 'Drive save paused' : driveFile.ref.version ? 'Saved to Drive' : '';
    renderSaveState();
    graph = { ...incoming, settings: { ...defaults, ...incoming.settings }, assets: incoming.assets || {} };
    lastVisualAssets = [];
    imageQueryNodeId = null;
    for (const [key, maximum] of [['nodeGap', 1000], ['levelGap', 2000], ['baseFontSize', 32], ['gridSize', 1000]]) {
      const value = Number(graph.settings[key]);
      if (!Number.isFinite(value) || value <= 0 || value > maximum) graph.settings[key] = defaults[key];
    }
    collapsed = new Set(savedState?.collapsed || []);
    outlineFolded = new Set(savedState?.outlineFolded || []);
    past = savedState?.past || [];
    future = savedState?.future || [];
    preDrag = null;
    tree = layout.hierarchy(graph);
    if (!savedState?.outlineFolded && graph.nodes.length > 300) {
      for (const id of tree.order) if (tree.depth.get(id) >= 1 && tree.children.has(id)) outlineFolded.add(id);
    }
    selection = savedState?.selection ? { ...savedState.selection } : { id: tree.roots[0] || null, kind: 'node' };
    boxedNodes = new Set(savedState?.boxed || []);
    $('outlineSearch').value = savedState?.query || '';
    refresh(graph.viewport || { x: 0, y: 0, zoom: 1 });
    canvas.prepareRoutes(rootedLayout.savedSpacing(graph, canvas.fontSizes));
    renderSaveState();
    if (!graph.viewport && graph.nodes.length) canvas.fit();
    setTool('select');
  }

  function newGraph() {
    importToken++;
    openTab(blankGraph(), {}, false);
    $('graph-tab-' + activeTabId)?.focus({ preventScroll: true });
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
      if (incoming.extras?.source === 'excalidraw' && !incoming.format && !incoming.edges.some(edge => edge.layoutPath)) {
        const prepared = prepareLayout(incoming, null);
        Object.assign(incoming, prepared.graph);
        window.LGFCanvas.moveNodes(incoming, prepared.deltas, { carryLooseEnds: true });
      }
      openTab(incoming);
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
    if (driveFile.pack?.pending) { status('Wait for the Drive images before attaching a folder.'); return; }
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
      const node = addNode(null, null, {
        kind: 'image', label: file.name.replace(/\.[^.]+$/, ''), assetId,
        w: image.naturalWidth * ratio, h: image.naturalHeight * ratio,
      }, { dataURL, mimeType: file.type, reference: file.name });
      if (!node) return;
      canvas.focus(node.id);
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

  async function exportGraph() {
    if (driveFile.pack?.pending) { status('Finish loading the Drive images before exporting.'); return; }
    finishInlineEdit();
    finishEditing();
    if (canvas.routeReady) {
      const target = graph;
      status('Checking connections before export…');
      await canvas.routeReady;
      if (graph !== target || driveFile.pack?.pending) return;
    }
    const name = graph.title.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '') || 'graph';
    if (preDrag) { status('Release the pointer before exporting.'); return; }
    canvas.ensureGeometry();
    const { conflicts, routes } = canvas.checkedGeometry;
    const documentGraph = { ...graph, viewport: canvas.getViewport() };
    if (!conflicts.length) {
      documentGraph.edges = routes.map(({ edge, pieces }) => ({ ...edge,
        bezierPath: pieces.map(piece => piece.map(({ x, y }) => [x, y])) }));
    }
    const images = Object.values(documentGraph.assets).filter(asset => /^data:image\//i.test(asset?.dataURL || '')).length;
    try {
      if (images) {
        status('Packaging images…');
        const archive = await bundles.createBundle(documentGraph);
        download(archive, `${name}.lgf.zip`, 'application/zip');
        status(`Exported ${name}.lgf.zip with ${images} ${images === 1 ? 'image' : 'images'}.`);
      } else {
        download(format.serializeGraph(documentGraph), `${name}.lgf`, 'application/json');
        status(`Exported ${name}.lgf`);
      }
      if (conflicts.length) status('Exported the source graph without verified paths. Try Auto format to resolve overlaps.');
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
      if (id === 'graphTitle') renderGraphTabs();
      if (id === 'nodeBody') $('splitButton').disabled = !findBulletBlock(target.body || target.label || '');
      canvas.draw();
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
    finishChange(before, undefined, after?.(target));
  }

  function growLabel(node) {
    if (node.kind === 'text') {
      const base = window.LGFText.baseSize(graph);
      radial.resize(node, window.LGFText.preferredBox(node, canvas.fontSizes.get(node.id) || base, base));
    } else {
      if (node.source) return;
      const size = makeNode(node.label, node.color);
      if (size.w <= node.w && size.h <= node.h) return;
      radial.resize(node, { w: Math.max(node.w, size.w), h: Math.max(node.h, size.h) });
    }
    const retry = radial.refit(graph, node, canvas.checkedGeometry?.routes);
    if (graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, [node.id]));
    return retry;
  }

  function spacingValue(id) {
    const input = $(id);
    return Math.max(Number(input.min), Math.min(Number(input.max), Number(input.value) || defaults[id]));
  }

  function duplicateNode(node) {
    const copy = { ...clone(node), id: uid(), x: node.x + 32, y: node.y + node.h + 32 };
    delete copy.spoke;
    delete copy.handPlaced;
    delete copy.autoChild;
    const added = change(() => {
      graph.nodes.push(copy);
      if (graph.settings.autoSpace) canvas.moveNodes(layout.repairSpacing(graph, [copy.id]));
      selection = { id: copy.id, kind: 'node' };
    }, 'Node duplicated');
    if (!added) return;
    canvas.focus(copy.id);
    editNode(copy.id);
  }

  for (const [panel, button] of [['outlinePanel', 'toggleOutline'], ['propertiesPanel', 'toggleProperties']]) {
    listen(button, 'click', () => showPanel(panel, button, $(panel).hidden));
    if (window.innerWidth <= 850) showPanel(panel, button, false);
  }

  listen('addGraphTab', 'click', newGraph);
  listen('reopenGraphButton', 'click', reopenGraphTab);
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

  listen('exportButton', 'click', exportGraph);
  listen('driveButton', 'click', openDriveDialog);
  listen('driveDialog', 'close', () => { if (!$('driveDialog').open) cancelDriveOpen(); });
  listen('driveMedia', 'click', () => {
    if (driveClient?.active() && driveFile.owner === driveAccount?.permissionId) void loadDriveImages();
    else openDriveDialog();
  });
  listen('driveClose', 'click', () => $('driveDialog').close());
  listen('driveConnect', 'click', connectDrive);
  listen('driveDisconnect', 'click', () => {
    cancelDriveOpen();
    for (const task of mediaLoads.values()) task.controller.abort();
    driveClient?.disconnect();
    driveClient = driveAccount = null;
    $('driveList').replaceChildren();
    driveInfo = driveFile.owner ? 'Drive disconnected' : '';
    renderSaveState();
    renderDriveAccess();
    driveMessage();
    void drive.loadGoogle().catch(error => driveMessage(error.message));
  });
  listen('driveSave', 'click', () => {
    finishInlineEdit();
    finishEditing();
    queueDriveSave(true);
    void driveQueue.flush(driveFile);
  });
  listen('driveCopy', 'click', () => {
    if (!driveFile.conflict) return;
    preserveDriveDraft();
    driveFile = freshDriveFile();
    driveMessage();
    renderDriveAccess();
    queueDriveSave(true);
    void driveQueue.flush(driveFile);
  });
  listen('spacingButton', 'click', () => menu('spacingMenu', 'spacingButton'));
  listen('applySpacingButton', 'click', () => {
    applyLayout({ nodeGap: spacingValue('nodeGap'), levelGap: spacingValue('levelGap'), baseFontSize: spacingValue('baseFontSize') });
    menu('spacingMenu', 'spacingButton', false);
  });
  listen('repairButton', 'click', () => {
    const scope = boxedNodes.size ? boxedNodes : null;
    const deltas = scope ? layout.formatNodes(graph, scope) : layout.repairSpacing(graph);
    if (deltas.size) {
      change(() => canvas.moveNodes(deltas), `Repositioned ${deltas.size.toLocaleString()} ${deltas.size === 1 ? 'node' : 'nodes'}`, scope);
    } else {
      canvas.ensureGeometry();
      if (!tryStraighten(scope)) status(canvas.checkedGeometry.conflicts.length ? 'Some paths are blocked. Try Auto format.' : 'No crowded nodes found');
    }
    menu('spacingMenu', 'spacingButton', false);
  });
  listen('snapToggle', 'change', event => change(() => { graph.settings.snap = event.target.checked; }));
  listen('autoSpaceToggle', 'change', event => change(() => { graph.settings.autoSpace = event.target.checked; }));

  for (const button of document.querySelectorAll('[data-tool]')) button.addEventListener('click', () => setTool(button.dataset.tool));
  listen('hoverChildButton', 'pointerleave', event => {
    if (event.relatedTarget !== $('graphCanvas')) canvas.clearNodeHover();
  });
  listen('hoverChildButton', 'click', () => {
    const parent = tree.nodes.get(hoveredNodeId);
    if (!parent) return;
    canvas.clearNodeHover();
    addNode(parent);
  });
  listen('addNodeButton', 'click', () => addNode());
  listen('undoButton', 'click', undo);
  listen('redoButton', 'click', redo);
  listen('layoutButton', 'click', () => applyLayout());
  listen('autoFixButton', 'click', autoFix);
  listen('generateButton', 'click', () => openGenerator());
  listen('splitButton', 'click', convertList);
  listen('outlineInput', 'input', updateGenerator);
  listen('generateConfirm', 'click', generateNodes);
  listen('generateCancel', 'click', () => $('generateDialog').close());
  listen('generateDialog', 'close', () => { generateSource = null; });
  function clearImageQuery() {
    imageQueryNodeId = null;
    renderOutline();
  }
  listen('outlineSearch', 'input', clearImageQuery);
  listen('outlineSearchMode', 'change', clearImageQuery);
  listen('clearImageQuery', 'click', () => { clearImageQuery(); $('outlineSearch').focus(); });
  listen('outlineSearch', 'keydown', event => {
    if (event.key === 'Escape' && (event.target.value || imageQueryNodeId != null)) {
      event.preventDefault();
      event.stopPropagation();
      event.target.value = '';
      clearImageQuery();
      return;
    }
    if (event.key !== 'Enter' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const action = event.key === 'Enter' ? 'click' : 'focus';
    const first = $('outlineTree').querySelector('.outline-label');
    if (first && (!searchJob || shownSearch === searchJob)) {
      first[action]();
      return;
    }
    if (searchJob) {
      searchJob.activate = action;
      clearTimeout(searchTimer);
      runSearch(searchJob);
    }
  });
  listen('outlineTree', 'keydown', event => {
    if (!event.target.matches('.search-result') || !['ArrowDown', 'ArrowUp', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') { $('outlineSearch').focus(); return; }
    const next = event.key === 'ArrowDown' ? event.target.nextElementSibling : event.target.previousElementSibling;
    if (next?.matches('button')) next.focus();
    else if (event.key === 'ArrowUp') $('outlineSearch').focus();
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
      delete edge.layoutPath;
      delete edge.manualRoute;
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
  for (const id of ['zoomOut', 'zoomReset', 'zoomIn', 'fitButton', 'minimapCanvas']) {
    listen(id, 'pointerdown', event => {
      if (inlineEdit) event.preventDefault();
    });
  }
  window.addEventListener('resize', () => {
    if (inlineEdit) placeInlineEditor(canvas.getViewport());
    if (hoveredNodeId != null) positionHoverChild();
  });
  listen('helpButton', 'click', () => $('helpDialog').showModal());
  listen('helpClose', 'click', () => $('helpDialog').close());

  document.addEventListener('pointerdown', event => {
    if (!$('spacingMenu').hidden && !$('spacingMenu').contains(event.target) && !$('spacingButton').contains(event.target)) menu('spacingMenu', 'spacingButton', false);
    for (const id of ['openOptions', 'canvasOptions']) if ($(id)?.open && !$(id).contains(event.target)) $(id).open = false;
    if (contextMenu && !contextMenu.contains(event.target)) closeContextMenu();
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      menu('spacingMenu', 'spacingButton', false);
      for (const id of ['openOptions', 'canvasOptions']) if ($(id)) $(id).open = false;
      closeContextMenu();
      setTool('select');
      if (boxedNodes.size) selectBox([]);
      return;
    }
    if ($('helpDialog')?.open || $('generateDialog')?.open || $('driveDialog')?.open) return;
    const key = event.key.toLowerCase();
    const command = event.ctrlKey || event.metaKey;
    if (command && key === 's') { event.preventDefault(); exportGraph(); return; }
    if (command && key === 'o') { event.preventDefault(); $('importInput').click(); return; }
    if (isField(event.target)) return;
    if ((key === 'enter' || key === ' ') && event.target.closest?.('button, summary, a')) return;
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
    const session = await loadSaved();
    const untouched = tabs.length === 1 && !closedTabs.length && !importToken && emptyWorkspace();
    if (session?.open?.length) {
      if (untouched) {
        tabs = session.open;
        closedTabs = session.closed || [];
        activateTab(tabs.find(tab => tab.id === session.active) || tabs[0]);
      } else {
        captureActiveTab();
        tabs = [...session.open, ...tabs];
        if (session.closed?.length) closedTabs = [...session.closed, ...closedTabs];
        renderGraphTabs();
      }
    } else if (untouched) installGraph(graph);
    saving = true;
    if (session) localInfo = 'Saved locally';
    renderSaveState();
    scheduleSave(false);
  }

  document.addEventListener('visibilitychange', () => {
    if (saving && document.visibilityState === 'hidden') {
      clearTimeout(saveTimer);
      save();
      void driveQueue.flush();
    }
  });
  window.addEventListener('online', () => driveQueue.resume());
  refresh();
  start();
})();
