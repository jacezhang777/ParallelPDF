using System;
using System.IO;

namespace ParallelReader
{
    // WebView2 owns this stream after response creation and releases it on completion.
    internal sealed class RangeStream : Stream
    {
        private readonly Stream source;
        private readonly long offset;
        private readonly long length;
        private readonly bool leaveOpen;
        private long position;
        internal RangeStream(Stream source, long offset, long length, bool leaveOpen = false)
        {
            this.source = source; this.offset = offset; this.length = length; this.leaveOpen = leaveOpen;
            source.Position = offset;
        }
        public override bool CanRead => true;
        public override bool CanSeek => true;
        public override bool CanWrite => false;
        public override long Length => length;
        public override long Position { get => position; set => Seek(value, SeekOrigin.Begin); }
        public override int Read(byte[] buffer, int offset, int count)
        {
            int read = source.Read(buffer, offset, (int)Math.Min(count, length - position));
            position += read; return read;
        }
        public override long Seek(long value, SeekOrigin origin)
        {
            long next = origin == SeekOrigin.Begin ? value : origin == SeekOrigin.Current ? position + value : length + value;
            if (next < 0 || next > length) throw new IOException("读取位置超出响应范围");
            source.Seek(offset + next, SeekOrigin.Begin); return position = next;
        }
        protected override void Dispose(bool disposing) { if (disposing && !leaveOpen) source.Dispose(); base.Dispose(disposing); }
        public override void Flush() { }
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
