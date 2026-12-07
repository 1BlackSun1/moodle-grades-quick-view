import {
  getMoodleOrigin,
  setMoodleOrigin,
  clearMoodleOrigin,
  normalizeOrigin,
  getGradesCache,
  setGradesCache,
  touchGradesCacheTimestamp,
  updateSingleCourseInCache,
  clearGradesCache,
  getDirtyCourses,
  clearDirtyCourses,
  getCourseSectionsCache,
  setCourseSectionsCache,
  isCacheFresh,
  getSettings,
  updateSettings,
} from '../utils/storage.js';
import {
  detectActiveTabMoodle,
  fetchCourseList,
  fetchSingleCourseGrades,
  fetchAllCourseGrades,
  selectCoursesToRefresh,
  fetchCourseSections,
  hasOriginPermission,
  requestOriginPermission,
  revokeOriginPermission,
  MoodleAuthError,
} from '../utils/moodleApi.js';
import { syncSiteDarkTheme } from '../utils/themeManager.js';
import { syncPassiveObserver } from '../utils/passiveSyncManager.js';
import { downloadCourseArchive } from '../utils/courseDownloader.js';

const els = {
  originLabel: document.getElementById('originLabel'),
  darkThemeToggle: document.getElementById('darkThemeToggle'),
  expandTabBtn: document.getElementById('expandTabBtn'),
  refreshBtn: document.getElementById('refreshBtn'),
  settingsBtn: document.getElementById('settingsBtn'),
  settingsPanel: document.getElementById('settingsPanel'),
  originInput: document.getElementById('originInput'),
  saveOriginBtn: document.getElementById('saveOriginBtn'),
  clearCacheBtn: document.getElementById('clearCacheBtn'),
  cacheInfoText: document.getElementById('cacheInfoText'),
  toolbar: document.getElementById('toolbar'),
  summaryBar: document.getElementById('summaryBar'),
  searchInput: document.getElementById('searchInput'),
  filterTabs: document.getElementById('filterTabs'),
  loadingBox: document.getElementById('loadingBox'),
  loadingText: document.getElementById('loadingText'),
  loadingProgressBar: document.getElementById('loadingProgressBar'),
  stateBox: document.getElementById('stateBox'),
  stateIcon: document.getElementById('stateIcon'),
  stateTitle: document.getElementById('stateTitle'),
  stateDesc: document.getElementById('stateDesc'),
  stateActions: document.getElementById('stateActions'),
  courseList: document.getElementById('courseList'),
  downloadBar: document.getElementById('downloadBar'),
  downloadBarText: document.getElementById('downloadBarText'),
  downloadBarFill: document.getElementById('downloadBarFill'),
  downloadCancelBtn: document.getElementById('downloadCancelBtn'),
  footer: document.getElementById('footer'),
  updatedAtLabel: document.getElementById('updatedAtLabel'),
  toggleAllBtn: document.getElementById('toggleAllBtn'),
};

const GLOBAL_REFRESH_COOLDOWN_MS = 60 * 1000; // 60 сек защита от лишних полных запросов

const state = {
  origin: null,
  activeTab: null,
  courses: [],
  updatedAt: null,
  filter: 'all', // all | todo | submitted | graded
  search: '',
  expandedIds: new Set(),
  sectionsByCourse: new Map(), // courseId -> { [cmid]: { sectionIndex, sectionName, orderInSection } }
  loadingSections: new Set(),
  refreshingCourses: new Set(),
  activeDownload: null, // { abortController }
  statusNotice: null,
  statusNoticeTimer: null,
  darkTheme: false,
  isLoading: false,
};

function showStatusNotice(text, durationMs = 4500) {
  state.statusNotice = text;
  if (state.statusNoticeTimer) clearTimeout(state.statusNoticeTimer);
  if (els.updatedAtLabel) {
    els.updatedAtLabel.textContent = text;
  }
  state.statusNoticeTimer = setTimeout(() => {
    state.statusNotice = null;
    if (els.updatedAtLabel) {
      els.updatedAtLabel.textContent = formatTimeAgo(state.updatedAt);
    }
  }, durationMs);
}

function applyPopupTheme(enabled) {
  state.darkTheme = Boolean(enabled);
  document.body.classList.toggle('dark', state.darkTheme);
  if (els.darkThemeToggle) {
    els.darkThemeToggle.checked = state.darkTheme;
  }
}

const MOD_TYPE_LABELS = {
  assign: { label: 'Задание', cls: 'assign' },
  quiz: { label: 'Тест', cls: 'quiz' },
  forum: { label: 'Форум', cls: 'other' },
  workshop: { label: 'Семинар', cls: 'other' },
};

async function ensureCourseSections(courseId, allowNetwork = true) {
  const key = String(courseId);
  if (!state.origin || state.sectionsByCourse.has(key) || state.loadingSections.has(key)) {
    return;
  }

  const cached = await getCourseSectionsCache(state.origin, key);
  if (cached) {
    state.sectionsByCourse.set(key, cached);
    renderCourses();
    return;
  }

  if (!allowNetwork) return;

  state.loadingSections.add(key);
  renderCourses();

  try {
    const map = await fetchCourseSections(state.origin, key);
    state.sectionsByCourse.set(key, map);
    await setCourseSectionsCache(state.origin, key, map);
  } catch {
    // Если страница курса недоступна, оставляем обычный список
    state.sectionsByCourse.set(key, {});
  } finally {
    state.loadingSections.delete(key);
    renderCourses();
  }
}

function openUrl(url) {
  if (!url) return;
  chrome.tabs.create({ url });
}

function getGradeLevel(percentageNum, hasGrade) {
  if (!hasGrade) return 'none';
  if (percentageNum === null || percentageNum === undefined) return 'high';
  if (percentageNum >= 75) return 'high';
  if (percentageNum >= 50) return 'mid';
  return 'low';
}

function formatTimeAgo(timestamp) {
  if (!timestamp) return '';
  const diffSec = Math.floor((Date.now() - timestamp) / 1000);
  if (diffSec < 60) return 'Обновлено только что';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Обновлено ${diffMin} мин. назад`;
  const date = new Date(timestamp);
  return `Обновлено в ${date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
}

function showView(view) {
  els.loadingBox.classList.toggle('hidden', view !== 'loading');
  els.stateBox.classList.toggle('hidden', view !== 'state');
  els.courseList.classList.toggle('hidden', view !== 'list');
  els.toolbar.classList.toggle('hidden', view !== 'list');
  els.footer.classList.toggle('hidden', view !== 'list');
}

function showState({ icon, title, desc, actions = [] }) {
  els.stateIcon.textContent = icon;
  els.stateTitle.textContent = title;
  els.stateDesc.textContent = desc;
  els.stateActions.innerHTML = '';

  for (const act of actions) {
    const btn = document.createElement('button');
    btn.className = `btn ${act.primary ? 'btn-primary' : 'btn-ghost'}`;
    btn.textContent = act.label;
    btn.addEventListener('click', act.onClick);
    els.stateActions.appendChild(btn);
  }

  showView('state');
}

function setLoading(isLoading, text = 'Загрузка...', progress = 0) {
  state.isLoading = isLoading;
  els.refreshBtn.classList.toggle('spinning', isLoading);
  els.refreshBtn.disabled = isLoading;
  if (isLoading) {
    els.loadingText.textContent = text;
    els.loadingProgressBar.style.width = `${Math.round(progress)}%`;
    showView('loading');
  }
}

function renderSummary() {
  const totalCourses = state.courses.length;
  const totalItems = state.courses.reduce((s, c) => s + (c.totalItems || 0), 0);
  const gradedItems = state.courses.reduce((s, c) => s + (c.gradedItems || 0), 0);
  const submittedItems = state.courses.reduce((s, c) => s + (c.submittedUngradedItems || 0), 0);
  const todoItems = state.courses.reduce(
    (s, c) => s + (c.notSubmittedItems ?? Math.max(0, (c.ungradedItems || 0) - (c.submittedUngradedItems || 0))),
    0
  );

  els.summaryBar.innerHTML = '';

  const chips = [
    { value: String(totalCourses), label: 'Предметов', cls: '' },
    { value: `${gradedItems}/${totalItems}`, label: 'Оценено', cls: 'green' },
    { value: String(submittedItems), label: 'На проверке', cls: submittedItems > 0 ? 'blue' : '' },
    { value: String(todoItems), label: 'Не сдано', cls: todoItems > 0 ? 'amber' : '' },
  ];

  for (const chip of chips) {
    const div = document.createElement('div');
    div.className = 'summary-chip';

    const valEl = document.createElement('div');
    valEl.className = `summary-chip-value ${chip.cls}`;
    valEl.textContent = chip.value;

    const lblEl = document.createElement('div');
    lblEl.className = 'summary-chip-label';
    lblEl.textContent = chip.label;

    div.appendChild(valEl);
    div.appendChild(lblEl);
    els.summaryBar.appendChild(div);
  }
}

function filterCourseItems(course) {
  const query = state.search.trim().toLowerCase();
  const courseMatches = !query || course.name.toLowerCase().includes(query);
  const sectionsMap = state.sectionsByCourse.get(String(course.id));

  return (course.items || []).filter((item) => {
    if (state.filter === 'graded' && !item.isGraded) return false;
    if (state.filter === 'submitted' && (item.isGraded || item.submissionStatus !== 'submitted')) {
      return false;
    }
    if (state.filter === 'todo' && (item.isGraded || item.submissionStatus === 'submitted')) {
      return false;
    }
    if (query && !courseMatches) {
      const inName = item.name.toLowerCase().includes(query);
      const inCat = (item.category || '').toLowerCase().includes(query);
      const secName = (item.cmid && sectionsMap?.[item.cmid]?.sectionName) || '';
      const inSec = secName.toLowerCase().includes(query);
      return inName || inCat || inSec;
    }
    return true;
  });
}

function renderCourses() {
  renderSummary();
  els.courseList.innerHTML = '';

  const query = state.search.trim().toLowerCase();
  const visibleCourses = state.courses.filter((course) => {
    const filteredItems = filterCourseItems(course);
    if (query) {
      return course.name.toLowerCase().includes(query) || filteredItems.length > 0;
    }
    if (state.filter !== 'all') {
      return filteredItems.length > 0;
    }
    return true;
  });

  if (visibleCourses.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-course-note';
    if (state.filter === 'todo') {
      empty.textContent = 'Отлично! Все задания сданы или оценены.';
    } else if (state.filter === 'submitted') {
      empty.textContent = 'Нет работ, ожидающих проверки преподавателем.';
    } else {
      empty.textContent = 'По заданному фильтру ничего не найдено.';
    }
    els.courseList.appendChild(empty);
  } else {
    for (const course of visibleCourses) {
      els.courseList.appendChild(createCourseCard(course));
    }
  }

  els.updatedAtLabel.textContent = state.statusNotice || formatTimeAgo(state.updatedAt);
  els.cacheInfoText.textContent = state.updatedAt ? formatTimeAgo(state.updatedAt) : 'Кэш пуст';
  updateToggleAllLabel();
  showView('list');
}

function createCourseCard(course) {
  const card = document.createElement('div');
  const isOpen = state.expandedIds.has(course.id);
  card.className = `course-card${isOpen ? ' open' : ''}`;

  const totalItems = course.totalItems || 0;
  const gradedItems = course.gradedItems || 0;
  const ungradedItems = course.ungradedItems || 0;
  const submittedUngraded = course.submittedUngradedItems || 0;
  const notSubmitted =
    course.notSubmittedItems ?? Math.max(0, ungradedItems - submittedUngraded);
  const ratio = totalItems > 0 ? Math.round((gradedItems / totalItems) * 100) : 0;

  const totalGradeText = course.courseTotal?.gradeText || course.overviewGrade || null;
  const totalMax = course.courseTotal?.maxGrade;
  const totalPercent = course.courseTotal?.percentageNum ?? null;
  const pillLevel = getGradeLevel(totalPercent, Boolean(totalGradeText));

  let pillText = 'Нет оценки';
  if (totalGradeText) {
    pillText =
      totalMax && !totalGradeText.includes('/') && !totalGradeText.includes('%')
        ? `${totalGradeText} / ${totalMax}`
        : totalGradeText;
  }

  let countsText = '';
  if (course.error) {
    countsText = 'Ошибка загрузки';
  } else if (totalItems === 0) {
    countsText = 'Заданий в журнале нет';
  } else if (ungradedItems === 0) {
    countsText = `Оценено ${gradedItems} из ${totalItems}`;
  } else {
    countsText = `Оценено ${gradedItems} из ${totalItems}`;
  }

  const header = document.createElement('div');
  header.className = 'course-header';

  const topRow = document.createElement('div');
  topRow.className = 'course-top-row';

  const nameEl = document.createElement('div');
  nameEl.className = 'course-name';
  nameEl.textContent = course.name;

  const rightEl = document.createElement('div');
  rightEl.className = 'course-right';

  const pillEl = document.createElement('div');
  pillEl.className = `grade-pill ${pillLevel}`;
  pillEl.textContent = pillText;

  const dlCourseBtn = document.createElement('button');
  dlCourseBtn.type = 'button';
  dlCourseBtn.className = 'course-dl-icon-btn';
  dlCourseBtn.disabled = Boolean(state.activeDownload);
  dlCourseBtn.title = 'Скачать все материалы предмета по темам (ZIP)';
  dlCourseBtn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
  dlCourseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startCourseDownload(course, null);
  });

  const chevronEl = document.createElement('div');
  chevronEl.className = 'chevron';
  chevronEl.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>`;

  rightEl.appendChild(dlCourseBtn);
  rightEl.appendChild(pillEl);
  rightEl.appendChild(chevronEl);

  topRow.appendChild(nameEl);
  topRow.appendChild(rightEl);

  const bottomRow = document.createElement('div');
  bottomRow.className = 'course-bottom-row';

  const progressWrap = document.createElement('div');
  progressWrap.className = 'course-progress-wrap';

  if (totalItems > 0) {
    const mini = document.createElement('div');
    mini.className = 'progress-mini';
    const fill = document.createElement('div');
    fill.className = 'progress-mini-fill';
    fill.style.width = `${ratio}%`;
    mini.appendChild(fill);
    progressWrap.appendChild(mini);
  }

  const countsSpan = document.createElement('span');
  countsSpan.className = 'course-counts';
  countsSpan.textContent = countsText;
  progressWrap.appendChild(countsSpan);

  bottomRow.appendChild(progressWrap);

  const statusPillsEl = document.createElement('div');
  statusPillsEl.className = 'course-status-pills';

  if (course.error) {
    const p = document.createElement('span');
    p.className = 'pending-pill';
    p.textContent = 'Ошибка';
    statusPillsEl.appendChild(p);
  } else if (totalItems > 0 && ungradedItems === 0) {
    const p = document.createElement('span');
    p.className = 'done-pill';
    p.textContent = 'Все проверены';
    statusPillsEl.appendChild(p);
  } else {
    if (submittedUngraded > 0) {
      const p = document.createElement('span');
      p.className = 'submitted-pill';
      p.textContent = `${submittedUngraded} на проверке`;
      statusPillsEl.appendChild(p);
    }
    if (notSubmitted > 0) {
      const p = document.createElement('span');
      p.className = 'pending-pill';
      p.textContent = `${notSubmitted} не сдано`;
      statusPillsEl.appendChild(p);
    }
  }

  bottomRow.appendChild(statusPillsEl);

  header.appendChild(topRow);
  header.appendChild(bottomRow);

  header.addEventListener('click', () => {
    if (state.expandedIds.has(course.id)) {
      state.expandedIds.delete(course.id);
      renderCourses();
    } else {
      state.expandedIds.add(course.id);
      renderCourses();
      ensureCourseSections(course.id, true);
    }
  });

  card.appendChild(header);

  if (isOpen) {
    const body = document.createElement('div');
    body.className = 'course-body';

    const bar = document.createElement('div');
    bar.className = 'course-body-bar';

    const pctSpan = document.createElement('span');
    pctSpan.textContent = course.courseTotal?.percentageText
      ? `Итог: ${course.courseTotal.percentageText}`
      : 'Список заданий';
    bar.appendChild(pctSpan);

    const extLinks = document.createElement('div');
    extLinks.className = 'course-ext-links';

    const courseKeyStr = String(course.id);
    const isRefreshingThis = state.refreshingCourses.has(courseKeyStr);
    const refreshCourseBtn = document.createElement('button');
    refreshCourseBtn.type = 'button';
    refreshCourseBtn.className = `course-refresh-btn${isRefreshingThis ? ' spinning' : ''}`;
    refreshCourseBtn.disabled = isRefreshingThis || state.isLoading;
    refreshCourseBtn.title = 'Обновить только этот предмет (1–2 запроса)';
    refreshCourseBtn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg><span>${isRefreshingThis ? 'Обновляем...' : 'Обновить'}</span>`;
    refreshCourseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      refreshSingleCourse(course);
    });
    extLinks.appendChild(refreshCourseBtn);

    if (course.courseUrl) {
      const link1 = document.createElement('a');
      link1.className = 'ext-link';
      link1.href = course.courseUrl;
      link1.textContent = 'Курс ↗';
      link1.addEventListener('click', (e) => {
        e.preventDefault();
        openUrl(course.courseUrl);
      });
      extLinks.appendChild(link1);
    }

    if (course.gradesUrl) {
      const link2 = document.createElement('a');
      link2.className = 'ext-link';
      link2.href = course.gradesUrl;
      link2.textContent = 'Все оценки ↗';
      link2.addEventListener('click', (e) => {
        e.preventDefault();
        openUrl(course.gradesUrl);
      });
      extLinks.appendChild(link2);
    }

    bar.appendChild(extLinks);
    body.appendChild(bar);

    const items = filterCourseItems(course);
    const courseKey = String(course.id);
    const sectionsMap = state.sectionsByCourse.get(courseKey);
    const isLoadingSec = state.loadingSections.has(courseKey);

    if (isLoadingSec) {
      const hint = document.createElement('div');
      hint.className = 'sections-loading-hint';
      hint.textContent = 'Группируем задания по темам курса...';
      body.appendChild(hint);
    }

    if (course.error) {
      const errDiv = document.createElement('div');
      errDiv.className = 'empty-course-note';
      errDiv.textContent = course.error;
      body.appendChild(errDiv);
    } else if (items.length === 0) {
      const emptyDiv = document.createElement('div');
      emptyDiv.className = 'empty-course-note';
      emptyDiv.textContent =
        course.totalItems === 0
          ? 'В этом курсе пока нет оцениваемых заданий.'
          : 'Нет заданий под выбранный фильтр.';
      body.appendChild(emptyDiv);
    } else if (sectionsMap && Object.keys(sectionsMap).length > 0) {
      // Группируем и сортируем задания по темам (секциям) из страницы курса
      const enriched = items.map((item, origIdx) => {
        const sec = item.cmid ? sectionsMap[item.cmid] : null;
        return {
          item,
          origIdx,
          sectionIndex: sec ? sec.sectionIndex : 9999,
          sectionName: sec ? sec.sectionName : 'Общее / без темы',
          orderInSection: sec ? sec.orderInSection : origIdx,
          isGeneral: !sec,
        };
      });

      enriched.sort((a, b) => {
        if (a.sectionIndex !== b.sectionIndex) return a.sectionIndex - b.sectionIndex;
        if (a.orderInSection !== b.orderInSection) return a.orderInSection - b.orderInSection;
        return a.origIdx - b.origIdx;
      });

      let lastSectionKey = null;
      let currentGroupEl = null;
      for (const entry of enriched) {
        const secKey = `${entry.sectionIndex}:${entry.sectionName}`;
        if (secKey !== lastSectionKey) {
          lastSectionKey = secKey;
          currentGroupEl = document.createElement('div');
          currentGroupEl.className = 'section-group';

          const secEl = document.createElement('div');
          secEl.className = `section-header${entry.isGeneral ? ' general' : ''}`;

          const secTitleEl = document.createElement('span');
          secTitleEl.className = 'section-header-title';
          secTitleEl.textContent = entry.sectionName;
          secEl.appendChild(secTitleEl);

          if (!entry.isGeneral) {
            const dlSecBtn = document.createElement('button');
            dlSecBtn.type = 'button';
            dlSecBtn.className = 'section-dl-btn';
            dlSecBtn.disabled = Boolean(state.activeDownload);
            dlSecBtn.title = 'Скачать файлы и описание этой темы (ZIP)';
            dlSecBtn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg><span>ZIP</span>`;
            const targetSecNum = entry.sectionIndex;
            dlSecBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              startCourseDownload(course, targetSecNum);
            });
            secEl.appendChild(dlSecBtn);
          }

          currentGroupEl.appendChild(secEl);
          body.appendChild(currentGroupEl);
        }
        currentGroupEl.appendChild(createGradeItemRow(entry.item, course));
      }
    } else {
      let lastCategory = null;
      for (const item of items) {
        if (item.category && item.category !== lastCategory) {
          lastCategory = item.category;
          const catEl = document.createElement('div');
          catEl.className = 'category-header';
          catEl.textContent = item.category;
          body.appendChild(catEl);
        }
        body.appendChild(createGradeItemRow(item, course));
      }
    }

    card.appendChild(body);
  }

  return card;
}

function createGradeItemRow(item, course) {
  const row = document.createElement('div');
  const targetUrl = item.url || course.gradesUrl;
  row.className = `grade-item${targetUrl ? ' clickable' : ''}`;

  if (targetUrl) {
    row.title = item.url ? 'Открыть задание в Moodle' : 'Открыть страницу оценок';
    row.addEventListener('click', () => openUrl(targetUrl));
  }

  // Цвет индикатора слева
  let dotClass = 'none';
  if (item.isGraded) {
    dotClass = getGradeLevel(item.percentageNum, true);
  } else if (item.submissionStatus === 'submitted') {
    dotClass = 'submitted';
  } else if (item.submissionStatus === 'draft') {
    dotClass = 'draft';
  }

  const left = document.createElement('div');
  left.className = 'item-left';

  const dot = document.createElement('span');
  dot.className = `status-dot ${dotClass}`;
  left.appendChild(dot);

  const textWrap = document.createElement('div');
  textWrap.className = 'item-text-wrap';

  const nameLine = document.createElement('div');
  nameLine.className = 'item-name-line';

  const nameEl = document.createElement('span');
  nameEl.className = 'item-name';

  const modMeta = item.modType ? MOD_TYPE_LABELS[item.modType] : null;
  if (modMeta) {
    const tag = document.createElement('span');
    tag.className = `mod-tag ${modMeta.cls}`;
    tag.textContent = modMeta.label;
    nameEl.appendChild(tag);
  }
  nameEl.appendChild(document.createTextNode(item.name));
  nameLine.appendChild(nameEl);

  if (targetUrl) {
    const arrow = document.createElement('span');
    arrow.className = 'item-open-arrow';
    arrow.textContent = '↗';
    nameLine.appendChild(arrow);
  }

  textWrap.appendChild(nameLine);

  // Показываем срок сдачи для неоценённых и неотправленных заданий
  if (!item.isGraded && item.submissionStatus !== 'submitted' && item.dueDate) {
    const dueEl = document.createElement('div');
    dueEl.className = 'item-due';
    dueEl.textContent = `Срок: ${item.dueDate}`;
    textWrap.appendChild(dueEl);
  }

  if (item.feedback) {
    const fb = document.createElement('div');
    fb.className = 'item-feedback';
    fb.textContent = item.feedback;
    textWrap.appendChild(fb);
  }

  left.appendChild(textWrap);

  const right = document.createElement('div');
  right.className = 'item-right';

  if (item.isGraded) {
    const gradeEl = document.createElement('div');
    gradeEl.className = 'item-grade';
    gradeEl.textContent = item.gradeText;
    right.appendChild(gradeEl);

    if (item.rangeText || item.percentageText) {
      const subEl = document.createElement('div');
      subEl.className = 'item-range';
      const parts = [];
      if (item.rangeText) parts.push(item.rangeText);
      if (item.percentageText) parts.push(item.percentageText);
      subEl.textContent = parts.join(' · ');
      right.appendChild(subEl);
    }
  } else if (item.submissionStatus === 'submitted') {
    const badge = document.createElement('span');
    badge.className = 'sub-badge submitted';
    badge.textContent = 'Отправлено';
    if (item.submissionText) badge.title = item.submissionText;
    right.appendChild(badge);
  } else if (item.submissionStatus === 'draft') {
    const badge = document.createElement('span');
    badge.className = 'sub-badge draft';
    badge.textContent = 'Черновик';
    if (item.submissionText) badge.title = item.submissionText;
    right.appendChild(badge);
  } else if (item.submissionStatus === 'not_submitted') {
    const badge = document.createElement('span');
    badge.className = 'sub-badge not_submitted';
    badge.textContent = 'Не сдано';
    if (item.submissionText) badge.title = item.submissionText;
    right.appendChild(badge);
  } else {
    const gradeEl = document.createElement('div');
    gradeEl.className = 'item-grade none';
    gradeEl.textContent = 'Нет оценки';
    right.appendChild(gradeEl);

    if (item.rangeText) {
      const subEl = document.createElement('div');
      subEl.className = 'item-range';
      subEl.textContent = item.rangeText;
      right.appendChild(subEl);
    }
  }

  row.appendChild(left);
  row.appendChild(right);
  return row;
}

function updateToggleAllLabel() {
  const allExpanded =
    state.courses.length > 0 && state.expandedIds.size >= state.courses.length;
  els.toggleAllBtn.textContent = allExpanded ? 'Свернуть все' : 'Развернуть все';
}

async function startCourseDownload(course, moodleSectionNum = null) {
  if (!state.origin || !course || state.activeDownload) return;

  // При скачивании всего курса из маленького popup открываем полноэкранную вкладку,
  // чтобы случайный клик мимо popup не оборвал скачивание 15 тем.
  const isFullPage = document.body.classList.contains('fullpage');
  if (moodleSectionNum === null && !isFullPage) {
    const url = chrome.runtime.getURL(
      `popup/popup.html?full=1&downloadCourse=${encodeURIComponent(course.id)}`
    );
    openUrl(url);
    return;
  }

  const abortController = new AbortController();
  state.activeDownload = { abortController };
  els.downloadBar.classList.remove('hidden');
  els.downloadBarText.textContent = 'Подготовка к скачиванию...';
  els.downloadBarFill.style.width = '5%';
  renderCourses();

  try {
    const result = await downloadCourseArchive({
      origin: state.origin,
      course,
      moodleSectionNum,
      signal: abortController.signal,
      onProgress: ({ text, percent }) => {
        els.downloadBarText.textContent = text;
        els.downloadBarFill.style.width = `${Math.min(100, Math.max(0, Math.round(percent)))}%`;
      },
    });

    const skippedNote =
      result.skippedCount > 0 ? ` (пропущено >50 МБ: ${result.skippedCount})` : '';
    showStatusNotice(
      `Архив готов: ${result.filesCount} файл.${skippedNote}`,
      7000
    );
  } catch (err) {
    if (err.name === 'AbortError') {
      showStatusNotice('Скачивание отменено');
    } else if (err instanceof MoodleAuthError) {
      showStatusNotice('Сессия Moodle истекла — войдите заново');
    } else {
      showStatusNotice(`Ошибка скачивания: ${err.message || 'неизвестная ошибка'}`, 6000);
    }
  } finally {
    state.activeDownload = null;
    els.downloadBar.classList.add('hidden');
    els.downloadBarFill.style.width = '0%';
    renderCourses();
  }
}

async function refreshSingleCourse(course) {
  if (!state.origin || !course) return;
  const key = String(course.id);
  if (state.refreshingCourses.has(key) || state.isLoading) return;

  state.refreshingCourses.add(key);
  renderCourses();

  try {
    const updated = await fetchSingleCourseGrades(state.origin, course);
    const cached = await updateSingleCourseInCache(state.origin, updated);
    await clearDirtyCourses(state.origin, [course.id]);

    if (cached) {
      state.courses = cached.courses;
      state.updatedAt = cached.updatedAt;
    } else {
      state.courses = state.courses.map((c) => (String(c.id) === key ? updated : c));
    }
    showStatusNotice(`Обновлён предмет: ${course.name}`);
  } catch (err) {
    if (err instanceof MoodleAuthError) {
      showStatusNotice('Сессия Moodle истекла — войдите заново');
    } else {
      showStatusNotice('Не удалось обновить предмет');
    }
  } finally {
    state.refreshingCourses.delete(key);
    renderCourses();
  }
}

/**
 * Загружает оценки в одном из 3 режимов:
 * - 'auto': мгновенно показывает свежий кэш (4 ч). Если были сдачи (dirty) — тихо докачивает только их.
 * - 'smart': 1 лёгкий запрос overview + докачка ТОЛЬКО курсов, где изменился итог или были сдачи (с кулдауном 60 сек).
 * - 'full': полная перезагрузка всех курсов (первый запуск, «Сбросить кэш» или Shift+клик).
 */
async function loadGrades(mode = 'auto') {
  if (!state.origin) {
    els.originLabel.textContent = 'Сайт не подключён';
    els.originInput.value = '';
    showState({
      icon: '🎓',
      title: 'Откройте сайт Moodle',
      desc: 'Перейдите на вкладку со своим Moodle и снова откройте расширение — оно запомнит адрес автоматически. Либо укажите адрес вручную в настройках.',
      actions: [
        {
          label: 'Указать адрес вручную',
          primary: true,
          onClick: () => {
            els.settingsPanel.classList.remove('hidden');
            els.originInput.focus();
          },
        },
      ],
    });
    return;
  }

  const host = state.origin.replace(/^https?:\/\//, '');
  els.originLabel.textContent = host;
  els.originInput.value = state.origin;

  const granted = await hasOriginPermission(state.origin);
  if (!granted) {
    showState({
      icon: '🔐',
      title: 'Подключить сайт Moodle',
      desc: `Чтобы загружать оценки с ${host}, выдай разрешение только для этого сайта. К другим вкладкам и сайтам доступа не будет.`,
      actions: [
        {
          label: `Подключить ${host}`,
          primary: true,
          onClick: async () => {
            const ok = await requestOriginPermission(state.origin);
            if (ok) {
              await syncPassiveObserver(state.origin, true);
              if (state.darkTheme) {
                await syncSiteDarkTheme(state.origin, true);
              }
              loadGrades('full');
            }
          },
        },
        {
          label: 'Указать другой сайт',
          onClick: () => {
            els.settingsPanel.classList.remove('hidden');
            els.originInput.focus();
          },
        },
      ],
    });
    return;
  }

  const settings = await getSettings();
  const existingCache = await getGradesCache(state.origin);
  const dirtyIds = await getDirtyCourses(state.origin);

  // Режим 'auto': если кэш свежий — показываем мгновенно (0 запросов!)
  if (mode === 'auto' && existingCache && isCacheFresh(existingCache, settings.cacheTtlMinutes)) {
    state.courses = existingCache.courses;
    state.updatedAt = existingCache.updatedAt;
    renderCourses();

    // Если пользователь недавно сдавал задания/тесты — тихо докачиваем ТОЛЬКО эти курсы
    if (dirtyIds.size > 0) {
      const dirtyCourses = existingCache.courses.filter((c) => dirtyIds.has(String(c.id)));
      if (dirtyCourses.length > 0) {
        showStatusNotice(`Синхронизация (${dirtyCourses.length})...`, 10000);
        try {
          const refreshed = await fetchAllCourseGrades(state.origin, dirtyCourses);
          const refreshedById = new Map(refreshed.map((c) => [String(c.id), c]));
          const merged = existingCache.courses.map((c) => refreshedById.get(String(c.id)) || c);
          const nextCache = await setGradesCache(state.origin, merged);
          await clearDirtyCourses(state.origin, Array.from(dirtyIds));
          state.courses = nextCache.courses;
          state.updatedAt = nextCache.updatedAt;
          showStatusNotice(`Обновлено после сдачи: ${dirtyCourses.length}`);
          renderCourses();
        } catch {
          // Кэш уже показан — не мешаем пользователю
        }
      }
    }
    return;
  }

  // Защита от частых кликов по «Обновить» (кулдаун 60 сек, если нет dirty-курсов и не Shift+клик)
  if (mode === 'smart' && existingCache && dirtyIds.size === 0) {
    const elapsed = Date.now() - (existingCache.updatedAt || 0);
    if (elapsed < GLOBAL_REFRESH_COOLDOWN_MS) {
      const waitSec = Math.ceil((GLOBAL_REFRESH_COOLDOWN_MS - elapsed) / 1000);
      state.courses = existingCache.courses;
      state.updatedAt = existingCache.updatedAt;
      showStatusNotice(`Данные свежие — повторите через ${waitSec} сек.`);
      renderCourses();
      return;
    }
  }

  const useSmartDiff = mode !== 'full' && Boolean(existingCache && existingCache.courses?.length > 0);
  setLoading(
    true,
    useSmartDiff ? 'Проверяем изменения (1 запрос)...' : 'Загружаем список предметов...',
    10
  );

  try {
    const courseList = await fetchCourseList(state.origin, state.activeTab);

    if (courseList.length === 0) {
      setLoading(false);
      showState({
        icon: '📭',
        title: 'Курсы не найдены',
        desc: 'Не удалось найти список ваших курсов. Попробуйте открыть страницу «Мои курсы» в Moodle и нажать «Обновить».',
        actions: [
          {
            label: 'Открыть Moodle',
            primary: true,
            onClick: () => openUrl(`${state.origin}/my/courses.php`),
          },
          {
            label: 'Повторить',
            onClick: () => loadGrades('full'),
          },
        ],
      });
      return;
    }

    if (useSmartDiff) {
      const { toFetch, unchangedMap } = selectCoursesToRefresh(
        courseList,
        existingCache.courses,
        dirtyIds
      );

      if (toFetch.length === 0) {
        const touched = await touchGradesCacheTimestamp(state.origin);
        await clearDirtyCourses(state.origin);
        state.courses = touched ? touched.courses : existingCache.courses;
        state.updatedAt = touched ? touched.updatedAt : Date.now();
        setLoading(false);
        showStatusNotice('Всё актуально (1 запрос)');
        renderCourses();
        return;
      }

      setLoading(true, `Обновляем изменившиеся предметы (0 из ${toFetch.length})...`, 20);
      const updatedSlice = await fetchAllCourseGrades(
        state.origin,
        toFetch,
        (done, total, courseName) => {
          const pct = 20 + (done / total) * 80;
          setLoading(true, `Обновляем (${done}/${total}): ${courseName}`, pct);
        }
      );

      const updatedById = new Map(updatedSlice.map((c) => [String(c.id), c]));
      const merged = courseList.map(
        (c) => updatedById.get(String(c.id)) || unchangedMap.get(String(c.id)) || c
      );

      const cached = await setGradesCache(state.origin, merged);
      await clearDirtyCourses(state.origin);
      state.courses = cached.courses;
      state.updatedAt = cached.updatedAt;

      setLoading(false);
      showStatusNotice(`Обновлено предметов: ${toFetch.length} из ${courseList.length}`);
      renderCourses();
      return;
    }

    setLoading(true, `Загружаем оценки и статусы сдачи (0 из ${courseList.length})...`, 15);

    const coursesWithGrades = await fetchAllCourseGrades(
      state.origin,
      courseList,
      (done, total, courseName) => {
        const pct = 15 + (done / total) * 85;
        setLoading(true, `Загружаем (${done}/${total}): ${courseName}`, pct);
      }
    );

    const cached = await setGradesCache(state.origin, coursesWithGrades);
    await clearDirtyCourses(state.origin);
    state.courses = cached.courses;
    state.updatedAt = cached.updatedAt;

    setLoading(false);
    renderCourses();
  } catch (err) {
    setLoading(false);

    if (err instanceof MoodleAuthError) {
      showState({
        icon: '🔒',
        title: 'Нужно войти в Moodle',
        desc: 'Сессия Moodle истекла или вы ещё не авторизованы. Войдите в аккаунт на сайте вуза, затем нажмите «Обновить».',
        actions: [
          {
            label: 'Открыть вход в Moodle',
            primary: true,
            onClick: () => openUrl(`${state.origin}/login/index.php`),
          },
          {
            label: 'Я уже вошёл — обновить',
            onClick: () => loadGrades('smart'),
          },
        ],
      });
      return;
    }

    showState({
      icon: '⚠️',
      title: 'Не удалось загрузить оценки',
      desc: err.message || 'Проверьте подключение к интернету и адрес сайта Moodle.',
      actions: [
        {
          label: 'Повторить',
          primary: true,
          onClick: () => loadGrades('smart'),
        },
        {
          label: 'Настройки сайта',
          onClick: () => els.settingsPanel.classList.remove('hidden'),
        },
      ],
    });
  }
}

function bindEvents() {
  if (els.darkThemeToggle) {
    els.darkThemeToggle.addEventListener('change', async () => {
      const enabled = els.darkThemeToggle.checked;
      applyPopupTheme(enabled);
      await updateSettings({ darkTheme: enabled });
      await syncSiteDarkTheme(state.origin, enabled);
    });
  }

  if (els.expandTabBtn) {
    els.expandTabBtn.addEventListener('click', () => {
      openUrl(chrome.runtime.getURL('popup/popup.html?full=1'));
    });
  }

  if (els.downloadCancelBtn) {
    els.downloadCancelBtn.addEventListener('click', () => {
      if (state.activeDownload?.abortController) {
        state.activeDownload.abortController.abort();
      }
    });
  }

  els.refreshBtn.title = 'Проверить обновления (Shift+клик — загрузить всё заново)';
  els.refreshBtn.addEventListener('click', (e) => {
    if (!state.isLoading) {
      loadGrades(e.shiftKey ? 'full' : 'smart');
    }
  });

  els.settingsBtn.addEventListener('click', () => {
    els.settingsPanel.classList.toggle('hidden');
  });

  els.saveOriginBtn.addEventListener('click', async () => {
    const normalized = normalizeOrigin(els.originInput.value);
    if (!normalized) {
      els.originInput.focus();
      return;
    }
    // Запрашиваем разрешение синхронно в рамках user gesture (до await storage)
    const ok = await requestOriginPermission(normalized);
    const saved = await setMoodleOrigin(normalized);
    state.origin = saved;
    els.settingsPanel.classList.add('hidden');
    await clearGradesCache();
    if (ok) {
      await syncPassiveObserver(saved, true);
      if (state.darkTheme) {
        await syncSiteDarkTheme(saved, true);
      }
      loadGrades('full');
    } else {
      loadGrades('auto');
    }
  });

  const revokeBtn = document.getElementById('revokeOriginBtn');
  if (revokeBtn) {
    revokeBtn.addEventListener('click', async () => {
      if (state.origin) {
        await syncPassiveObserver(state.origin, false);
        await syncSiteDarkTheme(state.origin, false);
        await revokeOriginPermission(state.origin);
      }
      await clearMoodleOrigin();
      state.origin = null;
      state.courses = [];
      state.sectionsByCourse.clear();
      state.updatedAt = null;
      els.settingsPanel.classList.add('hidden');
      loadGrades('auto');
    });
  }

  els.originInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') els.saveOriginBtn.click();
  });

  els.clearCacheBtn.addEventListener('click', async () => {
    await clearGradesCache();
    state.sectionsByCourse.clear();
    state.updatedAt = null;
    els.cacheInfoText.textContent = 'Кэш очищен';
    loadGrades('full');
  });

  els.searchInput.addEventListener('input', (e) => {
    state.search = e.target.value;
    renderCourses();
  });

  els.filterTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    els.filterTabs.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t === btn);
    });
    renderCourses();
  });

  els.toggleAllBtn.addEventListener('click', () => {
    if (state.expandedIds.size >= state.courses.length) {
      state.expandedIds.clear();
      renderCourses();
    } else {
      state.courses.forEach((c) => {
        state.expandedIds.add(c.id);
        ensureCourseSections(c.id, false);
      });
      renderCourses();
    }
  });
}

async function init() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('full') === '1') {
    document.body.classList.add('fullpage');
  }

  const settings = await getSettings();
  applyPopupTheme(settings.darkTheme);

  bindEvents();

  const detected = await detectActiveTabMoodle();
  if (detected) {
    state.activeTab = detected;
    state.origin = await setMoodleOrigin(detected.origin);
  } else {
    state.origin = await getMoodleOrigin();
  }

  if (state.origin) {
    syncPassiveObserver(state.origin, true);
    if (state.darkTheme) {
      syncSiteDarkTheme(state.origin, true);
    }
  }

  await loadGrades('auto');

  const downloadCourseId = params.get('downloadCourse');
  if (downloadCourseId && state.courses.length > 0) {
    const targetCourse = state.courses.find((c) => String(c.id) === String(downloadCourseId));
    if (targetCourse) {
      state.expandedIds.add(targetCourse.id);
      renderCourses();
      startCourseDownload(targetCourse, null);
    }
  }
}

init();
