using System;
using System.IO;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace ParallelReader
{
    // A document URL identifies one physical revision. Reopen it after a successful write.
    internal sealed class PdfSource
    {
        private readonly PdfWriteHistory history;
        private readonly long length;
        private readonly DateTime modified;
        private readonly object sync = new object();
        private string physicalHash;
        private string documentKey;
        internal string FilePath { get; }

        internal PdfSource(string path, string recordsDirectory)
        {
            FilePath = Path.GetFullPath(path);
            history = new PdfWriteHistory(FilePath, recordsDirectory);
            var file = new FileInfo(FilePath);
            length = file.Length;
            modified = file.LastWriteTimeUtc;
        }

        internal FileStream OpenRead()
        {
            var stream = File.Open(FilePath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            try
            {
                if (stream.Length != length || File.GetLastWriteTimeUtc(FilePath) != modified)
                    throw new IOException("PDF 已发生更改，请重新打开后再操作。");
                return stream;
            }
            catch { stream.Dispose(); throw; }
        }

        // Always compare content at commit as a replacement can preserve length and timestamp.
        private void CheckContent(Stream source)
        {
            string digest = PdfWriteHistory.Hash(source, source.Length);
            if (physicalHash != null && physicalHash != digest)
                throw new IOException("PDF 已发生更改，请重新打开后再操作。");
            physicalHash = digest;
        }

        internal string ResolveKey(string legacyKey, string recordsDirectory, bool allowBinding)
        {
            if (!PdfWriteHistory.IsDigest(legacyKey)) throw new ArgumentException("PDF 标识无效");
            lock (sync)
            using (var stream = OpenRead())
            {
                CheckContent(stream);
                if (documentKey != null) return documentKey;
                // A recorded edit retains the book's key even if the PDF writer supplied a new /ID.
                documentKey = history.FindDocumentKey(stream, physicalHash) ??
                    BindRevision(recordsDirectory, legacyKey, physicalHash, allowBinding);
                return documentKey;
            }
        }

        private static string BindRevision(string profile, string legacyKey, string revision, bool allowBinding)
        {
            string folder = Directory.CreateDirectory(Path.Combine(profile, "document-revisions")).FullName;
            string binding = Path.Combine(folder, legacyKey);
            if (!File.Exists(binding))
            {
                if (!allowBinding) throw new IOException("文件版本尚未关联，请重新打开对应的 PDF。");
                string temp = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".tmp");
                try
                {
                    File.WriteAllText(temp, revision);
                    try { File.Move(temp, binding); }
                    catch (IOException) when (File.Exists(binding)) { }
                }
                finally { File.Delete(temp); }
            }
            return File.ReadAllText(binding) == revision ? legacyKey : legacyKey + "." + revision;
        }

        internal void ValidateCopy(string stagedPath, bool includeChanges)
        {
            lock (sync)
            using (var staged = File.OpenRead(stagedPath))
            {
                // A draft can be rescued as a separate file even after the original
                // moved. Its prefix must match the revision verified when it opened.
                if (!includeChanges)
                {
                    using (var original = OpenRead()) CheckContent(original);
                }
                if (staged.Length < length || PdfWriteHistory.Hash(staged, length) != physicalHash ||
                    (includeChanges ? !HasIncrementalEnd(staged) : staged.Length != length))
                    throw new IOException("副本与当前 PDF 内容不符，已取消导出。");
            }
        }

        internal string StageIncremental(Stream delta, string stagedPath)
        {
            lock (sync)
            using (var original = OpenRead())
            using (var staged = new FileStream(stagedPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                if (documentKey == null)
                    throw new IOException("请先打开 PDF，再保存更改。");
                if (PdfWriteHistory.CopyAndHash(original, staged) != physicalHash)
                    throw new IOException("PDF 已发生更改，请重新打开后再操作。");
                delta.Position = 0;
                delta.CopyTo(staged);
                if (!HasIncrementalEnd(staged))
                    throw new InvalidDataException("PDF 增量数据传输不完整，已取消保存。");
                staged.Flush(true);
                // Precommit key metadata. If replacement fails, this entry cannot match other bytes.
                string newHash = PdfWriteHistory.Hash(staged, staged.Length);
                history.Record(newHash, documentKey);
                return newHash;
            }
        }

        internal bool MatchesOriginal(string path) => PdfWriteHistory.FileHash(path) == physicalHash;

        private bool HasIncrementalEnd(Stream staged)
        {
            // The original already contains an EOF. Require the new revision's own trailer.
            staged.Position = Math.Max(length, staged.Length - 1024);
            using (var reader = new StreamReader(staged, Encoding.ASCII, false, 1024, leaveOpen: true))
            {
                var match = Regex.Match(reader.ReadToEnd(), @"(?:^|[\r\n])startxref\s+([0-9]+)\s+%%EOF[\s\x00]*\z");
                if (!match.Success || !long.TryParse(match.Groups[1].Value, NumberStyles.None,
                    CultureInfo.InvariantCulture, out long pointer) || pointer < length || pointer >= staged.Length)
                    return false;
                // Fail closed if an incomplete or misplaced delta points its xref into unrelated bytes.
                staged.Position = pointer;
                var header = new byte[64];
                int count = staged.Read(header, 0, header.Length);
                return Regex.IsMatch(Encoding.ASCII.GetString(header, 0, count), @"\A(?:xref\b|[0-9]+\s+[0-9]+\s+obj\b)");
            }
        }
    }
}
