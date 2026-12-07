import './styles.css';
import { RETROCAM_VERSION } from '@retrocam/shared';
import { createExportHandlers } from './export';
import { createPreviewHandlers } from './preview';
import { loadProfiles, syncTargetsWithRegistry } from './profiles';
import { initRenderer, rendererError } from './render';
import { initUI, setStatus } from './ui';

// Загрузка и валидация встроенных профилей (этап 4)
const profiles = loadProfiles();
syncTargetsWithRegistry();

const handlers = { ...createPreviewHandlers(), ...createExportHandlers() };
initUI(handlers);
initRenderer();

if (rendererError()) {
  setStatus(rendererError()!, true);
} else if (profiles.errors.length > 0) {
  setStatus(`Ошибка загрузки профиля: ${profiles.errors[0]}`, true);
} else {
  setStatus(
    `Загружено профилей: ${profiles.cameras.length} камер, ${profiles.sources.length} исходных устройств`,
  );
}

document.title = `RetroCam v${RETROCAM_VERSION} — Converter`;
