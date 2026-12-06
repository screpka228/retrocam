import './styles.css';
import { RETROCAM_VERSION } from '@retrocam/shared';
import { createPreviewHandlers } from './preview';
import { initUI } from './ui';

const handlers = createPreviewHandlers();
initUI(handlers);

document.title = `RetroCam v${RETROCAM_VERSION} — Converter`;
