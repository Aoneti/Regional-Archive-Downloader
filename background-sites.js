/**
 * background-sites.js — фоновая логика отдельных сервисов (Яндекс.Архив,
 * Госкаталог, Президентская библиотека). Подключается из background.js
 * через importScripts().
 *
 * Основано на наработках проекта ВебАрхивист (komarov-mk/webarchivist):
 *  - Яндекс.Архив: оригинал скана через image-grant API
 *    (POST /archive/api/image-grant -> {url, token} -> GET url + X-Archive-Image-Token),
 *    перехват nodeId сканов и токена из запросов просмотрщика как запасной путь;
 *  - Президентская библиотека / Госкаталог: загрузка тайлов и изображений
 *    из фонового воркера (credentialed-запросы к самим сайтам).
 *
 * Все сетевые запросы выполняются ТОЛЬКО к хостам поддерживаемых сервисов.
 */

// ── Яндекс.Архив: перехват запросов просмотрщика ──────────────────────────────

const YA_API_PATTERNS = ['*://ya.ru/archive/api/image*', '*://yandex.ru/archive/api/image*'];
const YA_HOST_RE = /^(ya\.ru|yandex\.ru)$/;

const yaCapturedNodeIds = new Map(); // "tabId-page" | "tabId-last" -> nodeId
const yaCapturedOriginals = new Map(); // "tabId-page" | "tabId-last" -> URL c type=original
let yaImageToken = ''; // последний перехваченный x-archive-image-token

function yaClearTab(tabId) {
  for (const map of [yaCapturedNodeIds, yaCapturedOriginals]) {
    for (const key of Array.from(map.keys())) {
      if (key.startsWith(`${tabId}-`)) map.delete(key);
    }
  }
}

chrome.tabs.onRemoved.addListener(yaClearTab);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const header = details.requestHeaders?.find(h => h.name.toLowerCase() === 'x-archive-image-token');
    if (header?.value) yaImageToken = header.value;
  },
  { urls: YA_API_PATTERNS },
  ['requestHeaders']
);

chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (details.tabId < 0) return;
    let u;
    try { u = new URL(details.url); } catch { return; }
    const explicitPage = u.searchParams.get('page');
    const page = explicitPage || 'last';
    const nodeId = u.searchParams.get('id');
    if (nodeId) {
      yaCapturedNodeIds.set(`${details.tabId}-${page}`, nodeId);
      // «last» обновляем только запросами БЕЗ номера страницы (зум/оригинал текущей страницы):
      // миниатюры соседних листов с явным page= не должны подменять nodeId текущего
      if (!explicitPage || u.searchParams.get('type') === 'original') {
        yaCapturedNodeIds.set(`${details.tabId}-last`, nodeId);
      }
    }
    if (u.searchParams.get('type') === 'original') {
      yaCapturedOriginals.set(`${details.tabId}-${page}`, details.url);
      yaCapturedOriginals.set(`${details.tabId}-last`, details.url);
    }
  },
  { urls: YA_API_PATTERNS }
);

// ── Утилиты ───────────────────────────────────────────────────────────────────

function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function bufferToDataUrl(buffer, contentType) {
  return `data:${contentType || 'application/octet-stream'};base64,${bytesToBase64(new Uint8Array(buffer))}`;
}

function isAllowedSiteHost(hostname) {
  return YA_HOST_RE.test(hostname) ||
    /(^|\.)goskatalog\.ru$/.test(hostname) ||
    /(^|\.)shm\.ru$/.test(hostname) ||
    /(^|\.)prlib\.ru$/.test(hostname);
}

function parseAllowedUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('Некорректный URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Неподдерживаемый протокол');
  if (!isAllowedSiteHost(u.hostname)) throw new Error('Хост не входит в список поддерживаемых сервисов');
  return u;
}

// URL выдачи оригинала может вести на CDN Яндекса — разрешаем только HTTPS и домены семейства Яндекса
function assertYandexFamilyUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('image-grant: некорректный URL скана'); }
  if (u.protocol !== 'https:' ||
      !/(^|\.)(yandex\.ru|ya\.ru|yandex\.net|yandexcloud\.net|yastatic\.net)$/.test(u.hostname)) {
    throw new Error('image-grant: недопустимый адрес скана');
  }
}

// ── Яндекс.Архив: оригинал через image-grant ──────────────────────────────────

async function yaFetchOriginalByGrant(nodeId, refererUrl) {
  let origin = 'https://yandex.ru';
  try { if (refererUrl) origin = new URL(refererUrl).origin; } catch { /* оставляем yandex.ru */ }
  const referrer = refererUrl || 'https://yandex.ru/archive/';

  const grantResp = await fetch(`${origin}/archive/api/image-grant`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    referrer,
    body: JSON.stringify({ nodeId, type: 'original' })
  });
  if (!grantResp.ok) throw new Error(`image-grant: HTTP ${grantResp.status}`);

  const grant = await grantResp.json();
  if (!grant?.url || !grant?.token) throw new Error('image-grant: некорректный ответ сервера');
  assertYandexFamilyUrl(grant.url);

  const imgResp = await fetch(grant.url, {
    headers: { 'X-Archive-Image-Token': grant.token },
    credentials: 'include',
    referrer
  });
  const contentType = imgResp.headers.get('content-type') || 'image/jpeg';
  if (!imgResp.ok || /json|text|html/i.test(contentType)) {
    throw new Error(`скан: HTTP ${imgResp.status}`);
  }
  return { buffer: await imgResp.arrayBuffer(), contentType };
}

// Запасной путь: перехваченный URL type=original + токен из заголовков просмотрщика
async function yaFetchOriginalByUrl(originalUrl, refererUrl) {
  parseAllowedUrl(originalUrl);
  const headers = { 'x-requested-with': 'XMLHttpRequest' };
  if (yaImageToken) headers['x-archive-image-token'] = yaImageToken;
  const resp = await fetch(originalUrl, {
    headers,
    credentials: 'include',
    referrer: refererUrl || 'https://yandex.ru/archive/'
  });
  const contentType = resp.headers.get('content-type') || 'image/jpeg';
  if (!resp.ok) throw new Error(`скан: HTTP ${resp.status}`);
  if (/json|text|html/i.test(contentType)) throw new Error('сервер вернул ошибку вместо изображения');
  const buffer = await resp.arrayBuffer();
  if (!buffer.byteLength) throw new Error('пустое изображение');
  return { buffer, contentType };
}

async function yaFetchOriginal({ nodeId, originalUrl, referer }) {
  let lastError = null;
  if (nodeId) {
    try { return await yaFetchOriginalByGrant(nodeId, referer); }
    catch (e) { lastError = e; }
  }
  if (originalUrl) {
    try { return await yaFetchOriginalByUrl(originalUrl, referer); }
    catch (e) { lastError = e; }
  }
  throw lastError || new Error('нет nodeId и URL оригинала');
}

// ── Универсальная загрузка для Госкаталога и Президентской библиотеки ─────────

async function siteFetch(url, { credentials = 'include', as = 'dataUrl' } = {}) {
  const safe = parseAllowedUrl(url);
  const resp = await fetch(safe.href, { credentials });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const contentType = resp.headers.get('content-type') || '';
  if (as === 'json') return { json: await resp.json() };
  const buffer = await resp.arrayBuffer();
  if (!buffer.byteLength) throw new Error('пустой ответ');
  return { dataUrl: bufferToDataUrl(buffer, contentType.split(';')[0] || 'image/jpeg'), contentType };
}

// ── Роутер сообщений ──────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;
  const tabId = sender?.tab?.id;

  switch (msg.type) {
    case 'YA_CAPTURE_CLEAR':
      if (tabId != null) yaClearTab(tabId);
      sendResponse({ ok: true });
      return;

    case 'YA_CAPTURE_GET': {
      const page = msg.page != null ? String(msg.page) : null;
      const pick = (map) => (page && map.get(`${tabId}-${page}`)) || map.get(`${tabId}-last`) || null;
      sendResponse({
        ok: true,
        nodeId: tabId != null ? pick(yaCapturedNodeIds) : null,
        originalUrl: tabId != null ? pick(yaCapturedOriginals) : null
      });
      return;
    }

    case 'YA_FETCH_ORIGINAL':
      yaFetchOriginal({ nodeId: msg.nodeId, originalUrl: msg.originalUrl, referer: sender?.tab?.url })
        .then(({ buffer, contentType }) =>
          sendResponse({ ok: true, dataUrl: bufferToDataUrl(buffer, contentType), contentType }))
        .catch(e => sendResponse({ ok: false, error: e.message }));
      return true;

    case 'SITE_FETCH':
      siteFetch(msg.url, { credentials: msg.credentials || 'include', as: msg.as || 'dataUrl' })
        .then(res => sendResponse({ ok: true, ...res }))
        .catch(e => sendResponse({ ok: false, error: e.message }));
      return true;
  }
});
