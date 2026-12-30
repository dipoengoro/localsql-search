(function (root) {
  'use strict';

  function getLang() {
    return root.__APP_LANG__ || 'id';
  }

  function getLocale() {
    return root.__APP_LOCALE__ || 'id-ID';
  }

  function getAssetName() {
    return root.__APP_ASSET__ || 'localsql.html';
  }

  function t(key, params) {
    const dict = root.__APP_I18N__;
    const raw = dict && Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
    if (!params) return String(raw);
    return String(raw).replace(/\{(\w+)\}/g, (_m, k) =>
      Object.prototype.hasOwnProperty.call(params, k) && params[k] != null ? String(params[k]) : `{${k}}`
    );
  }

  function displayBucket(key) {
    if (key === '(Kosong)') return t('common.empty_bucket');
    if (key === '(Lainnya)') return t('common.other_bucket');
    return key == null ? '' : String(key);
  }

  function setRichText(el, text) {
    if (!el) return;
    const doc = el.ownerDocument || document;
    el.textContent = '';
    const str = String(text || '');
    const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
    let lastIndex = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > lastIndex) {
        el.appendChild(doc.createTextNode(str.slice(lastIndex, match.index)));
      }
      const token = match[0];
      if (token.startsWith('`')) {
        const code = doc.createElement('code');
        code.textContent = token.slice(1, -1);
        el.appendChild(code);
      } else if (token.startsWith('**')) {
        const strong = doc.createElement('strong');
        strong.textContent = token.slice(2, -2);
        el.appendChild(strong);
      } else {
        const em = doc.createElement('em');
        em.textContent = token.slice(1, -1);
        el.appendChild(em);
      }
      lastIndex = re.lastIndex;
    }
    if (lastIndex < str.length) {
      el.appendChild(doc.createTextNode(str.slice(lastIndex)));
    }
  }

  function applyDomTranslations(rootEl) {
    const scope = rootEl || document;
    if (!scope || typeof scope.querySelectorAll !== 'function') return;

    scope.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });

    scope.querySelectorAll('[data-i18n-rich]').forEach((el) => {
      const key = el.getAttribute('data-i18n-rich');
      if (key) setRichText(el, t(key));
    });

    scope.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key) el.setAttribute('placeholder', t(key));
    });

    scope.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const key = el.getAttribute('data-i18n-title');
      if (key) el.setAttribute('title', t(key));
    });

    scope.querySelectorAll('[data-i18n-aria]').forEach((el) => {
      const key = el.getAttribute('data-i18n-aria');
      if (key) el.setAttribute('aria-label', t(key));
    });
  }

  root.LocalSqlI18n = {
    getLang,
    getLocale,
    getAssetName,
    t,
    displayBucket,
    setRichText,
    applyDomTranslations
  };
})(typeof window !== 'undefined' ? window : globalThis);
