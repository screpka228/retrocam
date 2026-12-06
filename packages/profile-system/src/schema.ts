import type {
  CharacterParams,
  ColorParams,
  ConditionKey,
  DenoiseParams,
  InputCharacter,
  NoiseParams,
  SharpenParams,
  ToneParams,
} from '@retrocam/shared';

export const SCHEMA_VERSION = 1;

export interface DeviceInfo {
  brand: string;
  model: string;
  /** Год выхода устройства. */
  year: number;
  /** Описание камеры (например «задняя камера»). */
  camera: string;
}

/** Частичные переопределения параметров для условий съёмки. */
export interface ConditionOverrides {
  color?: Partial<ColorParams>;
  tone?: Partial<ToneParams>;
  sharpen?: Partial<SharpenParams>;
  denoise?: Partial<DenoiseParams>;
  noise?: Partial<NoiseParams>;
  character?: Partial<CharacterParams>;
}

/** JSON-профиль целевой камеры (profiles/<brand>/<model>/profile.json). */
export interface CameraProfile {
  schemaVersion: number;
  /** Стабильный идентификатор, например «apple/iphone-5». */
  id: string;
  /** Версия профиля (semver). */
  version: string;
  device: DeviceInfo;
  /** true — значения предварительные, требуют калибровки на реальных снимках. */
  calibrationRequired: boolean;
  description?: string;
  color: ColorParams;
  tone: ToneParams;
  sharpen: SharpenParams;
  denoise: DenoiseParams;
  noise: NoiseParams;
  character: CharacterParams;
  /** Переопределения по условиям освещения. */
  conditions: Partial<Record<ConditionKey, ConditionOverrides>>;
}

/** JSON-профиль исходного устройства (profiles/source-devices/*.json). */
export interface SourceDeviceProfile {
  schemaVersion: number;
  id: string;
  version: string;
  device: DeviceInfo;
  description?: string;
  /** Сопоставление с метаданными видео (подстрочное сравнение). */
  metadataMatch: {
    cameraMake?: string;
    cameraModel?: string;
  };
  /** Как обработка исходника отклоняет материал от нейтрального. */
  inputCharacter: InputCharacter;
}

export type ValidationResult<T> =
  | { ok: true; value: T; warnings: string[] }
  | { ok: false; errors: string[] };
