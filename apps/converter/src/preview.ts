/**
 * Контроллер предпросмотра: загрузка исходного файла в <video>,
 * метаданные (проба через mp4box + свойства элемента), воспроизведение,
 * перемотка, звук, таймлиния.
 *
 * Обработка кадров (движок camera-engine) подключается на этапе предпросмотра;
 * здесь видео показывается как есть.
 */

import { matchSourceByMetadata } from '@retrocam/profile-system';
import {
  aggregateFrames,
  analyzeFrame,
  describeScene,
  suggestConditionMix,
} from '@retrocam/camera-engine';
import { probeVideoFile, containerLabel, type VideoProbe } from '@retrocam/video-processing';
import { effectiveConditions, getState, setState, type AnalysisState, type VideoMeta } from './state';
import { loadProfiles } from './profiles';
import {
  setAnalysis,
  setExportEnabled,
  setScreenNote,
  setStatus,
  setTimeline,
  type UIHandlers,
} from './ui';
import { cancelExport, setExportSource } from './export';

let videoEl: HTMLVideoElement;
let objectUrl: string | null = null;
let rafHandle = 0;

const LOAD_TIMEOUT_MS = 20000;
/** Кадров для анализа исходника (распределяются по всей длительности). */
const ANALYZE_FRAMES = 8;
/** Максимальная ширина кадра для анализа (для скорости). */
const ANALYZE_MAX_WIDTH = 480;

function currentDuration(): number {
  const d = videoEl.duration;
  return Number.isFinite(d) && d > 0 ? d : 0;
}

function timelineTick(): void {
  setTimeline(videoEl.currentTime, currentDuration());
  if (!videoEl.paused && !videoEl.ended) {
    rafHandle = requestAnimationFrame(timelineTick);
  } else {
    rafHandle = 0;
  }
}

function wireVideoEvents(): void {
  videoEl.addEventListener('play', () => {
    setState({ playing: true });
    if (!rafHandle) rafHandle = requestAnimationFrame(timelineTick);
  });
  videoEl.addEventListener('pause', () => {
    setState({ playing: false });
    setTimeline(videoEl.currentTime, currentDuration());
  });
  videoEl.addEventListener('ended', () => setState({ playing: false }));
  videoEl.addEventListener('loadedmetadata', () => {
    setTimeline(videoEl.currentTime, currentDuration());
  });
  videoEl.addEventListener('error', () => {
    // Ошибка после успешной загрузки (например, потеря буфера) — сообщаем, но не роняем сессию
    if (getState().videoLoaded && videoEl.error) {
      setStatus(`Ошибка воспроизведения (код ${videoEl.error.code})`, true);
    }
  });
}

function waitForMetadata(): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      videoEl.removeEventListener('loadedmetadata', onOk);
      videoEl.removeEventListener('error', onErr);
      resolve(ok);
    };
    const onOk = () => finish(true);
    const onErr = () => finish(false);
    const timer = setTimeout(() => finish(false), LOAD_TIMEOUT_MS);
    videoEl.addEventListener('loadedmetadata', onOk);
    videoEl.addEventListener('error', onErr);
    if (videoEl.readyState >= 1) finish(true);
  });
}

function seekTo(time: number): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      videoEl.removeEventListener('seeked', done);
      resolve();
    };
    const timer = setTimeout(done, 3000);
    videoEl.addEventListener('seeked', done);
    videoEl.currentTime = time;
  });
}

/**
 * Анализ исходника: сэмплирует кадры по всей длительности, считает метрики
 * и предлагает смесь условий съёмки. Возвращает null, если кадры прочитать
 * не удалось (тогда панель анализа остаётся скрытой — без имитации).
 */
async function analyzeSource(duration: number): Promise<AnalysisState | null> {
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  if (!vw || !vh) return null;

  const scale = Math.min(1, ANALYZE_MAX_WIDTH / vw);
  const w = Math.max(2, Math.round(vw * scale));
  const h = Math.max(2, Math.round(vh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  const origin = videoEl.currentTime;
  const count = duration > 0 ? ANALYZE_FRAMES : 1;
  const stats = [];

  try {
    for (let i = 0; i < count; i++) {
      const t = duration > 0 ? (duration * (i + 0.5)) / count : 0;
      await seekTo(Math.min(t, Math.max(0, duration - 0.05)));
      ctx.drawImage(videoEl, 0, 0, w, h);
      stats.push(analyzeFrame(ctx.getImageData(0, 0, w, h).data, w, h));
    }
  } catch (err) {
    console.warn('analysis failed', err);
    return null;
  } finally {
    videoEl.currentTime = origin;
  }

  const metrics = aggregateFrames(stats);
  const mix = suggestConditionMix(metrics);
  return { metrics, mix, description: describeScene(metrics, mix) };
}

async function loadFile(file: File): Promise<void> {
  // Идущий экспорт отменяется: кадры нового файла он обрабатывать не должен
  cancelExport();
  setExportSource(null, null);

  setScreenNote('Чтение метаданных…');
  setStatus(`Открытие: ${file.name}`);
  setState({ file, videoLoaded: false, meta: null, playing: false, analysis: null });
  setAnalysis(null);

  const probePromise = probeVideoFile(file).catch((err) => {
    console.warn('probe failed', err);
    return null as VideoProbe | null;
  });

  // Подготовка элемента
  videoEl.pause();
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(file);
  videoEl.src = objectUrl;

  const ok = await waitForMetadata();
  const probe = await probePromise;

  if (!ok) {
    videoEl.hidden = true;
    setScreenNote(
      'Не удалось прочитать файл. Браузер должен поддерживать формат — рекомендуются MP4 (H.264) или WebM.',
      true,
    );
    setStatus('Файл не поддерживается браузером', true);
    setExportSource(null, null);
    setExportEnabled(false, 'Исходный файл не прочитан');
    return;
  }

  const meta: VideoMeta = {
    duration: currentDuration() || probe?.durationSec || 0,
    width: videoEl.videoWidth,
    height: videoEl.videoHeight,
    fps: probe?.fps ?? null,
    cameraMake: probe?.make ?? undefined,
    cameraModel: probe?.model ?? undefined,
    codec: probe?.codec ?? undefined,
  };

  videoEl.hidden = false;
  videoEl.muted = getState().muted;
  setState({ videoLoaded: true, meta });
  setTimeline(0, meta.duration);

  // Автоопределение исходного устройства по метаданным (если пользователь
  // не выбрал устройство вручную)
  if (getState().sourceDeviceId === null) {
    const matched = matchSourceByMetadata(loadProfiles().sources, probe?.make, probe?.model);
    setState({
      sourceDeviceId: matched?.id ?? null,
      sourceDeviceLabel: matched ? `${matched.device.brand} ${matched.device.model}` : 'Автоопределение',
    });
  }

  // Анализ исходника: метрики кадров + предложенные условия съёмки (этап 7)
  setScreenNote('Анализ исходника…');
  const analysis = await analyzeSource(meta.duration);
  if (analysis) {
    setState({ analysis });
    setAnalysis({
      light: analysis.description.light,
      scene: analysis.description.scene,
      noise: analysis.description.noise,
      clipping: analysis.description.clipping,
      whiteBalance: analysis.description.whiteBalance,
    });
  } else {
    setAnalysis(null);
  }
  setScreenNote(null);

  const container = containerLabel(probe ?? { container: 'unknown' as const, brand: null }, file.name);
  const fpsText = meta.fps ? ` · ${meta.fps} fps` : '';
  setStatus(`Готово: ${file.name} · ${container} · ${meta.width}×${meta.height}${fpsText}`);
  setExportSource(file, probe);
}

export function createPreviewHandlers(): Pick<
  UIHandlers,
  'onFileSelected' | 'onPlayToggle' | 'onStop' | 'onSeek' | 'onMuteToggle' | 'onSceneChange'
> {
  videoEl = document.getElementById('video') as HTMLVideoElement;
  if (!videoEl) throw new Error('#video not found');
  wireVideoEvents();

  return {
    onFileSelected: (file) => {
      void loadFile(file);
    },
    onPlayToggle: () => {
      if (videoEl.paused) {
        void videoEl.play().catch((err: unknown) => {
          setStatus('Воспроизведение заблокировано браузером — нажмите ещё раз', true);
          console.warn(err);
        });
      } else {
        videoEl.pause();
      }
    },
    onStop: () => {
      videoEl.pause();
      videoEl.currentTime = 0;
      setTimeline(0, currentDuration());
    },
    onSeek: (fraction) => {
      const d = currentDuration();
      if (d > 0) {
        videoEl.currentTime = Math.min(d, Math.max(0, fraction * d));
        setTimeline(videoEl.currentTime, d);
      }
    },
    onMuteToggle: (muted) => {
      videoEl.muted = muted;
    },
    onSceneChange: (mode) => {
      const names: Record<string, string> = { auto: 'Авто', day: 'День', night: 'Ночь', indoor: 'Помещение' };
      const mix = effectiveConditions(getState());
      if (mode === 'auto' && getState().analysis) {
        const dominant = mix.reduce((a, b) => (b.weight > a.weight ? b : a));
        setStatus(`Условия съёмки: авто → ${names[dominant.condition] ?? dominant.condition}`);
      } else {
        setStatus(`Условия съёмки: ${names[mode] ?? mode}`);
      }
    },
  };
}
