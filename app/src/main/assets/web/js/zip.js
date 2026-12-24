// Minimale zip-lezer voor .mxl (stored en deflate).

const utf8 = new TextDecoder('utf-8');

async function inflateRaw(data) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Deze WebView kan geen zip-bestanden uitpakken (DecompressionStream ontbreekt).');
  }
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Leest de central directory. → [{ name, method, compSize, size, offset }] */
export function listZipEntries(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Geen geldig zip-bestand.');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const offset = dv.getUint32(p + 42, true);
    const name = utf8.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    entries.push({ name, method, compSize, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Geeft de ongecomprimeerde bytes van één entry. */
export async function readZipEntry(bytes, entry) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const o = entry.offset;
  if (dv.getUint32(o, true) !== 0x04034b50) throw new Error('Beschadigd zip-bestand.');
  const start = o + 30 + dv.getUint16(o + 26, true) + dv.getUint16(o + 28, true);
  const raw = bytes.subarray(start, start + entry.compSize);
  if (entry.method === 0) return raw.slice();
  if (entry.method === 8) return inflateRaw(raw);
  throw new Error('Niet-ondersteunde zip-compressie (' + entry.method + ').');
}

/** Pakt een .mxl uit en geeft de bytes van de MusicXML-hoofdbestand. */
export async function extractMxl(bytes) {
  const entries = listZipEntries(bytes);
  const byName = (n) => entries.find((e) => e.name === n);
  let target = null;

  const container = byName('META-INF/container.xml');
  if (container) {
    try {
      const text = utf8.decode(await readZipEntry(bytes, container));
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      const roots = Array.from(doc.getElementsByTagName('rootfile'));
      for (const r of roots) {
        const path = r.getAttribute('full-path');
        if (path && byName(path)) { target = byName(path); break; }
      }
    } catch (e) { /* terugval hieronder */ }
  }
  if (!target) {
    target = entries.find((e) => !e.name.startsWith('META-INF/') && !e.name.endsWith('/') &&
      /\.(musicxml|xml)$/i.test(e.name));
  }
  if (!target) throw new Error('Geen MusicXML gevonden in het .mxl-bestand.');
  return readZipEntry(bytes, target);
}
