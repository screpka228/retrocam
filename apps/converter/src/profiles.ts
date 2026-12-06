/**
 * Загрузка встроенных профилей из папки profiles/ в сборку приложения.
 *
 * JSON вшивается в бандл через import.meta.glob — профили остаются
 * самостоятельными файлами и читаются как есть. Пользовательские профили
 * (файловый импорт) добавляются отдельным путём и валидируются той же
 * функцией buildRegistry.
 */

import { buildRegistry, type CameraProfile, type ProfileRegistry, type SourceDeviceProfile } from '@retrocam/profile-system';
import { setState } from './state';

const cameraFiles = import.meta.glob('../../../profiles/*/*/profile.json', {
  eager: true,
  import: 'default',
}) as Record<string, unknown>;

const sourceFiles = import.meta.glob('../../../profiles/source-devices/*.json', {
  eager: true,
  import: 'default',
}) as Record<string, unknown>;

export interface LoadedProfiles extends ProfileRegistry {
  /** Профиль по id (целевые камеры). */
  camera(id: string): CameraProfile | undefined;
  source(id: string): SourceDeviceProfile | undefined;
}

let cached: LoadedProfiles | null = null;

export function loadProfiles(): LoadedProfiles {
  if (cached) return cached;
  const registry = buildRegistry({
    cameras: Object.values(cameraFiles),
    sources: Object.values(sourceFiles),
  });
  cached = {
    ...registry,
    camera: (id) => registry.cameras.find((p) => p.id === id),
    source: (id) => registry.sources.find((p) => p.id === id),
  };
  return cached;
}

/** Обновляет список целевых устройств в состоянии приложения из реестра. */
export function syncTargetsWithRegistry(): void {
  const { cameras } = loadProfiles();
  if (cameras.length === 0) return;
  const targets = cameras.map((p) => ({
    id: p.id,
    label: `${p.device.brand} ${p.device.model}`,
    sublabel: `${p.device.year || '?'} · ${p.device.camera}`,
  }));
  setState({ targets });
}
