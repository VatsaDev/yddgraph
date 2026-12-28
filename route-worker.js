'use strict';

self.window = self;
importScripts('./paths.js?v=1', './layout.js?v=10', './radial.js?v=2', './routes.js?v=12');

self.onmessage = ({ data: { edges, entries, recovery } }) => {
  const plan = LGFRoutes.openGraph(edges, entries, recovery);
  const routes = plan.routes.map(({ edge, from, to, ...route }) => route);
  self.postMessage({ ...plan, routes });
};
