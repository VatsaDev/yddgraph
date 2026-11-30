(() => {
  'use strict';

  const invalidEdge = edge => edge.from == null || edge.to == null || edge.from === edge.to;
  const locked = item => item.locked ?? item.source?.locked;
  const frame = node => node.kind === 'frame' || node.kind === 'magicframe';
  const original = node => node.source?.type && Number.isFinite(node.source.x) && Number.isFinite(node.source.y)
    ? { x: node.source.x, y: node.source.y, w: node.source.width || node.w, h: node.source.height || node.h } : null;
  const center = box => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
  const geometry = node => [node.x, node.y, node.w, node.h, Number(node.style?.angle) || 0];

  function forest(graph) {
    const nodes = new Map(graph.nodes.filter(node => !frame(node)).map(node => [node.id, node]));
    const directed = window.LGFLayout.hierarchy({ nodes: [...nodes.values()], edges: graph.edges });
    const adjacent = new Map([...nodes].map(([id]) => [id, []]));
    for (const edge of graph.edges) {
      if (invalidEdge(edge) || !adjacent.has(edge.from) || !adjacent.has(edge.to)) continue;
      adjacent.get(edge.from).push(edge);
      adjacent.get(edge.to).push(edge);
    }
    const order = [...nodes.values()].sort((a, b) => {
      const score = node => Number(node.kind === 'root') * 1e5 +
        (directed.parent.has(node.id) ? 0 : 1e3 + (directed.children.get(node.id)?.length || 0));
      return score(b) - score(a);
    });
    const visited = new Set();
    const components = [];
    const children = new Map();
    const parent = new Map();
    const edges = new Map();
    for (const root of order) {
      if (visited.has(root.id)) continue;
      const ids = [root.id];
      visited.add(root.id);
      for (let index = 0; index < ids.length; index++) {
        const id = ids[index];
        const neighbors = adjacent.get(id).slice().sort((a, b) => Number(b.kind === 'tree') - Number(a.kind === 'tree'));
        for (const edge of neighbors) {
          const child = edge.from === id ? edge.to : edge.from;
          if (visited.has(child)) continue;
          visited.add(child);
          ids.push(child);
          parent.set(child, id);
          edges.set(child, edge);
          if (!children.has(id)) children.set(id, []);
          children.get(id).push(child);
        }
      }
      components.push(ids);
    }
    components.sort((a, b) => b.length - a.length);
    return { components, nodes, parent, children, edges };
  }

  function distanceBetween(a, b) {
    return Math.hypot(Math.max(a.x - b.x - b.w, b.x - a.x - a.w, 0),
      Math.max(a.y - b.y - b.h, b.y - a.y - a.h, 0));
  }

  function rootOrphans(graph) {
    if (graph.extras?.source !== 'excalidraw') return [];
    const tree = forest(graph);
    if (tree.components.length < 2 || tree.components[0].length < 2) return [];
    const originalNodes = new Map([...tree.nodes].map(([id, node]) => [id, original(node)]).filter(([, box]) => box));
    const usedIds = new Set(graph.edges.map(edge => edge.id));
    const attached = new Set(tree.components[0]);
    const inferred = [];
    for (const component of tree.components.slice(1)) {
      const [child] = component;
      const box = originalNodes.get(child);
      if (!box) continue;
      const nearby = [...attached].filter(id => originalNodes.has(id)).map(id => ({
        id, distance: distanceBetween(box, originalNodes.get(id)),
      })).sort((a, b) => a.distance - b.distance).slice(0, 6);
      const votes = new Map();
      for (const [index, sample] of nearby.entries()) {
        const weight = 1 / (85 + sample.distance) / (1 + index * .2);
        const parent = tree.parent.get(sample.id);
        const hub = tree.children.has(sample.id) ? sample.id : parent;
        if (!hub) continue;
        votes.set(hub, (votes.get(hub) || 0) + weight);
        if (parent && parent !== hub) votes.set(parent, (votes.get(parent) || 0) + weight * .35);
      }
      const from = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] || tree.components[0][0];
      let id = 'layout-parent:' + child;
      while (usedIds.has(id)) id += ':';
      usedIds.add(id);
      inferred.push({ id, from, to: child, kind: 'tree', label: '', color: '#656565', inferred: 'original-position' });
      tree.parent.set(child, from);
      for (const member of component) attached.add(member);
    }
    return inferred;
  }

  function directedEdges(graph) {
    const tree = forest(graph);
    const overrides = new Map();
    for (const [child, edge] of tree.edges) {
      if (locked(edge)) continue;
      if (edge.to === child) {
        if (edge.kind !== 'tree') overrides.set(edge.id, { ...edge, kind: 'tree' });
      } else {
        const style = edge.style || { endArrowhead: 'arrow' };
        const reverse = points => points?.slice().reverse();
        overrides.set(edge.id, { ...edge, from: edge.to, to: edge.from, kind: 'tree',
          style: { ...style, startArrowhead: style.endArrowhead, endArrowhead: style.startArrowhead },
          points: reverse(edge.points), waypoints: reverse(edge.waypoints),
          anchors: edge.anchors && { from: edge.anchors.to, to: edge.anchors.from },
          freeFrom: edge.freeTo, freeTo: edge.freeFrom, layoutPath: undefined });
      }
    }
    return overrides;
  }

  const tau = Math.PI * 2;
  const padding = amount => ({ x: amount, y: amount });
  const segmentBox = (a, b, id, pad = 0) => ({ id, x: Math.min(a.x,b.x)-pad, y: Math.min(a.y,b.y)-pad,
    right: Math.max(a.x,b.x)+pad, bottom: Math.max(a.y,b.y)+pad });
  const side = (a,b,c) => (b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x);

  function segmentsMeet(a,b,c,d) {
    if (Math.max(a.x,b.x) < Math.min(c.x,d.x)-1e-7 || Math.max(c.x,d.x) < Math.min(a.x,b.x)-1e-7 ||
        Math.max(a.y,b.y) < Math.min(c.y,d.y)-1e-7 || Math.max(c.y,d.y) < Math.min(a.y,b.y)-1e-7) return false;
    const sign = value => Math.abs(value) < 1e-7 ? 0 : Math.sign(value);
    return sign(side(a,b,c))*sign(side(a,b,d)) <= 0 && sign(side(c,d,a))*sign(side(c,d,b)) <= 0;
  }

  function hitsBox(a,b,box,pad) {
    let low = 0, high = 1;
    for (const [start,end,min,max] of [[a.x,b.x,box.x-pad,box.right+pad],[a.y,b.y,box.y-pad,box.bottom+pad]]) {
      const d = end-start;
      if (Math.abs(d) < 1e-9) {
        if (start < min || start > max) return false;
        continue;
      }
      const enter = (min-start)/d, exit = (max-start)/d;
      low = Math.max(low,Math.min(enter,exit));
      high = Math.min(high,Math.max(enter,exit));
      if (low > high) return false;
    }
    return true;
  }

  function random(id, seed) {
    let hash = seed;
    for (const letter of id) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619);
    hash = Math.imul(hash ^ hash >>> 16, 0x85ebca6b);
    return ((hash ^ hash >>> 13) >>> 0) / 4294967296;
  }

  function shapeBounds(points, id) {
    return {
      id, x: Math.min(...points.map(p => p.x)), y: Math.min(...points.map(p => p.y)),
      right: Math.max(...points.map(p => p.x)), bottom: Math.max(...points.map(p => p.y)),
    };
  }

  function hullsMeet(a, b) {
    const contained = (point, hull) => {
      if (hull.length < 3) return false;
      const directions = hull.map((end, i) => side(hull[(i + hull.length - 1) % hull.length], end, point));
      return directions.every(value => value >= -1e-8) || directions.every(value => value <= 1e-8);
    };
    return a.some((end, i) => b.some((other, j) =>
      segmentsMeet(a[(i + a.length - 1) % a.length], end, b[(j + b.length - 1) % b.length], other))) ||
      contained(a[0], b) || contained(b[0], a);
  }

  function easePaths(graph, paths, nodeBoxes) {
    const index = window.LGFLayout.spatialIndex();
    const boxIndex = window.LGFLayout.spatialIndex();
    for (const box of nodeBoxes.values()) boxIndex.add(box);
    const hulls = new Map();
    for (const [id, path] of paths) {
      const hull = { ...shapeBounds(path.points, id), points: path.points };
      hulls.set(id, hull);
      index.add(hull);
    }
    const interpolate = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    function outside(point, box, controls) {
      return [[point.x, box.x, -1, 'x'], [point.x, box.right, 1, 'x'],
        [point.y, box.y, -1, 'y'], [point.y, box.bottom, 1, 'y']].some(([value, boundary, sign, axis]) =>
        Math.abs(value - boundary) < 1e-6 && controls.every(control => (control[axis] - boundary) * sign >= -1e-7));
    }
    for (const edge of graph.edges) {
      const path = paths.get(edge.id);
      if (!path) continue;
      const [a, d] = path.points;
      const dx = d.x - a.x, dy = d.y - a.y, length = Math.hypot(dx, dy);
      if (length < 260) continue;
      const bend = Math.min(length * .09, length < 600 ? 24 : 47);
      for (const amount of [.9, -.9, .46, -.46, .18, -.18]) {
        const shift = bend * amount;
        const b = { x: a.x + dx * .33 - dy / length * shift, y: a.y + dy * .33 + dx / length * shift };
        const c = { x: a.x + dx * .67 - dy / length * shift, y: a.y + dy * .67 + dx / length * shift };
        const points = [a, b, c, d];
        if (!outside(a, nodeBoxes.get(edge.from), [b, c, d]) || !outside(d, nodeBoxes.get(edge.to), [a, b, c])) continue;
        const box = shapeBounds(points, edge.id);
        if (index.overlaps(box, padding(.2)).some(other => hullsMeet(points, other.points))) continue;
        if (boxIndex.overlaps({ ...box, id: null }, padding(.5)).some(other => {
          if (other.id === edge.from || other.id === edge.to) return false;
          const { x, y, right, bottom } = other;
          return hullsMeet(points, [{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }]);
        })) continue;
        const hull = { ...box, points };
        index.remove(hulls.get(edge.id));
        index.add(hull);
        if (length < 600) path.points = points;
        else {
          const ab = interpolate(a,b,.5), bc = interpolate(b,c,.5), cd = interpolate(c,d,.5);
          const left = interpolate(ab,bc,.5), right = interpolate(bc,cd,.5);
          path.points = [a, ab, left, interpolate(left,right,.5), right, cd, d];
        }
        path.curve = true;
        break;
      }
    }
  }

  function clusteredOrbit(graph, { outwardBearing = null, refine = true } = {}) {
    const tree=forest(graph);
    if(!tree.edges.size || [...tree.nodes.values()].some(locked) || graph.edges.some(locked))return null;
    const gap=Math.max(12,graph.settings?.nodeGap??32);
    const pitch=Math.max(24,(graph.settings?.levelGap??68)*.64);
    const rootPositions=new Map(),paths=new Map(),finalBoxes=new Map();
    const dimensions=new Map([...tree.nodes].map(([id,node])=>{
      const angle=Number(node.style?.angle)||0;
      return [id,{w:Math.abs(Math.cos(angle))*node.w+Math.abs(Math.sin(angle))*node.h,
        h:Math.abs(Math.sin(angle))*node.w+Math.abs(Math.cos(angle))*node.h}];
    }));
    const size=new Map();
    const rotation=new Map();
    const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
    const transform=(p,x,y)=>({x:p.x+x,y:p.y+y});
    const boxAt=(id,at)=>{
      const {w,h}=dimensions.get(id);
      return {id,x:at.x-w/2,y:at.y-h/2,right:at.x+w/2,bottom:at.y+h/2};
    };
    const changeBox=(box,x,y)=>({...box,x:box.x+x,y:box.y+y,right:box.right+x,bottom:box.bottom+y});
    const origin={x:0,y:0};
    const pad=Math.min(4,gap*.16);
    function port(id, at, toward) {
      const dx=toward.x-at.x,dy=toward.y-at.y,{w,h}=dimensions.get(id);
      const scale=Math.min(w/(2*Math.abs(dx)),h/(2*Math.abs(dy)));
      return {x:at.x+dx*scale,y:at.y+dy*scale};
    }
    function pack(ids) {
      const root=ids[0], meta=new Map(), plans=new Map(), depth=new Map([[root,0]]);
      rotation.set(root,outwardBearing ?? random(root,116)*tau);
      for(let i=ids.length-1;i>=0;i--){
        const id=ids[i];
        size.set(id,1+(tree.children.get(id)||[]).reduce((sum,child)=>sum+size.get(child),0));
      }
      for(const id of ids) {
        const children=tree.children.get(id)||[];
        const rank=depth.get(id),incoming=rotation.get(id);
        const bearing=outwardBearing===null?incoming:outwardBearing+Math.atan2(Math.sin(incoming-outwardBearing),Math.cos(incoming-outwardBearing))*.55;
        const fan=rank===0 && outwardBearing===null ? tau : Math.min(outwardBearing===null?(children.length >= 12 ? 5.15 : 4.35):2.8,1.38+children.length*.28);
        let cursor=bearing-fan/2;
        const weights=children.map(child=>1+Math.sqrt(size.get(child))*.32);
        const sum=weights.reduce((a,b)=>a+b,0);
        for(const [index,child] of children.entries()){
          const width=weights[index]*fan/sum;
          const direction=cursor+width*(.44+.12*random(child,113));
          meta.set(child,{angle:direction,width,lo:cursor,index});
          rotation.set(child,direction);
          depth.set(child,rank+1);
          cursor+=width;
        }
      }

      function packFamily(parent, exact) {
        const base=boxAt(parent,origin), items=tree.children.get(parent)||[];
        const boxes=new Map([[parent,base]]), lines=new Map(), placements=[];
        const occupied=window.LGFLayout.spatialIndex(), routed=window.LGFLayout.spatialIndex();
        occupied.add(base);
        const layer=depth.get(parent);
        const dense = items.length >= 12;
        const ordered=items.slice().sort((a,b)=>size.get(b)-size.get(a) ||
          (dense ? dimensions.get(b).w - dimensions.get(a).w : 0));
        // A subtree reserves the approach into its root so the incoming edge stays clear when it is placed.
        const approachAngle=rotation.get(parent);
        const intake={x:-Math.cos(approachAngle)*1e6,y:-Math.sin(approachAngle)*1e6};
        function overlapsWire(a,b,box) { return hitsBox(a,b,box,pad); }
        for(const id of ordered) {
          const child=plans.get(id), {angle,width,lo,index}=meta.get(id);
          const own=dimensions.get(id), parentSize=dimensions.get(parent);
          const distanceAlong = (angle, dimensions) => {
            const x = Math.abs(Math.cos(angle)), y = Math.abs(Math.sin(angle));
            const face = Math.min(dimensions.w / (2 * x), dimensions.h / (2 * y));
            return face * .76 + (dimensions.w * x + dimensions.h * y) * .12;
          };
          const closeness=layer===0? pitch*2.35 : pitch*(.64+1.26/(layer+1));
          const tier=items.length>=5 && size.get(id)===1 ? index%3*gap*.39 : 0;
          const compressedLeaf = dense && size.get(id) === 1;
          const preferred=closeness*(compressedLeaf ? .68 : 1)*(.83+.34*random(id,319))+tier+Math.sqrt(size.get(id))*pitch*.22;
          let choice;
          const childBoxes=[...child.boxes.values()], childLines=[...child.lines.values()];
          function attempt(theta,length) {
            const at={x:Math.cos(theta)*length,y:Math.sin(theta)*length};
            const start=port(parent,origin,at), end=port(id,at,origin);
            const connector=segmentBox(start,end,id,pad);
            if(occupied.overlaps(connector,padding(pad)).some(box=>box.id!==parent&&overlapsWire(start,end,box))) return;
            if(routed.overlaps(connector,padding(pad)).some(line=>segmentsMeet(start,end,line.a,line.b) ||
                (line.parent===parent && distance(line.a,start)<1))) return;
            const placedBoxes=childBoxes.map(box=>changeBox(box,at.x,at.y));
            if(placedBoxes.some(box=>occupied.overlaps(box,padding(gap)).length ||
                routed.overlaps(box,padding(pad)).some(line=>overlapsWire(line.a,line.b,box)) ||
                (layer>0 && overlapsWire(intake,origin,box)) ||
                (box.id!==id && overlapsWire(start,end,box))))return;
            const placedLines=[];
            for(const line of childLines) {
              const a=transform(line.a,at.x,at.y),b=transform(line.b,at.x,at.y);
              const span=segmentBox(a,b,line.id,pad);
              if(occupied.overlaps(span,padding(pad)).some(box=>overlapsWire(a,b,box)) ||
                  routed.overlaps(span,padding(pad)).some(other=>segmentsMeet(a,b,other.a,other.b)) ||
                  segmentsMeet(a,b,start,end) || (layer>0 && segmentsMeet(a,b,intake,origin)))return;
              placedLines.push({...line,...span,a,b});
            }
            choice={theta,length,placedBoxes,placedLines,connector:{...connector,a:start,b:end,parent}};
          }

          if(!exact) {
            const delta=layer===0?1.35:1.65;
            const footprint=childBoxes.reduce((max,box)=>Math.max(max,Math.abs(box.x),Math.abs(box.y),Math.abs(box.right),Math.abs(box.bottom)),0);
            for(let ring=0;ring<63 && !choice;ring++) {
              for(const shift of [0,-.10,.10,-.24,.24,-.40,.40,-.56,.56,-.74,.74,-1,1]) {
                const theta=angle+delta*shift;
                const min=preferred+distanceAlong(theta,own)+distanceAlong(theta,parentSize);
                attempt(theta,min+ring*(gap*.84+ring*.42+Math.min(80,footprint*.014)));
                if(choice)break;
              }
            }
          } else {
            let length=preferred+distanceAlong(angle,own)+distanceAlong(angle,parentSize);
            const hi=lo+width;
            for(const box of childBoxes) {
              const x=(box.x+box.right)/2,y=(box.y+box.bottom)/2;
              const w=(box.right-box.x)/2+gap*.56,h=(box.bottom-box.y)/2+gap*.56;
              if(width<Math.PI){
                length=Math.max(length,
                  (Math.abs(Math.sin(lo))*w+Math.abs(Math.cos(lo))*h-(Math.cos(lo)*y-Math.sin(lo)*x))/Math.sin(angle-lo),
                  (Math.abs(Math.sin(hi))*w+Math.abs(Math.cos(hi))*h+(Math.cos(hi)*y-Math.sin(hi)*x))/Math.sin(hi-angle));
              } else {
                length=Math.max(length,Math.hypot(Math.abs(x)+w,Math.abs(y)+h)+Math.max(parentSize.w,parentSize.h)/2+gap);
              }
            }
            attempt(angle,length+gap*.35);
          }
          if(!choice) return exact?null:packFamily(parent,true);
          function install(value, add) {
            for(const box of value.placedBoxes){
              if(add){boxes.set(box.id,box);occupied.add(box);}
              else { boxes.delete(box.id);occupied.remove(box); }
            }
            for(const line of [...value.placedLines,value.connector]){
              if(add){lines.set(line.id,line);routed.add(line);}
              else { lines.delete(line.id);routed.remove(line); }
            }
          }
          install(choice,true);
          placements.push({
            get length(){return choice.length;},
            compress(){
              const previous=choice;
              const minimum=(compressedLeaf ? gap*.66 : preferred)+
                distanceAlong(previous.theta,own)+distanceAlong(previous.theta,parentSize);
              if(previous.length-minimum<gap) return;
              install(previous,false);
              choice=null;
              for(let k=0;k<36 && !choice;k++){
                const length=minimum+(previous.length-minimum)*(k/36)**1.5;
                for(const offset of [0,-.10,.10,-.21,.21,-.38,.38,-.66,.66,-.98,.98]){
                  attempt(previous.theta+offset,length);
                  if(choice)break;
                }
              }
              choice ||= previous;
              install(choice,true);
            },
          });
        }
        if(exact || dense) {
          // Start from disjoint sectors, then pull the finished subtrees inward without losing clearance.
          for(let pass=0;pass<(dense ? 3 : 2);pass++) {
            placements.sort((a,b)=>b.length-a.length);
            for(const move of placements) move.compress();
          }
        }
        return {boxes,lines};
      }
      for(const id of ids.slice().reverse()){
        const result=packFamily(id,false);
        if(!result)return null;
        for (const child of tree.children.get(id) || []) plans.delete(child);
        plans.set(id,result);
      }
      return plans.get(root);
    }

    const mainRoot=tree.nodes.get(tree.components[0][0]);
    const anchor=center(mainRoot);
    let right=anchor.x;
    for(const [index,ids] of tree.components.entries()){
      const result=pack(ids);
      if(!result)return null;
      const left=Math.min(...[...result.boxes.values()].map(box=>box.x));
      const x=index===0?anchor.x:right+gap*4-left,y=anchor.y;
      for(const box of result.boxes.values()){
        const node=tree.nodes.get(box.id);
        const at={x:x+(box.x+box.right)/2,y:y+(box.y+box.bottom)/2};
        rootPositions.set(box.id,{...node,x:at.x-node.w/2,y:at.y-node.h/2});
        finalBoxes.set(box.id, changeBox(box,x,y));
        right=Math.max(right,box.right+x);
      }
      for(const line of result.lines.values()){
        const edge=tree.edges.get(line.id),a=transform(line.a,x,y),b=transform(line.b,x,y);
        paths.set(edge.id,{points:edge.from===line.parent?[a,b]:[b,a],curve:false,maxWidth:.92,
          from:geometry(rootPositions.get(edge.from)),to:geometry(rootPositions.get(edge.to))});
      }
    }
    if (refine) biasLabelOrbits(graph,tree,rootPositions,finalBoxes,paths,gap,pad);
    const deltas=new Map();
    for(const [id,node] of rootPositions){
      const before=tree.nodes.get(id),x=node.x-before.x,y=node.y-before.y;
      if(Math.abs(x)>1e-8||Math.abs(y)>1e-8)deltas.set(id,{x,y});
    }
    easePaths(graph,paths,finalBoxes);
    return {deltas,paths};
  }

  function biasLabelOrbits(graph,tree,positions,boxes,paths,gap,pad) {
    // Retain the complete image packing. Rebuild only maximal image-free
    // branches, and validate them against every other box and connection.
    if (paths.size !== graph.edges.length) return;
    const descendants=new Map(),roots=new Map(),pure=new Map();
    for (const component of tree.components) {
      for (const id of component) roots.set(id,component[0]);
      for (const id of component.slice().reverse()) {
        const children=tree.children.get(id)||[];
        descendants.set(id,[id,...children.flatMap(child=>descendants.get(child))]);
        pure.set(id,positions.get(id).kind!=='image'&&children.every(child=>pure.get(child)));
      }
    }
    function install(next) {
      const proposed=new Map(positions),nextBoxes=new Map(),nextPaths=new Map();
      for (const [id,node] of next) proposed.set(id,node);
      const occupied=window.LGFLayout.spatialIndex(),routed=window.LGFLayout.spatialIndex();
      for (const [id,node] of proposed) {
        const old=positions.get(id),box=boxes.get(id),dx=node.x-old.x,dy=node.y-old.y;
        const updated={...box,x:box.x+dx,y:box.y+dy,right:box.right+dx,bottom:box.bottom+dy};
        if (![updated.x,updated.y,updated.right,updated.bottom].every(Number.isFinite) ||
            occupied.overlaps(updated,padding(gap)).length) return false;
        occupied.add(updated);nextBoxes.set(id,updated);
      }
      function port(id,toward) {
        const point=center(proposed.get(id)),box=nextBoxes.get(id),dx=toward.x-point.x,dy=toward.y-point.y;
        const scale=Math.min((box.right-box.x)/(2*Math.abs(dx)),(box.bottom-box.y)/(2*Math.abs(dy)));
        return {x:point.x+dx*scale,y:point.y+dy*scale};
      }
      for (const edge of graph.edges) {
        const from=proposed.get(edge.from),to=proposed.get(edge.to);
        const a=port(edge.from,center(to)),b=port(edge.to,center(from)),span=segmentBox(a,b,edge.id);
        if (![a.x,a.y,b.x,b.y].every(Number.isFinite) ||
            occupied.overlaps(span,padding(pad)).some(box=>box.id!==edge.from&&box.id!==edge.to&&hitsBox(a,b,box,pad)) ||
            routed.overlaps(span,padding(pad)).some(line=>segmentsMeet(a,b,line.a,line.b))) return false;
        routed.add({...span,a,b});
        nextPaths.set(edge.id,{...paths.get(edge.id),points:[a,b],curve:false,from:geometry(from),to:geometry(to)});
      }
      for (const [id,node] of proposed) positions.set(id,node);
      for (const [id,box] of nextBoxes) boxes.set(id,box);
      for (const [id,path] of nextPaths) paths.set(id,path);
      return true;
    }
    const groups=[...positions.keys()].filter(id=>pure.get(id)&&(!pure.get(tree.parent.get(id))||tree.parent.get(id)===roots.get(id))&&
      id!==roots.get(id)&&descendants.get(id).length>=4).sort((a,b)=>descendants.get(b).length-descendants.get(a).length);
    for (const hub of groups) {
      const members=new Set(descendants.get(hub)),pivot=center(positions.get(hub)),root=center(positions.get(roots.get(hub)));
      const radial=Math.atan2(pivot.y-root.y,pivot.x-root.x);
      const parent=center(positions.get(tree.parent.get(hub)));
      const approach=Math.atan2(pivot.y-parent.y,pivot.x-parent.x);
      const deviation=Math.atan2(Math.sin(approach-radial),Math.cos(approach-radial));
      const bearing=radial+Math.max(-1,Math.min(1,deviation))*.65;
      const local={...graph,nodes:[...members].map(id=>positions.get(id)),edges:graph.edges.filter(edge=>members.has(edge.from)&&members.has(edge.to))};
      const plan=clusteredOrbit(local,{outwardBearing:bearing,refine:false});
      if (!plan) continue;
      const along={x:Math.cos(bearing),y:Math.sin(bearing)};
      let installed=false;
      for (const length of [0,gap*3,gap*6,gap*9,gap*12,gap*16]) {
        for (const side of [0,-gap*2,gap*2]) {
          const next=new Map([...members].map(id=>{
            const node=positions.get(id),delta=plan.deltas.get(id)||{x:0,y:0};
            return [id,{...node,x:node.x+delta.x+along.x*length-along.y*side,y:node.y+delta.y+along.y*length+along.x*side}];
          }));
          if (install(next)) {installed=true;break;}
        }
        if (installed) break;
      }
    }
  }

  function plan(graph, { keepSpacing = false } = {}) {
    const spacing = !keepSpacing && graph.settings?.nodeGap === 39 && graph.settings?.levelGap === 84
      ? { nodeGap: 32, levelGap: 68 } : null;
    const sizes = new Map();
    const nodes = graph.nodes.map(node => {
      if (graph.extras?.source !== 'excalidraw' || !node.source || locked(node)) return node;
      let { w, h } = node;
      if (node.kind === 'text') {
        if (w > 265) {
          const lineHeight = (node.style?.fontSize || 18) * (node.style?.lineHeight || 1.24);
          const lines = [node.label, node.body].join('\n').split('\n');
          const count = lines.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length * lineHeight * .46 / 265)), 0);
          h = Math.max(h, count * lineHeight);
          w = 265;
        }
        h = Math.min(330,h);
      } else if (node.kind === 'image') {
        const scale = Math.min(1,270/w,165/h);
        if (scale < 1-1e-8) { w *= scale; h *= scale; }
      }
      if (w === node.w && h === node.h) return node;
      sizes.set(node.id,{w,h});
      return { ...node,w,h };
    });
    const result = clusteredOrbit({ ...graph, nodes, settings: { ...graph.settings, ...spacing } });
    return result && { ...result, sizes, spacing };
  }

  function validate(graph, plan) {
    if (!plan || plan.paths.size!==graph.edges.length) return false;
    const occupied=window.LGFLayout.spatialIndex(),routed=window.LGFLayout.spatialIndex();
    const gap=Math.max(12,plan.spacing?.nodeGap??graph.settings?.nodeGap??32);
    const nodes=new Map();
    for (const original of graph.nodes) {
      if (frame(original)) continue;
      const node={...original,...plan.sizes?.get(original.id)},delta=plan.deltas.get(node.id)||{x:0,y:0};
      node.x+=delta.x;node.y+=delta.y;
      const angle=Number(node.style?.angle)||0,point=center(node);
      const w=Math.abs(Math.cos(angle))*node.w+Math.abs(Math.sin(angle))*node.h;
      const h=Math.abs(Math.sin(angle))*node.w+Math.abs(Math.cos(angle))*node.h;
      const box={id:node.id,x:point.x-w/2,y:point.y-h/2,right:point.x+w/2,bottom:point.y+h/2};
      if (![box.x,box.y,box.right,box.bottom].every(Number.isFinite) || occupied.overlaps(box,padding(gap)).length) return false;
      occupied.add(box);nodes.set(node.id,node);
    }
    for (const edge of graph.edges) {
      const path=plan.paths.get(edge.id);
      if (!path || !nodes.has(edge.from) || !nodes.has(edge.to) ||
          !path.points.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y))) return false;
      for (const [id,stamp] of [[edge.from,path.from],[edge.to,path.to]]) {
        if (!Array.isArray(stamp) || geometry(nodes.get(id)).some((value,index)=>Math.abs(value-stamp[index])>1e-6)) return false;
      }
      const hull={...shapeBounds(path.points,edge.id),points:path.points};
      if (routed.overlaps(hull,padding(.5)).some(other=>hullsMeet(hull.points,other.points)) ||
          occupied.overlaps(hull,padding(.5)).some(box=>box.id!==edge.from&&box.id!==edge.to&&hullsMeet(hull.points,
            [{x:box.x,y:box.y},{x:box.right,y:box.y},{x:box.right,y:box.bottom},{x:box.x,y:box.bottom}]))) return false;
      routed.add(hull);
    }
    return true;
  }

  window.LGFRootedLayout = { plan, validate, rootOrphans, directedEdges };
})();
