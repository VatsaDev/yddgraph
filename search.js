(() => {
  'use strict';

  const sources = ['label', 'notes', 'branch', 'links', 'kind', 'id'];
  const fullSources = ['label', 'notes', 'content', 'branch', 'links', 'kind', 'id'];
  const weights = { label: 9, notes: 4, content: 3.8, branch: 2, links: 1.7, kind: 1.1, id: 1 };
  const aliases = { label: 'label', note: 'notes', notes: 'notes', body: 'notes', branch: 'branch', path: 'branch', link: 'links', links: 'links', kind: 'kind', id: 'id' };
  const tokenPattern = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
  const syntax = /(?:^|\s)(-\S|(?:label|notes?|body|branch|path|links?|kind|id):|OR\s)|["|]/i;
  const regexLiteral = /^\/([\s\S]*)\/([a-z]*)$/i;
  const normalize = value => String(value ?? '').normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
  const terms = value => normalize(value).match(tokenPattern) || [];
  const canonical = value => terms(value).join(' ');

  const lexicalWeight = { name: 2, title: 1.15, content: .92, approximate: .52, context: .29 };
  const direct = result => ['name', 'title', 'content'].includes(result.evidence);

  function lexicalEvidence(entry, phrase, words, hit) {
    if (entry.clean.label === phrase) return 'name';
    if (words.every(word => entry.words.label.has(word))) return 'title';
    if (words.every(word => entry.words.label.has(word) || entry.words.notes.has(word))) return 'content';
    return hit?.field === 'label' || hit?.field === 'notes' ? 'approximate' : 'context';
  }

  function fuse(lexical, notes, images) {
    if (!notes.length && !images.length) return lexical;
    // Rank fusion keeps confidence scales from the text, semantic and image engines independent.
    const entries = new Map();
    const add = (row, contribution) => {
      const match = entries.get(row.id);
      if (!match) entries.set(row.id, { result: row, relevance: contribution });
      else {
        match.relevance += contribution;
        match.result = { ...match.result, ...row };
      }
    };
    lexical.forEach((row, index) => add(row, (lexicalWeight[row.evidence] ?? .29) / (9 + index)));
    notes.forEach((row, index) => add(row, 1 / (9 + index)));
    images.forEach((row, index) => add(row, (entries.has(row.id) ? .32 : .76) / (9 + index)));
    return [...entries.values()]
      .sort((left, right) => Number(right.result.evidence === 'name') - Number(left.result.evidence === 'name') || right.relevance - left.relevance)
      .map(entry => entry.result);
  }

  function plan(raw, mode = 'any') {
    const query = String(raw ?? '');
    if (!query) return { mode, query };
    const literal = query.trim().match(regexLiteral);
    if (mode === 'regex' || (mode === 'any' && literal)) {
      const [, pattern, flags] = literal || [null, query, 'iu'];
      return { mode: 'regex', query, pattern, flags };
    }
    if (mode === 'exact') return { mode, query };
    if (mode === 'text') return { mode, query };
    if (mode === 'semantic' || mode === 'images' || mode === 'image-categories') return { mode, query, meaning: !!terms(query).length };
    return { mode: 'any', query, meaning: !syntax.test(query) && canonical(query).length >= 3 };
  }

  function parse(query) {
    const groups = [[]];
    const fragments = /(-)?(?:(label|notes?|body|branch|path|links?|kind|id):)?("(?:[^"\\]|\\[\s\S])*"|[^\s|]+)|(\|)/giu;
    for (const m of query.matchAll(fragments)) {
      const [, exclude, name, value, divider] = m;
      if (divider || !exclude && !name && value === 'OR') {
        if (groups.at(-1).length) groups.push([]);
        continue;
      }
      const quoted = value.startsWith('"') && value.endsWith('"') && value.length > 1;
      const negative = !!(exclude && (name || quoted || /^[\p{L}\p{N}]/u.test(value)));
      const raw = quoted ? value.slice(1, -1).replace(/\\(["\\])/g, '$1') : exclude && !negative ? `-${value}` : value;
      if (!raw) continue;
      const normalized = canonical(raw);
      groups.at(-1).push({ exclude: negative, field: aliases[name?.toLowerCase()], raw, normalized, literal: quoted || !normalized });
    }
    if (!groups.some(group => group.length) && query.length) groups[0].push({ raw: query, literal: true });
    return groups.filter(group => group.length);
  }

  function gramSet(word) {
    const text = `^${word}$`;
    const result = new Set();
    for (let i = 0; i < text.length - 2; i++) result.add(text.slice(i, i + 3));
    return result;
  }

  function closeWords(a, b, limit) {
    if (Math.abs(a.length - b.length) > limit) return false;
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    let earlier;
    for (let i = 1; i <= a.length; i++) {
      const current = [i];
      let best = i;
      for (let j = 1; j <= b.length; j++) {
        let cost = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, earlier[j - 2] + 1);
        current[j] = cost;
        best = Math.min(best, cost);
      }
      if (best > limit) return false;
      earlier = previous;
      previous = current;
    }
    return previous[b.length] <= limit;
  }

  function expand(word, grams, frequency) {
    if (word.length < 4 || word.length > 28 || word.includes(' ')) return [];
    const hits = new Map();
    for (const gram of gramSet(word)) {
      for (const option of grams.get(gram) || []) hits.set(option, (hits.get(option) || 0) + 1);
    }
    return [...hits].filter(([option]) => option !== word && Math.abs(option.length - word.length) <= 2)
      .sort((a, b) => b[1] - a[1] || (frequency.get(b[0]) || 0) - (frequency.get(a[0]) || 0))
      .slice(0, 60).map(([option]) => option).filter(option => closeWords(word, option, word.length >= 8 ? 2 : 1)).slice(0, 6);
  }

  function originalIndex(value, target, ending) {
    let offset = 0;
    let folded = 0;
    for (const letter of value) {
      if (target === folded) return offset;
      folded += letter.toLowerCase().length;
      if (target < folded) return ending ? offset + letter.length : offset;
      offset += letter.length;
    }
    return value.length;
  }

  function textHit(value, lower, raw, caseSensitive) {
    const needle = caseSensitive ? raw : raw.toLowerCase();
    const start = (caseSensitive ? value : lower).indexOf(needle);
    if (start < 0) return null;
    const end = start + needle.length;
    if (!caseSensitive && lower.length !== value.length) return { start: originalIndex(value, start, false), end: originalIndex(value, end, true) };
    return { start, end };
  }

  function tokenSpan(value, normalized, alternatives) {
    const tokens = Array.from(value.matchAll(tokenPattern), item => ({ item, word: normalize(item[0]) }));
    const parts = normalized.split(' ');
    for (let i = 0; i < tokens.length; i++) {
      const { item, word } = tokens[i];
      if (parts.length === 1) {
        if (word.includes(normalized) || alternatives.includes(word)) return { start: item.index, end: item.index + item[0].length };
      } else if (parts.every((part, index) => tokens[i + index]?.word === part)) {
        const last = tokens[i + parts.length - 1].item;
        return { start: item.index, end: last.index + last[0].length };
      }
    }
    if (parts.length === 1 && normalized.length > 3) {
      const position = tokens.map(token => token.word).join('').indexOf(normalized);
      if (position >= 0) {
        let offset = 0;
        let first;
        for (const { item, word } of tokens) {
          const end = offset + word.length;
          if (first === undefined && end > position) first = item.index;
          if (end >= position + normalized.length) return { start: first, end: item.index + item[0].length };
          offset = end;
        }
      }
    }
    return null;
  }

  function fieldHit(entry, term, field) {
    const value = entry.raw[field];
    if (!value) return null;
    const literal = textHit(value, entry.lower[field], term.raw, false);
    if (literal && term.literal) return { field, ...literal, quality: 1.3 };
    if (term.literal) return null;

    const clean = entry.clean[field];
    const word = term.normalized;
    let quality = 0;
    if (entry.words[field].has(word)) quality = 1.15;
    else if (clean.includes(word)) quality = word.includes(' ') ? 1.02 : .78;
    else if (word.length > 3 && !word.includes(' ') && entry.compact[field].includes(word)) quality = .64;
    else if (term.alternatives.some(option => entry.words[field].has(option))) quality = .49;
    if (!quality) return null;
    if (literal && /[^\p{L}\p{N}\p{M}]/u.test(term.raw)) quality += .25;
    const range = literal || tokenSpan(value, word, term.alternatives);
    return { field, ...range, quality };
  }

  function scoreEntry(entry, groups, phrase, query) {
    let winner;
    for (const group of groups) {
      let score = 0;
      let best;
      let complete = true;
      const seenFields = new Map();
      for (const term of group) {
        let match;
        for (const field of term.field ? [term.field] : sources) {
          const hit = fieldHit(entry, term, field);
          if (!hit) continue;
          const strength = weights[field] * hit.quality * term.idf;
          if (!match || strength > match.strength) match = { ...hit, strength };
          if (!term.exclude) seenFields.set(field, (seenFields.get(field) || 0) + 1);
        }
        if (term.exclude ? match : !match) { complete = false; break; }
        if (!term.exclude) {
          score += match.strength;
          if (!best || match.strength > best.strength) best = match;
        }
      }
      if (!complete) continue;
      if (phrase && group.every(term => !term.exclude && !term.field && !term.literal)) {
        for (const field of sources) {
          const raw = textHit(entry.raw[field], entry.lower[field], query, false);
          const normal = entry.clean[field].includes(phrase);
          if (!raw && !normal) continue;
          const bonus = weights[field] * (raw ? 2.1 : 1.2) + (entry.clean[field] === phrase ? weights[field] * 1.5 : 0);
          score += bonus;
          if (raw && (!best || weights[field] >= weights[best.field])) best = { field, ...raw };
          break;
        }
      }
      score += Math.max(0, ...seenFields.values()) * .25;
      if (!winner || score > winner.score) winner = { id: entry.id, score, hit: best };
    }
    return winner;
  }

  function exact(entries, query) {
    const result = [];
    const fields = query.includes('\n') ? fullSources : sources;
    for (const entry of entries) {
      for (const field of fields) {
        const hit = textHit(entry.raw[field], entry.lower[field], query, true);
        if (!hit) continue;
        const score = weights[field] + Number(entry.raw[field] === query) * 8;
        result.push({ id: entry.id, score, hit: { field, ...hit } });
        break;
      }
    }
    return result;
  }

  function regexRecords(spec, rows, fields, fieldWeights) {
    const expression = new RegExp(spec.pattern, spec.flags);
    const matches = [];
    for (const [id, fieldsByName] of rows) {
      for (const field of fields) {
        const text = fieldsByName[field];
        if (!text) continue;
        expression.lastIndex = 0;
        const match = expression.exec(text);
        if (!match) continue;
        matches.push({ id, score: fieldWeights[field], hit: { field, start: match.index, end: match.index + match[0].length } });
        break;
      }
    }
    return matches.sort((a, b) => b.score - a.score);
  }

  function searchRegex(spec, rows, { signal, limit = 250 } = {}) {
    // Validate immediately. Matching runs on a worker so backtracking cannot lock the editor.
    new RegExp(spec.pattern, spec.flags);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const code = `${regexRecords.toString()}\nself.onmessage = ({data}) => { try { const rows = regexRecords(data.spec, data.rows, data.fields, data.weights); self.postMessage({ total: rows.length, results: rows.slice(0, data.limit) }); } catch (error) { self.postMessage({error:error.message}); } };`;
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    let worker;
    try { worker = new Worker(url); }
    catch { URL.revokeObjectURL(url); throw new Error('This browser could not start the regex worker.'); }
    return new Promise((resolve, reject) => {
      const settle = (error, result) => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        worker.terminate();
        URL.revokeObjectURL(url);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => settle(signal.reason || new DOMException('Aborted', 'AbortError'));
      const timeout = setTimeout(() => settle(new Error('Regex timed out. Narrow the pattern to avoid excessive backtracking.')), 1800);
      signal?.addEventListener('abort', abort, { once: true });
      worker.onmessage = ({ data }) => settle(data.error ? new Error(data.error) : null, data);
      worker.onerror = () => settle(new Error('The regex worker could not finish.'));
      worker.postMessage({ spec, rows, fields: fullSources, weights, limit });
    });
  }

  function create(records) {
    const frequency = new Map();
    const grams = new Map();
    const entries = records.map(record => {
      const raw = { label: record.label, notes: record.body, branch: record.context, links: record.links, kind: record.kind, id: record.id };
      const lower = {}, clean = {}, compact = {}, words = {};
      for (const field of sources) {
        raw[field] = String(raw[field] ?? '');
        lower[field] = raw[field].toLowerCase();
        const tokens = terms(raw[field]);
        clean[field] = tokens.join(' ');
        compact[field] = tokens.join('');
        words[field] = new Set(tokens);
      }
      raw.content = raw.notes ? `${raw.label}\n${raw.notes}` : raw.label;
      lower.content = raw.content.toLowerCase();
      for (const word of new Set([...words.label, ...words.notes])) frequency.set(word, (frequency.get(word) || 0) + 1);
      return { id: record.id, raw, lower, clean, compact, words };
    });
    for (const word of frequency.keys()) {
      if (word.length < 4 || word.length > 28) continue;
      for (const gram of gramSet(word)) {
        if (!grams.has(gram)) grams.set(gram, []);
        grams.get(gram).push(word);
      }
    }
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    let regexRows;

    function query(spec, limit = 250) {
      const groups = spec.mode === 'exact' ? [] : parse(spec.query);
      for (const group of groups) for (const t of group) {
        t.idf = t.literal ? 1 : Math.min(3.1, 1 + Math.log1p(entries.length / (3 + (frequency.get(t.normalized) || 0))) * .35);
        t.alternatives = t.exclude || t.literal ? [] : expand(t.normalized, grams, frequency);
      }
      const phrase = canonical(spec.query);
      const ranked = spec.mode === 'exact' ? exact(entries, spec.query) : entries.map(entry => scoreEntry(entry, groups, phrase, spec.query)).filter(Boolean);
      ranked.sort((a, b) => b.score - a.score);
      const results = ranked.slice(0, limit);
      if (spec.mode === 'any' && spec.meaning && phrase) {
        const words = phrase.split(' ');
        for (const row of results) row.evidence = lexicalEvidence(byId.get(row.id), phrase, words, row.hit);
      }
      return { total: ranked.length, results };
    }

    function regex(spec, options) {
      regexRows ||= entries.map(entry => [entry.id, entry.raw]);
      return searchRegex(spec, regexRows, options);
    }

    function display(result) {
      const entry = byId.get(result.id);
      const hit = result.hit;
      if (!entry) return {};
      let value = hit ? entry.raw[hit.field] : (result.preview || entry.raw.notes);
      if (hit?.field === 'label') value = '';
      const start = hit?.start || 0;
      const lineStart = start > 0 ? value.lastIndexOf('\n', start - 1) + 1 : 0;
      const from = Math.max(lineStart, start - 52);
      const to = Math.min(value.length, Math.max(from + 142, Math.min((hit?.end || 0) + 45, from + 195)));
      const snippet = value.slice(from, to);
      return {
        labelHit: hit?.field === 'label' ? hit : null,
        pathHit: hit?.field === 'branch' ? hit : null,
        path: entry.raw.branch,
        snippet: snippet ? `${from ? '…' : ''}${snippet}${to < value.length ? '…' : ''}` : '',
        snippetHit: hit && value && hit.start != null ? { start: hit.start - from + Number(from > 0), end: Math.min(hit.end, to) - from + Number(from > 0) } : null,
      };
    }

    return { query, regex, display };
  }

  globalThis.LGFSearch = { create, plan, direct, fuse };
})();
