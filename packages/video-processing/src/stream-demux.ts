/**
 * Потоковый demux MP4/MOV для экспорта: moov читается срезом, mdat докачивается
 * кусками — файл целиком в память не загружается. Семплы отдаются по мере
 * поступления, поэтому декодер/энкодер работают с ограниченной очередью.
 *
 * Описание кодеков (avcC / AudioSpecificConfig) извлекается из moov разбором
 * боксов вручную — независимо от того, что знает mp4box.
 */

import { createFile, MP4BoxBuffer, type ISOFile, type Movie } from 'mp4box';
import {
  childBoxes,
  findChild,
  findBoxInEntry,
  listTopLevelBoxes,
  parseBoxes,
  readAscii,
  readSlice,
  readTopLevelBox,
  sniffContainer,
  type BoxNode,
} from './iso-structure';

const CHUNK_BYTES = 6 * 1024 * 1024;
/** Бокс не больше этого размера читаем целиком, иначе — только заголовок. */
const SMALL_BOX_BYTES = 64 * 1024;
/** Сколько байт заголовка достаточно, чтобы прочитать размер бокса. */
const HEADER_BYTES = 16;
/** Потолок очереди семплов: пока вызывающий не разберёт очередь, не докачиваем. */
const MAX_PENDING_SAMPLES = 128;

export interface VideoCodecConfig {
  /** Строка кодека mp4box (например 'avc1.42001E'). */
  codec: string;
  /** Конфигурация декодера (avcC и т.п.), null если не найдена. */
  description: Uint8Array | null;
  width: number;
  height: number;
  totalSamples: number;
}

export interface AudioCodecConfig {
  codec: string;
  description: Uint8Array;
  sampleRate: number;
  channels: number;
  totalSamples: number;
}

export interface DemuxInfo {
  video: VideoCodecConfig;
  audio: AudioCodecConfig | null;
  durationUs: number;
  /** Поворот из tkhd (по часовой стрелке, градусы: 0/90/180/270). */
  rotation: 0 | 90 | 180 | 270;
  /**
   * Отрицательные ctts (v1) в видеотреке: быстрый экспорт таких файлов
   * честно отказывает — mp4-muxer пишет ctts только беззнаковой версии.
   */
  negativeCtts: boolean;
}

export interface DemuxSample {
  kind: 'video' | 'audio';
  data: Uint8Array;
  /**
   * Время показа (presentation, cts − edit list) в микросекундах. Может быть
   * отрицательным (AAC-приминг) и не монотонен в порядке выдачи — семплы
   * отдаются в порядке декодирования (DTS), как требует VideoDecoder.
   */
  timestampUs: number;
  /**
   * Время декодирования (dts − edit list) в микросекундах: строго возрастает
   * в порядке выдачи. Экспорт вычисляет ctts (pts − dts) для контейнера.
   */
  dtsUs: number;
  durationUs: number;
  isKey: boolean;
}

export class DemuxError extends Error {}

interface TrackRef {
  handler: string;
  entries: BoxNode[];
  rotation: 0 | 90 | 180 | 270;
  /** Сдвиг edit list (elst media_time) в единицах timescale трека. */
  editOffset: number;
  /** Есть ли в ctts отрицательные смещения (версия 1). */
  negativeCtts: boolean;
}

/**
 * Сдвиг из edit list трека: presentation = cts − media_time. Так таймлайн
 * совпадает с тем, что видят плееры и ffmpeg (первый кадр нередко имеет
 * cts > 0 из-за задержки кодека, а аудио из-за AAC-приминга — наоборот, минус).
 */
function readEditOffset(moov: ArrayBuffer, trak: BoxNode): number {
  const edts = findChild(childBoxes(trak), 'edts');
  const elst = edts ? findChild(childBoxes(edts), 'elst') : null;
  if (!elst) return 0;
  const dv = new DataView(moov);
  const version = dv.getUint8(elst.contentStart);
  const count = dv.getUint32(elst.contentStart + 4);
  const entrySize = version === 1 ? 20 : 12;
  let pos = elst.contentStart + 8;
  for (let i = 0; i < count; i++) {
    if (pos + entrySize > elst.end) break;
    // segment_duration, media_time (-1 = пустая правка, пропускаем)
    const mediaTime = version === 1 ? Number(dv.getBigInt64(pos + 8)) : dv.getInt32(pos + 4);
    if (mediaTime >= 0) return mediaTime;
    pos += entrySize;
  }
  return 0;
}

/**
 * Есть ли в ctts отрицательные смещения (версия 1, B-кадры вне стандартной
 * схемы). Такие файлы mp4-muxer записать не может — экспорт честно откажет.
 */
function readNegativeCtts(moov: ArrayBuffer, stbl: BoxNode | null): boolean {
  const ctts = stbl ? findChild(childBoxes(stbl), 'ctts') : null;
  if (!ctts) return false;
  const dv = new DataView(moov);
  const version = dv.getUint8(ctts.contentStart);
  if (version === 0) return false; // версия 0 беззнаковая — отрицательных нет
  const count = dv.getUint32(ctts.contentStart + 4);
  let pos = ctts.contentStart + 8;
  for (let i = 0; i < count; i++) {
    if (pos + 8 > ctts.end) break;
    // sample_count (u32) + sample_offset (i32 в версии 1)
    if (dv.getInt32(pos + 4) < 0) return true;
    pos += 8;
  }
  return false;
}

/** Поворот из матрицы tkhd (в координатах изображения с y вниз — по часовой стрелке). */
function readTrackRotation(moov: ArrayBuffer, trak: BoxNode): 0 | 90 | 180 | 270 {
  const tkhd = findChild(childBoxes(trak), 'tkhd');
  if (!tkhd) return 0;
  const dv = new DataView(moov);
  const version = dv.getUint8(tkhd.contentStart);
  const matrixAt = tkhd.contentStart + (version === 1 ? 48 : 40);
  if (matrixAt + 36 > tkhd.end) return 0;
  const toFixed = (pos: number): number => dv.getInt32(pos) / 65536;
  const a = toFixed(matrixAt);
  const b = toFixed(matrixAt + 4);
  if (Math.abs(a) > 0.01 && Math.abs(b) > 0.01) return 0; // не ортогональный поворот (масштаб/крен) не трогаем
  let deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  deg = ((deg % 360) + 360) % 360;
  if (deg % 90 !== 0) return 0;
  return deg as 0 | 90 | 180 | 270;
}

/** Разбирает moov: треки → handler_type → записи stsd. */
function walkTracks(moov: ArrayBuffer): TrackRef[] {
  const moovBoxes = parseBoxes(moov, 0, moov.byteLength);
  const root = moovBoxes.find((b) => b.type === 'moov');
  if (!root) return [];
  const out: TrackRef[] = [];
  for (const trak of childBoxes(root).filter((b) => b.type === 'trak')) {
    const mdia = findChild(childBoxes(trak), 'mdia');
    if (!mdia) continue;
    const mdiaKids = childBoxes(mdia);
    const hdlr = findChild(mdiaKids, 'hdlr');
    // hdlr: version/flags (4) + pre_defined (4) + handler_type (4)
    const handler = hdlr ? readAscii(moov, hdlr.contentStart + 8, 4).replace(/\0/g, '') : '';
    const minf = findChild(mdiaKids, 'minf');
    const stbl = minf ? findChild(childBoxes(minf), 'stbl') : null;
    const stsd = stbl ? findChild(childBoxes(stbl), 'stsd') : null;
    // stsd — fullbox: version/flags (4) + entry_count (4) перед записями
    const entries = stsd ? parseBoxes(moov, stsd.contentStart + 8, stsd.end) : [];

    out.push({
      handler,
      entries,
      rotation: readTrackRotation(moov, trak),
      editOffset: readEditOffset(moov, trak),
      negativeCtts: readNegativeCtts(moov, stbl),
    });
  }
  return out;
}

function boxBytes(node: BoxNode): Uint8Array {
  const len = node.end - node.contentStart;
  return new Uint8Array(node.buffer.slice(node.contentStart, node.contentStart + len));
}

/** Читает дескриптор MPEG-4: тег + размер (1..4 байта с продолжением). */
function readDescriptor(
  bytes: Uint8Array,
  pos: number,
): { tag: number; contentStart: number; contentEnd: number } | null {
  if (pos + 2 > bytes.length) return null;
  const tag = bytes[pos];
  let size = 0;
  let i = pos + 1;
  let byte: number;
  do {
    if (i >= bytes.length) return null;
    byte = bytes[i++];
    size = (size << 7) | (byte & 0x7f);
  } while (byte & 0x80);
  const contentStart = i;
  const contentEnd = Math.min(bytes.length, contentStart + size);
  return { tag, contentStart, contentEnd };
}

/** Извлекает AudioSpecificConfig (дескриптор 0x05) из esds. */
function extractAudioSpecificConfig(esdsContent: Uint8Array): Uint8Array | null {
  let d = readDescriptor(esdsContent, 4); // 4 байта version/flags
  if (!d || d.tag !== 0x03) return null;
  // ES_Descriptor: ES_ID (2) + flags (1), затем условные поля
  let pos = d.contentStart + 3;
  const flags = esdsContent[d.contentStart + 2] ?? 0;
  if (flags & 0x80) pos += 2;
  if (flags & 0x40) {
    if (pos >= d.contentEnd) return null;
    pos += 1 + esdsContent[pos]; // URLlength + URL
  }
  if (flags & 0x20) pos += 2;
  d = readDescriptor(esdsContent, pos);
  if (!d || d.tag !== 0x04) return null;
  // DecoderConfigDescriptor: 13 байт характеристик, затем дескрипторы
  pos = d.contentStart + 13;
  d = readDescriptor(esdsContent, pos);
  if (!d || d.tag !== 0x05) return null;
  return esdsContent.slice(d.contentStart, d.contentEnd);
}

const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** Базовый разбор AudioSpecificConfig: частота и число каналов. */
export function parseAudioSpecificConfig(asc: Uint8Array): { sampleRate: number; channels: number } {
  const getBits = (bitPos: number, count: number): number => {
    let v = 0;
    for (let i = 0; i < count; i++) {
      const b = bitPos + i;
      const byte = asc[b >> 3] ?? 0;
      v = (v << 1) | ((byte >> (7 - (b & 7))) & 1);
    }
    return v;
  };
  let bit = 5; // audioObjectType
  const freqIndex = getBits(bit, 4);
  bit += 4;
  let sampleRate: number;
  if (freqIndex === 0xf) {
    sampleRate = getBits(bit, 24);
    bit += 24;
  } else {
    sampleRate = SAMPLE_RATES[freqIndex] ?? 44100;
  }
  const channels = getBits(bit, 4) || 2;
  return { sampleRate, channels };
}

export class StreamDemux {
  info!: DemuxInfo;

  onSample: ((sample: DemuxSample) => void) | null = null;

  private file!: Blob;
  private mp4: ISOFile | null = null;
  private chunks: Array<{ start: number; end: number }> = [];
  private chunkIndex = 0;
  private videoTrackId = -1;
  private audioTrackId = -1;
  private videoEditOffset = 0;
  private audioEditOffset = 0;
  private queue: DemuxSample[] = [];
  private released: Record<number, number> = {};
  private cancelled = false;

  static async open(file: Blob): Promise<StreamDemux> {
    const self = new StreamDemux();
    self.file = file;
    await self.init();
    return self;
  }

  private async init(): Promise<void> {
    const container = await sniffContainer(this.file);
    if (container !== 'iso') {
      throw new DemuxError('Быстрый экспорт (WebCodecs) поддерживает только MP4/MOV');
    }

    const boxes = await listTopLevelBoxes(this.file);
    const moovBox = boxes.find((b) => b.type === 'moov') ?? null;
    if (!moovBox) throw new DemuxError('В файле нет завершённого moov (незавершённая запись)');

    const moov = await readTopLevelBox(this.file, 'moov');
    if (!moov) throw new DemuxError('В файле нет завершённого moov (незавершённая запись)');

    // 1. Parse tracks and codec info from moov immediately
    const tracks = walkTracks(moov);
    const videoRef = tracks.find((t) => t.handler === 'vide');
    const audioRef = tracks.find((t) => t.handler === 'soun');
    
    // Идентификаторы треков берём у mp4box после onReady: trak — контейнерный
    // бокс, номер трека лежит глубоко в tkhd, а mp4box отдаёт его точно.
    // Сдвиги edit list читаем сразу — до mp4.start(), когда пойдут семплы.
    this.videoEditOffset = videoRef?.editOffset ?? 0;
    this.audioEditOffset = audioRef?.editOffset ?? 0;

    let audio: AudioCodecConfig | null = null;

    // 2. Setup mp4box
    const mp4 = createFile(false);
    this.mp4 = mp4;
    mp4.onError = (module, message) => {
      throw new DemuxError(`mp4box (${module}): ${message}`);
    };
    mp4.onSamples = (_id, _user, samples) => {
      if (this.cancelled) return;
      for (const s of samples) {
        if (!s.data) continue;
        const isVideo = s.track_id === this.videoTrackId;
        const isAudio = s.track_id === this.audioTrackId;
        if (!isVideo && !isAudio) continue;
        const timescale = s.timescale || 1;
        const editOffset = isVideo ? this.videoEditOffset : this.audioEditOffset;
        const sample: DemuxSample = {
          kind: isVideo ? 'video' : 'audio',
          data: s.data,
          timestampUs: Math.round(((s.cts - editOffset) / timescale) * 1e6),
          dtsUs: Math.round(((s.dts - editOffset) / timescale) * 1e6),
          durationUs: Math.max(1, Math.round((s.duration / timescale) * 1e6)),
          isKey: s.is_sync,
        };
        this.queue.push(sample);
        this.onSample?.(sample);
      }
      // Отдаём память внутри mp4box: наши DemuxSample держат собственные ссылки
      // на Uint8Array, поэтому копия буфера не нужна, а таблица семплов не растёт
      // вместе с длиной файла.
      this.released[_id] = (this.released[_id] ?? 0) + samples.length;
      try {
        mp4.releaseUsedSamples(_id, this.released[_id]);
      } catch {
        /* освобождение — оптимизация, сбой не должен ронять экспорт */
      }
    };

    let info: Movie | null = null;
    mp4.onReady = (i) => {
      info = i;
    };

    // 3. Список кусков медиаданных (всё, кроме ftyp и moov)
    for (const b of boxes) {
      if (b.type === 'ftyp' || b.type === 'moov') continue;
      for (let o = b.offset; o < b.offset + b.size; o += CHUNK_BYTES) {
        this.chunks.push({ start: o, end: Math.min(b.offset + b.size, o + CHUNK_BYTES) });
      }
    }

    // 4. Заголовки боксов вместо медиаданных: mp4box умеет «перепрыгнуть» mdat,
    // зная его размер, поэтому для onReady (moov нередко лежит в конце файла)
    // содержимое mdat заранее не читаем — иначе весь файл попал бы в память
    // уже на старте.
    const ordered = [...boxes].sort((a, b) => a.offset - b.offset);
    for (const b of ordered) {
      if (b.type === 'moov') continue;
      const end = b.size <= SMALL_BOX_BYTES ? b.offset + b.size : b.offset + Math.min(HEADER_BYTES, b.size);
      const buf = await readSlice(this.file, b.offset, end);
      if (buf.byteLength > 0) mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buf, b.offset));
    }
    mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(moov, moovBox.offset));

    // 5. Запасной путь: заголовков не хватило (необычные боксы) — дочитываем
    // файл кусками, пока moov не разберётся.
    let guard = 0;
    while (!info && this.chunkIndex < this.chunks.length && guard++ < 4096) {
      const c = this.chunks[this.chunkIndex++];
      const buf = await readSlice(this.file, c.start, c.end);
      mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buf, c.start));
    }
    if (!info) throw new DemuxError('mp4box не смог разобрать moov');
    const movie: Movie = info as Movie;
    
    // 6. Finalize track IDs and codec info
    const videoTrack = movie.videoTracks[0];
    if (!videoTrack) throw new DemuxError('В файле нет видеодорожки');
    const audioTrack = movie.audioTracks[0] ?? null;
    this.videoTrackId = videoTrack.id;

    // Re-verify audio codec with movie object to set correct ID
    if (audioTrack && audioRef) {
      const mp4a = audioRef.entries.find((e) => e.type === 'mp4a');
      const esds = mp4a ? findBoxInEntry(mp4a, 'esds') : null;
      const asc = esds ? extractAudioSpecificConfig(boxBytes(esds)) : null;
      if (asc && asc.length >= 2) {
        const parsed = parseAudioSpecificConfig(asc);
        audio = {
          codec: 'mp4a.40.2',
          description: asc,
          sampleRate: audioTrack.audio?.sample_rate || parsed.sampleRate,
          channels: audioTrack.audio?.channel_count || parsed.channels,
          totalSamples: audioTrack.nb_samples ?? 0,
        };
        this.audioTrackId = audioTrack.id;
      }
    }

    const videoEntry = videoRef?.entries[0] ?? null;
    const descNode = videoEntry
      ? (findBoxInEntry(videoEntry, 'avcC') ??
        findBoxInEntry(videoEntry, 'hvcC') ??
        findBoxInEntry(videoEntry, 'av1C') ??
        findBoxInEntry(videoEntry, 'vpcC'))
      : null;

    this.info = {
      video: {
        codec: videoTrack.codec,
        description: descNode ? boxBytes(descNode) : null,
        width: videoTrack.video?.width ?? 0,
        height: videoTrack.video?.height ?? 0,
        totalSamples: videoTrack.nb_samples ?? 0,
      },
      audio,
      durationUs: movie.timescale > 0 ? Math.round((movie.duration / movie.timescale) * 1e6) : 0,
      rotation: videoRef?.rotation ?? 0,
      negativeCtts: videoRef?.negativeCtts ?? false,
    };

    if (this.videoTrackId < 0) throw new DemuxError('Не удалось определить идентификатор видеодорожки');

    mp4.setExtractionOptions(this.videoTrackId, undefined, { nbSamples: 4 });
    if (this.info.audio && this.audioTrackId >= 0) {
      mp4.setExtractionOptions(this.audioTrackId, undefined, { nbSamples: 4 });
    }
    mp4.start();
  }

  /**
   * Докачивает следующий кусок файла (реальные смещения). false — больше нечего.
   * При заполненной очереди семплов докачка откладывается (true), вызывающий
   * обязан отбирать семплы через take()/onSample — так память ограничена размером
   * одного куска.
   */
  async pump(): Promise<boolean> {
    if (this.cancelled || this.chunkIndex >= this.chunks.length) return false;
    if (this.queue.length >= MAX_PENDING_SAMPLES) return true;
    const c = this.chunks[this.chunkIndex++];
    const buf = await readSlice(this.file, c.start, c.end);
    try {
      this.mp4?.appendBuffer(MP4BoxBuffer.fromArrayBuffer(buf, c.start));
    } catch (err) {
      throw new DemuxError(`Ошибка чтения медиаданных: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.chunkIndex < this.chunks.length;
  }

  get exhausted(): boolean {
    return this.chunkIndex >= this.chunks.length;
  }

  finish(): void {
    try {
      this.mp4?.flush();
    } catch {
      /* flush необязателен, ошибки игнорируем — семплы уже собраны */
    }
  }

  get pending(): number {
    return this.queue.length;
  }

  take(): DemuxSample | null {
    return this.queue.shift() ?? null;
  }

  cancel(): void {
    this.cancelled = true;
    this.queue = [];
    this.mp4 = null;
  }
}
