import './styles.css';
import { RETROCAM_VERSION } from '@retrocam/shared';
import { createPreviewHandlers } from './preview';
import { loadProfiles, syncTargetsWithRegistry } from './profiles';
import { initUI, setStatus } from './ui';

// Загрузка и валидация встроенных профилей (этап 4)
const profiles = loadProfiles();
syncTargetsWithRegistry();

const handlers = createPreviewHandlers();
initUI(handlers);

if (profiles.errors.length > 0) {
  setStatus(`Ошибка загрузки профиля: ${profiles.errors[0]}`, true);
} else {
  setStatus(
    `Загружено профилей: ${profiles.cameras.length} камер, ${profiles.sources.length} исходных устройств`,
  );
}

document.title = `RetroCam v${RETROCAM_VERSION} — Converter`;
