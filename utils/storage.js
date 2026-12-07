const STORAGE_KEYS = {
  MOODLE_ORIGIN: 'moodle_origin',
  GRADES_CACHE: 'grades_cache',
  SECTIONS_CACHE: 'sections_cache',
  DIRTY_COURSES: 'dirty_courses',
  SETTINGS: 'settings',
};

const SECTIONS_TTL_MS = 24 * 60 * 60 * 1000; // 24 часа

const DEFAULT_SETTINGS = {
  cacheTtlMinutes: 240, // 4 часа — расширение открывается мгновенно без лишней нагрузки на сервер
  darkTheme: false,
};

export async function getMoodleOrigin() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.MOODLE_ORIGIN);
  return result[STORAGE_KEYS.MOODLE_ORIGIN] || null;
}

export async function setMoodleOrigin(origin) {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return null;
  await chrome.storage.local.set({ [STORAGE_KEYS.MOODLE_ORIGIN]: normalized });
  return normalized;
}

export async function clearMoodleOrigin() {
  await chrome.storage.local.remove([
    STORAGE_KEYS.MOODLE_ORIGIN,
    STORAGE_KEYS.GRADES_CACHE,
    STORAGE_KEYS.SECTIONS_CACHE,
    STORAGE_KEYS.DIRTY_COURSES,
  ]);
}

export async function getSettings() {
  const result = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(result[STORAGE_KEYS.SETTINGS] || {}) };
}

export async function updateSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: next });
  return next;
}

const CACHE_VERSION = 2;

export async function getGradesCache(origin) {
  const result = await chrome.storage.local.get(STORAGE_KEYS.GRADES_CACHE);
  const cache = result[STORAGE_KEYS.GRADES_CACHE];
  if (!cache || cache.origin !== origin || cache.version !== CACHE_VERSION) return null;
  return cache;
}

export async function setGradesCache(origin, courses) {
  const payload = {
    version: CACHE_VERSION,
    origin,
    updatedAt: Date.now(),
    courses,
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.GRADES_CACHE]: payload });
  return payload;
}

export async function touchGradesCacheTimestamp(origin) {
  const cache = await getGradesCache(origin);
  if (!cache) return null;
  const payload = {
    ...cache,
    updatedAt: Date.now(),
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.GRADES_CACHE]: payload });
  return payload;
}

export async function updateSingleCourseInCache(origin, updatedCourse) {
  const cache = await getGradesCache(origin);
  if (!cache || !Array.isArray(cache.courses)) return null;
  const targetId = String(updatedCourse.id);
  let replaced = false;
  const nextCourses = cache.courses.map((c) => {
    if (String(c.id) === targetId) {
      replaced = true;
      return updatedCourse;
    }
    return c;
  });
  if (!replaced) {
    nextCourses.push(updatedCourse);
  }
  return setGradesCache(origin, nextCourses);
}

export async function clearGradesCache() {
  await chrome.storage.local.remove([
    STORAGE_KEYS.GRADES_CACHE,
    STORAGE_KEYS.SECTIONS_CACHE,
    STORAGE_KEYS.DIRTY_COURSES,
  ]);
}

export async function getDirtyCourses(origin) {
  const result = await chrome.storage.local.get(STORAGE_KEYS.DIRTY_COURSES);
  const data = result[STORAGE_KEYS.DIRTY_COURSES];
  if (!data || data.origin !== origin || !data.ids) return new Set();
  return new Set(Object.keys(data.ids));
}

export async function markCourseDirty(origin, courseId) {
  if (!origin || !courseId) return;
  const result = await chrome.storage.local.get(STORAGE_KEYS.DIRTY_COURSES);
  const prev = result[STORAGE_KEYS.DIRTY_COURSES];
  const ids = prev && prev.origin === origin && prev.ids ? { ...prev.ids } : {};
  ids[String(courseId)] = Date.now();
  await chrome.storage.local.set({
    [STORAGE_KEYS.DIRTY_COURSES]: { origin, ids },
  });
}

export async function clearDirtyCourses(origin, courseIds = null) {
  if (!origin) return;
  if (!courseIds) {
    await chrome.storage.local.remove([STORAGE_KEYS.DIRTY_COURSES]);
    return;
  }
  const result = await chrome.storage.local.get(STORAGE_KEYS.DIRTY_COURSES);
  const prev = result[STORAGE_KEYS.DIRTY_COURSES];
  if (!prev || prev.origin !== origin || !prev.ids) return;
  const ids = { ...prev.ids };
  for (const id of courseIds) {
    delete ids[String(id)];
  }
  await chrome.storage.local.set({
    [STORAGE_KEYS.DIRTY_COURSES]: { origin, ids },
  });
}

export async function getCourseSectionsCache(origin, courseId) {
  const result = await chrome.storage.local.get(STORAGE_KEYS.SECTIONS_CACHE);
  const all = result[STORAGE_KEYS.SECTIONS_CACHE];
  if (!all || all.origin !== origin) return null;
  const entry = all.byCourse?.[String(courseId)];
  if (!entry || !entry.updatedAt) return null;
  if (Date.now() - entry.updatedAt >= SECTIONS_TTL_MS) return null;
  return entry.map || null;
}

export async function setCourseSectionsCache(origin, courseId, map) {
  const result = await chrome.storage.local.get(STORAGE_KEYS.SECTIONS_CACHE);
  const prev = result[STORAGE_KEYS.SECTIONS_CACHE];
  const byCourse = prev && prev.origin === origin && prev.byCourse ? { ...prev.byCourse } : {};
  byCourse[String(courseId)] = {
    updatedAt: Date.now(),
    map,
  };
  await chrome.storage.local.set({
    [STORAGE_KEYS.SECTIONS_CACHE]: { origin, byCourse },
  });
}

export function isCacheFresh(cache, ttlMinutes = DEFAULT_SETTINGS.cacheTtlMinutes) {
  if (!cache || !cache.updatedAt) return false;
  return Date.now() - cache.updatedAt < ttlMinutes * 60 * 1000;
}

export function normalizeOrigin(input) {
  if (!input || typeof input !== 'string') return null;
  let value = input.trim();
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) {
    value = 'https://' + value;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}
