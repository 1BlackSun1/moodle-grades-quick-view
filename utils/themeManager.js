import { hasOriginPermission } from './moodleApi.js';

const DARK_THEME_SCRIPT_ID = 'moodle-grades-dark-theme';
const DARK_THEME_CSS_FILE = 'content/darkTheme.css';
const DARK_THEME_INIT_JS = 'content/themeInit.js';

async function getMatchingTabs(origin) {
  const tabs = new Map();

  try {
    const matched = await chrome.tabs.query({ url: `${origin}/*` });
    for (const tab of matched) {
      if (tab.id) tabs.set(tab.id, tab);
    }
  } catch {
    // ignore
  }

  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (active && active.id && active.url && active.url.startsWith(origin)) {
      tabs.set(active.id, active);
    }
  } catch {
    // ignore
  }

  return Array.from(tabs.values());
}

/**
 * Включает или выключает графитовую тёмную тему на разрешённом домене Moodle.
 * Переключение происходит мгновенно на всех открытых вкладках без перезагрузки.
 */
export async function syncSiteDarkTheme(origin, enabled) {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [DARK_THEME_SCRIPT_ID] });
  } catch {
    // скрипт мог быть ещё не зарегистрирован
  }

  if (!origin) return;

  const granted = await hasOriginPermission(origin);
  if (!granted) return;

  const tabs = await getMatchingTabs(origin);

  if (enabled) {
    try {
      await chrome.scripting.registerContentScripts([
        {
          id: DARK_THEME_SCRIPT_ID,
          matches: [`${origin}/*`],
          css: [DARK_THEME_CSS_FILE],
          js: [DARK_THEME_INIT_JS],
          runAt: 'document_start',
          persistAcrossSessions: true,
        },
      ]);
    } catch {
      // ignore registration error
    }

    await Promise.all(
      tabs.map(async (tab) => {
        try {
          await chrome.scripting.insertCSS({
            target: { tabId: tab.id },
            files: [DARK_THEME_CSS_FILE],
          });
        } catch {
          // ignore
        }
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => {
              document.documentElement.classList.add('moodle-ext-dark');
            },
          });
        } catch {
          // ignore
        }
      })
    );
  } else {
    await Promise.all(
      tabs.map(async (tab) => {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => {
              document.documentElement.classList.remove('moodle-ext-dark');
            },
          });
        } catch {
          // ignore
        }
      })
    );
  }
}
