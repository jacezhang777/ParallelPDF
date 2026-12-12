using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;

namespace ParallelReader
{
    internal sealed class ReaderDataStore
    {
        private const string SessionFile = "reading-session.json";
        private readonly string programDirectory;
        private readonly string cacheDirectory;
        internal string RecordsDirectory { get; }
        internal string BrowserDirectory { get; }
        internal string SessionPath => Path.Combine(RecordsDirectory, SessionFile);

        internal ReaderDataStore(string programDirectory)
        {
            this.programDirectory = Path.GetFullPath(programDirectory);
            cacheDirectory = Path.Combine(this.programDirectory, "cache");
            RecordsDirectory = Path.Combine(cacheDirectory, "reading-data");
            BrowserDirectory = Path.Combine(cacheDirectory, "webview2-data");
        }

        internal void Prepare(string legacyDirectory)
        {
            Directory.CreateDirectory(cacheDirectory);
            MovePreviousDirectories();
            Directory.CreateDirectory(RecordsDirectory);
            CopyIfMissing(Path.Combine(legacyDirectory, SessionFile), SessionPath);

            string marker = Path.Combine(RecordsDirectory, ".profile-import-v1");
            if (File.Exists(marker)) return;

            string oldBindings = Path.Combine(legacyDirectory, "document-revisions");
            string[] bindings;
            try { bindings = Directory.GetFiles(oldBindings); }
            catch (DirectoryNotFoundException) { bindings = Array.Empty<string>(); }
            foreach (string binding in bindings)
            {
                string name = Path.GetFileName(binding);
                if (name.Length == 64 && name.All(Uri.IsHexDigit))
                    CopyIfMissing(binding, Path.Combine(RecordsDirectory, "document-revisions", name));
            }
            // Only a completed import should prevent the next launch from retrying.
            WriteAtomically(marker, temporary => File.WriteAllText(temporary, "1"), overwrite: false);
        }

        private void MovePreviousDirectories()
        {
            string records = Path.Combine(programDirectory, "阅读记录");
            string browser = Path.Combine(programDirectory, "WebView2数据");
            if (!Directory.Exists(records) && !Directory.Exists(browser)) return;

            // Only one upgrading window may remove an empty target and rename the old directory into it.
            using (var migration = new Mutex(false, @"Local\ParallelReader.CacheDirectoryMigration"))
            {
                try
                {
                    if (!migration.WaitOne(TimeSpan.FromSeconds(5))) throw new IOException("另一个阅读器窗口正在迁移数据，请稍后重试。");
                }
                catch (AbandonedMutexException) { }
                try
                {
                    MovePreviousDirectory(records, RecordsDirectory);
                    MovePreviousDirectory(browser, BrowserDirectory);
                }
                finally { migration.ReleaseMutex(); }
            }
        }

        private static void MovePreviousDirectory(string previous, string destination)
        {
            if (!Directory.Exists(previous)) return;
            if (Directory.Exists(destination))
            {
                // A populated portable directory is authoritative. Leave both copies intact.
                if (Directory.EnumerateFileSystemEntries(destination).Any() ||
                    (File.GetAttributes(destination) & FileAttributes.ReparsePoint) != 0) return;
                Directory.Delete(destination, recursive: false);
            }
            try { Directory.Move(previous, destination); }
            catch (Exception error) when (error is IOException || error is UnauthorizedAccessException)
            {
                throw new IOException("无法将 " + previous + " 移至 " + destination +
                    "。请关闭其他正在使用这些目录的阅读器窗口，确认目录可写后再试。", error);
            }
        }

        private static void CopyIfMissing(string sourcePath, string destination)
        {
            if (File.Exists(destination)) return;
            FileStream source;
            try { source = File.Open(sourcePath, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete); }
            catch (FileNotFoundException) { return; }
            catch (DirectoryNotFoundException) { return; }
            using (source)
            {
                Directory.CreateDirectory(Path.GetDirectoryName(destination));
                WriteAtomically(destination, temporary =>
                {
                    using (var target = File.Create(temporary)) source.CopyTo(target);
                }, overwrite: false);
            }
        }

        internal void SaveSession(string serialized)
        {
            Directory.CreateDirectory(RecordsDirectory);
            WriteAtomically(SessionPath, temporary => File.WriteAllText(temporary, serialized, new UTF8Encoding(false)), overwrite: true);
        }

        private static void WriteAtomically(string destination, Action<string> write, bool overwrite)
        {
            string temporary = Path.Combine(Path.GetDirectoryName(destination), Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                write(temporary);
                if (!overwrite || !File.Exists(destination))
                {
                    try { File.Move(temporary, destination); return; }
                    catch (IOException) when (File.Exists(destination))
                    {
                        if (!overwrite) return;
                    }
                }
                File.Replace(temporary, destination, null);
            }
            finally { if (File.Exists(temporary)) File.Delete(temporary); }
        }
    }
}
