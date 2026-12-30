import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function escapeClosingScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}

function escapeClosingStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

function readUtf8(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

const pkg = JSON.parse(readUtf8('package.json'));
const versionJson = JSON.parse(readUtf8('version.json'));

if (pkg.version !== versionJson.version) {
  console.warn(
    `[build] Peringatan: package.json (${pkg.version}) != version.json (${versionJson.version}).`
  );
}

const sqlWasmInline = readUtf8('node_modules/sql.js/dist/sql-wasm-inline.js');
const papaParseMin = readUtf8('node_modules/papaparse/papaparse.min.js');
const dbEngineJs = readUtf8('src/db-engine.js');
const workerJs = readUtf8('src/worker.js');
const htmlTemplate = readUtf8('src/index.html');
const stylesCss = readUtf8('src/styles.css');
const analyticsUiJs = readUtf8('src/analytics-ui.js');
const appJs = readUtf8('src/app.js');

const combinedWorker = [
  sqlWasmInline,
  papaParseMin,
  dbEngineJs,
  workerJs
].join('\n;\n');

const combinedApp = [
  analyticsUiJs,
  appJs
].join('\n;\n');

// Use function replacers so `$&` or `$$` in vendor code is never interpreted by String.replace
const outputHtml = htmlTemplate
  .replace('/*__INLINE_CSS__*/', () => escapeClosingStyle(stylesCss))
  .replace('/*__INLINE_WORKER__*/', () => escapeClosingScript(combinedWorker))
  .replace('/*__APP_VERSION__*/', () => pkg.version)
  .replace('/*__INLINE_APP_JS__*/', () => escapeClosingScript(combinedApp));

const distDir = path.join(rootDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const outFile = path.join(distDir, 'localsql.html');
fs.writeFileSync(outFile, outputHtml, 'utf8');

const sizeBytes = fs.statSync(outFile).size;
const sizeKb = (sizeBytes / 1024).toFixed(1);
const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
console.log(`[build] Selesai: dist/localsql.html (${sizeKb} KB / ${sizeMb} MB) — v${pkg.version}`);
