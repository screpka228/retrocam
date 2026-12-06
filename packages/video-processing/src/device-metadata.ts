/**
 * Извлечение метаданных камеры из moov-бокса (ISO-BMFF / QuickTime).
 *
 * Поддерживаются два источника:
 *  1. mdta-ключи Apple (`com.apple.quicktime.make`, `.model`, `.ISO-speed` …)
 *     в `meta/keys` + `meta/ilst` — так iPhone записывает теги в видео.
 *  2. Классические итоговые атомы QuickTime (`©mak`, `©mod`, `©swr`, `©day`).
 *
 * Если метаданные отсутствуют (типично для Android), возвращается пустой
 * объект — интерфейс предлагает выбрать исходное устройство вручную.
 */

import { childBoxes, findChild, parseBoxes, readAscii, readUtf8, type BoxNode } from './iso-structure';

export interface DeviceMetadata {
  make?: string;
  model?: string;
  software?: string;
  creationDate?: string;
  iso?: number;
  exposureTime?: number;
  fNumber?: number;
}

interface KeyRule {
  pattern: RegExp;
  field: keyof DeviceMetadata;
}

const KEY_RULES: KeyRule[] = [
  { pattern: /\.make$/i, field: 'make' },
  { pattern: /\.model$/i, field: 'model' },
  { pattern: /\.software$/i, field: 'software' },
  { pattern: /creationdate|\.datetime$|\.date$/i, field: 'creationDate' },
  { pattern: /iso[\-\s]?speed|\.iso$/i, field: 'iso' },
  { pattern: /exposure/i, field: 'exposureTime' },
  { pattern: /fnumber|f-number/i, field: 'fNumber' },
];

const LEGACY_FOURCC: Array<{ fourcc: string; field: keyof DeviceMetadata }> = [
  { fourcc: '©mak', field: 'make' },
  { fourcc: 'makr', field: 'make' },
  { fourcc: '©mod', field: 'model' },
  { fourcc: 'modl', field: 'model' },
  { fourcc: '©swr', field: 'software' },
  { fourcc: '©too', field: 'software' },
  { fourcc: '©day', field: 'creationDate' },
];

function matchKey(key: string): (keyof DeviceMetadata) | null {
  for (const rule of KEY_RULES) if (rule.pattern.test(key)) return rule.field;
  return null;
}

function isLegacyKey(type: string): (keyof DeviceMetadata) | null {
  for (const l of LEGACY_FOURCC) if (l.fourcc === type) return l.field;
  return null;
}

function parseKeysBox(node: BoxNode): string[] {
  const dv = new DataView(node.buffer);
  // fullbox: version+flags (4), entry_count (4)
  let pos = node.contentStart + 4 + 4;
  const keys: string[] = [];
  while (pos + 8 <= node.end) {
    const size = dv.getUint32(pos);
    if (size < 8 || pos + size > node.end) break;
    const valueLength = size - 8;
    // namespace (mdta) занимает первые 4 байта значения? Нет: layout = size(4) + namespace(4) + value
    const namespace = readAscii(node.buffer, pos + 4, 4);
    if (namespace === 'mdta') {
      keys.push(readUtf8(node.buffer, pos + 8, valueLength));
    } else {
      // Неожиданный формат — считаем, что строка начинается сразу
      keys.push(readUtf8(node.buffer, pos + 4, size - 4));
      break;
    }
    pos += size;
  }
  return keys;
}

interface DataValue {
  type: number;
  text: string;
  int: number | null;
}

function parseDataBox(node: BoxNode): DataValue {
  const dv = new DataView(node.buffer);
  const type = dv.getUint32(node.contentStart);
  const payloadStart = node.contentStart + 8; // type_indicator(4) + locale(4)
  const length = Math.max(0, node.end - payloadStart);

  if (type !== 1 && length > 0) {
    let num: number | null = null;
    if (type === 23 && length === 8) num = dv.getFloat64(payloadStart);
    else if (type === 21 && length === 4) num = dv.getInt32(payloadStart);
    else if (type === 21 && length === 8) num = Number(dv.getBigInt64(payloadStart));
    else if (length === 4) num = dv.getUint32(payloadStart);
    else if (length === 2) num = dv.getUint16(payloadStart);
    else if (length === 1) num = dv.getUint8(payloadStart);
    if (num !== null && Number.isFinite(num)) return { type, text: String(num), int: num };
  }

  const text = readUtf8(node.buffer, payloadStart, length);
  const numeric = Number(text);
  return { type, text, int: text !== '' && Number.isFinite(numeric) ? numeric : null };
}

function collectFromIlst(entries: BoxNode[], keys: string[], out: DeviceMetadata): void {
  for (const entry of entries) {
    let field: (keyof DeviceMetadata) | null = isLegacyKey(entry.type);
    if (!field) {
      // индексированный mdta-запись: fourcc содержит числовой индекс (1-based)
      const dv = new DataView(entry.buffer);
      const index = dv.getUint32(entry.start + 4);
      const printable = /^[\x20-\x7e]{4}$/.test(entry.type);
      if (!printable && index >= 1 && index <= keys.length) {
        field = matchKey(keys[index - 1]);
      }
    }
    if (!field) continue;
    const data = findChild(childBoxes(entry), 'data');
    if (!data) continue;
    const value = parseDataBox(data);
    assignField(out, field, value);
  }
}

function assignField(out: DeviceMetadata, field: keyof DeviceMetadata, value: DataValue): void {
  if (field === 'iso' || field === 'exposureTime' || field === 'fNumber') {
    const num = value.int ?? (value.text ? Number(value.text) : NaN);
    if (Number.isFinite(num) && num > 0) out[field] = num;
    return;
  }
  const text = value.text.trim();
  if (text && out[field] === undefined) out[field] = text;
}

/** Находит все боксы meta на верхних уровнях moov (moov/meta и moov/udta/meta). */
function findMetaNodes(moov: BoxNode[]): BoxNode[] {
  const found: BoxNode[] = [];
  const moovMeta = findChild(moov, 'meta');
  if (moovMeta) found.push(moovMeta);
  const udta = findChild(moov, 'udta');
  if (udta) {
    const udtaMeta = findChild(childBoxes(udta), 'meta');
    if (udtaMeta) found.push(udtaMeta);
  }
  return found;
}

/**
 * Классический текстовый атом QuickTime в udta (не ilst): заголовок,
 * служебные байты (version/длина/язык) и строка. Пример реального layout:
 * `©mak`: 00 05 55 C4 "Apple".
 */
function readLegacyText(node: BoxNode): string {
  const b = new Uint8Array(node.buffer, node.contentStart, node.end - node.contentStart);
  const printable = (v: number) => v >= 0x20 && v <= 0x7e;
  let end = b.length;
  while (end > 0 && !printable(b[end - 1])) end--;
  let start = end;
  while (start > 0 && printable(b[start - 1])) start--;
  if (start >= end) return '';
  let text = '';
  for (let i = start; i < end; i++) text += String.fromCharCode(b[i]);
  return text.trim();
}

export function extractDeviceMetadata(moovBuffer: ArrayBuffer): DeviceMetadata {
  const out: DeviceMetadata = {};
  const moov = parseBoxes(moovBuffer, 0, moovBuffer.byteLength);
  if (moov.length === 0 || moov[0].type !== 'moov') return out;

  const children = childBoxes(moov[0]);
  for (const meta of findMetaNodes(children)) {
    const metaChildren = childBoxes(meta, 4); // fullbox: version+flags
    const keysNode = findChild(metaChildren, 'keys');
    const keys = keysNode ? parseKeysBox(keysNode) : [];
    const ilst = findChild(metaChildren, 'ilst');
    if (ilst) collectFromIlst(childBoxes(ilst), keys, out);
  }

  // Классические итоговые атомы QuickTime (если не найдены выше)
  const udta = findChild(children, 'udta');
  if (udta) {
    const udtaChildren = childBoxes(udta);
    for (const node of udtaChildren) {
      const field = isLegacyKey(node.type);
      if (!field) continue;
      const data = findChild(childBoxes(node), 'data');
      const text = data ? parseDataBox(data).text : readLegacyText(node);
      if (text) assignField(out, field, { type: 1, text, int: Number(text) });
    }
  }

  return out;
}
