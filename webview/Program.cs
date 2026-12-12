using System;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

namespace ParallelReader
{
    internal static class Program
    {
        internal static string DisplayName => Application.ProductName;
        internal static readonly string BinDirectory = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "bin");

        [STAThread]
        private static void Main()
        {
            AppDomain.CurrentDomain.AssemblyResolve += ResolveWebView2Assembly;
            try { RunReader(); }
            catch (Exception error)
            {
                MessageBox.Show("阅读器无法启动：\n" + error.Message, DisplayName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                Environment.ExitCode = 1;
            }
        }

        private static Assembly ResolveWebView2Assembly(object sender, ResolveEventArgs args)
        {
            var name = new AssemblyName(args.Name);
            if (name.Name != "Microsoft.Web.WebView2.Core" && name.Name != "Microsoft.Web.WebView2.WinForms") return null;
            string file = Path.Combine(BinDirectory, name.Name + ".dll");
            if (!string.Equals(AssemblyName.GetAssemblyName(file).FullName, name.FullName, StringComparison.OrdinalIgnoreCase))
                throw new FileLoadException("WebView2 组件版本不匹配，请从同一分发包恢复 bin 文件夹。", file);
            return Assembly.LoadFrom(file);
        }

        // Resolve WebView2 only after Main has registered the private-assembly resolver.
        [MethodImpl(MethodImplOptions.NoInlining)]
        private static void RunReader()
        {
            CoreWebView2Environment.SetLoaderDllFolderPath(BinDirectory);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new ReaderForm());
        }
    }
}
