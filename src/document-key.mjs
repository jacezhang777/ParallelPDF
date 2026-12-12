export async function documentKey(file, doc, expectedKey) {
  const identity = `${file.path.replaceAll('\\', '/').toLowerCase()}|${doc.fingerprints?.[0] || ''}|${doc.numPages}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const legacyKey = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  return window.reader.resolveDocumentKey({ url: file.url, legacyKey, allowBinding: !expectedKey });
}
