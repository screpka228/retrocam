/**
 * Контроллер предпросмотра: загрузка исходного файла в <video>,
 * метаданные (проба через mp4box + свойства элемента), воспроизведение,
 * перемотка, звук, таймлиния.
 *
 * Обработка кадров (движок camera-engine) подключается на этапе предпросмотра;
 * здесь видео показывается как есть.
 */

import { matchSourceByMetadata } from '@retrocam/profile-system';
import { probeVideoFile, containerLabel, type VideoProbe } from '@retrocam/video-processing';
import { getState, setState, type VideoMeta } from './state';
import { loadProfiles } from './profiles';
import { setExportEnabled, setScreenNote, setStatus, setTimeline, type UIHandlers } from './ui';

let videoEl: HTMLVideoElement;
let objectUrl: string | null = null;
let rafHandle = 0;

const LOAD_TIMEOUT_MS = 20000;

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

async function loadFile(file: File): Promise<void> {
  setScreenNote('Чтение метаданных…');
  setStatus(`Открытие: ${file.name}`);
  setState({ file, videoLoaded: false, meta: null, playing: false });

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
  setScreenNote(null);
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

  const container = containerLabel(probe ?? { container: 'unknown' as const, brand: null }, file.name);
  const fpsText = meta.fps ? ` · ${meta.fps} fps` : '';
  setStatus(`Готово: ${file.name} · ${container} · ${meta.width}×${meta.height}${fpsText}`);
  setExportEnabled(false, 'Экспорт подключается на этапе реализации конвейера');
}

export function createPreviewHandlers(): Pick<
  UIHandlers,
  'onFileSelected' | 'onPlayToggle' | 'onStop' | 'onSeek' | 'onMuteToggle'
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
  };
}
