import { ZipBuilder } from './zipBuilder.js';
import { isLoginPage } from './parser.js';
import { MoodleAuthError } from './moodleApi.js';

export const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 МБ лимит на 1 файл

const MIME_EXTENSIONS = {
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/zip': '.zip',
  'application/x-rar-compressed': '.rar',
  'application/x-7z-compressed': '.7z',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

const MOD_TYPE_NAMES = {
  resource: 'Файл',
  folder: 'Папка',
  assign: 'Задание',
  quiz: 'Тест',
  url: 'Ссылка',
  page: 'Страница',
  forum: 'Форум',
  glossary: 'Глоссарий',
  workshop: 'Семинар',
  book: 'Книга',
  lesson: 'Лекция',
};

function cleanText(el) {
  if (!el) return '';
  return (el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

export function sanitizeName(name, maxLen = 70) {
  let s = (name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!s) s = 'Без названия';
  if (s.length > maxLen) {
    s = s.slice(0, maxLen).trim().replace(/[. ]+$/g, '');
  }
  return s || 'Без названия';
}

function sanitizeFileName(name, maxLen = 90) {
  const cleaned = sanitizeName(name, maxLen);
  return cleaned;
}

function makeUniqueFileName(usedNames, rawName) {
  const base = sanitizeFileName(rawName);
  const lower = base.toLowerCase();
  if (!usedNames.has(lower)) {
    usedNames.add(lower);
    return base;
  }

  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : '';

  let n = 2;
  while (true) {
    const candidate = `${stem} (${n})${ext}`;
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
    n++;
  }
}

function formatSize(bytes) {
  if (!bytes || bytes < 0) return '0 Б';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function fixLatin1Utf8Mojibake(str) {
  if (!str) return str;
  // Если в строке уже есть кириллица или все символы ASCII — ничего не трогаем
  if (/[\u0400-\u04FF]/.test(str) || /^[\x00-\x7F]*$/.test(str)) {
    return str;
  }
  // HTTP-заголовки Fetch API читает как Latin-1; если сервер прислал сырой UTF-8, декодируем обратно
  try {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code > 0xff) return str;
      bytes[i] = code;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return str;
  }
}

function extractFilenameFromResponse(response, fallbackName) {
  // 1. Content-Disposition с явным UTF-8 (RFC 5987: filename*=UTF-8''...)
  const cd = response.headers.get('content-disposition') || '';
  const utf8Match = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      // ignore
    }
  }

  // 2. Из конечного URL (pluginfile.php/.../%D0%9B%D0%B5%D0%BA%D1%86%D0%B8%D1%8F.pdf) — всегда чистый UTF-8
  try {
    const u = new URL(response.url);
    const seg = u.pathname.split('/').filter(Boolean).pop();
    if (seg && seg.includes('.') && !seg.endsWith('.php')) {
      return decodeURIComponent(seg);
    }
  } catch {
    // ignore
  }

  // 3. Обычный filename="..." из Content-Disposition (с починкой Latin-1 -> UTF-8 mojibake)
  const plainMatch = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  if (plainMatch) {
    const raw = plainMatch[1].trim();
    try {
      return fixLatin1Utf8Mojibake(decodeURIComponent(raw));
    } catch {
      return fixLatin1Utf8Mojibake(raw);
    }
  }

  // 4. Fallback + расширение из Content-Type
  const ct = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const ext = MIME_EXTENSIONS[ct] || '';
  const base = sanitizeFileName(fallbackName || 'file');
  if (ext && !base.toLowerCase().endsWith(ext)) {
    return `${base}${ext}`;
  }
  return base;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const t = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true }
      );
    }
  });
}

async function fetchHtmlWithSignal(url, signal) {
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const html = await response.text();
  if (isLoginPage(html, response.url)) {
    throw new MoodleAuthError();
  }
  return { html, finalUrl: response.url };
}

/**
 * Скачивает бинарный файл по URL с проверкой лимита 50 МБ.
 * Возвращает { ok, filename, bytes, sizeBytes, skipped, reason, url, error }
 */
async function fetchBinaryFile(url, fallbackName, signal) {
  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      signal,
    });

    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}`, url };
    }

    const ct = (response.headers.get('content-type') || '').toLowerCase();
    // Если Moodle вернул HTML-страницу (например, встроенный просмотр ресурса)
    if (ct.includes('text/html')) {
      const html = await response.text();
      if (isLoginPage(html, response.url)) {
        throw new MoodleAuthError();
      }
      return { ok: false, isHtml: true, html, finalUrl: response.url, url };
    }

    const contentLengthHeader = response.headers.get('content-length');
    const declaredSize = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
    const filename = extractFilenameFromResponse(response, fallbackName);

    if (declaredSize > MAX_FILE_SIZE_BYTES) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      return {
        ok: false,
        skipped: true,
        reason: 'size',
        filename,
        sizeBytes: declaredSize,
        url: response.url || url,
      };
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    if (bytes.length > MAX_FILE_SIZE_BYTES) {
      return {
        ok: false,
        skipped: true,
        reason: 'size',
        filename,
        sizeBytes: bytes.length,
        url: response.url || url,
      };
    }

    return {
      ok: true,
      filename,
      bytes,
      sizeBytes: bytes.length,
      url: response.url || url,
    };
  } catch (err) {
    if (err.name === 'AbortError' || err instanceof MoodleAuthError) throw err;
    return { ok: false, error: err.message || 'Ошибка загрузки', url };
  }
}

/**
 * Парсит страницу курса /course/view.php?id=... и возвращает все темы строго по порядку
 * со всеми вложенными активностями.
 */
export function parseCourseMaterials(html, origin) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const sectionEls = doc.querySelectorAll(
    'li.section[data-sectionid], li.section[id^="section-"], .course-section[data-sectionid]'
  );

  const sections = [];

  sectionEls.forEach((secEl, domIdx) => {
    const numAttr = secEl.getAttribute('data-number') || secEl.getAttribute('data-section');
    let moodleSectionNum =
      numAttr !== null && Number.isFinite(Number(numAttr)) ? Number(numAttr) : domIdx;
    if (numAttr === null && secEl.id && /^section-(\d+)$/.test(secEl.id)) {
      moodleSectionNum = Number(secEl.id.match(/^section-(\d+)$/)[1]);
    }

    const nameEl = secEl.querySelector(
      '.sectionname, h3.section-title, .course-section-header h3, .course-section-header a[href*="#section-"]'
    );
    let sectionName = cleanText(nameEl);
    if (!sectionName) {
      sectionName = moodleSectionNum === 0 ? 'Общая информация' : `Тема ${moodleSectionNum}`;
    }

    const summaryEl = secEl.querySelector('.summary, .course-description-item .description-inner');
    const sectionSummary = cleanText(summaryEl);

    const activities = [];
    const seenCmid = new Set();

    secEl.querySelectorAll('a[href*="/mod/"]').forEach((link) => {
      try {
        const u = new URL(link.getAttribute('href'), origin);
        const modMatch = u.pathname.match(/\/mod\/([a-z0-9_]+)\/view\.php/i);
        if (!modMatch) return;
        const modType = modMatch[1].toLowerCase();
        const cmid = u.searchParams.get('id');
        if (!cmid || seenCmid.has(cmid)) return;
        seenCmid.add(cmid);

        const clone = link.cloneNode(true);
        clone.querySelectorAll('.accesshide, .sr-only, .visually-hidden').forEach((n) => n.remove());
        const name = cleanText(clone) || `${MOD_TYPE_NAMES[modType] || modType} #${cmid}`;

        activities.push({
          cmid,
          modType,
          name,
          url: u.href,
        });
      } catch {
        // ignore
      }
    });

    // Пропускаем полностью пустые скрытые секции без названия и без элементов
    if (activities.length === 0 && !sectionSummary && !nameEl) return;

    sections.push({
      orderNumber: sections.length + 1, // 1, 2, 3... строго по порядку
      moodleSectionNum,
      sectionName,
      sectionSummary,
      activities,
    });
  });

  // Присваиваем умные префиксы папок:
  // всё до первой реальной темы (Общая информация, Курсовой проект и т.д.) -> 00_...
  // первая реальная тема/неделя -> 01_, 02_, ..., 15_ (без дублирования "01_1. ")
  assignSectionLabels(sections);

  return sections;
}

/**
 * Определяет, где начинается первая настоящая тема/неделя, и выставляет folderPrefix + displayNumber.
 * - Всё, что выше первой пронумерованной темы (или секция 0 «Общая информация») -> 00_...
 * - Начиная с первой темы -> 01_, 02_, ..., 15_ строго по порядку.
 */
export function assignSectionLabels(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return sections;

  // Ищем первую секцию, название которой явно начинается с "1." / "1)" / "Тема 1" / "Неделя 1" / "Модуль 1"
  const numberedStartIdx = sections.findIndex((s) =>
    /^(?:(?:тема|неделя|модуль|лекция|раздел|week|topic|module)\s*)?1(?:[\.\)\:\s\-]|$)/i.test(
      (s.sectionName || '').trim()
    )
  );

  // Если явных номеров нет — нулевой считаем секцию 0 («Общая информация»), а темы начинаются с 1-й
  let firstTopicIdx = numberedStartIdx;
  if (firstTopicIdx === -1) {
    firstTopicIdx = sections[0].moodleSectionNum === 0 && sections.length > 1 ? 1 : 0;
  }

  const preCount = firstTopicIdx;
  const topicCount = sections.length - firstTopicIdx;
  const topicPad = topicCount >= 10 ? 2 : 1;

  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    if (i < firstTopicIdx) {
      sec.isIntroSection = true;
      sec.displayNumber = 0;
      sec.folderPrefix = preCount > 1 ? `00_${i + 1}` : '00';
      sec.cleanTitle = sanitizeName(sec.sectionName, 55);
    } else {
      const topicNum = i - firstTopicIdx + 1;
      sec.isIntroSection = false;
      sec.displayNumber = topicNum;
      sec.folderPrefix = String(topicNum).padStart(topicPad, '0');
      // Убираем дублирующийся номер в начале названия (например, "1. Понятие..." -> "Понятие...")
      const stripped = (sec.sectionName || '')
        .trim()
        .replace(new RegExp(`^${topicNum}\\s*[\\.\\)\\:\\-]\\s*`), '');
      sec.cleanTitle = sanitizeName(stripped || sec.sectionName, 55);
    }
  }

  return sections;
}

/**
 * Извлекает ссылки на pluginfile.php из HTML (для /mod/resource, /mod/folder, /mod/assign)
 */
function extractPluginFileLinks(html, origin, mode = 'generic') {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const found = [];
  const seen = new Set();

  let roots = [doc];
  if (mode === 'assign') {
    const introContainers = doc.querySelectorAll(
      '.activity-header .activity-description, #intro, .assignintro, .activity-header .fileuploadsubmission'
    );
    if (introContainers.length > 0) {
      roots = Array.from(introContainers);
    } else {
      // Ищем в основном блоке, исключая таблицу ответа студента
      const main = doc.querySelector('#region-main, [role="main"]');
      if (main) {
        const clone = main.cloneNode(true);
        clone.querySelectorAll('.submissionstatustable, .feedback').forEach((n) => n.remove());
        roots = [clone];
      }
    }
  } else if (mode === 'folder') {
    const folderMain = doc.querySelector('.foldertree, #folder_tree0, #region-main, [role="main"]');
    if (folderMain) roots = [folderMain];
  } else if (mode === 'resource') {
    const resMain = doc.querySelector('.resourceworkaround, .resourcecontent, #region-main, [role="main"]');
    if (resMain) roots = [resMain];
  }

  for (const root of roots) {
    // Обычные ссылки <a> и встроенные <object>/<embed>/<iframe>
    const els = root.querySelectorAll('a[href*="pluginfile.php"], object[data*="pluginfile.php"], iframe[src*="pluginfile.php"]');
    for (const el of els) {
      const rawHref = el.getAttribute('href') || el.getAttribute('data') || el.getAttribute('src');
      if (!rawHref) continue;
      try {
        const u = new URL(rawHref, origin);
        // Пропускаем аватарки пользователей и системные иконки
        if (/\/user\/icon\/|\/theme\/image\.php/i.test(u.pathname)) continue;
        const cleanUrl = `${u.origin}${u.pathname}${u.search}`;
        if (seen.has(cleanUrl)) continue;
        seen.add(cleanUrl);
        found.push({
          url: cleanUrl,
          label: cleanText(el) || '',
        });
      } catch {
        // ignore
      }
    }
  }

  // Также извлекаем краткий текст описания задания (для описание.txt)
  let descriptionText = '';
  if (mode === 'assign') {
    const descEl = doc.querySelector('.activity-header .activity-description, #intro, .assignintro');
    descriptionText = cleanText(descEl);
  }

  return { files: found, descriptionText };
}

function buildSectionReadme({
  courseName,
  section,
  downloadedFiles,
  skippedFiles,
  otherMaterials,
  failedFiles,
}) {
  const lines = [];
  lines.push(`Предмет: ${courseName}`);
  lines.push(
    section.isIntroSection
      ? `Раздел (вводный): ${section.sectionName}`
      : `Тема ${section.displayNumber}: ${section.sectionName}`
  );
  lines.push(`Дата скачивания: ${new Date().toLocaleString('ru-RU')}`);
  lines.push('='.repeat(60));
  lines.push('');

  if (section.sectionSummary) {
    lines.push('ОПИСАНИЕ ТЕМЫ:');
    lines.push(section.sectionSummary);
    lines.push('');
  }

  lines.push(`СКАЧАННЫЕ ФАЙЛЫ (${downloadedFiles.length}):`);
  if (downloadedFiles.length === 0) {
    lines.push('  (В этой теме нет скачанных файлов)');
  } else {
    downloadedFiles.forEach((f, i) => {
      lines.push(`  ${i + 1}. ${f.savedName} (${formatSize(f.sizeBytes)})`);
      if (f.sourceTitle && f.sourceTitle !== f.savedName) {
        lines.push(`     Источник в Moodle: ${f.sourceTitle}`);
      }
    });
  }
  lines.push('');

  if (skippedFiles.length > 0) {
    lines.push(`ПРОПУЩЕННЫЕ БОЛЬШИЕ ФАЙЛЫ (> 50 МБ) (${skippedFiles.length}):`);
    skippedFiles.forEach((f, i) => {
      lines.push(`  ${i + 1}. ${f.filename} (${formatSize(f.sizeBytes)})`);
      lines.push(`     Ссылка: ${f.url}`);
    });
    lines.push('');
  }

  if (otherMaterials.length > 0) {
    lines.push(`ДРУГИЕ МАТЕРИАЛЫ ТЕМЫ (${otherMaterials.length}):`);
    otherMaterials.forEach((m, i) => {
      const typeLabel = MOD_TYPE_NAMES[m.modType] || m.modType;
      lines.push(`  ${i + 1}. [${typeLabel}] ${m.name}`);
      lines.push(`     Ссылка: ${m.url}`);
      if (m.note) {
        lines.push(`     Описание: ${m.note.slice(0, 400)}${m.note.length > 400 ? '...' : ''}`);
      }
    });
    lines.push('');
  }

  if (failedFiles.length > 0) {
    lines.push(`НЕ УДАЛОСЬ СКАЧАТЬ (${failedFiles.length}):`);
    failedFiles.forEach((f, i) => {
      lines.push(`  ${i + 1}. ${f.name} — ${f.error}`);
      lines.push(`     Ссылка: ${f.url}`);
    });
    lines.push('');
  }

  return '\uFEFF' + lines.join('\r\n');
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * Скачивает весь курс (sectionNum === null) или одну конкретную тему (sectionNum !== null)
 * в виде одного ZIP-архива с пронумерованными папками и описание.txt в каждой папке.
 */
export async function downloadCourseArchive({
  origin,
  course,
  moodleSectionNum = null,
  signal,
  onProgress,
}) {
  const report = (text, percent, filesCount = 0) => {
    if (onProgress) onProgress({ text, percent, filesCount });
  };

  report('Загружаем структуру тем курса...', 5, 0);
  const { html: courseHtml } = await fetchHtmlWithSignal(
    `${origin}/course/view.php?id=${course.id}`,
    signal
  );

  const allSections = parseCourseMaterials(courseHtml, origin);
  if (allSections.length === 0) {
    throw new Error('Не удалось найти темы и материалы на странице курса');
  }

  const targetSections =
    moodleSectionNum !== null && moodleSectionNum !== undefined
      ? allSections.filter((s) => s.moodleSectionNum === Number(moodleSectionNum))
      : allSections;

  if (targetSections.length === 0) {
    throw new Error('Выбранная тема не найдена на странице курса');
  }

  const zip = new ZipBuilder();
  let totalDownloadedFiles = 0;
  let totalSkippedFiles = 0;
  const courseTocLines = [];

  courseTocLines.push(`Предмет: ${course.name}`);
  courseTocLines.push(`Ссылка на курс: ${origin}/course/view.php?id=${course.id}`);
  courseTocLines.push(`Дата выгрузки: ${new Date().toLocaleString('ru-RU')}`);
  courseTocLines.push(`Тем в архиве: ${targetSections.length}`);
  courseTocLines.push('='.repeat(60));
  courseTocLines.push('');

  for (let sIdx = 0; sIdx < targetSections.length; sIdx++) {
    const section = targetSections[sIdx];
    const folderName = `${section.folderPrefix}_${section.cleanTitle}`;
    const basePct = 10 + (sIdx / targetSections.length) * 85;

    report(
      `Тема ${sIdx + 1}/${targetSections.length}: ${section.sectionName}`,
      basePct,
      totalDownloadedFiles
    );

    const usedNames = new Set(['описание.txt']);
    const downloadedFiles = [];
    const skippedFiles = [];
    const otherMaterials = [];
    const failedFiles = [];

    for (const act of section.activities) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      if (act.modType === 'resource') {
        report(
          `Тема ${sIdx + 1}/${targetSections.length}: скачиваем «${act.name}»...`,
          basePct,
          totalDownloadedFiles
        );

        let res = await fetchBinaryFile(act.url, act.name, signal);

        // Если ресурс открылся как HTML-обёртка — ищем внутри ссылку на pluginfile.php
        if (res.isHtml && res.html) {
          const { files } = extractPluginFileLinks(res.html, origin, 'resource');
          if (files.length > 0) {
            await delay(180, signal);
            res = await fetchBinaryFile(files[0].url, files[0].label || act.name, signal);
          } else {
            otherMaterials.push(act);
            await delay(180, signal);
            continue;
          }
        }

        if (res.ok) {
          const savedName = makeUniqueFileName(usedNames, res.filename);
          zip.addFile(`${folderName}/${savedName}`, res.bytes);
          downloadedFiles.push({
            savedName,
            sizeBytes: res.sizeBytes,
            sourceTitle: act.name,
          });
          totalDownloadedFiles++;
        } else if (res.skipped) {
          skippedFiles.push(res);
          totalSkippedFiles++;
        } else {
          failedFiles.push({ name: act.name, error: res.error || 'Ошибка', url: act.url });
        }
        await delay(220, signal);
      } else if (act.modType === 'folder') {
        report(
          `Тема ${sIdx + 1}/${targetSections.length}: папка «${act.name}»...`,
          basePct,
          totalDownloadedFiles
        );
        try {
          const { html: folderHtml } = await fetchHtmlWithSignal(act.url, signal);
          const { files } = extractPluginFileLinks(folderHtml, origin, 'folder');
          if (files.length === 0) {
            otherMaterials.push(act);
          } else {
            for (const f of files) {
              const res = await fetchBinaryFile(f.url, f.label || act.name, signal);
              if (res.ok) {
                const savedName = makeUniqueFileName(usedNames, res.filename);
                zip.addFile(`${folderName}/${savedName}`, res.bytes);
                downloadedFiles.push({
                  savedName,
                  sizeBytes: res.sizeBytes,
                  sourceTitle: `${act.name} / ${f.label || res.filename}`,
                });
                totalDownloadedFiles++;
              } else if (res.skipped) {
                skippedFiles.push(res);
                totalSkippedFiles++;
              } else if (!res.isHtml) {
                failedFiles.push({ name: f.label || act.name, error: res.error || 'Ошибка', url: f.url });
              }
              await delay(200, signal);
            }
          }
        } catch (err) {
          if (err.name === 'AbortError' || err instanceof MoodleAuthError) throw err;
          failedFiles.push({ name: act.name, error: err.message || 'Ошибка', url: act.url });
        }
        await delay(200, signal);
      } else if (act.modType === 'assign') {
        report(
          `Тема ${sIdx + 1}/${targetSections.length}: задание «${act.name}»...`,
          basePct,
          totalDownloadedFiles
        );
        try {
          const { html: assignHtml } = await fetchHtmlWithSignal(act.url, signal);
          const { files, descriptionText } = extractPluginFileLinks(assignHtml, origin, 'assign');

          otherMaterials.push({
            ...act,
            note: descriptionText,
          });

          for (const f of files) {
            const res = await fetchBinaryFile(f.url, f.label || act.name, signal);
            if (res.ok) {
              const savedName = makeUniqueFileName(usedNames, res.filename);
              zip.addFile(`${folderName}/${savedName}`, res.bytes);
              downloadedFiles.push({
                savedName,
                sizeBytes: res.sizeBytes,
                sourceTitle: `Задание «${act.name}»`,
              });
              totalDownloadedFiles++;
            } else if (res.skipped) {
              skippedFiles.push(res);
              totalSkippedFiles++;
            }
            await delay(200, signal);
          }
        } catch (err) {
          if (err.name === 'AbortError' || err instanceof MoodleAuthError) throw err;
          otherMaterials.push(act);
        }
        await delay(200, signal);
      } else {
        // Тесты, ссылки, страницы, форумы — добавляем в описание.txt без лишних запросов
        otherMaterials.push(act);
      }
    }

    const readmeText = buildSectionReadme({
      courseName: course.name,
      section,
      downloadedFiles,
      skippedFiles,
      otherMaterials,
      failedFiles,
    });

    zip.addFile(`${folderName}/описание.txt`, readmeText);
    courseTocLines.push(
      `${folderName}/ — файлов: ${downloadedFiles.length}, других материалов: ${otherMaterials.length}`
    );
  }

  // Если качали весь курс целиком — добавим в корень компактное оглавление
  if (moodleSectionNum === null || moodleSectionNum === undefined) {
    courseTocLines.push('');
    courseTocLines.push(`Итого скачано файлов: ${totalDownloadedFiles}`);
    if (totalSkippedFiles > 0) {
      courseTocLines.push(`Пропущено файлов > 50 МБ (ссылки внутри папок): ${totalSkippedFiles}`);
    }
    zip.addFile('00_Оглавление.txt', '\uFEFF' + courseTocLines.join('\r\n'));
  }

  report('Собираем ZIP-архив...', 97, totalDownloadedFiles);
  const blob = zip.buildBlob();

  let zipFilename;
  if (moodleSectionNum !== null && moodleSectionNum !== undefined) {
    const sec = targetSections[0];
    zipFilename = `${sec.folderPrefix}_${sec.cleanTitle}.zip`;
  } else {
    zipFilename = `${sanitizeName(course.name, 65)}.zip`;
  }

  triggerBlobDownload(blob, zipFilename);
  report(`Готово! Скачано файлов: ${totalDownloadedFiles}`, 100, totalDownloadedFiles);

  return {
    zipFilename,
    sectionsCount: targetSections.length,
    filesCount: totalDownloadedFiles,
    skippedCount: totalSkippedFiles,
  };
}
