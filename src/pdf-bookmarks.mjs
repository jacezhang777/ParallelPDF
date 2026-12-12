export async function readPdfBookmarks(doc) {
  const [items, reason] = await Promise.all([
    doc.getOutline(),
    doc._transport.messageHandler.sendWithPromise('ParallelPDFOutlineAccess')
  ]);
  const readOnly = doc.isPureXfa ? '此 XFA 表单不支持修改书签。' : reason;
  return { items: items || [], canEdit: !readOnly, reason: readOnly };
}

export async function mutatePdfBookmarks(doc, operation) {
  if (doc.isPureXfa) throw new Error('此 XFA 表单不支持修改书签。');
  // SaveDocument supplies the original bytes, xref format and encryption context.
  // The adapter edits only the dictionaries touched by this outline operation.
  return doc._transport.messageHandler.sendWithPromise('SaveDocument', {
    isPureXfa: false, numPages: doc.numPages,
    annotationStorage: new Map([['parallelpdf:outline', operation]]),
    supportsPrintToPDF: false, filename: null
  });
}
