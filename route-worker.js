'use strict';

self.window = self;
importScripts('./paths.js?v=1', './layout.js?v=9', './radial.js?v=1', './routes.js?v=11');

self.onmessage = ({ data: { edges, entries } }) => {
  const plan = LGFRoutes.routeGraph(edges, entries);
  const routes = plan.routes.map(({ edge, from, to, ...route }) => route);
  self.postMessage({ ...plan, routes });
};
