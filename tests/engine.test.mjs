import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import Papa from 'papaparse';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const engineCode = fs.readFileSync(path.resolve(__dirname, '../src/db-engine.js'), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', engineCode)(mod, mod.exports);
const { DatabaseEngine, normalizeHeaders, slugifyTableName, detectColumnType, parseDateToMs, formatDateBucket } = mod.exports;

let SQL;
test.before(async () => {
  SQL = await initSqlJs({ useOldExtensionFunctions: false });
});

function createEngine() {
  const eng = new DatabaseEngine(SQL, Papa);
  eng.initEmpty();
  return eng;
}

test('normalizeHeaders handles BOM, empty, and duplicate names', () => {
  const out = normalizeHeaders(['\uFEFFName', '  ', 'name', 'Email', 'NAME', '_lsql_rowid']);
  assert.deepEqual(out, ['Name', 'col_2', 'name_2', 'Email', 'NAME_3', 'col_6']);
});

test('slugifyTableName prefixes safely and avoids collisions', () => {
  assert.equal(slugifyTableName('2026-Tiket.csv', []), 't_2026_tiket');
  assert.equal(slugifyTableName('tiket.csv', ['t_tiket']), 't_tiket_2');
});

test('initEmpty and settings persist across export and reload', () => {
  const eng = createEngine();
  const initial = eng.getSettings();
  assert.equal(initial.theme, 'system');
  assert.equal(initial.auto_save_sqlite, 'true');

  eng.setSettings({
    theme: 'dark',
    github_repo: 'user/localsql-search',
    page_size: '250',
    auto_save_sqlite: 'false',
    active_table: 't_demo'
  });

  const bytes = eng.exportSqliteBytes();
  eng.close();

  const eng2 = new DatabaseEngine(SQL, Papa);
  const summary = eng2.loadFromUint8Array(bytes);
  assert.equal(summary.settings.theme, 'dark');
  assert.equal(summary.settings.github_repo, 'user/localsql-search');
  assert.equal(summary.settings.page_size, '250');
  assert.equal(summary.settings.auto_save_sqlite, 'false');
  assert.equal(summary.settings.active_table, 't_demo');
  eng2.close();
});

test('multi-CSV import: new table, append with new columns, append without new columns, replace preserving prefs', async () => {
  const eng = createEngine();

  const csv1 = '\uFEFFid,nama,kota,harga\n1,"Budi, Santoso",Jakarta,10000\n2,Ani,Bandung,25000\n3,budi hartono,Surabaya,5000\n';
  const r1 = await eng.importCsv({
    fileOrText: csv1,
    fileName: 'tiket.csv',
    mode: 'new',
    displayName: 'Tiket Utama'
  });
  assert.equal(r1.rowsInserted, 3);
  assert.equal(r1.table.columns.length, 4);
  const tableName = r1.table.tableName;

  // Customize column visibility & width
  const updatedCols = r1.table.columns.map((c) =>
    c.name === 'kota' ? { ...c, visible: false, width: 90 } : c
  );
  eng.updateTableColumns(tableName, updatedCols);

  // Append CSV with extra column 'status'
  const csv2 = 'id,nama,status\n4,Citra,OPEN\n5,Dedi,CLOSED\n';
  const r2 = await eng.importCsv({
    fileOrText: csv2,
    fileName: 'tiket_part2.csv',
    mode: 'append',
    tableName,
    addMissingColumns: true
  });
  assert.equal(r2.rowsInserted, 2);
  assert.equal(r2.table.rowCount, 5);
  assert.ok(r2.table.columns.some((c) => c.name === 'status'));

  // Append without adding extra columns
  const csv3 = 'id,nama,ignored_col\n6,Eka,XYZ\n';
  const r3 = await eng.importCsv({
    fileOrText: csv3,
    fileName: 'tiket_part3.csv',
    mode: 'append',
    tableName,
    addMissingColumns: false
  });
  assert.equal(r3.rowsInserted, 1);
  assert.equal(r3.table.rowCount, 6);
  assert.ok(!r3.table.columns.some((c) => c.name === 'ignored_col'));

  // Replace table: should keep 'kota' hidden & width 90
  const csvReplace = 'id,nama,kota\n10,Fajar,Medan\n';
  const r4 = await eng.importCsv({
    fileOrText: csvReplace,
    fileName: 'tiket_new.csv',
    mode: 'replace',
    tableName
  });
  assert.equal(r4.table.rowCount, 1);
  const kotaMeta = r4.table.columns.find((c) => c.name === 'kota');
  assert.equal(kotaMeta.visible, false);
  assert.equal(kotaMeta.width, 90);

  // Import a second independent table
  const csvSecond = 'kode,label\nA1,Alpha\nB2,Beta\n';
  const r5 = await eng.importCsv({
    fileOrText: csvSecond,
    fileName: 'referensi.csv',
    mode: 'new'
  });
  assert.equal(eng.listTables().length, 2);
  assert.equal(r5.stats.tableCount, 2);
  assert.equal(r5.stats.totalRows, 3);
  eng.close();
});

test('advanced search: all/specific col, case-sensitive, whole word, exact, regex, invalid regex, filters', async () => {
  const eng = createEngine();
  const csv = [
    'id,name,notes,amount',
    '1,Alice,cat sleeps here,100',
    '2,alice,concatenate strings,250',
    '3,Bob,CAT naps,50',
    '4,Charlie,,0',
    '5,Dave,Order #AB-42 confirmed,500'
  ].join('\n');

  const imp = await eng.importCsv({ fileOrText: csv, fileName: 'search.csv', mode: 'new' });
  const t = imp.table.tableName;

  // All columns contains (case-insensitive)
  assert.equal(eng.queryTable({ tableName: t, search: 'alice', searchColumn: '__all__' }).totalMatches, 2);

  // Case-sensitive
  assert.equal(
    eng.queryTable({ tableName: t, search: 'Alice', searchColumn: 'name', searchOptions: { caseSensitive: true } })
      .totalMatches,
    1
  );

  // Whole word (\b) should match 'cat' and 'CAT' but NOT 'concatenate'
  assert.equal(
    eng.queryTable({ tableName: t, search: 'cat', searchColumn: 'notes', searchOptions: { wholeWord: true } })
      .totalMatches,
    2
  );

  // Exact match
  assert.equal(
    eng.queryTable({
      tableName: t,
      search: 'alice',
      searchColumn: 'name',
      searchOptions: { exactMatch: true, caseSensitive: false }
    }).totalMatches,
    2
  );
  assert.equal(
    eng.queryTable({
      tableName: t,
      search: 'alice',
      searchColumn: 'name',
      searchOptions: { exactMatch: true, caseSensitive: true }
    }).totalMatches,
    1
  );

  // Regex valid
  assert.equal(
    eng.queryTable({
      tableName: t,
      search: '#[A-Z]{2}-\\d+',
      searchColumn: 'notes',
      searchOptions: { regex: true }
    }).totalMatches,
    1
  );

  // Regex invalid throws structured error
  assert.throws(
    () => eng.queryTable({ tableName: t, search: '[invalid(', searchOptions: { regex: true } }),
    (err) => err.errorCode === 'INVALID_REGEX'
  );

  // Multi-column filters AND / OR / numeric / is_empty
  assert.equal(
    eng.queryTable({
      tableName: t,
      filters: [{ column: 'amount', operator: 'gt', value: '99' }],
      filterLogic: 'AND'
    }).totalMatches,
    3
  );
  assert.equal(
    eng.queryTable({
      tableName: t,
      filters: [
        { column: 'notes', operator: 'is_empty' },
        { column: 'name', operator: 'starts_with', value: 'Bo' }
      ],
      filterLogic: 'OR'
    }).totalMatches,
    2
  );
  assert.equal(
    eng.queryTable({
      tableName: t,
      filters: [{ column: 'notes', operator: 'not_contains', value: 'cat' }],
      filterLogic: 'AND'
    }).totalMatches,
    2
  );

  // Sorting & pagination
  const sorted = eng.queryTable({
    tableName: t,
    sortColumn: 'name',
    sortDir: 'desc',
    page: 1,
    pageSize: 2
  });
  assert.equal(sorted.rows.length, 2);
  assert.equal(sorted.totalPages, 3);
  assert.equal(sorted.rows[0].name, 'Dave');
  assert.equal(sorted.rows[1].name, 'Charlie');

  eng.close();
});

test('column updates and CSV export respect visibility, filters, and BOM', async () => {
  const eng = createEngine();
  const csv = 'a,b,c\n1,foo,x\n2,bar,y\n3,foo,z\n';
  const imp = await eng.importCsv({ fileOrText: csv, fileName: 'exp.csv', mode: 'new' });
  const t = imp.table.tableName;

  // Hide column b and reorder c before a
  eng.updateTableColumns(t, [
    { name: 'c', label: 'c', visible: true, width: 120, order: 0 },
    { name: 'a', label: 'a', visible: true, width: 90, order: 1 },
    { name: 'b', label: 'b', visible: false, width: 180, order: 2 }
  ]);

  const filteredCsv = eng.exportQueryCsv({
    tableName: t,
    search: 'foo',
    searchColumn: 'b',
    visibleColumnsOnly: true,
    exportAllRows: false,
    includeBom: true
  });
  assert.equal(filteredCsv.rowCount, 2);
  assert.equal(filteredCsv.columnCount, 2);
  assert.ok(filteredCsv.csv.startsWith('\uFEFFc,a'));
  assert.ok(!filteredCsv.csv.includes('bar'));

  const allCsv = eng.exportQueryCsv({
    tableName: t,
    visibleColumnsOnly: false,
    exportAllRows: true,
    includeBom: false
  });
  assert.equal(allCsv.rowCount, 3);
  assert.equal(allCsv.columnCount, 3);
  assert.ok(allCsv.csv.startsWith('c,a,b'));
  eng.close();
});

test('auto-discovers tables from an external SQLite database without _lsql_ metadata', () => {
  const rawDb = new SQL.Database();
  rawDb.run('CREATE TABLE users (id INT, email TEXT); INSERT INTO users VALUES (1, "a@b.com"), (2, "c@d.com");');
  const bytes = rawDb.export();
  rawDb.close();

  const eng = new DatabaseEngine(SQL, Papa);
  const summary = eng.loadFromUint8Array(bytes);
  assert.equal(summary.tables.length, 1);
  assert.equal(summary.tables[0].tableName, 'users');
  assert.equal(summary.tables[0].rowCount, 2);

  const q = eng.queryTable({ tableName: 'users', search: 'c@d' });
  assert.equal(q.totalMatches, 1);
  assert.equal(q.rows[0].email, 'c@d.com');

  const afterDel = eng.deleteTable('users');
  assert.equal(afterDel.tables.length, 0);
  eng.close();
});

test('getStats reports memory health metadata', () => {
  const eng = createEngine();
  const st = eng.getStats();
  assert.equal(st.health, 'ok');
  assert.ok(st.warnBytes < st.highBytes);
  assert.equal(st.tableCount, 0);
  eng.close();
});

test('importCsv and inspectCsvPreview support first_row, default, and custom headers', async () => {
  const eng = createEngine();
  const noHeaderCsv = '\uFEFF101,Budi,Jakarta\n102,Ani,Bandung\n';

  // Preview with default headers keeps row 1 as data & strips BOM
  const prevDefault = await eng.inspectCsvPreview(noHeaderCsv, { headerMode: 'default' });
  assert.deepEqual(prevDefault.headers, ['col_1', 'col_2', 'col_3']);
  assert.equal(prevDefault.skipFirst, false);
  assert.equal(prevDefault.previewRows.length, 2);
  assert.deepEqual(prevDefault.previewRows[0], ['101', 'Budi', 'Jakarta']);
  assert.deepEqual(prevDefault.firstRowRaw, ['101', 'Budi', 'Jakarta']);

  // Import with default headers includes row 1 as data
  const impDefault = await eng.importCsv({
    fileOrText: noHeaderCsv,
    fileName: 'no_header.csv',
    mode: 'new',
    headerMode: 'default'
  });
  assert.equal(impDefault.rowsInserted, 2);
  assert.deepEqual(impDefault.table.columns.map((c) => c.name), ['col_1', 'col_2', 'col_3']);
  const qDefault = eng.queryTable({ tableName: impDefault.table.tableName });
  assert.equal(qDefault.rows[0].col_1, '101');
  assert.equal(qDefault.rows[0].col_2, 'Budi');

  // Preview custom headers + schemaDiff against target table
  const prevCustom = await eng.inspectCsvPreview(noHeaderCsv, {
    headerMode: 'custom',
    customHeaders: ['id', 'nama', ''],
    skipFirstRow: false,
    compareTable: impDefault.table.tableName
  });
  assert.deepEqual(prevCustom.headers, ['id', 'nama', 'col_3']);
  assert.equal(prevCustom.skipFirst, false);
  assert.deepEqual(prevCustom.schemaDiff.matched, ['col_3']);
  assert.deepEqual(prevCustom.schemaDiff.added, ['id', 'nama']);

  // Import custom headers with skipFirstRow = false (normalizes empty/duplicates)
  const impCustomKeep = await eng.importCsv({
    fileOrText: noHeaderCsv,
    fileName: 'custom_keep.csv',
    mode: 'new',
    headerMode: 'custom',
    customHeaders: ['nama', 'nama', ''],
    skipFirstRow: false
  });
  assert.equal(impCustomKeep.rowsInserted, 2);
  assert.deepEqual(impCustomKeep.table.columns.map((c) => c.name), ['nama', 'nama_2', 'col_3']);
  const qKeep = eng.queryTable({ tableName: impCustomKeep.table.tableName });
  assert.equal(qKeep.rows[0].nama, '101');

  // Import custom headers with skipFirstRow = true skips row 1
  const withOldHeader = 'old_a,old_b,old_c\n201,Citra,Surabaya\n202,Dedi,Medan\n';
  const impCustomSkip = await eng.importCsv({
    fileOrText: withOldHeader,
    fileName: 'custom_skip.csv',
    mode: 'new',
    headerMode: 'custom',
    customHeaders: ['kode', 'nama', 'kota'],
    skipFirstRow: true
  });
  assert.equal(impCustomSkip.rowsInserted, 2);
  assert.deepEqual(impCustomSkip.table.columns.map((c) => c.name), ['kode', 'nama', 'kota']);
  const qSkip = eng.queryTable({ tableName: impCustomSkip.table.tableName });
  assert.equal(qSkip.rows[0].kode, '201');
  assert.equal(qSkip.rows[0].nama, 'Citra');

  eng.close();
});

test('strips Excel sep= directive with UTF-8 BOM and handles multiline quoted fields', async () => {
  const eng = createEngine();
  const commaCsv =
    '\uFEFFsep=,\r\n' +
    '"No","Title","Notes"\r\n' +
    '1,"Ticket A","Line 1\r\nLine 2\r\n\r\nLine 3"\r\n' +
    '2,"Ticket B","Simple note"\r\n';

  const prev = await eng.inspectCsvPreview(commaCsv, { headerMode: 'first_row' });
  assert.equal(prev.sepDirective, ',');
  assert.equal(prev.delimiter, ',');
  assert.deepEqual(prev.headers, ['No', 'Title', 'Notes']);
  assert.equal(prev.previewRows.length, 2);
  assert.equal(prev.previewRows[0][1], 'Ticket A');
  assert.ok(prev.previewRows[0][2].includes('Line 3'));

  const imp = await eng.importCsv({
    fileOrText: commaCsv,
    fileName: 'excel_comma.csv',
    mode: 'new'
  });
  assert.equal(imp.sepDirective, ',');
  assert.equal(imp.rowsInserted, 2);
  assert.equal(imp.table.columns.length, 3);
  const q = eng.queryTable({ tableName: imp.table.tableName });
  assert.equal(q.rows[0].Title, 'Ticket A');
  assert.equal(q.rows[1].Notes, 'Simple note');

  // Test semicolon sep=; directive via Blob input (mirrors browser File slicing)
  const semiCsv = '\uFEFFsep=;\r\nid;name;city\r\n1;Budi;Jakarta\r\n2;Ani;Bandung\r\n';
  const semiBlob = new Blob([Buffer.from(semiCsv, 'utf8')], { type: 'text/csv' });
  const prevFileReader = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsText(b) {
      b.text().then(
        (res) => this.onload && this.onload({ target: { result: res } }),
        (err) => this.onerror && this.onerror(err)
      );
    }
  };
  try {
    const prevSemi = await eng.inspectCsvPreview(semiBlob, { headerMode: 'first_row' });
    assert.equal(prevSemi.sepDirective, ';');
    assert.equal(prevSemi.delimiter, ';');
    assert.deepEqual(prevSemi.headers, ['id', 'name', 'city']);
    assert.equal(prevSemi.previewRows.length, 2);
    assert.deepEqual(prevSemi.previewRows[0], ['1', 'Budi', 'Jakarta']);
  } finally {
    if (prevFileReader === undefined) delete globalThis.FileReader;
    else globalThis.FileReader = prevFileReader;
  }

  eng.close();
});

test('sequential updateTableColumns preserves hidden columns and resized widths', async () => {
  const eng = createEngine();
  const csv = 'c1,c2,c3,c4\n1,2,3,4\n';
  const imp = await eng.importCsv({ fileOrText: csv, fileName: 'cols.csv', mode: 'new' });
  const t = imp.table.tableName;

  // Hide c2
  let cols = eng.getTableMeta(t).columns.map((c) => (c.name === 'c2' ? { ...c, visible: false } : c));
  eng.updateTableColumns(t, cols);

  // Hide c4 based on latest persisted state
  cols = eng.getTableMeta(t).columns.map((c) => (c.name === 'c4' ? { ...c, visible: false } : c));
  eng.updateTableColumns(t, cols);

  // Resize c1 based on latest persisted state
  cols = eng.getTableMeta(t).columns.map((c) => (c.name === 'c1' ? { ...c, width: 92 } : c));
  const after = eng.updateTableColumns(t, cols);

  assert.equal(after.columns.find((c) => c.name === 'c1').width, 92);
  assert.equal(after.columns.find((c) => c.name === 'c2').visible, false);
  assert.equal(after.columns.find((c) => c.name === 'c3').visible, true);
  assert.equal(after.columns.find((c) => c.name === 'c4').visible, false);
  eng.close();
});

test('detectColumnType, parseDateToMs, and type-aware numeric/date sorting', async () => {
  assert.equal(detectColumnType(['1', '10', '200', '-5.5', '0']), 'number');
  // Preserve leading-zero identifiers as text
  assert.equal(detectColumnType(['08123456', '0819999', '0811111']), 'text');
  assert.equal(detectColumnType(['https://example.com/a', 'http://test.local']), 'url');
  assert.equal(detectColumnType(['true', 'false', 'ya', 'tidak']), 'boolean');
  assert.equal(detectColumnType(['2026-12-01', '2026-01-15', '2026-05-20']), 'date');
  assert.equal(detectColumnType(['30/12/2026', '02/01/2026', '15/06/2026']), 'date');
  assert.ok(parseDateToMs('30/12/2026') > parseDateToMs('02/01/2026'));

  const eng = createEngine();
  const csv = [
    'no,phone,tgl,link',
    '10,08111,30/12/2026,https://a.test',
    '2,08222,02/01/2026,https://b.test',
    '100,08333,15/06/2026,https://c.test',
    '1,08444,,https://d.test'
  ].join('\n');

  const imp = await eng.importCsv({ fileOrText: csv, fileName: 'types.csv', mode: 'new' });
  const t = imp.table.tableName;
  const colTypes = Object.fromEntries(imp.table.columns.map((c) => [c.name, c.type]));
  assert.equal(colTypes.no, 'number');
  assert.equal(colTypes.phone, 'text');
  assert.equal(colTypes.tgl, 'date');
  assert.equal(colTypes.link, 'url');

  // Numeric sort: 1, 2, 10, 100 (not 1, 10, 100, 2)
  const numSorted = eng.queryTable({ tableName: t, sortColumn: 'no', sortDir: 'asc' });
  assert.deepEqual(numSorted.rows.map((r) => r.no), ['1', '2', '10', '100']);

  // Date sort (DD/MM/YYYY): empty last, 02/01/2026 < 15/06/2026 < 30/12/2026
  const dateSorted = eng.queryTable({ tableName: t, sortColumn: 'tgl', sortDir: 'asc' });
  assert.deepEqual(dateSorted.rows.map((r) => r.tgl), ['02/01/2026', '15/06/2026', '30/12/2026', '']);

  // Manual type override persists across updateTableColumns
  const overridden = eng.updateTableColumns(
    t,
    imp.table.columns.map((c) => (c.name === 'no' ? { ...c, type: 'text' } : c))
  );
  assert.equal(overridden.columns.find((c) => c.name === 'no').type, 'text');
  const textSorted = eng.queryTable({ tableName: t, sortColumn: 'no', sortDir: 'asc' });
  assert.deepEqual(textSorted.rows.map((r) => r.no), ['1', '10', '100', '2']);
  eng.close();
});

test('Saved Views CRUD persists in SQLite and cascades on deleteTable', async () => {
  const eng = createEngine();
  const imp = await eng.importCsv({ fileOrText: 'id,nama\n1,A\n2,B\n', fileName: 'v.csv', mode: 'new' });
  const t = imp.table.tableName;

  const saved = eng.saveView({
    tableName: t,
    name: 'Ringkas',
    state: { search: 'A', sortColumn: 'id', sortDir: 'desc' }
  });
  assert.equal(saved.views.length, 1);
  assert.equal(saved.view.name, 'Ringkas');
  assert.equal(saved.view.state.search, 'A');

  const bytes = eng.exportSqliteBytes();
  eng.close();

  const eng2 = new DatabaseEngine(SQL, Papa);
  eng2.loadFromUint8Array(bytes);
  const views = eng2.listViews(t);
  assert.equal(views.length, 1);
  assert.equal(views[0].state.sortColumn, 'id');

  eng2.deleteView(views[0].viewId);
  assert.equal(eng2.listViews(t).length, 0);

  eng2.saveView({ tableName: t, name: 'Temp', state: {} });
  eng2.deleteTable(t);
  assert.equal(eng2.listViews(t).length, 0);
  eng2.close();
});

test('append deduplication supports skip (including in-file dupes) and update strategies', async () => {
  const eng = createEngine();
  const baseCsv = 'id,nama,status\n1,Budi,OPEN\n2,Ani,OPEN\n,TanpaID,OPEN\n';
  const imp = await eng.importCsv({ fileOrText: baseCsv, fileName: 'base.csv', mode: 'new' });
  const t = imp.table.tableName;

  // Skip duplicates (id=2 already exists, id=3 appears twice in same file, empty id is never deduped)
  const appendSkip = 'id,nama,status\n2,Ani Baru,CLOSED\n3,Citra,OPEN\n3,Citra Dup,CLOSED\n,TanpaID2,OPEN\n';
  const rSkip = await eng.importCsv({
    fileOrText: appendSkip,
    fileName: 'p2.csv',
    mode: 'append',
    tableName: t,
    dedupColumn: 'id',
    dedupStrategy: 'skip'
  });
  assert.equal(rSkip.rowsInserted, 2);
  assert.equal(rSkip.rowsSkipped, 2);
  assert.equal(rSkip.rowsUpdated, 0);
  assert.equal(rSkip.table.rowCount, 5);

  // Update duplicates (id=1 updated to Budi Updated / CLOSED, id=4 inserted)
  const appendUpd = 'id,nama,status\n1,Budi Updated,CLOSED\n4,Dedi,OPEN\n';
  const rUpd = await eng.importCsv({
    fileOrText: appendUpd,
    fileName: 'p3.csv',
    mode: 'append',
    tableName: t,
    dedupColumn: 'id',
    dedupStrategy: 'update'
  });
  assert.equal(rUpd.rowsInserted, 1);
  assert.equal(rUpd.rowsUpdated, 1);
  assert.equal(rUpd.rowsSkipped, 0);
  const q1 = eng.queryTable({ tableName: t, search: '1', searchColumn: 'id', searchOptions: { exactMatch: true } });
  assert.equal(q1.rows[0].nama, 'Budi Updated');
  assert.equal(q1.rows[0].status, 'CLOSED');
  eng.close();
});

test('formatDateBucket and profileTable compute stats, histograms, trends, and topValues', async () => {
  assert.equal(formatDateBucket('2026-12-30', 'day'), '2026-12-30');
  assert.equal(formatDateBucket('30/12/2026', 'month'), '2026-12');
  assert.equal(formatDateBucket('2026-12-30', 'year'), '2026');
  assert.ok(/^\d{4}-W\d{2}$/.test(formatDateBucket('2026-12-30', 'week')));

  const eng = createEngine();
  const csv = [
    'id,grup,durasi,tgl',
    '1,Alpha,10,2026-12-01',
    '2,Alpha,20,2026-12-01',
    '3,Beta,30,2026-12-02',
    '4,Beta,40,2026-12-03',
    '5,Alpha,,2026-12-03'
  ].join('\n');
  const imp = await eng.importCsv({ fileOrText: csv, fileName: 'prof.csv', mode: 'new' });
  const t = imp.table.tableName;

  const profAll = eng.profileTable({ tableName: t, scope: 'all' });
  assert.equal(profAll.rowCount, 5);
  assert.equal(profAll.emptyCells, 1);
  const durProf = profAll.columns.find((c) => c.name === 'durasi');
  assert.equal(durProf.numericStats.min, 10);
  assert.equal(durProf.numericStats.max, 40);
  assert.equal(durProf.numericStats.sum, 100);
  assert.equal(durProf.numericStats.avg, 25);
  assert.ok(durProf.histogram.length > 0);

  const grupProf = profAll.columns.find((c) => c.name === 'grup');
  assert.equal(grupProf.topValues[0].value, 'Alpha');
  assert.equal(grupProf.topValues[0].count, 3);

  const tglProf = profAll.columns.find((c) => c.name === 'tgl');
  assert.equal(tglProf.dateRange.minDate, '2026-12-01');
  assert.equal(tglProf.trend.length, 3);

  // Filtered scope
  const profFilt = eng.profileTable({ tableName: t, scope: 'filtered', search: 'Beta', searchColumn: 'grup' });
  assert.equal(profFilt.rowCount, 2);
  assert.equal(profFilt.columns.find((c) => c.name === 'durasi').numericStats.sum, 70);
  eng.close();
});

test('runPivot supports 1D and 2D cross-tab, date grain, and exportPivotCsv', async () => {
  const eng = createEngine();
  const csv = [
    'tgl,grup,status,nilai',
    '2026-11-05,Alpha,OPEN,10',
    '2026-11-12,Alpha,CLOSED,20',
    '2026-12-01,Beta,OPEN,30',
    '2026-12-15,Alpha,OPEN,40'
  ].join('\n');
  const imp = await eng.importCsv({ fileOrText: csv, fileName: 'piv.csv', mode: 'new' });
  const t = imp.table.tableName;

  // 1D sum grouped by month
  const p1 = eng.runPivot({
    tableName: t,
    scope: 'all',
    rowColumn: 'tgl',
    rowDateGrain: 'month',
    agg: 'sum',
    valueColumn: 'nilai',
    sortBy: 'label_asc'
  });
  assert.equal(p1.is2D, false);
  assert.equal(p1.grandTotal, 100);
  assert.equal(p1.rows.length, 2);
  assert.equal(p1.rows[0].rowKey, '2026-11');
  assert.equal(p1.rows[0].total, 30);
  assert.equal(p1.rows[1].rowKey, '2026-12');
  assert.equal(p1.rows[1].total, 70);

  // 2D cross-tab grup x status (count)
  const p2 = eng.runPivot({
    tableName: t,
    scope: 'all',
    rowColumn: 'grup',
    colColumn: 'status',
    agg: 'count'
  });
  assert.equal(p2.is2D, true);
  assert.equal(p2.grandTotal, 4);
  assert.deepEqual(p2.colKeys.sort(), ['CLOSED', 'OPEN']);
  const alphaRow = p2.rows.find((r) => r.rowKey === 'Alpha');
  assert.equal(alphaRow.values.OPEN, 2);
  assert.equal(alphaRow.values.CLOSED, 1);
  assert.equal(alphaRow.total, 3);

  const exported = eng.exportPivotCsv({ pivotResult: p2, includeBom: true });
  assert.ok(exported.csv.startsWith('\uFEFFgrup,'));
  assert.ok(exported.csv.includes('Grand Total'));
  eng.close();
});

test('Pivot Presets, Saved Queries, and Read-Only SQL Console work and enforce safety', async () => {
  const eng = createEngine();
  const imp = await eng.importCsv({ fileOrText: 'id,nama,val\n1,A,10\n2,B,20\n', fileName: 'sql.csv', mode: 'new' });
  const t = imp.table.tableName;

  // Pivot preset & Saved query
  eng.savePivot({ tableName: t, name: 'Per Nama', config: { rowColumn: 'nama', agg: 'sum', valueColumn: 'val' } });
  eng.saveQuery({ name: 'Top Row', sqlText: `SELECT id, nama FROM "${t}" ORDER BY id DESC` });

  const bytes = eng.exportSqliteBytes();
  eng.close();

  const eng2 = new DatabaseEngine(SQL, Papa);
  eng2.loadFromUint8Array(bytes);
  assert.equal(eng2.listPivots(t).length, 1);
  assert.equal(eng2.listQueries().length, 1);

  const sqlRes = eng2.runReadOnlySql({ sql: `SELECT id, nama FROM "${t}" ORDER BY CAST(val AS REAL) DESC;` });
  assert.deepEqual(sqlRes.columns, ['id', 'nama']);
  assert.equal(sqlRes.rowCount, 2);
  assert.equal(sqlRes.rows[0][1], 'B');

  // Read-only enforcement
  assert.throws(() => eng2.runReadOnlySql({ sql: `DROP TABLE "${t}"` }), (e) => e.errorCode === 'FORBIDDEN_SQL');
  assert.throws(() => eng2.runReadOnlySql({ sql: `DELETE FROM "${t}"` }), (e) => e.errorCode === 'FORBIDDEN_SQL');
  assert.throws(() => eng2.runReadOnlySql({ sql: `SELECT 1; DROP TABLE "${t}"` }), (e) => e.errorCode === 'FORBIDDEN_SQL');

  // Cascade delete pivots on deleteTable
  eng2.deleteTable(t);
  assert.equal(eng2.listPivots(t).length, 0);
  eng2.close();
});

test('Join Builder: LEFT, INNER, RIGHT, FULL OUTER, key normalization, and empty-key protection', async () => {
  const eng = createEngine();
  const a = await eng.importCsv({
    fileOrText: 'id,nama\n1,Alpha\n2,Beta\n 3 ,Gamma\n,KosongA\n',
    fileName: 'a.csv',
    mode: 'new',
    displayName: 'TableA'
  });
  const b = await eng.importCsv({
    fileOrText: 'id,kota\n1,Jakarta\n3,Bandung\n4,Surabaya\n,KosongB\n',
    fileName: 'b.csv',
    mode: 'new',
    displayName: 'TableB'
  });
  const tA = a.table.tableName;
  const tB = b.table.tableName;

  const mkCfg = (joinType, extra = {}) => ({
    baseTable: tA,
    joins: [
      {
        joinType,
        rightTable: tB,
        trimKeys: true,
        ignoreCase: false,
        ignoreEmptyKeys: true,
        keys: [{ leftSourceIndex: 0, leftColumn: 'id', rightColumn: 'id' }],
        ...extra
      }
    ]
  });

  // LEFT: 4 rows; empty key in A must NOT match empty key in B!
  const leftPrev = eng.previewJoin(mkCfg('LEFT'));
  assert.equal(leftPrev.outputRowCount, 4);
  assert.equal(leftPrev.fanoutWarning, false);
  const leftRes = eng.executeJoin({ joinConfig: mkCfg('LEFT'), displayName: 'Left Out' });
  const leftRows = eng.queryTable({ tableName: leftRes.table.tableName, pageSize: 20 }).rows;
  assert.equal(leftRows.length, 4);
  assert.equal(leftRows.find((r) => r.nama === 'Alpha').kota, 'Jakarta');
  assert.equal(leftRows.find((r) => r.nama === 'Gamma').kota, 'Bandung');
  assert.equal(leftRows.find((r) => r.nama === 'Beta').kota, '');
  assert.equal(leftRows.find((r) => r.nama === 'KosongA').kota, '');

  // Ensure transient indexes were cleaned up
  const tmpIdx = eng.runReadOnlySql({
    sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '_lsql_tmp_idx_%'"
  });
  assert.equal(tmpIdx.rowCount, 0);

  // INNER: only id 1 and id 3 (trimmed)
  assert.equal(eng.previewJoin(mkCfg('INNER')).outputRowCount, 2);

  // RIGHT: all 4 rows of B
  assert.equal(eng.previewJoin(mkCfg('RIGHT')).outputRowCount, 4);

  // FULL OUTER: 4 from A + 2 unmatched from B (id 4 & KosongB) = 6
  assert.equal(eng.previewJoin(mkCfg('FULL')).outputRowCount, 6);

  // ignoreCase matching
  const c = await eng.importCsv({ fileOrText: 'code,label\nab-1,Lower\n', fileName: 'c.csv', mode: 'new' });
  const d = await eng.importCsv({ fileOrText: 'code,tag\nAB-1,Upper\n', fileName: 'd.csv', mode: 'new' });
  const csOff = eng.previewJoin({
    baseTable: c.table.tableName,
    joins: [{
      joinType: 'INNER',
      rightTable: d.table.tableName,
      trimKeys: true,
      ignoreCase: true,
      ignoreEmptyKeys: true,
      keys: [{ leftSourceIndex: 0, leftColumn: 'code', rightColumn: 'code' }]
    }]
  });
  assert.equal(csOff.outputRowCount, 1);

  eng.close();
});

test('Join Builder: 3-table chained + star join, multi-key, collision disambiguation, prefix, and selectedColumns', async () => {
  const eng = createEngine();
  const orders = await eng.importCsv({
    fileOrText: 'org,user_id,order_id\nACME,U1,O1\nACME,U2,O2\nBETA,U1,O3\n',
    fileName: 'orders.csv',
    mode: 'new',
    displayName: 'Orders'
  });
  const users = await eng.importCsv({
    fileOrText: 'org,user_id,name,region_id\nACME,U1,Alice,R1\nACME,U2,Bob,R2\nBETA,U1,Budi,R1\n',
    fileName: 'users.csv',
    mode: 'new',
    displayName: 'Users'
  });
  const regions = await eng.importCsv({
    fileOrText: 'region_id,region_name\nR1,West\nR2,East\n',
    fileName: 'regions.csv',
    mode: 'new',
    displayName: 'Regions'
  });

  const cfg = {
    baseTable: orders.table.tableName,
    basePrefix: 'ord_',
    joins: [
      {
        joinType: 'LEFT',
        rightTable: users.table.tableName,
        prefix: '',
        keys: [
          { leftSourceIndex: 0, leftColumn: 'org', rightColumn: 'org' },
          { leftSourceIndex: 0, leftColumn: 'user_id', rightColumn: 'user_id' }
        ]
      },
      {
        joinType: 'LEFT',
        rightTable: regions.table.tableName,
        prefix: 'reg_',
        keys: [
          // Chained join referencing t1 (users)!
          { leftSourceIndex: 1, leftColumn: 'region_id', rightColumn: 'region_id' }
        ]
      }
    ],
    selectedColumns: [
      { sourceIndex: 0, column: 'order_id' },
      { sourceIndex: 1, column: 'name' },
      { sourceIndex: 2, column: 'region_name' }
    ]
  };

  const res = eng.executeJoin({ joinConfig: cfg, displayName: 'Orders Enriched' });
  assert.deepEqual(
    res.table.columns.map((c) => c.name),
    ['ord_order_id', 'name', 'reg_region_name']
  );
  const rows = eng.queryTable({ tableName: res.table.tableName, pageSize: 10 }).rows;
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.ord_order_id === 'O1').reg_region_name, 'West');
  assert.equal(rows.find((r) => r.ord_order_id === 'O2').name, 'Bob');
  assert.equal(rows.find((r) => r.ord_order_id === 'O3').name, 'Budi');

  // Auto-disambiguation when no prefix is given and column names collide
  const colRes = eng.executeJoin({
    joinConfig: {
      baseTable: orders.table.tableName,
      joins: [{
        joinType: 'INNER',
        rightTable: users.table.tableName,
        keys: [
          { leftSourceIndex: 0, leftColumn: 'org', rightColumn: 'org' },
          { leftSourceIndex: 0, leftColumn: 'user_id', rightColumn: 'user_id' }
        ]
      }]
    },
    displayName: 'Auto Disambig'
  });
  const colNames = colRes.table.columns.map((c) => c.name);
  assert.ok(colNames.includes('org') && colNames.includes('users_org'));

  eng.close();
});

test('Join fan-out warning, recipe persistence, stale detection, refresh preserving prefs, and missing source', async () => {
  const eng = createEngine();
  const a = await eng.importCsv({ fileOrText: 'k,v\n1,A\n2,B\n', fileName: 'fa.csv', mode: 'new', displayName: 'Base' });
  const b = await eng.importCsv({ fileOrText: 'k,tag\n1,X\n1,Y\n', fileName: 'fb.csv', mode: 'new', displayName: 'Lookup' });

  const cfg = {
    baseTable: a.table.tableName,
    joins: [{
      joinType: 'LEFT',
      rightTable: b.table.tableName,
      keys: [{ leftSourceIndex: 0, leftColumn: 'k', rightColumn: 'k' }]
    }]
  };

  const prev = eng.previewJoin(cfg);
  assert.equal(prev.outputRowCount, 3);
  assert.equal(prev.fanoutWarning, true);

  const created = eng.executeJoin({ joinConfig: cfg, displayName: 'Joined' });
  const jName = created.table.tableName;
  assert.equal(created.table.recipe.recipeType, 'join');
  assert.equal(created.table.recipe.isStale, false);

  // Customize column preference (hide tag & set width 110)
  const nextCols = created.table.columns.map((c) =>
    c.name === 'tag' ? { ...c, visible: false, width: 110 } : c
  );
  eng.updateTableColumns(jName, nextCols);

  // Append row to source table -> derived table becomes stale deterministically
  await eng.importCsv({
    fileOrText: 'k,v\n3,C\n',
    fileName: 'fa2.csv',
    mode: 'append',
    tableName: a.table.tableName
  });

  // Export & reload to verify recipe persistence in .sqlite
  const bytes = eng.exportSqliteBytes();
  eng.close();

  const eng2 = new DatabaseEngine(SQL, Papa);
  eng2.loadFromUint8Array(bytes);
  const staleMeta = eng2.getTableMeta(jName);
  assert.equal(staleMeta.recipe.isStale, true);
  assert.deepEqual(staleMeta.recipe.missingSources, []);

  // Refresh updates row count and preserves column visibility & width
  const refreshed = eng2.refreshDerivedTable({ tableName: jName });
  assert.equal(refreshed.rowCount, 4);
  assert.equal(refreshed.table.recipe.isStale, false);
  const tagCol = refreshed.table.columns.find((c) => c.name === 'tag');
  assert.equal(tagCol.visible, false);
  assert.equal(tagCol.width, 110);

  // Delete source -> missingSources populated & refresh fails with MISSING_SOURCE
  eng2.deleteTable(b.table.tableName);
  const missingMeta = eng2.getTableMeta(jName);
  assert.ok(missingMeta.recipe.missingSources.includes(b.table.tableName));
  assert.throws(() => eng2.refreshDerivedTable({ tableName: jName }), (e) => e.errorCode === 'MISSING_SOURCE');

  // Deleting derived table cascades recipe cleanup
  eng2.deleteTable(jName);
  const leftRecipes = eng2.runReadOnlySql({
    sql: `SELECT * FROM "_lsql_recipes" WHERE table_name = '${jName}'`
  });
  assert.equal(leftRecipes.rowCount, 0);
  eng2.close();
});

test('materializeSqlQuery supports WITH CTE, duplicate column names, recipe stale/refresh', async () => {
  const eng = createEngine();
  const a = await eng.importCsv({ fileOrText: 'id,nama\n1,Adi\n2,Budi\n', fileName: 'sa.csv', mode: 'new' });
  const b = await eng.importCsv({ fileOrText: 'id,skor\n1,90\n', fileName: 'sb.csv', mode: 'new' });

  const sql = `
    WITH base AS (SELECT id, nama FROM "${a.table.tableName}")
    SELECT base.id, base.nama, s.id, s.skor
    FROM base
    LEFT JOIN "${b.table.tableName}" AS s ON base.id = s.id
  `;
  const mat = eng.materializeSqlQuery({ sql, displayName: 'SQL Gabung' });
  assert.equal(mat.rowCount, 2);
  assert.deepEqual(mat.table.columns.map((c) => c.name), ['id', 'nama', 'id_2', 'skor']);
  assert.equal(mat.table.recipe.recipeType, 'sql');
  assert.equal(mat.table.recipe.isStale, false);
  assert.equal(mat.table.recipe.sourceTables.length, 2);

  await eng.importCsv({ fileOrText: 'id,skor\n2,85\n', fileName: 'sb2.csv', mode: 'append', tableName: b.table.tableName });
  assert.equal(eng.getTableMeta(mat.table.tableName).recipe.isStale, true);

  const refreshed = eng.refreshDerivedTable({ tableName: mat.table.tableName });
  assert.equal(refreshed.table.recipe.isStale, false);
  const q = eng.queryTable({ tableName: mat.table.tableName, pageSize: 10 }).rows;
  assert.equal(q.find((r) => r.nama === 'Budi').skor, '85');

  // Rapid back-to-back append -> stale -> refresh cycles within the same millisecond
  for (let i = 0; i < 10; i++) {
    await eng.importCsv({
      fileOrText: `id,skor\n${i + 10},${50 + i}\n`,
      fileName: `sb_rapid_${i}.csv`,
      mode: 'append',
      tableName: b.table.tableName
    });
    assert.equal(eng.getTableMeta(mat.table.tableName).recipe.isStale, true, `Cycle ${i} should detect stale`);
    const r = eng.refreshDerivedTable({ tableName: mat.table.tableName });
    assert.equal(r.table.recipe.isStale, false, `Cycle ${i} refresh should clear stale`);
  }
  eng.close();
});
