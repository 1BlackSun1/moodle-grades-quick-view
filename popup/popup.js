import {
  getMoodleOrigin,
  setMoodleOrigin,
  getGradesCache,
  setGradesCache,
  clearGradesCache,
  isCacheFresh,
  getSettings,
} from '../utils/storage.js';
import {
  detectActiveTabMoodle,
  fetchCourseList,
  fetchAllCourseGrades,
  MoodleAuthError,
} from '../utils/moodleApi.js';

const els = {
  originLabel: document.getElementById('originLabel'),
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
  footer: document.getElementById('footer'),
  updatedAtLabel: document.getElementById('updatedAtLabel'),
  toggleAllBtn: document.getElementById('toggleAllBtn'),
};

const state = {
  origin: null,
  activeTab: null,
  courses: [],
  updatedAt: null,
  filter: 'all', // all | todo | submitted | graded
  search: '',
  expandedIds: new Set(),
  isLoading: false,
};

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
    div.innerHTML = `
      <div class="summary-chip-value ${chip.cls}">${chip.value}</div>
      <div class="summary-chip-label">${chip.label}</div>
    `;
    els.summaryBar.appendChild(div);
  }
}

function filterCourseItems(course) {
  const query = state.search.trim().toLowerCase();
  const courseMatches = !query || course.name.toLowerCase().includes(query);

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
      return inName || inCat;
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

  els.updatedAtLabel.textContent = formatTimeAgo(state.updatedAt);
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
  const statusPills = [];

  if (course.error) {
    countsText = 'Ошибка загрузки';
    statusPills.push(`<span class="pending-pill">Ошибка</span>`);
  } else if (totalItems === 0) {
    countsText = 'Заданий в журнале нет';
  } else if (ungradedItems === 0) {
    countsText = `Оценено ${gradedItems} из ${totalItems}`;
    statusPills.push(`<span class="done-pill">Все проверены</span>`);
  } else {
    countsText = `Оценено ${gradedItems} из ${totalItems}`;
    if (submittedUngraded > 0) {
      statusPills.push(`<span class="submitted-pill">${submittedUngraded} на проверке</span>`);
    }
    if (notSubmitted > 0) {
      statusPills.push(`<span class="pending-pill">${notSubmitted} не сдано</span>`);
    }
  }

  const header = document.createElement('div');
  header.className = 'course-header';
  header.innerHTML = `
    <div class="course-top-row">
      <div class="course-name"></div>
      <div class="course-right">
        <div class="grade-pill ${pillLevel}"></div>
        <div class="chevron">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </div>
      </div>
    </div>
    <div class="course-bottom-row">
      <div class="course-progress-wrap">
        ${
          totalItems > 0
            ? `<div class="progress-mini"><div class="progress-mini-fill" style="width:${ratio}%"></div></div>`
            : ''
        }
        <span class="course-counts">${countsText}</span>
      </div>
      <div class="course-status-pills">${statusPills.join('')}</div>
    </div>
  `;

  header.querySelector('.course-name').textContent = course.name;
  header.querySelector('.grade-pill').textContent = pillText;

  header.addEventListener('click', () => {
    if (state.expandedIds.has(course.id)) {
      state.expandedIds.delete(course.id);
    } else {
      state.expandedIds.add(course.id);
    }
    renderCourses();
  });

  card.appendChild(header);

  if (isOpen) {
    const body = document.createElement('div');
    body.className = 'course-body';

    const bar = document.createElement('div');
    bar.className = 'course-body-bar';
    const pctStr = course.courseTotal?.percentageText
      ? `Итог: ${course.courseTotal.percentageText}`
      : 'Список заданий';
    bar.innerHTML = `
      <span>${pctStr}</span>
      <div class="course-ext-links">
        <a class="ext-link" href="${course.courseUrl}">Курс ↗</a>
        <a class="ext-link" href="${course.gradesUrl}">Все оценки ↗</a>
      </div>
    `;
    bar.querySelectorAll('a.ext-link').forEach((link) => {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        openUrl(link.href);
      });
    });
    body.appendChild(bar);

    const items = filterCourseItems(course);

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
  nameEl.textContent = item.name;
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

async function loadGrades(forceRefresh = false) {
  if (!state.origin) {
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

  els.originLabel.textContent = state.origin.replace(/^https?:\/\//, '');
  els.originInput.value = state.origin;

  const settings = await getSettings();
  if (!forceRefresh) {
    const cache = await getGradesCache(state.origin);
    if (cache && isCacheFresh(cache, settings.cacheTtlMinutes)) {
      state.courses = cache.courses;
      state.updatedAt = cache.updatedAt;
      renderCourses();
      return;
    }
  }

  setLoading(true, 'Загружаем список предметов...', 10);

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
            onClick: () => loadGrades(true),
          },
        ],
      });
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
            onClick: () => loadGrades(true),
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
          onClick: () => loadGrades(true),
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
  els.refreshBtn.addEventListener('click', () => {
    if (!state.isLoading) loadGrades(true);
  });

  els.settingsBtn.addEventListener('click', () => {
    els.settingsPanel.classList.toggle('hidden');
  });

  els.saveOriginBtn.addEventListener('click', async () => {
    const saved = await setMoodleOrigin(els.originInput.value);
    if (!saved) {
      els.originInput.focus();
      return;
    }
    state.origin = saved;
    els.settingsPanel.classList.add('hidden');
    await clearGradesCache();
    loadGrades(true);
  });

  els.originInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') els.saveOriginBtn.click();
  });

  els.clearCacheBtn.addEventListener('click', async () => {
    await clearGradesCache();
    state.updatedAt = null;
    els.cacheInfoText.textContent = 'Кэш очищен';
    loadGrades(true);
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
    } else {
      state.courses.forEach((c) => state.expandedIds.add(c.id));
    }
    renderCourses();
  });
}

async function init() {
  bindEvents();

  const detected = await detectActiveTabMoodle();
  if (detected) {
    state.activeTab = detected;
    state.origin = await setMoodleOrigin(detected.origin);
  } else {
    state.origin = await getMoodleOrigin();
  }

  await loadGrades(false);
}

init();
