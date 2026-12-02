/**
 * adapters/common.js — общие инструменты адаптеров отдельных сервисов
 * (Яндекс.Архив, Госкаталог, Президентская библиотека).
 *
 * Загружается ДО content-script.js; обращения к его глобальным переменным
 * (isRunning, throttle, sendStatus, …) происходят только во время работы,
 * когда они уже определены.
 *
 * Содержит два «ранера» — скачивание страниц файлами / одним ZIP
 * и сборку PDF, — чтобы адаптеры описывали только получение одной страницы.
 */
(function (g) {
  'use strict';

  // ── Связь с фоновым скриптом ─────────────────────────────────────────────────

  function bg(msg) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, res => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve(res);
        });
      } catch (e) { reject(e); }
    });
  }

  // ── Байты / data-URL ─────────────────────────────────────────────────────────

  function dataUrlToBytes(dataUrl) {
    const i = dataUrl.indexOf('base64,');
    if (i < 0) throw new Error('Неверный data-URL');
    const bin = atob(dataUrl.slice(i + 7));
    const bytes = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
    return bytes;
  }

  function bytesToDataUrl(bytes, mime) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(new Blob([bytes], { type: mime || 'application/octet-stream' }));
    });
  }

  function isJpeg(bytes) {
    return !!bytes && bytes.length > 3 && bytes[0] === 0xFF && bytes[1] === 0xD8;
  }

  function sniffExt(bytes, contentType, url) {
    if (isJpeg(bytes)) return 'jpg';
    if (bytes && bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'png';
    if (bytes && bytes.length > 4 && bytes[0] === 0x47 && bytes[1] === 0x49) return 'gif';
    if (bytes && bytes.length > 12 && bytes[8] === 0x57 && bytes[9] === 0x45) return 'webp';
    if (bytes && bytes.length > 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49) || (bytes[0] === 0x4D && bytes[1] === 0x4D))) return 'tif';
    const m = /image\/(jpeg|jpg|png|gif|webp|tiff|bmp)/i.exec(contentType || '');
    if (m) return m[1].toLowerCase().replace('jpeg', 'jpg').replace('tiff', 'tif');
    const um = /\.(jpe?g|png|gif|webp|tiff?|bmp)(?:[?#]|$)/i.exec(url || '');
    if (um) return um[1].toLowerCase().replace('jpeg', 'jpg').replace('tiff', 'tif');
    return 'jpg';
  }

  // PDF-воркер принимает только JPEG: прочие форматы перекодируем через canvas
  async function toJpegBytes(bytes, mime) {
    if (isJpeg(bytes)) return bytes;
    const bmp = await createImageBitmap(new Blob([bytes], { type: mime || 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width; canvas.height = bmp.height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
    if (!blob) throw new Error('не удалось перекодировать изображение в JPEG');
    return new Uint8Array(await blob.arrayBuffer());
  }

  // ── Запросы к сайту через фоновый воркер ──────────────────────────────────────

  async function siteFetchBytes(url, { credentials = 'include' } = {}) {
    const res = await bg({ type: 'SITE_FETCH', url, credentials });
    if (!res || !res.ok) throw new Error(res?.error || 'нет ответа от фонового скрипта');
    const contentType = (res.contentType || '').split(';')[0];
    return { bytes: dataUrlToBytes(res.dataUrl), dataUrl: res.dataUrl, contentType };
  }

  async function siteFetchJson(url, { credentials = 'omit' } = {}) {
    const res = await bg({ type: 'SITE_FETCH', url, credentials, as: 'json' });
    if (!res || !res.ok) throw new Error(res?.error || 'нет ответа от фонового скрипта');
    return res.json;
  }

  // ── Сохранение Blob через <a download> ────────────────────────────────────────

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.style.display = 'none';
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 60_000);
  }

  // ── Ранер: файлы / ZIP ─────────────────────────────────────────────────────────
  //
  // o = {
  //   label, slug, docId, title, total, from, to,
  //   fetchPage(page, ctx) -> { bytes?, dataUrl?, url?, ext?, mime? },
  //     ctx = { zip, pdf, status } — при zip/pdf адаптер обязан вернуть байты, а не url,
  //   minDelay?
  // }
  // Режим (файлы или ZIP) выбирается настройкой zipMode.

  async function runDownload(o) {
    if (isRunning) return;
    isRunning = true; isPaused = false; isStopped = false;

    const cfg = await ensureSettings();
    const useZip = !!cfg.zipMode && typeof JSZip === 'function';
    const folderName = `${sanitizeForFilename(o.title || o.slug)}_${o.docId}`;
    const zip = useZip ? new JSZip() : null;
    const failed = [];
    let done = 0, from = 1, to = 1, total = 0;

    throttle.configure(cfg.delayMs, cfg.adaptiveSpeed);
    throttle.reset();
    dlSemaphore.setLimit(1);
    setIcon('active');

    const saveZip = async () => {
      if (failed.length) {
        zip.file('_errors.txt', `Не удалось скачать страниц: ${failed.length}\nНомера: ${failed.join(', ')}\n`);
      }
      sendStatus('ZIP: сборка архива…');
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      saveBlob(blob, `${folderName}_стр_${from}-${to}.zip`);
    };

    try {
      from  = Math.max(1, o.from ?? 1);
      to    = Math.min(o.total, o.to ?? o.total);
      total = to - from + 1;
      if (!(total > 0)) { sendDone(`${o.label}: пустой диапазон страниц`); return; }

      const padWidth = Math.max(2, String(o.total).length);
      sendStatus(useZip ? 'Режим: один ZIP-архив'
        : (cfg.createFolders ? `Папка: ${folderName}` : 'Файлы в корне загрузок'));
      if (!useZip && cfg.createFolders) {
        downloadMetadata(folderName, o.docId, o.total, o.title, null).catch(() => {});
      }

      for (let p = from; p <= to; p++) {
        await waitIfPaused();
        sendProgress(p - from + 1, total);
        sendStatus(`${o.label}: стр. ${p} / ${to}…`);

        try {
          const res = await o.fetchPage(p, { zip: useZip, status: t => sendStatus(`${o.label}: ${t}`) });
          const ext = res.ext || sniffExt(res.bytes, res.mime, res.url);
          const name = `${pad(p, padWidth)}.${ext}`;

          if (zip) {
            zip.file(name, res.bytes || dataUrlToBytes(res.dataUrl), { binary: true });
          } else {
            const filename = cfg.createFolders ? `${folderName}/${name}` : `${o.slug}_${o.docId}_p${name}`;
            if (res.url) {
              if (!await downloadWithSemaphore(res.url, filename)) throw new Error('файл не сохранён');
            } else {
              const url = res.dataUrl || await bytesToDataUrl(res.bytes, res.mime);
              chrome.runtime.sendMessage({ type: 'DOWNLOAD', url, filename });
            }
          }
          done++;
          throttle.onSuccess();
        } catch (e) {
          if (e.message === 'stopped') throw e;
          log(`${o.slug} page ${p} error`, e);
          sendStatus(`${o.label}: ошибка стр. ${p} — ${e.message}`);
          if (cfg.adaptiveSpeed) throttle.onRateLimit(0);
          failed.push(p);
        }

        if (!useZip && p % 10 === 0) {
          saveResumeState(o.docId, { lastPage: p, totalPages: o.total, folderName, fromPage: from });
        }
        await sleep(Math.max(throttle.delay, o.minDelay || 0));
      }

      if (zip) {
        if (done > 0) await saveZip();
      } else {
        if (cfg.createFolders && failed.length) downloadErrorLog(folderName, failed);
        clearResumeState(o.docId);
      }

      const note = failed.length ? ` (пропущено: ${failed.length})` : '';
      if (done === 0) sendDone(`Ошибка: не удалось скачать ни одной страницы (${o.label})`, { failedCount: failed.length });
      else sendDone(`Готово: ${done} стр.${note}${zip ? ' — ZIP' : ''}`, { failedCount: failed.length });

      if (done > 0) {
        saveHistory({ unit: o.docId, title: o.title || `Документ ${o.docId}`, pages: done,
          timestamp: Date.now(), url: location.href, format: zip ? 'zip' : 'jpg' });
      }
    } catch (e) {
      if (e.message === 'stopped') {
        if (zip && done > 0) {
          try { await saveZip(); sendDone(`Остановлено — сохранён ZIP (${done} стр.)`); return; } catch { /* ниже */ }
        }
        sendDone('Остановлено');
      } else {
        console.error(`[RAD] ${o.slug}:`, e);
        sendDone('Ошибка: ' + e.message);
      }
    } finally {
      _clearPDFCache();
      _cleanupAfterDownload();
    }
  }

  // ── Ранер: PDF ────────────────────────────────────────────────────────────────

  async function runPDF(o) {
    if (isRunning) return;
    isRunning = true; isPaused = false; isStopped = false;

    const cfg = await ensureSettings();
    throttle.configure(cfg.delayMs, cfg.adaptiveSpeed);
    throttle.reset();
    setIcon('active');

    const pdfSession = createPDFStreamSession(cur => {
      if (cur % 10 === 0) sendStatus(`PDF/${o.label}: загружено ${cur} стр…`);
    });

    try {
      const from  = Math.max(1, o.from ?? 1);
      const to    = Math.min(o.total, o.to ?? o.total);
      const total = to - from + 1;
      if (!(total > 0)) { sendDone(`PDF: пустой диапазон страниц (${o.label})`); return; }
      if (total > PDF_PAGE_HARD_LIMIT) {
        sendDone(`PDF: слишком много страниц (${total}). Максимум ${PDF_PAGE_HARD_LIMIT}.`);
        return;
      }

      const filename = `${sanitizeForFilename(o.title)}_${o.docId}.pdf`;
      const failedNums = new Set();

      for (let p = from; p <= to; p++) {
        await waitIfPaused();
        sendProgress(p - from + 1, total);
        sendStatus(`PDF/${o.label}: стр. ${p} / ${to}…`);

        let bytes = await imgCacheGet(o.docId, p);
        if (!bytes) {
          try {
            const res = await o.fetchPage(p, { pdf: true, status: t => sendStatus(`PDF/${o.label}: ${t}`) });
            const raw = res.bytes || dataUrlToBytes(res.dataUrl);
            bytes = await toJpegBytes(raw, res.mime);
            imgCachePut(o.docId, p, bytes);
            throttle.onSuccess();
          } catch (e) {
            if (e.message === 'stopped') throw e;
            log(`PDF/${o.slug} page ${p} error`, e);
            sendStatus(`PDF/${o.label}: пропуск стр. ${p} — ${e.message}`);
            if (cfg.adaptiveSpeed) throttle.onRateLimit(0);
            failedNums.add(p);
            bytes = null;
          }
        }

        if (bytes) {
          const { w, h, cs } = parseJpegHeader(bytes);
          if (w > 0 && h > 0) pdfSession.addPage(bytes, w, h, cs);
          else failedNums.add(p);
        }
        await sleep(Math.max(throttle.delay, o.minDelay || 0));
      }

      if (pdfSession.pageCount === 0) { sendDone(`PDF/${o.label}: нет данных для сборки`); return; }

      sendStatus(`PDF: сборка ${pdfSession.pageCount} страниц…`);
      const pdfBytes = await pdfSession.finish();
      saveBlob(new Blob([pdfBytes], { type: 'application/pdf' }), filename);
      _pdfCacheUnit = o.docId; imgCacheClear(o.docId).catch(() => {});

      const note = failedNums.size ? ` (пропущено: ${failedNums.size})` : '';
      sendDone(`PDF готов: ${pdfSession.pageCount} стр.${note}`, { isPDF: true, failedCount: failedNums.size });
      saveHistory({ unit: o.docId, title: o.title || `Документ ${o.docId}`,
        pages: pdfSession.pageCount, timestamp: Date.now(), url: location.href, format: 'pdf' });
    } catch (e) {
      pdfSession.abort();
      if (e.message === 'stopped') sendDone('PDF: остановлено');
      else { console.error(`[RAD] PDF ${o.slug}:`, e); sendDone('PDF: ошибка — ' + e.message); }
    } finally {
      _clearPDFCache();
      _cleanupAfterDownload();
    }
  }

  // ── Скачивание одной страницы ───────────────────────────────────────────────────

  async function saveSingle(o) {
    // o = { slug, docId, title, page, res: { bytes?|dataUrl?|url?, ext?, mime? }, cfg }
    const { res, cfg } = o;
    const ext = res.ext || sniffExt(res.bytes, res.mime, res.url);
    const name = `${pad(o.page, 3)}.${ext}`;
    const folder = `${sanitizeForFilename(o.title || o.slug)}_${o.docId}`;
    const filename = cfg.createFolders ? `${folder}/${name}` : `${o.slug}_${o.docId}_p${name}`;
    const url = res.url || res.dataUrl || await bytesToDataUrl(res.bytes, res.mime);
    chrome.runtime.sendMessage({ type: 'DOWNLOAD', url, filename });
  }

  g.RADCommon = {
    bg, dataUrlToBytes, bytesToDataUrl, isJpeg, sniffExt, toJpegBytes,
    siteFetchBytes, siteFetchJson, saveBlob, runDownload, runPDF, saveSingle,
    register(adapter) {
      (g.__RAD_SITE_ADAPTERS__ = g.__RAD_SITE_ADAPTERS__ || []).push(adapter);
    }
  };
})(globalThis);
