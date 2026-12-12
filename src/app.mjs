import './host.mjs';
import * as pdfjs from '../node_modules/pdfjs-dist/build/pdf.mjs';
import { clamp, mapPosition, addAnchor, validAnchors } from './sync.mjs';
import { createBookmarks } from './bookmarks.mjs';
import { mutatePdfBookmarks } from './pdf-bookmarks.mjs';
import { createAnnotations } from './annotations.mjs';
import { mutatePdfAnnotations } from './export-annotations.mjs';
import { documentKey } from './document-key.mjs';
globalThis.pdfjsLib = pdfjs;
const pdfResources = new URL('../node_modules/pdfjs-dist/', import.meta.url);
pdfjs.GlobalWorkerOptions.workerSrc = new URL('build/pdf.worker.mjs', pdfResources).href;
const { EventBus, PDFViewer, PDFLinkService, PDFFindController } = await import('../node_modules/pdfjs-dist/web/pdf_viewer.mjs');

const $ = selector => document.querySelector(selector);
const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
let anchors = [], active = 'left', restoring = false, saveTimer, toastTimer, saveGeneration = 0;
let incompleteRestore = null;
let passwordQueue = Promise.resolve(), openQueue = Promise.resolve();
let writingPdf = false, decidingClose = false, saveJob = null, manualOpen = null;
const pendingPdfs = new Map();
const openPasswords = new WeakMap();
const panes = {};
let annotations, bookmarks;
function dirtyDocuments() {
  const files = new Map(pendingPdfs);
  for (const editor of [annotations?.editorChanges(), bookmarks?.editorChanges()]) {
    if (editor) files.set(editor.key, editor);
  }
  return [...files.values()];
}
function isFileBusy() {
  return writingPdf || decidingClose || !!saveJob || Object.values(panes).some(pane => pane.loading);
}
function updateSaveState() {
  annotations?.updateSaveState();
  bookmarks?.updateSaveState();
}
annotations = createAnnotations({
  getActivePane: () => panes[active],
  mutateDocument: (group, change) => stagePdfChange(group, change, mutatePdfAnnotations),
  dirtyDocuments, onEditorChange: updateSaveState,
  isFileBusy: () => isFileBusy() || bookmarks?.isBusy,
  savePending,
  saveCopy: savePdfCopy,
  reloadDocuments: () => reloadViews(Object.values(panes).filter(pane => pane.doc)),
  jumpTo(pane, position) { setActive(pane.id); goTo(pane, position); synchronize(pane); scheduleSave(); pane.container.focus(); },
  notify
});
bookmarks = createBookmarks({
  positionOf: coordinate,
  mutateDocument: (group, change) => stagePdfChange(group, change, mutatePdfBookmarks),
  dirtyDocuments, onEditorChange: updateSaveState, savePending,
  isFileBusy: () => isFileBusy() || annotations.isBusy,
  async jumpToOutline(pane, destination) {
    const doc = pane.doc;
    const explicit = typeof destination === 'string' ? await doc.getDestination(destination) : destination;
    if (!Array.isArray(explicit) || !explicit.length) throw new Error('目录目标无效');
    const reference = explicit[0];
    const page = Number.isInteger(reference) ? reference + 1 : (await doc.getPageIndex(reference)) + 1;
    if (!Number.isInteger(page) || page < 1 || page > doc.numPages || pane.doc !== doc) throw new Error('目录页码无效');
    userControl(pane); pane.following = true;
    pane.viewer.scrollPageIntoView({ pageNumber: page, destArray: explicit, ignoreDestinationZoom: true });
    await nextFrame();
    synchronize(pane); scheduleSave(); pane.container.focus();
  },
  notify
});

function notify(message) {
  $('#status').textContent = message;
  $('#toast').textContent = message;
  $('#toast').classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.remove('visible'), 3800);
}
function setActive(id) {
  active = id;
  for (const pane of Object.values(panes)) pane.root.classList.toggle('active', pane.id === id);
}
function userControl(pane) {
  setActive(pane.id);
  pane.following = false;
}
function readyPair() { return panes.left.doc && panes.right.doc && !panes.left.loading && !panes.right.loading; }
function refreshSyncUI() {
  $('#sync-state').textContent = $('#sync').checked ? '已开启' : '已关闭';
  $('#anchor-count').textContent = anchors.length;
  $('#calibrate').disabled = !readyPair();
  $('#sync-hint').textContent = !readyPair() ? '' : !$('#sync').checked ? '独立阅读 · 可分别定位对应段落' : $('#mode').value === 'anchors' ? `按 ${anchors.length} 个校准点联动` : '滚动任一侧，另一侧按进度跟随';
}
function coordinate(pane) {
  if (!pane.doc || !pane.viewer.pagesCount) return 0;
  const line = pane.container.scrollTop + 18;
  let low = 0, high = pane.viewer.pagesCount - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (pane.viewer.getPageView(mid).div.offsetTop <= line) low = mid;
    else high = mid - 1;
  }
  const page = pane.viewer.getPageView(low).div;
  return clamp((low + clamp((line - page.offsetTop) / Math.max(1, page.offsetHeight))) / pane.doc.numPages);
}
function goTo(pane, value) {
  if (!pane.doc || !pane.viewer.pagesCount) return;
  const pageValue = clamp(value) * pane.doc.numPages;
  const index = Math.min(pane.doc.numPages - 1, Math.floor(pageValue));
  const page = pane.viewer.getPageView(index).div;
  pane.following = true;
  pane.container.scrollTop = page.offsetTop + (pageValue - index) * page.offsetHeight - 18;
  pane.viewer.update();
}
function synchronize(source) {
  if (restoring || !$('#sync').checked || !readyPair()) return;
  const target = panes[source.id === 'left' ? 'right' : 'left'];
  const position = coordinate(source);
  goTo(target, $('#mode').value === 'anchors' ? mapPosition(position, anchors, source.id === 'right') : position);
}
function matchesSavedDocument(saved, path, key) {
  const normalize = value => value.replaceAll('\\', '/').toLowerCase();
  return typeof saved?.path === 'string' && typeof path === 'string' && normalize(saved.path) === normalize(path) &&
    (!saved.documentKey || saved.documentKey === key);
}
function hasUnrestoredPane({ session, opened }) {
  return Object.entries(panes).some(([id, pane]) => !opened.has(id) && (session[id]?.path || pane.doc));
}
function finishManualOpen(pane) {
  const pending = incompleteRestore;
  if (!pending) return;
  pending.opened.add(pane.id);
  if (hasUnrestoredPane(pending)) return;

  incompleteRestore = null;
  if (Object.entries(panes).every(([id, value]) => matchesSavedDocument(pending.session[id], value.path, value.documentKey))) {
    anchors = pending.anchors;
    $('#mode').value = pending.mode;
  }
}
function sessionSnapshot() {
  const result = {
    version: 1,
    sync: $('#sync').checked,
    mode: incompleteRestore ? incompleteRestore.mode : $('#mode').value,
    anchors: incompleteRestore ? incompleteRestore.anchors : anchors,
    split: splitValue
  };
  for (const [id, pane] of Object.entries(panes)) {
    if (incompleteRestore && !incompleteRestore.opened.has(id)) {
      result[id] = incompleteRestore.session[id] || null;
    } else {
      result[id] = pane.doc ? {
        path: pane.path, name: pane.name, documentKey: pane.documentKey,
        position: coordinate(pane), zoom: pane.zoom.value
      } : null;
    }
  }
  return result;
}
async function saveNow() {
  // An untouched startup window must not overwrite the previous reading session.
  if (restoring || !Object.values(panes).some(pane => pane.doc)) return;
  clearTimeout(saveTimer);
  const generation = ++saveGeneration;
  try {
    const next = sessionSnapshot();
    await window.reader.saveSession(next);
    if (generation === saveGeneration) $('#save-status').textContent = '阅读进度已保存';
  } catch (error) { $('#save-status').textContent = '阅读记录保存失败'; console.error(error); }
}
function scheduleSave() {
  if (restoring || !Object.values(panes).some(pane => pane.doc)) return;
  $('#save-status').textContent = '正在记录阅读位置…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 500);
}

function askPassword(reason) {
  const request = passwordQueue.then(() => new Promise(resolve => {
    const dialog = $('#password-dialog');
    $('#password-input').value = '';
    $('#password-hint').textContent = reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD ? '密码不正确，请重新输入。' : '请输入文档打开密码，密码不会被保存。';
    dialog.addEventListener('close', () => {
      const value = dialog.returnValue === 'ok' ? $('#password-input').value : null;
      $('#password-input').value = '';
      resolve(value);
    }, { once: true });
    dialog.returnValue = '';
    dialog.showModal();
    $('#password-input').focus();
  }));
  passwordQueue = request.catch(() => {});
  return request;
}

function buildPane(id, label) {
  const root = $(`#${id}`);
  root.innerHTML = `
    <div class="pane-head"><div class="file-info"><span class="pane-label">${label}</span><strong class="file-name"></strong></div><div class="pane-actions"><button class="bookmarks-toggle quiet" title="添加、查看与管理当前 PDF 的书签" disabled><span class="bookmark-star" aria-hidden="true">☆</span> 书签 <span class="bookmark-count">0</span></button><button class="open-button">＋ 打开 PDF</button></div></div>
    <div class="pane-toolbar"><button class="nav-button previous" aria-label="上一页" disabled>‹</button><input class="page-number" type="number" min="1" value="1" aria-label="跳转页码" disabled><span class="page-total">/ — 页</span><button class="nav-button next" aria-label="下一页" disabled>›</button><select class="zoom" aria-label="缩放比例" disabled><option value="page-width">适合宽度</option><option value="page-fit">适合页面</option><option value="0.5">50%</option><option value="0.75">75%</option><option value="1">100%</option><option value="1.25">125%</option><option value="1.5">150%</option><option value="2">200%</option><option value="3">300%</option></select><button class="search-toggle" disabled>⌕ 搜索</button><button class="annotations-toggle" title="查看、跳转和管理当前 PDF 的标注" disabled>标注 <span class="annotation-count">0</span></button></div>
    <div class="search-bar" hidden><input class="search-input" type="search" placeholder="搜索当前文档…" aria-label="搜索文档文字"><span class="find-count"></span><button class="find-prev" title="上一个结果" aria-label="上一个搜索结果">↑</button><button class="find-next" title="下一个结果" aria-label="下一个搜索结果">↓</button><button class="find-close" aria-label="关闭搜索">×</button></div>
    <div class="reading-area"><div class="viewer-container" tabindex="0" aria-label="${label} PDF 页面"><div class="pdfViewer"></div></div><div class="empty-state"><div class="empty-art" aria-hidden="true"><b>PDF</b><i></i><i></i><i></i></div><h2>在${label}打开 PDF</h2><button class="primary empty-open">选择 PDF 文件</button></div></div>
    <div class="pane-footer"><span class="doc-status">尚未打开文档</span><span class="progress"></span></div>`;
  const find = selector => root.querySelector(selector);
  const pane = { id, label, root, container: find('.viewer-container'), zoom: find('.zoom'), number: find('.page-number'), empty: find('.empty-state'), doc: null, loading: false, following: false, path: null };
  bookmarks.bind(pane);
  const eventBus = pane.bus = new EventBus();
  const linkService = pane.linkService = new PDFLinkService({ eventBus, externalLinkEnabled: false });
  const findController = pane.findController = new PDFFindController({ eventBus, linkService });
  pane.viewer = new PDFViewer({ container: pane.container, viewer: find('.pdfViewer'), eventBus, linkService, findController,
    imageResourcesPath: new URL('web/images/', pdfResources).href, textLayerMode: 1, annotationMode: 1,
    annotationEditorMode: -1, enableAutoLinking: false, maxCanvasPixels: 16777216 });
  linkService.setViewer(pane.viewer);
  annotations.bind(pane);
  root.addEventListener('pointerdown', () => userControl(pane));
  pane.container.addEventListener('wheel', event => {
    userControl(pane);
    if (event.ctrlKey && pane.doc) {
      event.preventDefault();
      changeZoom(pane, clamp(pane.viewer.currentScale * (event.deltaY < 0 ? 1.1 : 1 / 1.1), .25, 4).toFixed(2));
    }
  }, { passive: false });
  root.addEventListener('keydown', () => userControl(pane));
  pane.container.addEventListener('scroll', () => {
    if (!pane.doc || pane.loading) return;
    find('.progress').textContent = `${Math.round(coordinate(pane) * 100)}% 已读`;
    if (!pane.following) {
      setActive(id);
      if (!pane.scrollFrame) pane.scrollFrame = requestAnimationFrame(() => { pane.scrollFrame = null; synchronize(pane); });
    }
    scheduleSave();
  }, { passive: true });
  eventBus.on('pagechanging', ({ pageNumber }) => { pane.number.value = pageNumber; });
  eventBus.on('pagerendered', ({ error }) => {
    if (error) { find('.doc-status').textContent = '页面渲染失败'; notify(`页面渲染失败：${error.message || error}`); }
  });
  eventBus.on('updatefindmatchescount', ({ matchesCount }) => { find('.find-count').textContent = `${matchesCount.current}/${matchesCount.total}`; });
  eventBus.on('updatefindcontrolstate', ({ state, matchesCount }) => {
    find('.find-count').textContent = state === 1 ? '无结果' : state === 3 ? '搜索中' : `${matchesCount?.current || 0}/${matchesCount?.total || 0}`;
  });
  const choose = () => choosePDF(pane);
  find('.open-button').addEventListener('click', choose);
  find('.empty-open').addEventListener('click', choose);
  function navigate(page) {
    if (!pane.doc) return;
    userControl(pane);
    pane.viewer.currentPageNumber = Math.round(clamp(Number(page), 1, pane.doc.numPages));
    requestAnimationFrame(() => synchronize(pane));
    scheduleSave();
  }
  find('.previous').addEventListener('click', () => navigate(pane.viewer.currentPageNumber - 1));
  find('.next').addEventListener('click', () => navigate(pane.viewer.currentPageNumber + 1));
  pane.number.addEventListener('change', () => navigate(pane.number.value));
  pane.number.addEventListener('keydown', event => { if (event.key === 'Enter') { navigate(pane.number.value); pane.container.focus(); } });
  pane.zoom.addEventListener('change', () => changeZoom(pane, pane.zoom.value));
  pane.showSearch = () => {
    if (!pane.doc) return;
    find('.search-bar').hidden = false;
    find('.search-input').focus();
    find('.search-input').select();
    resizePane(pane);
  };
  const runFind = (again = false, previous = false) => {
    pane.following = false;
    eventBus.dispatch('find', { source: root, type: again ? 'again' : '', query: find('.search-input').value, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: previous, matchDiacritics: false });
  };
  let searchTimer;
  find('.search-toggle').addEventListener('click', pane.showSearch);
  find('.search-input').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runFind(), 200); });
  find('.search-input').addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); clearTimeout(searchTimer); runFind(true, event.shiftKey); }
    if (event.key === 'Escape') find('.find-close').click();
  });
  find('.find-prev').addEventListener('click', () => runFind(true, true));
  find('.find-next').addEventListener('click', () => runFind(true));
  find('.find-close').addEventListener('click', () => { clearTimeout(searchTimer); find('.search-bar').hidden = true; eventBus.dispatch('findbarclose', { source: root }); pane.container.focus(); resizePane(pane); });
  return pane;
}

function resizePane(pane) {
  if (!pane.doc || pane.loading) return;
  const position = coordinate(pane);
  pane.viewer.currentScaleValue = pane.zoom.value;
  goTo(pane, position);
}
function changeZoom(pane, zoom) {
  if (!pane.doc || pane.loading) return;
  applyZoom(pane, zoom);
  scheduleSave();
}
function applyZoom(pane, zoom) {
  const position = coordinate(pane);
  if (![...pane.zoom.options].some(option => option.value === zoom)) {
    pane.zoom.querySelector('[data-custom]')?.remove();
    const option = new Option(`${Math.round(Number(zoom) * 100)}%`, zoom);
    option.dataset.custom = 'true';
    pane.zoom.add(option);
  }
  pane.zoom.value = zoom;
  pane.viewer.currentScaleValue = zoom;
  goTo(pane, position);
}
async function choosePDF(pane) {
  if (pane.loading || restoring || writingPdf || saveJob || annotations.isBusy || bookmarks.isBusy) return;
  userControl(pane);
  try {
    const file = await window.reader.choose();
    if (file && !writingPdf && !saveJob) await openPDF(pane, file);
  } catch (error) { notify(`无法打开 PDF：${error.message}`); }
}

function loadPdfTask(file, onPasswordCancel, password, opening) {
  const task = pdfjs.getDocument({ password, ...(file.data ? { data: file.data } : { url: file.url }), cMapUrl: new URL('cmaps/', pdfResources).href, cMapPacked: true, standardFontDataUrl: new URL('standard_fonts/', pdfResources).href, wasmUrl: new URL('wasm/', pdfResources).href, isEvalSupported: false, useSystemFonts: true, enableXfa: false });
  if (password) openPasswords.set(task, password);
  task.onPassword = (update, reason) => {
    if (opening?.aborted) { onPasswordCancel(); update(new Error('已取消打开文件')); return; }
    askPassword(reason).then(password => {
      if (password === null) { onPasswordCancel(); update(new Error('已取消输入密码')); }
      else { openPasswords.set(task, password); update(password); }
    });
  };
  return task;
}

async function reloadViews(views, expectedKey = null) {
  if (restoring || views.some(pane => pane.loading)) throw new Error('请等待 PDF 加载完成后再刷新。');
  const results = await Promise.allSettled(views.map(async pane => {
    const previous = pane.doc, snapshot = pendingPdfs.get(pane.documentKey);
    const file = snapshot || await window.reader.read(pane.path);
    if (pane.doc !== previous || pane.loading) return;
    const view = { position: coordinate(pane), zoom: pane.zoom.value, refreshKey: pane.documentKey };
    if (!await openPDF(pane, file, view, expectedKey, snapshot)) throw new Error('请重新打开文档。');
  }));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

function currentSource(group) {
  const pane = group.pane;
  if (restoring || pane.loading || pane.doc !== group.doc || pane.documentKey !== group.key)
    throw new Error('阅读栏中的 PDF 已更改，请重新选择要操作的项目。');
  return pane.sourceUrl;
}

async function transferPdf(token, bytes) {
  // Each base64 message fits the native host's per-message limit.
  const chunkSize = 48 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    const encoded = chunk.toBase64 ? chunk.toBase64() : btoa(String.fromCharCode(...chunk));
    await window.reader.appendPdfExport(token, encoded);
  }
  return window.reader.finishPdfExport(token);
}

async function savePdfCopy(group) {
  const source = currentSource(group);
  const pending = pendingPdfs.get(group.key);
  const token = await window.reader.beginPdfExport(pending?.url || source, !!pending);
  if (!token) return;
  try {
    const bytes = pending ? new Uint8Array(await pending.blob.arrayBuffer()) : await group.doc.getData();
    const name = await transferPdf(token, bytes);
    notify(`已另存 PDF 副本：${name}`);
  } catch (error) {
    await window.reader.cancelPdfExport(token).catch(() => {});
    throw error;
  }
}

function documentViews(key) {
  return Object.values(panes).filter(pane => pane.doc && pane.documentKey === key);
}

async function stagePdfChange(group, change, mutate) {
  const url = currentSource(group);
  const previous = pendingPdfs.get(group.key);
  if (group.pane.previewSnapshot !== previous) throw new Error('请先重新打开此 PDF，再进行修改。');
  if (writingPdf || Object.values(panes).some(pane => pane.loading)) throw new Error('请等待当前文件操作完成。');
  writingPdf = true;
  updateSaveState();
  try {
    const bytes = await mutate(group.doc, change);
    const { length } = await group.doc.getDownloadInfo();
    if (!Number.isSafeInteger(length) || length <= 0 || bytes.length <= length) throw new Error('PDF 未生成完整的文件更改。');
    pendingPdfs.set(group.key, {
      key: group.key, path: group.path, name: group.name, url: previous?.url || url,
      baseLength: previous?.baseLength || length, blob: new Blob([bytes], { type: 'application/pdf' })
    });
    try {
      await reloadViews(documentViews(group.key), group.key);
    } catch (error) {
      return `修改已暂存。阅读栏刷新失败：${error.message}`;
    }
    return '';
  } finally {
    writingPdf = false;
    updateSaveState();
  }
}

// The preview contains cumulative incremental revisions. Only the bytes after the
// original revision cross the native bridge when the user actually chooses Save.
async function writePending(file) {
  let token;
  try {
    token = await window.reader.beginPdfOverwrite(file.url);
    if (!token) throw new Error('已取消保存。');
    const delta = new Uint8Array(await file.blob.slice(file.baseLength).arrayBuffer());
    await transferPdf(token, delta);
    token = null;
    pendingPdfs.delete(file.key);
  } finally {
    if (token) await window.reader.cancelPdfExport(token).catch(() => {});
  }
  try { await reloadViews(documentViews(file.key), file.key); }
  catch (error) { return `${file.name} 已保存，阅读栏需要刷新：${error.message}`; }
  return '';
}

function savePending(keys) {
  if (saveJob) return saveJob;
  saveJob = (async () => {
    await Promise.all([annotations.whenIdle(), bookmarks.whenIdle()]);
    // Applying either editor can refresh both views of a file. Finish one
    // preview before applying the other against the refreshed PDF revision.
    if (!await annotations.applyEditor(keys) || !await bookmarks.applyEditor(keys)) return false;
    const files = [...pendingPdfs.values()].filter(file => !keys || keys.has(file.key));
    const warnings = [];
    for (const file of files) {
      try {
        const warning = await writePending(file);
        if (warning) warnings.push(warning);
      } catch (error) {
        notify(`无法保存 ${file.name}：${error.message} 尚未写入的修改仍保留在窗口中。`);
        return false;
      }
    }
    if (files.length) notify(warnings.join('；') || `已保存 ${files.map(file => file.name).join('、')}`);
    return true;
  })().finally(() => { saveJob = null; updateSaveState(); });
  updateSaveState();
  return saveJob;
}

async function confirmPending(keys, closing = false) {
  if (saveJob && !await saveJob) return false;
  await Promise.all([annotations.whenIdle(), bookmarks.whenIdle()]);
  const affected = dirtyDocuments().filter(file => !keys || keys.has(file.key));
  if (!affected.length) return true;
  const dialog = $('#unsaved-dialog');
  if (dialog.open) return false;
  $('#unsaved-files').textContent = '以下 PDF 有未保存的更改：\n' + affected.map(file => file.path).join('\n');
  dialog.returnValue = 'cancel';
  const choice = new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
  dialog.showModal();
  const answer = await choice;
  if (answer === 'save') {
    // A pending open can be waiting for a password underneath the close
    // dialog. Release that pane before applying its still-visible note.
    if (closing && manualOpen?.pane.loading) {
      manualOpen.aborted = true;
      const password = $('#password-dialog');
      if (password.open) password.close('cancel');
      await openQueue;
    }
    return savePending(keys);
  }
  if (answer !== 'discard') return false;
  // Closing the real window releases the drafts. Keeping them until then also
  // preserves the session if the native close itself is interrupted.
  if (!closing) {
    annotations.discardEditor(keys);
    bookmarks.discardEditor(keys);
    for (const file of affected) {
      pendingPdfs.delete(file.key);
      try { await reloadViews(documentViews(file.key)); }
      catch (error) { notify(`请重新打开 ${file.name}：${error.message}`); }
    }
    updateSaveState();
  }
  return true;
}

function openPDF(pane, file, restore = null, expectedKey = null, snapshot) {
  if (restore) return displayPDF(pane, file, restore, expectedKey, snapshot);
  // Serialize user opens so simultaneous replacements cannot each assume that
  // the other pane will keep the last editable view of a document.
  const job = openQueue.then(async () => {
    if (decidingClose || restoring || writingPdf || saveJob || annotations.isBusy || bookmarks.isBusy) return false;
    const opening = manualOpen = { pane, aborted: false };
    try { return await displayPDF(pane, file, null, expectedKey, undefined, opening); }
    finally { manualOpen = null; }
  });
  openQueue = job.catch(() => {});
  return job;
}

async function displayPDF(pane, file, restore, expectedKey, snapshot, opening) {
  if (pane.loading) return false;
  pane.loading = true;
  updateSaveState();
  refreshSyncUI();
  const open = pane.root.querySelector('.open-button');
  open.disabled = true;
  open.textContent = '加载中…';
  const bookmarkButton = pane.root.querySelector('.bookmarks-toggle');
  const previousBookmarkDisabled = bookmarkButton.disabled;
  bookmarkButton.disabled = true;
  const annotationButton = pane.root.querySelector('.annotations-toggle');
  const previousAnnotationDisabled = annotationButton.disabled;
  annotationButton.disabled = true;
  pane.root.querySelector('.doc-status').textContent = '正在加载 PDF…';
  let task, canceled = false, replaced = false;
  try {
    let password = restore?.refreshKey ? openPasswords.get(pane.task) : undefined;
    const onCancel = () => { canceled = true; };
    let doc, key;
    if (!snapshot) {
      task = loadPdfTask(file, onCancel, password, opening);
      doc = await task.promise;
      key = await documentKey(file, doc, expectedKey);
      snapshot = pendingPdfs.get(key);
      if (snapshot) { password = openPasswords.get(task); await task.destroy(); }
    }
    if (snapshot) {
      // PDF.js transfers its input to the worker. Each pane needs its own buffer.
      task = loadPdfTask({ data: new Uint8Array(await snapshot.blob.arrayBuffer()) }, onCancel, password, opening);
      doc = await task.promise;
      key = snapshot.key;
    }
    if (opening?.aborted) { canceled = true; throw new Error('已取消打开文件'); }
    // The continuous viewer is required for page-based scroll coordinates.
    if (doc.numPages > 10000) { await task.destroy(); throw new Error('当前版本支持每份最多 10,000 页的 PDF。'); }
    if (expectedKey !== null && key !== expectedKey) throw new Error('PDF 已被其他程序修改，请刷新后重新选择标注。');
    if (!restore && pane.doc && pane.documentKey !== key && documentViews(pane.documentKey).length === 1) {
      // The replacement is valid. Keep the old pane available to save its
      // editor or refresh its source until the user has decided.
      pane.loading = false;
      let proceed;
      try { proceed = await confirmPending(new Set([pane.documentKey])); }
      finally { pane.loading = true; }
      if (!proceed) {
        await task.destroy();
        pane.root.querySelector('.doc-status').textContent = `${pane.doc.numPages} 页 · 本地 PDF`;
        return false;
      }
    }
    const oldTask = pane.task;
    const changed = pane.documentKey !== key;
    if (restore?.refreshKey && changed) restore = null;
    const pending = restore ? null : incompleteRestore;
    const previous = pending?.session[pane.id];
    const matchesPending = matchesSavedDocument(previous, file.path, key);
    const savedLocation = restore || (matchesPending && !pending.opened.has(pane.id) ? previous : null);
    pane.viewer.setDocument(null);
    pane.linkService.setDocument(null);
    pane.doc = doc; pane.task = task; pane.path = file.path; pane.name = file.name; pane.sourceUrl = snapshot?.url || file.url;
    pane.previewSnapshot = snapshot;
    pane.documentKey = key;
    annotations.reset(pane);
    replaced = true;
    pane.empty.hidden = true;
    pane.root.querySelector('.file-name').textContent = file.name;
    pane.root.querySelector('.file-name').title = file.path;
    pane.root.querySelector('.page-total').textContent = `/ ${doc.numPages} 页`;
    pane.number.max = doc.numPages;
    pane.number.value = 1;
    pane.root.querySelectorAll('.pane-toolbar button, .pane-toolbar input, .pane-toolbar select').forEach(control => { control.disabled = false; });
    if (changed && !restore) { anchors = []; $('#mode').value = 'progress'; }
    if (pending && !matchesPending) {
      pending.anchors = [];
      pending.mode = 'progress';
    }
    pane.zoom.value = 'page-width';
    const initialized = new Promise(resolve => {
      const handler = () => { pane.bus.off('pagesinit', handler); resolve(); };
      pane.bus.on('pagesinit', handler);
    });
    pane.linkService.setDocument(doc);
    pane.viewer.setDocument(doc);
    await Promise.race([initialized, pane.viewer.pagesPromise.then(() => {})]);
    pane.viewer.currentScaleValue = 'page-width';
    pane.viewer.update();
    if (oldTask) await oldTask.destroy();
    // PDF.js resolves this after page sizes have been fetched; only visible pages are rasterized.
    await pane.viewer.pagesPromise;
    const zoom = String(savedLocation?.zoom || 'page-width');
    const scale = Number(zoom);
    const numericZoom = /^\d+(?:\.\d+)?$/.test(zoom) && scale >= .25 && scale <= 4;
    applyZoom(pane, zoom === 'page-fit' || numericZoom ? zoom : 'page-width');
    await nextFrame();
    goTo(pane, savedLocation ? clamp(savedLocation.position) : 0);
    await bookmarks.load(pane);
    await annotations.load(pane);
    pane.root.querySelector('.doc-status').textContent = `${doc.numPages} 页 · 本地 PDF`;
    $('#status').textContent = `已打开 ${file.name}`;
    if (!restore) finishManualOpen(pane);
    if (!restoring) scheduleSave();
    return true;
  } catch (error) {
    if (task !== pane.task) await task?.destroy().catch(() => {});
    pane.root.querySelector('.doc-status').textContent = pane.doc ? `${pane.doc.numPages} 页 · 本地 PDF` : '打开失败，请重新选择文件';
    if (expectedKey !== null && !canceled) throw error;
    if (!canceled) notify(`无法打开 ${file.name}：${error.name === 'InvalidPDFException' ? '文件不是有效的 PDF 或已损坏' : error.message}`);
    return false;
  } finally {
    pane.loading = false;
    open.disabled = false;
    if (!replaced) bookmarkButton.disabled = previousBookmarkDisabled;
    if (!replaced) annotationButton.disabled = previousAnnotationDisabled;
    open.textContent = pane.doc ? '更换 PDF' : '＋ 打开 PDF';
    refreshSyncUI();
    annotations.documentsChanged();
    bookmarks.documentsChanged();
    updateSaveState();
  }
}

panes.left = buildPane('left', '左栏');
panes.right = buildPane('right', '右栏');

$('#sync').addEventListener('change', () => { refreshSyncUI(); if ($('#sync').checked) synchronize(panes[active]); scheduleSave(); });
$('#mode').addEventListener('change', () => {
  if ($('#mode').value === 'anchors' && !anchors.length) notify('尚无校准点，将暂按整本进度联动。可先关闭同步，找到对应段落后添加校准点。');
  refreshSyncUI(); synchronize(panes[active]); scheduleSave();
});
$('#calibrate').addEventListener('click', () => {
  if (!readyPair()) return;
  try {
    anchors = addAnchor(anchors, coordinate(panes.left), coordinate(panes.right));
    incompleteRestore = null;
    $('#mode').value = 'anchors';
    $('#sync').checked = true;
    refreshSyncUI(); scheduleSave();
    notify(`已添加对应位置，共 ${anchors.length} 个校准点；同步已开启。`);
  } catch (error) { notify(error.message); }
});
function renderAnchors() {
  const list = $('#anchor-list');
  list.replaceChildren();
  if (!anchors.length) { const empty = document.createElement('p'); empty.textContent = '暂无校准点。先关闭同步，将两侧对应段落移到顶部，再设为对应位置。'; empty.className = 'muted'; list.append(empty); }
  anchors.forEach((point, index) => {
    const row = document.createElement('div'); row.className = 'anchor-row';
    const label = document.createElement('span');
    label.textContent = `${index + 1}. 左栏 ${(point.left * (panes.left.doc?.numPages || 1) + 1).toFixed(1)} 页 ↔ 右栏 ${(point.right * (panes.right.doc?.numPages || 1) + 1).toFixed(1)} 页`;
    const remove = document.createElement('button'); remove.textContent = '删除'; remove.className = 'danger';
    remove.addEventListener('click', () => { anchors.splice(index, 1); renderAnchors(); refreshSyncUI(); scheduleSave(); });
    row.append(label, remove); list.append(row);
  });
  $('#clear-anchors').disabled = !anchors.length;
}
$('#anchors-button').addEventListener('click', () => { renderAnchors(); $('#anchors-dialog').showModal(); });
$('#clear-anchors').addEventListener('click', () => { anchors = []; renderAnchors(); refreshSyncUI(); scheduleSave(); });
$('#help').addEventListener('click', () => $('#help-dialog').showModal());
$('#about').addEventListener('click', () => $('#about-dialog').showModal());
document.querySelectorAll('dialog:not(#bookmarks-dialog) .dialog-close').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));

let splitValue = 50;
const splitter = $('#splitter');
function setSplit(value) {
  splitValue = clamp(value, 25, 75);
  // Subtract the separator width so both tracks remain inside the workspace.
  $('#workspace').style.setProperty('--left-width', `calc((100% - 9px) * ${splitValue / 100})`);
  splitter.setAttribute('aria-valuenow', Math.round(splitValue));
}
function resetSplit() {
  setSplit(50);
  scheduleSave();
  $('#status').textContent = '已恢复左右等宽（50% / 50%）';
}
setSplit(50);
$('#reset-split').addEventListener('click', resetSplit);
splitter.addEventListener('dblclick', resetSplit);
splitter.addEventListener('pointerdown', event => {
  splitter.setPointerCapture(event.pointerId);
  document.body.classList.add('resizing');
});
splitter.addEventListener('pointermove', event => {
  if (!splitter.hasPointerCapture(event.pointerId)) return;
  const box = $('#workspace').getBoundingClientRect();
  setSplit((event.clientX - box.left) / box.width * 100);
});
function endSplit() { document.body.classList.remove('resizing'); scheduleSave(); }
splitter.addEventListener('pointerup', endSplit);
splitter.addEventListener('lostpointercapture', endSplit);
splitter.addEventListener('keydown', event => {
  if (['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) {
    event.preventDefault(); setSplit(event.key === 'Home' ? 50 : splitValue + (event.key === 'ArrowLeft' ? -2 : 2)); scheduleSave();
  }
});
// Defer layout changes out of the observer delivery cycle to avoid resize feedback.
for (const pane of Object.values(panes)) {
  let resizeTimer;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => resizePane(pane), 100);
  }).observe(pane.container);
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented) return;
  if (event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
    if (document.querySelector('dialog[open]:not(#bookmarks-dialog)')) return;
    event.preventDefault();
    if (!restoring && !Object.values(panes).some(view => view.loading)) void savePending();
    return;
  }
  if (document.querySelector('dialog[open]')) return;
  const pane = panes[active];
  if (event.ctrlKey && event.key.toLowerCase() === 'o') { event.preventDefault(); choosePDF(pane); }
  if (event.ctrlKey && event.key.toLowerCase() === 'f') { event.preventDefault(); pane.showSearch(); }
  if (event.altKey && event.key.toLowerCase() === 's') { event.preventDefault(); $('#sync').click(); }
  const editing = /INPUT|SELECT|TEXTAREA/.test(event.target.tagName);
  if (!editing && pane.doc && ['PageDown', 'PageUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault(); userControl(pane);
    if (event.key === 'Home') pane.container.scrollTop = 0;
    else if (event.key === 'End') pane.container.scrollTop = pane.container.scrollHeight;
    else pane.container.scrollTop += pane.container.clientHeight * .85 * (event.key === 'PageDown' ? 1 : -1);
  }
});

async function restoreSession() {
  if (restoring || writingPdf || saveJob || annotations.isBusy || bookmarks.isBusy || $('#restore').disabled || Object.values(panes).some(p => p.loading)) return;
  $('#restore').disabled = true;
  try {
    const session = await window.reader.loadSession();
    if (!session.left?.path && !session.right?.path) { notify('还没有阅读记录，请先打开 PDF。'); return; }
    // Restore reopens the saved pair from disk. A path can now refer to a
    // different revision, even if the stored filenames did not change.
    if (!await confirmPending(null)) return;
    restoring = true;
    $('#sync').checked = session.sync !== false;
    setSplit(session.split || 50);
    const opened = new Set();
    // Sequential restoration also gives password-protected documents a clear dialog order.
    for (const id of ['left', 'right']) {
      if (!session[id]?.path) continue;
      try {
        const file = await window.reader.read(session[id].path);
        if (await openPDF(panes[id], file, session[id])) opened.add(id);
      } catch { notify(`无法恢复${panes[id].label}文档：文件可能已移动或删除，请重新打开。`); }
    }
    const sameDocuments = [...opened].every(id => matchesSavedDocument(session[id], panes[id].path, panes[id].documentKey));
    const mode = sameDocuments && session.mode === 'anchors' ? 'anchors' : 'progress';
    const savedAnchors = sameDocuments ? validAnchors(session.anchors) : [];
    const complete = !hasUnrestoredPane({ session, opened });
    // Keep the saved pair available for retry without applying its mapping to a partial or mixed pair.
    incompleteRestore = complete ? null : { session, opened, mode, anchors: savedAnchors };
    anchors = complete && opened.size === 2 ? savedAnchors : [];
    $('#mode').value = complete ? mode : 'progress';
    if (opened.size) $('#status').textContent = `已恢复 ${opened.size} 份文档的阅读位置`;
  } catch (error) { notify(`恢复阅读记录失败：${error.message}`); }
  finally { restoring = false; $('#restore').disabled = false; refreshSyncUI(); }
}
$('#restore').addEventListener('click', restoreSession);
window.addEventListener('pagehide', () => saveNow());
globalThis.__prepareReaderClose = async () => {
  if (decidingClose) return false;
  decidingClose = true;
  updateSaveState();
  try {
    if (!await confirmPending(null, true)) return false;
    await saveNow();
    return true;
  } finally { decidingClose = false; updateSaveState(); }
};
refreshSyncUI();
