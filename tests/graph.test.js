const { test } = require('node:test');
const assert = require('node:assert/strict');
global.window = global;
for (const script of ['formats', 'paths', 'routes', 'layout', 'rooted-layout', 'canvas']) require('../' + script + '.js');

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
