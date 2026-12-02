/**
 * adapters/yandex.js — Яндекс.Архив (ya.ru/archive, yandex.ru/archive).
 *
 * Способ скачивания взят из проекта ВебАрхивист (komarov-mk/webarchivist):
 *  1. nodeId скана берётся из миниатюр просмотрщика (/archive/api/image?id=<nodeId>&page=<N>),
 *     из запросов, перехваченных фоновым скриптом (webRequest), либо из данных Next.js;
 *  2. оригинал запрашивается через официальный image-grant API
 *     (POST /archive/api/image-grant -> {url, token} -> GET url + X-Archive-Image-Token);
 *     запрос выполняет фоновый скрипт, зум изображения для этого не нужен;
 *  3. запасной путь — перехваченный URL type=original (при необходимости
 *     запускается авто-зум просмотрщика).
 *
 * Страницы документа переключаются в ТЕКУЩЕЙ вкладке без перезагрузки
 * (SPA-пагинатор), поэтому сессия и состояние расширения не прерываются.
 */
(function () {
  'use strict';
  const C = globalThis.RADCommon;
  const LABEL = 'Яндекс Архив';
  const NODE_WAIT_MS = 20000;

  const host = () => location.hostname;
  const matches = () =>
    /(^|\.)(ya\.ru|yandex\.ru)$/i.test(host()) && /^\/archive(\/|$)/i.test(location.pathname);

  // ── Идентификаторы документа и страницы ───────────────────────────────────────

  function readNextData() {
    const el = document.querySelector('#__NEXT_DATA__');
    if (!el) return null;
    try { return JSON.parse(el.textContent); } catch { return null; }
  }

  function getNextDocId() {
    const data = readNextData();
    if (!data) return null;
    let found = null;
    const walk = obj => {
      if (found || !obj || typeof obj !== 'object') return;
      if (typeof obj.docId === 'string') { found = obj.docId; return; }
      Object.values(obj).forEach(walk);
    };
    walk(data.props);
    return found;
  }

  function getDocId() {
    const m = location.pathname.match(/\/archive\/catalog\/([^/?#]+)/i);
    if (m) return m[1];
    return getNextDocId() || ('ya_' + Date.now());
  }

  function getBaseUrl() {
    const clean = location.href.replace(/[?#].*$/, '').replace(/\/$/, '');
    return /\/\d+$/.test(clean) ? clean.replace(/\/\d+$/, '') : clean;
  }

  function getCurrentPage() {
    const m = location.pathname.match(/\/(\d+)\/?$/);
    if (m) return parseInt(m[1], 10);
    return getDomViewerCurrentPage();
  }

  // nodeId сканов из миниатюр: /archive/api/image?id=<nodeId>&type=thumb&page=<номер>
  function getPageNodeIds() {
    const urls = new Set();
    document.querySelectorAll('img[src*="/archive/api/image"]').forEach(img => img.src && urls.add(img.src));
    document.querySelectorAll('source[srcset*="/archive/api/image"]').forEach(s => {
      (s.srcset || '').split(',').forEach(part => {
        const u = part.trim().split(/\s+/)[0];
        if (u) urls.add(u);
      });
    });
    const result = {};
    urls.forEach(raw => {
      try {
        const u = new URL(raw, location.origin);
        const id = u.searchParams.get('id');
        const page = u.searchParams.get('page');
        if (id && page && /^\d+$/.test(page)) result[page] = id;
      } catch { /* пропускаем */ }
    });
    return result;
  }

  // Число страниц: пагинация -> Next.js -> миниатюры -> ссылки каталога
  function getTotalPagesFromNextData() {
    const data = readNextData();
    if (!data) return null;
    const countKey = /^(pagesCount|totalPages|partsCount|scansCount|pagesTotal|scansTotal)$/i;
    const arrayKey = /^(pages|parts|scans|thumbs|files|nodes|leaves)$/i;
    let found = null;
    const walk = (obj, key) => {
      if (found || !obj || typeof obj !== 'object') return;
      if (Array.isArray(obj)) {
        if (key && arrayKey.test(key) && obj.length > 0) { found = obj.length; return; }
        obj.forEach(item => walk(item, key));
        return;
      }
      for (const [k, v] of Object.entries(obj)) {
        if (found) return;
        if (typeof v === 'number' && countKey.test(k) && v > 0) { found = v; return; }
        walk(v, k);
      }
    };
    walk(data.props, '');
    return found;
  }

  function getTotalPages() {
    const pag = document.querySelector('div[class*="ShortPagination"]');
    if (pag) {
      const parts = pag.textContent.split('/');
      if (parts.length > 1) {
        const n = parseInt(parts[1].trim(), 10);
        if (n > 0) return n;
      }
    }
    for (const node of document.querySelectorAll('[class*="Pagination"]')) {
      const m = (node.textContent || '').replace(/\s+/g, ' ').match(/(\d{1,5})\s*\/\s*(\d{1,5})/);
      if (m && parseInt(m[2], 10) > 0) return parseInt(m[2], 10);
    }

    const fromNext = getTotalPagesFromNextData();
    if (fromNext) return fromNext;

    const thumbs = Object.keys(getPageNodeIds()).reduce((mx, p) => Math.max(mx, parseInt(p, 10) || 0), 0);
    if (thumbs > 0) return thumbs;

    let maxLink = 0;
    document.querySelectorAll('a[href*="/archive/catalog/"]').forEach(a => {
      const tail = (a.getAttribute('href') || '').split('/').pop().split('?')[0];
      const n = parseInt(tail, 10);
      if (!isNaN(n) && n > maxLink) maxLink = n;
    });
    return maxLink > 0 ? maxLink : null;
  }

  // ── Авто-зум (запасной путь: заставляет просмотрщик запросить type=original) ───

  function triggerZoom() {
    const btn =
      document.querySelector('button[class*="ZoomControls_buttonPlus"]') ||
      document.querySelector('button[class*="zoom-in"]') ||
      document.querySelector('button[aria-label*="Приблизить"]') ||
      document.querySelector('button[title*="Приблизить"]') ||
      Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '+');
    if (!btn) return false;
    btn.click();
    setTimeout(() => btn.click(), 150);
    setTimeout(() => btn.click(), 300);
    return true;
  }

  // ── Получение nodeId страницы ────────────────────────────────────────────────

  // Последний шанс без навигации: SSR-разметка страницы документа содержит миниатюры
  // с явным указанием номера страницы — берём только точное совпадение page=N.
  async function nodeIdFromPageHtml(page) {
    try {
      const resp = await fetch(`${getBaseUrl()}/${page}`, { credentials: 'include' });
      if (!resp.ok) return null;
      const html = (await resp.text()).replace(/&amp;/g, '&');
      const re = /\/archive\/api\/image\?([^"'\s<>]+)/g;
      let m;
      while ((m = re.exec(html))) {
        const q = new URLSearchParams(m[1]);
        if (q.get('page') === String(page) && q.get('id')) return q.get('id');
      }
    } catch { /* нет доступа */ }
    return null;
  }

  async function resolveSource(page, nodeIds, timeoutMs = NODE_WAIT_MS) {
    const startedAt = Date.now();
    let nodeId = nodeIds[String(page)] || null;
    let originalUrl = null;
    let zoomTried = false;

    while (Date.now() - startedAt < timeoutMs) {
      if (isStopped) throw new Error('stopped');

      Object.assign(nodeIds, getPageNodeIds());
      nodeId = nodeId || nodeIds[String(page)] || null;

      const cap = await C.bg({ type: 'YA_CAPTURE_GET', page });
      if (cap?.ok) {
        nodeId = nodeId || cap.nodeId || null;
        originalUrl = originalUrl || cap.originalUrl || null;
      }
      if (nodeId) break;

      const elapsed = Date.now() - startedAt;
      if (!zoomTried && elapsed > 5000) { zoomTried = true; triggerZoom(); }
      if (originalUrl && elapsed > 8000) break;
      await sleep(400);
    }

    if (!nodeId && !originalUrl) nodeId = await nodeIdFromPageHtml(page);
    if (!nodeId && !originalUrl && getCurrentPage() === page) nodeId = getNextDocId();
    return { nodeId, originalUrl };
  }

  async function goToPage(page) {
    if (getCurrentPage() === page) return;
    await C.bg({ type: 'YA_CAPTURE_CLEAR' });
    if (!navigateDomViewerToPage(page)) throw new Error('пагинатор просмотрщика не найден');
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      if (isStopped) throw new Error('stopped');
      if (getCurrentPage() === page) break;
      await sleep(250);
    }
    if (getCurrentPage() !== page) throw new Error('не удалось перейти на страницу');
    await sleep(600);
  }

  async function fetchOriginal(source) {
    const res = await C.bg({ type: 'YA_FETCH_ORIGINAL', nodeId: source.nodeId, originalUrl: source.originalUrl });
    if (!res?.ok) throw new Error(res?.error || 'оригинал не получен');
    return { dataUrl: res.dataUrl, mime: res.contentType, ext: 'jpg' };
  }

  // Одна страница документа: переход -> nodeId -> оригинал через image-grant
  function makePageFetcher() {
    const nodeIds = Object.assign({}, getPageNodeIds());
    return async (page, ctx) => {
      ctx?.status?.(`переход к стр. ${page}…`);
      await goToPage(page);
      ctx?.status?.(`поиск скана стр. ${page}…`);
      const source = await resolveSource(page, nodeIds);
      if (!source.nodeId && !source.originalUrl) throw new Error('не найден идентификатор скана');
      ctx?.status?.(`загрузка оригинала стр. ${page}…`);
      return fetchOriginal(source);
    };
  }

  function docParams(from, to) {
    const total = getTotalPages();
    return { total, docId: getDocId(), title: getTitleFromPage() || 'ya_archive', from, to };
  }

  // ── Регистрация адаптера ──────────────────────────────────────────────────────

  C.register({
    type: 'yandex',
    matches,
    info: () => ({ unitId: getDocId() }),
    currentPage: getCurrentPage,

    async downloadAll(from, to) {
      const p = docParams(from, to);
      if (!p.total) { sendDone(`${LABEL}: не удалось определить число страниц. Откройте документ и повторите.`); return; }
      await C.runDownload({ label: LABEL, slug: 'ya', ...p, minDelay: 400, fetchPage: makePageFetcher() });
    },

    async generatePDF(from, to) {
      const p = docParams(from, to);
      if (!p.total) { sendDone(`PDF: не удалось определить число страниц (${LABEL}). Откройте документ и повторите.`); return; }
      await C.runPDF({ label: 'Яндекс', slug: 'ya', ...p, minDelay: 400, fetchPage: makePageFetcher() });
    },

    async downloadCurrent(info, cfg) {
      const page = getCurrentPage();
      sendStatus(`${LABEL}: поиск скана стр. ${page}…`);
      const source = await resolveSource(page, getPageNodeIds(), 12000);
      if (!source.nodeId && !source.originalUrl) {
        sendStatus(`${LABEL}: скан не найден. Дождитесь загрузки страницы и повторите.`);
        return;
      }
      try {
        const res = await fetchOriginal(source);
        await C.saveSingle({ slug: 'ya', docId: info.unitId, title: getTitleFromPage(), page, res, cfg });
        sendStatus(`${LABEL}: скачана стр. ${page} (оригинал)`);
      } catch (e) {
        sendStatus(`${LABEL}: ошибка — ${e.message}`);
      }
    },

    getPreview() {
      const img = document.querySelector('img[src*="/archive/api/image"]');
      return img?.src || null;
    }
  });
})();
