/**
 * Этап 9: экспорт обработанного видео.
 *
 * Два честных режима:
 *  1. Быстрый (WebCodecs): StreamDemux читает MP4/MOV кусками (файл целиком
 *     в память не грузится) → VideoDecoder → обработка кадра WebGL2 на
 *     оффскрин-канвасе → VideoEncoder → mp4-muxer. Звук AAC-LC — пасsthrough
 *     без перекодирования. Прогресс и отмена на каждом шаге.
 *  2. Реальный час (MediaRecorder): обработка кадров <video> идёт в реальном
 *     времени, результат пишется с canvas.captureStream(). Используется,
 *     когда WebCodecs или контейнер недоступны. Ограничения проговариваются
 *     в статусе, а не прячутся.
 *
 * Кнопка экспорта disabled, если нет WebGL2, профиля или поддержки записи:
 * вместо фейковой заглушки — честная причина.
 */

import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { packUniforms, PreviewRenderer } from '@retrocam/camera-engine';
import { StreamDemux, DemuxError, type DemuxSample, type VideoProbe } from '@retrocam/video-processing';
import { currentPlan, rendererError } from './render';
import { getState, setState, subscribe } from './state';
import { setExportEnabled, setExportProgress, setStatus, type UIHandlers } from './ui';

export class ExportError extends Error {}

/** Флаг отмены: живёт один на текущий экспорт. */
interface RunContext {
  cancelled: boolean;
}

let sourceFile: File | null = null;
let sourceProbe: VideoProbe | null = null;
let currentRun: RunContext | null = null;

const hasWebCodecs = (): boolean =>
  typeof VideoEncoder === 'function' && typeof VideoDecoder === 'function';

const hasMediaRecorder = (): boolean => {
  const proto = HTMLCanvasElement.prototype as HTMLCanvasElement & { captureStream?: unknown };
  return typeof MediaRecorder === 'function' && typeof proto.captureStream === 'function';
};

const delay = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- Доступность экспорта ---------- */

interface Availability {
  ok: boolean;
  note: string;
}

function availability(): Availability {
  const s = getState();
  if (!s.videoLoaded || !sourceFile) return { ok: false, note: 'Ожидание исходного файла' };
  if (!currentPlan()) return { ok: false, note: 'Выберите камеру-цель в разделе «Камеры»' };

  const glError = rendererError();
  if (glError) return { ok: false, note: glError };

  const iso = sourceProbe ? sourceProbe.container === 'iso' : true;
  if (hasWebCodecs() && iso) {
    return { ok: true, note: 'Быстрый экспорт (WebCodecs) · MP4' };
  }
  if (hasMediaRecorder()) {
    return {
      ok: true,
      note: iso
        ? 'Экспорт в реальном времени (MediaRecorder) — WebCodecs недоступен'
        : 'Экспорт в реальном времени (MediaRecorder) — быстрый путь не поддерживает этот контейнер',
    };
  }
  return {
    ok: false,
    note: 'Браузер не поддерживает WebCodecs и MediaRecorder — запись невозможна',
  };
}

/** Задаёт исходный файл для экспорта (вызывается контроллером предпросмотра). */
export function setExportSource(file: File | null, probe: VideoProbe | null = null): void {
  sourceFile = file;
  sourceProbe = probe;
  refreshExportAvailability();
}

/** Пересчитывает доступность кнопки (после загрузки файла, смены профиля и т.п.). */
export function refreshExportAvailability(): void {
  if (currentRun) return; // идёт экспорт — кнопка управляется прогрессом
  const a = availability();
  setExportEnabled(a.ok, a.note);
}

/** Отмена текущего экспорта (кнопка «Отмена» или загрузка нового файла). */
export function cancelExport(): void {
  if (currentRun) currentRun.cancelled = true;
}

/* ---------- Общее ---------- */

function outName(file: File, ext: string): string {
  const base = file.name.replace(/\.[^.]+$/, '');
  return `${base}_retrocam${ext}`;
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function toExportError(err: unknown): ExportError | DemuxError | Error {
  if (err instanceof ExportError || err instanceof DemuxError || err instanceof Error) return err;
  return new ExportError(String(err));
}

async function runExport(file: File): Promise<void> {
  if (currentRun) return;
  const run: RunContext = { cancelled: false };
  currentRun = run;
  setState({ exporting: true });
  setExportProgress(0, 'Подготовка…');

  try {
    const iso = sourceProbe ? sourceProbe.container === 'iso' : true;
    if (hasWebCodecs() && iso) {
      await runWebCodecsExport(file, run);
    } else {
      await runRealtimeExport(file, run);
    }
    setStatus(run.cancelled ? 'Экспорт отменён' : 'Экспорт завершён — файл сохранён');
  } catch (err) {
    setStatus(`Экспорт не удался: ${toExportError(err).message}`, true);
  } finally {
    currentRun = null;
    setState({ exporting: false });
    setExportProgress(null);
    refreshExportAvailability();
  }
}

/* ---------- Быстрый путь: WebCodecs ---------- */

/** Битрейт выхода: 0.12 бит на пиксель-кадр, в разумных границах. */
function outputBitrate(width: number, height: number, fps: number): number {
  return Math.round(Math.min(30e6, Math.max(1e6, width * height * fps * 0.12)));
}

/**
 * Уровень H.264 по размеру кадра (MaxFS в макроблоках 16×16).
 * Профили перебираются от baseline к high: старые устройства (iPhone 5)
 * честно отсеются через isConfigSupported.
 */
function h264Level(width: number, height: number): string {
  const frameSizeMb = Math.ceil(width / 16) * Math.ceil(height / 16);
  // [level_idc, MaxFS в макроблоках]
  const table: Array<[number, number]> = [
    [10, 99],
    [11, 396],
    [12, 396],
    [13, 396],
    [20, 396],
    [21, 792],
    [22, 1620],
    [30, 1620],
    [31, 3600],
    [32, 5120],
    [40, 8192],
    [41, 8192],
    [42, 8704],
    [50, 22080],
    [51, 36864],
    [52, 36864],
    [60, 139264],
    [61, 139264],
    [62, 139264],
  ];
  const level = table.find(([, max]) => frameSizeMb <= max)?.[0] ?? 62;
  return level.toString(16).toUpperCase().padStart(2, '0');
}

async function encoderSupports(
  codec: string,
  width: number,
  height: number,
  fps: number,
): Promise<boolean> {
  try {
    const res = await VideoEncoder.isConfigSupported({
      codec,
      width,
      height,
      framerate: fps,
      bitrate: outputBitrate(width, height, fps),
      latencyMode: 'realtime',
    });
    return Boolean(res.supported);
  } catch {
    return false;
  }
}

interface OutputCodec {
  codec: string;
  muxerCodec: 'avc' | 'vp9';
}

async function pickOutputCodec(width: number, height: number, fps: number): Promise<OutputCodec> {
  const levelHex = h264Level(width, height);
  for (const profile of ['42E0', '4D40', '6400']) {
    const codec = `avc1.${profile}${levelHex}`;
    if (await encoderSupports(codec, width, height, fps)) return { codec, muxerCodec: 'avc' };
  }
  // Запасной вариант: VP9 в MP4 (поддерживает mp4-muxer)
  if (await encoderSupports('vp09.00.51.08', width, height, fps)) {
    return { codec: 'vp09.00.51.08', muxerCodec: 'vp9' };
  }
  throw new ExportError('Браузер не нашёл поддерживаемый видеокодек (нужен H.264 или VP9)');
}

/** AAC-LC ли исходник? Пасsthrough безопасен только для LC. */
function isAacLc(description: Uint8Array): boolean {
  const aot = (description[0]! >> 3) & 0x1f;
  return aot === 2;
}

/** Соответствие семпл демуксера → ожидаемому кадру (порядок DTS сохраняется). */
interface PendingFrame {
  dtsUs: number;
  durationUs: number;
}

async function runWebCodecsExport(file: File, run: RunContext): Promise<void> {
  const demux = await StreamDemux.open(file);
  if (run.cancelled) {
    demux.cancel();
    return;
  }

  const video = demux.info.video;
  if (!video.width || !video.height || !video.totalSamples) {
    demux.cancel();
    throw new ExportError('В файле нет видео-кадров');
  }
  if (demux.info.negativeCtts) {
    demux.cancel();
    throw new ExportError(
      'Исходник использует отрицательные смещения кадров (ctts v1) — быстрый экспорт не может их записать. Перекодируйте файл, например, через ffmpeg.',
    );
  }

  const plan = currentPlan();
  if (!plan) {
    demux.cancel();
    throw new ExportError('Выберите камеру-цель');
  }
  const uniforms = packUniforms(plan);

  const meta = getState().meta;
  const durationSec = meta?.duration || 0;
  let fps = meta?.fps ?? 0;
  if (!fps && durationSec > 0) fps = video.totalSamples / durationSec;
  if (!fps || !Number.isFinite(fps)) fps = 30;

  const out = await pickOutputCodec(video.width, video.height, fps);
  if (run.cancelled) {
    demux.cancel();
    return;
  }

  // Звук: пасsthrough только AAC-LC (mp4-muxer генерирует ASC для LC),
  // иначе экспорт идёт без звука — с честной заметкой ниже.
  const audio = demux.info.audio;
  const passthrough = Boolean(audio && isAacLc(audio.description));
  let passthroughBroken = false;

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: out.muxerCodec,
      width: video.width,
      height: video.height,
      frameRate: fps,
      rotation: demux.info.rotation,
    },
    audio: passthrough
      ? { codec: 'aac', sampleRate: audio!.sampleRate, numberOfChannels: audio!.channels }
      : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'cross-track-offset',
  });

  // Оффскрин-канвас для обработки кадров: движок предпросмотра переиспользуется
  const canvas = document.createElement('canvas');
  const renderer = new PreviewRenderer(canvas);
  if (!renderer.ok) {
    demux.cancel();
    throw new ExportError(renderer.error ?? 'Обработка недоступна: нет WebGL2');
  }

  let failed: ExportError | null = null;
  const onCodecError = (e: Error): void => {
    failed = new ExportError(`Ошибка кодека: ${e.message}`);
  };

  // Очереди соответствия. Семплы уходят в декодер в порядке DTS; кадры из
  // декодера выходят в порядке показа (presentation) или кодирования — режим
  // определяем по двум первым кадрам. Чанки энкодера — в порядке encode().
  const toDecoder: PendingFrame[] = [];
  const toEncoder: Array<{ ctso: number }> = [];

  let muxedVideoChunks = 0;
  let videoFramesEncoded = 0;
  let lastKeyPtsUs = Number.NEGATIVE_INFINITY;
  let videoSamplesTaken = 0;
  let audioChunks = 0;
  let lastProgressPct = -1;

  // mp4-muxer пересчитывает базовый сдвиг (min первых DTS треков) на каждом
  // чанке, пока хотя бы у одного трека нет первого чанка. Аудио-сэмплы приходят
  // раньше первого закодированного кадра — копим их и сливаем только после
  // первого видео-чанка, иначе треки рассинхронизируются.
  const audioBacklog: DemuxSample[] = [];
  let videoTrackStarted = false;

  const addAudioSample = (sample: DemuxSample): void => {
    // mp4-muxer запрещает отрицательные таймстемпы, а первый AAC-сэмпл
    // из-за приминга уходит «в минус» (его и не показывают плееры —
    // тот же edit list обрезает его в исходнике). Считаем обрезку честной.
    if (sample.timestampUs < 0) return;
    try {
      muxer.addAudioChunkRaw(sample.data, 'key', sample.timestampUs, sample.durationUs);
      audioChunks++;
    } catch (err) {
      // Аудио не должно ронять видео-экспорт — сообщаем честно
      console.warn('audio passthrough failed', err);
      passthroughBroken = true;
    }
  };

  const encoder = new VideoEncoder({
    output: (chunk, meta_) => {
      const pending = toEncoder.shift();
      if (!pending) return;
      // ctso (ctts) вычислено при отдаче кадра в энкодер; отрицательные
      // значения отсечены там же (см. проверку negativeCtts и encodeFrame)
      try {
        muxer.addVideoChunk(chunk, meta_ ?? undefined, chunk.timestamp, pending.ctso);
        muxedVideoChunks++;
        if (!videoTrackStarted) {
          // Первый видео-чанк закрепил базу сдвига — можно вливать аудио
          videoTrackStarted = true;
          for (const backlogSample of audioBacklog.splice(0)) addAudioSample(backlogSample);
        }
      } catch (err) {
        failed = new ExportError(`Мультиплексор: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    error: onCodecError,
  });

  encoder.configure({
    codec: out.codec,
    width: video.width,
    height: video.height,
    bitrate: outputBitrate(video.width, video.height, fps),
    framerate: fps,
    latencyMode: 'realtime',
    ...(out.muxerCodec === 'avc' ? { avc: { format: 'avc' as const } } : {}),
  });

  // Порядок выхода кадров из декодера зависит от реализации браузера: Chrome
  // отдаёт кадры в порядке показа (presentation), а не в порядке кодирования.
  // Режим узнаём по двум первым кадрам, буфер держит максимум пару кадров.
  let outputOrderKnown = false;
  let presentationOrder = true;
  let prevDecodedPtsUs: number | null = null;
  const decodedBuffer: VideoFrame[] = [];

  const encodeFrame = (frame: VideoFrame): void => {
    const pending = presentationOrder ? undefined : toDecoder.shift();
    let ctso = 0;
    if (!presentationOrder) {
      // Порядок кодирования: ctts = pts − dts для того же кадра
      if (!pending) {
        frame.close();
        failed = new ExportError('Несогласованные таймстемпы кадров');
        return;
      }
      ctso = frame.timestamp - pending.dtsUs;
      if (ctso < 0) {
        frame.close();
        failed = new ExportError('Отрицательное смещение кадра (ctts v1) в исходнике');
        return;
      }
    }
    try {
      if (!renderer.renderSource(frame, frame.displayWidth, frame.displayHeight, uniforms, videoFramesEncoded)) {
        throw new ExportError('браузер не смог передать кадр в обработку');
      }
      const outFrame = new VideoFrame(canvas, {
        timestamp: frame.timestamp,
        duration: frame.duration ?? pending?.durationUs ?? Math.round(1_000_000 / fps),
        alpha: 'discard',
      });
      frame.close();
      // Ключевой кадр: первый и далее каждые ~2 с по таймлайну показа
      const isKey = videoFramesEncoded === 0 || frame.timestamp - lastKeyPtsUs >= 2_000_000;
      if (isKey) lastKeyPtsUs = frame.timestamp;
      videoFramesEncoded++;
      encoder.encode(outFrame, { keyFrame: isKey });
      outFrame.close();
      toEncoder.push({ ctso });
    } catch (err) {
      frame.close();
      failed = new ExportError(`Обработка кадра: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const pumpDecoded = (): void => {
    while (outputOrderKnown && decodedBuffer.length > 0 && !failed) {
      encodeFrame(decodedBuffer.shift()!);
    }
  };

  const decoder = new VideoDecoder({
    output: (frame) => {
      if (!outputOrderKnown) {
        if (prevDecodedPtsUs === null) {
          prevDecodedPtsUs = frame.timestamp;
        } else {
          presentationOrder = frame.timestamp >= prevDecodedPtsUs;
          outputOrderKnown = true;
        }
      }
      decodedBuffer.push(frame);
      pumpDecoded();
    },
    error: onCodecError,
  });

  decoder.configure({
    codec: video.codec,
    codedWidth: video.width,
    codedHeight: video.height,
    description: video.description ?? undefined,
  });

  const cleanup = (): void => {
    for (const buffered of decodedBuffer.splice(0)) buffered.close();
    try {
      if (decoder.state !== 'closed') decoder.close();
    } catch {
      /* уже закрыт */
    }
    try {
      if (encoder.state !== 'closed') encoder.close();
    } catch {
      /* уже закрыт */
    }
    renderer.dispose();
    demux.cancel();
  };

  const progress = (): void => {
    const pct = Math.floor((videoSamplesTaken / video.totalSamples) * 100);
    if (pct === lastProgressPct) return;
    lastProgressPct = pct;
    setExportProgress(videoSamplesTaken / video.totalSamples, `${pct}%`);
  };

  const handleSample = (sample: ReturnType<StreamDemux['take']>): void => {
    if (!sample) return;
    if (sample.kind === 'video') {
      toDecoder.push({ dtsUs: sample.dtsUs, durationUs: sample.durationUs });
      decoder.decode(
        new EncodedVideoChunk({
          type: sample.isKey ? 'key' : 'delta',
          timestamp: sample.timestampUs,
          duration: sample.durationUs,
          data: sample.data,
        }),
      );
      videoSamplesTaken++;
      progress();
    } else if (passthrough) {
      if (videoTrackStarted) addAudioSample(sample);
      else audioBacklog.push(sample);
    }
  };

  try {
    let ticks = 0;
    let demuxDone = false;

    while (true) {
      if (run.cancelled) return;
      if (failed) throw failed;
      if (encoder.state === 'closed' || decoder.state === 'closed') {
        throw new ExportError('Кодек неожиданно закрылся');
      }

      const sample = demux.take();
      if (sample) {
        // Backpressure: пока декодер/энкодер перегружены — не накачиваем дальше
        if (sample.kind === 'video') {
          while (
            !run.cancelled &&
            !failed &&
            (decoder.decodeQueueSize > 8 || encoder.encodeQueueSize > 8)
          ) {
            await delay(4);
          }
          if (run.cancelled) return;
          if (failed) throw failed;
        }
        handleSample(sample);
      } else if (!demuxDone) {
        if (demux.exhausted) {
          demuxDone = true;
          demux.finish(); // mp4box отдаёт остаток семплов при flush
        } else {
          await demux.pump();
        }
      } else {
        break; // все семплы отданы и обработаны
      }

      // Отдаём кадр браузеру: интерфейс и прогресс остаются живыми
      if (++ticks % 16 === 0) await delay(0);
    }

    if (run.cancelled) return;

    // Дожидаемся всех кадров
    await decoder.flush();
    if (failed) throw failed;
    // Видео из одного кадра: порядок выхода узнать не удалось — кадр
    // обрабатываем сразу (по умолчанию порядок показа)
    outputOrderKnown = true;
    pumpDecoded();
    if (failed) throw failed;
    await encoder.flush();
    if (failed) throw failed;

    if (muxedVideoChunks === 0) throw new ExportError('Не удалось закодировать ни одного кадра');

    if (run.cancelled) return;
    muxer.finalize();

    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    setExportProgress(1, '100%');
    saveBlob(blob, outName(file, '.mp4'));

    const notes: string[] = [];
    if (audioChunks > 0) notes.push(`звук AAC пасsthrough (${audioChunks} сэмплов)`);
    else if (audio && !passthrough) notes.push('звук исходника не AAC-LC — экспорт без звука');
    else if (passthroughBroken) notes.push('звуковой поток не записался');
    if (notes.length > 0) console.info(`[export] ${notes.join('; ')}`);
  } finally {
    cleanup();
  }
}

/* ---------- Запасной путь: MediaRecorder в реальном времени ---------- */

function pickRecorderMime(): string | null {
  const candidates = [
    'video/mp4;codecs=avc1.42E01F,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const m of candidates) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return null;
}

async function runRealtimeExport(file: File, run: RunContext): Promise<void> {
  const plan = currentPlan();
  if (!plan) throw new ExportError('Выберите камеру-цель');
  const uniforms = packUniforms(plan);

  const videoEl = document.getElementById('video') as HTMLVideoElement | null;
  if (!videoEl || !videoEl.videoWidth) throw new ExportError('Видео не загружено');

  const canvas = document.createElement('canvas');
  const renderer = new PreviewRenderer(canvas);
  if (!renderer.ok) throw new ExportError(renderer.error ?? 'Обработка недоступна: нет WebGL2');

  const mime = pickRecorderMime();
  if (!mime) {
    renderer.dispose();
    throw new ExportError('MediaRecorder не поддерживает MP4 и WebM в этом браузере');
  }

  const w = videoEl.videoWidth;
  const h = videoEl.videoHeight;
  const fps = Math.round(getState().meta?.fps ?? 30) || 30;
  const bitrate = outputBitrate(w, h, fps);

  const canvasProto = canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream };
  if (typeof canvasProto.captureStream !== 'function') {
    renderer.dispose();
    throw new ExportError('Браузер не поддерживает canvas.captureStream()');
  }
  const stream = canvasProto.captureStream(fps);

  let audioNote: string | null = null;
  try {
    const media = videoEl as HTMLVideoElement & { captureStream?: () => MediaStream };
    const fromVideo = typeof media.captureStream === 'function' ? media.captureStream() : null;
    const tracks = fromVideo?.getAudioTracks() ?? [];
    if (tracks.length > 0) stream.addTrack(tracks[0]!);
    else audioNote = 'браузер не отдал аудиотрек — экспорт без звука';
  } catch {
    audioNote = 'звук исходника не переносится в запись';
  }

  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate });
  const parts: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) parts.push(e.data);
  };
  const stopped = new Promise<void>((resolve) => {
    recorder.onstop = () => resolve();
  });

  const wasMuted = videoEl.muted;
  const originTime = videoEl.currentTime;
  const duration = videoEl.duration > 0 ? videoEl.duration : 0;

  videoEl.pause();
  videoEl.currentTime = 0;
  // Звук нужен записи: captureStream отдаёт аудио только при воспроизведении,
  // поэтому на время экспорта элемент не глушим (об ограничении — в статусе).
  videoEl.muted = false;
  recorder.start(250);

  try {
    await videoEl.play();
  } catch (err) {
    if (recorder.state !== 'inactive') recorder.stop();
    await stopped;
    videoEl.muted = wasMuted;
    renderer.dispose();
    throw new ExportError(
      `Браузер не дал автовоспроизведение: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  setStatus('Экспорт в реальном времени: идёт воспроизведение со звуком');

  let raf = 0;
  let seed = 0;
  let failedFrames = 0;
  let uploadFailed = false;
  const tick = (): void => {
    if (run.cancelled || uploadFailed || videoEl.paused) return;
    if (renderer.renderSource(videoEl, w, h, uniforms, seed++)) {
      failedFrames = 0;
    } else if (++failedFrames >= 30) {
      // Секунда без единого кадра — запись была бы чёрной, честно останавливаемся
      uploadFailed = true;
      videoEl.pause();
      return;
    }
    if (duration > 0) {
      const frac = Math.min(0.99, videoEl.currentTime / duration);
      setExportProgress(frac, `Реальное время: ${Math.round(frac * 100)}%`);
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);

  // Ждём конца воспроизведения, отмены или сбоя обработки кадров
  while (!run.cancelled && !uploadFailed && !videoEl.ended) await delay(100);

  videoEl.pause();
  cancelAnimationFrame(raf);
  renderer.dispose();

  if (recorder.state !== 'inactive') recorder.stop();
  await stopped;

  videoEl.muted = wasMuted;
  videoEl.currentTime = originTime;

  if (run.cancelled) return;
  if (uploadFailed) throw new ExportError('Экспорт невозможен: браузер не смог передать кадр в обработку');

  const type = mime.split(';')[0]!;
  const ext = type === 'video/mp4' ? '.mp4' : '.webm';
  const blob = new Blob(parts, { type });
  setExportProgress(1, '100%');
  saveBlob(blob, outName(file, ext));

  const notes = ['запись в реальном времени (MediaRecorder)'];
  if (audioNote) notes.push(audioNote);
  if (ext === '.webm') notes.push('контейнер WebM — быстрый путь не поддержал исходный формат');
  console.info(`[export] ${notes.join('; ')}`);
}

/* ---------- Хендлеры интерфейса ---------- */

export function createExportHandlers(): Pick<UIHandlers, 'onExport' | 'onCancelExport'> {
  subscribe(() => refreshExportAvailability());
  refreshExportAvailability();

  return {
    onExport: () => {
      const file = sourceFile ?? getState().file;
      if (!file || currentRun) return;
      void runExport(file);
    },
    onCancelExport: () => cancelExport(),
  };
}
