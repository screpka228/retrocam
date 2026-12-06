/**
 * Типы плана обработки — общий язык между системой профилей
 * (packages/profile-system) и движком кадров (packages/camera-engine).
 */

export type SceneMode = 'auto' | 'day' | 'night' | 'indoor';

/** Ключи условий съёмки, поддерживаемые профилями. */
export type ConditionKey = Exclude<SceneMode, 'auto'> | 'auto';

/** Правки пользователя (слайдеры интерфейса). */
export interface Overrides {
  /** Дополнительная экспозиция поверх профиля, EV (-2..2). */
  exposure: number;
  /** Сдвиг баланса белого, 0..100, 50 = авто / профиль. */
  whiteBalance: number;
  /** Резкость относительно профиля, 0..100, 50 = как в профиле. */
  sharpness: number;
  /** Шумоподавление относительно профиля, 0..100, 50 = как в профиле. */
  denoise: number;
  /** Дополнительный шум сенсора, 0..100, 0 = как в профиле. */
  grain: number;
}

export const DEFAULT_OVERRIDES: Overrides = Object.freeze({
  exposure: 0,
  whiteBalance: 50,
  sharpness: 50,
  denoise: 50,
  grain: 0,
});

export interface CurvePoint {
  /** Вход 0..1 */
  x: number;
  /** Выход 0..1 */
  y: number;
}

export interface ColorParams {
  /** Температура: -1 (холоднее) .. +1 (теплее), 0 = нейтрально. */
  temperatureShift: number;
  /** Оттенок: -1 .. +1. */
  tintShift: number;
  /** Насыщенность, 0..2 (1 — нейтрально). */
  saturation: number;
  /** Вибранс, -1..1. */
  vibrance: number;
  /** Матрица цветопреобразования 3×3 (по строкам), линейное пространство. */
  matrix: number[];
}

export interface ToneParams {
  /** Экспозиция профиля, EV. */
  exposureBias: number;
  /** Гамма-коррекция средних тонов: >1 — светлее, 1 — без изменений. */
  gamma: number;
  /** Контраст, 0..2 (1 — нейтрально), опора 0.5. */
  contrast: number;
  /** Чёрная точка 0..0.2. */
  blackLevel: number;
  /** Белая точка 0.8..1. */
  whiteLevel: number;
  /** Обработка светов: -1 (приглушить) .. +1 (растянуть). */
  highlights: number;
  /** Обработка теней: -1 (осветить) .. +1 (углубить). */
  shadows: number;
  /** Тональная кривая, точки от [0,0] к [1,1]. */
  curve: CurvePoint[];
}

export interface SharpenParams {
  /** Сила нерезкого маскирования, 0..2. */
  amount: number;
  /** Радиус в пикселях, 0.5..3. */
  radius: number;
  /** Порог деталей, 0..0.1. */
  threshold: number;
}

export interface DenoiseParams {
  /** Подавление яркостного шума, 0..1. */
  luma: number;
  /** Подавление цветного шума, 0..1. */
  chroma: number;
  /** Радиус, 0.5..3. */
  radius: number;
}

export type NoiseModel = 'gaussian' | 'uniform' | 'poisson-approx';

export interface NoiseParams {
  model: NoiseModel;
  /** Амплитуда яркостного шума, 0..0.5. */
  lumaAmount: number;
  /** Амплитуда цветного шума, 0..0.5. */
  chromaAmount: number;
  /** Размер зерна в пикселях, 1..3. */
  size: number;
  /** Дрожание от кадра к кадру. */
  temporal: boolean;
  /** Усиление шума в темноте (умножитель), 0..4. */
  lowLightBoost: number;
}

export interface CharacterParams {
  /** Затемнение по краям, 0..1. */
  vignetting: number;
  /** Свечение в светах (halation), 0..1. */
  halation: number;
  /** Человекочитаемые особенности профиля (для интерфейса/документации). */
  notes: string[];
}

/**
 * Характеристика исходного устройства: описывает, что камера-источник уже
 * сделала с изображением, чтобы движок мог частично «нормализовать» материал
 * перед эмуляцией целевой камеры.
 */
export interface InputCharacter {
  /** Средняя переоценка автоэкспозиции источника, EV. */
  exposureBias: number;
  /** Приданный контраст (1 — нейтрально). */
  contrast: number;
  /** Приданная насыщенность (1 — нейтрально). */
  saturation: number;
  /** Применённое шумоподавление, 0..1 (0 — не применялось). */
  denoiseApplied: number;
  /** Применённая резкость, 0..1. */
  sharpeningApplied: number;
  /** Сжатие светов (HDR-подобная обработка), 0..1. */
  highlightRolloff: number;
}

export const NEUTRAL_INPUT: InputCharacter = Object.freeze({
  exposureBias: 0,
  contrast: 1,
  saturation: 1,
  denoiseApplied: 0,
  sharpeningApplied: 0,
  highlightRolloff: 0,
});

/** Результат нормализации исходника — ими управляет движок. */
export interface InputNormalization {
  /** Поправка экспозиции, EV (снимает переоценку источника). */
  exposureCompensation: number;
  /** Фактор контраста (приближение к нейтральному). */
  contrastFactor: number;
  /** Фактор насыщенности. */
  saturationFactor: number;
  /** Насколько исходник уже «обработан» (шумоподавление), 0..1. */
  processedLevel: number;
  /** Насколько сильна исходная резкость, 0..1 (чтобы не перерезать). */
  sourceSharpening: number;
  /** Степень возврата светов, сжатых обработкой источника, 0..1. */
  highlightRestore: number;
}

/** Полностью вычисленные параметры конвейера для одного кадра. */
export interface PipelineParams {
  color: ColorParams;
  tone: ToneParams;
  sharpen: SharpenParams;
  denoise: DenoiseParams;
  noise: NoiseParams;
  character: CharacterParams;
  normalization: InputNormalization;
  meta: PipelineMeta;
}

export interface PipelineMeta {
  profileId: string;
  sourceId: string | null;
  /** Условия съёмки после разрешения (для 'auto' — итоговый режим). */
  scene: ConditionKey;
  /** Веса условий, из которых собраны параметры (сумма = 1). */
  conditionMix: Array<{ condition: ConditionKey; weight: number }>;
  calibrationRequired: boolean;
  warnings: string[];
}
