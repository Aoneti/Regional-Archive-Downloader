/**
 * adapters/prlib.js — Президентская библиотека (prlib.ru/item/…).
 *
 * Наработки из проекта ВебАрхивист (komarov-mk/webarchivist): данные документа берутся из
 * Drupal.settings.diva (objectData JSON), страница собирается из JTL-тайлов
 * IIP-сервера content.prlib.ru (размер тайла 256 px) в единый JPEG через canvas.
 * Тайлы загружает фоновый скрипт (SITE_FETCH).
 */
(function () {
  'use strict';
  const C = globalThis.RADCommon;
  const LABEL = 'Президентская библиотека';
  const TILE_SIZE = 256;
  const TILE_CONCURRENCY = 6;
  const IIP = 'https://content.prlib.ru/fcgi-bin/iipsrv.fcgi';
  let cachedDoc = null;

  const matches = () => /(^|\.)prlib\.ru$/i.test(location.hostname) && /^\/item\//i.test(location.pathname);

  function getItemId() {
    const m = location.pathname.match(/\/item\/([^/?#]+)/i);
    return m ? m[1] : 'prlib_item';
  }

  // ── Данные документа ─────────────────────────────────────────────────────────

  function extractDocumentInfo() {
    let settingsText = null;
    for (const s of document.querySelectorAll('script')) {
      const t = s.textContent || '';
      if (t.includes('Drupal.settings') && t.includes('diva')) { settingsText = t; break; }
    }
    if (!settingsText) return null;
    const m = settingsText.match(/jQuery\.extend\(Drupal\.settings,\s*(\{[\s\S]*?\})\);/);
    if (!m) return null;
    let settings;
    try { settings = JSON.parse(m[1]); } catch { return null; }
    const diva = settings.diva;
    const instance = diva && (diva['1'] || diva[1]);
    const objectDataUrl = instance?.options?.objectData || null;
    if (!objectDataUrl) return null;
    const fg = objectDataUrl.match(/\/public\/[^/]+\/(\d+)\/[^/]+\.json$/);
    return { objectDataUrl, fileGroup: fg ? fg[1] : null };
  }

  function waitForDocumentInfo(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const now = extractDocumentInfo();
      if (now) { resolve(now); return; }
      const observer = new MutationObserver(() => {
        const info = extractDocumentInfo();
        if (info) { observer.disconnect(); clearTimeout(tid); resolve(info); }
      });
      observer.observe(document, { childList: true, subtree: true });
      const tid = setTimeout(() => {
        observer.disconnect();
        reject(new Error('данные просмотрщика (diva) не найдены на странице'));
      }, timeoutMs);
    });
  }

  async function loadDocument(force = false) {
    if (cachedDoc && !force) return cachedDoc;
    const info = await waitForDocumentInfo();
    let data;
    try {
      const resp = await fetch(info.objectDataUrl, { cache: 'no-cache' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      data = await resp.json();
    } catch {
      data = await C.siteFetchJson(info.objectDataUrl);
    }
    const pgs = Array.isArray(data.pgs) ? data.pgs : [];
    const files = pgs.map(pg => pg.f);
    if (!files.length) throw new Error('в документе нет страниц');
    if (!info.fileGroup) throw new Error('не удалось определить группу файлов документа');
    cachedDoc = { itemTitle: data.item_title || getTitleFromPage() || getItemId(), files, fileGroup: info.fileGroup };
    return cachedDoc;
  }

  // ── Сборка страницы из тайлов ───────────────────────────────────────────────

  const tileBase = (doc, name) => `${IIP}?FIF=/var/data/scans/public/${doc.itemTitle}/${doc.fileGroup}/${name}&JTL=`;

  async function fetchTile(url) {
    const r = await C.siteFetchBytes(url, { credentials: 'omit' });
    if (!/^image\//i.test(r.contentType || 'image/')) throw new Error('тайл не является изображением');
    return r.dataUrl;
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('ошибка декодирования тайла'));
      img.src = src;
    });
  }

  async function findMaxLevel(doc, name) {
    const base = tileBase(doc, name);
    for (let level = 10; level >= 0; level--) {
      try { await fetchTile(`${base}${level},0`); return level; } catch { /* уровень недоступен */ }
    }
    throw new Error(`не найден JTL-уровень для ${name}`);
  }

  async function assemblePage(doc, name, ctx) {
    ctx?.status?.('размеры страницы…');
    const info = await C.siteFetchJson(
      `${IIP}?IIIF=/var/data/scans/public/${doc.itemTitle}/${doc.fileGroup}/${name}/info.json`);
    const { width, height } = info || {};
    if (!width || !height) throw new Error(`некорректные размеры страницы ${name}`);

    ctx?.status?.('уровень тайлов…');
    const level = await findMaxLevel(doc, name);
    const base = `${tileBase(doc, name)}${level},`;
    const cols = Math.ceil(width / TILE_SIZE);
    const rows = Math.ceil(height / TILE_SIZE);
    const count = cols * rows;

    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx2d = canvas.getContext('2d');

    const first = await loadImage(await fetchTile(base + '0'));
    const tw = first.width, th = first.height;
    ctx2d.drawImage(first, 0, 0);

    let next = 1, loaded = 1, failed = 0;
    const worker = async () => {
      while (next < count) {
        if (isStopped) throw new Error('stopped');
        const idx = next++;
        try {
          const img = await loadImage(await fetchTile(base + idx));
          ctx2d.drawImage(img, (idx % cols) * tw, Math.floor(idx / cols) * th);
        } catch { failed++; }
        loaded++;
        if (loaded % 20 === 0) ctx?.status?.(`тайлы ${loaded}/${count}…`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(TILE_CONCURRENCY, Math.max(1, count - 1)) }, worker));
    if (failed > count * 0.1) throw new Error(`не загружено тайлов: ${failed} из ${count}`);

    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
    if (!blob) throw new Error('не удалось создать JPEG');
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/jpeg', ext: 'jpg' };
  }

  function makePageFetcher(doc) {
    return async (page, ctx) => {
      const name = doc.files[page - 1];
      if (!name) throw new Error('страница отсутствует в документе');
      return assemblePage(doc, name, ctx);
    };
  }

  function getCurrentPage() {
    for (const sel of ['#diva-1-current-page', '[id$="-current-page"]', '.diva-current-page']) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const n = parseInt(el.value ?? el.textContent, 10);
      if (n > 0) return n;
    }
    return 1;
  }

  async function params(from, to) {
    const doc = await loadDocument(true);
    return { doc, total: doc.files.length, docId: getItemId(), title: doc.itemTitle, from, to };
  }

  C.register({
    type: 'prlib',
    matches,
    info: () => ({ unitId: getItemId() }),
    currentPage: getCurrentPage,

    async downloadAll(from, to) {
      let p;
      try { p = await params(from, to); } catch (e) { sendDone(`Ошибка: ${LABEL} — ${e.message}`); return; }
      await C.runDownload({ label: 'Президентская библиотека', slug: 'prlib', ...p, minDelay: 200,
        fetchPage: makePageFetcher(p.doc) });
    },

    async generatePDF(from, to) {
      let p;
      try { p = await params(from, to); } catch (e) { sendDone(`PDF: ошибка — ${LABEL}: ${e.message}`); return; }
      await C.runPDF({ label: 'Президентская библиотека', slug: 'prlib', ...p, minDelay: 200,
        fetchPage: makePageFetcher(p.doc) });
    },

    async downloadCurrent(info, cfg) {
      const doc = await loadDocument();
      const page = Math.min(getCurrentPage(), doc.files.length);
      sendStatus(`${LABEL}: сборка стр. ${page}…`);
      const res = await makePageFetcher(doc)(page, { status: t => sendStatus(`${LABEL}: ${t}`) });
      await C.saveSingle({ slug: 'prlib', docId: info.unitId, title: doc.itemTitle, page, res, cfg });
      sendStatus(`${LABEL}: скачана стр. ${page}`);
    },

    getPreview: () => null
  });
})();
