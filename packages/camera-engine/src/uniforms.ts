import type { PipelineParams } from '@retrocam/shared';
import { buildCurveLUT } from './curve-lut';

/**
 * Сводка параметров для шейдера: план обработки → плоский набор uniform'ов.
 *
 * Здесь же соединяются нормализация исходника и параметры целевого профиля
 * (см. комментарии к полям). Чистая функция — тестируется без WebGL.
 */
export interface PackedUniforms {
  /** Экспозиция, EV: профиль + правки + нормализация источника. */
  exposure: number;
  gamma: number;
  /** Контраст профиля, скорректированный на контраст источника. */
  contrast: number;
  black: number;
  white: number;
  /** -1 приглушить света … +1 растянуть; сюда же входит возврат светов источника. */
  highlights: number;
  shadows: number;
  /** Температура -1…+1, оттенок -1…+1. */
  temp: number;
  tint: number;
  /** Насыщенность (профиль × нормализация) и вибранс. */
  saturation: number;
  vibrance: number;
  /** Матрица 3×3 по строкам. */
  matrix: Float32Array;
  sharpAmount: number;
  sharpRadius: number;
  sharpThreshold: number;
  denoiseLuma: number;
  denoiseChroma: number;
  denoiseRadius: number;
  noiseLuma: number;
  noiseChroma: number;
  noiseSize: number;
  /** 1 — шум меняется от кадра к кадру. */
  noiseTemporal: number;
  noiseLowLight: number;
  vignette: number;
  halation: number;
  /** LUT тональной кривой, RGBA8 256×1. */
  curve: Uint8Array;
}

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));

export function packUniforms(plan: PipelineParams): PackedUniforms {
  const { color, tone, sharpen, denoise, noise, character, normalization } = plan;

  const matrix = new Float32Array(9);
  for (let i = 0; i < 9; i++) matrix[i] = color.matrix[i] ?? (i % 4 === 0 ? 1 : 0);

  return {
    exposure: tone.exposureBias + normalization.exposureCompensation,
    gamma: tone.gamma,
    contrast: tone.contrast * normalization.contrastFactor,
    black: tone.blackLevel,
    white: tone.whiteLevel,
    // Возврат светов источника = лёгкое «растяжение» поверх профиля
    highlights: clamp(tone.highlights + 0.35 * normalization.highlightRestore, -1, 1),
    shadows: tone.shadows,
    temp: color.temperatureShift,
    tint: color.tintShift,
    saturation: color.saturation * normalization.saturationFactor,
    vibrance: color.vibrance,
    matrix,
    // Сильная исходная резкость — режем добавляемую, чтобы не перерезать
    sharpAmount: sharpen.amount * Math.max(0, 1 - 0.5 * normalization.sourceSharpening),
    sharpRadius: sharpen.radius,
    sharpThreshold: sharpen.threshold,
    // Уже сильно обработанный исходник требует меньшего дополнительного шумоподавления
    denoiseLuma: denoise.luma * Math.max(0, 1 - 0.35 * normalization.processedLevel),
    denoiseChroma: denoise.chroma * Math.max(0, 1 - 0.35 * normalization.processedLevel),
    denoiseRadius: denoise.radius,
    noiseLuma: noise.lumaAmount,
    noiseChroma: noise.chromaAmount,
    noiseSize: noise.size,
    noiseTemporal: noise.temporal ? 1 : 0,
    noiseLowLight: noise.lowLightBoost,
    vignette: character.vignetting,
    halation: character.halation,
    curve: buildCurveLUT(tone.curve),
  };
}
