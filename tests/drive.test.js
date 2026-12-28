'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
global.window = global;
for (const script of ['formats', 'bundle', 'drive', 'paths', 'layout', 'radial', 'routes']) require('../' + script + '.js');

const asset = (value, size = 80000) => ({
  dataURL: 'data:image/png;base64,' + Buffer.alloc(size, value).toString('base64'),
  reference: 'picture-' + value + '.png',
});
const makePack = async assets => new Uint8Array((await (await LGFBundles.createBundle({
  title: 'Graph images', nodes: [], edges: [], assets,
})).arrayBuffer()));
const metadata = images => Object.fromEntries(Object.keys(images).map(id => [id, {}]));

function media(bytes, respond) {
  const requests = [];
  const client = LGFDrive.createClient('test', 3600, async (url, options) => {
    if (!url.endsWith('?alt=media')) return Response.json({ size: String(bytes.length) });
    const header = options.headers.Range;
    requests.push(header);
    if (!header) return new Response(bytes);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(header).map(Number);
    const init = { status: 206, headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length } };
    const part = bytes.subarray(start, end + 1);
    return respond?.({ start, end, part, init, requests, signal: options.signal }) || new Response(part, init);
  });
  return { client, requests };
}

test('Drive streams entries in a range before the last bytes arrive, then re-exports identical images', async () => {
  const images = { one: asset(10), two: asset(20), three: asset(30) };
  const bytes = await makePack(images);
  const assets = metadata(images);
  const received = [];
  let resume;
  const { client, requests } = media(bytes, ({ part, init }) => {
    if (part.length < 200000) return;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(part.subarray(0, 85000));
        resume = () => { controller.enqueue(part.subarray(85000)); controller.close(); };
      },
    }), init);
  });
  await LGFBundles.streamImages(await client.archive('images'), {
    assets,
    onImage(id, image) {
      received.push(id);
      assert.ok(image.dataURL === images[id].dataURL);
      Object.assign(assets[id], image);
      if (id === 'one') resume();
    },
  });
  assert.deepEqual(received, Object.keys(images));
  assert.equal(requests.length, 3);
  const local = await LGFBundles.readBundle(await makePack(assets));
  for (const id of received) assert.ok(local.assets[id].dataURL === images[id].dataURL);
});

test('Visible groups go first and a retry never fetches completed image entries', async () => {
  const images = { background: asset(1, 600000), present: asset(2), focus: asset(3) };
  const assets = metadata(images);
  assets.present = images.present;
  const { client, requests } = media(await makePack(images));
  const received = [];
  await LGFBundles.streamImages(await client.archive('images'), {
    assets, visible: id => id === 'focus',
    onPlan: (complete, total) => assert.deepEqual([complete, total], [1, 3]),
    onImage: id => received.push(id),
  });
  assert.equal(requests.length, 4);
  const ranges = requests.slice(2).map(r => r.slice(6).split('-').map(Number));
  assert.ok(ranges[0][0] - ranges[1][1] > 80000);
  assert.deepEqual(received.sort(), ['background', 'focus']);
});

test('Interrupted ranges resume at the first missing byte without delivering an entry twice', async () => {
  const images = { one: asset(11), two: asset(22) };
  const bytes = await makePack(images);
  const { client, requests } = media(bytes, ({ part, init }) => {
    if (part.length < 140000) return;
    let sent = false;
    return new Response(new ReadableStream({
      pull(c) {
        if (sent) return c.error(new TypeError('connection reset'));
        sent = true;
        c.enqueue(part.subarray(0, 90000));
      },
    }), init);
  });
  const received = [];
  await LGFBundles.streamImages(await client.archive('images'), {
    assets: metadata(images), onImage: (id, image) => {
      received.push(id);
      assert.ok(image.dataURL === images[id].dataURL);
    },
  });
  assert.deepEqual(received, ['one', 'two']);
  assert.equal(requests.length, 4);
  const [first, retry] = requests.slice(2).map(r => r.slice(6).split('-').map(Number));
  assert.deepEqual(retry, [first[0] + 90000, first[1]]);
});

test('A small ZIP, ignored Range header, or refused probe needs only one successful download', async () => {
  for (const mode of ['small', 'ignored', 'refused']) {
    const images = { a: asset(9, mode === 'small' ? 400 : 80000) };
    const bytes = await makePack(images);
    const { client, requests } = media(bytes, () => {
      if (mode === 'ignored') return new Response(bytes);
      if (mode === 'refused') return new Response(null, { status: 416 });
    });
    let count = 0;
    await LGFBundles.streamImages(await client.archive('images'), {
      assets: metadata(images), onImage(id, data) { count++; assert.ok(data.dataURL === images[id].dataURL); },
    });
    assert.equal(count, 1);
    assert.equal(requests.length, mode === 'refused' ? 2 : 1);
    if (mode === 'refused') assert.equal(requests[1], undefined);
  }
});

test('Invalid media cannot mark an incomplete graph ready for export', async () => {
  const images = { one: asset(151) };
  async function stream(bytes, assets = metadata(images), respond) {
    const { client } = media(bytes, respond);
    await LGFBundles.streamImages(await client.archive('images'), { assets, onImage: () => assert.fail('unexpected data') });
  }
  const bytes = await makePack(images);
  await assert.rejects(stream(bytes, {}), /does not match/);
  await assert.rejects(stream(await makePack({})), /manifest is incomplete/);
  await assert.rejects(stream(await makePack({ one: { reference: 'images/missing.png', mimeType: 'image/png' } })), /missing an image/);
  await assert.rejects(stream(bytes, undefined, () => new Response(bytes, {
    status: 206, headers: { 'Content-Range': 'bytes 0-99/100' },
  })), /unexpected image range/);
  bytes[40000] ^= 1;
  await assert.rejects(stream(bytes), /damaged/);
});

test('Cancelling one open leaves the client usable, disconnect stops reads and expired sessions do not fetch', async () => {
  const stall = (_, { signal }) => new Promise((resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const client = LGFDrive.createClient('test', 3600, stall, 20);
  const stop = new AbortController();
  const opening = client.download('graph', { signal: stop.signal });
  stop.abort();
  await assert.rejects(opening, { name: 'AbortError' });
  assert.ok(client.active());
  await assert.rejects(client.meta('graph'), { status: 408, retry: true });
  const reading = client.list();
  client.disconnect();
  await assert.rejects(reading, { status: 401 });
  const expired = LGFDrive.createClient('test', 0, () => assert.fail('expired request'));
  await assert.rejects(expired.download('graph'), { status: 401 });
});

test('The route worker produces the full audited result for large graphs, including existing conflicts', async t => {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    global.self = global;
    global.importScripts = (...files) => files.forEach(file =>
      require(require("node:path").resolve(workerData, file.split("?")[0])));
    global.postMessage = data => parentPort.postMessage(data);
    require(workerData + "/route-worker.js");
    parentPort.on("message", data => self.onmessage({ data }));
  `, { eval: true, workerData: require('node:path').resolve(__dirname, '..') });
  t.after(() => worker.terminate());
  const entries = Array.from({ length: 121 }, (_, i) => {
    const x = i * 180, y = i % 2 * 32;
    return { node: { id: 'n' + i, x, y, w: 95, h: 24, kind: 'text' },
      bounds: { left: x, top: y, right: x + 95, bottom: y + 24 } };
  });
  const edges = entries.slice(1).map(({ node }, i) => ({ id: 'e' + i, from: 'n' + i, to: node.id, kind: 'tree' }));
  for (const conflicting of [false, true]) {
    if (conflicting) entries.push({ ...entries[0], node: { ...entries[0].node, id: 'other' } });
    const expected = LGFRoutes.routeGraph(edges, entries);
    assert.equal(expected.conflicts.length > 0, conflicting);
    assert.equal(LGFRoutes.previewGraph(edges, entries).length, edges.length);
    const reply = once(worker, 'message');
    worker.postMessage({ edges, entries });
    const [actual] = await reply;
    assert.deepEqual(actual, { ...expected, routes: expected.routes.map(({ edge, from, to, ...route }) => route) });
  }
  const nodes = [
    ['source', 620, 40, 180, 38], ['upper', 190, 334, 360, 130], ['tip', 10, -68, 130, 34],
    ['lower', 180, 692, 190, 38], ['label', 240, 20, 270, 96],
  ].map(([id,x,y,w,h]) => ({ id, x, y, w, h, kind: 'text' }));
  const original = nodes.map(node => ({ node, bounds: { left: node.x, top: node.y,
    right: node.x + node.w, bottom: node.y + node.h } }));
  const links = [['source','upper'],['upper','tip'],['lower','label']]
    .map(([from,to]) => ({ id: from + to, from, to, kind: 'tree' }));
  const origins = new Map(nodes.map(n => [n.id, { x:n.x, y:n.y, w:n.w, h:n.h, width:n.w, height:n.h }]));
  Object.assign(origins.get('upper'), { y: 30, h: 100, height: 66 });
  Object.assign(origins.get('label'), { y: 360, height: 52 });
  const recovery = { origins, settings: { autoSpace: true } };
  const reply = once(worker, 'message');
  worker.postMessage({ edges: links, entries: original, recovery });
  const [repaired] = await reply;
  const sync = LGFRoutes.openGraph(links, original, recovery);
  assert.deepEqual(repaired.positions, sync.positions);
  assert.ok(repaired.positions.get('upper').y < repaired.positions.get('label').y);
  assert.deepEqual(repaired.conflicts, []);
  assert.deepEqual(repaired.routes.map(r => r.pieces), sync.routes.map(r => r.pieces));
  assert.ok(repaired.routes.every(r => !r.curve && !r.misaligned && r.points.length === 2));
});
