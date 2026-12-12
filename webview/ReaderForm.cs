using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace ParallelReader
{
    internal sealed class ReaderForm : Form
    {
        private const string Origin = "https://parallel-reader.local";
        // Keep PDF requests outside the static virtual-host mapping so the native
        // handler can supply approved files and byte-range responses.
        private const string DocumentOrigin = "https://documents.parallel-reader.local";
        private const string Entry = Origin + "/index.html";
        private readonly WebView2 browser = new WebView2();
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 2097152 };
        private readonly HashSet<string> approved = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, PdfSource> documents = new Dictionary<string, PdfSource>();
        private PdfExport pdfExport;
        private TaskCompletionSource<bool> savingOriginal;
        private readonly ReaderDataStore dataStore = new ReaderDataStore(AppDomain.CurrentDomain.BaseDirectory);
        private object state = new Dictionary<string, object>();
        private bool readerLoaded;
        private bool rendererExited;
        private bool rendererUnresponsive;
        private bool showingExitFallback;
        private string closeRequest;
        private bool allowClose;

        internal ReaderForm()
        {
            Text = Program.DisplayName;
            using (var stream = typeof(ReaderForm).Assembly.GetManifestResourceStream("ParallelPDF.ico"))
            using (var applicationIcon = new Icon(stream)) Icon = (Icon)applicationIcon.Clone();
            Size = new Size(1440, 960);
            MinimumSize = new Size(960, 640);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(246, 248, 250);
            AutoScaleMode = AutoScaleMode.Dpi;
            browser.Dock = DockStyle.Fill;
            Controls.Add(browser);
            Shown += async (_, __) => await Initialize();
            FormClosing += OnClosing;
            FormClosed += (_, __) => { CancelExport(); browser.Dispose(); };
        }

        private async Task Initialize()
        {
            string startupError = "无法打开阅读界面。";
            try
            {
                string content = Path.Combine(Program.BinDirectory, "web");
                if (!File.Exists(Path.Combine(content, "index.html"))) throw new FileNotFoundException("缺少界面文件，请保留 EXE 旁的 bin 文件夹及其中的 web 子目录。");
                string legacyDirectory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ParallelReader.WebView");
                startupError = "无法准备阅读记录。请确认程序位于可写目录：\n" + dataStore.RecordsDirectory;
                dataStore.Prepare(legacyDirectory);
                LoadState(dataStore.SessionPath);
                startupError = "无法启动 WebView2。请确认浏览器数据目录可写：\n" + dataStore.BrowserDirectory;
                Directory.CreateDirectory(dataStore.BrowserDirectory);
                var environment = await CoreWebView2Environment.CreateAsync(null, dataStore.BrowserDirectory);
                await browser.EnsureCoreWebView2Async(environment);
                var core = browser.CoreWebView2;
                core.SetVirtualHostNameToFolderMapping("parallel-reader.local", content, CoreWebView2HostResourceAccessKind.DenyCors);
                core.Settings.AreHostObjectsAllowed = false;
                core.Settings.AreDefaultScriptDialogsEnabled = false;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsBuiltInErrorPageEnabled = false;
                core.Settings.IsZoomControlEnabled = false;
                core.Settings.IsPasswordAutosaveEnabled = false;
                core.Settings.IsGeneralAutofillEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = false;
                core.Settings.AreDevToolsEnabled = false;
                core.NavigationStarting += (_, e) => { if (e.Uri != Entry) e.Cancel = true; };
                core.FrameNavigationStarting += (_, e) => e.Cancel = true;
                core.NewWindowRequested += (_, e) => e.Handled = true;
                core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
                core.DownloadStarting += (_, e) => e.Cancel = true;
                core.WebMessageReceived += OnMessage;
                core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
                core.WebResourceRequested += OnResource;
                core.ProcessFailed += (_, e) =>
                {
                    if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
                    {
                        rendererUnresponsive = true;
                        return;
                    }
                    if (e.ProcessFailedKind != CoreWebView2ProcessFailedKind.RenderProcessExited &&
                        e.ProcessFailedKind != CoreWebView2ProcessFailedKind.BrowserProcessExited) return;
                    if (rendererExited) return;
                    rendererExited = true;
                    CancelExport();
                    if (closeRequest != null)
                    {
                        string request = closeRequest;
                        BeginInvoke((Action)(() => ConfirmUnavailableClose(request)));
                    }
                    else BeginInvoke((Action)(() => MessageBox.Show(this, "阅读进程已停止，请重新启动阅读器，再点击「恢复上次阅读」。", Program.DisplayName)));
                };
                core.NavigationCompleted += (_, e) =>
                {
                    if (e.IsSuccess) readerLoaded = true;
                };
                core.Navigate(Entry);
            }
            catch (Exception error)
            {
                if (IsDisposed || Disposing) return;
                if (error is WebView2RuntimeNotFoundException) startupError = "请确认已安装 Microsoft Edge WebView2 Runtime。";
                MessageBox.Show(this, startupError + "\n\n" + error.Message, Program.DisplayName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                allowClose = true; Close();
            }
        }

        private void LoadState(string file)
        {
            try
            {
                if (File.Exists(file))
                {
                    using (var stream = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
                    using (var reader = new StreamReader(stream, Encoding.UTF8))
                        if (stream.Length <= 100000) state = json.DeserializeObject(reader.ReadToEnd());
                }
                foreach (var side in new[] { "left", "right" })
                {
                    var pane = Get(state, side) as Dictionary<string, object>;
                    if (Get(pane, "path") is string path) approved.Add(Path.GetFullPath(path));
                }
            }
            catch { state = new Dictionary<string, object>(); }
        }

        private static object Get(object value, string key)
        {
            return value is Dictionary<string, object> dictionary && dictionary.TryGetValue(key, out var result) ? result : null;
        }

        private object OpenDocument(string file)
        {
            if (string.IsNullOrEmpty(file)) throw new ArgumentException("未选择 PDF");
            file = Path.GetFullPath(file);
            if (!approved.Contains(file) || !string.Equals(Path.GetExtension(file), ".pdf", StringComparison.OrdinalIgnoreCase)) throw new UnauthorizedAccessException("请通过打开文件按钮选择 PDF");
            if (!File.Exists(file)) throw new FileNotFoundException("文件不存在，可能已被移动或删除");
            string token = Guid.NewGuid().ToString("N");
            var source = new PdfSource(file, dataStore.RecordsDirectory);
            documents[token] = source;
            return new { path = file, name = Path.GetFileName(file), url = DocumentOrigin + "/pdf/" + token };
        }

        private PdfSource SelectedPdf(object parameters)
        {
            string url = Get(parameters, "url") as string;
            const string prefix = DocumentOrigin + "/pdf/";
            if (url == null || !url.StartsWith(prefix, StringComparison.Ordinal) || !documents.TryGetValue(url.Substring(prefix.Length), out var file))
                throw new UnauthorizedAccessException("请先选择 PDF");
            return file;
        }

        private string BeginExport(PdfSource source, bool includeChanges)
        {
            if (pdfExport != null || savingOriginal != null) throw new InvalidOperationException("请先完成当前 PDF 保存。");
            string destination;
            using (var dialog = new SaveFileDialog {
                Title = "另存 PDF 副本", Filter = "PDF 文档 (*.pdf)|*.pdf", DefaultExt = "pdf",
                FileName = Path.GetFileNameWithoutExtension(source.FilePath) + "（副本）.pdf",
                InitialDirectory = Path.GetDirectoryName(source.FilePath), RestoreDirectory = true, OverwritePrompt = true
            })
            {
                if (dialog.ShowDialog(this) != DialogResult.OK) return null;
                destination = Path.GetFullPath(dialog.FileName);
            }
            CheckExportDestination(destination);
            if (!includeChanges) { using (source.OpenRead()) { } }
            pdfExport = new PdfExport(destination, source, includeChanges: includeChanges);
            return pdfExport.Token;
        }

        private void CheckExportDestination(string destination)
        {
            if (!string.Equals(Path.GetExtension(destination), ".pdf", StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("请选择以 .pdf 结尾的文件名。");
            if (documents.Values.Any(doc => string.Equals(doc.FilePath, destination, StringComparison.OrdinalIgnoreCase)))
                throw new IOException("请选择新的文件名，保留已打开的 PDF。");
        }

        private string BeginOverwrite(PdfSource source)
        {
            if (pdfExport != null || savingOriginal != null) throw new InvalidOperationException("请先完成当前 PDF 保存。");
            using (source.OpenRead()) { }
            pdfExport = new PdfExport(source.FilePath, source, overwrite: true);
            savingOriginal = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            return pdfExport.Token;
        }

        private void CancelExport()
        {
            var canceled = pdfExport;
            pdfExport = null;
            try { canceled?.Dispose(); }
            finally { if (canceled?.IsOverwrite == true) CompleteOriginalSave(); }
        }

        private void CompleteOriginalSave()
        {
            var pending = savingOriginal;
            savingOriginal = null;
            pending?.TrySetResult(true);
        }

        private async void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            int id = 0;
            if (e.Source != Entry || browser.Source?.AbsoluteUri != Entry) return;
            rendererUnresponsive = false;
            try
            {
                if (e.WebMessageAsJson.Length > 110000) throw new ArgumentException("本机请求过大");
                var request = json.DeserializeObject(e.WebMessageAsJson);
                id = Convert.ToInt32(Get(request, "id") ?? 0, CultureInfo.InvariantCulture);
                string method = Get(request, "method") as string;
                object parameters = Get(request, "params");
                object result = null;
                switch (method)
                {
                    case "pdf:choose":
                        using (var dialog = new OpenFileDialog { Title = "打开 PDF", Filter = "PDF 文档 (*.pdf)|*.pdf", Multiselect = false, CheckFileExists = true })
                        {
                            if (dialog.ShowDialog(this) == DialogResult.OK) { approved.Add(Path.GetFullPath(dialog.FileName)); result = OpenDocument(dialog.FileName); }
                        }
                        break;
                    case "pdf:read": result = OpenDocument(Get(parameters, "path") as string); break;
                    case "pdf-export:begin": result = BeginExport(SelectedPdf(parameters), Get(parameters, "includeChanges") is bool include && include); break;
                    case "pdf-export:overwrite": result = BeginOverwrite(SelectedPdf(parameters)); break;
                    case "pdf-export:append":
                    case "pdf-export:finish":
                    case "pdf-export:cancel":
                        if (pdfExport == null || (Get(parameters, "token") as string) != pdfExport.Token)
                            throw new InvalidOperationException("PDF 导出会话无效。");
                        try
                        {
                            if (method == "pdf-export:append") pdfExport.Append(Get(parameters, "chunk") as string);
                            else if (method == "pdf-export:finish")
                            {
                                using (var save = pdfExport)
                                {
                                    pdfExport = null;
                                    if (save.IsOverwrite)
                                    {
                                        try { await Task.Run(() => save.Publish(Array.Empty<string>())); }
                                        finally { CompleteOriginalSave(); }
                                    }
                                    else
                                    {
                                        CheckExportDestination(save.Destination);
                                        save.Publish(documents.Values.Select(doc => doc.FilePath));
                                    }
                                    result = Path.GetFileName(save.Destination);
                                }
                            }
                            else CancelExport();
                        }
                        catch { CancelExport(); throw; }
                        break;
                    case "document:resolve-key":
                        var selectedPdf = SelectedPdf(parameters);
                        string legacyKey = Get(parameters, "legacyKey") as string;
                        bool allowBinding = Get(parameters, "allowBinding") is bool bind && bind;
                        result = await Task.Run(() => selectedPdf.ResolveKey(legacyKey, dataStore.RecordsDirectory, allowBinding));
                        break;
                    case "session:load": result = state; break;
                    case "session:save":
                        string serialized = json.Serialize(parameters);
                        if (!(parameters is Dictionary<string, object>) || serialized.Length > 100000) throw new ArgumentException("阅读记录无效");
                        foreach (var side in new[] { "left", "right" })
                            if (Get(Get(parameters, side), "path") is string file && !approved.Contains(Path.GetFullPath(file))) throw new UnauthorizedAccessException("文件未经选择");
                        dataStore.SaveSession(serialized);
                        state = parameters;
                        break;
                    case "app:close-decision":
                        if (Get(parameters, "request") is string requestId && Get(parameters, "close") is bool close)
                            CompleteClose(requestId, close);
                        return;
                    default: throw new ArgumentException("不支持的本机操作");
                }
                browser.CoreWebView2.PostWebMessageAsJson(json.Serialize(new { id, ok = true, result }));
            }
            catch (Exception error)
            {
                if (!IsDisposed && browser.CoreWebView2 != null) browser.CoreWebView2.PostWebMessageAsJson(json.Serialize(new { id, ok = false, error = error.Message }));
            }
        }

        private void OnResource(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            var uri = new Uri(e.Request.Uri);
            if (uri.GetLeftPart(UriPartial.Authority) == Origin) return;
            if (uri.GetLeftPart(UriPartial.Authority) != DocumentOrigin)
            {
                if (uri.Scheme == "https" || uri.Scheme == "http") e.Response = Response(null, 403, "Forbidden", "Content-Length: 0\r\n");
                return;
            }
            if (!uri.AbsolutePath.StartsWith("/pdf/", StringComparison.Ordinal)) { e.Response = Response(null, 404, "Not Found", "Content-Length: 0\r\n"); return; }
            if (e.Request.Method == "OPTIONS") { e.Response = Response(null, 204, "No Content", "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nContent-Length: 0\r\n"); return; }
            if (e.Request.Method != "GET" && e.Request.Method != "HEAD") { e.Response = Response(null, 405, "Method Not Allowed", "Content-Length: 0\r\n"); return; }
            try
            {
                if (!documents.TryGetValue(uri.AbsolutePath.Substring(5), out var file)) { e.Response = Response(null, 404, "Not Found", "Content-Length: 0\r\n"); return; }
                var stream = file.OpenRead();
                long length = stream.Length, start = 0, end = length - 1;
                bool partial = e.Request.Headers.Contains("Range");
                if (partial)
                {
                    string range = e.Request.Headers.GetHeader("Range");
                    string[] parts = range.StartsWith("bytes=", StringComparison.Ordinal) ? range.Substring(6).Split('-') : new string[0];
                    if (parts.Length != 2 || !long.TryParse(parts[0], out start) || (!string.IsNullOrEmpty(parts[1]) && !long.TryParse(parts[1], out end)) || start < 0 || end < start || start >= length)
                    {
                        stream.Dispose(); e.Response = Response(null, 416, "Range Not Satisfiable", "Content-Range: bytes */" + length + "\r\nContent-Length: 0\r\n"); return;
                    }
                    end = Math.Min(end, length - 1);
                }
                long count = Math.Max(0, end - start + 1);
                string headers = "Content-Type: application/pdf\r\nCache-Control: no-store\r\nAccept-Ranges: bytes\r\nContent-Length: " + count + "\r\n";
                if (partial) headers += "Content-Range: bytes " + start + "-" + end + "/" + length + "\r\n";
                if (e.Request.Method == "HEAD") { stream.Dispose(); e.Response = Response(null, partial ? 206 : 200, partial ? "Partial Content" : "OK", headers); }
                else e.Response = Response(new RangeStream(stream, start, count), partial ? 206 : 200, partial ? "Partial Content" : "OK", headers);
            }
            catch { e.Response = Response(null, 404, "Not Found", "Content-Length: 0\r\n"); }
        }

        private CoreWebView2WebResourceResponse Response(Stream stream, int status, string reason, string headers) => browser.CoreWebView2.Environment.CreateWebResourceResponse(stream, status, reason, headers + "Access-Control-Allow-Origin: " + Origin + "\r\nAccess-Control-Expose-Headers: Accept-Ranges, Content-Range, Content-Length\r\n");

        private void OnClosing(object sender, FormClosingEventArgs e)
        {
            if (allowClose || (!readerLoaded && documents.Count == 0)) return;
            e.Cancel = true;
            if (closeRequest != null)
            {
                if (rendererUnresponsive)
                {
                    string pending = closeRequest;
                    BeginInvoke((Action)(() => ConfirmUnavailableClose(pending)));
                }
                return;
            }
            string request = closeRequest = Guid.NewGuid().ToString("N");
            BeginInvoke((Action)(() => AskReaderToClose(request)));
        }

        private async void AskReaderToClose(string request)
        {
            if (savingOriginal != null) await savingOriginal.Task;
            if (IsDisposed || request != closeRequest) return;
            if (!rendererExited)
            {
                // ExecuteScriptAsync returns before the reader's asynchronous dialog resolves.
                // The separate, correlated message is the actual decision.
                string script = @"(() => {
                    if (typeof globalThis.__prepareReaderClose !== 'function') return false;
                    const reply = close => chrome.webview.postMessage({method:'app:close-decision',
                        params:{request:" + json.Serialize(request) + @", close:close === true}});
                    Promise.resolve().then(() => globalThis.__prepareReaderClose()).then(reply, () => reply(false));
                    return true;
                })()";
                try
                {
                    if (await browser.CoreWebView2.ExecuteScriptAsync(script) == "true")
                    {
                        rendererUnresponsive = false;
                        return;
                    }
                }
                catch (Exception) { /* An unavailable renderer requires the native confirmation below. */ }
            }
            ConfirmUnavailableClose(request);
        }

        private void ConfirmUnavailableClose(string request)
        {
            if (IsDisposed || request != closeRequest || showingExitFallback) return;
            if (documents.Count == 0) { CompleteClose(request, true); return; }
            showingExitFallback = true;
            try
            {
                bool exit = MessageBox.Show(this, "阅读界面无法确认保存状态。要放弃可能尚未保存的 PDF 更改并退出吗？",
                    Program.DisplayName, MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2) == DialogResult.Yes;
                // A stalled renderer cannot finish staging. Publishing already-started file replacements
                // remains protected by savingOriginal in CompleteClose.
                if (exit && request == closeRequest && pdfExport != null) CancelExport();
                CompleteClose(request, exit);
            }
            finally { showingExitFallback = false; }
        }

        private async void CompleteClose(string request, bool exit)
        {
            if (request != closeRequest || IsDisposed) return;
            if (exit && savingOriginal != null) await savingOriginal.Task;
            if (request != closeRequest || IsDisposed) return;
            closeRequest = null;
            if (exit)
            {
                allowClose = true;
                BeginInvoke((Action)Close);
            }
        }
    }
}
