const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const executable = path.join(root, 'dist', 'ParallelPDF', 'ParallelPDF.exe');
if (!fs.existsSync(executable)) { console.error('请先执行 npm run build:webview'); process.exit(1); }
const child = spawn(executable, process.argv.slice(2), { cwd: path.dirname(executable), stdio: 'inherit', windowsHide: true });
child.on('error', error => { console.error(error); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
