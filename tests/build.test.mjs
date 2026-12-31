import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const htmlPath = path.join(rootDir, 'dist', 'localsql.html');

test('all 7 multi-language dist/*.html files are self-contained classic HTML with matching versions & i18n', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const ver = JSON.parse(fs.readFileSync(path.join(rootDir, 'version.json'), 'utf8'));
  assert.equal(pkg.version, ver.version, 'version.json harus sama dengan package.json');

  const targets = [
    { file: 'localsql.html', lang: 'id', htmlLang: 'id' },
    { file: 'localsql-id.html', lang: 'id', htmlLang: 'id' },
    { file: 'localsql-en.html', lang: 'en', htmlLang: 'en' },
    { file: 'localsql-zh.html', lang: 'zh', htmlLang: 'zh-CN' },
    { file: 'localsql-es.html', lang: 'es', htmlLang: 'es' },
    { file: 'localsql-ja.html', lang: 'ja', htmlLang: 'ja' },
    { file: 'localsql-de.html', lang: 'de', htmlLang: 'de' }
  ];

  for (const tgt of targets) {
    const filePath = path.join(rootDir, 'dist', tgt.file);
    assert.ok(fs.existsSync(filePath), `dist/${tgt.file} harus sudah di-build`);
    const html = fs.readFileSync(filePath, 'utf8');

    assert.ok(html.includes(`<html lang="${tgt.htmlLang}">`), `${tgt.file} harus memiliki lang="${tgt.htmlLang}"`);
    assert.ok(
      new RegExp(`window\\.__APP_VERSION__\\s*=\\s*"${pkg.version.replace(/\./g, '\\.')}"`).test(html),
      `${tgt.file} APP_VERSION harus cocok`
    );
    assert.ok(
      new RegExp(`window\\.__APP_LANG__\\s*=\\s*"${tgt.lang}"`).test(html),
      `${tgt.file} APP_LANG harus ${tgt.lang}`
    );
    assert.ok(
      new RegExp(`window\\.__APP_ASSET__\\s*=\\s*"${tgt.file.replace(/\./g, '\\.')}"`).test(html),
      `${tgt.file} APP_ASSET harus ${tgt.file}`
    );
    assert.ok(/window\.__APP_I18N__\s*=\s*\{/.test(html), `${tgt.file} harus menyertakan kamus __APP_I18N__`);
    assert.ok(!/<script[^>]+src=/i.test(html), `${tgt.file}: tidak boleh ada external <script src=...>`);
    assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(html), `${tgt.file}: tidak boleh ada external stylesheet`);
    assert.ok(!/<script[^>]+type=["']module["']/i.test(html), `${tgt.file}: tidak boleh ada <script type="module">`);
    assert.ok(html.length < 5 * 1024 * 1024, `${tgt.file}: ukuran bundle harus < 5 MB`);
    assert.ok(
      html.split('\n').length <= 40,
      `${tgt.file}: bundle HTML/CSS/JS harus terminifikasi rapat (<= 40 baris, saat ini ${html.split('\n').length})`
    );

    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scriptMatches.length >= 3, `${tgt.file}: harus ada script theme, metadata versi, dan script app utama`);
    for (const sm of scriptMatches) {
      assert.doesNotThrow(() => new vm.Script(sm[1]), `${tgt.file}: inline script harus valid`);
    }

    // Verify <head> theme script and metadata script execute cleanly
    const headThemeSandbox = {
      localStorage: { getItem: () => 'dark' },
      document: { querySelector: () => ({ content: 'light dark' }) }
    };
    assert.doesNotThrow(() => vm.runInNewContext(scriptMatches[0][1], headThemeSandbox));
    const metaSandbox = { window: {} };
    assert.doesNotThrow(() => vm.runInNewContext(scriptMatches[1][1], metaSandbox));
    assert.equal(metaSandbox.window.__APP_VERSION__, pkg.version);
    assert.equal(metaSandbox.window.__APP_LANG__, tgt.lang);
    assert.equal(metaSandbox.window.__APP_ASSET__, tgt.file);
    assert.ok(metaSandbox.window.__APP_I18N__ && typeof metaSandbox.window.__APP_I18N__ === 'object');
  }

  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.ok(html.includes('light-dark('), 'CSS modern light-dark() harus tetap utuh setelah minifikasi');
  assert.ok(html.includes(':has('), 'CSS modern :has() harus tetap utuh setelah minifikasi');
  assert.ok(html.includes('@supports not selector(:popover-open)'), 'CSS @supports popover fallback harus tetap utuh setelah minifikasi');
  assert.ok(/\[hidden\]\s*\{[^}]*display:\s*none\s*!important/i.test(html), 'CSS harus memaksa [hidden] { display: none !important }');
  assert.ok(/\.row-detail-list\s*\{[^}]*flex-shrink:\s*0/i.test(html), '.row-detail-list harus flex-shrink: 0 agar semua kolom bisa di-scroll');
  assert.ok(/\.tab-panel-scroll\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0/i.test(html), '.tab-panel-scroll > * harus flex-shrink: 0 agar tabel pivot tidak terjepit');
  assert.ok(html.includes('scrollbar-color:') && html.includes('.icon-btn-close:active'), 'Custom scrollbar dan feedback merah tombol close modal harus ada di bundle');
  assert.ok(html.includes('LocalSqlAnalytics') && html.includes('id="workspace-tablist"'), 'Fitur Observasi, Pivot & Chart, dan Tab Workspace harus ada di bundle');
  assert.ok(html.includes('copyPngToClipboard') && html.includes('id="pivot-export-menu"'), 'Tombol Copy Grafik dan dropdown PNG/SVG harus ada di bundle');
  assert.ok(html.includes('btn-show-all-cols-empty'), 'Tombol tampilkan semua kolom kosong harus ada di bundle');
  assert.ok(html.includes('<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,'), 'Inline SVG favicon harus ada di bundle');
  assert.ok(html.includes('showOpenFilePicker') && html.includes('showSaveFilePicker'), 'Dukungan File System Access API harus ada di bundle');
  assert.ok(
    html.includes('id="dialog-join"') &&
      html.includes('id="btn-sql-save-table"') &&
      html.includes('refreshDerivedTable'),
    'Fitur Visual Join Builder, simpan hasil SQL jadi tabel, dan refresh resep harus ada di bundle'
  );
  assert.ok(
    /\.filter-panel\s*\{[^}]*max-block-size:/i.test(html) &&
      /\.filter-rows\s*\{[^}]*overflow-y:\s*auto/i.test(html),
    'Panel filter harus membatasi tinggi dan mengaktifkan scroll internal agar tabel data tetap terlihat'
  );
  assert.ok(
    /\.tab-panel\s*\{[^}]*padding-block-start:\s*5px[^}]*padding-inline:\s*5px/i.test(html),
    'Panel tab harus menyediakan ruang untuk outline fokus tombol agar tidak terpotong'
  );
  assert.ok(
    html.includes('id="table-actions-menu"') && html.includes('id="btn-table-actions-more"'),
    'Menu overflow aksi tabel harus tersedia di bundle'
  );
  assert.ok(
    /#btn-toggle-filters\[aria-expanded=["']?true["']?\]\s*\{/i.test(html),
    'Tombol + Filter Kolom harus memiliki visual state aktif saat panel filter terbuka'
  );
});

test('embedded worker bundle executes in a single-realm Worker and initializes SQLite', async () => {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const match = html.match(/<script id="lsql-worker-source" type="text\/plain">([\s\S]*?)<\/script>/);
  assert.ok(match, 'Tag <script id="lsql-worker-source"> harus ada');
  const workerSource = match[1].replace(/<\\\/script/gi, '</script');

  // Verify classic inline app scripts parse cleanly
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 2, 'Harus ada script versi dan script app utama');
  for (const sm of scriptMatches) {
    assert.doesNotThrow(() => new vm.Script(sm[1]));
  }

  // Run the exact embedded worker code at global top-level inside a single-realm Worker
  // with module/exports/define removed from globalThis (matching a real browser Web Worker).
  const harness = `
    const vm = require('node:vm');
    const { parentPort } = require('node:worker_threads');
    let msgHandler = null;
    const savedModule = globalThis.module;
    const savedExports = globalThis.exports;
    delete globalThis.module;
    delete globalThis.exports;
    delete globalThis.define;

    globalThis.self = globalThis;
    globalThis.addEventListener = (type, fn) => { if (type === 'message') msgHandler = fn; };
    globalThis.postMessage = (data) => parentPort.postMessage(data);

    vm.runInThisContext(${JSON.stringify(workerSource)}, { filename: 'embedded-worker.js' });

    if (savedModule !== undefined) globalThis.module = savedModule;
    if (savedExports !== undefined) globalThis.exports = savedExports;

    parentPort.on('message', (data) => {
      if (msgHandler) msgHandler({ data });
    });
    parentPort.postMessage({
      ready: true,
      hasInitSqlJs: typeof globalThis.initSqlJs === 'function',
      hasPapa: typeof globalThis.Papa?.parse === 'function',
      hasEngine: typeof globalThis.DatabaseEngine === 'function'
    });
  `;

  const results = await new Promise((resolve, reject) => {
    const w = new Worker(harness, { eval: true });
    const out = {};
    w.on('message', (msg) => {
      if (msg.type === 'PROGRESS') return;
      if (msg.ready) {
        out.ready = msg;
        w.postMessage({ id: 1, action: 'initEmpty', payload: {} });
      } else if (msg.id === 1) {
        out.initResp = msg;
        w.postMessage({
          id: 2,
          action: 'importCsv',
          payload: {
            file: 'id,nama,status\n1,Budi,OPEN\n2,Ani,CLOSED\n',
            fileName: 'smoke.csv',
            fileSize: 40,
            mode: 'new'
          }
        });
      } else if (msg.id === 2) {
        out.importResp = msg;
        w.postMessage({
          id: 3,
          action: 'queryTable',
          payload: {
            tableName: msg.result.table.tableName,
            search: '^budi$',
            searchColumn: 'nama',
            searchOptions: { regex: true, caseSensitive: false }
          }
        });
      } else if (msg.id === 3) {
        out.queryResp = msg;
        w.postMessage({
          id: 4,
          action: 'importCsv',
          payload: {
            file: 'id,kota\n1,Jakarta\n2,Bandung\n',
            fileName: 'kota.csv',
            fileSize: 28,
            mode: 'new'
          }
        });
      } else if (msg.id === 4) {
        out.importRightResp = msg;
        w.postMessage({
          id: 5,
          action: 'previewJoin',
          payload: {
            baseTable: out.importResp.result.table.tableName,
            joins: [{
              joinType: 'LEFT',
              rightTable: msg.result.table.tableName,
              keys: [{ leftSourceIndex: 0, leftColumn: 'id', rightColumn: 'id' }]
            }]
          }
        });
      } else if (msg.id === 5) {
        out.previewJoinResp = msg;
        w.postMessage({
          id: 6,
          action: 'executeJoin',
          payload: {
            displayName: 'Joined Smoke',
            joinConfig: {
              baseTable: out.importResp.result.table.tableName,
              joins: [{
                joinType: 'LEFT',
                rightTable: out.importRightResp.result.table.tableName,
                keys: [{ leftSourceIndex: 0, leftColumn: 'id', rightColumn: 'id' }]
              }]
            }
          }
        });
      } else if (msg.id === 6) {
        out.execJoinResp = msg;
        w.terminate().then(() => resolve(out), reject);
      }
    });
    w.on('error', reject);
  });

  assert.equal(results.ready.hasInitSqlJs, true, 'initSqlJs harus tersedia di global worker');
  assert.equal(results.ready.hasPapa, true, 'PapaParse harus tersedia di global worker');
  assert.equal(results.ready.hasEngine, true, 'DatabaseEngine harus tersedia di global worker');
  assert.ok(results.initResp.ok, 'initEmpty di worker harus sukses: ' + JSON.stringify(results.initResp));
  assert.equal(results.initResp.result.stats.health, 'ok');
  assert.equal(results.initResp.result.tables.length, 0);
  assert.ok(results.importResp.ok, 'importCsv di worker harus sukses');
  assert.equal(results.importResp.result.rowsInserted, 2);
  assert.ok(results.queryResp.ok, 'queryTable regex di worker harus sukses');
  assert.equal(results.queryResp.result.totalMatches, 1);
  assert.equal(results.queryResp.result.rows[0].nama, 'Budi');
  assert.ok(results.previewJoinResp.ok, 'previewJoin di worker harus sukses');
  assert.equal(results.previewJoinResp.result.outputRowCount, 2);
  assert.ok(results.execJoinResp.ok, 'executeJoin di worker harus sukses');
  assert.equal(results.execJoinResp.result.rowCount, 2);
  assert.equal(results.execJoinResp.result.table.recipe.recipeType, 'join');
});

test('LocalSqlAnalytics palette has 16 unique colors, HSL fallback, and neutral Other color', () => {
  const analyticsCode = fs.readFileSync(path.join(rootDir, 'src', 'analytics-ui.js'), 'utf8');
  const sandbox = { window: {}, globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(analyticsCode, sandbox);
  const api = sandbox.window.LocalSqlAnalytics;
  assert.ok(api && Array.isArray(api.PALETTE), 'PALETTE harus diekspor');
  assert.ok(api.PALETTE.length >= 16, 'PALETTE minimal 16 warna');
  assert.equal(new Set(api.PALETTE).size, api.PALETTE.length, 'Semua warna PALETTE harus unik');
  assert.equal(api.getSeriesColor(0, true), '#64748b', 'Kategori (Lainnya) harus memakai warna netral #64748b');
  const c16 = api.getSeriesColor(16, false);
  const c17 = api.getSeriesColor(17, false);
  assert.ok(c16.startsWith('hsl(') && c17.startsWith('hsl('), 'Fallback >= 16 harus memakai HSL');
  assert.notEqual(c16, c17, 'Warna HSL berurutan tidak boleh sama');
  assert.notEqual(c16, api.PALETTE[0], 'Warna ke-17 tidak boleh mengulang PALETTE[0]');

  assert.equal(typeof api.computeExportViewBox, 'function', 'computeExportViewBox harus diekspor');
  const cropped = api.computeExportViewBox({
    getAttribute: () => '0 0 1300 320',
    getBBox: () => ({ x: 88.3, y: 24.2, width: 491.4, height: 256.5 })
  });
  assert.deepEqual({ ...cropped }, { x: 68, y: 4, width: 532, height: 297 }, 'Auto-crop harus memangkas ruang kosong dengan padding 20px');

  const fallbackZero = api.computeExportViewBox({
    getAttribute: () => '0 0 1300 320',
    getBBox: () => ({ x: 0, y: 0, width: 0, height: 0 })
  });
  assert.deepEqual({ ...fallbackZero }, { x: 0, y: 0, width: 1300, height: 320 }, 'Fallback ke viewBox asli saat getBBox bernilai 0x0');

  const fallbackErr = api.computeExportViewBox({
    getAttribute: () => '0 0 1300 320',
    getBBox: () => { throw new Error('hidden'); }
  });
  assert.deepEqual({ ...fallbackErr }, { x: 0, y: 0, width: 1300, height: 320 }, 'Fallback ke viewBox asli saat getBBox melempar error');
});
