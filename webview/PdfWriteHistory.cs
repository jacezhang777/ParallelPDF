using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace ParallelReader
{
    // Map saved PDF revisions to the same reading-progress key.
    internal sealed class PdfWriteHistory
    {
        private readonly string index;

        internal PdfWriteHistory(string path, string recordsDirectory)
        {
            using (var sha = SHA256.Create())
            {
                var name = Encoding.UTF8.GetBytes(Path.GetFullPath(path).ToUpperInvariant());
                index = Path.Combine(recordsDirectory, "pdf-writes", Hex(sha.ComputeHash(name)));
            }
        }

        private static string Hex(byte[] bytes) => BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
        internal static bool IsDigest(string text) => text != null && text.Length == 64 &&
            text.All(c => c >= '0' && c <= '9' || c >= 'a' && c <= 'f');

        internal static string Hash(Stream source, long length)
        {
            using (var data = new RangeStream(source, 0, length, leaveOpen: true))
            using (var sha = SHA256.Create())
                return Hex(sha.ComputeHash(data));
        }

        internal static string FileHash(string path)
        {
            using (var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
                return Hash(stream, stream.Length);
        }

        internal static string CopyAndHash(Stream source, Stream destination)
        {
            using (var sha = SHA256.Create())
            using (var reader = new CryptoStream(source, sha, CryptoStreamMode.Read))
            {
                reader.CopyTo(destination);
                return Hex(sha.Hash);
            }
        }

        internal string FindDocumentKey(Stream source, string digest)
        {
            if (!File.Exists(index)) return null;
            using (var stream = File.Open(index, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(stream))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (!line.StartsWith(digest + " ", StringComparison.Ordinal)) continue;
                    string[] fields = line.Split(' ');
                    // Earlier releases wrote the pristine prefix length and hash as well.
                    if (fields.Length == 4)
                    {
                        if (!long.TryParse(fields[1], NumberStyles.None, CultureInfo.InvariantCulture, out var prefix) ||
                            prefix <= 0 || prefix >= source.Length || Hash(source, prefix) != fields[2]) continue;
                    }
                    else if (fields.Length != 2) continue;
                    string key = fields[fields.Length - 1];
                    string[] parts = key.Split('.');
                    if (parts.Length <= 2 && parts.All(IsDigest)) return key;
                }
            }
            return null;
        }

        internal void Record(string digest, string key)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(index));
            // Incomplete final lines from interrupted writes are ignored on the next open.
            var bytes = Encoding.ASCII.GetBytes("\n" + digest + " " + key + "\n");
            using (var stream = File.Open(index, FileMode.Append, FileAccess.Write, FileShare.Read))
            {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(true);
            }
        }
    }
}
