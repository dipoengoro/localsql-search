import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const localesDir = path.join(rootDir, 'src', 'locales');
const LANGS = ['id', 'en', 'zh', 'es', 'ja', 'de'];

function readLocale(lang) {
  return JSON.parse(fs.readFileSync(path.join(localesDir, `${lang}.json`), 'utf8'));
}

function extractPlaceholders(str) {
  const matches = String(str).match(/\{(\w+)\}/g) || [];
  return [...new Set(matches)].sort();
}

test('all 6 locale files share identical keys, non-empty values, and matching placeholders', () => {
  const master = readLocale('id');
  const masterKeys = Object.keys(master).filter((k) => k !== '_meta').sort();
  assert.ok(masterKeys.length > 200, 'Harus ada > 200 key terjemahan');

  for (const lang of LANGS) {
    const loc = readLocale(lang);
    assert.ok(loc._meta && loc._meta.code === lang, `_meta.code harus ${lang}`);
    assert.ok(loc._meta.htmlLang, `_meta.htmlLang harus ada untuk ${lang}`);
    assert.ok(loc._meta.locale, `_meta.locale harus ada untuk ${lang}`);
    assert.ok(loc._meta.name, `_meta.name harus ada untuk ${lang}`);

    const keys = Object.keys(loc).filter((k) => k !== '_meta').sort();
    assert.deepEqual(keys, masterKeys, `Daftar key di ${lang}.json harus identik dengan id.json`);

    for (const k of masterKeys) {
      assert.equal(typeof loc[k], 'string', `${lang}.json[${k}] harus string`);
      assert.ok(loc[k].trim().length > 0, `${lang}.json[${k}] tidak boleh kosong`);
      assert.deepEqual(
        extractPlaceholders(loc[k]),
        extractPlaceholders(master[k]),
        `Placeholder pada ${lang}.json[${k}] harus sama dengan id.json[${k}]`
      );
    }
  }
});

test('all data-i18n* attributes in index.html and t(...) calls in JS exist in id.json', () => {
  const master = readLocale('id');
  const html = fs.readFileSync(path.join(rootDir, 'src', 'index.html'), 'utf8');
  const attrRe = /data-i18n(?:-(?:rich|placeholder|title|aria))?="([^"]+)"/g;
  let m;
  let htmlCount = 0;
  while ((m = attrRe.exec(html)) !== null) {
    htmlCount++;
    assert.ok(Object.prototype.hasOwnProperty.call(master, m[1]), `Key HTML tidak ditemukan di id.json: ${m[1]}`);
  }
  assert.ok(htmlCount > 100, 'src/index.html harus memakai atribut data-i18n*');

  for (const rel of ['src/app.js', 'src/analytics-ui.js']) {
    const code = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    const callRe = /\bt\(\s*'([^']+)'/g;
    let cm;
    while ((cm = callRe.exec(code)) !== null) {
      assert.ok(Object.prototype.hasOwnProperty.call(master, cm[1]), `Key ${rel} tidak ditemukan di id.json: ${cm[1]}`);
    }
  }
});

test('LocalSqlI18n formats keys, placeholders, buckets, and rich text safely', () => {
  const i18nCode = fs.readFileSync(path.join(rootDir, 'src', 'i18n.js'), 'utf8');
  const sandbox = {
    window: {
      __APP_LANG__: 'en',
      __APP_LOCALE__: 'en-US',
      __APP_ASSET__: 'localsql-en.html',
      __APP_I18N__: {
        'common.empty_bucket': '(Empty)',
        'common.other_bucket': '(Other)',
        'greet.msg': 'Hello {name} ({count})',
        'rich.sample': 'Use `SELECT` for **bold** and *italic* text.'
      }
    },
    globalThis: {}
  };
  sandbox.globalThis = sandbox.window;
  vm.runInNewContext(i18nCode, sandbox);
  const api = sandbox.window.LocalSqlI18n;

  assert.equal(api.getLang(), 'en');
  assert.equal(api.getLocale(), 'en-US');
  assert.equal(api.getAssetName(), 'localsql-en.html');
  assert.equal(api.t('greet.msg', { name: 'Ana', count: 3 }), 'Hello Ana (3)');
  assert.equal(api.t('missing.key'), 'missing.key');
  assert.equal(api.displayBucket('(Kosong)'), '(Empty)');
  assert.equal(api.displayBucket('(Lainnya)'), '(Other)');
  assert.equal(api.displayBucket('Normal'), 'Normal');

  const children = [];
  const fakeDoc = {
    createTextNode: (txt) => ({ type: 'text', textContent: txt }),
    createElement: (tag) => ({ type: tag, textContent: '' })
  };
  const fakeEl = {
    ownerDocument: fakeDoc,
    textContent: '',
    appendChild: (node) => children.push(node)
  };
  api.setRichText(fakeEl, api.t('rich.sample'));
  assert.deepEqual(children, [
    { type: 'text', textContent: 'Use ' },
    { type: 'code', textContent: 'SELECT' },
    { type: 'text', textContent: ' for ' },
    { type: 'strong', textContent: 'bold' },
    { type: 'text', textContent: ' and ' },
    { type: 'em', textContent: 'italic' },
    { type: 'text', textContent: ' text.' }
  ]);
});
