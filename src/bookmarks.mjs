import { readPdfBookmarks } from './pdf-bookmarks.mjs';

function bookmarkCount(items) {
  const remaining = [...items];
  let count = 0;
  while (remaining.length) {
    const item = remaining.pop();
    count++;
    for (const child of item.items || []) remaining.push(child);
  }
  return count;
}

function readingPoint(pane, position) {
  const index = Math.min(pane.doc.numPages - 1, Math.floor(position * pane.doc.numPages));
  const view = pane.viewer.getPageView(index);
  const page = view.div.getBoundingClientRect(), frame = pane.container.getBoundingClientRect();
  const offsetX = Math.max(0, Math.min(view.viewport.width, frame.left + pane.container.clientLeft - page.left - view.div.clientLeft));
  const offsetY = Math.max(0, Math.min(view.viewport.height, frame.top + pane.container.clientTop - page.top - view.div.clientTop));
  const [x, y] = view.getPagePoint(offsetX, offsetY);
  return { page: index + 1, x, y };
}

export function createBookmarks({ positionOf, jumpToOutline, notify, mutateDocument, savePending, dirtyDocuments, isFileBusy, onEditorChange }) {
  const $ = selector => document.querySelector(selector);
  const dialog = $('#bookmarks-dialog'), list = $('#outline-list'), newTitle = $('#bookmark-title');
  const panes = new Set(), expanded = new Map();
  let current = null, target = null, captured = null, renderedDoc = null;
  let rename = null, parent = null, deleting = null, job = null, message = '';

  function bind(pane) {
    panes.add(pane);
    pane.root.querySelector('.bookmarks-toggle').addEventListener('click', () => show(pane));
  }
  async function load(pane) {
    const doc = pane.doc, button = pane.root.querySelector('.bookmarks-toggle');
    pane.bookmarksReady = false;
    button.disabled = true;
    try {
      const outline = await readPdfBookmarks(doc);
      if (pane.doc !== doc) return;
      pane.pdfOutline = outline.items;
      pane.canEditBookmarks = outline.canEdit;
      pane.outlineError = outline.reason || '';
      pane.bookmarksReady = true;
    } catch (error) {
      if (pane.doc !== doc) return;
      pane.pdfOutline = [];
      pane.canEditBookmarks = false;
      pane.outlineError = `无法读取 PDF 书签：${error.message}`;
    }
    button.querySelector('.bookmark-count').textContent = bookmarkCount(pane.pdfOutline);
    button.disabled = false;
  }

  function show(pane) {
    if (dialog.open || !pane.doc || pane.loading || isFileBusy()) return;
    current = pane;
    target = { key: pane.documentKey, path: pane.path, name: pane.name };
    captured = readingPoint(pane, positionOf(pane));
    rename = parent = deleting = null; message = ''; expanded.clear();
    newTitle.value = '';
    newTitle.placeholder = `第 ${captured.page} 页`;
    $('#bookmarks-heading').textContent = `${pane.label}书签`;
    $('#bookmarks-document').textContent = pane.name;
    render(); dialog.showModal(); updateSaveState();
  }

  function editorChanges() {
    if (!target || (!rename && !newTitle.value.trim())) return null;
    if (rename && rename.value === rename.title) return null;
    return target;
  }
  function updateSaveState() {
    if (!dialog.open) return;
    const locked = !!job || isFileBusy(), files = dirtyDocuments();
    const writable = current?.documentKey === target?.key && current?.canEditBookmarks;
    dialog.inert = locked;
    newTitle.disabled = !writable || !!rename || locked;
    $('#bookmark-add-form button').disabled = newTitle.disabled;
    $('#bookmark-save').disabled = locked || !files.length;
    const status = message || current?.outlineError || (files.length ? `${files.length} 份 PDF 待保存` : '');
    $('#bookmark-status').textContent = status;
  }
  function editorChanged() {
    deleting = null;
    $('#bookmark-confirmation').hidden = true;
    message = ''; onEditorChange();
  }
  newTitle.addEventListener('input', editorChanged);

  function documentsChanged() {
    if (!dialog.open || !target) return;
    const pane = [current, ...panes].find(p => p?.documentKey === target.key && p.doc && !p.loading);
    if (pane) {
      current = pane;
      if (renderedDoc !== pane.doc) { deleting = null; render(); }
    } else if (![...panes].some(p => p.loading) && !editorChanges()) {
      dialog.close();
    }
  }
  function matches(keys) { return target && (!keys || keys.has(target.key)); }
  function resetEditor() {
    newTitle.value = '';
    rename = parent = deleting = null;
  }
  function discardEditor(keys) {
    if (!matches(keys)) return;
    resetEditor(); message = ''; render(); onEditorChange();
  }
  function applyEditor(keys) {
    if (!matches(keys) || !editorChanges()) return Promise.resolve(true);
    if (rename) {
      const title = rename.value.trim();
      if (!title) {
        message = '请输入书签名称，或取消重命名。';
        updateSaveState(); return Promise.resolve(false);
      }
      return commit({ type: 'rename', id: rename.id, title });
    }
    return add();
  }
  function add() {
    return commit({ type: 'add', title: newTitle.value.trim() || newTitle.placeholder, ...captured, parentId: parent?.id });
  }
  function commit(change) {
    if (job || !current?.canEditBookmarks || current.documentKey !== target?.key) return Promise.resolve(false);
    const group = { ...target, doc: current.doc, pane: current };
    job = Promise.resolve().then(async () => {
      const warning = await mutateDocument(group, change);
      if (change.parentId) expanded.set(change.parentId, true);
      resetEditor();
      message = warning || '';
      if (warning) notify(warning);
      return true;
    }).catch(error => {
      message = `书签修改失败：${error.message}`; notify(message); return false;
    }).finally(() => {
      job = null; render(); onEditorChange();
    });
    onEditorChange();
    return job;
  }
  async function leave(destination) {
    if (job || isFileBusy() || !await applyEditor()) return;
    const pane = current;
    dialog.close();
    if (destination) {
      try { await jumpToOutline(pane, destination); }
      catch (error) { notify(`无法跳转到此书签：${error.message}`); }
    }
  }
  dialog.querySelector('.dialog-close').addEventListener('click', () => leave());
  dialog.addEventListener('cancel', event => { event.preventDefault(); void leave(); });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    resetEditor(); target = current = renderedDoc = null; dialog.inert = false; onEditorChange();
  });

  function button(label, style, handler) {
    const node = document.createElement('button');
    node.type = 'button'; node.className = style; node.textContent = label;
    node.addEventListener('click', handler);
    return node;
  }
  function startAction(action) {
    if (isFileBusy() || job) return;
    if (editorChanges()) {
      message = rename ? '请先完成或取消重命名。' : '请先添加正在输入的书签，或清空名称。';
      updateSaveState(); (rename ? list.querySelector('.bookmark-edit input') : newTitle)?.focus();
      return;
    }
    rename = parent = deleting = null; message = '';
    action(); render(); onEditorChange();
  }
  function renameForm(item) {
    const form = document.createElement('form'); form.className = 'bookmark-edit';
    const input = document.createElement('input');
    input.value = rename.value; input.required = true;
    input.setAttribute('aria-label', '新书签名称');
    input.addEventListener('input', () => { rename.value = input.value; editorChanged(); });
    const done = document.createElement('button'); done.type = 'submit'; done.textContent = '完成';
    const cancel = button('取消', 'bookmark-cancel-rename', () => discardEditor());
    form.append(input, done, cancel);
    form.addEventListener('submit', async event => {
      event.preventDefault(); rename.value = input.value;
      if (rename.value === item.title) discardEditor();
      else await applyEditor();
    });
    return form;
  }
  function render() {
    if (!current || !target) return;
    renderedDoc = current.doc;
    const scroll = list.scrollTop;
    list.replaceChildren();
    const items = current.pdfOutline || [];
    if (!items.length) {
      const empty = document.createElement('p'); empty.className = 'muted';
      empty.textContent = current.bookmarksReady ? '此 PDF 暂无书签。' : '书签目录不可用。';
      list.append(empty);
    }
    const groups = [{ items, container: list, prefix: '' }];
    while (groups.length) {
      const { items, container, prefix } = groups.pop();
      if (!items.length) continue;
      const tree = document.createElement('ul'); tree.className = 'outline-tree'; container.append(tree);
      items.forEach((item, index) => {
        // Read-only outlines with malformed references still have navigable rows.
        const id = item.id || `${prefix}/${index}`, label = item.title || '未命名书签';
        const entry = document.createElement('li'), row = document.createElement('div');
        row.className = 'outline-row'; row.dataset.id = id; entry.append(row); tree.append(entry);
        const hasChildren = !!item.items?.length, open = expanded.get(id) ?? item.count > 0;
        const toggle = button(hasChildren ? (open ? '▾' : '▸') : '·', 'outline-toggle', () => {
          expanded.set(id, !open); render();
          list.querySelector(`.outline-row[data-id="${CSS.escape(id)}"] .outline-toggle`)?.focus();
        });
        toggle.disabled = !hasChildren;
        toggle.setAttribute('aria-label', `${open ? '折叠' : '展开'} ${label}`);
        if (hasChildren) toggle.setAttribute('aria-expanded', String(open));
        row.append(toggle);
        if (rename && rename.id === id) row.append(renameForm(item));
        else {
          const jump = button(label, 'outline-jump', () => item.dest ? leave(item.dest) : toggle.click());
          jump.disabled = !item.dest && !hasChildren;
          if (!item.dest) jump.title = hasChildren ? '展开或折叠下级书签' : '此书签没有文档内跳转目标';
          if (item.bold) jump.style.fontWeight = 'bold';
          if (item.italic) jump.style.fontStyle = 'italic';
          if (item.color?.length === 3 && item.color.some(value => value !== 0)) jump.style.color = `rgb(${item.color.join(',')})`;
          row.append(jump);
          if (current.canEditBookmarks && item.id) {
            const child = button('添加子书签', 'bookmark-action bookmark-add-child', () => {
              startAction(() => { parent = item; });
              if (parent === item) newTitle.focus();
            });
            const edit = button('重命名', 'bookmark-action bookmark-rename', () => {
              startAction(() => { rename = { id, title: item.title, value: item.title }; });
              if (rename?.id === id) { const input = list.querySelector('.bookmark-edit input'); input?.focus(); input?.select(); }
            });
            const remove = button('删除', 'bookmark-action bookmark-delete danger', () => {
              startAction(() => { deleting = item; });
              if (deleting === item) $('#bookmark-delete-cancel').focus();
            });
            row.append(child, edit, remove);
          }
        }
        if (hasChildren && open) groups.push({ items: item.items, container: entry, prefix: id });
      });
    }
    list.scrollTop = scroll;
    $('#bookmark-parent-choice').hidden = !parent;
    $('#bookmark-parent-choice span').textContent = parent ? `添加到「${parent.title}」下` : '';
    $('#bookmark-confirmation').hidden = !deleting;
    if (deleting) {
      const children = bookmarkCount(deleting.items || []);
      $('#bookmark-delete-message').textContent = children ?
        `删除「${deleting.title}」及其全部 ${children} 个子书签？` : `删除「${deleting.title}」？`;
    }
    updateSaveState();
  }
  $('#bookmark-add-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!isFileBusy() && !rename) void add();
  });
  $('#bookmark-root').addEventListener('click', () => { parent = null; render(); newTitle.focus(); });
  $('#bookmark-delete-cancel').addEventListener('click', () => { deleting = null; render(); });
  $('#bookmark-delete-confirm').addEventListener('click', () => {
    if (deleting && !isFileBusy()) void commit({ type: 'delete', id: deleting.id });
  });
  $('#bookmark-save').addEventListener('click', async () => {
    if (isFileBusy() || job) return;
    message = '';
    const ok = await savePending();
    message = ok ? '已保存。' : message || $('#status').textContent;
    updateSaveState();
  });
  return { bind, load, editorChanges, applyEditor, discardEditor, updateSaveState, documentsChanged,
    whenIdle: () => job || Promise.resolve(), get isBusy() { return !!job; } };
}
