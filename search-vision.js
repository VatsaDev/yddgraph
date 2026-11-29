(() => {
  'use strict';

  const host = globalThis;
  const inWorker = typeof WorkerGlobalScope !== 'undefined' && host instanceof WorkerGlobalScope;
  const entry = inWorker ? host.location.href : host.document?.currentScript?.src;
  const WIDTH = 224;
  const DIM = 512;
  const PIXELS = WIDTH * WIDTH;
  const MEAN = [0.48145466, 0.4578275, 0.40821073];
  const STD = [0.26862954, 0.26130258, 0.27577711];
  const MAX_IMAGES_PER_BATCH = 4;
  const CACHE_LIMIT = 4096;
  const PROCESSOR_REVISION = 'rgb224-cover-white-1';
  const MODEL_SCHEMA = 'yddgraph-vision-model-1';
  const ADAPTER_SCHEMA = 'yddgraph-vision-adapter-1';
  const cancellation = () => new DOMException('Visual search cancelled.', 'AbortError');
  const pause = () => new Promise(resolve => setTimeout(resolve, 0));

  function check(signal) {
    if (signal?.aborted) throw cancellation();
  }

  function backendName({ image, text }) {
    if (image && text && image !== text) return 'hybrid';
    return image || text || 'initializing';
  }

  function settings(options) {
    const backend = options.backend || 'auto';
    if (!['auto', 'webgpu', 'wasm'].includes(backend)) throw new Error('Unknown visual search backend.');
    if (!entry || !/^https?:/.test(entry)) throw new Error('Open yddgraph over HTTPS or a local HTTP server to load visual search.');
    if (!host.crypto?.subtle) throw new Error('Visual search needs HTTPS or a loopback address to cache image fingerprints.');
    return {
      backend, persistentCache: options.persistentCache !== false,
      cacheNamespace: String(options.cacheNamespace || 'default'), worker: options.worker !== false,
      useAdapter: options.useAdapter !== false,
    };
  }

  async function readJSON(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not load ${new URL(url).pathname.split('/').at(-1)} (${response.status}).`);
    return response.json();
  }

  function unit(vector) {
    let squares = 0;
    for (const value of vector) squares += value * value;
    if (!Number.isFinite(squares) || squares <= 0) throw new Error('The visual encoder returned an invalid embedding.');
    const inverse = 1 / Math.sqrt(squares);
    for (let i = 0; i < vector.length; i++) vector[i] *= inverse;
    return vector;
  }

  function adapterBranch(record, rank) {
    if (!record) return null;
    const read = key => {
      const values = record[key];
      if (!Array.isArray(values) || values.length !== DIM * rank || !values.every(Number.isFinite)) {
        throw new Error('Invalid visual adapter matrix.');
      }
      const floats = Float32Array.from(values);
      if (!floats.every(Number.isFinite)) throw new Error('Invalid visual adapter matrix.');
      return floats;
    };
    return { rank, down: read('down'), up: read('up') };
  }

  function loadAdapter(record, manifest) {
    const { rank, scoring } = record;
    if (record.schema !== ADAPTER_SCHEMA || record.dimensions !== DIM || !Number.isInteger(rank) || rank < 1 || rank > DIM) {
      throw new Error('Unsupported visual adapter format.');
    }
    if (record.fingerprint) {
      const expected = { vision: manifest.image.sha256, text: manifest.text.sha256,
        tokenizer: manifest.tokenizerSha256, preprocessor: manifest.preprocessorSha256 };
      if (Object.entries(expected).some(([key, value]) => record.fingerprint[key] !== value)) {
        throw new Error('The bundled visual adapter was trained with different model files.');
      }
    }
    if (scoring !== undefined && (!scoring ||
      !Number.isFinite(scoring.weight) || scoring.weight < 0 || scoring.weight > 1 ||
      !Number.isFinite(scoring.maxDelta) || scoring.maxDelta <= 0 || scoring.maxDelta > 1)) {
      throw new Error('Invalid visual adapter scoring settings.');
    }
    return { image: adapterBranch(record.image, rank), text: adapterBranch(record.text, rank),
      scoring: scoring && { weight: scoring.weight, maxDelta: scoring.maxDelta } };
  }

  function adapt(vector, branch) {
    if (!branch) return vector;
    const { rank, down, up } = branch;
    const hidden = new Float32Array(rank);
    for (let row = 0; row < rank; row++) {
      let activation = 0;
      for (let col = 0; col < DIM; col++) activation += down[row * DIM + col] * vector[col];
      hidden[row] = Math.tanh(activation);
    }
    const result = vector.slice();
    for (let row = 0; row < DIM; row++) {
      let delta = 0;
      for (let col = 0; col < rank; col++) delta += up[row * rank + col] * hidden[col];
      result[row] += delta;
    }
    return unit(result);
  }

  function dot(left, right) {
    let score = 0;
    for (let i = 0; i < DIM; i++) score += left[i] * right[i];
    return Math.max(-1, Math.min(1, score));
  }

  async function localBlob(source, signal) {
    if (source instanceof Blob && source.type.startsWith('image/')) return source;
    if (typeof source !== 'string' || !/^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/i.test(source)) {
      throw new Error('Visual search requires a local image attachment.');
    }
    return (await fetch(source, { signal })).blob();
  }

  async function digest(blob) {
    const hash = await host.crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function makeCanvas() {
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(WIDTH, WIDTH);
    const canvas = host.document?.createElement('canvas');
    if (!canvas) throw new Error('Image decoding is unavailable in this worker.');
    canvas.width = canvas.height = WIDTH;
    return canvas;
  }

  async function decode(blob) {
    if (typeof createImageBitmap === 'function') {
      try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
      catch (error) { if (!host.document) throw error; }
    }
    if (!host.document) throw new Error('Image decoding is unavailable in this worker.');
    const src = URL.createObjectURL(blob);
    const picture = new Image();
    try {
      picture.src = src;
      await picture.decode();
      return picture;
    } finally { URL.revokeObjectURL(src); }
  }

  async function pixels(blob, signal) {
    const picture = await decode(blob);
    try {
      check(signal);
      const width = picture.width, height = picture.height;
      if (!width || !height) throw new Error('Empty image attachment.');
      const shortest = Math.min(width, height);
      const scaledWidth = Math.floor(width * WIDTH / shortest);
      const scaledHeight = Math.floor(height * WIDTH / shortest);
      const canvas = makeCanvas();
      const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
      if (!ctx) throw new Error('Image pixels are unavailable in this browser.');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, WIDTH, WIDTH);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(picture, -Math.floor((scaledWidth - WIDTH) / 2), -Math.floor((scaledHeight - WIDTH) / 2), scaledWidth, scaledHeight);
      const rgba = ctx.getImageData(0, 0, WIDTH, WIDTH).data;
      const rgb = new Float32Array(3 * PIXELS);
      for (let channel = 0; channel < 3; channel++) {
        for (let i = 0; i < PIXELS; i++) rgb[channel * PIXELS + i] = (rgba[i * 4 + channel] / 255 - MEAN[channel]) / STD[channel];
      }
      return rgb;
    } finally { picture.close?.(); }
  }

  function keep(map, key, value, limit) {
    map.delete(key);
    map.set(key, value);
    if (map.size > limit) map.delete(map.keys().next().value);
  }

  function embeddingStore(enabled) {
    let open;
    function database() {
      if (!enabled || !host.indexedDB) return Promise.resolve(null);
      open ??= new Promise(resolve => {
        try {
          const request = indexedDB.open('yddgraph-visual-embeddings', 1);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore('images');
            store.createIndex('created', 'created');
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = request.onblocked = () => resolve(null);
        } catch { resolve(null); }
      });
      return open;
    }
    return {
      async get(key) {
        const db = await database();
        if (!db) return null;
        return new Promise(resolve => {
          try {
            const request = db.transaction('images').objectStore('images').get(key);
            request.onsuccess = () => {
              const vector = request.result?.vector;
              resolve(vector instanceof Float32Array && vector.length === DIM ? vector : null);
            };
            request.onerror = () => resolve(null);
          } catch { resolve(null); }
        });
      },
      async put(entries) {
        const db = await database();
        if (!db || !entries.length) return;
        try {
          const transaction = db.transaction('images', 'readwrite');
          const settled = new Promise(resolve => { transaction.oncomplete = transaction.onabort = transaction.onerror = resolve; });
          const store = transaction.objectStore('images');
          const created = Date.now();
          for (const [key, vector] of entries) store.put({ vector, created }, key);
          const count = store.count();
          count.onsuccess = () => {
            let excess = count.result - CACHE_LIMIT;
            if (excess <= 0) return;
            const oldest = store.index('created').openCursor();
            oldest.onsuccess = () => {
              const cursor = oldest.result;
              if (!cursor || excess-- <= 0) return;
              cursor.delete();
              cursor.continue();
            };
          };
          await settled;
        } catch { /* Storage restrictions leave the in-memory cache usable. */ }
      },
      close() { void open?.then(db => db?.close()); },
    };
  }

  async function loadRuntime(options) {
    const base = new URL('vision/', entry);
    const asset = (file, revision) => {
      const url = new URL(file, base);
      if (typeof file !== 'string' || url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
        throw new Error('Visual model files must be bundled with yddgraph.');
      }
      if (revision) url.searchParams.set('v', revision);
      return url.href;
    };
    const loaderRevision = new URL(entry).searchParams.get('v');
    const manifest = await readJSON(asset('manifest.json', loaderRevision));
    if (manifest.schema !== MODEL_SCHEMA || manifest.dimensions !== DIM || manifest.imageSize !== WIDTH ||
      !/^[a-f\d]{64}$/i.test(manifest.image?.sha256 || '') || !/^[a-f\d]{64}$/i.test(manifest.text?.sha256 || '')) {
      throw new Error('Unsupported visual model manifest.');
    }
    const [ort, tokens, tokenizerData, tokenizerConfig] = await Promise.all([
      import(asset('vendor/ort.webgpu.min.mjs')), import(asset('vendor/tokenizers.min.mjs')),
      readJSON(asset('tokenizer.json', manifest.tokenizerSha256)), readJSON(asset('tokenizer_config.json', loaderRevision)),
    ]);
    ort.env.wasm.wasmPaths = asset('vendor/');
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.logLevel = 'error';
    const tokenizer = new tokens.Tokenizer(tokenizerData, tokenizerConfig);
    const backends = { image: null, text: null };
    const sessions = { image: null, text: null };
    const paths = { image: asset(manifest.image.file, manifest.image.sha256), text: asset(manifest.text.file, manifest.text.sha256) };
    const modelInfo = {
      revision: manifest.revision, dimensions: DIM, processor: PROCESSOR_REVISION,
      image: manifest.image, text: manifest.text, adapter: false, runtime: ort.env.versions.web,
    };
    let adapter;

    async function getAdapter(signal) {
      if (!options.useAdapter || !manifest.adapter) return null;
      if (adapter !== undefined) return adapter;
      const response = await fetch(asset(manifest.adapter, manifest.adapterSha256 || loaderRevision), { signal });
      if (response.status === 404) {
        adapter = null;
        return adapter;
      }
      if (!response.ok) throw new Error('Could not load the bundled visual adapter.');
      const record = await response.json();
      check(signal);
      adapter = loadAdapter(record, manifest);
      modelInfo.adapter = Boolean(adapter.image || adapter.text);
      return adapter;
    }

    async function start(tower, backend) {
      const session = await ort.InferenceSession.create(paths[tower], { executionProviders: [backend], logSeverityLevel: 3 });
      sessions[tower] = session;
      backends[tower] = backend;
      return session;
    }

    async function run(tower, feeds, signal) {
      try {
        check(signal);
        if (!sessions[tower]) {
          const preferGPU = tower === 'image' && manifest.image.quantization === 'q4' && options.backend !== 'wasm' && Boolean(host.navigator?.gpu);
          if (tower === 'image' && options.backend === 'webgpu' && !preferGPU) throw new Error('WebGPU is unavailable for the image encoder.');
          try { await start(tower, preferGPU ? 'webgpu' : 'wasm'); }
          catch (error) {
            check(signal);
            if (!preferGPU || options.backend === 'webgpu') throw error;
            await start(tower, 'wasm');
          }
        }
        check(signal);
        try { return await sessions[tower].run(feeds); }
        catch (error) {
          check(signal);
          if (backends[tower] !== 'webgpu' || options.backend === 'webgpu') throw error;
          await sessions[tower].release().catch(() => {});
          sessions[tower] = null;
          await start(tower, 'wasm');
          check(signal);
          return await sessions[tower].run(feeds);
        }
      } finally {
        for (const input of Object.values(feeds)) input.dispose?.();
      }
    }

    function take(output, name, count) {
      try {
        const data = output[name]?.data;
        if (!data || data.length !== count * DIM) throw new Error('Unexpected visual embedding shape.');
        return Array.from({ length: count }, (_, i) => unit(Float32Array.from(data.subarray(i * DIM, (i + 1) * DIM))));
      } finally { for (const tensor of Object.values(output)) tensor.dispose?.(); }
    }

    return {
      backends, getAdapter, modelInfo,
      keyPrefix: `${options.cacheNamespace}/${manifest.image.sha256}/${PROCESSOR_REVISION}/`,
      async images(batch, signal) {
        const input = new Float32Array(batch.length * 3 * PIXELS);
        batch.forEach((row, i) => input.set(row, i * 3 * PIXELS));
        const outputs = await run('image', { pixel_values: new ort.Tensor('float32', input, [batch.length, 3, WIDTH, WIDTH]) }, signal);
        return take(outputs, 'image_embeds', batch.length);
      },
      async text(value, signal) {
        const { ids } = tokenizer.encode(value, { add_special_tokens: true });
        const truncated = ids.length <= 77 ? ids : [...ids.slice(0, 76), 49407];
        const shape = [1, truncated.length];
        const input = {
          input_ids: new ort.Tensor('int64', BigInt64Array.from(truncated, BigInt), shape),
          attention_mask: new ort.Tensor('int64', new BigInt64Array(truncated.length).fill(1n), shape),
        };
        const outputs = await run('text', input, signal);
        return take(outputs, 'text_embeds', 1)[0];
      },
      async release() { await Promise.allSettled(Object.values(sessions).filter(Boolean).map(session => session.release())); },
    };
  }

  function localEngine(options) {
    const embeddings = new Map();
    const queries = new Map();
    const adjustedQueries = new WeakMap();
    const adjustedImages = new WeakMap();
    const knownAssets = new WeakMap();
    const store = embeddingStore(options.persistentCache);
    let active, loading, runtime, preparedCatalog;
    let failedBlobs = new WeakMap();
    let disposed = false;

    function status() { return runtime?.backends || { image: null, text: null }; }

    function initialize() {
      loading ??= loadRuntime(options).then(value => { runtime = value; return value; }).catch(error => { loading = null; throw error; });
      return loading;
    }

    async function identify(source, memo, signal, keyPrefix) {
      const earlier = memo.get(source);
      if (earlier) return earlier;
      const task = (async () => {
        const blob = await localBlob(source, signal);
        return { key: keyPrefix + await digest(blob), blob };
      })();
      memo.set(source, task);
      return task;
    }

    async function indexChunk(batch, memo, seen, counters, signal, keyPrefix, retained) {
      const prepared = await Promise.all(batch.map(async item => {
        try {
          check(signal);
          if (item?.id == null) return null;
          const reused = retained?.get(item.dataURL);
          const known = knownAssets.get(item);
          const identity = reused || (known?.source === item.dataURL ? known : await identify(item.dataURL, memo, signal, keyPrefix));
          knownAssets.set(item, { key: identity.key, source: item.dataURL });
          return { item, id: item.id, source: item.dataURL, key: identity.key,
            vector: reused?.vector, blob: identity.blob || failedBlobs.get(item) };
        } catch {
          check(signal);
          return null;
        }
      }));
      check(signal);
      const groups = new Map();
      for (const row of prepared) {
        if (!row) continue;
        if (!groups.has(row.key)) groups.set(row.key, []);
        groups.get(row.key).push(row);
      }
      const misses = [];
      const indexed = [];
      await Promise.all([...groups].map(async ([key, rows]) => {
        const stored = embeddings.get(key) || rows.find(row => row.vector)?.vector;
        const vector = stored || await store.get(key);
        if (vector) {
          if (seen.has(key)) counters.duplicateHits += rows.length;
          else {
            counters[stored ? 'memoryHits' : 'persistedHits']++;
            counters.duplicateHits += rows.length - 1;
          }
          seen.add(key);
          keep(embeddings, key, vector, CACHE_LIMIT);
          for (const { id, item, source } of rows) indexed.push({ id, item, source, key, vector });
          return;
        }
        const first = rows[0];
        let blob;
        try {
          blob = first.blob || await localBlob(first.source, signal);
          misses.push({ key, rows, pixels: await pixels(blob, signal) });
          failedBlobs.delete(first.item);
        } catch {
          check(signal);
          if (blob) failedBlobs.set(first.item, blob);
        }
      }));
      check(signal);
      if (!misses.length) return indexed;
      const vectors = await runtime.images(misses.map(item => item.pixels), signal);
      check(signal);
      const writes = [];
      misses.forEach(({ key, rows }, i) => {
        const vector = vectors[i];
        counters.encoded++;
        counters.duplicateHits += rows.length - 1;
        seen.add(key);
        keep(embeddings, key, vector, CACHE_LIMIT);
        writes.push([key, vector]);
        for (const { id, item, source } of rows) indexed.push({ id, item, source, key, vector });
      });
      await store.put(writes);
      return indexed;
    }

    async function queryFeature(query, catalog, signal, keyPrefix) {
      if (typeof query === 'string') {
        const source = query.trim();
        const cached = queries.get(source);
        if (cached) return { raw: cached, cached: true };
        const raw = await runtime.text(source, signal);
        keep(queries, source, raw, 32);
        return { raw, cached: false };
      }
      const prepared = catalog.bySource.get(query.image);
      if (prepared) return { raw: prepared.vector, cached: true };
      const { key, blob } = await identify(query.image, new Map(), signal, keyPrefix);
      let vector = embeddings.get(key) || await store.get(key);
      const cached = Boolean(vector);
      if (!vector) {
        [vector] = await runtime.images([await pixels(blob, signal)], signal);
        check(signal);
        await store.put([[key, vector]]);
      }
      keep(embeddings, key, vector, CACHE_LIMIT);
      return { raw: vector, cached };
    }

    function adjustedFeature(raw, branch, cache) {
      if (!branch) return raw;
      let vector = cache.get(raw);
      if (!vector) {
        vector = adapt(raw, branch);
        cache.set(raw, vector);
      }
      return vector;
    }

    function documentScorer(rawQuery, adapter, imageQuery) {
      const scoring = adapter?.scoring;
      if (!adapter || scoring && (imageQuery || scoring.weight === 0)) return raw => dot(rawQuery, raw);
      const adjustedQuery = imageQuery
        ? adjustedFeature(rawQuery, adapter.image, adjustedImages)
        : adjustedFeature(rawQuery, adapter.text, adjustedQueries);
      const adjustedScore = raw => dot(adjustedQuery, adjustedFeature(raw, adapter.image, adjustedImages));
      if (!scoring) return adjustedScore;
      return raw => {
        const rawScore = dot(rawQuery, raw);
        const delta = scoring.weight * (adjustedScore(raw) - rawScore);
        return rawScore + Math.max(-scoring.maxDelta, Math.min(scoring.maxDelta, delta));
      };
    }

    async function prepare(assets, update, cache, signal, keyPrefix, retained) {
      const previous = preparedCatalog;
      if (previous) {
        cache.memoryHits = previous.keys.size;
        cache.duplicateHits = previous.records.length - previous.keys.size;
        if (!previous.retries.length) {
          update('indexing', assets.length, assets.length);
          return previous;
        }
      }
      const memo = new Map();
      const records = previous?.records.slice() || [];
      const seen = new Set(previous?.keys);
      const attempts = previous?.retries || assets;
      const locations = previous?.locations || new Map(assets.map((item, i) => [item?.id, i]));
      const total = assets.length;
      let yieldAfter = performance.now() + 8;
      let updateAfter = performance.now() + 60;
      for (let start = 0; start < attempts.length; start += MAX_IMAGES_PER_BATCH) {
        check(signal);
        const batch = attempts.slice(start, start + MAX_IMAGES_PER_BATCH);
        records.push(...await indexChunk(batch, memo, seen, cache, signal, keyPrefix, retained));
        // Hash deduplication remains available through the digest cache without retaining image blobs.
        for (const item of batch) memo.delete(item?.dataURL);
        const now = performance.now();
        const completed = total - attempts.length + start + batch.length;
        if (completed === total || now >= updateAfter) {
          update('indexing', completed, total);
          updateAfter = now + 60;
        }
        if (now >= yieldAfter) {
          await pause();
          yieldAfter = performance.now() + 8;
        }
      }
      check(signal);
      if (previous && records.length === previous.records.length) return previous;
      const successes = new Set(records.map(record => record.item));
      preparedCatalog = { assets, records, locations, keys: seen,
        retries: attempts.filter(item => !successes.has(item)),
        bySource: new Map(records.map(record => [record.source, record])),
      };
      return preparedCatalog;
    }

    async function calculate(query, assets, options, signal) {
      let retained;
      if (preparedCatalog?.assets !== assets) {
        retained = preparedCatalog?.bySource;
        preparedCatalog = null;
        failedBlobs = new WeakMap();
      }
      const cache = { encoded: 0, persistedHits: 0, memoryHits: 0, duplicateHits: 0, queryCached: false };
      const update = (phase, completed, total) => options.onProgress?.({ phase, completed, total, backend: backendName(status()) });
      const total = assets.length;
      if (!total || typeof query === 'string' && !query.trim()) return { results: [], indexed: 0, total, failed: 0, cache };
      update('loading', 0, total);
      const { keyPrefix } = await initialize();
      check(signal);
      const adapter = options.ranking === 'base' ? null : await runtime.getAdapter(signal);
      check(signal);
      update('indexing', 0, total);
      const catalog = await prepare(assets, update, cache, signal, keyPrefix, retained);
      const { records, locations } = catalog;
      const indexed = records.length;
      if (!indexed) return { results: [], indexed, total, failed: total - indexed, cache };
      update('ranking', indexed, total);
      const feature = await queryFeature(query, catalog, signal, keyPrefix);
      cache.queryCached = feature.cached;
      check(signal);
      const score = documentScorer(feature.raw, adapter, typeof query !== 'string');
      const candidates = records.filter(record => record.id !== query?.excludeId)
        .map(({ id, vector }) => ({ id, score: score(vector) }));
      candidates.sort((a, b) => b.score - a.score || locations.get(a.id) - locations.get(b.id));
      const limit = Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : candidates.length;
      return { results: candidates.slice(0, limit), indexed, total, failed: total - indexed, cache };
    }

    return {
      get backends() { return { ...status() }; },
      get backend() { return backendName(status()); },
      get modelInfo() { return runtime?.modelInfo || null; },
      search(query, assets, options = {}) {
        if (disposed) return Promise.reject(new Error('Visual search is closed.'));
        if (options.signal?.aborted) return Promise.reject(cancellation());
        if (typeof query !== 'string' && !query?.image) return Promise.reject(new Error('Enter a query or choose an image.'));
        if (!Array.isArray(assets)) return Promise.reject(new Error('Expected a list of local image attachments.'));
        if (options.ranking !== undefined && options.ranking !== 'base' && options.ranking !== 'categories') {
          return Promise.reject(new Error('Unknown visual search ranking mode.'));
        }
        const previous = active;
        previous?.controller.abort();
        const controller = new AbortController();
        const abort = () => controller.abort();
        options.signal?.addEventListener('abort', abort, { once: true });
        const request = { controller };
        active = request;
        request.promise = Promise.resolve(previous?.promise).catch(() => {}).then(() => {
          check(controller.signal);
          return calculate(query, assets, options, controller.signal);
        }).finally(() => {
          options.signal?.removeEventListener('abort', abort);
          if (active === request) active = null;
        });
        return request.promise;
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        preparedCatalog = null;
        failedBlobs = new WeakMap();
        active?.controller.abort();
        void Promise.resolve(active?.promise).catch(() => {}).then(async () => {
          embeddings.clear(); queries.clear(); store.close();
          const loaded = await loading?.catch(() => null);
          await loaded?.release();
        });
      },
    };
  }

  async function workerEngine(options) {
    const worker = new Worker(entry, { name: 'yddgraph-visual-search' });
    const requests = new Map();
    let id = 0;
    let catalog;
    let backends = { image: null, text: null };
    let modelInfo = null;
    let failure;

    function close(error) {
      failure = error;
      catalog = null;
      worker.terminate();
      for (const request of requests.values()) request.reject(error);
      requests.clear();
    }

    function call(payload, { signal, onProgress, sent } = {}) {
      if (failure) return Promise.reject(failure);
      if (signal?.aborted) return Promise.reject(cancellation());
      const requestId = ++id;
      return new Promise((resolve, reject) => {
        const finish = () => {
          requests.delete(requestId);
          signal?.removeEventListener('abort', abort);
        };
        const abort = () => {
          try { worker.postMessage({ cancel: requestId }); } catch { /* worker already closed */ }
          finish();
          reject(cancellation());
        };
        const request = { onProgress, resolve(value) { finish(); resolve(value); }, reject(error) { finish(); reject(error); } };
        requests.set(requestId, request);
        signal?.addEventListener('abort', abort, { once: true });
        try { worker.postMessage({ requestId, ...payload }); sent?.(); }
        catch (error) { request.reject(error); }
      });
    }

    worker.addEventListener('message', ({ data }) => {
      if (data.backends) backends = data.backends;
      modelInfo = data.modelInfo || modelInfo;
      const request = requests.get(data.requestId);
      if (!request) return;
      if (data.progress) request.onProgress?.(data.progress);
      else if (data.error) request.reject(data.error.name === 'AbortError' ? cancellation() : new Error(data.error.message));
      else request.resolve(data.result);
    });
    worker.addEventListener('error', event => {
      event.preventDefault();
      close(new Error(event.message || 'Visual search worker stopped.'));
    });
    const timeout = setTimeout(() => close(new Error('Visual search worker did not start.')), 5000);
    try { await call({ method: 'init', options }); }
    catch (error) { close(error); throw error; }
    finally { clearTimeout(timeout); }

    return {
      get backends() { return { ...backends }; },
      get backend() { return backendName(backends); },
      get modelInfo() { return modelInfo; },
      search(query, assets, { signal, limit, onProgress, ranking } = {}) {
        if (!Array.isArray(assets)) return Promise.reject(new Error('Expected a list of local image attachments.'));
        if (signal?.aborted) return Promise.reject(cancellation());
        const changed = catalog?.assets !== assets;
        let next = catalog;
        if (changed) {
          const indices = new Map();
          assets.forEach((item, index) => {
            if (typeof item?.dataURL === 'string' && !indices.has(item.dataURL)) indices.set(item.dataURL, index);
          });
          next = { assets, indices };
        }
        const imageIndex = next.indices.get(query?.image);
        const wireQuery = imageIndex == null ? query : { excludeId: query.excludeId };
        return call({ method: 'search', query: wireQuery, imageIndex, limit, ranking, ...(changed ? { assets } : {}) }, {
          signal, onProgress, sent: () => { catalog = next; },
        });
      },
      dispose() { close(new Error('Visual search is closed.')); },
    };
  }

  async function createVisualSearch(options = {}) {
    const config = settings(options);
    if (config.worker && typeof Worker === 'function') {
      try { return await workerEngine(config); } catch { /* use the same models directly */ }
    }
    return localEngine(config);
  }

  if (inWorker) {
    let engine;
    let catalog = [];
    const controllers = new Map();
    host.addEventListener('message', async ({ data }) => {
      if (data.cancel) { controllers.get(data.cancel)?.abort(); return; }
      const { requestId, method } = data;
      const controller = new AbortController();
      const send = payload => host.postMessage({ requestId, backends: engine?.backends, modelInfo: engine?.modelInfo, ...payload });
      controllers.set(requestId, controller);
      try {
        if (method === 'init') {
          if (typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function') {
            throw new Error('Worker image decoding is unavailable.');
          }
          engine = localEngine(data.options);
          send({ result: true });
        } else if (method === 'search') {
          if (data.assets) catalog = data.assets;
          const query = data.imageIndex == null ? data.query : { ...data.query, image: catalog[data.imageIndex]?.dataURL };
          const result = await engine.search(query, catalog, { signal: controller.signal, limit: data.limit, ranking: data.ranking,
            onProgress: progress => send({ progress }) });
          send({ result });
        } else throw new Error('Unknown visual search operation.');
      } catch (error) { send({ error: { name: error.name, message: error.message } }); }
      finally { controllers.delete(requestId); }
    });
  } else {
    host.LGFVisualSearch = Object.freeze({ createVisualSearch });
  }
})();
