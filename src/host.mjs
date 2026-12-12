// Expose only the specific native operations required by the WebView2 reader.
if (!globalThis.reader && globalThis.chrome?.webview) {
  const pending = new Map();
  let sequence = 0;
  chrome.webview.addEventListener('message', ({ data }) => {
    const request = pending.get(data?.id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(data.id);
    if (data.ok) request.resolve(data.result);
    else request.reject(new Error(data.error || '本机操作失败'));
  });
  function invoke(method, params = null) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      // Dialogs wait for explicit user input. Publishing and fingerprinting can take time on large files.
      const timer = ['pdf:choose', 'pdf-export:begin', 'pdf-export:overwrite', 'pdf-export:finish', 'document:resolve-key'].includes(method) ? null : setTimeout(() => {
        pending.delete(id);
        reject(new Error('本机操作超时，请稍后重试'));
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      chrome.webview.postMessage({ id, method, params });
    });
  }
  globalThis.reader = Object.freeze({
    choose: () => invoke('pdf:choose'),
    read: path => invoke('pdf:read', { path }),
    beginPdfExport: (url, includeChanges = false) => invoke('pdf-export:begin', { url, includeChanges }),
    beginPdfOverwrite: url => invoke('pdf-export:overwrite', { url }),
    appendPdfExport: (token, chunk) => invoke('pdf-export:append', { token, chunk }),
    finishPdfExport: token => invoke('pdf-export:finish', { token }),
    cancelPdfExport: token => invoke('pdf-export:cancel', { token }),
    resolveDocumentKey: document => invoke('document:resolve-key', document),
    loadSession: () => invoke('session:load'),
    saveSession: state => invoke('session:save', state)
  });
}
