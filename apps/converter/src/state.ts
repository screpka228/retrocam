import { DEFAULT_OVERRIDES, type Overrides, type SceneMode } from '@retrocam/shared';
import type { SceneDescription, SceneMetrics } from '@retrocam/camera-engine';
import type { ConditionWeight } from '@retrocam/profile-system';

export type { Overrides, SceneMode };

export interface AnalysisState {
  metrics: SceneMetrics;
  mix: ConditionWeight[];
  description: SceneDescription;
}

export interface DeviceOption {
  id: string;
  label: string;
  sublabel: string;
}

export interface VideoMeta {
  duration: number;
  width: number;
  height: number;
  fps: number | null;
  /** Камера из метаданных (если удалось извлечь). */
  cameraMake?: string;
  cameraModel?: string;
  codec?: string;
  /** ISO из метаданных (если есть). */
  iso?: number;
  /** Выдержка в секундах из метаданных (если есть). */
  exposureTime?: number;
}

export interface AppState {
  targets: DeviceOption[];
  targetDeviceId: string;
  /** Профиль исходного устройства (null — автоопределение). */
  sourceDeviceId: string | null;
  sourceDeviceLabel: string;
  sceneMode: SceneMode;
  overrides: Overrides;
  file: File | null;
  videoLoaded: boolean;
  meta: VideoMeta | null;
  analysis: AnalysisState | null;
  compare: boolean;
  split: number;
  bypass: boolean;
  playing: boolean;
  muted: boolean;
  exporting: boolean;
  status: string;
  statusError: boolean;
}

const defaultOverrides = (): Overrides => ({ ...DEFAULT_OVERRIDES });

/**
 * Предварительный список целевых устройств. На этапе системы профилей
 * заменяется реестром, загруженным из JSON-профилей.
 */
export const STATIC_TARGETS: DeviceOption[] = [
  { id: 'apple/iphone-5', label: 'Apple iPhone 5', sublabel: '2012 · задняя камера' },
  { id: 'samsung/galaxy-s8', label: 'Samsung Galaxy S8', sublabel: '2017 · задняя камера' },
];

let state: AppState = {
  targets: STATIC_TARGETS,
  targetDeviceId: STATIC_TARGETS[0].id,
  sourceDeviceId: null,
  sourceDeviceLabel: 'Автоопределение',
  sceneMode: 'auto',
  overrides: defaultOverrides(),
  file: null,
  videoLoaded: false,
  meta: null,
  analysis: null,
  compare: false,
  split: 0.5,
  bypass: false,
  playing: false,
  muted: false,
  exporting: false,
  status: 'RetroCam v0.1 · Интерфейс готов, подключение обработки — на следующих этапах.',
  statusError: false,
};

type Listener = (s: AppState) => void;
const listeners = new Set<Listener>();

export function getState(): AppState {
  return state;
}

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setState(patch: Partial<AppState>): void {
  state = { ...state, ...patch };
  for (const fn of listeners) fn(state);
}

export function setOverrides(patch: Partial<Overrides>): void {
  setState({ overrides: { ...state.overrides, ...patch } });
}

export function resetOverrides(): void {
  setState({ overrides: defaultOverrides() });
}

/**
 * Действующие условия съёмки для конвейера: ручной режим — одиночное условие,
 * «Авто» — смесь, предложенная анализом исходника (или «auto», если анализ
 * ещё не выполнен).
 */
export function effectiveConditions(s: AppState): ConditionWeight[] {
  if (s.sceneMode !== 'auto') return [{ condition: s.sceneMode, weight: 1 }];
  return s.analysis?.mix ?? [{ condition: 'auto', weight: 1 }];
}
