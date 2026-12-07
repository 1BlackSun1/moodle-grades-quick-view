import { hasOriginPermission } from './moodleApi.js';

const PASSIVE_SYNC_SCRIPT_ID = 'moodle-grades-passive-sync';
const PASSIVE_SYNC_JS_FILE = 'content/passiveSync.js';

/**
 * Регистрирует или отключает пассивный сборщик статусов/тем на разрешённом домене Moodle.
 * Работает только на уже открытых пользователем страницах Moodle — 0 лишних HTTP-запросов.
 */
export async function syncPassiveObserver(origin, enabled) {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [PASSIVE_SYNC_SCRIPT_ID] });
  } catch {
    // скрипт мог быть ещё не зарегистрирован
  }

  if (!enabled || !origin) return;

  const granted = await hasOriginPermission(origin);
  if (!granted) return;

  try {
    await chrome.scripting.registerContentScripts([
      {
        id: PASSIVE_SYNC_SCRIPT_ID,
        matches: [`${origin}/*`],
        js: [PASSIVE_SYNC_JS_FILE],
        runAt: 'document_idle',
        persistAcrossSessions: true,
      },
    ]);
  } catch {
    // ignore registration error
  }
}
