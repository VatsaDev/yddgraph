(function (root) {
  'use strict';

  const api = 'https://www.googleapis.com/drive/v3';
  const uploads = 'https://www.googleapis.com/upload/drive/v3';
  const scope = 'https://www.googleapis.com/auth/drive.file';
  const marker = 'graph-v1';
  const folderName = '.yddgraph';
  const folderType = 'application/vnd.google-apps.folder';
  const fields = 'id,name,version,modifiedTime,appProperties,trashed,parents,mimeType';
  const idPattern = /^[a-z0-9_-]+\.apps\.googleusercontent\.com$/i;
  let library;
  let configuration;
  let configuredClientId = '';

  function loadConfiguration() {
    const candidate = root.YDDGRAPH_GOOGLE_CLIENT_ID;
    if (idPattern.test(candidate || '')) {
      configuredClientId = candidate;
      return Promise.resolve();
    }
    // Retain existing owner configurations while moving setup out of the UI.
    try {
      const previous = root.localStorage?.getItem('yddgraph-google-client-id');
      if (idPattern.test(previous || '')) { configuredClientId = previous; return Promise.resolve(); }
    } catch {}
    if (!configuration) configuration = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch('./google-config.json', { cache: 'no-store', credentials: 'omit', signal: controller.signal });
        if (!response.ok) throw new Error();
        const config = await response.json();
        if (!idPattern.test(config.googleClientId || '')) throw new Error();
        configuredClientId = config.googleClientId;
      } catch {
        configuration = null;
        throw new Error('Google sign-in has not been enabled for this site yet.');
      } finally { clearTimeout(timer); }
    })();
    return configuration;
  }

  async function prepare() {
    await Promise.all([loadConfiguration(), loadGoogle()]);
  }

  function loadGoogle() {
    if (root.google?.accounts?.oauth2) return Promise.resolve();
    if (!library) library = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      const timer = setTimeout(() => fail(), 15000);
      function fail() {
        clearTimeout(timer);
        script.remove();
        library = null;
        reject(new Error('Google sign-in could not load.'));
      }
      script.onload = () => {
        if (!root.google?.accounts?.oauth2) { fail(); return; }
        clearTimeout(timer);
        resolve();
      };
      script.onerror = fail;
      document.head.append(script);
    });
    return library;
  }

  function httpError(message, status, retry = false) {
    return Object.assign(new Error(message), { status, retry });
  }

  function validId(id) {
    return /^[a-z0-9_-]+$/i.test(id || '');
  }

  function connect(clientId = configuredClientId) {
    if (!idPattern.test(clientId)) return Promise.reject(new Error('Google sign-in has not been enabled for this site yet.'));
    const oauth = root.google?.accounts?.oauth2;
    if (!oauth) return Promise.reject(new Error('Google sign-in is still loading.'));
    return new Promise((resolve, reject) => {
      const popup = oauth.initTokenClient({
        client_id: clientId,
        scope,
        include_granted_scopes: false,
        callback(response) {
          if (!response.access_token || !oauth.hasGrantedAllScopes(response, scope)) {
            reject(new Error('Google Drive access was not granted.'));
            return;
          }
          resolve(createClient(response.access_token, Number(response.expires_in) || 3600));
        },
        error_callback: () => reject(new Error('The Google sign-in window was closed or blocked.')),
      });
      popup.requestAccessToken({ prompt: 'select_account' });
    });
  }

  function createClient(token, seconds, request = (...args) => fetch(...args)) {
    const expires = Date.now() + Math.max(0, seconds - 25) * 1000;
    const controller = new AbortController();
    let folder;
    const active = () => !!token && !controller.signal.aborted && Date.now() < expires;
    async function call(url, options = {}) {
      if (!active()) throw httpError('Reconnect Google Drive to finish saving.', 401);
      let response;
      try {
        response = await request(url, { ...options, redirect: 'error', signal: controller.signal,
          headers: { ...options.headers, Authorization: 'Bearer ' + token } });
      } catch (error) {
        if (controller.signal.aborted) throw httpError('Google Drive is disconnected.', 401);
        throw httpError('Google Drive is unreachable. Your changes are queued.', 0, true);
      }
      if (response.status === 401) {
        token = '';
        throw httpError('Reconnect Google Drive to finish saving.', 401);
      }
      if (!response.ok) {
        if (response.status === 404 && options.method !== 'PUT') throw httpError('This Drive file is unavailable.', 404);
        if (response.status === 409 || response.status === 412) throw httpError('The graph changed on Google Drive.', 409);
        if (response.status === 403) throw httpError('Google Drive rejected the request. Check the Drive API and account access.', 403);
        throw httpError('Google Drive returned an error (' + response.status + ').', response.status,
          response.status === 429 || response.status >= 500);
      }
      return response;
    }

    function fileURL(id) {
      if (!validId(id)) throw new Error('Invalid Drive file.');
      return api + '/files/' + encodeURIComponent(id);
    }

    async function listByTag(tag) {
      const found = [];
      let page;
      do {
        const params = new URLSearchParams({ q: "trashed = false and appProperties has { key = 'yddgraph' and value = '" + tag + "' }",
          spaces: 'drive', orderBy: 'modifiedTime desc', pageSize: '100', fields: 'nextPageToken,files(' + fields + ')' });
        if (page) params.set('pageToken', page);
        const result = await (await call(api + '/files?' + params)).json();
        found.push(...(result.files || []));
        page = result.nextPageToken;
      } while (page);
      return found;
    }

    async function folderId() {
      if (!folder) folder = (async () => {
        const found = (await listByTag('folder-v1')).filter(file => file.mimeType === folderType && validId(file.id));
        const exact = found.find(file => file.name === folderName);
        if (exact) return exact.id;
        const legacy = found.find(file => file.name === 'yddgraph');
        if (legacy) {
          await call(fileURL(legacy.id) + '?fields=id,name', {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: folderName }),
          });
          return legacy.id;
        }
        const result = await call(api + '/files?fields=id', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: folderName, mimeType: folderType,
            appProperties: { yddgraph: 'folder-v1' } }),
        });
        const id = (await result.json()).id;
        if (!validId(id)) throw new Error('Google Drive did not confirm the .yddgraph folder.');
        return id;
      })().catch(error => { folder = null; throw error; });
      return folder;
    }

    async function meta(id) {
      const reply = await call(fileURL(id) + '?fields=' + fields);
      return { file: await reply.json(), etag: reply.headers.get('ETag') };
    }

    async function download(id) {
      return (await call(fileURL(id) + '?alt=media')).blob();
    }

    function folderParams(params, file, parent) {
      if (file.parents?.includes(parent)) return;
      params.set('addParents', parent);
      if (file.parents?.length) params.set('removeParents', file.parents.join(','));
    }

    async function organize(ref, tag) {
      const parent = await folderId();
      if (ref.folder === parent) return;
      const current = await meta(ref.id);
      if (current.file.appProperties?.yddgraph !== tag || current.file.trashed) {
        throw httpError('The graph image archive changed on Google Drive.', 409);
      }
      const params = new URLSearchParams({ fields });
      folderParams(params, current.file, parent);
      if (params.has('addParents')) {
        const saved = await (await call(fileURL(ref.id) + '?' + params, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...(current.etag ? { 'If-Match': current.etag } : {}) },
          body: '{}',
        })).json();
        ref.version = saved.version;
      }
      ref.folder = parent;
    }

    async function write(ref, body, attributes) {
      if (!ref.id) {
        const generated = await (await call(api + '/files/generateIds?count=1&space=drive&type=files')).json();
        if (!validId(generated.ids?.[0])) throw new Error('Google Drive did not provide a file ID.');
        ref.id = generated.ids[0];
      }
      const current = await meta(ref.id).catch(error => {
        if (error.status === 404) return null;
        throw error;
      });
      if (ref.version && (!current || current.file.trashed) ||
          current && (current.file.trashed ||
            current.file.version !== ref.version && (!ref.writeKey || current.file.appProperties?.writeKey !== ref.writeKey))) {
        throw httpError('The graph changed or moved on Google Drive.', 409);
      }
      const writeKey = ref.writeKey = crypto.randomUUID();
      const payload = { ...attributes, mimeType: body.type,
        appProperties: { ...attributes.appProperties, writeKey } };
      const parent = await folderId();
      const params = new URLSearchParams({ uploadType: 'resumable', fields });
      if (!current) {
        payload.id = ref.id;
        payload.parents = [parent];
      } else folderParams(params, current.file, parent);
      const initiation = await call(uploads + '/files' + (current ? '/' + encodeURIComponent(ref.id) : '') +
        '?' + params, {
        method: current ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': body.type,
          'X-Upload-Content-Length': String(body.size), ...(current?.etag ? { 'If-Match': current.etag } : {}) },
        body: JSON.stringify(payload),
      });
      const raw = initiation.headers.get('Location');
      const session = raw && new URL(raw);
      if (!session || session.protocol !== 'https:' || !/^([a-z0-9-]+\.)*googleapis\.com$/i.test(session.hostname) ||
          !session.pathname.startsWith('/upload/drive/v3/files')) throw new Error('Google Drive did not provide an upload session.');
      const saved = await (await call(session.href, { method: 'PUT', headers: { 'Content-Type': body.type }, body })).json();
      if (saved.id !== ref.id || !saved.version) throw new Error('Google Drive did not confirm the saved graph.');
      ref.version = saved.version;
      ref.folder = parent;
      return saved;
    }

    const identity = () => call(api + '/about?fields=user(permissionId,displayName)').then(response => response.json()).then(data => data.user);
    return Object.freeze({ active, identity, list: () => listByTag(marker), meta, download, write, organize,
      disconnect() { token = ''; controller.abort(); } });
  }

  function createQueue({ write, status, available, delay = 5000, clock = root }) {
    const entries = new Map();
    let timer, running;
    function arm(wait = delay) {
      if (!timer && !running && entries.size && available()) {
        timer = clock.setTimeout(() => { timer = null; void flush(); }, wait);
      }
    }
    function enqueue(key, snapshot) {
      entries.set(key, { snapshot });
      arm();
    }
    function freeze(key, snapshot) {
      if (entries.has(key)) entries.get(key).snapshot = () => snapshot;
    }
    function flush(preferred) {
      if (running) return running;
      if (!available() || !entries.size) return Promise.resolve();
      clock.clearTimeout(timer);
      timer = null;
      const key = entries.has(preferred) ? preferred : entries.keys().next().value;
      const entry = entries.get(key);
      let retry = delay;
      running = Promise.resolve().then(async () => {
        status(key, 'syncing');
        await write(key, entry.snapshot());
        if (entries.get(key) === entry) entries.delete(key);
        status(key, entries.has(key) ? 'queued' : 'saved');
      }).catch(error => {
        if (error.retry) retry = 15000;
        else if (error.status === 401) retry = null;
        else {
          // A conflict or write failure on one graph should leave other tabs able to sync.
          if (entries.get(key) === entry || error.status === 409) entries.delete(key);
          retry = delay;
        }
        status(key, 'error', error);
      }).finally(() => {
        running = null;
        if (retry !== null) arm(retry);
      });
      return running;
    }
    return Object.freeze({ enqueue, freeze, resume: arm, flush, has: key => entries.has(key), discard: key => entries.delete(key) });
  }

  root.LGFDrive = Object.freeze({ loadGoogle, prepare, connect, createClient, createQueue, marker });
}(typeof window === 'undefined' ? globalThis : window));
