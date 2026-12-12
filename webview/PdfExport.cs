using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace ParallelReader
{
    internal sealed class PdfExport : IDisposable
    {
        internal string Token { get; } = Guid.NewGuid().ToString("N");
        internal string Destination { get; }
        internal bool IsOverwrite { get; }
        private readonly PdfSource source;
        private readonly string temporary;
        private readonly bool replaceExisting;
        private readonly bool includeChanges;
        private readonly long previousLength;
        private readonly DateTime previousWrite;
        private FileStream stream;

        internal PdfExport(string destination, PdfSource source, bool overwrite = false, bool includeChanges = false)
        {
            this.source = source;
            this.includeChanges = includeChanges;
            IsOverwrite = overwrite;
            Destination = destination;
            var target = new FileInfo(destination);
            replaceExisting = target.Exists;
            if (replaceExisting) { previousLength = target.Length; previousWrite = target.LastWriteTimeUtc; }
            if (IsOverwrite)
            {
                if (!target.Exists || target.IsReadOnly) throw new IOException("原 PDF 已移动或为只读，请检查文件或导出副本。");
            }
            temporary = Path.Combine(target.DirectoryName, ".parallelpdf-" + Token + ".tmp");
            // A write back to the source receives only incremental bytes. Its short-lived
            // spool is independent of the complete file assembled at commit.
            stream = IsOverwrite
                ? new FileStream(temporary + ".delta", FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None, 65536, FileOptions.DeleteOnClose)
                : new FileStream(temporary, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
        }

        internal void Append(string chunk)
        {
            if (string.IsNullOrEmpty(chunk) || chunk.Length > 64 * 1024)
                throw new ArgumentException("PDF 导出数据块大小无效。");
            byte[] bytes = Convert.FromBase64String(chunk);
            stream.Write(bytes, 0, bytes.Length);
        }

        internal void Publish(IEnumerable<string> openedFiles)
        {
            if (IsOverwrite)
            {
                PublishOriginal();
                return;
            }
            stream.Flush(true);
            stream.Dispose();
            stream = null;
            source.ValidateCopy(temporary, includeChanges);
            if (!replaceExisting)
            {
                // A new file that appeared after the dialog was never approved for overwrite.
                File.Move(temporary, Destination);
                return;
            }
            var target = new FileInfo(Destination);
            if (!target.Exists || target.Length != previousLength || target.LastWriteTimeUtc != previousWrite)
                throw new IOException("保存位置的文件已被更改，请重新导出。");

            // Deny replacement of an opened book even when the dialog selected it
            // through another Windows path (for example, a directory junction).
            var locks = new List<FileStream>();
            try
            {
                foreach (string file in openedFiles.Distinct(StringComparer.OrdinalIgnoreCase))
                {
                    try { locks.Add(File.Open(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)); }
                    catch (FileNotFoundException) { }
                    catch (DirectoryNotFoundException) { }
                }
                File.Replace(temporary, Destination, null);
            }
            finally { foreach (var handle in locks) handle.Dispose(); }
        }

        private void PublishOriginal()
        {
            byte[] pathBytes = Encoding.UTF8.GetBytes(Path.GetFullPath(Destination).ToUpperInvariant());
            string mutexName;
            using (var sha = SHA256.Create()) mutexName = @"Local\ParallelPDF.Overwrite." + BitConverter.ToString(sha.ComputeHash(pathBytes));
            using (var gate = new Mutex(false, mutexName))
            {
                bool entered;
                try { entered = gate.WaitOne(0); }
                catch (AbandonedMutexException) { entered = true; }
                if (!entered) throw new IOException("另一个窗口正在写入此 PDF，请稍后重试。");
                try
                {
                    using (var guard = File.Open(Destination, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
                    {
                        string newHash;
                        using (var original = File.Open(Destination, FileMode.Open, FileAccess.Read, FileShare.Read))
                        {
                            newHash = source.StageIncremental(stream, temporary);
                        }
                        // Windows requires delete sharing during Replace. Capture the displaced
                        // file atomically in case an external application renamed another file
                        // over this path between releasing that share lock and the replacement.
                        PublishChecked(newHash);
                    }
                }
                finally { gate.ReleaseMutex(); }
            }
        }

        private void PublishChecked(string newHash)
        {
            string previous = Path.ChangeExtension(temporary, ".previous.pdf");
            File.Replace(temporary, Destination, previous);
            if (source.MatchesOriginal(previous))
            {
                File.Delete(previous);
                return;
            }

            string intervening = Path.ChangeExtension(temporary, ".concurrent.pdf");
            try
            {
                if (File.Exists(Destination)) File.Replace(previous, Destination, intervening);
                else File.Move(previous, Destination);
            }
            catch (IOException error) { throw new IOException("其他程序同时更改了 PDF。其版本已保留在 " + previous, error); }
            if (File.Exists(intervening))
            {
                if (PdfWriteHistory.FileHash(intervening) != newHash)
                    throw new IOException("其他程序同时更改了 PDF。请重新打开文档；另一份更改已保留在 " + intervening);
                File.Delete(intervening);
            }
            throw new IOException("其他程序同时更改了 PDF。已恢复其版本，请重新打开后再保存。");
        }

        public void Dispose()
        {
            try { stream?.Dispose(); }
            finally { File.Delete(temporary); }
        }
    }
}
