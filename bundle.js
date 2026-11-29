(function (root) {
  'use strict';

  const utf8 = new TextEncoder();
  const textDecoder = new TextDecoder();
  const ZIP = {
    local: 0x04034b50,
    central: 0x02014b50,
    end: 0x06054b50,
    utf8: 0x0800,
    maxFiles: 0xfffe,
    maxSize: 0xfffffffe,
  };
  const imageExtensions = {
    'image/apng': 'apng', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/gif': 'gif',
    'image/heic': 'heic', 'image/heif': 'heif', 'image/jpeg': 'jpg', 'image/jxl': 'jxl',
    'image/png': 'png', 'image/svg+xml': 'svg', 'image/tiff': 'tif', 'image/vnd.microsoft.icon': 'ico',
    'image/webp': 'webp', 'image/x-icon': 'ico',
  };
  const equivalentExtensions = {
    jpg: ['jpg', 'jpeg', 'jfif'], tif: ['tif', 'tiff'],
  };
  const crcTable = new Uint32Array(256);
  for (let value = 0; value < crcTable.length; value += 1) {
    let crc = value;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    crcTable[value] = crc;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let index = 0; index < bytes.length; index += 1) {
      crc = crcTable[(crc ^ bytes[index]) & 255] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function fileName(value, fallback) {
    let name = String(value || '').replace(/\\/g, '/').split('/').pop().split(/[?#]/, 1)[0];
    try { name = decodeURIComponent(name); } catch { /* The original filename can contain percent signs. */ }
    name = name.normalize('NFC').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim().replace(/[. ]+$/, '');
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`;
    if (name === '.' || name === '..' || !name) return fallback;
    if (name.length <= 140) return name;
    const suffix = /\.[^.]{1,12}$/.exec(name)?.[0] || '';
    return Array.from(name.slice(0, name.length - suffix.length)).slice(0, 125).join('') + suffix;
  }

  function freeImagePath(name, mime, used) {
    const match = /^(.*)\.([^.]+)$/.exec(name);
    const originalExtension = match?.[2];
    const expected = imageExtensions[mime] || 'img';
    const accepted = equivalentExtensions[expected] || [expected];
    const extension = accepted.includes(originalExtension?.toLowerCase()) ? originalExtension : expected;
    const stem = match?.[1] || name;
    let path = `images/${stem}.${extension}`;
    for (let suffix = 2; used.has(path.toLowerCase()); suffix += 1) path = `images/${stem}-${suffix}.${extension}`;
    used.add(path.toLowerCase());
    return path;
  }

  function dataUrlBytes(value) {
    const url = typeof value === 'string' ? value : '';
    const header = /^data:(image\/[a-z0-9.+-]+)((?:;[^,]*)?),/i.exec(url);
    if (!header) return null;
    const mime = header[1].toLowerCase();
    const payload = url.slice(header[0].length);
    if (/;base64(?:;|$)/i.test(header[2])) {
      const base64 = payload.includes('%') ? decodeURIComponent(payload) : payload;
      if (typeof Uint8Array.fromBase64 === 'function') return { mime, bytes: Uint8Array.fromBase64(base64) };
      const decoded = atob(base64);
      const bytes = new Uint8Array(decoded.length);
      for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
      return { mime, bytes };
    }
    const bytes = [];
    for (const token of payload.matchAll(/%([a-f0-9]{2})|[^%]+|%/gi)) {
      if (token[1]) bytes.push(Number.parseInt(token[1], 16));
      else for (const byte of utf8.encode(token[0])) bytes.push(byte);
    }
    return { mime, bytes: Uint8Array.from(bytes) };
  }

  function dataHeader(size, fields) {
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    for (const [offset, value, width] of fields) {
      if (width === 4) view.setUint32(offset, value, true);
      else view.setUint16(offset, value, true);
    }
    return bytes;
  }

  function makeZip(entries) {
    if (entries.length > ZIP.maxFiles) throw new Error('This ZIP has too many files.');
    const local = [];
    const central = [];
    let offset = 0;
    let centralLength = 0;
    const date = 33; // January 1, 1980 in the ZIP date field.
    for (const [path, bytes] of entries) {
      const name = utf8.encode(path);
      const size = bytes.byteLength;
      const crc = crc32(bytes);
      if (name.byteLength > 0xffff || size > ZIP.maxSize || offset + name.byteLength + size + 30 > ZIP.maxSize) {
        throw new Error('This bundle exceeds the ZIP format size limit.');
      }
      const localHeader = dataHeader(30, [
        [0, ZIP.local, 4], [4, 20], [6, ZIP.utf8], [12, date], [14, crc, 4],
        [18, size, 4], [22, size, 4], [26, name.byteLength],
      ]);
      local.push(localHeader, name, bytes);
      const centralHeader = dataHeader(46, [
        [0, ZIP.central, 4], [4, 20], [6, 20], [8, ZIP.utf8], [14, date], [16, crc, 4],
        [20, size, 4], [24, size, 4], [28, name.byteLength], [42, offset, 4],
      ]);
      central.push(centralHeader, name);
      offset += localHeader.length + name.length + size;
      centralLength += centralHeader.length + name.length;
    }
    if (offset + centralLength + 22 > ZIP.maxSize) throw new Error('This bundle exceeds the ZIP format size limit.');
    const end = dataHeader(22, [
      [0, ZIP.end, 4], [8, entries.length], [10, entries.length], [12, centralLength, 4], [16, offset, 4],
    ]);
    return new Blob([...local, ...central, end], { type: 'application/zip' });
  }

  async function createBundle(graph, mode = 'lgf') {
    if (mode !== 'lgf' && mode !== 'portable') throw new Error('Choose LGF or portable Markdown for this ZIP.');
    const entries = [];
    const assets = [];
    const used = new Set();
    for (const asset of Object.values(graph.assets || {})) {
      if (/^data:image\//i.test(String(asset?.dataURL || ''))) continue;
      const reserved = fileName(asset?.reference, '');
      if (reserved) used.add(`images/${reserved}`.toLowerCase());
    }
    for (const [id, asset] of Object.entries(graph.assets || {})) {
      const { dataURL, ...metadata } = asset || {};
      const file = dataUrlBytes(dataURL);
      if (!file) {
        assets.push([id, metadata]);
        continue;
      }
      const reference = freeImagePath(fileName(metadata.reference, fileName(id, 'image')), file.mime, used);
      entries.push([reference, file.bytes]);
      assets.push([id, { ...metadata, mimeType: file.mime,
        ...(metadata.reference && metadata.reference !== reference && !metadata.sourceReference
          ? { sourceReference: metadata.reference } : {}), reference }]);
    }
    const view = { ...graph, assets: Object.fromEntries(assets) };
    const portable = mode === 'portable';
    const filename = `${fileName(graph.title, 'Untitled graph')}${portable ? '.graph.md' : '.lgf'}`;
    const document = portable ? root.LGFFormats.toPortable(view) : root.LGFFormats.serializeGraph(view);
    return makeZip([[filename, utf8.encode(document)], ...entries]);
  }

  function readDirectory(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = (offset) => view.getUint16(offset, true);
    const u32 = (offset) => view.getUint32(offset, true);
    const invalid = (reason) => new Error(`Could not read ZIP: ${reason}`);
    let end = bytes.length - 22;
    for (; end >= Math.max(0, bytes.length - 65557); end -= 1) {
      if (u32(end) === ZIP.end && end + 22 + u16(end + 20) === bytes.length) break;
    }
    if (end < Math.max(0, bytes.length - 65557)) throw invalid('the archive directory is missing.');
    if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== u16(end + 10)) {
      throw invalid('split ZIP archives are unsupported.');
    }
    const count = u16(end + 10);
    const directoryLength = u32(end + 12);
    const directoryOffset = u32(end + 16);
    if (count > ZIP.maxFiles || directoryOffset + directoryLength > end) throw invalid('the archive directory is invalid.');
    const directoryEnd = directoryOffset + directoryLength;
    const entries = [];
    const seen = new Set();
    let cursor = directoryOffset;
    for (let index = 0; index < count; index += 1) {
      if (cursor + 46 > directoryEnd || u32(cursor) !== ZIP.central) throw invalid('a directory entry is damaged.');
      const flags = u16(cursor + 8);
      const method = u16(cursor + 10);
      const crc = u32(cursor + 16);
      const packedSize = u32(cursor + 20);
      const size = u32(cursor + 24);
      const nameLength = u16(cursor + 28);
      const disk = u16(cursor + 34);
      const offset = u32(cursor + 42);
      const nameOffset = cursor + 46;
      cursor = nameOffset + nameLength + u16(cursor + 30) + u16(cursor + 32);
      if (cursor > directoryEnd || disk !== 0) throw invalid('a directory entry points outside the archive.');
      const path = textDecoder.decode(bytes.subarray(nameOffset, nameOffset + nameLength)).replace(/\\/g, '/');
      if (!path || path.endsWith('/') || path.startsWith('__MACOSX/') || path.split('/').at(-1).startsWith('._')) continue;
      if (/^[a-z]:/i.test(path) || path.includes('\0') || path.split('/').some((part) => !part || part === '..' || part === '.')) {
        throw invalid('an entry has an invalid relative path.');
      }
      if (seen.has(path)) throw invalid(`the entry ${path} appears more than once.`);
      seen.add(path);
      const content = async () => {
        if (flags & 1) throw invalid('password-protected entries are unsupported.');
        if (offset + 30 > directoryOffset || u32(offset) !== ZIP.local) throw invalid(`the entry ${path} is damaged.`);
        const start = offset + 30 + u16(offset + 26) + u16(offset + 28);
        if (start + packedSize > directoryOffset) throw invalid(`the end of ${path} is missing.`);
        const payload = bytes.subarray(start, start + packedSize);
        let decoded;
        if (method === 0) decoded = payload;
        else if (method === 8) decoded = await inflate(payload, size);
        else throw invalid(`the entry ${path} uses unsupported compression.`);
        if (decoded.byteLength !== size || crc32(decoded) !== crc) throw invalid(`the contents of ${path} are damaged.`);
        return decoded;
      };
      entries.push({ path, content });
    }
    return entries;
  }

  async function inflate(payload, size) {
    let decompressor;
    try {
      decompressor = new DecompressionStream('deflate-raw');
    } catch {
      throw new Error('This browser cannot decompress this ZIP. Open it in a current version of Chrome, Edge, Firefox, or Safari.');
    }
    const reader = new Blob([payload]).stream().pipeThrough(decompressor).getReader();
    const chunks = [];
    let written = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      written += value.byteLength;
      if (written > size) {
        await reader.cancel();
        throw new Error('Could not read ZIP: an entry expanded beyond its declared size.');
      }
      chunks.push(value);
    }
    if (written !== size) throw new Error('Could not read ZIP: an entry has the wrong expanded size.');
    const output = new Uint8Array(written);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  }

  async function readBundle(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input instanceof ArrayBuffer ? input : await input.arrayBuffer());
    const entries = readDirectory(bytes);
    const candidates = entries.filter(({ path }) => /\.(?:lgf|excalidraw|md|json|dot|gv)$/i.test(path));
    const priority = (path) => path.split('/').length * 4 + (/\.lgf$/i.test(path) ? 0
      : /\.graph\.md$/i.test(path) ? 1 : /\.(?:excalidraw|dot|gv)$/i.test(path) ? 2 : 3);
    candidates.sort((first, second) => priority(first.path) - priority(second.path));
    const document = candidates[0];
    if (!document) throw new Error('The ZIP does not contain a graph file.');
    if (candidates[1] && priority(document.path) === priority(candidates[1].path)) {
      throw new Error('The ZIP contains multiple possible graph files. Put one graph file at the top level.');
    }
    const directory = document.path.slice(0, document.path.lastIndexOf('/') + 1);
    const attachments = new Map();
    for (const entry of entries) {
      if (entry === document) continue;
      const name = entry.path.split('/').pop();
      const file = { name, arrayBuffer: async () => (await entry.content()).slice().buffer };
      attachments.set(entry.path, file);
      if (directory && entry.path.startsWith(directory)) attachments.set(entry.path.slice(directory.length), file);
    }
    return root.LGFFormats.readGraph(textDecoder.decode(await document.content()), document.path, attachments);
  }

  root.LGFBundles = Object.freeze({ createBundle, readBundle });
}(typeof window === 'undefined' ? globalThis : window));
