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
const i18nJs = readUtf8('src/i18n.js');
const analyticsUiJs = readUtf8('src/analytics-ui.js');
const appJs = readUtf8('src/app.js');

const combinedWorker = [
  sqlWasmInline,
  papaParseMin,
  dbEngineJs,
  workerJs
].join('\n;\n');

const combinedApp = [
  i18nJs,
  analyticsUiJs,
  appJs
].join('\n;\n');

const BUILD_TARGETS = [
  { lang: 'id', outName: 'localsql.html' },
  { lang: 'id', outName: 'localsql-id.html' },
  { lang: 'en', outName: 'localsql-en.html' },
  { lang: 'zh', outName: 'localsql-zh.html' },
  { lang: 'es', outName: 'localsql-es.html' },
  { lang: 'ja', outName: 'localsql-ja.html' },
  { lang: 'de', outName: 'localsql-de.html' }
];

const distDir = path.join(rootDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });

for (const target of BUILD_TARGETS) {
  const rawLocale = JSON.parse(readUtf8(`src/locales/${target.lang}.json`));
  const meta = rawLocale._meta || {};
  const messages = { ...rawLocale };
  delete messages._meta;
  const serializedI18n = JSON.stringify(messages).replace(/</g, '\\u003c');

  // Use function replacers so `$&` or `$$` in vendor code is never interpreted by String.replace
  const outputHtml = htmlTemplate
    .replace('/*__INLINE_CSS__*/', () => escapeClosingStyle(stylesCss))
    .replace('/*__INLINE_WORKER__*/', () => escapeClosingScript(combinedWorker))
    .replace('/*__APP_HTML_LANG__*/', () => meta.htmlLang || target.lang)
    .replace('/*__APP_VERSION__*/', () => pkg.version)
    .replace('/*__APP_LANG__*/', () => meta.code || target.lang)
    .replace('/*__APP_LOCALE__*/', () => meta.locale || 'id-ID')
    .replace('/*__APP_ASSET__*/', () => target.outName)
    .replace('/*__APP_I18N__*/', () => serializedI18n)
    .replace('/*__INLINE_APP_JS__*/', () => escapeClosingScript(combinedApp));

  const outFile = path.join(distDir, target.outName);
  fs.writeFileSync(outFile, outputHtml, 'utf8');

  const sizeBytes = fs.statSync(outFile).size;
  const sizeKb = (sizeBytes / 1024).toFixed(1);
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
  console.log(`[build] Selesai: dist/${target.outName} [${target.lang}] (${sizeKb} KB / ${sizeMb} MB) — v${pkg.version}`);
}
