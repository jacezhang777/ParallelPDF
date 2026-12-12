const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'dist', 'ParallelPDF');
const project = 'webview/ParallelReader.WebView.csproj';
const env = { ...process.env, DOTNET_CLI_HOME: path.join(root, '.cache', 'dotnet-home'), DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_SKIP_FIRST_TIME_EXPERIENCE: '1' };
// Cleaning generated obj files must not prevent the next offline build.
if (!fs.existsSync(path.join(root, 'webview', 'obj', 'project.assets.json'))) {
  const restored = spawnSync('dotnet', ['restore', project, '--source', path.join(root, '.cache', 'nuget'), '--ignore-failed-sources'], { cwd: root, env, stdio: 'inherit', windowsHide: true });
  if (restored.status !== 0) process.exit(restored.status || 1);
}
const result = spawnSync('dotnet', ['build', project, '-c', 'Release', '--no-restore'], { cwd: root, env, stdio: 'inherit', windowsHide: true });
if (result.status !== 0) process.exit(result.status || 1);
fs.mkdirSync(output, { recursive: true });
if (fs.realpathSync(output) !== path.join(fs.realpathSync(root), 'dist', 'ParallelPDF')) {
  throw new Error('构建输出目录指向了项目以外的位置。');
}
const compiled = path.join(root, 'webview', 'bin', 'Release', 'net48');
const { Properties: properties } = JSON.parse(execFileSync('dotnet', [
  'msbuild', project, '-nologo', '-p:Configuration=Release', '-getProperty:AssemblyName,Product,Description,InformationalVersion'
], { cwd: root, env, encoding: 'utf8', windowsHide: true }));
if (!properties.AssemblyName || !properties.Product || !properties.Description || !properties.InformationalVersion) {
  throw new Error('缺少构建所需的软件名称、标语或版本。');
}
const executable = properties.AssemblyName + '.exe';
const bin = path.join(output, 'bin');
const web = path.join(bin, 'web');
const licenses = path.join(bin, 'licenses');
fs.mkdirSync(web, { recursive: true });
fs.mkdirSync(licenses, { recursive: true });
const libraries = ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll'];
for (const file of libraries) {
  fs.copyFileSync(path.join(compiled, file), path.join(bin, file));
}
const webAssets = new Set(['index.html', 'reader.ico', 'node_modules', path.join('node_modules', 'pdfjs-dist')]);
function copyWebAssets(source, destination, filter = () => true) {
  fs.cpSync(source, destination, { recursive: true, filter(from, to) {
    if (!filter(from)) return false;
    webAssets.add(path.relative(web, to));
    return true;
  } });
}
const buildInfo = {
  APP_NAME: properties.Product,
  APP_TAGLINE: properties.Description,
  APP_VERSION: properties.InformationalVersion,
  BUILD_DATE: new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date())
};
const template = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const html = template.replace(/\{\{(APP_NAME|APP_TAGLINE|APP_VERSION|BUILD_DATE)\}\}/g, (_, key) =>
  buildInfo[key].replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
);
fs.writeFileSync(path.join(web, 'index.html'), html);
copyWebAssets(path.join(root, 'ParallelPDF.ico'), path.join(web, 'ParallelPDF.ico'));
copyWebAssets(path.join(root, 'src'), path.join(web, 'src'));
const pdfjs = path.join(root, 'node_modules', 'pdfjs-dist');
const destination = path.join(web, 'node_modules', 'pdfjs-dist');
const omittedPdfFiles = new Set([
  'build/pdf.min.mjs', 'build/pdf.worker.min.mjs',
  'build/pdf.renderer.min.mjs', 'build/pdf.sandbox.min.mjs',
  'build/pdf.renderer.mjs', 'build/pdf.sandbox.mjs',
  'wasm/quickjs-eval.js', 'wasm/quickjs-eval.wasm', 'web/pdf_viewer.d.mts'
].map(file => path.normalize(file)));
fs.mkdirSync(destination, { recursive: true });
for (const folder of ['build', 'web', 'cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  const source = path.join(pdfjs, folder);
  if (fs.existsSync(source)) copyWebAssets(source, path.join(destination, folder), file =>
    !file.endsWith('.map') && !file.endsWith('.pdf') && !omittedPdfFiles.has(path.relative(pdfjs, file)));
}
copyWebAssets(path.join(pdfjs, 'LICENSE'), path.join(destination, 'LICENSE'));
require('./pdf-markup-worker.cjs').patchWorker(path.join(destination, 'build', 'pdf.worker.mjs'));
const screenshot = path.join('docs', 'images', 'parallelpdf-dual-pane.png');
fs.mkdirSync(path.dirname(path.join(output, screenshot)), { recursive: true });
for (const file of ['README.md', 'README.en.md', 'RELEASE-NOTES.md', 'LICENSE', screenshot]) {
  fs.copyFileSync(path.join(root, file), path.join(output, file));
}
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(licenses, 'LICENSE'));
for (const file of ['LICENSE.txt', 'NOTICE.txt']) {
  fs.copyFileSync(path.join(root, '.cache', 'nuget', 'microsoft.web.webview2', '1.0.4314.35', file), path.join(licenses, `WebView2-${file}`));
}
fs.copyFileSync(path.join(compiled, executable), path.join(output, executable));

// Retire only known files from previous builds, including the old www layout.
function removeGeneratedFile(filename) {
  if (fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(filename);
}
for (const file of omittedPdfFiles) {
  const filename = path.join(destination, file);
  webAssets.add(path.relative(web, filename));
  removeGeneratedFile(filename);
}
const previousWeb = path.join(output, 'www');
function retireWebAssets(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (!webAssets.has(path.relative(previousWeb, filename))) continue;
    if (entry.isDirectory()) retireWebAssets(filename);
    else if (entry.isFile()) fs.unlinkSync(filename);
  }
  if (fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
}
if (fs.lstatSync(previousWeb, { throwIfNoEntry: false })?.isDirectory()) retireWebAssets(previousWeb);
for (const name of [...libraries, executable + '.config', path.join('bin', executable + '.config'),
  'WebView2-LICENSE.txt', 'WebView2-NOTICE.txt', 'reader.ico', path.join('bin', 'web', 'reader.ico'),
  '双栏PDF阅读器.exe', '双栏PDF阅读器.exe.config', path.join('bin', '双栏PDF阅读器.exe.config')]) {
  removeGeneratedFile(path.join(output, name));
}
console.log(`WebView2 应用已生成：${output}`);
