import type { CameraProfile, SourceDeviceProfile } from './schema';
import { validateCameraProfile, validateSourceProfile } from './validate';

export interface ProfileRegistry {
  cameras: CameraProfile[];
  sources: SourceDeviceProfile[];
  errors: string[];
  warnings: string[];
}

/** Собирает реестр из сырых JSON-объектов, отбраковывая некорректные. */
export function buildRegistry(raw: { cameras: unknown[]; sources: unknown[] }): ProfileRegistry {
  const registry: ProfileRegistry = { cameras: [], sources: [], errors: [], warnings: [] };

  for (const item of raw.cameras) {
    const result = validateCameraProfile(item);
    if (result.ok) {
      const id = result.value.id;
      if (registry.cameras.some((p) => p.id === id)) {
        registry.errors.push(`camera profile ${id}: дубликат идентификатора`);
        continue;
      }
      registry.cameras.push(result.value);
      registry.warnings.push(...result.warnings.map((w) => `camera profile ${id}: ${w}`));
    } else {
      const id = isRecordLike(item) && typeof item.id === 'string' ? item.id : '?';
      registry.errors.push(`camera profile ${id}: ${result.errors.join('; ')}`);
    }
  }

  for (const item of raw.sources) {
    const result = validateSourceProfile(item);
    if (result.ok) {
      const id = result.value.id;
      if (registry.sources.some((p) => p.id === id)) {
        registry.errors.push(`source profile ${id}: дубликат идентификатора`);
        continue;
      }
      registry.sources.push(result.value);
      registry.warnings.push(...result.warnings.map((w) => `source profile ${id}: ${w}`));
    } else {
      const id = isRecordLike(item) && typeof item.id === 'string' ? item.id : '?';
      registry.errors.push(`source profile ${id}: ${result.errors.join('; ')}`);
    }
  }

  return registry;
}

function isRecordLike(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Подбирает профиль исходного устройства по метаданным видео. */
export function matchSourceByMetadata(
  sources: SourceDeviceProfile[],
  cameraMake?: string | null,
  cameraModel?: string | null,
): SourceDeviceProfile | null {
  const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();
  const make = norm(cameraMake);
  const model = norm(cameraModel);
  if (!make && !model) return null;

  let best: { source: SourceDeviceProfile; score: number } | null = null;
  for (const source of sources) {
    const mMake = norm(source.metadataMatch.cameraMake);
    const mModel = norm(source.metadataMatch.cameraModel);
    // Если профиль знает модель, а видео сообщает другую модель — не подходим.
    if (mModel && model && !model.includes(mModel)) continue;
    let score = 0;
    if (mModel && model) score += 3;
    if (mMake && make) score += 1;
    if (score > 0 && (!best || score > best.score)) best = { source, score };
  }
  return best?.source ?? null;
}
