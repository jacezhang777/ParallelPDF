// Install a small adapter in the pinned PDF.js worker. It uses PDF.js's object
// model, xref and encrypted incremental writer, including for outside editors' marks.
const fs = require('node:fs');
const { installOutlineHandlers } = require('./pdf-outline-worker.cjs');

function installMarkupHandlers(handler, getManager) {
  const labels = {
    Text: '便笺', Highlight: '高亮', Underline: '下划线', Squiggly: '波浪线', StrikeOut: '删除线',
    FreeText: '自由文本', Ink: '墨迹', Stamp: '图章', Square: '矩形', Circle: '椭圆',
    Polygon: '多边形', PolyLine: '折线', Line: '线段', Caret: '插入符', FileAttachment: '文件附件',
    Sound: '声音批注', Redact: '密文标记'
  };
  const decode = value => typeof value === 'string' ? stringToPDFString(value) : '';
  let indexPromise;

  // The bundled text editor regenerates a simple, left-aligned Helvetica appearance.
  // Keep other fonts, painted shapes, callouts, rich text and complex layouts intact.
  const plainTextOps = new Set([
    OPS.save, OPS.restore, OPS.transform, OPS.rectangle, OPS.clip, OPS.endPath,
    OPS.beginText, OPS.endText, OPS.setFont, OPS.setLeading, OPS.setCharSpacing, OPS.moveText, OPS.setLeadingMoveText,
    OPS.setTextMatrix, OPS.nextLine, OPS.showText, OPS.showSpacedText, OPS.setStrokeGray,
    OPS.setFillGray, OPS.setFillRGBColor, OPS.setStrokeRGBColor, OPS.setLineWidth
  ]);
  function simpleFreeTextStyle(dict, xref) {
    const da = dict.get('DA');
    if (typeof da !== 'string' || dict.has('RC') || dict.has('DS') || dict.get('Q') ||
        dict.get('Rotate') || dict.getArray('RD')?.some(n => n !== 0) || dict.getArray('C')?.length ||
        dict.getArray('Border')?.[2] || dict.get('BS')?.get?.('W') || dict.has('BE') ||
        (dict.has('IT') && !isName(dict.get('IT'), 'FreeText')) || (dict.get('CA') ?? 1) !== 1) return null;
    const style = parseDefaultAppearance(da);
    if (!['Helv', 'Helvetica'].includes(style.fontName) || !style.fontSize) return null;
    const ap = dict.get('AP');
    if (!ap) return style;
    if (!(ap instanceof Dict) || ap.has('R') || ap.has('D')) return null;
    const stream = ap.get('N');
    if (!(stream instanceof BaseStream) || stream.dict.has('Group')) return null;
    const fonts = stream.dict.get('Resources')?.get?.('Font');
    let usedSize = null;
    stream.reset();
    try {
      const preprocessor = new EvaluatorPreprocessor(stream, xref);
      const op = { fn: 0, args: [] };
      while (true) {
        op.args.length = 0;
        if (!preprocessor.read(op)) break;
        if (!plainTextOps.has(op.fn)) return null;
        if (op.fn === OPS.setCharSpacing && op.args[0] !== 0) return null;
        if (op.fn === OPS.setFont) {
          const font = fonts?.get?.(op.args[0]?.name);
          if (!(font instanceof Dict) || !isName(font.get('BaseFont'), 'Helvetica') ||
              !(op.args[1] > 0 && op.args[1] <= style.fontSize + 0.01) ||
              (usedSize !== null && op.args[1] !== usedSize)) return null;
          usedSize = op.args[1];
        }
      }
      return usedSize !== null ? style : null;
    } finally { stream.reset(); }
  }

  function inspectEntry(page, index, entry) {
      const dict = page.xref.fetchIfRef(entry);
      if (!(dict instanceof Dict)) return null;
      const type = dict.get('Subtype')?.name;
      const reply = dict.getRaw('IRT');
      const parent = dict.getRaw('Parent');
      if (!Object.hasOwn(labels, type) && type !== 'Popup' && !(reply instanceof Ref)) return null;
      const indirect = entry instanceof Ref;
      const id = indirect ? entry.toString() : 'direct-' + page.pageIndex + '-' + index;
      const flags = dict.get('F') || 0;
      const locked = flags & (AnnotationFlag.READONLY | AnnotationFlag.LOCKED | AnnotationFlag.LOCKEDCONTENTS);
      const group = isName(dict.get('RT'), 'Group');
      let reason = !indirect ? '此批注缺少独立的 PDF 对象编号。' :
        locked ? '此批注在 PDF 中已锁定。' : group ? '此批注属于一个组合标注。' : '';
      const hasAppearance = dict.has('AP');
      const quads = dict.getArray('QuadPoints');
      const validQuads = Array.isArray(quads) && quads.length && quads.length % 8 === 0 && quads.every(Number.isFinite);
      const rgb = getRgbColor(dict.getArray('C'), null);
      const rich = dict.has('RC') ? XFAFactory.getRichTextAsHtml(dict.get('RC')) : null;
      const note = decode(dict.get('Contents')) || rich?.str || '';
      const style = type === 'FreeText' && simpleFreeTextStyle(dict, page.xref);
      const editable = !reason && (type !== 'FreeText' || !!style) && type !== 'Redact';
      const deletable = !reason && !dict.has('StructParent');
      if (!reason && type === 'FreeText' && !style) reason = '此自由文本使用特殊字形、外观或排版，可查看或删除。';
      if (!reason && type === 'Redact') reason = '密文标记可查看或删除。';
      if (!reason && !deletable) reason = '此批注与 PDF 的辅助阅读结构关联，可编辑但无法删除。';
      const ap = dict.get('AP');
      const normal = !hasAppearance || (ap instanceof Dict && !ap.has('R') && !ap.has('D') && ap.get('N') instanceof BaseStream);
      const colorEditable = editable && normal && (type === 'Highlight' && validQuads || type === 'Text' && !hasAppearance);
      const popup = dict.getRaw('Popup');
      const rect = dict.getArray('Rect');
      return {
        id, page: page.pageIndex + 1, index, subtype: type, label: labels[type], note,
        subject: decode(dict.get('Subj')), rgb: rgb && Array.from(rgb),
        rect: Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite) ? rect : null,
        quads: validQuads ? quads : null, editable, deletable,
        colorEditable: !!colorEditable, readOnlyReason: reason, reply: reply instanceof Ref ? reply.toString() : null,
        parent: parent instanceof Ref ? parent.toString() : null,
        popup: popup instanceof Ref ? popup.toString() : null,
      };
  }

  function inspectPage(page) {
    const records = [];
    for (const [index, entry] of page.annotations.entries()) {
      try {
        const record = inspectEntry(page, index, entry);
        if (record) records.push(record);
      } catch (error) {
        if (error instanceof MissingDataException) throw error;
        warn('ParallelPDF: 无法读取第 ' + (page.pageIndex + 1) + ' 页第 ' + (index + 1) + ' 个批注：' + error);
      }
    }
    return records;
  }

  async function collect() {
    const pdfManager = getManager();
    const pages = await pdfManager.ensureDoc('numPages');
    const records = [];
    for (let first = 0; first < pages; first += 32) {
      const batch = [];
      for (let i = first; i < Math.min(first + 32, pages); i++) {
        batch.push(pdfManager.getPage(i).then(page => pdfManager.ensure({ inspectPage }, 'inspectPage', [page])));
      }
      for (const list of await Promise.all(batch)) records.push(...list);
    }
    const replies = new Set(records.map(item => item.reply).filter(Boolean));
    const ids = new Set(), repeated = new Set();
    for (const item of records) {
      if (ids.has(item.id)) repeated.add(item.id);
      ids.add(item.id);
    }
    for (const item of records) {
      if (repeated.has(item.id)) {
        item.editable = item.deletable = item.colorEditable = false;
        item.readOnlyReason = '多个位置共用同一个批注对象。';
      } else if (replies.has(item.id)) {
        item.deletable = false;
        item.readOnlyReason ||= '此批注有回复，请先处理回复再删除。';
      }
    }
    return records;
  }

  function index() {
    indexPromise ??= collect().catch(error => { indexPromise = null; throw error; });
    return indexPromise;
  }
  function certificationRestriction(xref) {
    const catalog = xref.getCatalogObj();
    if (!catalog.has('Perms')) return '';
    const invalid = '无法确认此 PDF 的认证权限，标注仅供查看。';
    const perms = catalog.get('Perms');
    if (!(perms instanceof Dict)) return invalid;
    if (!perms.has('DocMDP')) return '';
    const signature = perms.get('DocMDP');
    const references = signature instanceof Dict && signature.getArray('Reference');
    if (!Array.isArray(references) ||
        !references.every(ref => ref instanceof Dict && ref.get('TransformMethod') instanceof Name)) return invalid;
    const transforms = references.filter(ref => isName(ref.get('TransformMethod'), 'DocMDP'));
    if (transforms.length !== 1) return invalid;
    const params = transforms[0].get('TransformParams');
    if (!(params instanceof Dict)) return invalid;
    // ISO 32000-1, table 254: P defaults to 2. Only P=3 allows annotation changes.
    const level = params.has('P') ? params.get('P') : 2;
    if (level === 3) return '';
    if (level === 1 || level === 2) return '此 PDF 的认证签名禁止修改标注。';
    return invalid;
  }
  async function readOnlyReason() {
    const manager = getManager();
    const [permissions, pureXfa, xref] = await Promise.all([
      manager.ensureCatalog('permissions'), manager.ensureDoc('isPureXfa'), manager.ensureDoc('xref')
    ]);
    if (permissions && !permissions.has(PermissionFlag.MODIFY_ANNOTATIONS)) return '此 PDF 的权限设置禁止修改标注。';
    if (pureXfa) return '此 XFA 表单不支持写入 PDF 标注。';
    try {
      return await manager.ensure({ certificationRestriction }, 'certificationRestriction', [xref]);
    } catch (error) {
      warn('ParallelPDF: 无法读取 PDF 认证权限：' + error);
      return '无法确认此 PDF 的认证权限，标注仅供查看。';
    }
  }
  handler.on('ParallelPDFMarkup', async () => {
    const [items, restriction] = await Promise.all([index(), readOnlyReason()]);
    return { items: items.filter(item => item.label), restriction };
  });

  async function applyMarkupChanges(operation, xref, changes) {
    const records = await index();
    const byId = new Map(records.filter(item => item.label).map(item => [item.id, item]));
    if (operation.type === 'update') {
      const item = byId.get(operation.id);
      if (!item?.editable) throw new Error(item?.readOnlyReason || '此批注无法编辑。');
      const ref = Ref.fromString(item.id);
      const dict = (await xref.fetchAsync(ref)).clone();
      if (operation.note !== item.note) {
        if (typeof operation.note !== 'string') throw new Error('批注内容无效。');
        if (item.subtype === 'FreeText') {
          const style = simpleFreeTextStyle(dict, xref);
          if (!style) throw new Error('无法保留此自由文本的外观。');
          const page = await getManager().getPage(item.page - 1);
          const task = new WorkerTask('ParallelPDF: free text');
          startWorkerTask(task);
          try {
            const appearance = await FreeTextAnnotation.createNewAppearanceStream({
              color: style.fontColor, fontSize: style.fontSize, rect: dict.getArray('Rect'),
              rotation: 0, value: operation.note.replace(/\r\n?/g, '\n')
            }, xref, { evaluator: page._createPartialEvaluator(handler), task });
            if (!appearance) throw new Error('此自由文本的原字体不包含输入的字符，无法保存新的文字外观。');
            const ap = new Dict(xref), apRef = xref.getNewTemporaryRef();
            changes.put(apRef, { data: appearance });
            ap.set('N', apRef);
            dict.set('AP', ap);
          } finally { finishWorkerTask(task); }
        }
        dict.set('Contents', stringToAsciiOrUTF16BE(operation.note));
        dict.delete('RC');
      }
      if (operation.rgb) {
        const rgb = operation.rgb;
        if (!item.colorEditable || !Array.isArray(rgb) || rgb.length !== 3 ||
            !rgb.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) throw new Error('此批注的外观不支持更改颜色。');
        dict.set('C', getPdfColorArray(rgb));
        if (item.subtype === 'Highlight') {
          const outlines = [];
          for (let i = 0; i < item.quads.length; i += 8) {
            const q = item.quads.slice(i, i + 8);
            // PDF markup commonly uses Z order. Sort around the center, also
            // accepting counterclockwise quads from other writers.
            const points = [[q[0],q[1]], [q[2],q[3]], [q[4],q[5]], [q[6],q[7]]];
            const cx = points.reduce((sum, p) => sum + p[0], 0) / 4, cy = points.reduce((sum, p) => sum + p[1], 0) / 4;
            points.sort((a,b) => Math.atan2(a[1]-cy,a[0]-cx) - Math.atan2(b[1]-cy,b[0]-cx));
            outlines.push(points.flat());
          }
          const appearance = await HighlightAnnotation.createNewAppearanceStream({
            color: rgb, rect: dict.getArray('Rect'), opacity: dict.get('CA') ?? 1, outlines
          }, xref);
          const ap = new Dict(xref), apRef = xref.getNewTemporaryRef();
          changes.put(apRef, { data: appearance });
          ap.set('N', apRef);
          dict.set('AP', ap);
        }
      }
      dict.set('M', 'D:' + getModificationDate());
      changes.put(ref, { data: dict });
      return;
    }
    if (operation.type !== 'delete' || !operation.ids?.length) throw new Error('无效的标注操作。');
    const removed = new Set(operation.ids);
    for (const id of removed) {
      const item = byId.get(id);
      if (!item?.deletable) throw new Error(item?.readOnlyReason || '此批注无法删除。');
    }
    const pages = new Map();
    const removedPopups = new Set([...removed].map(id => byId.get(id).popup).filter(Boolean));
    for (const item of records) if (!removed.has(item.id)) removedPopups.delete(item.popup);
    for (const item of records) {
      const ownedPopup = item.subtype === 'Popup' &&
        (item.parent ? removed.has(item.parent) : removedPopups.has(item.id));
      if (!removed.has(item.id) && !ownedPopup) continue;
      if (!pages.has(item.page)) pages.set(item.page, new Set());
      pages.get(item.page).add(item.index);
    }
    for (const [number, indices] of pages) {
      const page = await getManager().getPage(number - 1);
      const dict = page.pageDict.clone();
      dict.set('Annots', page.annotations.filter((entry, i) => !indices.has(i)));
      changes.put(page.ref, { data: dict });
    }
  }
  return { applyMarkupChanges, readOnlyReason };
}

// Fail at build time when PDF.js upgrades change an integration point.
function patchWorker(workerPath) {
  let source = fs.readFileSync(workerPath, 'utf8');
  function replaceOnce(anchor, replacement) {
    if (source.indexOf(anchor) === -1 || source.indexOf(anchor) !== source.lastIndexOf(anchor)) {
      throw new Error('PDF.js 批注接口与当前构建版本不符：' + anchor);
    }
    source = source.replace(anchor, () => replacement);
  }
  const save = 'handler.on("SaveDocument", async function ({';
  replaceOnce(save, 'const parallelMarkup = (' + installMarkupHandlers.toString() + ')(handler, () => pdfManager);\n    ' +
    'const applyParallelOutline = (' + installOutlineHandlers.toString() + ')(handler, () => pdfManager);\n    ' + save);
  const outlineItem = 'const outlineItem = {\n        action: data.action,';
  replaceOnce(outlineItem, 'const outlineItem = {\n        id: i.obj.toString(),\n        action: data.action,');
  const ready = 'const [stream, acroForm, acroFormRef, startXRef, xref, _structTreeRoot] = await Promise.all(globalPromises);';
  replaceOnce(ready, ready + '\n      if (newAnnotationsByPage || annotationStorage?.has("parallelpdf:mutation")) {' +
    '\n        const reason = await parallelMarkup.readOnlyReason();' +
    '\n        if (reason) throw new Error(reason);' +
    '\n      }' +
    '\n      if (annotationStorage?.has("parallelpdf:mutation")) await parallelMarkup.applyMarkupChanges(annotationStorage.get("parallelpdf:mutation"), xref, changes);' +
    '\n      if (annotationStorage?.has("parallelpdf:outline")) await applyParallelOutline(annotationStorage.get("parallelpdf:outline"), xref, changes);');
  // Editing only the catalog's outline needs no page-annotation or form save pass.
  const savePages = 'promises.push(pdfManager.ensureDoc("serializeXfaData", [annotationStorage]));\n      } else {';
  replaceOnce(savePages, savePages.replace('} else {', '} else if (!(annotationStorage?.size === 1 && annotationStorage.has("parallelpdf:outline"))) {'));
  const highlight = 'const highlight = oldAnnotation || new Dict(xref);';
  replaceOnce(highlight, highlight + '\n    if (annotation.parallelQuote) highlight.set("Subj", stringToAsciiOrUTF16BE(annotation.parallelQuote));');
  fs.writeFileSync(workerPath, source);
}
module.exports = { patchWorker };
