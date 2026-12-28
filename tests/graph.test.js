const { test } = require('node:test');
const assert = require('node:assert/strict');
global.window = global;
for (const script of ['formats', 'paths', 'routes', 'layout', 'radial', 'rooted-layout', 'canvas']) require('../' + script + '.js');

const box = (id, x, y, w = 130, h = 30) => ({ id, x, y, w, h, kind: 'text', label: id });
const edge = (from, to, options) => ({ id: from + '-' + to, kind: 'tree', from, to, ...options });
const entries = graph => graph.nodes.map(node => ({
  node, bounds: { left: node.x, top: node.y, right: node.x + node.w, bottom: node.y + node.h }
}));
const plan = graph => LGFRoutes.routeGraph(graph.edges, entries(graph));
function check(graph) {
  const { routes, conflicts } = plan(graph);
  assert.deepEqual(conflicts, []);
  assert.equal(routes.length, graph.edges.length);
  const boxes = entries(graph).map(({ node, bounds }) => ({ ...bounds, id: node.id }));
  for (const route of routes) {
    assert.deepEqual(route.pieces, LGFPaths.pieces(route.edge, route.points, route.curve, route.rounded));
  }
  const paths = routes.map(r => ({ id: r.id, pieces: r.pieces.concat(LGFRoutes.markers(r.edge, r.points)) }));
  assert.deepEqual(LGFPaths.audit(paths, boxes, 1.6), []);
  return routes;
}

test('Resolving a dense column preserves remote positions, sibling order and all paths on repeat', () => {
  const nodes = [box('hub', 0, 0), box('far', 2400, 100)];
  const edges = [];
  for (let i = 0; i < 16; i++) {
    nodes.push(box('item' + i, 520 + i % 3 * 9, (i - 8) * 25));
    edges.push(edge('hub', 'item' + i));
  }
  const graph = { nodes, edges };
  const deltas = LGFLayout.formatNodes(graph);
  assert.ok(!deltas.has('far'));
  LGFCanvas.moveNodes(graph, deltas);
  assert.equal(LGFLayout.formatNodes(graph).size, 0);
  for (let i = 3; i < nodes.length; i++) assert.ok(nodes[i].y - nodes[i-1].y >= 61.99);
  const routes = check(graph);
  const extra = box('new', 0, 0);
  Object.assign(extra, LGFLayout.planInsertion(graph, 'hub', [extra], [], routes));
  nodes.push(extra);
  edges.push(edge('hub', 'new'));
  check(graph);
});

test('A selected repair respects locks and leaves unselected coordinates alone', () => {
  const graph = { nodes: [box('a', 0, 0), { ...box('b', 40, 0), locked: true }, box('c', 70, 0)], edges: [] };
  graph.nodes[2].x = 180;
  const deltas = LGFLayout.formatNodes(graph, new Set(['a', 'b']));
  assert.deepEqual([...deltas.keys()], ['a']);
  LGFCanvas.moveNodes(graph, deltas);
  check(graph);
});

test('Reroute a crossing and keep a moved image clear of both connectors', () => {
  const graph = { nodes: [box('a', 0, 0), box('b', 500, 300), box('c', 0, 300), box('d', 500, 0),
    { ...box('e', 230, 128, 120, 72), kind: 'image' }], edges: [edge('a', 'b'), edge('c', 'd')] };
  check(graph);
  LGFCanvas.moveNodes(graph, new Map([['e', { x: 40, y: -105 }]]));
  check(graph);
  graph.edges[1].waypoints = [{ x: 300, y: 60 }];
  check(graph);
});

test('Overlapping pinned geometry and unprovable free endpoints are reported', () => {
  const graph = { nodes: [box('a', 0, 0), box('b', 20, 15)], edges: [] };
  assert.ok(plan(graph).conflicts.length);
  const fixed = (id, x, y) => ({ id, freeFrom: { x, y }, freeTo: { x: 100, y: 100 }, locked: true });
  assert.ok(plan({ nodes: [], edges: [fixed('x', 20, 10), fixed('y', 10, 30)] }).conflicts.length);
  assert.ok(plan({ nodes: [], edges: [{ id: 'missing' }] }).conflicts.length);
});

test('Recover only untouched continuation text once, and retain authored bends and future moves', () => {
  const first = { ...box('title', 750, 200), source: { type: 'text', x: 20, y: 50,
    width: 125, height: 25, originalText: 'title\nbody' } };
  const more = { ...box('body', 910, 200), continuationOf: 'title' };
  const graph = { nodes: [first, more, box('other', 550, 150)], extras: { source: 'excalidraw' },
    edges: [edge('title','body',{ textContinuation: true }), edge('title','other',{
      layoutPath: { points: [] }, source: { x: 80, y: 90, type: 'arrow', points: [[0,0], [100,30], [460,60]] }
    })] };
  const restored = LGFRootedLayout.restoreDrawing(graph);
  assert.equal(restored.nodes.length, 2);
  assert.equal(restored.nodes[0].body, 'body');
  assert.equal(restored.nodes[0].x, 20);
  assert.equal(restored.edges[0].points[1].x, 180);
  restored.nodes[0].x = 90;
  assert.equal(LGFRootedLayout.restoreDrawing(restored).nodes[0].x, 90);
  more.label = 'Changed';
  assert.equal(LGFRootedLayout.restoreDrawing(graph).nodes.length, 3);
  assert.equal(graph.nodes[0].x, 750);
});

test('Imported detours yield to a direct connection without erasing source or hand edits', () => {
  const points = [{ x: 140, y: 15 }, { x: 260, y: 220 }, { x: 420, y: 220 }, { x: 590, y: 15 }];
  const arrow = edge('a', 'b', { points, source: { type: 'arrow', points: points.map(p => [p.x, p.y]) } });
  const graph = { nodes: [box('a', 0, 0), box('b', 600, 0)], edges: [arrow] };
  const original = structuredClone(graph);
  const [direct] = check(graph);
  assert.equal(direct.points.length, 2);
  assert.equal(direct.rerouted, true);
  assert.deepEqual(graph, original);
  for (const override of [{ manualRoute: true }, { locked: true }, { style: { elbowed: true } }]) {
    const [drawn] = check({ ...graph, edges: [{ ...arrow, ...override }] });
    assert.deepEqual(drawn.points.slice(1, -1), points.slice(1, -1));
  }
  const bend = [{ x: 310, y: -125 }];
  assert.deepEqual(check({ ...graph, edges: [{ ...arrow, waypoints: bend }] })[0].points.slice(1, -1), bend);
});

test('The direct route slides along a label before resorting to an arc', () => {
  const graph = { nodes: [box('a', 0, 0, 80, 40), box('b', 500, 0, 80, 40),
    box('caption', 260, 24, 45, 85)], edges: [edge('a', 'b')] };
  const [path] = check(graph);
  assert.deepEqual(path.pieces.map(p => p.length), [2]);
  assert.ok(!LGFPaths.intersectsBox(path.points, entries(graph)[2].bounds, 6));
  const [a, b] = path.points;
  assert.ok(LGFPaths.intersectsBox([b, { x: b.x + (b.x - a.x) / 12, y: b.y + (b.y - a.y) / 12 }],
    entries(graph)[1].bounds));
});

test('A blocked connection uses at most two smooth spans and goes straight once clear', () => {
  for (const obstacle of [box('art', 230, -40, 100, 120), box('art', 210, -120, 200, 300)]) {
    const graph = { nodes: [box('a', 0, 0, 80, 40), box('b', 500, 0, 80, 40),
      { ...obstacle, kind: 'image' }], edges: [edge('a', 'b')] };
    const [r] = check(graph);
    assert.ok(r.curve && r.pieces.length <= 2);
    assert.ok(r.pieces.every(p => p.length === 4));
    if (r.pieces.length === 2) {
      const [p, mid, q] = r.points.slice(2, 5);
      const u = { x: mid.x - p.x, y: mid.y - p.y }, v = { x: q.x - mid.x, y: q.y - mid.y };
      assert.ok(Math.abs(u.x * v.y - u.y * v.x) < 1e-6);
      assert.ok(u.x * v.x + u.y * v.y > 0);
    }
    const before = LGFCanvas.plan(graph);
    assert.ok(before.hints.size);
    const again = LGFCanvas.plan(graph, undefined, before.hints);
    assert.deepEqual(again.routes[0].pieces, r.pieces);
    graph.nodes[2].y = 280;
    const open = LGFCanvas.plan(graph, undefined, again.hints);
    assert.deepEqual(open.conflicts, []);
    assert.equal(open.routes[0].points.length, 2);
    assert.deepEqual(open.routes[0].pieces, check(graph)[0].pieces);
  }
});

test('Routing hints never override an intervening new obstacle', () => {
  const graph = { nodes: [box('a', 0, 0, 80, 40), box('b', 500, 0, 80, 40),
    box('art', 230, -40, 100, 120)], edges: [edge('a', 'b')] };
  const before = LGFCanvas.plan(graph);
  const [a, b, c, d] = before.routes[0].points;
  const y = (a.y + 3 * b.y + 3 * c.y + d.y) / 8;
  graph.nodes[2].y = y < 0 ? y - 20 : y - 100;
  const after = LGFCanvas.plan(graph, undefined, before.hints);
  assert.deepEqual(after.conflicts, []);
  assert.notDeepEqual(after.routes[0].pieces, before.routes[0].pieces);
  assert.deepEqual(after.routes[0].pieces, check(graph)[0].pieces);
});

function obstructedBranch() {
  return { nodes: [box('top',0,0,90), box('bottom',0,450,90), box('label',-20,150,132),
    box('left',-150,155,52), box('remote',850,212)],
    edges: [edge('top','bottom'), edge('left','label')], settings: { autoSpace: true } };
}

test('Adding a blocked branch makes a straight, fully checked connection without moving other groups', () => {
  const graph = obstructedBranch();
  const start = structuredClone(graph);
  const before = { ...start, edges: start.edges.slice(1) };
  const pending = plan(graph);
  assert.ok(pending.routes[0].curve);
  const adjustment = LGFCanvas.straighten(graph, pending, before);
  assert.deepEqual(graph, start);
  assert.ok(adjustment.deltas.size);
  assert.ok(!adjustment.deltas.has('top') && !adjustment.deltas.has('remote'));
  LGFCanvas.moveNodes(graph, adjustment.deltas);
  const routes = check(graph);
  for (const r of routes) {
    assert.deepEqual(r.pieces.map(p => p.length), [2]);
    assert.ok(!r.misaligned);
  }
  assert.deepEqual(routes.map(r => r.points), adjustment.plan.routes.map(r => r.points));
  assert.equal(LGFCanvas.straighten(graph, plan(graph)), undefined);
});

test('Boxed straightening can move only the selected obstacle, and an unrelated edit leaves it alone', () => {
  const graph = obstructedBranch(), before = structuredClone(graph);
  graph.nodes.at(-1).y += 40;
  const pending = plan(graph);
  assert.equal(LGFCanvas.straighten(graph, pending, before), undefined);
  assert.equal(LGFCanvas.straighten(graph, pending, null, new Set(['remote'])), undefined);
  const selection = new Set(['label']);
  const adjustment = LGFCanvas.straighten(graph, pending, null, selection);
  assert.deepEqual([...adjustment.deltas.keys()], ['label']);
  LGFCanvas.moveNodes(graph, adjustment.deltas);
  assert.ok(check(graph).every(r => r.points.length === 2 && !r.misaligned));
});

test('Automatic spacing protects manual anchors and rejects a failed straightening attempt', () => {
  for (const attrs of [{ handPlaced: true }, { locked: true }, { source: { locked: true } },
    { spoke: { x: 0, y: .5 } }, { frameId: 'frame' }]) {
    const graph = obstructedBranch();
    Object.assign(graph.nodes[2], attrs);
    const initial = structuredClone(graph);
    assert.equal(LGFCanvas.straighten(graph, plan(graph), null, new Set(['label'])), undefined);
    assert.deepEqual(graph, initial);
  }
  const graph = obstructedBranch();
  graph.edges[1].waypoints = [{ x: -62, y: 128 }];
  assert.equal(LGFLayout.straighten(graph, { focus: new Set(['top-bottom']), scope: new Set(['label']) }).size, 0);
});

test('A legacy layout recovers a straight fan after text grew across its spokes', t => {
  const graph = { nodes: [box('base',-60,-15,120), box('north',9,-482,77), box('tip',-58,-578,53),
    box('west',-182,-427,190), box('short',5,-128,76), box('side',161,-175,84),
    box('near',-6,-192,99), box('east',213,-287,87), box('upper',68,-278,94),
    { ...box('fixed',980,450), handPlaced: true }],
    edges: [edge('base','north'),edge('north','tip'),edge('base','west'),edge('base','short'),
      edge('base','side'),edge('side','near'),edge('side','east'),edge('side','upper'),edge('east','fixed')],
    extras: { source: 'excalidraw' }, settings: { autoSpace: true } };
  const stored = new Map(graph.nodes.map(n => [n.id, [n.x,n.y,n.w,n.h,0]]));
  for (const e of graph.edges) e.layoutPath = { from: stored.get(e.from), to: stored.get(e.to) };
  for (const n of graph.nodes) n.h += 24;
  const initial = structuredClone(graph);
  const prior = global.LGFText;
  global.LGFText = { baseSize: () => 18, preferredBox: n => ({ w: n.w, h: 30 }) };
  t.after(() => { global.LGFText = prior; });
  const recovery = LGFRootedLayout.savedSpacing(graph, new Map());
  const result = LGFRoutes.openGraph(graph.edges, entries(graph), recovery);
  assert.deepEqual(graph, initial);
  assert.deepEqual(result.conflicts, []);
  assert.ok(!result.positions.has('fixed'));
  for (const n of graph.nodes) Object.assign(n, result.positions.get(n.id));
  assert.deepEqual(graph.nodes.at(-1), initial.nodes.at(-1));
  const reopened = check(graph);
  assert.ok(reopened.every(r => r.points.length === 2 && !r.misaligned));
  assert.deepEqual(reopened.map(r => r.pieces), result.routes.map(r => r.pieces));
  graph.settings.autoSpace = false;
  assert.equal(LGFRootedLayout.savedSpacing(graph), undefined);
  graph.settings.autoSpace = true;
  graph.extras.drawingLayout = 3;
  assert.equal(LGFRootedLayout.savedSpacing(graph), undefined);
});

test('A clear stored drawing keeps its current coordinates even when older paths carry stale positions', () => {
  const graph = { nodes: [box('a',0,0), box('b',480,0)], edges: [edge('a','b')] };
  const origins = new Map([['b', { x: 230, y: 300, w: 80, h: 30, width: 130, height: 30 }]]);
  assert.deepEqual(LGFRoutes.openGraph(graph.edges, entries(graph), { origins }), plan(graph));
});

test('Tightening translates a branch as a unit and keeps a safe gap to an unrelated image', () => {
  const a = box('a', 0, 0), b = box('b', 1300, 0), c = box('c', 1510, 0);
  const image = { ...box('img', 880, 0, 170, 80), kind: 'image' };
  const g = { nodes: [a, b, c, image], edges: [edge('a','b'), edge('b','c')] };
  const move = () => LGFLayout.tightenBranches(g, LGFLayout.formatNodes(g));
  assert.equal(LGFLayout.tightenBranches(g, new Map(), new Set(['a','b'])).size, 0);
  c.locked = true;
  assert.equal(move().size, 0);
  delete c.locked;
  const deltas = move();
  assert.deepEqual(deltas.get('b'), deltas.get('c'));
  assert.equal(deltas.size, 2);
  LGFCanvas.moveNodes(g, deltas);
  assert.ok(b.x < 1300 && b.x - (image.x + image.w) >= 68);
  assert.equal(LGFLayout.formatNodes(g).size, 0);
  check(g);
});

test('A crowded column becomes a compact ring of straight spokes without changing graph order', () => {
  const nodes = [box('hub', 0, 0)];
  const edges = [];
  for (let i = 0; i < 6; i++) {
    nodes.push(box('row' + i, 820 + i * 4, 80 * i - 200));
    edges.push(edge('hub', 'row' + i));
  }
  const graph = { nodes, edges };
  const deltas = LGFLayout.tightenBranches(graph, new Map());
  LGFCanvas.moveNodes(graph, deltas);
  const order = edges.map(e => e.id);
  const radial = LGFRadial.arrange(graph, { routes: check(graph) });
  LGFRadial.apply(graph, radial);
  assert.equal(radial.size, 6);
  assert.equal(nodes[0].x, 0);
  assert.deepEqual(edges.map(e => e.id), order);
  const routes = check(graph);
  assert.ok(routes.every(r => r.points.length === 2));
  const ends = routes.map(r => r.points[1]);
  const radii = ends.map(p => Math.hypot(p.x - 65, p.y - 15));
  assert.ok(Math.max(...radii) - Math.min(...radii) < .01);
  assert.ok(Math.max(...radii) < 180);
  const angles = ends.map(p => Math.atan2(p.y - 15, p.x - 65)).sort((a, b) => a - b);
  for (let i = 1; i < angles.length; i++) assert.ok(Math.abs(angles[i] - angles[i-1] - Math.PI / 3) < .01);
  assert.equal(LGFRadial.arrange(graph, { routes }).size, 0);
  assert.equal(LGFLayout.formatNodes(graph).size, 0);
});

test('Successive additions and a longer name keep short straight connections and a stable parent', () => {
  const graph = { nodes: [box('root', 0, 0, 150, 46), box('far', -2000, 800)], edges: [], settings: { autoSpace: true } };
  const anchors = structuredClone(graph.nodes);
  let routes = [];
  for (let i = 0; i < 16; i++) {
    const node = box('item' + i, 0, 0, 150, 48);
    graph.nodes.push(node);
    graph.edges.push(edge('root', node.id));
    const positions = LGFRadial.arrange(graph, { fresh: new Set([node.id]), routes });
    assert.ok(positions.has(node.id));
    LGFRadial.apply(graph, positions);
    routes = check(graph);
    assert.ok(routes.every(r => r.points.length === 2));
    assert.deepEqual(graph.nodes.slice(0, 2), anchors);
    assert.equal(LGFLayout.repairSpacing(graph, [node.id]).size, 0);
  }
  const left = graph.nodes.find(n => n.spoke?.x === 1 && n.spoke.y === .5);
  const tip = LGFRadial.tip(left);
  LGFRadial.resize(left, { w: 410, h: 48 });
  assert.deepEqual(LGFRadial.tip(left), tip);
  const roundTrip = LGFFormats.normalizeGraph(JSON.parse(LGFFormats.serializeGraph(graph)));
  assert.deepEqual(check(roundTrip).map(r => r.pieces), check(graph).map(r => r.pieces));
});

test('A local fan leaves locked, hand-positioned, cross-linked and out-of-scope siblings where they are', () => {
  const hub = box('hub', 0, 0);
  const fixed = [box('pin', -530, -220), box('dragged', -580, 200), box('link', -670, 0), box('unselected', 0, -540)];
  fixed[0].locked = true;
  fixed[1].handPlaced = true;
  const leaves = Array.from({ length: 5 }, (_, i) => box('leaf' + i, 790, i * 90 - 180));
  const graph = { nodes: [hub, ...fixed, ...leaves, box('other', -1080, 0)],
    edges: [...fixed, ...leaves].map(n => edge('hub', n.id)).concat(edge('link', 'other', { kind: 'link' })) };
  const old = structuredClone(fixed);
  const scope = new Set(graph.nodes.filter(n => n.id !== 'unselected').map(n => n.id));
  const positions = LGFRadial.arrange(graph, { scope, routes: check(graph) });
  assert.equal(positions.size, leaves.length);
  LGFRadial.apply(graph, positions);
  assert.deepEqual(fixed, old);
  check(graph);
});

test('A ring reserves the actual incoming curve, and a longer label can move to a clear opening', () => {
  const hub = box('hub', 0, 0), child = box('child', 0, 0, 92);
  const graph = { nodes: [hub, box('source', -820, 0), box('top', 390, -480), box('bottom', 390, 480)],
    edges: [edge('source','hub',{ waypoints: [{ x: 65, y: -300 }] }), edge('top','bottom')],
    settings: { autoSpace: true } };
  const prior = check(graph);
  graph.nodes.push(child);
  graph.edges.push(edge('hub','child'));
  const positions = LGFRadial.arrange(graph, { fresh: new Set(['child']), routes: prior });
  assert.ok(positions.has('child'));
  LGFRadial.apply(graph, positions);
  const routes = check(graph);
  assert.equal(routes.at(-1).points.length, 2);
  assert.ok(child.x > hub.x + hub.w);
  LGFRadial.resize(child, { w: 380, h: 88 });
  const blocked = () => routes[1].pieces.some(piece => LGFPaths.intersectsBox(piece, entries(graph).at(-1).bounds, 14));
  assert.ok(blocked());
  LGFRadial.refit(graph, child, routes);
  assert.ok(!blocked());
  assert.equal(check(graph).at(-1).points.length, 2);
});

test('A crowded rename keeps its position until the alternate placement is needed', () => {
  const child = { ...box('child', 220, 0, 90), spoke: { x: 0, y: .5 } };
  const fixed = [box('hub', 0, 0), { ...box('pin', -152, 0), locked: true }, box('other', 390, 0)];
  const graph = { nodes: [...fixed, child], edges: [edge('hub', 'child')], settings: { autoSpace: true } };
  const before = structuredClone(fixed);
  const routes = check(graph);
  LGFRadial.resize(child, { w: 380, h: 54 });
  const resized = structuredClone(child);
  const retry = LGFRadial.refit(graph, child, routes);
  assert.deepEqual(child, resized);
  assert.equal(typeof retry, 'function');
  retry();
  assert.deepEqual(fixed, before);
  assert.equal(LGFRadial.tip(child), null);
  assert.equal(check(graph)[0].points.length, 2);
});

const radians = deg => deg * Math.PI / 180;
const polar = (point, axis) => {
  const turn = Math.atan2(point.y, point.x) - axis;
  return Math.atan2(Math.sin(turn), Math.cos(turn));
};

function checkFan(graph, axis, count) {
  const routes = check(graph).filter(r => r.edge.from === 'hub');
  assert.equal(routes.length, count);
  const tips = routes.map(route => {
    assert.equal(route.points.length, 2);
    const end = route.points[1], anchor = LGFRadial.tip(route.to);
    assert.ok(route.to.spoke.fan && Math.hypot(end.x - anchor.x, end.y - anchor.y) < .001);
    return end;
  });
  const radii = tips.map(p => Math.hypot(p.x, p.y));
  assert.ok(Math.max(...radii) - Math.min(...radii) < .001);
  const angles = tips.map(p => polar(p, axis));
  assert.ok(angles.every(a => Math.abs(a) < Math.PI / 2));
  const pitch = angles[1] - angles[0];
  assert.ok(Math.abs(Math.abs(pitch) * (count - 1) - radians(160)) < .001);
  for (let i = 1; i < count; i++) assert.ok(Math.abs(angles[i] - angles[i - 1] - pitch) < .001);
  return tips;
}

test('Two to six short siblings form a stable outward 160 degree fan in every quadrant', () => {
  for (const degrees of [0, 35, 90, 134, 180, 225, 270, 330]) {
    const axis = radians(degrees);
    const graph = { nodes: [box('root', -65 - 600 * Math.cos(axis), -15 - 600 * Math.sin(axis)),
      box('hub', -65, -15)], edges: [edge('root', 'hub')], settings: { autoSpace: true } };
    const fixed = structuredClone(graph.nodes);
    for (let i = 1; i <= 6; i++) {
      const routes = check(graph);
      const node = box('leaf' + i, 0, 0, i % 2 ? 82 : 115, 28);
      graph.nodes.push(node);
      graph.edges.push(edge('hub', node.id));
      LGFRadial.apply(graph, LGFRadial.arrange(graph, { fresh: new Set([node.id]), routes }));
      if (i === 1) continue;
      checkFan(graph, axis, i);
      assert.equal(LGFRadial.arrange(graph, { routes: check(graph) }).size, 0);
      assert.equal(LGFLayout.repairSpacing(graph, [node.id]).size, 0);
      assert.deepEqual(graph.nodes.slice(0, 2), fixed);
    }
  }
});

test('A bent incoming arrow orients the fan by its final approach, with oblique tips near facing corners', () => {
  const graph = { nodes: [box('root', -650, -15), box('hub', -65, -15)],
    edges: [edge('root', 'hub', { waypoints: [{ x: 0, y: -270 }] })] };
  const routes = check(graph), fresh = new Set();
  for (let i = 0; i < 4; i++) {
    const id = 'item' + i;
    graph.nodes.push(box(id, 0, 0, 112, 28));
    graph.edges.push(edge('hub', id));
    fresh.add(id);
  }
  LGFRadial.apply(graph, LGFRadial.arrange(graph, { fresh, routes }));
  const tips = checkFan(graph, Math.PI / 2, 4);
  tips.forEach((tip, i) => {
    const child = graph.nodes[i + 2];
    assert.ok(Math.hypot(tip.x - (tip.x < 0 ? child.x + child.w : child.x), tip.y - child.y) < 15);
  });
  assert.deepEqual(check(graph)[0].points, routes[0].points);
});

test('Resizing a fan label holds its corner and a crowded rename keeps the same sibling order', () => {
  const graph = { nodes: [box('parent', -590, -15), box('hub', -48, -18, 96, 36)],
    edges: [edge('parent', 'hub')], settings: { autoSpace: true } };
  const leaves = [95, 84, 93, 96, 50, 85].map((w, i) => box('n' + i, 0, 0, w, 28));
  graph.nodes.push(...leaves);
  graph.edges.push(...leaves.map(n => edge('hub', n.id)));
  LGFRadial.apply(graph, LGFRadial.arrange(graph, { fresh: new Set(leaves.map(n => n.id)) }));
  const routes = check(graph);
  const last = leaves.at(-1), tip = LGFRadial.tip(last), left = last.x;
  LGFRadial.resize(last, { w: 250, h: 36 });
  assert.ok(Math.hypot(tip.x - LGFRadial.tip(last).x, tip.y - LGFRadial.tip(last).y) < .001);
  assert.ok(Math.abs(last.x - left) < .001);
  LGFRadial.refit(graph, last, routes);
  const tips = checkFan(graph, 0, 6);
  assert.ok(tips[0].y < tips.at(-1).y);
  const restored = LGFFormats.normalizeGraph(JSON.parse(LGFFormats.serializeGraph(graph)));
  assert.deepEqual(checkFan(restored, 0, 6), tips);
});

test('A fan-only format leaves larger groups, pictures, paragraphs and hand-placed siblings untouched', () => {
  const nodes = [box('hub', -65, -15), box('parent', -600, -15)];
  const graph = { nodes, edges: [edge('parent', 'hub')] };
  const add = (i, props = {}) => {
    const id = 'kid' + i;
    nodes.push({ ...box(id, 640, 110 * i, 110, 30), ...props });
    graph.edges.push(edge('hub', id));
  };
  for (let i = 0; i < 4; i++) add(i);
  const format = () => LGFRadial.arrange(graph, { fansOnly: true });
  assert.equal(format().size, 4);
  nodes.at(-1).kind = 'image';
  assert.equal(format().size, 0);
  Object.assign(nodes.at(-1), { kind: 'text', h: 180 });
  assert.equal(format().size, 0);
  Object.assign(nodes.at(-1), { h: 30, handPlaced: true });
  assert.equal(format().has('kid3'), false);
  for (let i = 4; i < 7; i++) add(i);
  assert.equal(format().size, 0);
});

test('Font spacing keeps the root and pinned items fixed and restores relative positions', () => {
  const graph = { nodes: [box('root', 10, 20), box('n', 250, 20, 160, 42), { ...box('pin', 740, 260), locked: true }],
    edges: [edge('root','n')] };
  const original = structuredClone(graph);
  LGFCanvas.moveNodes(graph, LGFLayout.scaleSpacing(graph, 1.5));
  assert.deepEqual(graph.nodes[0], original.nodes[0]);
  assert.deepEqual(graph.nodes[2], original.nodes[2]);
  assert.ok(graph.nodes[1].x > original.nodes[1].x);
  LGFCanvas.moveNodes(graph, LGFLayout.scaleSpacing(graph, 2/3));
  assert.deepEqual(graph, original);
  check(graph);
});
