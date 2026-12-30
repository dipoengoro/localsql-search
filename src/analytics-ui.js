(function (root) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const OTHER_COLOR = '#64748b';
  const PALETTE = [
    '#2563eb', // 0: Royal Blue
    '#10b981', // 1: Emerald
    '#f97316', // 2: Vivid Orange
    '#8b5cf6', // 3: Purple
    '#ef4444', // 4: Crimson Red
    '#06b6d4', // 5: Cyan
    '#b47b44', // 6: Warm Bronze
    '#84cc16', // 7: Lime Green
    '#ec4899', // 8: Pink / Magenta
    '#eab308', // 9: Bright Gold
    '#38bdf8', // 10: Sky Blue
    '#fb7185', // 11: Coral Rose
    '#14b8a6', // 12: Teal
    '#c084fc', // 13: Lavender
    '#d946ef', // 14: Fuchsia
    '#4ade80'  // 15: Mint Green
  ];

  function getSeriesColor(index, isOther) {
    if (isOther) return OTHER_COLOR;
    if (index >= 0 && index < PALETTE.length) return PALETTE[index];
    const extra = Math.max(0, index - PALETTE.length);
    const hue = Math.round((extra * 137.508 + 21) % 360);
    const sat = extra % 2 === 0 ? 72 : 62;
    const light = extra % 3 === 0 ? 52 : extra % 3 === 1 ? 62 : 44;
    return `hsl(${hue}, ${sat}%, ${light}%)`;
  }

  function svgEl(tag, attrs, children) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'textContent') node.textContent = v;
        else node.setAttribute(k, String(v));
      }
    }
    if (Array.isArray(children)) {
      for (const ch of children) {
        if (ch) node.appendChild(ch);
      }
    }
    return node;
  }

  function getI18n() {
    return root.LocalSqlI18n || null;
  }

  function t(key, params) {
    const i18n = getI18n();
    if (i18n && typeof i18n.t === 'function') return i18n.t(key, params);
    const fallback = {
      'chart.no_data': 'Tidak ada data untuk ditampilkan pada grafik.',
      'chart.donut_positive': 'Donut chart membutuhkan nilai positif.',
      'chart.grand_total': 'Grand Total',
      'chart.el_missing': 'Elemen grafik tidak ditemukan.',
      'chart.png_render_err': 'Gagal merender PNG.',
      'chart.svg_load_err': 'Gagal memuat SVG untuk konversi PNG.',
      'chart.clipboard_unsupported': 'Clipboard gambar tidak didukung di browser/konteks ini.',
      'common.empty_bucket': '(Kosong)',
      'common.other_bucket': '(Lainnya)'
    };
    return fallback[key] || key;
  }

  function getLocale() {
    const i18n = getI18n();
    return (i18n && typeof i18n.getLocale === 'function') ? i18n.getLocale() : 'id-ID';
  }

  function displayBucket(key) {
    const i18n = getI18n();
    if (i18n && typeof i18n.displayBucket === 'function') return i18n.displayBucket(key);
    return key == null ? '' : String(key);
  }

  function formatCompact(n) {
    const num = Number(n) || 0;
    const loc = getLocale();
    if (Math.abs(num) >= 1e9) return (num / 1e9).toFixed(1) + 'B';
    if (Math.abs(num) >= 1e6) return (num / 1e6).toFixed(1) + 'M';
    if (Math.abs(num) >= 1e4) return (num / 1e3).toFixed(1) + 'K';
    return Number.isInteger(num) ? num.toLocaleString(loc) : (Math.round(num * 100) / 100).toLocaleString(loc);
  }

  function formatExact(n) {
    const num = Number(n) || 0;
    const loc = getLocale();
    return Number.isInteger(num) ? num.toLocaleString(loc) : (Math.round(num * 100) / 100).toLocaleString(loc);
  }

  function truncateLabel(str, maxLen) {
    const s = String(str || '');
    return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
  }

  function getThemeColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      text: cs.getPropertyValue('--text').trim() || '#151b23',
      muted: cs.getPropertyValue('--text-muted').trim() || '#586575',
      border: cs.getPropertyValue('--border-subtle').trim() || '#e6eaf0',
      surface: cs.getPropertyValue('--surface').trim() || '#ffffff'
    };
  }

  function bindInteractive(el, info, onHover, onDrillDown) {
    if (!info.isOther && typeof onDrillDown === 'function') {
      el.style.cursor = 'pointer';
      el.addEventListener('click', () => onDrillDown(info));
    }
    if (typeof onHover === 'function') {
      el.addEventListener('pointerenter', (e) => onHover(info, e.clientX, e.clientY));
      el.addEventListener('pointermove', (e) => onHover(info, e.clientX, e.clientY));
      el.addEventListener('pointerleave', () => onHover(null));
    }
  }

  function renderPivotChart(container, pivot, options) {
    const opts = options || {};
    const chartType = opts.chartType || 'bar';
    const onDrillDown = opts.onDrillDown;
    const onHover = opts.onHover;
    container.textContent = '';

    if (!pivot || !pivot.rows || pivot.rows.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = t('chart.no_data');
      container.appendChild(p);
      return null;
    }

    const theme = getThemeColors();
    const rows = pivot.rows.slice(0, chartType === 'donut' ? 12 : 25);
    const seriesKeys = pivot.is2D ? pivot.colKeys : ['Total'];
    const width = Math.max(620, container.clientWidth || 720);

    if (chartType === 'donut') {
      const height = Math.max(320, 44 + rows.length * 25);
      const svg = svgEl('svg', {
        viewBox: `0 0 ${width} ${height}`,
        width: '100%',
        height: String(height),
        class: 'pivot-svg'
      });
      const cx = Math.min(200, width * 0.32);
      const cy = height / 2;
      const outerR = 112;
      const innerR = 62;
      const total = rows.reduce((acc, r) => acc + Math.max(0, r.total), 0);

      if (total <= 0) {
        svg.appendChild(
          svgEl('text', {
            x: width / 2,
            y: height / 2,
            'text-anchor': 'middle',
            fill: theme.muted,
            'font-size': '13',
            textContent: t('chart.donut_positive')
          })
        );
        container.appendChild(svg);
        return svg;
      }

      let angle = -Math.PI / 2;
      rows.forEach((r, idx) => {
        const val = Math.max(0, r.total);
        const frac = val / total;
        const sweep = frac * Math.PI * 2;
        const color = getSeriesColor(idx, r.isOther || r.rowKey === '(Lainnya)');

        if (frac >= 0.9999) {
          const ring = svgEl('circle', {
            cx,
            cy,
            r: (outerR + innerR) / 2,
            fill: 'none',
            stroke: color,
            'stroke-width': outerR - innerR
          });
          bindInteractive(ring, { rowKey: r.rowKey, value: val, pct: r.pct, isOther: r.isOther }, onHover, onDrillDown);
          svg.appendChild(ring);
        } else if (sweep > 0.002) {
          const a1 = angle;
          const a2 = angle + sweep;
          const large = sweep > Math.PI ? 1 : 0;
          const x1 = cx + outerR * Math.cos(a1);
          const y1 = cy + outerR * Math.sin(a1);
          const x2 = cx + outerR * Math.cos(a2);
          const y2 = cy + outerR * Math.sin(a2);
          const x3 = cx + innerR * Math.cos(a2);
          const y3 = cy + innerR * Math.sin(a2);
          const x4 = cx + innerR * Math.cos(a1);
          const y4 = cy + innerR * Math.sin(a1);
          const d = `M ${x1} ${y1} A ${outerR} ${outerR} 0 ${large} 1 ${x2} ${y2} L ${x3} ${y3} A ${innerR} ${innerR} 0 ${large} 0 ${x4} ${y4} Z`;
          const path = svgEl('path', { d, fill: color, stroke: theme.surface, 'stroke-width': '1.5' });
          bindInteractive(path, { rowKey: r.rowKey, value: val, pct: r.pct, isOther: r.isOther }, onHover, onDrillDown);
          svg.appendChild(path);
        }
        angle += sweep;
      });

      svg.appendChild(
        svgEl('text', {
          x: cx,
          y: cy - 4,
          'text-anchor': 'middle',
          fill: theme.muted,
          'font-size': '11',
          textContent: t('chart.grand_total')
        })
      );
      svg.appendChild(
        svgEl('text', {
          x: cx,
          y: cy + 16,
          'text-anchor': 'middle',
          fill: theme.text,
          'font-size': '16',
          'font-weight': '700',
          textContent: formatCompact(pivot.grandTotal)
        })
      );

      // Legend
      const lx = cx + outerR + 36;
      rows.forEach((r, idx) => {
        const ly = 36 + idx * 25;
        const g = svgEl('g');
        g.appendChild(svgEl('rect', { x: lx, y: ly - 9, width: 11, height: 11, rx: 2, fill: getSeriesColor(idx, r.isOther || r.rowKey === '(Lainnya)') }));
        g.appendChild(
          svgEl('text', {
            x: lx + 18,
            y: ly,
            fill: theme.text,
            'font-size': '12',
            textContent: `${truncateLabel(displayBucket(r.rowKey), 24)} — ${formatExact(r.total)} (${r.pct}%)`
          })
        );
        bindInteractive(g, { rowKey: r.rowKey, value: r.total, pct: r.pct, isOther: r.isOther }, onHover, onDrillDown);
        svg.appendChild(g);
      });

      container.appendChild(svg);
      return svg;
    }

    if (chartType === 'hbar') {
      const barH = 22;
      const gap = 8;
      const pad = { top: pivot.is2D ? 34 : 14, right: 64, bottom: 24, left: 165 };
      const height = Math.max(180, pad.top + pad.bottom + rows.length * (barH + gap));
      const plotW = Math.max(200, width - pad.left - pad.right);
      const maxVal = Math.max(
        1,
        ...rows.map((r) =>
          pivot.is2D ? seriesKeys.reduce((s, k) => s + Math.max(0, r.values[k] || 0), 0) : Math.max(0, r.total)
        )
      );

      const svg = svgEl('svg', {
        viewBox: `0 0 ${width} ${height}`,
        width: '100%',
        height: String(height),
        class: 'pivot-svg'
      });

      if (pivot.is2D) {
        drawLegend(svg, seriesKeys, pad.left, 16, width - 20, theme);
      }

      rows.forEach((r, idx) => {
        const y = pad.top + idx * (barH + gap);
        svg.appendChild(
          svgEl('text', {
            x: pad.left - 8,
            y: y + barH * 0.68,
            'text-anchor': 'end',
            fill: theme.text,
            'font-size': '11.5',
            textContent: truncateLabel(displayBucket(r.rowKey), 22)
          })
        );

        let curX = pad.left;
        seriesKeys.forEach((sk, sIdx) => {
          const val = Math.max(0, pivot.is2D ? r.values[sk] || 0 : r.total);
          const w = (val / maxVal) * plotW;
          if (w > 0) {
            const rect = svgEl('rect', {
              x: curX,
              y,
              width: Math.max(1.5, w),
              height: barH,
              rx: pivot.is2D ? 0 : 3,
              fill: pivot.is2D ? getSeriesColor(sIdx, sk === '(Lainnya)') : getSeriesColor(0, r.isOther || r.rowKey === '(Lainnya)')
            });
            bindInteractive(
              rect,
              { rowKey: r.rowKey, colKey: pivot.is2D ? sk : '', value: val, pct: r.pct, isOther: r.isOther },
              onHover,
              onDrillDown
            );
            svg.appendChild(rect);
            curX += w;
          }
        });

        svg.appendChild(
          svgEl('text', {
            x: curX + 6,
            y: y + barH * 0.68,
            fill: theme.muted,
            'font-size': '11',
            textContent: formatCompact(r.total)
          })
        );
      });

      container.appendChild(svg);
      return svg;
    }

    // Vertical Bar or Line Chart
    const height = 320;
    const pad = { top: pivot.is2D ? 38 : 18, right: 20, bottom: 72, left: 60 };
    const plotW = Math.max(240, width - pad.left - pad.right);
    const plotH = height - pad.top - pad.bottom;

    const maxVal = Math.max(
      1,
      ...rows.map((r) => {
        if (!pivot.is2D) return Math.max(0, r.total);
        if (chartType === 'line') return Math.max(0, ...seriesKeys.map((k) => r.values[k] || 0));
        return seriesKeys.reduce((s, k) => s + Math.max(0, r.values[k] || 0), 0);
      })
    );

    const svg = svgEl('svg', {
      viewBox: `0 0 ${width} ${height}`,
      width: '100%',
      height: String(height),
      class: 'pivot-svg'
    });

    if (pivot.is2D) {
      drawLegend(svg, seriesKeys, pad.left, 16, width - 20, theme);
    }

    // Gridlines & Y ticks
    const ticks = 4;
    for (let t = 0; t <= ticks; t++) {
      const val = (maxVal * t) / ticks;
      const y = pad.top + plotH - (t / ticks) * plotH;
      svg.appendChild(svgEl('line', { x1: pad.left, y1: y, x2: width - pad.right, y2: y, stroke: theme.border, 'stroke-width': '1' }));
      svg.appendChild(
        svgEl('text', {
          x: pad.left - 8,
          y: y + 4,
          'text-anchor': 'end',
          fill: theme.muted,
          'font-size': '10.5',
          textContent: formatCompact(val)
        })
      );
    }

    const slotW = plotW / rows.length;

    if (chartType === 'line') {
      seriesKeys.forEach((sk, sIdx) => {
        const color = getSeriesColor(sIdx, pivot.is2D && sk === '(Lainnya)');
        const pts = rows.map((r, idx) => {
          const val = Math.max(0, pivot.is2D ? r.values[sk] || 0 : r.total);
          const x = pad.left + idx * slotW + slotW / 2;
          const y = pad.top + plotH - (val / maxVal) * plotH;
          return { x, y, val, r };
        });

        if (pts.length > 1) {
          const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
          if (!pivot.is2D) {
            const areaD = `${d} L ${pts[pts.length - 1].x} ${pad.top + plotH} L ${pts[0].x} ${pad.top + plotH} Z`;
            svg.appendChild(svgEl('path', { d: areaD, fill: color, opacity: '0.14' }));
          }
          svg.appendChild(svgEl('path', { d, fill: 'none', stroke: color, 'stroke-width': '2.2' }));
        }

        pts.forEach((p) => {
          const dot = svgEl('circle', { cx: p.x, cy: p.y, r: '4', fill: color, stroke: theme.surface, 'stroke-width': '1.5' });
          bindInteractive(
            dot,
            { rowKey: p.r.rowKey, colKey: pivot.is2D ? sk : '', value: p.val, pct: p.r.pct, isOther: p.r.isOther },
            onHover,
            onDrillDown
          );
          svg.appendChild(dot);
        });
      });
    } else {
      const barW = Math.max(6, Math.min(44, slotW * 0.68));
      rows.forEach((r, idx) => {
        const x = pad.left + idx * slotW + (slotW - barW) / 2;
        let curBottom = pad.top + plotH;
        seriesKeys.forEach((sk, sIdx) => {
          const val = Math.max(0, pivot.is2D ? r.values[sk] || 0 : r.total);
          const h = (val / maxVal) * plotH;
          if (h > 0) {
            const y = curBottom - h;
            const rect = svgEl('rect', {
              x,
              y,
              width: barW,
              height: Math.max(1.5, h),
              rx: pivot.is2D ? 0 : 3,
              fill: pivot.is2D ? getSeriesColor(sIdx, sk === '(Lainnya)') : getSeriesColor(0, r.isOther || r.rowKey === '(Lainnya)')
            });
            bindInteractive(
              rect,
              { rowKey: r.rowKey, colKey: pivot.is2D ? sk : '', value: val, pct: r.pct, isOther: r.isOther },
              onHover,
              onDrillDown
            );
            svg.appendChild(rect);
            curBottom = y;
          }
        });
      });
    }

    // X-axis labels
    const labelStep = Math.max(1, Math.ceil(rows.length / 12));
    rows.forEach((r, idx) => {
      if (idx % labelStep !== 0 && rows.length > 12) return;
      const x = pad.left + idx * slotW + slotW / 2;
      const y = pad.top + plotH + 14;
      const lbl = svgEl('text', {
        x,
        y,
        'text-anchor': rows.length > 8 ? 'end' : 'middle',
        transform: rows.length > 8 ? `rotate(-28 ${x} ${y})` : null,
        fill: theme.muted,
        'font-size': '10.5',
        textContent: truncateLabel(displayBucket(r.rowKey), 16)
      });
      svg.appendChild(lbl);
    });

    container.appendChild(svg);
    return svg;
  }

  function drawLegend(svg, keys, startX, y, maxX, theme) {
    let x = startX;
    for (let i = 0; i < keys.length; i++) {
      const label = truncateLabel(displayBucket(keys[i]), 14);
      const itemW = label.length * 6.6 + 24;
      if (x + itemW > maxX) break;
      svg.appendChild(svgEl('rect', { x, y: y - 9, width: 10, height: 10, rx: 2, fill: getSeriesColor(i, keys[i] === '(Lainnya)') }));
      svg.appendChild(svgEl('text', { x: x + 14, y, fill: theme.text, 'font-size': '11', textContent: label }));
      x += itemW;
    }
  }

  function renderMiniBars(items, valueKey, labelKey) {
    const w = 260;
    const h = 64;
    const pad = 4;
    const maxV = Math.max(1, ...items.map((x) => x[valueKey] || 0));
    const slot = (w - pad * 2) / Math.max(1, items.length);
    const barW = Math.max(3, slot - 2);
    const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, width: '100%', height: String(h), class: 'mini-svg' });

    items.forEach((it, i) => {
      const val = it[valueKey] || 0;
      const bh = Math.max(2, (val / maxV) * (h - 10));
      const rect = svgEl('rect', {
        x: pad + i * slot,
        y: h - 4 - bh,
        width: barW,
        height: bh,
        rx: 2,
        fill: PALETTE[0]
      });
      const title = svgEl('title', { textContent: `${it[labelKey]}: ${formatExact(val)}` });
      rect.appendChild(title);
      svg.appendChild(rect);
    });
    return svg;
  }

  function computeExportViewBox(svgEl, padding = 20) {
    const vb = (svgEl.getAttribute('viewBox') || '0 0 720 320').trim().split(/\s+/).map(Number);
    let x = Number.isFinite(vb[0]) ? vb[0] : 0;
    let y = Number.isFinite(vb[1]) ? vb[1] : 0;
    let width = Number.isFinite(vb[2]) && vb[2] > 0 ? vb[2] : 720;
    let height = Number.isFinite(vb[3]) && vb[3] > 0 ? vb[3] : 320;
    const pad = Number.isFinite(padding) && padding >= 0 ? padding : 20;

    if (typeof svgEl.getBBox === 'function') {
      try {
        const bbox = svgEl.getBBox();
        if (
          bbox &&
          Number.isFinite(bbox.x) &&
          Number.isFinite(bbox.y) &&
          Number.isFinite(bbox.width) &&
          Number.isFinite(bbox.height) &&
          bbox.width > 0 &&
          bbox.height > 0
        ) {
          x = Math.floor(bbox.x - pad);
          y = Math.floor(bbox.y - pad);
          const right = Math.ceil(bbox.x + bbox.width + pad);
          const bottom = Math.ceil(bbox.y + bbox.height + pad);
          width = right - x;
          height = bottom - y;
        }
      } catch (_e) {}
    }

    return { x, y, width, height };
  }

  function serializeSvgWithBg(svgEl) {
    const clone = svgEl.cloneNode(true);
    const theme = getThemeColors();
    const { x, y, width: w, height: h } = computeExportViewBox(svgEl, 20);
    clone.setAttribute('xmlns', SVG_NS);
    clone.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
    clone.setAttribute('width', String(w));
    clone.setAttribute('height', String(h));
    clone.style.fontFamily = 'ui-sans-serif, system-ui, sans-serif';
    const bg = svgEl.ownerDocument.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('x', String(x));
    bg.setAttribute('y', String(y));
    bg.setAttribute('width', String(w));
    bg.setAttribute('height', String(h));
    bg.setAttribute('fill', theme.surface);
    clone.insertBefore(bg, clone.firstChild);
    return { svgString: new XMLSerializer().serializeToString(clone), width: w, height: h };
  }

  function getSvgMarkup(svgElement) {
    if (!svgElement) return '';
    return serializeSvgWithBg(svgElement).svgString;
  }

  function downloadSvg(svgElement, filename) {
    if (!svgElement) return;
    const svgString = getSvgMarkup(svgElement);
    const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'pivot-chart.svg';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function renderSvgToPngBlob(svgElement) {
    if (!svgElement) return Promise.reject(new Error(t('chart.el_missing')));
    const { svgString, width, height } = serializeSvgWithBg(svgElement);
    const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);

    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = 2;
          const canvas = document.createElement('canvas');
          canvas.width = width * scale;
          canvas.height = height * scale;
          const ctx = canvas.getContext('2d');
          ctx.scale(scale, scale);
          ctx.drawImage(img, 0, 0, width, height);
          canvas.toBlob((pngBlob) => {
            URL.revokeObjectURL(url);
            if (!pngBlob) {
              reject(new Error(t('chart.png_render_err')));
              return;
            }
            resolve(pngBlob);
          }, 'image/png');
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(t('chart.svg_load_err')));
      };
      img.src = url;
    });
  }

  async function downloadPng(svgElement, filename) {
    if (!svgElement) return;
    const pngBlob = await renderSvgToPngBlob(svgElement);
    const pngUrl = URL.createObjectURL(pngBlob);
    const a = document.createElement('a');
    a.href = pngUrl;
    a.download = filename || 'pivot-chart.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(pngUrl), 10000);
  }

  async function copyPngToClipboard(svgElement) {
    if (!svgElement) throw new Error(t('chart.el_missing'));
    if (!navigator.clipboard || typeof navigator.clipboard.write !== 'function' || typeof ClipboardItem !== 'function') {
      throw new Error(t('chart.clipboard_unsupported'));
    }
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': renderSvgToPngBlob(svgElement) })
      ]);
    } catch (err) {
      if (err && err.name === 'TypeError') {
        const pngBlob = await renderSvgToPngBlob(svgElement);
        await navigator.clipboard.write([
          new ClipboardItem({ 'image/png': pngBlob })
        ]);
      } else {
        throw err;
      }
    }
  }

  root.LocalSqlAnalytics = {
    PALETTE,
    getSeriesColor,
    computeExportViewBox,
    renderPivotChart,
    renderMiniHistogram: (bins) => renderMiniBars(bins, 'count', 'label'),
    renderMiniTrend: (trend) => renderMiniBars(trend, 'count', 'bucket'),
    getSvgMarkup,
    downloadSvg,
    renderSvgToPngBlob,
    downloadPng,
    copyPngToClipboard,
    formatExact
  };
})(typeof window !== 'undefined' ? window : globalThis);
