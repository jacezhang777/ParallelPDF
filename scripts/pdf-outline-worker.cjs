// Injected into the pinned PDF.js worker, alongside its incremental PDF writer.
function installOutlineHandlers(handler, getManager) {
  let treePromise;
  const invalidTree = () => new Error('此 PDF 的书签目录结构不完整，只能查看。');
  const sameRef = (a, b) => a instanceof Ref && b instanceof Ref && isRefsEqual(a, b);
  function readTree(xref) {
    const catalogRef = xref.trailer.getRaw('Root'), catalog = xref.getCatalogObj();
    if (!(catalogRef instanceof Ref) || !(catalog instanceof Dict)) throw invalidTree();
    const encryption = xref.trailer.get('Encrypt');
    if (encryption) {
      const flags = encryption instanceof Dict && encryption.get('P');
      const revision = encryption instanceof Dict && encryption.get('R');
      // ISO 32000-1 Table 22 assigns bookmark edits to assembly in revision 3+.
      const required = revision >= 3 ? PermissionFlag.ASSEMBLE : PermissionFlag.MODIFY_CONTENTS;
      if (!Number.isInteger(revision) || !Number.isInteger(flags) || !(flags & required)) {
        throw new Error('此 PDF 的权限设置禁止修改书签。');
      }
    }
    if (catalog.get('Perms')?.has?.('DocMDP')) throw new Error('此 PDF 的认证签名限制了书签修改。');
    const nodes = new Map(), outlineRef = catalog.getRaw('Outlines');
    if (outlineRef == null) return { catalog, catalogRef, root: null, nodes };
    if (!(outlineRef instanceof Ref) || sameRef(outlineRef, catalogRef)) throw invalidTree();
    const dict = xref.fetch(outlineRef);
    if (!(dict instanceof Dict) || (dict.has('Type') && !isName(dict.get('Type'), 'Outlines')) ||
        dict.has('Parent') || dict.has('Title')) throw invalidTree();
    const root = { ref: outlineRef, dict, parent: null, expanded: true, visible: 0 };
    const queue = [root];
    // Validate both directions of the links before trusting them for a deletion.
    // An invalid tree remains readable through the normal PDF.js outline viewer.
    for (let offset = 0; offset < queue.length; offset++) {
      const parent = queue[offset];
      let ref = parent.dict.getRaw('First'), previous = null;
      while (ref != null) {
        if (!(ref instanceof Ref) || sameRef(ref, outlineRef) || sameRef(ref, catalogRef) ||
            nodes.has(ref.toString())) throw invalidTree();
        const child = xref.fetch(ref);
        if (!(child instanceof Dict) || typeof child.get('Title') !== 'string' ||
            !sameRef(child.getRaw('Parent'), parent.ref)) throw invalidTree();
        const prev = child.getRaw('Prev');
        if (previous ? !sameRef(prev, previous) : prev != null) throw invalidTree();
        const count = child.get('Count');
        if (count != null && !Number.isInteger(count)) throw invalidTree();
        const node = { ref, dict: child, parent, expanded: !(count < 0), visible: 0 };
        nodes.set(ref.toString(), node);
        queue.push(node);
        previous = ref;
        ref = child.getRaw('Next');
      }
      const last = parent.dict.getRaw('Last');
      if (previous ? !sameRef(last, previous) : last != null) throw invalidTree();
    }
    // /Count describes the items that would be visible when this node is open.
    // The descendants of a collapsed child do not contribute to that count.
    for (let i = queue.length - 1; i > 0; i--) {
      const node = queue[i];
      node.parent.visible += 1 + (node.expanded ? node.visible : 0);
    }
    return { catalog, catalogRef, root, nodes };
  }
  async function getTree() {
    const manager = getManager();
    const xref = await manager.ensureDoc('xref');
    treePromise ??= manager.ensure({ readTree }, 'readTree', [xref]).catch(error => {
      treePromise = null;
      throw error;
    });
    return treePromise;
  }
  handler.on('ParallelPDFOutlineAccess', async () => {
    try { await getTree(); return ''; }
    catch (error) { return error.message; }
  });

  return async function applyOutlineChange(operation, xref, changes) {
    const tree = await getTree();
    const { type, id } = operation;
    const target = tree.nodes.get(id);
    function edit(node) {
      return changes.getOrPutComputed(node.ref, () => ({ data: node.dict.clone() })).data;
    }
    function setLink(dict, key, ref) {
      if (ref) dict.set(key, ref);
      else dict.delete(key);
    }
    function updateCounts(parent, delta) {
      for (let node = parent; node; node = node.parent) {
        const visible = node.visible + delta;
        if (visible) edit(node).set('Count', node.expanded ? visible : -visible);
        else edit(node).delete('Count');
        if (!node.expanded) break;
      }
    }
    if (type === 'delete') {
      if (!target) throw new Error('书签已变化，请重新打开书签列表。');
      const prev = target.dict.getRaw('Prev'), next = target.dict.getRaw('Next');
      if (prev) setLink(edit(tree.nodes.get(prev.toString())), 'Next', next);
      else setLink(edit(target.parent), 'First', next);
      if (next) setLink(edit(tree.nodes.get(next.toString())), 'Prev', prev);
      else setLink(edit(target.parent), 'Last', prev);
      updateCounts(target.parent, -(1 + (target.expanded ? target.visible : 0)));
      return;
    }
    const title = operation.title;
    if (typeof title !== 'string' || !title.trim()) throw new Error('请输入书签名称。');
    if (type === 'rename') {
      if (!target) throw new Error('书签已变化，请重新打开书签列表。');
      edit(target).set('Title', stringToAsciiOrUTF16BE(title));
      return;
    }
    if (type !== 'add') throw new Error('无效的书签操作。');
    const { page, x, y, parentId } = operation;
    const manager = getManager();
    if (!Number.isInteger(page) || page < 1 || page > await manager.ensureDoc('numPages') ||
        (x !== null && !Number.isFinite(x)) || !Number.isFinite(y)) throw new Error('书签的页面位置无效。');
    const pageRef = (await manager.getPage(page - 1)).ref;
    if (!(pageRef instanceof Ref)) throw new Error('目标页面缺少 PDF 对象编号。');
    let parent = tree.root;
    if (parentId != null) {
      parent = tree.nodes.get(parentId);
      if (!parent) throw new Error('上级书签已变化，请重新打开书签列表。');
    }
    if (!parent) {
      const newRoot = new Dict(xref);
      newRoot.set('Type', Name.get('Outlines'));
      parent = { ref: xref.getNewTemporaryRef(), dict: newRoot, parent: null, expanded: true, visible: 0 };
      edit({ ref: tree.catalogRef, dict: tree.catalog }).set('Outlines', parent.ref);
    }
    const ref = xref.getNewTemporaryRef(), item = new Dict(xref);
    item.set('Title', stringToAsciiOrUTF16BE(title));
    item.set('Parent', parent.ref);
    item.set('Dest', [pageRef, Name.get('XYZ'), x, y, null]);
    changes.put(ref, { data: item });
    const prev = parent.dict.getRaw('Last');
    if (prev) {
      item.set('Prev', prev);
      edit(tree.nodes.get(prev.toString())).set('Next', ref);
    } else {
      edit(parent).set('First', ref);
    }
    edit(parent).set('Last', ref);
    updateCounts(parent, 1);
  };
}

module.exports = { installOutlineHandlers };
