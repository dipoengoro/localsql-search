import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function escapeClosingScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}

function escapeClosingStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

function minifyJs(code, options = {}) {
  const result = transformSync(code, {
    loader: 'js',
    minify: options.minify !== false,
    minifyWhitespace: options.minifyWhitespace !== undefined ? options.minifyWhitespace : undefined,
    legalComments: 'none',
    target: options.target
  });
  return result.code.trim();
}

function minifyCss(css) {
  const result = transformSync(css, {
    loader: 'css',
    minify: true,
    legalComments: 'none'
  });
  return result.code.trim();
}

function normalizeTagWhitespace(tag) {
  let out = '';
  let quote = '';
  let pendingSpace = false;
  for (let i = 0; i < tag.length; i++) {
    const ch = tag[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (pendingSpace) {
        out += ' ';
        pendingSpace = false;
      }
      quote = ch;
      out += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace && ch !== '>' && ch !== '/') {
      out += ' ';
    } else if (pendingSpace && ch === '/' && tag[i + 1] === '>') {
      // Drop redundant whitespace before self-closing />
    }
    pendingSpace = false;
    out += ch;
  }
  return out;
}

function minifyHtmlShell(html) {
  const protectedBlocks = [];
  const protect = (match) => {
    const token = `__LSQL_PROTECTED_${protectedBlocks.length}__`;
    const isLargePlaceholder =
      match.includes('/*__INLINE_CSS__*/') ||
      match.includes('/*__INLINE_WORKER__*/') ||
      match.includes('/*__INLINE_APP_JS__*/') ||
      match.includes('/*__APP_I18N__*/');

    let block = match;
    if (!isLargePlaceholder && /^<script\b[^>]*>[\s\S]*<\/script>$/i.test(match)) {
      const m = match.match(/^(<script\b[^>]*>)([\s\S]*)(<\/script>)$/i);
      if (m && m[2].trim()) {
        block = `${normalizeTagWhitespace(m[1])}${escapeClosingScript(minifyJs(m[2], { target: 'es2020' }))}${m[3]}`;
      }
    }
    protectedBlocks.push(block);
    return token;
  };

  let out = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, protect)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, protect);

  // Strip HTML comments
  out = out.replace(/<!--[\s\S]*?-->/g, '');

  // Collapse whitespace/newlines inside opening & closing tags without touching quoted values
  out = out.replace(/<[^<>]+>/g, (tag) => normalizeTagWhitespace(tag));

  // Collapse formatting newlines between tags and trim newline-adjacent text whitespace
  out = out
    .replace(/>\s*\r?\n\s*</g, '><')
    .replace(/>\s*\r?\n\s*/g, '>')
    .replace(/\s*\r?\n\s*</g, '<')
    .replace(/\r?\n\s*/g, ' ')
    .trim();

  // Restore protected <style> and <script> blocks
  out = out.replace(/__LSQL_PROTECTED_(\d+)__/g, (_, idx) => protectedBlocks[Number(idx)]);
  return out;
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

const minifiedCss = minifyCss(stylesCss);
const minifiedSqlWasm = minifyJs(sqlWasmInline, { minify: false, minifyWhitespace: true });
const minifiedPapa = minifyJs(papaParseMin, { minify: false, minifyWhitespace: true });
const minifiedDbEngine = minifyJs(dbEngineJs, { target: 'es2020' });
const minifiedWorkerJs = minifyJs(workerJs, { target: 'es2020' });

const combinedWorker = [
  minifiedSqlWasm,
  minifiedPapa,
  minifiedDbEngine,
  minifiedWorkerJs
].join(';');

const combinedApp = [
  minifyJs(i18nJs, { target: 'es2020' }),
  minifyJs(analyticsUiJs, { target: 'es2020' }),
  minifyJs(appJs, { target: 'es2020' })
].join(';');

const minifiedHtmlTemplate = minifyHtmlShell(htmlTemplate);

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

  const metaScript = minifyJs(
    `window.__APP_VERSION__=${JSON.stringify(pkg.version)};` +
      `window.__APP_LANG__=${JSON.stringify(meta.code || target.lang)};` +
      `window.__APP_LOCALE__=${JSON.stringify(meta.locale || 'id-ID')};` +
      `window.__APP_ASSET__=${JSON.stringify(target.outName)};` +
      `window.__APP_I18N__=${serializedI18n};`,
    { target: 'es2020' }
  );

  // Use function replacers so `$&` or `$$` in vendor code is never interpreted by String.replace
  const outputHtml = minifiedHtmlTemplate
    .replace('/*__INLINE_CSS__*/', () => escapeClosingStyle(minifiedCss))
    .replace('/*__INLINE_WORKER__*/', () => escapeClosingScript(combinedWorker))
    .replace('/*__APP_HTML_LANG__*/', () => meta.htmlLang || target.lang)
    .replace(
      /<script>(?:(?!<\/script>)[\s\S])*?\/\*__APP_I18N__\*\/(?:(?!<\/script>)[\s\S])*?<\/script>/,
      () => `<script>${escapeClosingScript(metaScript)}</script>`
    )
    .replace('/*__INLINE_APP_JS__*/', () => escapeClosingScript(combinedApp));

  const outFile = path.join(distDir, target.outName);
  fs.writeFileSync(outFile, outputHtml, 'utf8');

  const sizeBytes = fs.statSync(outFile).size;
  const sizeKb = (sizeBytes / 1024).toFixed(1);
  const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(2);
  const lineCount = outputHtml.split('\n').length;
  console.log(
    `[build] Selesai: dist/${target.outName} [${target.lang}] (${sizeKb} KB / ${sizeMb} MB, ${lineCount} baris) — v${pkg.version}`
  );
}
