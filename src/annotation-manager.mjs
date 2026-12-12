const palette = { yellow: '#ffda40', green: '#70db99', blue: '#73bafa', pink: '#fa91b7' };

export function createAnnotationManager({ getPanes, getActivePane, mutateDocument, saveCopy, reloadDocuments, jumpTo, notify, onIdle, onEditorChange, isFileBusy }) {
  const $ = selector => document.querySelector(selector);
  const panel = $('#annotations-panel'), editor = $('#annotation-editor');
  const noteField = $('#annotation-note'), colorField = $('#annotation-color');
  const filter = $('#annotation-document-filter'), colorFilter = $('#annotation-color-filter');
  const confirmation = $('#annotation-delete-confirm'), selected = new Map();
  let library = [], pendingDelete = [], draft = null, busy = false, preferredPane = null;
  let idle = Promise.resolve();

  function groupFor(pane) {
    return { pane, doc: pane.doc, key: pane.documentKey, path: pane.path, name: pane.name, items: pane.annotationRecords };
  }
  function clearSelection() {
    selected.clear(); pendingDelete = []; confirmation.hidden = true;
  }
  function refreshLibrary() {
    const previous = filter.value, previousColor = colorFilter.value;
    const panes = [preferredPane, getActivePane(), ...getPanes()];
    const docs = new Map();
    for (const pane of panes) if (pane?.doc && !pane.loading && !docs.has(pane.documentKey)) docs.set(pane.documentKey, groupFor(pane));
    library = [...docs.values()];
    filter.replaceChildren(new Option('全部文档', 'all'));
    for (const group of library) {
      const option = new Option(`${group.name}（${group.items.length}）`, group.key);
      option.title = group.path; filter.add(option);
    }
    filter.value = docs.has(previous) ? previous : 'all';
    colorFilter.querySelectorAll('[data-native-color]').forEach(option => option.remove());
    for (const color of new Set(library.flatMap(group => group.items.map(item => item.color)))) {
      if (!/^#[\da-f]{6}$/i.test(color)) continue;
      const option = new Option(color, color); option.dataset.nativeColor = ''; colorFilter.add(option);
    }
    colorFilter.value = [...colorFilter.options].some(option => option.value === previousColor) ? previousColor : 'all';
    clearSelection();
  }
  function matching() {
    const query = $('#annotation-search').value.trim().toLocaleLowerCase();
    return library.filter(group => filter.value === 'all' || group.key === filter.value).map(group => ({
      ...group, items: group.items.filter(item => (colorFilter.value === 'all' || item.color === colorFilter.value) &&
        (!query || [group.name, item.text, item.note, item.subtype].join(' ').toLocaleLowerCase().includes(query)))
    }));
  }
  function canDelete(group, item) { return group.pane.canAnnotate && item.deletable; }
  function selectionCount() {
    $('#annotation-delete-selected').disabled = busy || !selected.size;
    $('#annotation-delete-selected').textContent = selected.size ? `删除所选（${selected.size}）` : '删除所选';
    const count = matching().reduce((n, group) => n + group.items.filter(item => canDelete(group, item)).length, 0);
    const all = $('#annotation-select-all');
    all.disabled = busy || !count; all.checked = count > 0 && selected.size === count;
    all.indeterminate = selected.size > 0 && selected.size < count;
  }
  function askDelete(entries) {
    pendingDelete = [...entries];
    $('#annotation-delete-message').textContent = `移除所选 ${pendingDelete.length} 条标注？点击顶部「保存」后生效。`;
    confirmation.hidden = !pendingDelete.length;
  }
  function button(label, className, callback) {
    const element = document.createElement('button');
    element.type = 'button'; element.className = className; element.textContent = label;
    element.addEventListener('click', callback); return element;
  }
  function renderList() {
    const list = $('#annotation-list'); list.replaceChildren();
    const groups = matching(), total = library.reduce((sum, group) => sum + group.items.length, 0);
    const shown = groups.reduce((sum, group) => sum + group.items.length, 0);
    $('#annotation-summary').textContent = `显示 ${shown} / ${total} 条 · ${library.length} 份 PDF`;
    if (!shown) {
      const empty = document.createElement('p'); empty.className = 'muted';
      empty.textContent = !library.length ? '打开 PDF 后，这里会列出文件内的批注。' :
        groups.some(group => group.pane.annotationError) ? '部分批注读取失败，请刷新或重新打开 PDF。' :
        total ? '没有符合筛选条件的标注。' : '当前 PDF 中没有批注。选中正文可以添加高亮或批注。';
      list.append(empty);
    }
    for (const group of groups) {
      // Keep the copy action available after the final annotation is removed.
      if (!group.items.length && ($('#annotation-search').value.trim() || colorFilter.value !== 'all')) continue;
      const heading = document.createElement('div'); heading.className = 'annotation-group';
      const name = document.createElement('strong'); name.textContent = group.name;
      const path = document.createElement('small'); path.textContent = group.path;
      const copy = button('另存 PDF 副本', 'annotation-export', () => action(() => saveCopy(group)));
      copy.dataset.key = group.key;
      const actions = document.createElement('div'); actions.className = 'annotation-file-actions'; actions.append(copy);
      heading.append(name, path, actions); list.append(heading);
      for (const item of [...group.items].sort((a, b) => a.position - b.position)) {
        const row = document.createElement('div'); row.className = 'annotation-row'; row.dataset.id = item.id; row.dataset.key = group.key;
        const key = group.key + ':' + item.id;
        const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.className = 'annotation-select';
        checkbox.setAttribute('aria-label', `选择第 ${item.page} 页标注`); checkbox.checked = selected.has(key);
        checkbox.disabled = !canDelete(group, item);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) selected.set(key, { group, item }); else selected.delete(key);
          askDelete([]); selectionCount();
        });
        const jump = button('', 'annotation-jump', () => jumpTo(group.pane, item.position));
        jump.style.borderLeftColor = palette[item.color] || item.color || '#94a0a5';
        const quote = document.createElement('strong'); quote.textContent = item.text || item.subtype;
        const note = document.createElement('span'); note.textContent = item.note || '无批注文字';
        const page = document.createElement('small'); page.textContent = `第 ${item.page} 页 · 点击跳转`;
        if (!item.editable && !item.deletable) page.textContent += ' · 只读';
        jump.title = item.readOnlyReason || item.typeLabel || '';
        jump.append(quote, note, page);
        const edit = button('编辑', 'annotation-edit', () => editItem(group, item));
        edit.disabled = !group.pane.canAnnotate || !item.editable;
        const remove = button('删除', 'annotation-delete danger', () => askDelete([{ group, item }]));
        remove.disabled = !canDelete(group, item);
        if (item.readOnlyReason) { edit.title = item.readOnlyReason; remove.title = item.readOnlyReason; }
        const controls = document.createElement('div'); controls.className = 'annotation-entry-actions'; controls.append(edit, remove);
        const body = document.createElement('div'); body.className = 'annotation-entry-content'; body.append(jump, controls);
        row.append(checkbox, body); list.append(row);
      }
    }
    selectionCount();
  }
  function editorChanges() {
    if (!draft) return null;
    const { original, isNew, group } = draft;
    if (!isNew && noteField.value === (original.note || '') && colorField.value === (original.color || '')) return null;
    return { key: group.key, name: group.name, path: group.path };
  }
  function canLeaveEditor() {
    if (!editorChanges()) return true;
    notify('批注还在编辑，请先点「完成」或「取消」。'); noteField.focus(); return false;
  }
  function listView() {
    draft = null; editor.hidden = true; $('#annotations-list-panel').hidden = false;
    $('#annotations-heading').textContent = '全部标注管理';
    $('#annotations-document').textContent = '当前打开的 PDF 文件';
    refreshLibrary(); renderList(); onEditorChange();
  }
  function closePanel() { panel.hidden = true; editor.hidden = true; draft = null; clearSelection(); onEditorChange(); }
  function open(pane = null) {
    if (busy || isFileBusy() || !canLeaveEditor()) return;
    preferredPane = pane; panel.hidden = false; panel.setAttribute('aria-busy', 'false');
    $('#annotation-search').value = ''; colorFilter.value = 'all'; listView();
    filter.value = pane?.documentKey || 'all'; renderList();
  }
  function editItem(value, item, isNew = false) {
    if (busy || isFileBusy() || !canLeaveEditor()) return;
    const group = value.pane ? value : groupFor(value);
    if (!group.pane.canAnnotate || (!isNew && !item.editable)) return;
    const backToList = !panel.hidden;
    draft = { group, original: item, isNew, backToList };
    panel.hidden = false; $('#annotations-heading').textContent = isNew ? '添加 PDF 批注' : '编辑 PDF 批注';
    $('#annotations-document').textContent = group.name;
    populateEditor(item, isNew);
    confirmation.hidden = true; $('#annotations-list-panel').hidden = true; editor.hidden = false;
    onEditorChange();
    (noteField.disabled ? colorField : noteField).focus();
  }
  function populateEditor(item, isNew) {
    $('#annotation-quote').textContent = item.text || item.subtype;
    noteField.value = item.note || ''; noteField.disabled = !isNew && item.noteEditable === false;
    colorField.querySelector('[data-original]')?.remove();
    const color = item.color || '';
    if (!Object.hasOwn(palette, color)) {
      const option = new Option(color || '无颜色', color); option.dataset.original = ''; colorField.add(option);
    }
    colorField.value = color; colorField.disabled = !isNew && !item.colorEditable;
    colorField.title = colorField.disabled ? '保留该批注在 PDF 中定义的外观' : '';
  }
  async function action(work) {
    if (busy) return false;
    let finished;
    idle = new Promise(resolve => { finished = resolve; });
    busy = true; panel.setAttribute('aria-busy', 'true');
    const controls = [...document.querySelectorAll('#annotations-panel button, #annotations-panel input, #annotations-panel select, #annotations-panel textarea, #selection-tools button, #selection-tools select')];
    const enabled = controls.filter(element => !element.disabled);
    enabled.forEach(element => { element.disabled = true; });
    try { await work(); return true; }
    catch (error) { notify(`标注操作失败：${error.message}`); return false; }
    finally {
      busy = false; panel.setAttribute('aria-busy', 'false');
      enabled.forEach(element => { if (element.isConnected) element.disabled = false; });
      finished(); selectionCount(); onIdle();
    }
  }
  async function saveNew(pane, item) {
    if (isFileBusy() || !canLeaveEditor()) return false;
    return action(async () => {
      if (draft) discardEditor();
      const warning = await mutateDocument(groupFor(pane), { type: 'add', item });
      if (!panel.hidden && editor.hidden) listView();
      notify(warning || '已添加高亮，待保存');
    });
  }
  $('#annotations-close').addEventListener('click', () => { if (!busy && canLeaveEditor()) closePanel(); });
  $('#annotation-refresh').addEventListener('click', () => action(async () => {
    try { await reloadDocuments(); } finally { listView(); }
  }));
  for (const id of ['annotation-search', 'annotation-document-filter', 'annotation-color-filter']) $('#' + id).addEventListener(id === 'annotation-search' ? 'input' : 'change', () => { clearSelection(); renderList(); });
  $('#annotation-select-all').addEventListener('change', event => {
    clearSelection();
    if (event.target.checked) for (const group of matching()) for (const item of group.items) if (canDelete(group, item))
      selected.set(group.key + ':' + item.id, { group, item });
    renderList();
  });
  $('#annotation-delete-selected').addEventListener('click', () => askDelete(selected.values()));
  $('#annotation-bulk-cancel').addEventListener('click', () => askDelete([]));
  $('#annotation-bulk-confirm').addEventListener('click', () => {
    if (confirmation.hidden || !pendingDelete.length) return;
    const documents = new Map();
    for (const { group, item } of pendingDelete) {
      if (!documents.has(group.key)) documents.set(group.key, { group, items: [] });
      documents.get(group.key).items.push(item);
    }
    return action(async () => {
      let count = 0;
      try {
        for (const { group, items } of documents.values()) {
          const warning = await mutateDocument(group, { type: 'delete', items }); count += items.length;
          if (warning) { notify(warning); return; }
        }
        notify(`已移除 ${count} 条标注，待保存`);
      } catch (error) {
        if (count) throw new Error(`已移除的 ${count} 条标注待保存。其余文件：${error.message}`);
        throw error;
      } finally { listView(); }
    });
  });
  function matchesDraft(keys) {
    if (!draft || !keys) return Boolean(draft);
    return typeof keys === 'string' ? keys === draft.group.key : new Set(keys).has(draft.group.key);
  }
  function discardEditor(keys) {
    if (!matchesDraft(keys)) return;
    if (draft.backToList) listView(); else closePanel();
  }
  async function applyEditor(keys) {
    if (!matchesDraft(keys)) return true;
    if (busy) return false;
    if (!editorChanges()) { discardEditor(); return true; }
    const { group, original, isNew } = draft;
    const item = { ...original, note: noteField.value, color: colorField.value || original.color };
    return action(async () => {
      const warning = await mutateDocument(group, { type: isNew ? 'add' : 'update', item });
      discardEditor();
      notify(warning || '批注修改已完成，待保存');
    });
  }
  editor.addEventListener('submit', event => {
    event.preventDefault();
    if (!isFileBusy()) void applyEditor();
  });
  noteField.addEventListener('input', onEditorChange);
  colorField.addEventListener('change', onEditorChange);
  $('#annotation-cancel').addEventListener('click', () => discardEditor());
  function documentsChanged() {
    if (draft) {
      const { group, original, isNew } = draft;
      const panes = getPanes();
      const pane = [group.pane, ...panes].find(p => p.doc && !p.loading && p.documentKey === group.key);
      if (pane && (pane !== group.pane || pane.doc !== group.doc)) {
        // The same PDF can remain in the other pane after this one is replaced.
        draft.group = groupFor(pane);
        if (!busy && !isNew && !editorChanges()) {
          const item = pane.annotationRecords.find(record => record.id === original.id);
          if (item?.editable && pane.canAnnotate) { draft.original = item; populateEditor(item, false); }
          else discardEditor();
        }
      } else if (!pane && !busy && !panes.some(p => p.loading) && !editorChanges()) {
        discardEditor();
      }
    }
    if (!busy && !panel.hidden && editor.hidden) listView();
  }
  return { open, edit: editItem, saveNew, editorChanges, applyEditor, discardEditor, whenIdle: () => idle, get isBusy() { return busy; },
    documentsChanged
  };
}
