(function () {
  'use strict';

  let engine = null;
  let initPromise = null;

  async function ensureEngine() {
    if (engine) return engine;
    if (!initPromise) {
      initPromise = (async () => {
        const initSqlJs = self.initSqlJs || globalThis.initSqlJs;
        if (typeof initSqlJs !== 'function') {
          throw new Error('initSqlJs tidak tersedia di dalam Web Worker.');
        }
        const Papa = self.Papa || globalThis.Papa;
        if (!Papa || typeof Papa.parse !== 'function') {
          throw new Error('PapaParse tidak tersedia di dalam Web Worker.');
        }
        const SQL = await initSqlJs({ useOldExtensionFunctions: false });
        engine = new self.DatabaseEngine(SQL, Papa);
        return engine;
      })();
    }
    return initPromise;
  }

  function serializeError(err) {
    return {
      errorCode: err && err.errorCode ? err.errorCode : 'WORKER_ERROR',
      message: err && err.message ? err.message : String(err)
    };
  }

  self.addEventListener('message', async (event) => {
    const msg = event.data || {};
    const { id, action, payload } = msg;
    if (id == null || !action) return;

    try {
      const eng = await ensureEngine();
      let result;
      let transfer = [];

      switch (action) {
        case 'initEmpty':
          result = eng.initEmpty();
          break;
        case 'loadDatabase':
          result = eng.loadFromUint8Array(payload.buffer);
          break;
        case 'getSummary':
          result = {
            tables: eng.listTables(),
            settings: eng.getSettings(),
            stats: eng.getStats()
          };
          break;
        case 'inspectCsvPreview':
          result = await eng.inspectCsvPreview(payload.file, payload.options);
          break;
        case 'importCsv':
          result = await eng.importCsv({
            fileOrText: payload.file,
            fileName: payload.fileName,
            fileSize: payload.fileSize,
            mode: payload.mode,
            tableName: payload.tableName,
            displayName: payload.displayName,
            delimiter: payload.delimiter,
            addMissingColumns: payload.addMissingColumns,
            headerMode: payload.headerMode,
            customHeaders: payload.customHeaders,
            skipFirstRow: payload.skipFirstRow,
            dedupColumn: payload.dedupColumn,
            dedupStrategy: payload.dedupStrategy,
            onProgress: (progress) => {
              self.postMessage({ type: 'PROGRESS', id, ...progress });
            }
          });
          break;
        case 'queryTable':
          result = eng.queryTable(payload);
          break;
        case 'updateTableColumns':
          result = {
            table: eng.updateTableColumns(payload.tableName, payload.columns),
            tables: eng.listTables()
          };
          break;
        case 'renameTable':
          result = {
            table: eng.renameTable(payload.tableName, payload.displayName),
            tables: eng.listTables()
          };
          break;
        case 'deleteTable':
          result = eng.deleteTable(payload.tableName);
          break;
        case 'listViews':
          result = eng.listViews(payload.tableName);
          break;
        case 'saveView':
          result = eng.saveView(payload);
          break;
        case 'deleteView':
          result = eng.deleteView(payload.viewId);
          break;
        case 'profileTable':
          result = eng.profileTable(payload);
          break;
        case 'runPivot':
          result = eng.runPivot(payload);
          break;
        case 'exportPivotCsv':
          result = eng.exportPivotCsv(payload);
          break;
        case 'listPivots':
          result = eng.listPivots(payload.tableName);
          break;
        case 'savePivot':
          result = eng.savePivot(payload);
          break;
        case 'deletePivot':
          result = eng.deletePivot(payload.pivotId);
          break;
        case 'runReadOnlySql':
          result = eng.runReadOnlySql(payload);
          break;
        case 'exportSqlResultCsv':
          result = eng.exportSqlResultCsv(payload);
          break;
        case 'listQueries':
          result = eng.listQueries();
          break;
        case 'saveQuery':
          result = eng.saveQuery(payload);
          break;
        case 'deleteQuery':
          result = eng.deleteQuery(payload.queryId);
          break;
        case 'getSettings':
          result = eng.getSettings();
          break;
        case 'setSettings':
          result = eng.setSettings(payload);
          break;
        case 'getStats':
          result = eng.getStats();
          break;
        case 'exportSqliteBytes': {
          const bytes = eng.exportSqliteBytes();
          result = { buffer: bytes.buffer, byteLength: bytes.byteLength };
          transfer = [bytes.buffer];
          break;
        }
        case 'exportQueryCsv':
          result = eng.exportQueryCsv(payload);
          break;
        case 'previewJoin':
          result = eng.previewJoin(payload);
          break;
        case 'executeJoin':
          result = eng.executeJoin(payload);
          break;
        case 'materializeSqlQuery':
          result = eng.materializeSqlQuery(payload);
          break;
        case 'refreshDerivedTable':
          result = eng.refreshDerivedTable(payload);
          break;
        default:
          throw new Error(`Aksi worker tidak dikenal: ${action}`);
      }

      self.postMessage({ id, ok: true, result }, transfer);
    } catch (err) {
      self.postMessage({ id, ok: false, error: serializeError(err) });
    }
  });
})();
