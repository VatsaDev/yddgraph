(() => {
  'use strict';

  function wrap(ctx, text, width, limit = Infinity) {
    const lines = [];
    for (const paragraph of String(text || '').split(/\r?\n/)) {
      if (lines.length >= limit) break;
      if (ctx.measureText(paragraph).width <= width) { lines.push(paragraph); continue; }
      let line = '';
      for (const word of paragraph.split(/\s+/)) {
        if (lines.length >= limit) break;
        if (line && ctx.measureText(line + ' ' + word).width > width) {
          lines.push(line); line = '';
          if (lines.length >= limit) break;
        }
        if (ctx.measureText(word).width <= width) {
          line = line ? line + ' ' + word : word;
        } else {
          for (const char of word) {
            if (line && ctx.measureText(line + char).width > width) {
              lines.push(line); line = '';
              if (lines.length >= limit) break;
            }
            line += char;
          }
        }
      }
      if (line && lines.length < limit) lines.push(line);
    }
    return lines;
  }

  function fit(ctx, text, width, height, { size = 18, lineHeight = 1.18, maxSize = Infinity } = {}) {
    width = Math.max(1, width); height = Math.max(1, height);
    // Measure once in the base font. Candidate font sizes reuse these metrics,
    // including word and character breaks, instead of measuring on every frame.
    const widths = new Map();
    const measured = { measureText(value) {
      if (!widths.has(value)) widths.set(value, ctx.measureText(value).width);
      return { width: widths.get(value) };
    } };
    const at = candidate => wrap(measured, text, width * size / candidate);
    let low = Math.min(.1, height / lineHeight), high = Math.min(maxSize, height / lineHeight);
    for (let attempt = 0; attempt < 16 && high - low > .01; attempt++) {
      const middle = (low + high) / 2;
      const lines = at(middle);
      if (lines.length * middle * lineHeight <= height &&
        lines.every(line => measured.measureText(line).width * middle / size <= width)) low = middle;
      else high = middle;
    }
    const fontSize = low * .998;
    return { lines: at(fontSize), size: fontSize, lineHeight: fontSize * lineHeight };
  }

  let measure;
  function preferredBox(node) {
    measure ||= document.createElement('canvas').getContext('2d');
    const style = node.textStyle || node.style || {};
    const size = Math.max(12, Math.min(24, Number(style.fontSize) || 18));
    const lineHeight = Number(style.lineHeight) || 1.18;
    const value = node.body ? node.label + '\n' + node.body : String(node.label || '');
    const balanced = Math.sqrt(Math.max(1, value.length) * size * size * .55 * lineHeight * 1.3);
    const w = Math.ceil(Math.min(560, Math.max(40, Math.min(node.w, 265), balanced)));
    measure.font = size + 'px Arial, system-ui, sans-serif';
    const h = Math.ceil(Math.max(1, wrap(measure, value, w).length) * size * lineHeight);
    return { w, h };
  }

  window.LGFText = { wrap, fit, preferredBox };
})();
