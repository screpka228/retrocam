/**
 * Анализ исходного материала по кадрам (без привязки к WebGL — чистые
 * функции над пикселями, тестируются в vitest).
 *
 * Метрики: освещённость, клиппинг светов/теней, оценка шума,
 * детализация, теплота/холодность сцены (признак indoor-освещения).
 *
 * Оценки приблизительные: это метрики для подбора условий съёмки,
 * а не измерительная телеметрия камеры.
 */

import { normalizeConditions, type ConditionWeight } from '@retrocam/profile-system';

export interface FrameStats {
  meanLuma: number;
  medianLuma: number;
  highlightClip: number;
  shadowClip: number;
  noiseSigma: number;
  detail: number;
  /** Средняя разница R−B: >0 — тёплая сцена, <0 — холодная. */
  warmth: number;
}

export interface SceneMetrics {
  frames: number;
  meanLuma: number;
  medianLuma: number;
  highlightClip: number;
  shadowClip: number;
  noiseSigma: number;
  detail: number;
  warmth: number;
}

export interface SceneDescription {
  light: string;
  scene: string;
  noise: string;
  clipping: string;
  whiteBalance: string;
}

const median = (arr: Float32Array): number => {
  if (arr.length === 0) return 0;
  const sorted = Float32Array.from(arr).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Анализ одного кадра (RGBA, 8 бит). */
export function analyzeFrame(data: Uint8ClampedArray, width: number, height: number): FrameStats {
  const pixels = width * height;
  const hist = new Uint32Array(64);
  let sumLuma = 0;
  let sumR = 0;
  let sumB = 0;
  let highlight = 0;
  let shadow = 0;

  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    const r = data[o] / 255;
    const g = data[o + 1] / 255;
    const b = data[o + 2] / 255;
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    sumLuma += l;
    sumR += r;
    sumB += b;
    hist[Math.min(63, (l * 64) | 0)]++;
    // Пересвет: высокая яркость или клип по всем каналам одновременно —
    // насыщенный цвет (максимум одного канала) пересветом не считаем.
    if (l > 0.97 || (r > 0.995 && g > 0.995 && b > 0.995)) highlight++;
    if (l < 0.03) shadow++;
  }

  let cum = 0;
  let medianBin = 0;
  for (let i = 0; i < 64; i++) {
    cum += hist[i];
    if (cum >= pixels / 2) {
      medianBin = i;
      break;
    }
  }

  // Оценка шума: медиана |высокочастотной остатки| на плоских участках.
  const hp: number[] = [];
  const lap2: number[] = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const o = i * 4;
      const c = 0.2126 * data[o] + 0.7152 * data[o + 1] + 0.0722 * data[o + 2];
      const up = o - width * 4;
      const down = o + width * 4;
      const left = o - 4;
      const right = o + 4;
      const avgN =
        (0.2126 * (data[up] + data[down] + data[left] + data[right]) +
          0.7152 * (data[up + 1] + data[down + 1] + data[left + 1] + data[right + 1]) +
          0.0722 * (data[up + 2] + data[down + 2] + data[left + 2] + data[right + 2])) /
        4;
      const h = Math.abs(c - avgN) / 255;
      hp.push(h);
      // Лапласиан по зелёному каналу (наиболее детализированному) — оценка детализации
      const lapV = 4 * data[o + 1] - data[up + 1] - data[down + 1] - data[left + 1] - data[right + 1];
      lap2.push((lapV / 255) * (lapV / 255));
    }
  }

  const medianHp = median(Float32Array.from(hp));
  // σ ≈ median|hp| / (0.6745 · 1.06) ≈ median|hp| · 1.397 (для гауссова шума)
  const noiseSigma = Math.min(0.5, medianHp * 1.397);
  const detail = lap2.length ? lap2.reduce((s, v) => s + v, 0) / lap2.length : 0;

  return {
    meanLuma: pixels ? sumLuma / pixels : 0,
    medianLuma: (medianBin + 0.5) / 64,
    highlightClip: pixels ? highlight / pixels : 0,
    shadowClip: pixels ? shadow / pixels : 0,
    noiseSigma,
    detail,
    warmth: pixels ? sumR / pixels - sumB / pixels : 0,
  };
}

/** Усреднение статистики по выборке кадров. */
export function aggregateFrames(stats: FrameStats[]): SceneMetrics {
  if (stats.length === 0) {
    return {
      frames: 0,
      meanLuma: 0,
      medianLuma: 0,
      highlightClip: 0,
      shadowClip: 0,
      noiseSigma: 0,
      detail: 0,
      warmth: 0,
    };
  }
  const avg = (f: (s: FrameStats) => number) =>
    stats.reduce((sum, s) => sum + f(s), 0) / stats.length;
  return {
    frames: stats.length,
    meanLuma: avg((s) => s.meanLuma),
    medianLuma: avg((s) => s.medianLuma),
    highlightClip: avg((s) => s.highlightClip),
    shadowClip: avg((s) => s.shadowClip),
    noiseSigma: avg((s) => s.noiseSigma),
    detail: avg((s) => s.detail),
    warmth: avg((s) => s.warmth),
  };
}

/**
 * Смесь условий съёмки по метрикам:
 *  - темнота → «ночь», яркость → «день»;
 *  - тёплый оттенок при неярком свете → «помещение»;
 *  - заметные пересветы при яркости → усиление «дня».
 */
export function suggestConditionMix(m: SceneMetrics): ConditionWeight[] {
  const l = m.meanLuma;
  let day = 0;
  let indoor = 0;
  let night = 0;

  if (l < 0.14) {
    night = 1;
  } else if (l < 0.33) {
    night = 0.75;
    indoor = 0.25;
  } else if (l < 0.58) {
    night = 0.1;
    indoor = 0.6;
    day = 0.3;
  } else {
    day = 1;
  }

  if (m.warmth > 0.04 && l < 0.8) {
    indoor += 0.35;
    day = Math.max(0, day - 0.35);
    night = Math.max(0, night - 0.1);
  }
  if (m.highlightClip > 0.01 && l > 0.5) {
    day += 0.3;
    indoor = Math.max(0, indoor - 0.3);
  }

  return normalizeConditions([
    { condition: 'day', weight: day },
    { condition: 'indoor', weight: indoor },
    { condition: 'night', weight: night },
  ]);
}

const dominantCondition = (mix: ConditionWeight[]): string => {
  let best = mix[0];
  for (const c of mix) if (c.weight > best.weight) best = c;
  return best.condition;
};

/** Человекочитаемое резюме анализа для интерфейса. */
export function describeScene(m: SceneMetrics, mix: ConditionWeight[]): SceneDescription {
  const sceneNames: Record<string, string> = {
    day: 'День',
    night: 'Ночь',
    indoor: 'Помещение',
    auto: 'Авто',
  };

  let light: string;
  if (m.meanLuma < 0.14) light = 'Очень темно';
  else if (m.meanLuma < 0.33) light = 'Тускло';
  else if (m.meanLuma < 0.58) light = 'Средне';
  else light = 'Ярко';

  let noise: string;
  if (m.noiseSigma < 0.012) noise = 'Низкий';
  else if (m.noiseSigma < 0.035) noise = 'Средний';
  else noise = 'Высокий';

  const hi = m.highlightClip * 100;
  const sh = m.shadowClip * 100;
  let clipping: string;
  if (hi < 0.5 && sh < 0.5) clipping = 'Потерь нет';
  else clipping = `Света ${hi.toFixed(1)}% · Тени ${sh.toFixed(1)}%`;

  let whiteBalance: string;
  if (m.warmth > 0.04) whiteBalance = 'Тёплый (оценка)';
  else if (m.warmth < -0.02) whiteBalance = 'Холодный (оценка)';
  else whiteBalance = 'Нейтральный (оценка)';

  return {
    light,
    scene: sceneNames[dominantCondition(mix)] ?? 'Авто',
    noise,
    clipping,
    whiteBalance,
  };
}
