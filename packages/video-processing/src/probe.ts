/**
 * Проба исходного видео: длительность, разрешение, FPS, кодек и метаданные
 * камеры. Работает только с заголовками (moov), не читает mdat — файл в
 * память целиком не загружается.
 *
 * Для не-ISO контейнеров (WebM и т.п.) возвращает то, что удалось определить:
 * расшифровку контейнера, остальное добирается из HTMLVideoElement.
 */

import { BoxParser, createFile, MP4BoxBuffer } from 'mp4box';
import { extractDeviceMetadata, type DeviceMetadata } from './device-metadata';
import { parseBoxes, readTopLevelBox, sniffContainer, type BoxNode } from './iso-structure';

export type ContainerKind = 'iso' | 'matroska' | 'riff' | 'ogg' | 'unknown';

export interface VideoProbe extends DeviceMetadata {
  container: ContainerKind;
  /** Бренд контейнера (например 'qt  ' — QuickTime). */
  brand: string | null;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  codec: string | null;
  hasAudio: boolean;
}

interface Mp4Track {
  codec?: string;
  track_width?: number;
  track_height?: number;
  video?: { width: number; height: number };
  timescale?: number;
  samples_duration?: number;
  nb_samples?: number;
}

interface Mp4Movie {
  brands?: string[];
  timescale?: number;
  duration?: number;
  videoTracks?: Mp4Track[];
  audioTracks?: unknown[];
}

/* ---------- Подготовка moov для mp4box ---------- */

function isRegisteredBox(type: string): boolean {
  return (
    type in (BoxParser.box as Record<string, unknown>) ||
    type in (BoxParser.sampleEntry as Record<string, unknown>) ||
    type in (BoxParser.sampleGroupEntry as Record<string, unknown>)
  );
}

function writeFourcc(buffer: ArrayBuffer, pos: number, type: string): void {
  const b = new Uint8Array(buffer, pos, 4);
  for (let i = 0; i < 4; i++) b[i] = type.charCodeAt(i);
}

/**
 * mp4box бросает ошибку на незарегистрированных fourcc (©mak, ©mod, числовые
 * записи ilst) и прекращает разбор moov целиком. Переименовываем такие боксы
 * в 'free' (пропускаются) — свои метаданные мы читаем из исходного буфера,
 * а трекам mp4box'у «чужие» udta-атомы не нужны.
 */
function sanitizeTree(buffer: ArrayBuffer, nodes: BoxNode[]): void {
  for (const node of nodes) {
    if (!isRegisteredBox(node.type)) {
      writeFourcc(buffer, node.start + 4, 'free');
      continue;
    }
    if (node.type === 'udta') sanitizeTree(buffer, parseBoxes(buffer, node.contentStart, node.end));
    else if (node.type === 'meta') sanitizeTree(buffer, parseBoxes(buffer, node.contentStart + 4, node.end));
    else if (node.type === 'ilst') sanitizeTree(buffer, parseBoxes(buffer, node.contentStart, node.end));
  }
}

function makeFtyp(): ArrayBuffer {
  const buf = new ArrayBuffer(16);
  const dv = new DataView(buf);
  dv.setUint32(0, 16);
  writeFourcc(buf, 4, 'ftyp');
  writeFourcc(buf, 8, 'isom');
  dv.setUint32(12, 0x00000200);
  return buf;
}

/**
 * Собирает буфер для mp4box: реальный (или синтетический) ftyp + moov.
 * Без ftyp mp4box падает при чтении брендов.
 * Используется пробером.
 */
function buildIsoBuffer(ftyp: ArrayBuffer | null, moov: ArrayBuffer): ArrayBuffer {
  const head = ftyp && ftyp.byteLength >= 16 ? ftyp : makeFtyp();
  const out = new Uint8Array(head.byteLength + moov.byteLength);
  out.set(new Uint8Array(head), 0);
  out.set(new Uint8Array(moov), head.byteLength);
  const moovNodes = parseBoxes(out.buffer, head.byteLength, out.byteLength);
  sanitizeTree(out.buffer, moovNodes);
  return out.buffer;
}

function parseMoovAsMovie(moov: ArrayBuffer): Mp4Movie | null {
  const file = createFile(false);
  let ready: Mp4Movie | null = null;
  file.onReady = (info) => {
    ready = info as unknown as Mp4Movie;
  };
  try {
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(moov, 0));
  } catch {
    return null;
  }
  return ready;
}

function trackFps(track: Mp4Track): number | null {
  const n = track.nb_samples ?? 0;
  const dur = track.samples_duration ?? 0;
  const ts = track.timescale ?? 0;
  if (n <= 0 || dur <= 0 || ts <= 0) return null;
  const fps = n / (dur / ts);
  if (!Number.isFinite(fps) || fps <= 0 || fps > 1000) return null;
  return Math.round(fps * 100) / 100;
}

export async function probeVideoFile(file: Blob): Promise<VideoProbe> {
  const container = await sniffContainer(file);
  const probe: VideoProbe = {
    container,
    brand: null,
    durationSec: null,
    width: null,
    height: null,
    fps: null,
    codec: null,
    hasAudio: false,
  };

  if (container !== 'iso') return probe;

  const [moov, ftyp] = await Promise.all([readTopLevelBox(file, 'moov'), readTopLevelBox(file, 'ftyp')]);
  if (!moov) return probe; // записанный на ходу файл без завершённого moov

  const meta = extractDeviceMetadata(moov);
  Object.assign(probe, meta);

  const movie = parseMoovAsMovie(buildIsoBuffer(ftyp, moov));
  if (movie) {
    const brand = movie.brands?.length ? movie.brands[0] : null;
    probe.brand = brand;
    const ts = movie.timescale ?? 0;
    if (ts > 0 && typeof movie.duration === 'number' && movie.duration > 0) {
      probe.durationSec = movie.duration / ts;
    }
    probe.hasAudio = (movie.audioTracks?.length ?? 0) > 0;
    const video = movie.videoTracks?.[0];
    if (video) {
      probe.codec = video.codec ?? null;
      probe.width = video.video?.width ?? video.track_width ?? null;
      probe.height = video.video?.height ?? video.track_height ?? null;
      probe.fps = trackFps(video);
    }
  }

  return probe;
}

/** Человекочитаемый контейнер из бренда/расширения. */
export function containerLabel(probe: Pick<VideoProbe, 'brand' | 'container'>, fileName = ''): string {
  if (probe.brand) {
    const brand = probe.brand.trim().toLowerCase();
    if (brand === 'qt') return 'QuickTime (MOV)';
    if (probe.brand.startsWith('isom') || brand === 'mp4') return 'MPEG-4 (MP4)';
  }
  const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : '';
  switch (probe.container) {
    case 'iso':
      return ext === 'mov' ? 'QuickTime (MOV)' : ext ? ext.toUpperCase() : 'ISO-BMFF';
    case 'matroska':
      return 'WebM / Matroska';
    case 'riff':
      return 'RIFF (AVI/WEBP)';
    case 'ogg':
      return 'Ogg';
    default:
      return ext ? ext.toUpperCase() : 'Не определён';
  }
}
