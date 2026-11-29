(() => {
  'use strict';

  const host = globalThis;
  const workerScope = typeof WorkerGlobalScope !== 'undefined' && host instanceof WorkerGlobalScope;
  const scriptURL = typeof document === 'undefined' ? host.location?.href : document.currentScript?.src;
  const modelLoads = new Map();
  const MODEL_SCHEMA = 'yddgraph-colbert-1';
  const CACHE_BYTES = 96 * 1024 * 1024;
  const pause = () => new Promise(resolve => setTimeout(resolve, 0));
  const cancelled = () => new DOMException('Search cancelled', 'AbortError');

  function check(signal) {
    if (signal?.aborted) throw cancelled();
  }

  function localModelURL(modelURL) {
    const path = modelURL || 'search-model.js';
    if (!scriptURL) return path;
    const url = new URL(path, scriptURL);
    if (!modelURL) url.search = new URL(scriptURL).search;
    return url.href;
  }

  function loadArtifact({ model, modelURL } = {}) {
    if (model) return Promise.resolve(model);
    if (!modelURL && host.LGFSearchModel) return Promise.resolve(host.LGFSearchModel);
    const url = localModelURL(modelURL);
    if (modelLoads.has(url)) return modelLoads.get(url);
    const load = new Promise((resolve, reject) => {
      const read = () => {
        if (!host.LGFSearchModel) throw new Error('The local semantic model package is empty.');
        return host.LGFSearchModel;
      };
      if (workerScope) {
        host.importScripts(url);
        resolve(read());
        return;
      }
      if (typeof document === 'undefined') throw new Error('A semantic model is required.');
      const script = document.createElement('script');
      script.src = url;
      script.onload = () => {
        script.remove();
        try { resolve(read()); } catch (error) { reject(error); }
      };
      script.onerror = () => {
        script.remove();
        reject(new Error('Could not load the bundled semantic model.'));
      };
      document.head.append(script);
    });
    modelLoads.set(url, load);
    load.catch(() => modelLoads.delete(url));
    return load;
  }

  function boundedInteger(value, name, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid model ${name}.`);
    return value;
  }

  function decodeMatrix(record, rows, columns, name) {
    if (record?.shape?.[0] !== rows || record?.shape?.[1] !== columns ||
      !Number.isFinite(record.scale) || record.scale <= 0 || typeof record.data !== 'string') {
      throw new Error(`Invalid model tensor ${name}.`);
    }
    const bytes = atob(record.data);
    if (bytes.length !== rows * columns) throw new Error(`Invalid model tensor length for ${name}.`);
    const matrix = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      const word = bytes.charCodeAt(i);
      matrix[i] = (word < 128 ? word : word - 256) * record.scale;
    }
    return matrix;
  }

  function decodeModel(artifact) {
    if (artifact?.schema !== MODEL_SCHEMA) throw new Error('The bundled semantic model format is unsupported.');
    const d = boundedInteger(artifact.modelDim, 'width', 4, 128);
    const heads = boundedInteger(artifact.heads, 'attention heads', 1, d);
    const ff = boundedInteger(artifact.ffDim, 'hidden width', 4, 256);
    const tokenDim = boundedInteger(artifact.tokenDim, 'output width', 4, 128);
    const positions = boundedInteger(artifact.maxPositions, 'position limit', 1, 256);
    const queryLimit = boundedInteger(artifact.maxQueryTokens, 'query token limit', 1, positions);
    const documentLimit = boundedInteger(artifact.maxDocumentTokens, 'document token limit', 1, positions);
    const hashStart = boundedInteger(artifact.hashStart, 'vocabulary size', 1, 65536);
    const hashBuckets = boundedInteger(artifact.hashBuckets, 'hash buckets', 1, 65536);
    if (d % heads !== 0) throw new Error('Invalid model attention width.');
    const source = artifact.weights || {};
    const matrix = (name, rows, columns) => decodeMatrix(source[name], rows, columns, name);
    const vector = (name, length) => {
      const values = source[name];
      if (!Array.isArray(values) || values.length !== length || !values.every(Number.isFinite)) {
        throw new Error(`Invalid model tensor ${name}.`);
      }
      const packed = Float32Array.from(values);
      if (!packed.every(Number.isFinite)) throw new Error(`Invalid model tensor ${name}.`);
      return packed;
    };
    const attention = artifact.attention;
    if (attention != null && (typeof attention !== 'object' || Array.isArray(attention))) {
      throw new Error('Invalid model attention configuration.');
    }
    const relativeRadius = boundedInteger(attention?.relativePositionRadius ?? 0, 'relative position radius', 0, positions - 1);
    if (!relativeRadius && source.relativePositionBias != null) throw new Error('Relative position bias requires a positive radius.');
    const relativePositionBias = relativeRadius ? vector('relativePositionBias', heads * (2 * relativeRadius + 1)) : null;
    const valueSkip = source.valueSkip == null ? null : vector('valueSkip', heads);
    const vocab = new Map();
    for (const [token, id] of Object.entries(artifact.vocab || {})) {
      if (Number.isInteger(id) && id > 0 && id < hashStart) vocab.set(token, id);
    }
    const ngramBuckets = source.ngram ? boundedInteger(artifact.ngramBuckets, 'n-gram buckets', 1, 65536) : 0;
    const ngramScale = Number.isFinite(artifact.ngramScale) ? artifact.ngramScale : 0;
    return {
      d, heads, ff, tokenDim, positions, queryLimit, documentLimit, hashStart, hashBuckets, vocab,
      stops: new Set(artifact.stopwords || []), ngramBuckets, ngramScale, relativeRadius,
      weights: {
        embedding: matrix('embedding', hashStart + hashBuckets, d), position: matrix('position', positions, d),
        q: matrix('q', d, d), k: matrix('k', d, d), v: matrix('v', d, d), o: matrix('o', d, d),
        ff1: matrix('ff1', ff, d), ff2: matrix('ff2', d, ff), projection: matrix('projection', tokenDim, d),
        ngram: ngramBuckets ? matrix('ngram', ngramBuckets + 1, d) : null,
        qBias: vector('qBias', d), kBias: vector('kBias', d), vBias: vector('vBias', d), oBias: vector('oBias', d),
        ff1Bias: vector('ff1Bias', ff), ff2Bias: vector('ff2Bias', d), projectionBias: vector('projectionBias', tokenDim),
        norm1Weight: vector('norm1Weight', d), norm1Bias: vector('norm1Bias', d),
        norm2Weight: vector('norm2Weight', d), norm2Bias: vector('norm2Bias', d),
        relativePositionBias, valueSkip,
      },
      info: Object.freeze({ schema: artifact.schema, tokenDim, queryLimit, documentLimit, vocabulary: vocab.size,
        ngramBuckets, attention: Object.freeze({ relativePositionRadius: relativeRadius, valueSkip: Boolean(valueSkip) }),
        training: artifact.training, metrics: artifact.metrics }),
    };
  }

  function stem(word) {
    if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
    if (word.length > 4 && /(?:ches|shes|sses|xes|zes)$/.test(word)) return word.slice(0, -2);
    if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1);
    return word;
  }

  function hash(word) {
    let value = 2166136261;
    for (let i = 0; i < word.length; i++) value = Math.imul(value ^ word.charCodeAt(i), 16777619);
    return value >>> 0;
  }

  function tokenize(text, limit, model) {
    const ids = [];
    const bigrams = [];
    const trigrams = [];
    const normalized = String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    const words = /[a-z0-9]+/g;
    let previous = '';
    let beforePrevious = '';
    let known = 0;
    for (const [raw] of normalized.matchAll(words)) {
      if (model.stops.has(raw)) continue;
      const token = stem(raw);
      const learned = model.vocab.get(token);
      if (learned != null) known++;
      ids.push(learned ?? model.hashStart + hash(token) % model.hashBuckets);
      if (model.ngramBuckets) {
        bigrams.push(previous ? 1 + hash(previous + ' ' + token) % model.ngramBuckets : 0);
        trigrams.push(beforePrevious ? 1 + hash(beforePrevious + ' ' + previous + ' ' + token) % model.ngramBuckets : 0);
        beforePrevious = previous;
        previous = token;
      }
      if (ids.length === limit) break;
    }
    return { ids, bigrams, trigrams, known };
  }

  function affine(input, targets, count, weights, bias, inDim, outDim) {
    for (let row = 0; row < count; row++) {
      const source = row * inDim;
      const destination = row * outDim;
      for (let j = 0; j < outDim; j++) {
        let result = bias[j];
        const weightOffset = j * inDim;
        for (let k = 0; k < inDim; k++) result += input[source + k] * weights[weightOffset + k];
        targets[destination + j] = result;
      }
    }
  }

  function attend(q, k, v, target, logits, count, model) {
    const { d: width, heads, relativeRadius: radius, weights: { relativePositionBias, valueSkip } } = model;
    const headWidth = width / heads;
    const scale = 1 / Math.sqrt(headWidth);
    for (let i = 0; i < count; i++) {
      for (let head = 0; head < heads; head++) {
        const channel = head * headWidth;
        const input = i * width + channel;
        const relativeBase = head * (2 * radius + 1) + radius;
        const skip = valueSkip?.[head] || 0;
        let largest = -Infinity;
        for (let j = 0; j < count; j++) {
          const other = j * width + channel;
          let score = 0;
          for (let d = 0; d < headWidth; d++) score += q[input + d] * k[other + d];
          let scaled = score * scale;
          if (relativePositionBias) scaled += relativePositionBias[relativeBase + Math.max(-radius, Math.min(radius, j - i))];
          logits[j] = scaled;
          if (scaled > largest) largest = scaled;
        }
        let total = 0;
        for (let j = 0; j < count; j++) {
          logits[j] = Math.exp(logits[j] - largest);
          total += logits[j];
        }
        for (let d = 0; d < headWidth; d++) {
          let sum = 0;
          for (let j = 0; j < count; j++) sum += logits[j] * v[j * width + channel + d];
          const mixed = sum / total;
          target[input + d] = skip ? mixed + skip * v[input + d] : mixed;
        }
      }
    }
  }

  function residualNorm(residual, affineOutput, target, count, width, weights, bias) {
    for (let row = 0; row < count; row++) {
      const base = row * width;
      let mean = 0;
      for (let j = 0; j < width; j++) {
        const id = base + j;
        target[id] = residual[id] + affineOutput[id];
        mean += target[id];
      }
      mean /= width;
      let variance = 0;
      for (let j = 0; j < width; j++) variance += (target[base + j] - mean) ** 2;
      const inverse = 1 / Math.sqrt(variance / width + 1e-5);
      for (let j = 0; j < width; j++) target[base + j] = (target[base + j] - mean) * inverse * weights[j] + bias[j];
    }
  }

  function makeEncoder(model) {
    const { weights: w, positions, d, ff, tokenDim, ngramScale } = model;
    const buffer = () => new Float32Array(positions * d);
    const x = buffer(), q = buffer(), k = buffer(), v = buffer(), attended = buffer(), projected = buffer(), middle = buffer();
    const logits = new Float64Array(positions);
    const expanded = new Float32Array(positions * ff);

    return function encode({ ids, bigrams, trigrams }) {
      const count = ids.length;
      const output = new Float32Array(count * tokenDim);
      if (!count) return output;
      for (let i = 0; i < count; i++) {
        const base = i * d;
        const offset = ids[i] * d;
        for (let j = 0; j < d; j++) {
          let value = w.embedding[offset + j] + w.position[base + j];
          if (w.ngram) {
            const bigram = bigrams[i] ? w.ngram[bigrams[i] * d + j] : 0;
            const trigram = trigrams[i] ? w.ngram[trigrams[i] * d + j] : 0;
            value += ngramScale * (bigram + trigram);
          }
          x[base + j] = value;
        }
      }
      affine(x, q, count, w.q, w.qBias, d, d);
      affine(x, k, count, w.k, w.kBias, d, d);
      affine(x, v, count, w.v, w.vBias, d, d);
      attend(q, k, v, attended, logits, count, model);
      affine(attended, projected, count, w.o, w.oBias, d, d);
      residualNorm(x, projected, middle, count, d, w.norm1Weight, w.norm1Bias);
      affine(middle, expanded, count, w.ff1, w.ff1Bias, d, ff);
      for (let i = 0; i < count * ff; i++) expanded[i] = Math.max(0, expanded[i]);
      affine(expanded, projected, count, w.ff2, w.ff2Bias, ff, d);
      residualNorm(middle, projected, x, count, d, w.norm2Weight, w.norm2Bias);
      affine(x, output, count, w.projection, w.projectionBias, d, tokenDim);
      for (let i = 0; i < output.length; i += tokenDim) {
        let square = 0;
        for (let j = 0; j < tokenDim; j++) square += output[i + j] ** 2;
        const norm = Math.max(Math.sqrt(square), 1e-12);
        for (let j = 0; j < tokenDim; j++) output[i + j] /= norm;
      }
      return output;
    };
  }

  function maxSim(query, document, dim) {
    let sum = 0;
    for (let q = 0; q < query.length; q += dim) {
      let best = -Infinity;
      for (let p = 0; p < document.length; p += dim) {
        let similarity = 0;
        for (let d = 0; d < dim; d++) similarity += query[q + d] * document[p + d];
        if (similarity > best) best = similarity;
      }
      sum += best;
    }
    return sum / (query.length / dim);
  }

  const GPU_SOURCE = `
    struct Parameters { queryCount: u32, vectorWidth: u32, documentCount: u32, spare: u32 }
    @group(0) @binding(0) var<storage, read> query: array<vec4<f32>>;
    @group(0) @binding(1) var<storage, read> documents: array<vec4<f32>>;
    @group(0) @binding(2) var<storage, read> spans: array<vec2<u32>>;
    @group(0) @binding(3) var<storage, read_write> result: array<f32>;
    @group(0) @binding(4) var<uniform> params: Parameters;
    var<workgroup> sums: array<f32, 32>;

    @compute @workgroup_size(32)
    fn rank(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
      let doc = group.x;
      let span = spans[doc];
      var score = 0.0;
      for (var q = lane; q < params.queryCount; q += 32u) {
        var best = -2.0;
        for (var p = 0u; p < span.y; p += 1u) {
          var similarity = 0.0;
          for (var d = 0u; d < params.vectorWidth; d += 1u) {
            similarity += dot(query[q * params.vectorWidth + d], documents[(span.x + p) * params.vectorWidth + d]);
          }
          best = max(best, similarity);
        }
        score += best;
      }
      sums[lane] = score;
      workgroupBarrier();
      for (var stride = 16u; stride > 0u; stride /= 2u) {
        if (lane < stride) { sums[lane] += sums[lane + stride]; }
        workgroupBarrier();
      }
      if (lane == 0u) { result[doc] = sums[0] / f32(params.queryCount); }
    }
  `;

  const TENSORS = ['embedding', 'position', 'ngram', 'q', 'k', 'v', 'o', 'ff1', 'ff2', 'projection',
    'qBias', 'kBias', 'vBias', 'oBias', 'ff1Bias', 'ff2Bias', 'projectionBias',
    'norm1Weight', 'norm1Bias', 'norm2Weight', 'norm2Bias', 'relativePositionBias', 'valueSkip'];
  const GPU_ENCODER = `
    ${TENSORS.map((name, i) => `const ${name.toUpperCase()} = ${i}u;`).join('\n')}
    struct Shapes {
      count: u32, width: u32, heads: u32, hidden: u32,
      dimensions: u32, ngramScale: f32, relativeRadius: u32, valueSkip: u32,
    }
    @group(0) @binding(0) var<storage, read> weights: array<f32>;
    @group(0) @binding(1) var<storage, read> tokenInputs: array<vec4<u32>>;
    @group(0) @binding(2) var<storage, read> sequences: array<vec2<u32>>;
    @group(0) @binding(3) var<storage, read_write> scratch: array<f32>;
    @group(0) @binding(4) var<storage, read_write> encoded: array<f32>;
    @group(0) @binding(5) var<storage, read> offsets: array<u32>;
    @group(0) @binding(6) var<uniform> shape: Shapes;
    var<workgroup> staging: array<f32, 256>;
    var<workgroup> divisor: f32;

    fn block(index: u32) -> u32 { return index * shape.count * shape.width; }

    fn dense(source: u32, column: u32, width: u32, tensor: u32, bias: u32) -> f32 {
      let row = offsets[tensor] + column * width;
      var result = weights[offsets[bias] + column];
      for (var i = 0u; i < width; i += 1u) { result += scratch[source + i] * weights[row + i]; }
      return result;
    }

    fn normalize(row: u32, residual: u32, projected: u32, destination: u32, scale: u32, bias: u32) {
      var mean = 0.0;
      for (var i = 0u; i < shape.width; i += 1u) {
        let index = row + i;
        let value = scratch[residual + index] + scratch[projected + index];
        scratch[destination + index] = value;
        mean += value;
      }
      mean /= f32(shape.width);
      var variance = 0.0;
      for (var i = 0u; i < shape.width; i += 1u) {
        let delta = scratch[destination + row + i] - mean;
        variance += delta * delta;
      }
      let inv = inverseSqrt(variance / f32(shape.width) + 0.00001);
      for (var i = 0u; i < shape.width; i += 1u) {
        let index = destination + row + i;
        scratch[index] = (scratch[index] - mean) * inv * weights[offsets[scale] + i] + weights[offsets[bias] + i];
      }
    }

    @compute @workgroup_size(64)
    fn embed(@builtin(global_invocation_id) id: vec3<u32>) {
      if (id.x >= block(1u)) { return; }
      let token = id.x / shape.width;
      let channel = id.x % shape.width;
      let tokenInput = tokenInputs[token];
      let position = token - sequences[tokenInput.w].x;
      var gram = 0.0;
      if (tokenInput.y != 0u) { gram += weights[offsets[NGRAM] + tokenInput.y * shape.width + channel]; }
      if (tokenInput.z != 0u) { gram += weights[offsets[NGRAM] + tokenInput.z * shape.width + channel]; }
      scratch[id.x] = weights[offsets[EMBEDDING] + tokenInput.x * shape.width + channel] +
        weights[offsets[POSITION] + position * shape.width + channel] + shape.ngramScale * gram;
    }

    @compute @workgroup_size(64)
    fn qkv(@builtin(global_invocation_id) id: vec3<u32>) {
      if (id.x >= block(1u)) { return; }
      let channel = id.x % shape.width;
      let row = id.x - channel;
      let qRow = offsets[Q] + channel * shape.width;
      let kRow = offsets[K] + channel * shape.width;
      let vRow = offsets[V] + channel * shape.width;
      var qValue = weights[offsets[QBIAS] + channel];
      var kValue = weights[offsets[KBIAS] + channel];
      var vValue = weights[offsets[VBIAS] + channel];
      for (var i = 0u; i < shape.width; i += 1u) {
        let source = scratch[row + i];
        qValue += source * weights[qRow + i];
        kValue += source * weights[kRow + i];
        vValue += source * weights[vRow + i];
      }
      scratch[block(1u) + id.x] = qValue;
      scratch[block(2u) + id.x] = kValue;
      scratch[block(3u) + id.x] = vValue;
    }

    @compute @workgroup_size(64)
    fn attention(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
      let token = group.x;
      let span = sequences[tokenInputs[token].w];
      let headWidth = shape.width / shape.heads;
      let channel = group.y * headWidth;
      let queryBase = block(1u) + token * shape.width + channel;
      let radius = i32(shape.relativeRadius);
      let relativeBase = group.y * (2u * shape.relativeRadius + 1u);
      for (var i = lane; i < span.y; i += 64u) {
        let keyBase = block(2u) + (span.x + i) * shape.width + channel;
        var score = 0.0;
        for (var j = 0u; j < headWidth; j += 1u) { score += scratch[queryBase + j] * scratch[keyBase + j]; }
        score *= inverseSqrt(f32(headWidth));
        if (radius > 0) {
          let offset = u32(clamp(i32(i) - i32(token - span.x), -radius, radius) + radius);
          score += weights[offsets[RELATIVEPOSITIONBIAS] + relativeBase + offset];
        }
        staging[i] = score;
      }
      workgroupBarrier();
      if (lane == 0u) {
        var largest = -1e30;
        for (var i = 0u; i < span.y; i += 1u) { largest = max(largest, staging[i]); }
        var total = 0.0;
        for (var i = 0u; i < span.y; i += 1u) {
          staging[i] = exp(staging[i] - largest);
          total += staging[i];
        }
        divisor = total;
      }
      workgroupBarrier();
      var skip = 0.0;
      if (shape.valueSkip != 0u) { skip = weights[offsets[VALUESKIP] + group.y]; }
      for (var j = lane; j < headWidth; j += 64u) {
        var sum = 0.0;
        for (var i = 0u; i < span.y; i += 1u) {
          let valueBase = block(3u) + (span.x + i) * shape.width + channel;
          sum += staging[i] * scratch[valueBase + j];
        }
        let row = token * shape.width + channel + j;
        var mixed = sum / divisor;
        if (skip != 0.0) { mixed += skip * scratch[block(3u) + row]; }
        scratch[block(4u) + row] = mixed;
      }
    }

    @compute @workgroup_size(64)
    fn projectAttention(@builtin(global_invocation_id) id: vec3<u32>) {
      if (id.x >= block(1u)) { return; }
      let channel = id.x % shape.width;
      scratch[block(5u) + id.x] = dense(block(4u) + id.x - channel, channel, shape.width, O, OBIAS);
    }

    @compute @workgroup_size(64)
    fn firstNorm(@builtin(global_invocation_id) id: vec3<u32>) {
      if (id.x >= shape.count) { return; }
      normalize(id.x * shape.width, 0u, block(5u), block(6u), NORM1WEIGHT, NORM1BIAS);
    }

    @compute @workgroup_size(64)
    fn expand(@builtin(global_invocation_id) id: vec3<u32>) {
      if (id.x >= shape.count * shape.hidden) { return; }
      let source = block(6u) + (id.x / shape.hidden) * shape.width;
      scratch[block(7u) + id.x] = max(0.0, dense(source, id.x % shape.hidden, shape.width, FF1, FF1BIAS));
    }

    @compute @workgroup_size(64)
    fn contract(@builtin(global_invocation_id) id: vec3<u32>) {
      if (id.x >= block(1u)) { return; }
      let source = block(7u) + (id.x / shape.width) * shape.hidden;
      scratch[block(5u) + id.x] = dense(source, id.x % shape.width, shape.hidden, FF2, FF2BIAS);
    }

    @compute @workgroup_size(64)
    fn secondNorm(@builtin(global_invocation_id) id: vec3<u32>) {
      if (id.x >= shape.count) { return; }
      normalize(id.x * shape.width, block(6u), block(5u), 0u, NORM2WEIGHT, NORM2BIAS);
    }

    @compute @workgroup_size(64)
    fn projectTokens(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
      for (var d = lane; d < shape.dimensions; d += 64u) {
        staging[d] = dense(group.x * shape.width, d, shape.width, PROJECTION, PROJECTIONBIAS);
      }
      workgroupBarrier();
      if (lane == 0u) {
        var square = 0.0;
        for (var d = 0u; d < shape.dimensions; d += 1u) { square += staging[d] * staging[d]; }
        divisor = max(sqrt(square), 1e-12);
      }
      workgroupBarrier();
      for (var d = lane; d < shape.dimensions; d += 64u) {
        encoded[group.x * shape.dimensions + d] = staging[d] / divisor;
      }
    }
  `;

  async function openWebGPU(model) {
    const api = host.navigator?.gpu;
    if (!api || !host.GPUBufferUsage || !host.GPUShaderStage || model.tokenDim % 4 !== 0) return null;
    let device;
    try {
      const adapter = await api.requestAdapter();
      if (!adapter) return null;
      device = await adapter.requestDevice();
      const module = device.createShaderModule({ code: GPU_SOURCE, label: 'ColBERT MaxSim' });
      const descriptor = { layout: 'auto', compute: { module, entryPoint: 'rank' } };
      const [pipeline, encoder] = await Promise.all([device.createComputePipelineAsync(descriptor), makeGpuEncoder(device, model)]);
      return makeGpuRanker(device, pipeline, model, encoder);
    } catch {
      device?.destroy();
      return null;
    }
  }

  async function makeGpuEncoder(device, model) {
    const { d, heads, ff, tokenDim: dim, ngramScale } = model;
    const usage = host.GPUBufferUsage;
    const types = ['read-only-storage', 'read-only-storage', 'read-only-storage', 'storage', 'storage', 'read-only-storage', 'uniform'];
    const layout = device.createBindGroupLayout({ entries: types.map((type, binding) => ({
      binding, visibility: host.GPUShaderStage.COMPUTE, buffer: { type },
    })) });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const module = device.createShaderModule({ code: GPU_ENCODER, label: 'ColBERT token encoder' });
    const threads = n => Math.ceil(n / 64);
    const stages = [
      ['embed', n => [threads(n * d)]], ['qkv', n => [threads(n * d)]], ['attention', n => [n, heads]],
      ['projectAttention', n => [threads(n * d)]], ['firstNorm', n => [threads(n)]],
      ['expand', n => [threads(n * ff)]], ['contract', n => [threads(n * d)]],
      ['secondNorm', n => [threads(n)]], ['projectTokens', n => [n]],
    ];
    const pipelines = await Promise.all(stages.map(async ([entryPoint, workgroups]) => ({
      workgroups, pipeline: await device.createComputePipelineAsync({ layout: pipelineLayout, compute: { module, entryPoint } }),
    })));

    function upload(data, flags) {
      const buffer = device.createBuffer({ size: data.byteLength, usage: flags | usage.COPY_DST });
      device.queue.writeBuffer(buffer, 0, data);
      return buffer;
    }

    const tensorOffsets = new Uint32Array(TENSORS.length);
    const size = TENSORS.reduce((count, key) => count + (model.weights[key]?.length || 0), 0);
    const values = new Float32Array(size);
    let position = 0;
    TENSORS.forEach((key, index) => {
      tensorOffsets[index] = position;
      const tensor = model.weights[key];
      if (!tensor) return;
      values.set(tensor, position);
      position += tensor.length;
    });
    const weightBuffer = upload(values, usage.STORAGE);
    const offsetBuffer = upload(tensorOffsets, usage.STORAGE);

    async function encode(rows, signal) {
      const count = rows.reduce((sum, row) => sum + row.ids.length, 0);
      if (!count) return rows.map(() => new Float32Array(0));
      check(signal);
      const tokens = new Uint32Array(count * 4);
      const spans = new Uint32Array(rows.length * 2);
      let cursor = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        spans[i * 2] = cursor;
        spans[i * 2 + 1] = row.ids.length;
        for (let j = 0; j < row.ids.length; j++) {
          const index = cursor++ * 4;
          tokens[index] = row.ids[j];
          tokens[index + 1] = row.bigrams[j] || 0;
          tokens[index + 2] = row.trigrams[j] || 0;
          tokens[index + 3] = i;
        }
      }
      const config = Uint32Array.of(count, d, heads, ff, dim, 0, model.relativeRadius, model.weights.valueSkip ? 1 : 0);
      new Float32Array(config.buffer)[5] = ngramScale;
      const transient = [];
      const retain = buffer => { transient.push(buffer); return buffer; };
      const alloc = (size, flags) => retain(device.createBuffer({ size, usage: flags }));
      device.pushErrorScope('validation');
      let scopeOpen = true;
      try {
        const tokenBuffer = retain(upload(tokens, usage.STORAGE));
        const spanBuffer = retain(upload(spans, usage.STORAGE));
        const scratch = alloc(count * (7 * d + ff) * 4, usage.STORAGE);
        const outputBytes = count * dim * 4;
        const output = alloc(outputBytes, usage.STORAGE | usage.COPY_SRC);
        const readback = alloc(outputBytes, usage.MAP_READ | usage.COPY_DST);
        const shapes = retain(upload(config, usage.UNIFORM));
        const group = device.createBindGroup({ layout, entries: [weightBuffer, tokenBuffer, spanBuffer, scratch, output, offsetBuffer, shapes]
          .map((buffer, binding) => ({ binding, resource: { buffer } })) });
        const commands = device.createCommandEncoder();
        for (const stage of pipelines) {
          const pass = commands.beginComputePass();
          pass.setPipeline(stage.pipeline);
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(...stage.workgroups(count));
          pass.end();
        }
        commands.copyBufferToBuffer(output, 0, readback, 0, outputBytes);
        device.queue.submit([commands.finish()]);
        const validation = device.popErrorScope();
        scopeOpen = false;
        const [error] = await Promise.all([validation, readback.mapAsync(host.GPUMapMode.READ)]);
        if (error) throw new Error(error.message);
        check(signal);
        try {
          const vectors = new Float32Array(readback.getMappedRange());
          return rows.map((row, i) => vectors.slice(spans[i * 2] * dim, (spans[i * 2] + row.ids.length) * dim));
        } finally { readback.unmap(); }
      } finally {
        if (scopeOpen) await device.popErrorScope().catch(() => {});
        for (const buffer of transient) buffer.destroy();
      }
    }

    return { encode, dispose() { weightBuffer.destroy(); offsetBuffer.destroy(); } };
  }

  function makeGpuRanker(device, pipeline, model, encoder) {
    const { tokenDim: dim, queryLimit } = model;
    const usage = host.GPUBufferUsage;
    const buffer = (size, flags) => device.createBuffer({ size, usage: flags });
    const upload = (bytes, flags) => {
      const output = buffer(bytes.byteLength, flags | usage.COPY_DST);
      device.queue.writeBuffer(output, 0, bytes);
      return output;
    };
    const queryBuffer = buffer(queryLimit * dim * 4, usage.STORAGE | usage.COPY_DST);
    const layout = pipeline.getBindGroupLayout(0);
    let healthy = true;
    let shards = [];
    let indexed = [];
    device.lost.then(() => { healthy = false; });
    device.addEventListener?.('uncapturederror', event => {
      event.preventDefault();
      healthy = false;
    });

    function clearShards() {
      for (const shard of shards) for (const item of shard.buffers) item.destroy();
      shards = [];
      indexed = [];
    }

    function prepare(entries) {
      if (entries.length === indexed.length && entries.every((entry, index) => entry === indexed[index])) return;
      clearShards();
      const documentsPerShard = 256;
      for (let start = 0; start < entries.length; start += documentsPerShard) {
        const chunk = entries.slice(start, start + documentsPerShard);
        const floats = chunk.reduce((sum, entry) => sum + entry.vector.length, 0);
        const combined = new Float32Array(floats);
        const spans = new Uint32Array(chunk.length * 2);
        let cursor = 0;
        for (let i = 0; i < chunk.length; i++) {
          const { vector } = chunk[i];
          spans[i * 2] = cursor / dim;
          spans[i * 2 + 1] = vector.length / dim;
          combined.set(vector, cursor);
          cursor += vector.length;
        }
        const vectors = upload(combined, usage.STORAGE);
        const metadata = upload(spans, usage.STORAGE);
        const scores = buffer(chunk.length * 4, usage.STORAGE | usage.COPY_SRC);
        const params = buffer(16, usage.UNIFORM | usage.COPY_DST);
        const readback = buffer(chunk.length * 4, usage.MAP_READ | usage.COPY_DST);
        const buffers = [vectors, metadata, scores, params, readback];
        const group = device.createBindGroup({ layout, entries: [queryBuffer, vectors, metadata, scores, params]
          .map((bindingBuffer, binding) => ({ binding, resource: { buffer: bindingBuffer } })) });
        shards.push({ start, count: chunk.length, scores, params, readback, group, buffers });
      }
      indexed = entries;
    }

    async function rank(query, entries, signal) {
      if (!healthy) throw new Error('WebGPU device became unavailable.');
      check(signal);
      device.pushErrorScope('validation');
      let pendingScope = true;
      try {
        prepare(entries);
        device.queue.writeBuffer(queryBuffer, 0, query);
        const encoder = device.createCommandEncoder();
        for (const shard of shards) {
          device.queue.writeBuffer(shard.params, 0, Uint32Array.of(query.length / dim, dim / 4, shard.count, 0));
          const pass = encoder.beginComputePass();
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, shard.group);
          pass.dispatchWorkgroups(shard.count);
          pass.end();
          encoder.copyBufferToBuffer(shard.scores, 0, shard.readback, 0, shard.count * 4);
        }
        device.queue.submit([encoder.finish()]);
        const validation = device.popErrorScope();
        pendingScope = false;
        const output = new Float32Array(entries.length);
        await Promise.all([validation.then(error => {
          if (error) throw new Error(error.message);
        }), ...shards.map(async shard => {
          await shard.readback.mapAsync(host.GPUMapMode.READ);
          try { output.set(new Float32Array(shard.readback.getMappedRange()), shard.start); }
          finally { shard.readback.unmap(); }
        })]);
        check(signal);
        return output;
      } finally {
        if (pendingScope) await device.popErrorScope().catch(() => {});
      }
    }

    return { get healthy() { return healthy; }, encode: encoder.encode, rank, clear: clearShards, dispose() {
      healthy = false;
      clearShards();
      queryBuffer.destroy();
      encoder.dispose();
      device.destroy();
    } };
  }

  function textOf(value) {
    return Array.isArray(value) ? value.join(' ') : String(value ?? '');
  }

  function queryCenter(model, encode) {
    const sample = [...model.vocab.keys()].filter(word => !model.stops.has(word))
      .map(word => ({ word, order: hash(`calibration-sample/1/${word}`) }))
      .sort((left, right) => left.order - right.order || left.word.localeCompare(right.word)).slice(0, 96);
    const center = new Float64Array(model.tokenDim);
    let count = 0;
    for (const { word } of sample) {
      const vector = encode(tokenize(word, 1, model));
      if (vector.length !== center.length) continue;
      for (let i = 0; i < center.length; i++) center[i] += vector[i];
      count++;
    }
    if (!count) return null;
    return center.map(sum => .5 * sum / count);
  }

  async function createLocal(options) {
    const model = decodeModel(await loadArtifact(options));
    const encode = makeEncoder(model);
    const center = options.calibration === false ? null : queryCenter(model, encode);
    let gpu = options.webgpu === false ? null : await openWebGPU(model);
    const cache = new Map();
    let cacheBytes = 0;
    let active;
    let disposed = false;

    function drop(id) {
      const old = cache.get(id);
      if (!old) return;
      cacheBytes -= old.vector.byteLength;
      cache.delete(id);
    }

    function save(record) {
      if (record.vector.byteLength > CACHE_BYTES) return;
      while (cacheBytes + record.vector.byteLength > CACHE_BYTES) drop(cache.keys().next().value);
      cache.set(record.id, record);
      cacheBytes += record.vector.byteLength;
    }

    async function withGpu(operation, signal) {
      if (!gpu) return null;
      try {
        if (!gpu.healthy) throw new Error('WebGPU device became unavailable.');
        return await operation(gpu);
      } catch {
        check(signal);
        try { gpu.dispose(); } catch { /* a lost device can already be closed */ }
        gpu = null;
        return null;
      }
    }

    async function encodeBatch(rows, signal) {
      const accelerated = await withGpu(handle => handle.encode(rows, signal), signal);
      if (accelerated) return accelerated;
      const output = [];
      let nextYield = performance.now() + 8;
      for (const row of rows) {
        check(signal);
        output.push(encode(row));
        if (performance.now() > nextYield) {
          await pause();
          nextYield = performance.now() + 8;
        }
      }
      check(signal);
      return output;
    }

    async function collect(candidates, signal) {
      const entries = [];
      const ids = new Set();
      let batch = [];
      let nextYield = performance.now() + 8;
      async function flush() {
        if (!batch.length) return;
        const tokens = batch.map(({ label, body, context }) => tokenize([label, body, context].join('\n'), model.documentLimit, model));
        const vectors = await encodeBatch(tokens, signal);
        batch.forEach((record, i) => {
          record.vector = vectors[i];
          save(record);
        });
        batch = [];
      }
      for (const node of candidates) {
        if (node?.id == null || ids.has(node.id)) continue;
        ids.add(node.id);
        check(signal);
        const label = textOf(node.label), body = textOf(node.body), context = textOf(node.context);
        let record = cache.get(node.id);
        if (!record || record.label !== label || record.body !== body || record.context !== context) {
          drop(node.id);
          record = { id: node.id, label, body, context, vector: null };
          batch.push(record);
          if (batch.length === 32) await flush();
        }
        entries.push(record);
        if (performance.now() > nextYield) {
          await pause();
          nextYield = performance.now() + 8;
        }
      }
      await flush();
      check(signal);
      for (const id of cache.keys()) if (!ids.has(id)) drop(id);
      return entries.filter(record => record.vector.length);
    }

    function run(signal, operation) {
      if (disposed) return Promise.reject(new Error('The semantic engine is closed.'));
      if (signal?.aborted) return Promise.reject(cancelled());
      const previous = active;
      previous?.controller.abort();
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const job = { controller, promise: null };
      active = job;
      job.promise = Promise.resolve(previous?.promise).catch(() => {}).then(() => {
        check(controller.signal);
        return operation(controller.signal);
      }).finally(() => {
        signal?.removeEventListener('abort', abort);
        if (active === job) active = null;
      });
      return job.promise;
    }

    async function scoresFor(query, entries, signal) {
      const accelerated = await withGpu(handle => handle.rank(query, entries, signal), signal);
      if (accelerated) return accelerated;
      const scores = new Float32Array(entries.length);
      let nextYield = performance.now() + 8;
      for (let i = 0; i < entries.length; i++) {
        check(signal);
        scores[i] = maxSim(query, entries[i].vector, model.tokenDim);
        if (performance.now() > nextYield) {
          await pause();
          nextYield = performance.now() + 8;
        }
      }
      check(signal);
      return scores;
    }

    function clear() {
      const old = active;
      old?.controller.abort();
      cache.clear();
      cacheBytes = 0;
      if (old) void old.promise.catch(() => {}).then(() => { if (!active) gpu?.clear(); });
      else gpu?.clear();
    }

    return {
      get backend() { return gpu?.healthy ? 'webgpu' : 'cpu'; },
      modelInfo: model.info,
      index(candidates, { signal } = {}) {
        return run(signal, async (current) => (await collect(candidates || [], current)).length);
      },
      search(query, candidates, { limit, signal } = {}) {
        return run(signal, async (current) => {
          const tokens = tokenize(textOf(query), model.queryLimit, model);
          if (!tokens.known || limit === 0) return [];
          const [q] = await encodeBatch([tokens], current);
          const entries = await collect(candidates || [], current);
          if (!entries.length) return [];
          // Remove the encoder's common direction before ranking, using the same GPU and CPU dot products.
          if (center) for (let i = 0; i < q.length; i++) q[i] -= center[i % center.length];
          const scores = await scoresFor(q, entries, current);
          const results = entries.map(({ id }, index) => ({ id, score: scores[index] }));
          results.sort((a, b) => b.score - a.score);
          return Number.isFinite(limit) ? results.slice(0, Math.max(0, Math.floor(limit))) : results;
        });
      },
      clear,
      dispose() {
        if (disposed) return;
        disposed = true;
        clear();
        if (gpu) {
          const handle = gpu;
          if (active) void active.promise.catch(() => {}).then(() => handle.dispose());
          else handle.dispose();
        }
      },
    };
  }

  async function createWorker(options) {
    const worker = new Worker(scriptURL, { name: 'yddgraph-semantic' });
    const pending = new Map();
    let backend = 'cpu';
    let failure;
    let nextId = 0;

    function close(error) {
      failure = error;
      worker.terminate();
      for (const task of pending.values()) task.reject(error);
      pending.clear();
    }

    function rpc(method, args = [], signal) {
      if (failure) return Promise.reject(failure);
      if (signal?.aborted) return Promise.reject(cancelled());
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const finish = () => {
          pending.delete(id);
          signal?.removeEventListener('abort', abort);
        };
        const abort = () => {
          try { worker.postMessage({ cancel: id }); } catch { /* worker already closed */ }
          finish();
          reject(cancelled());
        };
        const task = { resolve(value) { finish(); resolve(value); }, reject(error) { finish(); reject(error); } };
        pending.set(id, task);
        signal?.addEventListener('abort', abort, { once: true });
        try { worker.postMessage({ id, method, args }); } catch (error) { task.reject(error); }
      });
    }

    worker.addEventListener('message', ({ data }) => {
      backend = data.backend || backend;
      const task = pending.get(data.id);
      if (!task) return;
      if (data.error) task.reject(data.error.name === 'AbortError' ? cancelled() : new Error(data.error.message));
      else task.resolve(data.value);
    });
    worker.addEventListener('error', event => {
      event.preventDefault();
      close(new Error(event.message || 'The semantic search worker stopped.'));
    });

    const timeout = setTimeout(() => close(new Error('The semantic search worker did not start.')), 12000);
    let modelInfo;
    try {
      modelInfo = await rpc('init', [{ model: options.model, modelURL: options.modelURL, webgpu: options.webgpu,
        calibration: options.calibration }]);
    } catch (error) {
      close(error);
      throw error;
    } finally { clearTimeout(timeout); }
    return {
      get backend() { return backend; }, modelInfo,
      index: (candidates, { signal } = {}) => rpc('index', [candidates], signal),
      search: (query, candidates, { limit, signal } = {}) => rpc('search', [query, candidates, limit], signal),
      clear() { void rpc('clear').catch(() => {}); },
      dispose() { close(new Error('The semantic engine is closed.')); },
    };
  }

  async function createSemantic(options = {}) {
    if (!workerScope && options.worker !== false && typeof Worker === 'function' && scriptURL && !scriptURL.startsWith('file:')) {
      try { return await createWorker(options); } catch { /* run the same engine directly */ }
    }
    return createLocal(options);
  }

  if (workerScope) {
    let engine;
    const requests = new Map();
    host.addEventListener('message', async ({ data }) => {
      if (data.cancel) {
        requests.get(data.cancel)?.abort();
        return;
      }
      const { id, method, args } = data;
      const controller = new AbortController();
      requests.set(id, controller);
      try {
        let value;
        if (method === 'init') {
          engine = await createLocal(args[0]);
          value = engine.modelInfo;
        } else if (method === 'search') {
          value = await engine.search(args[0], args[1], { limit: args[2], signal: controller.signal });
        } else if (method === 'index') {
          value = await engine.index(args[0], { signal: controller.signal });
        } else if (method === 'clear') {
          engine.clear();
        } else {
          throw new Error('Unsupported semantic search operation.');
        }
        host.postMessage({ id, backend: engine.backend, value });
      } catch (error) {
        host.postMessage({ id, backend: engine?.backend, error: { name: error.name, message: error.message } });
      } finally { requests.delete(id); }
    });
  } else {
    const api = Object.freeze({ createSemantic });
    host.LGFSemantic = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
  }
})();
