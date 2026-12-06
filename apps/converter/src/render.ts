/**
 * Подключение движка предпросмотра к интерфейсу: расчёт плана обработки
 * (профиль × условия × исходник × правки) и отрисовка кадров WebGL2
 * поверх <video>. При отсутствии WebGL2 остаётся исходное видео —
 * движок сообщает об этом честно, без имитации обработки.
 */

import { packUniforms, PreviewRenderer } from '@retrocam/camera-engine';
import { resolvePipelineParams } from '@retrocam/profile-system';
import { effectiveConditions, getState, subscribe, type AppState } from './state';
import { loadProfiles } from './profiles';

let renderer: PreviewRenderer | null = null;
let videoEl: HTMLVideoElement;
let canvasEl: HTMLCanvasElement;
let rafRender = 0;
let frameSeed = 0;
let started = false;

function renderFrame(): void {
  rafRender = 0;
  if (!renderer?.ok) return;
  const s = getState();
  if (!s.videoLoaded || s.bypass) return;
  if (videoEl.readyState < 2 || !videoEl.videoWidth) return;

  const profile = loadProfiles().camera(s.targetDeviceId);
  if (!profile) return;
  const source = s.sourceDeviceId ? (loadProfiles().source(s.sourceDeviceId) ?? null) : null;

  const plan = resolvePipelineParams({
    profile,
    source,
    conditions: effectiveConditions(s),
    overrides: s.overrides,
  });
  renderer.render(videoEl, packUniforms(plan), frameSeed);
}

/** Однократная перерисовка (после изменения настроек). */
function scheduleRender(): void {
  if (!rafRender) rafRender = requestAnimationFrame(renderFrame);
}

/** Вид: канвас поверх видео; в сравнении обрабатываемая часть — справа («После»), байпас — исходник. */
function applyViewState(s: AppState): void {
  const visible = Boolean(renderer?.ok) && s.videoLoaded && !s.bypass;
  canvasEl.hidden = !visible;
  canvasEl.style.clipPath = s.compare ? `inset(0 0 0 ${(s.split * 100).toFixed(2)}%)` : '';
}

function armFrameLoop(): void {
  const rvfc = (
    videoEl as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    }
  ).requestVideoFrameCallback;

  if (typeof rvfc === 'function') {
    const tick = () => {
      videoEl.requestVideoFrameCallback!(() => {
        frameSeed = (frameSeed + 1) % 100000;
        renderFrame();
        tick();
      });
    };
    tick();
    return;
  }

  // Fallback без rVFC: перерисовка на каждый кадр анимации только при
  // воспроизведении (плюс разовые перерисовки по scheduleRender).
  const rafLoop = () => {
    if (!videoEl.paused && !videoEl.ended) {
      frameSeed = (frameSeed + 1) % 100000;
      renderFrame();
    }
    requestAnimationFrame(rafLoop);
  };
  requestAnimationFrame(rafLoop);
}

export function initRenderer(): void {
  if (started) return;
  started = true;

  videoEl = document.getElementById('video') as HTMLVideoElement;
  canvasEl = document.getElementById('previewCanvas') as HTMLCanvasElement;
  renderer = new PreviewRenderer(canvasEl);

  videoEl.addEventListener('loadeddata', scheduleRender);
  videoEl.addEventListener('seeked', scheduleRender);
  subscribe((s) => {
    applyViewState(s);
    scheduleRender();
  });

  armFrameLoop();
  applyViewState(getState());

  // Отладочный хук (только в dev): позволяет принудительно перерисовать кадр
  // и прочитать пиксели для проверки конвейера в браузере.
  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>).__retrocam = {
      renderFrame,
      plan: () => {
        const s = getState();
        const profile = loadProfiles().camera(s.targetDeviceId);
        const source = s.sourceDeviceId ? (loadProfiles().source(s.sourceDeviceId) ?? null) : null;
        if (!profile) return null;
        return resolvePipelineParams({
          profile,
          source,
          conditions: effectiveConditions(s),
          overrides: s.overrides,
        });
      },
      renderer: () => renderer,
      video: () => videoEl,
      canvas: () => canvasEl,
      exposure: () => getState().overrides.exposure,
    };
  }
}

/** Сообщение об отказе WebGL2 (вызывается после инициализации UI). */
export function rendererError(): string | null {
  return renderer?.error ?? null;
}
