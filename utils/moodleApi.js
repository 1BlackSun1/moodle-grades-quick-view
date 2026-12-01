import {
  isLoginPage,
  parseOverviewReport,
  parseCoursesFromHtml,
  parseUserGradeReport,
  parseAssignIndex,
  parseCourseSections,
} from './parser.js';

export class MoodleAuthError extends Error {
  constructor(message = 'Сессия Moodle истекла или вы не вошли в аккаунт') {
    super(message);
    this.name = 'MoodleAuthError';
  }
}

async function fetchHtml(url) {
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} при запросе ${url}`);
  }

  const html = await response.text();
  if (isLoginPage(html, response.url)) {
    throw new MoodleAuthError();
  }

  return { html, finalUrl: response.url };
}

/**
 * Проверяет наличие опциональных прав на конкретный домен
 */
export async function hasOriginPermission(origin) {
  return chrome.permissions.contains({ origins: [`${origin}/*`] });
}

/**
 * Запрашивает опциональные права на конкретный домен
 */
export async function requestOriginPermission(origin) {
  return chrome.permissions.request({ origins: [`${origin}/*`] });
}

/**
 * Отзывает опциональные права на конкретный домен
 */
export async function revokeOriginPermission(origin) {
  return chrome.permissions.remove({ origins: [`${origin}/*`] });
}

/**
 * Проверяет, открыта ли сейчас вкладка с Moodle, и возвращает её origin + tabId
 */
export async function detectActiveTabMoodle() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !tab.url || !/^https?:\/\//i.test(tab.url)) {
      return null;
    }

    const origin = new URL(tab.url).origin;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const bodyId = document.body?.id || '';
        const hasMoodleMeta = Boolean(
          document.querySelector(
            'meta[name="keywords"][content*="moodle" i], link[href*="moodle"], a[href*="/my/courses.php"], a[href*="/grade/report/"], [data-region="myoverview"]'
          )
        );
        const isMoodleBody = /^page-(my|course|grade|mod|site|login)-/.test(bodyId);
        return hasMoodleMeta || isMoodleBody;
      },
    });

    const isMoodle = Boolean(results?.[0]?.result);
    if (!isMoodle) return null;

    return { origin, tabId: tab.id, url: tab.url };
  } catch {
    return null;
  }
}

/**
 * Резервное извлечение курсов прямо из DOM активной вкладки
 */
async function extractCoursesFromTab(tabId, origin) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const found = new Map();
        document.querySelectorAll('a[href*="/course/view.php"]').forEach((a) => {
          try {
            const u = new URL(a.href, window.location.origin);
            const id = u.searchParams.get('id');
            if (!id || id === '1') return;

            const clone = a.cloneNode(true);
            clone.querySelectorAll('.sr-only, .visually-hidden, .accesshide').forEach((n) => n.remove());
            const text = clone.textContent.replace(/\s+/g, ' ').trim();
            if (text && text.length >= 2 && !found.has(id)) {
              found.set(id, text);
            }
          } catch {
            // ignore
          }
        });
        return Array.from(found.entries()).map(([id, name]) => ({ id, name }));
      },
    });

    const raw = results?.[0]?.result || [];
    return raw.map(({ id, name }) => ({
      id,
      name,
      overviewGrade: null,
      courseUrl: `${origin}/course/view.php?id=${id}`,
      gradesUrl: `${origin}/grade/report/user/index.php?id=${id}`,
    }));
  } catch {
    return [];
  }
}

/**
 * Получает список курсов пользователя
 */
export async function fetchCourseList(origin, activeTab = null) {
  try {
    const { html } = await fetchHtml(`${origin}/grade/report/overview/index.php`);
    const courses = parseOverviewReport(html, origin);
    if (courses.length > 0) {
      return courses;
    }
  } catch (err) {
    if (err instanceof MoodleAuthError) throw err;
  }

  if (activeTab && activeTab.origin === origin) {
    const tabCourses = await extractCoursesFromTab(activeTab.tabId, origin);
    if (tabCourses.length > 0) {
      return tabCourses;
    }
  }

  const { html } = await fetchHtml(`${origin}/my/`);
  return parseCoursesFromHtml(html, origin);
}

/**
 * Загружает структуру тем (секций) курса (/course/view.php?id=...)
 */
export async function fetchCourseSections(origin, courseId) {
  const { html } = await fetchHtml(`${origin}/course/view.php?id=${courseId}`);
  return parseCourseSections(html, origin);
}

/**
 * Загружает статусы отправки заданий для курса (/mod/assign/index.php?id=...)
 */
async function fetchCourseAssignStatuses(origin, courseId) {
  try {
    const { html } = await fetchHtml(`${origin}/mod/assign/index.php?id=${courseId}`);
    return parseAssignIndex(html, origin);
  } catch (err) {
    if (err instanceof MoodleAuthError) throw err;
    return new Map();
  }
}

/**
 * Загружает подробные оценки и статусы сдачи для всех курсов с ограничением параллелизма
 */
export async function fetchAllCourseGrades(origin, courses, onProgress) {
  const CONCURRENCY = 3;
  const results = new Array(courses.length);
  let nextIndex = 0;
  let completed = 0;

  async function worker() {
    while (nextIndex < courses.length) {
      const idx = nextIndex++;
      const course = courses[idx];

      try {
        const { html } = await fetchHtml(course.gradesUrl);
        const report = parseUserGradeReport(html, origin);

        // Если в курсе есть задания типа assign (особенно без оценки), подтягиваем статусы сдачи
        const hasAssigns = report.items.some((item) => item.modType === 'assign' && item.cmid);
        if (hasAssigns) {
          const assignMap = await fetchCourseAssignStatuses(origin, course.id);
          for (const item of report.items) {
            if (item.modType === 'assign' && item.cmid && assignMap.has(item.cmid)) {
              const info = assignMap.get(item.cmid);
              item.submissionStatus = info.status;
              item.submissionText = info.statusText;
              item.dueDate = info.dueDate;
            }
          }
        }

        // Подсчитываем статусы среди неоценённых заданий
        let submittedUngradedItems = 0;
        let notSubmittedItems = 0;
        for (const item of report.items) {
          if (item.isGraded) continue;
          if (item.submissionStatus === 'submitted') {
            submittedUngradedItems++;
          } else {
            notSubmittedItems++;
          }
        }

        results[idx] = {
          ...course,
          ...report,
          submittedUngradedItems,
          notSubmittedItems,
          error: null,
        };
      } catch (err) {
        if (err instanceof MoodleAuthError) {
          throw err;
        }
        results[idx] = {
          ...course,
          items: [],
          categories: [],
          courseTotal: null,
          totalItems: 0,
          gradedItems: 0,
          ungradedItems: 0,
          submittedUngradedItems: 0,
          notSubmittedItems: 0,
          hasTable: false,
          error: err.message || 'Ошибка загрузки оценок',
        };
      }

      completed++;
      if (onProgress) {
        onProgress(completed, courses.length, course.name);
      }

      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const workers = Array.from(
    { length: Math.min(CONCURRENCY, courses.length) },
    () => worker()
  );
  await Promise.all(workers);

  return results;
}
