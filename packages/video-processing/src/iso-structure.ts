/**
 * Разбор ISO-BMFF (MP4/MOV) без загрузки файла в память целиком.
 *
 * Верхнеуровневые боксы ищутся проходом по файлу через Blob.slice (читаем
 * только заголовки). Сам moov при необходимости читается срезом — обычно
 * это сотни килобайт, а не гигабайты mdat.
 */

export interface BoxLocation {
  offset: number;
  size: number;
  headerSize: number;
}

export interface BoxNode {
  type: string;
  /** Абсолютный (в буфере) начало бокса. */
  start: number;
  /** Абсолютный конец бокса. */
  end: number;
  /** Начало полезной нагрузки (после заголовка). */
  contentStart: number;
  buffer: ArrayBuffer;
}

const MAX_TOP_LEVEL_BOXES = 100_000;

export function fourccAt(dv: DataView, pos: number): string {
  if (pos + 4 > dv.byteLength) return '';
  return String.fromCharCode(dv.getUint8(pos), dv.getUint8(pos + 1), dv.getUint8(pos + 2), dv.getUint8(pos + 3));
}

/** Читает срез файла (не держит весь файл в памяти). */
export async function readSlice(blob: Blob, start: number, end: number): Promise<ArrayBuffer> {
  const from = Math.max(0, start);
  const to = Math.min(blob.size, Math.max(from, end));
  return await blob.slice(from, to).arrayBuffer();
}

/** Проходит по верхнеуровневым боксам и находит указанный. */
export async function findTopLevelBox(blob: Blob, type: string): Promise<BoxLocation | null> {
  let offset = 0;
  let guard = 0;
  while (offset + 8 <= blob.size && guard++ < MAX_TOP_LEVEL_BOXES) {
    const header = await readSlice(blob, offset, offset + 16);
    if (header.byteLength < 8) return null;
    const dv = new DataView(header);
    let size = dv.getUint32(0);
    const boxType = fourccAt(dv, 4);
    let headerSize = 8;
    if (size === 1) {
      if (header.byteLength < 16) return null;
      size = Number(dv.getBigUint64(8));
      headerSize = 16;
    } else if (size === 0) {
      size = blob.size - offset;
    }
    if (size < headerSize) return null;
    if (boxType === type) return { offset, size, headerSize };
    if (offset + size <= offset) return null; // защита от зацикливания
    offset += size;
  }
  return null;
}

/** Читает содержимое верхнеуровневого бокса целиком. */
export async function readTopLevelBox(blob: Blob, type: string): Promise<ArrayBuffer | null> {
  const loc = await findTopLevelBox(blob, type);
  if (!loc) return null;
  return await readSlice(blob, loc.offset, loc.offset + loc.size);
}

export interface TopLevelBox {
  type: string;
  offset: number;
  size: number;
}

/** Перечисляет все верхнеуровневые боксы (только заголовки, не содержимое). */
export async function listTopLevelBoxes(blob: Blob): Promise<TopLevelBox[]> {
  const out: TopLevelBox[] = [];
  let offset = 0;
  let guard = 0;
  while (offset + 8 <= blob.size && guard++ < MAX_TOP_LEVEL_BOXES) {
    const header = await readSlice(blob, offset, offset + 16);
    if (header.byteLength < 8) break;
    const dv = new DataView(header);
    let size = dv.getUint32(0);
    const type = fourccAt(dv, 4);
    let headerSize = 8;
    if (size === 1) {
      if (header.byteLength < 16) break;
      size = Number(dv.getBigUint64(8));
      headerSize = 16;
    } else if (size === 0) {
      size = blob.size - offset;
    }
    if (size < headerSize) break;
    out.push({ type, offset, size });
    offset += size;
  }
  return out;
}

/** Считывает сигнатуру формата (первые байты файла). */
export async function sniffContainer(blob: Blob): Promise<'iso' | 'matroska' | 'riff' | 'ogg' | 'unknown'> {
  const head = await readSlice(blob, 0, 16);
  const b = new Uint8Array(head);
  if (b.byteLength >= 12 && fourccAt(new DataView(head), 4) === 'ftyp') {
    return 'iso';
  }
  if (b.byteLength >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return 'matroska';
  }
  if (b.byteLength >= 3 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67) {
    return 'ogg';
  }
  if (b.byteLength >= 12 && String.fromCharCode(b[0], b[1], b[2], b[3]) === 'RIFF') {
    return 'riff';
  }
  return 'unknown';
}

/* ---------- Разбор дерева боксов в буфере ---------- */

/**
 * Разбирает последовательность боксов.
 * @param prefix пропускаем в начале содержимого (например 4 байта version+flags у fullbox «meta»).
 */
export function parseBoxes(buffer: ArrayBuffer, start: number, end: number, prefix = 0): BoxNode[] {
  const dv = new DataView(buffer);
  const out: BoxNode[] = [];
  let pos = start + prefix;
  let guard = 0;
  while (pos + 8 <= end && guard++ < MAX_TOP_LEVEL_BOXES) {
    let size = dv.getUint32(pos);
    const type = fourccAt(dv, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = Number(dv.getBigUint64(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end || type.length !== 4) break;
    out.push({ type, start: pos, end: pos + size, contentStart: pos + headerSize, buffer });
    pos += size;
  }
  return out;
}

/**
 * Searches for a box of a given type within an entry's buffer.
 * Useful for finding codec configuration boxes (like avcC, esds) 
 * that are embedded within a sample entry but not at a fixed offset.
 */
export function findBoxInEntry(entry: BoxNode, type: string): BoxNode | null {
  const buffer = entry.buffer;
  const end = entry.end;
  const start = entry.contentStart;
  
  const dv = new DataView(buffer);

  for (let pos = start + 4; pos <= end - 8; pos++) {
    let match = true;
    for (let i = 0; i < 4; i++) {
      if (dv.getUint8(pos + i) !== type.charCodeAt(i)) {
        match = false;
        break;
      }
    }

    if (match) {
      const sizePos = pos - 4;
      if (sizePos >= start) {
        const size = dv.getUint32(sizePos);
        if (size > 0 && size <= (end - sizePos)) {
          return {
            type,
            start: sizePos,
            end: sizePos + size,
            contentStart: sizePos + 8,
            buffer
          };
        }
      }
    }
  }
  return null;
}

export function childBoxes(node: BoxNode, prefix = 0): BoxNode[] {
  return parseBoxes(node.buffer, node.contentStart + prefix, node.end);
}

export function findChild(nodes: BoxNode[], type: string): BoxNode | null {
  return nodes.find((n) => n.type === type) ?? null;
}

export function readAscii(buffer: ArrayBuffer, start: number, length: number): string {
  const b = new Uint8Array(buffer, start, Math.max(0, length));
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

export function readUtf8(buffer: ArrayBuffer, start: number, length: number): string {
  try {
    return new TextDecoder('utf-8', { fatal: false })
      .decode(new Uint8Array(buffer, start, Math.max(0, length)))
      .replace(/\0+$/, '');
  } catch {
    return readAscii(buffer, start, length).replace(/\0+$/, '');
  }
}
