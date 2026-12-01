/**
 * Парсеры HTML-страниц Moodle (версии 3.x / 4.x)
 */

const EMPTY_GRADE_PATTERNS = new Set(['', '-', '–', '—', '−', 'n/a', 'нет', 'не оценено']);

function cleanText(el) {
  if (!el) return '';
  const clone = el.cloneNode(true);
  clone.querySelectorAll('.accesshide, .sr-only, .visually-hidden, script, style').forEach((n) => n.remove());
  return clone.textContent.replace(/\s+/g, ' ').trim();
}

export function parseNumber(text) {
  if (!text) return null;
  const cleaned = text.replace(/\s/g, '').replace('%', '').replace(',', '.');
  const match = cleaned.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const num = Number(match[0]);
  return Number.isFinite(num) ? num : null;
}

export function parseMaxFromRange(rangeText) {
  if (!rangeText) return null;
  const parts = rangeText.split(/[–—\-−]/).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return parseNumber(parts[parts.length - 1]);
  }
  return parseNumber(rangeText);
}

export function isGradedValue(gradeText) {
  if (!gradeText) return false;
  const normalized = gradeText.trim().toLowerCase();
  return !EMPTY_GRADE_PATTERNS.has(normalized);
}

export function isLoginPage(html, finalUrl = '') {
  if (finalUrl && /\/login\/index\.php/i.test(finalUrl)) {
    return true;
  }
  if (!html) return false;
  return (
    /id=["']page-login-index["']/i.test(html) ||
    /<form[^>]+id=["']login["']/i.test(html) ||
    /action=["'][^"']*\/login\/index\.php["']/i.test(html)
  );
}

function toAbsoluteUrl(href, origin) {
  if (!href) return null;
  try {
    return new URL(href, origin).href;
  } catch {
    return null;
  }
}

/**
 * Извлекает тип модуля (assign, quiz, forum и т.д.) и его cmid из URL
 */
export function extractModInfo(url) {
  if (!url) return { modType: null, cmid: null };
  try {
    const u = new URL(url);
    const match = u.pathname.match(/\/mod\/([a-z0-9_]+)\//i);
    const modType = match ? match[1].toLowerCase() : null;
    const cmid = u.searchParams.get('id') || null;
    return { modType, cmid };
  } catch {
    return { modType: null, cmid: null };
  }
}

/**
 * Классифицирует текст статуса ответа из /mod/assign/index.php
 * Возвращает: 'submitted' | 'draft' | 'not_submitted' | null
 */
export function classifySubmissionStatus(text) {
  if (!text) return null;
  const t = text.trim().toLowerCase();
  if (!t || EMPTY_GRADE_PATTERNS.has(t)) return null;

  // Черновик (файл загружен, но не отправлен окончательно)
  if (/черновик|draft|жоба|шимай/i.test(t)) {
    return 'draft';
  }

  // Не сдано / нет ответа
  if (
    /нет ответа|ни одной|не отправлен|не сдан|отсутствует|no submission|not submitted|no attempt|nothing has been submitted|жауап жоқ|жіберілмеген|тапсырылмаған|әрекет жоқ/i.test(
      t
    )
  ) {
    return 'not_submitted';
  }

  // Отправлено на проверку
  if (
    /отправлен|сдано|для оценивания|на проверк|submitted|жіберілді|тапсырылды|бағалауға/i.test(t)
  ) {
    return 'submitted';
  }

  return null;
}

/**
 * Парсит /mod/assign/index.php?id={courseId}
 * Возвращает Map<cmid, { status, statusText, dueDate }>
 */
export function parseAssignIndex(html, origin) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const table = doc.querySelector('table.generaltable') || doc.querySelector('table');
  const map = new Map();
  if (!table) return map;

  // Определяем индексы колонок по заголовкам thead
  const headers = Array.from(table.querySelectorAll('thead th')).map((th) =>
    cleanText(th).toLowerCase()
  );

  let dueIdx = headers.findIndex((h) => /срок|due|мерзім|дедлайн/i.test(h));
  let subIdx = headers.findIndex((h) => /ответ|submission|статус|жауап/i.test(h));

  table.querySelectorAll('tbody tr').forEach((tr) => {
    const link = tr.querySelector('a[href*="/mod/assign/view.php"]');
    if (!link) return;

    const absUrl = toAbsoluteUrl(link.getAttribute('href'), origin);
    const { cmid } = extractModInfo(absUrl);
    if (!cmid) return;

    const cells = Array.from(tr.querySelectorAll('td, th'));
    if (cells.length === 0) return;

    const nameCellIdx = cells.findIndex((c) => c.contains(link));

    // Если заголовки не определились, используем стандартный порядок Moodle:
    // [Тема], Задание, Срок сдачи, Ответы, Оценка
    const resolvedDueIdx = dueIdx >= 0 ? dueIdx : nameCellIdx >= 0 ? nameCellIdx + 1 : -1;
    const resolvedSubIdx = subIdx >= 0 ? subIdx : nameCellIdx >= 0 ? nameCellIdx + 2 : -1;

    let dueDate = resolvedDueIdx >= 0 && cells[resolvedDueIdx] ? cleanText(cells[resolvedDueIdx]) : '';
    if (EMPTY_GRADE_PATTERNS.has(dueDate.toLowerCase())) dueDate = '';

    let statusText = resolvedSubIdx >= 0 && cells[resolvedSubIdx] ? cleanText(cells[resolvedSubIdx]) : '';
    let status = classifySubmissionStatus(statusText);

    // Если в ожидаемой колонке не распознали статус — пробежимся по остальным ячейкам строки
    if (!status) {
      for (let i = 0; i < cells.length; i++) {
        if (i === nameCellIdx) continue;
        const candidate = cleanText(cells[i]);
        const detected = classifySubmissionStatus(candidate);
        if (detected) {
          status = detected;
          statusText = candidate;
          break;
        }
      }
    }

    map.set(cmid, {
      status,
      statusText: statusText || null,
      dueDate: dueDate || null,
    });
  });

  return map;
}

/**
 * Парсит страницу курса /course/view.php?id={courseId}
 * Возвращает объект { [cmid]: { sectionIndex, sectionName, orderInSection } }
 */
export function parseCourseSections(html, origin) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const map = {};

  const sectionEls = Array.from(
    doc.querySelectorAll('li.section.course-section, li.section.main, section.course-section')
  );

  // Убираем возможные вложенные дубликаты
  const uniqueSections = sectionEls.filter(
    (el, idx) => sectionEls.findIndex((other) => other === el) === idx
  );

  uniqueSections.forEach((secEl, fallbackIndex) => {
    const idMatch = (secEl.id || '').match(/section-(\d+)/i);
    const dataNum = secEl.getAttribute('data-sectionid') || secEl.getAttribute('data-number');
    const sectionIndex = idMatch
      ? Number(idMatch[1])
      : dataNum !== null && /^\d+$/.test(dataNum)
        ? Number(dataNum)
        : fallbackIndex;

    const titleEl =
      secEl.querySelector('h3.sectionname') ||
      secEl.querySelector('[data-for="section_title"]') ||
      secEl.querySelector('.sectionname') ||
      secEl.querySelector('.section-title');

    let sectionName = cleanText(titleEl);
    if (!sectionName) {
      sectionName = sectionIndex === 0 ? 'Общее' : `Тема ${sectionIndex}`;
    }

    let orderInSection = 0;
    const activityLinks = secEl.querySelectorAll('a[href*="/mod/"]');

    activityLinks.forEach((link) => {
      const absUrl = toAbsoluteUrl(link.getAttribute('href'), origin);
      const { cmid } = extractModInfo(absUrl);
      if (!cmid || map[cmid]) return;

      map[cmid] = {
        sectionIndex,
        sectionName,
        orderInSection: orderInSection++,
      };
    });
  });

  return map;
}

/**
 * Парсит страницу /grade/report/overview/index.php
 */
export function parseOverviewReport(html, origin) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const table =
    doc.querySelector('#overview-grade') ||
    doc.querySelector('table.overview-grade') ||
    doc.querySelector('table.generaltable');

  if (!table) return [];

  const courses = [];
  const seenIds = new Set();

  table.querySelectorAll('tbody tr').forEach((tr) => {
    const link =
      tr.querySelector('a[href*="/grade/report/user/index.php"]') ||
      tr.querySelector('a[href*="/course/view.php"]');
    if (!link) return;

    const absUrl = toAbsoluteUrl(link.getAttribute('href'), origin);
    if (!absUrl) return;

    const urlObj = new URL(absUrl);
    const id = urlObj.searchParams.get('id');
    if (!id || seenIds.has(id)) return;
    seenIds.add(id);

    const name = cleanText(link);
    const cells = tr.querySelectorAll('td, th');
    const gradeText = cells.length >= 2 ? cleanText(cells[1]) : '';

    courses.push({
      id,
      name: name || `Курс #${id}`,
      overviewGrade: isGradedValue(gradeText) ? gradeText : null,
      courseUrl: `${origin}/course/view.php?id=${id}`,
      gradesUrl: `${origin}/grade/report/user/index.php?id=${id}`,
    });
  });

  return courses;
}

/**
 * Резервный парсер ссылок на курсы из HTML (/my/ или /my/courses.php)
 */
export function parseCoursesFromHtml(html, origin) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const courses = [];
  const seenIds = new Set();

  doc.querySelectorAll('a[href*="/course/view.php"]').forEach((link) => {
    const absUrl = toAbsoluteUrl(link.getAttribute('href'), origin);
    if (!absUrl) return;

    const urlObj = new URL(absUrl);
    const id = urlObj.searchParams.get('id');
    if (!id || id === '1' || seenIds.has(id)) return;

    const name = cleanText(link);
    if (!name || name.length < 2) return;

    seenIds.add(id);
    courses.push({
      id,
      name,
      overviewGrade: null,
      courseUrl: `${origin}/course/view.php?id=${id}`,
      gradesUrl: `${origin}/grade/report/user/index.php?id=${id}`,
    });
  });

  return courses;
}

/**
 * Парсит таблицу оценок конкретного курса (/grade/report/user/index.php?id=...)
 */
export function parseUserGradeReport(html, origin) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const table = doc.querySelector('table.user-grade');

  if (!table) {
    return {
      items: [],
      categories: [],
      courseTotal: null,
      totalItems: 0,
      gradedItems: 0,
      ungradedItems: 0,
      submittedUngradedItems: 0,
      notSubmittedItems: 0,
      hasTable: false,
    };
  }

  const items = [];
  const categories = [];
  let currentCategory = null;
  let courseTotal = null;

  const rows = Array.from(table.querySelectorAll('tbody tr'));

  for (const tr of rows) {
    if (tr.classList.contains('spacer')) continue;

    const nameCell =
      tr.querySelector('th.column-itemname, td.column-itemname') ||
      tr.querySelector('th, td');
    if (!nameCell) continue;

    const gradeCell = tr.querySelector('td.column-grade');
    const rangeCell = tr.querySelector('td.column-range');
    const percentCell = tr.querySelector('td.column-percentage');
    const feedbackCell = tr.querySelector('td.column-feedback');

    const cellClasses = nameCell.className || '';
    const rowClasses = tr.className || '';
    const isTotalRow =
      /\b(baggt|baggb|course)\b/.test(cellClasses) ||
      /\b(baggt|baggb)\b/.test(rowClasses) ||
      Boolean(nameCell.querySelector('.fa-calculator, [title*="Итого"], [title*="Total"]'));
    const isCategoryHeader =
      !isTotalRow &&
      (/\bcategory\b/.test(cellClasses) ||
        /\bcategory\b/.test(rowClasses) ||
        (!gradeCell && nameCell.tagName === 'TH'));

    const levelMatch = (cellClasses + ' ' + rowClasses).match(/\blevel(\d+)\b/);
    const level = levelMatch ? Number(levelMatch[1]) : 2;

    if (isCategoryHeader) {
      const catName = cleanText(nameCell);
      if (catName && level > 1) {
        currentCategory = catName;
        if (!categories.includes(catName)) {
          categories.push(catName);
        }
      }
      continue;
    }

    const gradeText = cleanText(gradeCell);
    const rangeText = cleanText(rangeCell);
    const percentageText = cleanText(percentCell);
    const feedback = cleanText(feedbackCell);

    const gradeNum = parseNumber(gradeText);
    const maxGrade = parseMaxFromRange(rangeText);
    let percentageNum = parseNumber(percentageText);
    if (percentageNum === null && gradeNum !== null && maxGrade && maxGrade > 0) {
      percentageNum = Math.round((gradeNum / maxGrade) * 1000) / 10;
    }

    if (isTotalRow) {
      const totalName = cleanText(nameCell);
      if (level <= 1 || !courseTotal) {
        courseTotal = {
          name: totalName || 'Итоговая оценка за курс',
          gradeText: isGradedValue(gradeText) ? gradeText : null,
          gradeNum,
          rangeText: rangeText || null,
          maxGrade,
          percentageText: isGradedValue(percentageText) ? percentageText : null,
          percentageNum,
        };
      }
      continue;
    }

    if (!gradeCell) continue;

    const itemLink =
      nameCell.querySelector('a.gradeitemheader') ||
      nameCell.querySelector('a[href*="/mod/"]') ||
      nameCell.querySelector('a[href]');
    const itemName = itemLink ? cleanText(itemLink) : cleanText(nameCell);
    if (!itemName) continue;

    const itemUrl = itemLink ? toAbsoluteUrl(itemLink.getAttribute('href'), origin) : null;
    const { modType, cmid } = extractModInfo(itemUrl);
    const graded = isGradedValue(gradeText);

    items.push({
      name: itemName,
      url: itemUrl,
      modType,
      cmid,
      category: currentCategory,
      gradeText: graded ? gradeText : null,
      gradeNum: graded ? gradeNum : null,
      rangeText: rangeText || null,
      maxGrade,
      percentageText: isGradedValue(percentageText) ? percentageText : null,
      percentageNum: graded ? percentageNum : null,
      feedback: feedback || null,
      isGraded: graded,
      submissionStatus: null, // 'submitted' | 'draft' | 'not_submitted' | null
      submissionText: null,
      dueDate: null,
    });
  }

  const gradedItems = items.filter((i) => i.isGraded).length;

  return {
    items,
    categories,
    courseTotal,
    totalItems: items.length,
    gradedItems,
    ungradedItems: items.length - gradedItems,
    submittedUngradedItems: 0,
    notSubmittedItems: 0,
    hasTable: true,
  };
}
