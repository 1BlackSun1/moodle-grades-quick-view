/* Пассивная синхронизация кэша прямо из открытых страниц Moodle (0 лишних HTTP-запросов).
 * Работает только на разрешённом домене Moodle, тихо обновляет локальный кэш в chrome.storage.local.
 */
(() => {
  if (window.__moodleGradesPassiveSyncRan) return;
  window.__moodleGradesPassiveSyncRan = true;

  const STORAGE_KEYS = {
    GRADES_CACHE: 'grades_cache',
    SECTIONS_CACHE: 'sections_cache',
    DIRTY_COURSES: 'dirty_courses',
  };

  const origin = window.location.origin;
  const pathname = window.location.pathname;
  const params = new URLSearchParams(window.location.search);

  function cleanText(el) {
    if (!el) return '';
    return (el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function findCourseIdFromDom() {
    // Из URL если это /course/view.php?id=... или /grade/report/user/index.php?id=...
    if (pathname.includes('/course/view.php') || pathname.includes('/grade/report/user/')) {
      const id = params.get('id');
      if (id && id !== '1') return id;
    }
    // Из хлебных крошек или вторичной навигации
    const link = document.querySelector(
      '.breadcrumb a[href*="/course/view.php?id="], .secondary-navigation a[href*="/course/view.php?id="], #page-navbar a[href*="/course/view.php?id="]'
    );
    if (link) {
      try {
        const u = new URL(link.href, origin);
        const id = u.searchParams.get('id');
        if (id && id !== '1') return id;
      } catch {
        // ignore
      }
    }
    // Из класса body course-<id>
    const match = (document.body?.className || '').match(/\bcourse-(\d+)\b/);
    if (match && match[1] !== '1') return match[1];
    return null;
  }

  async function markDirty(courseId) {
    if (!courseId) return;
    try {
      const res = await chrome.storage.local.get(STORAGE_KEYS.DIRTY_COURSES);
      const prev = res[STORAGE_KEYS.DIRTY_COURSES];
      const ids = prev && prev.origin === origin && prev.ids ? { ...prev.ids } : {};
      ids[String(courseId)] = Date.now();
      await chrome.storage.local.set({
        [STORAGE_KEYS.DIRTY_COURSES]: { origin, ids },
      });
    } catch {
      // ignore
    }
  }

  function recalcCourseCounters(course) {
    let graded = 0;
    let submittedUngraded = 0;
    let notSubmitted = 0;
    for (const item of course.items || []) {
      if (item.isGraded) {
        graded++;
      } else if (item.submissionStatus === 'submitted') {
        submittedUngraded++;
      } else {
        notSubmitted++;
      }
    }
    course.totalItems = (course.items || []).length;
    course.gradedItems = graded;
    course.ungradedItems = course.totalItems - graded;
    course.submittedUngradedItems = submittedUngraded;
    course.notSubmittedItems = notSubmitted;
  }

  /**
   * 1. Страница задания (/mod/assign/view.php?id=<cmid>):
   *    Читает статус отправки и сразу обновляет элемент в локальном кэше.
   */
  async function syncAssignPage() {
    const cmid = params.get('id');
    if (!cmid) return;

    const statusTable = document.querySelector('.submissionstatustable, table.generaltable');
    if (!statusTable) return;

    let detectedStatus = null;
    let detectedText = '';
    let isGradedOnPage = false;

    const subSubmitted = statusTable.querySelector('.submissionstatussubmitted');
    const subDraft = statusTable.querySelector('.submissionstatusdraft');
    const subGraded = statusTable.querySelector('.submissiongraded');

    if (subGraded) {
      isGradedOnPage = true;
    }

    if (subSubmitted) {
      detectedStatus = 'submitted';
      detectedText = cleanText(subSubmitted);
    } else if (subDraft) {
      detectedStatus = 'draft';
      detectedText = cleanText(subDraft);
    } else {
      const tableText = cleanText(statusTable).toLowerCase();
      if (
        tableText.includes('отправлено для оценивания') ||
        tableText.includes('submitted for grading') ||
        tableText.includes('бағалауға жіберілді')
      ) {
        detectedStatus = 'submitted';
        detectedText = 'Отправлено для оценивания';
      } else if (tableText.includes('черновик') || tableText.includes('draft')) {
        detectedStatus = 'draft';
        detectedText = 'Черновик';
      } else if (
        tableText.includes('ни одной попытки') ||
        tableText.includes('ответы на задание еще не представлены') ||
        tableText.includes('no attempt') ||
        tableText.includes('no submissions have been made')
      ) {
        detectedStatus = 'not_submitted';
        detectedText = 'Не сдано';
      }
    }

    if (!detectedStatus && !isGradedOnPage) return;

    const res = await chrome.storage.local.get(STORAGE_KEYS.GRADES_CACHE);
    const cache = res[STORAGE_KEYS.GRADES_CACHE];
    if (!cache || cache.origin !== origin || !Array.isArray(cache.courses)) return;

    let changed = false;
    let matchedCourseId = findCourseIdFromDom();

    for (const course of cache.courses) {
      const item = (course.items || []).find((it) => String(it.cmid) === String(cmid));
      if (!item) continue;
      matchedCourseId = String(course.id);

      if (detectedStatus && !item.isGraded && item.submissionStatus !== detectedStatus) {
        item.submissionStatus = detectedStatus;
        if (detectedText) item.submissionText = detectedText;
        recalcCourseCounters(course);
        changed = true;
      }

      if (isGradedOnPage && !item.isGraded) {
        await markDirty(matchedCourseId);
      }
      break;
    }

    if (changed) {
      await chrome.storage.local.set({ [STORAGE_KEYS.GRADES_CACHE]: cache });
      if (matchedCourseId) {
        await markDirty(matchedCourseId);
      }
    }
  }

  /**
   * 2. Страница теста (/mod/quiz/view.php?id=<cmid>):
   *    Если тест завершён и на странице появилась итоговая оценка — помечаем курс для обновления.
   */
  async function syncQuizPage() {
    const cmid = params.get('id');
    if (!cmid) return;

    const hasAttempts = Boolean(
      document.querySelector('.quizattemptsummary, .quizgradefeedback, #feedback, .generaltable.quizattemptsummary')
    );
    if (!hasAttempts) return;

    const res = await chrome.storage.local.get(STORAGE_KEYS.GRADES_CACHE);
    const cache = res[STORAGE_KEYS.GRADES_CACHE];
    if (!cache || cache.origin !== origin || !Array.isArray(cache.courses)) return;

    for (const course of cache.courses) {
      const item = (course.items || []).find((it) => String(it.cmid) === String(cmid));
      if (!item) continue;
      // Если в кэше тест ещё не оценён, но на странице уже есть попытки/оценка — помечаем курс
      if (!item.isGraded) {
        await markDirty(course.id);
      }
      break;
    }
  }

  /**
   * 3. Страница курса (/course/view.php?id=<courseId>):
   *    Сохраняет структуру тем (секций) прямо из DOM в sections_cache (экономит сетевой запрос при раскрытии).
   */
  async function syncCourseSectionsPage() {
    const courseId = params.get('id');
    if (!courseId || courseId === '1') return;

    const sectionEls = document.querySelectorAll(
      'li.section[data-sectionid], li.section[id^="section-"], .course-section[data-sectionid]'
    );
    if (sectionEls.length === 0) return;

    const map = {};
    sectionEls.forEach((secEl, domIdx) => {
      const numAttr = secEl.getAttribute('data-number') || secEl.getAttribute('data-section');
      let sectionIndex = Number.isFinite(Number(numAttr)) && numAttr !== null ? Number(numAttr) : domIdx;
      if (numAttr === null && secEl.id && /^section-(\d+)$/.test(secEl.id)) {
        sectionIndex = Number(secEl.id.match(/^section-(\d+)$/)[1]);
      }

      const nameEl = secEl.querySelector(
        '.sectionname, h3.section-title, .course-section-header h3, .course-section-header a[href*="#section-"]'
      );
      let sectionName = cleanText(nameEl);
      if (!sectionName) {
        sectionName = sectionIndex === 0 ? 'Общая информация' : `Раздел ${sectionIndex}`;
      }

      let orderInSection = 0;
      secEl.querySelectorAll('a[href*="/mod/"]').forEach((link) => {
        try {
          const u = new URL(link.href, origin);
          if (!/\/mod\/[a-z0-9_]+\/view\.php/i.test(u.pathname)) return;
          const cmid = u.searchParams.get('id');
          if (!cmid || map[cmid]) return;
          map[cmid] = { sectionIndex, sectionName, orderInSection: orderInSection++ };
        } catch {
          // ignore
        }
      });
    });

    if (Object.keys(map).length === 0) return;

    const res = await chrome.storage.local.get(STORAGE_KEYS.SECTIONS_CACHE);
    const prev = res[STORAGE_KEYS.SECTIONS_CACHE];
    const byCourse = prev && prev.origin === origin && prev.byCourse ? { ...prev.byCourse } : {};
    byCourse[String(courseId)] = {
      updatedAt: Date.now(),
      map,
    };
    await chrome.storage.local.set({
      [STORAGE_KEYS.SECTIONS_CACHE]: { origin, byCourse },
    });
  }

  /**
   * 4. Страница оценок (/grade/report/user/index.php?id=<courseId>):
   *    Если пользователь сам зашёл посмотреть оценки по курсу, помечаем курс как актуальный
   *    и обновляем оценки прямо из таблицы в DOM.
   */
  async function syncUserGradesPage() {
    const courseId = params.get('id');
    if (!courseId || courseId === '1') return;

    const table = document.querySelector('table.user-grade');
    if (!table) return;

    const res = await chrome.storage.local.get(STORAGE_KEYS.GRADES_CACHE);
    const cache = res[STORAGE_KEYS.GRADES_CACHE];
    if (!cache || cache.origin !== origin || !Array.isArray(cache.courses)) return;

    const course = cache.courses.find((c) => String(c.id) === String(courseId));
    if (!course || !Array.isArray(course.items)) return;

    let changed = false;
    table.querySelectorAll('tbody tr').forEach((tr) => {
      const link = tr.querySelector('a[href*="/mod/"]');
      if (!link) return;
      let cmid = null;
      try {
        cmid = new URL(link.href, origin).searchParams.get('id');
      } catch {
        return;
      }
      if (!cmid) return;

      const item = course.items.find((it) => String(it.cmid) === String(cmid));
      if (!item) return;

      const gradeCell = tr.querySelector('td.column-grade');
      const pctCell = tr.querySelector('td.column-percentage');
      const fbCell = tr.querySelector('td.column-feedback');
      const gradeText = cleanText(gradeCell);
      const hasGrade = Boolean(gradeText && gradeText !== '-' && gradeText !== '–' && gradeText !== '—');

      if (hasGrade && (!item.isGraded || item.gradeText !== gradeText)) {
        item.isGraded = true;
        item.gradeText = gradeText;
        const pctText = cleanText(pctCell);
        if (pctText && pctText !== '-') {
          item.percentageText = pctText;
          const m = pctText.replace(',', '.').match(/-?\d+(?:\.\d+)?/);
          if (m) item.percentageNum = parseFloat(m[0]);
        }
        const fbText = cleanText(fbCell);
        if (fbText && fbText !== '-') {
          item.feedback = fbText;
        }
        changed = true;
      }
    });

    if (changed) {
      recalcCourseCounters(course);
      course.lastFetchedAt = Date.now();
      await chrome.storage.local.set({ [STORAGE_KEYS.GRADES_CACHE]: cache });
    }
  }

  async function run() {
    try {
      if (pathname.includes('/mod/assign/view.php')) {
        await syncAssignPage();
      } else if (pathname.includes('/mod/quiz/view.php')) {
        await syncQuizPage();
      } else if (pathname.includes('/course/view.php')) {
        await syncCourseSectionsPage();
      } else if (pathname.includes('/grade/report/user/')) {
        await syncUserGradesPage();
      }
    } catch {
      // Тихо игнорируем любые ошибки, чтобы никогда не мешать работе Moodle
    }
  }

  run();
})();
