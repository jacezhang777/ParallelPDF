const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const dist = path.resolve(__dirname, '..', 'dist');
const application = 'ParallelPDF';
const archive = path.join(dist, 'ParallelPDF-1.0-win-x64.zip');
const temporary = path.join(dist, `package-${randomUUID()}.zip`);
const applicationFiles = [
  'ParallelPDF.exe', 'README.md', 'README.en.md', 'RELEASE-NOTES.md', 'LICENSE',
  'docs/images/parallelpdf-dual-pane.png',
  'bin/Microsoft.Web.WebView2.Core.dll', 'bin/Microsoft.Web.WebView2.WinForms.dll', 'bin/WebView2Loader.dll',
  'bin/licenses/LICENSE', 'bin/licenses/WebView2-LICENSE.txt', 'bin/licenses/WebView2-NOTICE.txt',
  'bin/web/index.html', 'bin/web/ParallelPDF.ico', 'bin/web/src', 'bin/web/node_modules/pdfjs-dist'
];

try {
  execFileSync('tar.exe', [
    '-a', '-cf', temporary, '--options', 'zip:hdrcharset=UTF-8',
    ...applicationFiles.map(name => `${application}/${name}`)
  ], { cwd: dist, stdio: 'inherit', windowsHide: true });
  fs.renameSync(temporary, archive);
} finally {
  fs.rmSync(temporary, { force: true });
}
