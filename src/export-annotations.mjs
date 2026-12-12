import { AnnotationEditorType } from '../node_modules/pdfjs-dist/build/pdf.mjs';

const colors = {
  yellow: [255, 218, 64], green: [112, 219, 153],
  blue: [115, 186, 250], pink: [250, 145, 183]
};

// PDF.js fills appearance polygons with the even-odd rule. Merge overlapping
// selections into solid bands so overlapping character boxes don't leave holes.
function appearanceOutlines(boxes) {
  const ys = [...new Set(boxes.flatMap(box => [box[1], box[3]]))].sort((a, b) => a - b);
  const byBottom = [...boxes].sort((a, b) => a[1] - b[1]);
  const outlines = [];
  let band = [], next = 0;
  for (let i = 1; i < ys.length; i++) {
    const bottom = ys[i - 1], top = ys[i];
    band = band.filter(box => box[3] > bottom);
    const previousCount = band.length;
    while (next < byBottom.length && byBottom[next][1] < top) {
      const box = byBottom[next++];
      if (box[3] > bottom) band.push(box);
    }
    if (band.length > previousCount) band.sort((a, b) => a[0] - b[0]);
    for (let j = 0; j < band.length; j++) {
      const left = band[j][0];
      let right = band[j][2];
      while (j + 1 < band.length && band[j + 1][0] <= right) right = Math.max(right, band[++j][2]);
      outlines.push([left, top, right, top, right, bottom, left, bottom]);
    }
  }
  return outlines;
}

function highlight(page, selection, record) {
  const viewport = page.getViewport({ scale: 1 });
  const boxes = [], quadPoints = [];
  const rect = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { x, y, w, h } of selection) {
    if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 ||
        x + w > 1.000001 || y + h > 1.000001) throw new Error('标注位置超出 PDF 页面范围。');
    const left = x * viewport.width, right = Math.min(1, x + w) * viewport.width;
    const top = y * viewport.height, bottom = Math.min(1, y + h) * viewport.height;
    const tl = viewport.convertToPdfPoint(left, top), tr = viewport.convertToPdfPoint(right, top);
    const bl = viewport.convertToPdfPoint(left, bottom), br = viewport.convertToPdfPoint(right, bottom);
    quadPoints.push(...tl, ...tr, ...bl, ...br);
    const xMin = Math.min(tl[0], br[0]), yMin = Math.min(tl[1], br[1]);
    const xMax = Math.max(tl[0], br[0]), yMax = Math.max(tl[1], br[1]);
    boxes.push([xMin, yMin, xMax, yMax]);
    rect[0] = Math.min(rect[0], xMin); rect[1] = Math.min(rect[1], yMin);
    rect[2] = Math.max(rect[2], xMax); rect[3] = Math.max(rect[3], yMax);
  }
  const value = {
    annotationType: AnnotationEditorType.HIGHLIGHT, pageIndex: page.pageNumber - 1,
    color: colors[record.color], opacity: 0.35, user: 'ParallelPDF',
    rect, quadPoints, outlines: appearanceOutlines(boxes), parallelQuote: record.text
  };
  if (record.note) {
    const [right, top] = [page.view[2] + 1, rect[3]];
    value.popup = { contents: record.note, rect: [right, top - 100, right + 180, top] };
  }
  return value;
}

function colorName(rgb) {
  if (!rgb) return '';
  const palette = Object.keys(colors).find(name => colors[name].every((value, i) => value === rgb[i]));
  return palette || '#' + rgb.map(value => value.toString(16).padStart(2, '0')).join('');
}

function colorBytes(name) {
  if (Object.hasOwn(colors, name)) return colors[name];
  if (/^#[0-9a-f]{6}$/i.test(name)) return [1, 3, 5].map(i => Number.parseInt(name.slice(i, i + 2), 16));
  throw new Error('标注颜色无效。');
}

function pageRect(points, page, viewport) {
  const xs = [], ys = [];
  for (let i = 0; i < points.length; i += 2) {
    const [x, y] = viewport.convertToViewportPoint(points[i], points[i + 1]);
    xs.push(Math.max(0, Math.min(1, x / viewport.width)));
    ys.push(Math.max(0, Math.min(1, y / viewport.height)));
  }
  const x = Math.min(...xs), y = Math.min(...ys);
  return { page, x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

export async function readPdfAnnotations(doc) {
  const { items, restriction } = await doc._transport.messageHandler.sendWithPromise('ParallelPDFMarkup', null);
  const writable = !restriction;
  const pages = new Map(), records = [];
  for (const item of items) {
    if (!pages.has(item.page)) pages.set(item.page, (await doc.getPage(item.page)).getViewport({ scale: 1 }));
    const viewport = pages.get(item.page), rects = [];
    if (item.quads) {
      for (let i = 0; i < item.quads.length; i += 8) rects.push(pageRect(item.quads.slice(i, i + 8), item.page, viewport));
    } else if (Array.isArray(item.rect) && item.rect.length === 4 && item.rect.every(Number.isFinite)) {
      rects.push(pageRect(item.rect, item.page, viewport));
    }
    const color = colorName(item.rgb);
    records.push({
      id: item.id, subtype: item.subtype, text: item.subject || item.label, typeLabel: item.label,
      note: item.note, color, originalColor: color, page: item.page, rects,
      position: (item.page - 1 + (rects[0]?.y || 0)) / doc.numPages,
      editable: writable && item.editable, noteEditable: writable && item.editable,
      deletable: writable && item.deletable, colorEditable: writable && item.colorEditable,
      readOnlyReason: restriction || item.readOnlyReason
    });
  }
  return { records, writable };
}

export async function mutatePdfAnnotations(doc, operation) {
  const annotations = new Map();
  if (operation.type === 'add') {
    const record = operation.item;
    if (!Object.hasOwn(colors, record.color) || !record.rects?.length) throw new Error('标注记录缺少有效的颜色或位置。');
    const byPage = new Map();
    for (const rect of record.rects) {
      if (!Number.isInteger(rect.page) || rect.page < 1 || rect.page > doc.numPages) throw new Error('标注页码与当前 PDF 不符。');
      if (!byPage.has(rect.page)) byPage.set(rect.page, []);
      byPage.get(rect.page).push(rect);
    }
    for (const [number, selection] of byPage) {
      const page = await doc.getPage(number);
      annotations.set('pdfjs_internal_editor_' + annotations.size, highlight(page, selection, record));
    }
  } else if (operation.type === 'update') {
    const item = operation.item;
    if (!item.editable) throw new Error(item.readOnlyReason || '此批注无法编辑。');
    annotations.set('parallelpdf:mutation', { type: 'update', id: item.id, note: item.note,
      rgb: item.color === item.originalColor ? null : colorBytes(item.color) });
  } else if (operation.type === 'delete') {
    annotations.set('parallelpdf:mutation', { type: 'delete', ids: operation.items.map(item => item.id) });
  } else {
    throw new Error('无效的标注操作。');
  }
  // PDF.js 6.5's public saveDocument() always consumes the live viewer's form
  // and editor storage. Use its same incremental writer with an export-only map.
  return doc._transport.messageHandler.sendWithPromise('SaveDocument', {
    isPureXfa: false, numPages: doc.numPages, annotationStorage: annotations,
    supportsPrintToPDF: false, filename: null
  });
}
