import { createAnnotationManager } from './annotation-manager.mjs';
import { readPdfAnnotations } from './export-annotations.mjs';

export function createAnnotations({ jumpTo, getActivePane, mutateDocument, saveCopy, savePending, dirtyDocuments, onEditorChange, isFileBusy, reloadDocuments, notify }) {
  const $ = selector => document.querySelector(selector);
  const tools = $('#selection-tools');
  const panes = new Set();
  let selected = null, saving = false;
  const manager = createAnnotationManager({
    getPanes: () => [...panes], getActivePane, mutateDocument, saveCopy, reloadDocuments, jumpTo, notify, isFileBusy,
    onEditorChange, onIdle() { capture(); onEditorChange(); }
  });
  function updateSaveState() {
    const docs = dirtyDocuments();
    const locked = isFileBusy();
    tools.inert = locked;
    $('#annotations-panel').inert = locked;
    $('#annotation-save').disabled = !docs.length || manager.isBusy || saving || locked;
    const indicator = $('#annotation-unsaved');
    const text = docs.length ? `待保存（${docs.length}）：${docs.map(file => file.name).join('、')}` : '';
    if (indicator.textContent !== text) indicator.textContent = text;
    indicator.title = docs.map(file => file.path).join('\n');
  }
  function count(pane) { pane.root.querySelector('.annotation-count').textContent = pane.annotationRecords.length; }
  function reset(pane) { pane.annotationRecords = []; pane.annotationsReady = false; pane.canAnnotate = false; pane.annotationError = null; hideTools(); count(pane); }
  function updateTools() {
    $('#selection-highlight').toggleAttribute('disabled', !selected);
    $('#selection-note').toggleAttribute('disabled', !selected);
  }
  function hideTools() { selected = null; updateTools(); }
  async function load(pane) {
    reset(pane);
    const doc = pane.doc;
    try {
      const { records, writable } = await readPdfAnnotations(doc);
      if (pane.doc !== doc) return;
      pane.annotationRecords = records;
      pane.canAnnotate = writable;
      pane.annotationsReady = true; count(pane);
    } catch (error) {
      pane.annotationError = error.message;
      notify(`无法读取 PDF 内的标注：${error.message}`);
    }
    pane.root.querySelector('.annotations-toggle').disabled = false;
  }
  function selectionData() {
    const selection = getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount || document.querySelector('dialog[open]')) return null;
    const pane = [...panes].find(value => value.annotationsReady && value.canAnnotate && !value.loading && value.container.contains(selection.anchorNode) && value.container.contains(selection.focusNode));
    if (!pane) return null;
    const range = selection.getRangeAt(0), text = selection.toString().trim();
    if (!text) return null;
    const rects = [], seen = new Set();
    for (const page of pane.root.querySelectorAll('.page')) {
      const layer = page.querySelector('.textLayer'), canvas = page.querySelector('.canvasWrapper');
      if (!layer || !canvas || !range.intersectsNode(layer)) continue;
      const bounds = canvas.getBoundingClientRect(), number = Number(page.dataset.pageNumber);
      if (!bounds.width || !bounds.height) continue;
      for (const span of layer.querySelectorAll('span')) {
        if (span.childElementCount || !span.textContent || !range.intersectsNode(span)) continue;
        const part = document.createRange(); part.selectNodeContents(span);
        if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset);
        if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
        for (const box of part.getClientRects()) {
          const x = Math.max(0, (box.left - bounds.left) / bounds.width), y = Math.max(0, (box.top - bounds.top) / bounds.height);
          const w = Math.min(1, (box.right - bounds.left) / bounds.width) - x, h = Math.min(1, (box.bottom - bounds.top) / bounds.height) - y;
          if (w <= 0 || h <= 0) continue;
          const rect = { page: number, x, y, w, h }, key = JSON.stringify(rect);
          if (!seen.has(key)) { seen.add(key); rects.push(rect); }
        }
      }
    }
    if (!rects.length) return null;
    return { pane, text, rects };
  }
  function capture() {
    if (manager.isBusy) return;
    if (tools.contains(document.activeElement) && selected) return;
    try { selected = selectionData(); } catch { selected = null; }
    updateTools();
  }
  function bind(pane) {
    panes.add(pane); pane.annotationRecords = []; pane.annotationsReady = false;
    pane.root.querySelector('.annotations-toggle').addEventListener('click', () => { hideTools(); manager.open(pane); });
    pane.container.addEventListener('pointerup', event => {
      if (event.button !== 0) return;
      setTimeout(capture, 0);
      if (!pane.annotationsReady || !getSelection()?.isCollapsed) return;
      const page = event.target.closest('.page'), canvas = page?.querySelector('.canvasWrapper');
      if (!canvas) return;
      const box = canvas.getBoundingClientRect(), x = (event.clientX - box.left) / box.width, y = (event.clientY - box.top) / box.height;
      const nativeId = event.target.closest('[data-annotation-id]')?.dataset.annotationId;
      const item = nativeId ? pane.annotationRecords.find(value => value.id === nativeId) :
        pane.annotationRecords.find(value => value.rects.some(rect => rect.page === Number(page.dataset.pageNumber) && x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h));
      if (item?.editable) { hideTools(); manager.edit(pane, item); }
    });
  }
  async function fromSelection(withNote) {
    if (!selected || manager.isBusy || isFileBusy()) return;
    const { pane, text, rects } = selected;
    const item = { text, rects, note: '', color: $('#toolbar-annotation-color').value };
    hideTools(); getSelection()?.removeAllRanges();
    if (withNote) manager.edit(pane, item, true);
    else await manager.saveNew(pane, item);
  }
  tools.addEventListener('pointerdown', event => { if (event.target.closest('button')) event.preventDefault(); });
  $('#annotation-manage-all').addEventListener('click', () => { hideTools(); manager.open(); });
  $('#selection-highlight').addEventListener('click', () => fromSelection(false));
  $('#selection-note').addEventListener('click', () => fromSelection(true));
  $('#annotation-save').addEventListener('click', async () => {
    if (saving || manager.isBusy || isFileBusy()) return;
    saving = true; updateSaveState();
    try { await savePending(); }
    catch (error) { notify(`PDF 保存失败：${error.message}`); }
    finally { saving = false; updateSaveState(); }
  });
  let selectionTimer;
  document.addEventListener('selectionchange', () => { clearTimeout(selectionTimer); selectionTimer = setTimeout(capture, 60); });
  return {
    bind, load, reset, updateSaveState, editorChanges: manager.editorChanges,
    applyEditor: manager.applyEditor, discardEditor: manager.discardEditor, whenIdle: manager.whenIdle,
    get isBusy() { return manager.isBusy; },
    documentsChanged() { manager.documentsChanged(); updateSaveState(); }
  };
}
