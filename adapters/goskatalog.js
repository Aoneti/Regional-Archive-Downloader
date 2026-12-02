/**
 * adapters/goskatalog.js — Госкаталог.рф (goskatalog.ru/portal) и catalog.shm.ru.
 *
 * Логика извлечения изображений лота взята из проекта ВебАрхивист
 * (komarov-mk/webarchivist): ищутся оригиналы
 * /muzfo-imaginator/rest/images/original/…, дубликаты отсеиваются по originalName.
 * «Страницы» документа — это изображения лота.
 */
(function () {
  'use strict';
  const C = globalThis.RADCommon;
  const LABEL = 'Госкаталог';
  let cachedUrls = null;

  const matches = () =>
    (/(^|\.)goskatalog\.ru$/i.test(location.hostname) && /^\/portal/i.test(location.pathname)) ||
    /(^|\.)catalog\.shm\.ru$/i.test(location.hostname);

  function getLotId() {
    try {
      const hash = location.hash || '';
      const q = new URLSearchParams(hash.split('?')[1] || '');
      const id = q.get('id');
      if (id) return id;
    } catch { /* ниже */ }
    return new URLSearchParams(location.search).get('id') || (location.hostname.replace(/\W+/g, '_') + '_lot');
  }

  function waitForElements(selector, timeout = 5000) {
    return new Promise(resolve => {
      const now = document.querySelectorAll(selector);
      if (now.length) { resolve(now); return; }
      const observer = new MutationObserver(() => {
        const found = document.querySelectorAll(selector);
        if (found.length) { observer.disconnect(); resolve(found); }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => { observer.disconnect(); resolve([]); }, timeout);
    });
  }

  async function extractImageUrls() {
    const selectors = [
      'img[ng-src*="/muzfo-imaginator/rest/images/"]',
      'tr td[ng-repeat="image in collectionItem.images"] img[ng-src*="/muzfo-imaginator/rest/images/original/"]',
      'img[src*="/muzfo-imaginator/rest/images/"]',
      '.collection-item img, .lot-details img, [id*="collection"] img'
    ];
    let elements = [];
    for (const sel of selectors) {
      elements = await waitForElements(sel);
      if (elements.length) break;
    }
    if (!elements.length) throw new Error('не удалось найти изображения лота на странице');

    const seen = new Set();
    const urls = [];
    Array.from(elements).forEach(el => {
      let url = el.getAttribute('ng-src') || el.getAttribute('src');
      if (!url) return;
      if (!/^https?:/i.test(url)) url = 'https://goskatalog.ru' + (url.startsWith('/') ? '' : '/') + url;
      if (!url.includes('/muzfo-imaginator/rest/images/')) return;
      let key = url;
      try { key = new URL(url).searchParams.get('originalName') || url; } catch { /* оставляем url */ }
      if (seen.has(key)) return;
      seen.add(key);
      urls.push(url);
    });
    if (!urls.length) throw new Error('не найдено корректных адресов изображений');
    return urls;
  }

  async function getImages(force = false) {
    if (force || !cachedUrls) cachedUrls = await extractImageUrls();
    return cachedUrls;
  }

  function extOfUrl(url) {
    try {
      const name = new URL(url).searchParams.get('originalName') || '';
      const m = /\.(jpe?g|png|gif|webp|tiff?|bmp)$/i.exec(name);
      if (m) return m[1].toLowerCase().replace('jpeg', 'jpg').replace('tiff', 'tif');
    } catch { /* ниже */ }
    return null;
  }

  function makePageFetcher(images) {
    return async (page, ctx) => {
      const url = images[page - 1];
      if (!url) throw new Error('изображение не найдено');
      if (!ctx?.zip && !ctx?.pdf) return { url, ext: extOfUrl(url) || 'jpg' };
      const r = await C.siteFetchBytes(url, { credentials: 'include' });
      return { bytes: r.bytes, mime: r.contentType, ext: C.sniffExt(r.bytes, r.contentType, url) };
    };
  }

  async function params(from, to) {
    const images = await getImages(true);
    return { images, total: images.length, docId: getLotId(), title: getTitleFromPage() || getLotId(), from, to };
  }

  C.register({
    type: 'goskatalog',
    matches,
    info: () => ({ unitId: getLotId() }),
    currentPage: () => 1,

    async downloadAll(from, to) {
      let p;
      try { p = await params(from, to); } catch (e) { sendDone(`Ошибка: ${LABEL} — ${e.message}`); return; }
      await C.runDownload({ label: LABEL, slug: 'gk', ...p, minDelay: 200, fetchPage: makePageFetcher(p.images) });
    },

    async generatePDF(from, to) {
      let p;
      try { p = await params(from, to); } catch (e) { sendDone(`PDF: ошибка — ${LABEL}: ${e.message}`); return; }
      await C.runPDF({ label: LABEL, slug: 'gk', ...p, minDelay: 200, fetchPage: makePageFetcher(p.images) });
    },

    async downloadCurrent(info, cfg) {
      const images = await getImages(true);
      const res = await makePageFetcher(images)(1, {});
      await C.saveSingle({ slug: 'gk', docId: info.unitId, title: getTitleFromPage() || info.unitId, page: 1, res, cfg });
      sendStatus(`${LABEL}: скачано первое изображение лота (всего ${images.length})`);
    },

    getPreview() {
      const img = document.querySelector('img[ng-src*="/muzfo-imaginator/rest/images/"], img[src*="/muzfo-imaginator/rest/images/"]');
      return img ? (img.currentSrc || img.src || null) : null;
    }
  });
})();
