// In-page JS shared with the Python harness (recall_agent/harness/browser.py, replay.py), loaded from the one source
// server/browser_recall/replay-page-js.json (edit there). RENDER_JS embeds PAGE_JS at the __PAGE_JS__ marker.
import { readFileSync } from 'node:fs';

const js = JSON.parse(readFileSync(new URL('../server/browser_recall/replay-page-js.json', import.meta.url), 'utf8'));

export const PAGE_JS = js.PAGE_JS;
export const TOKEN_JS = js.TOKEN_JS;
export const FORM_JS = js.FORM_JS;
export const FETCH_JS = js.FETCH_JS;
export const RENDER_JS = js.RENDER_JS.split('__PAGE_JS__').join(js.PAGE_JS);
export const CSP = js.CSP;
