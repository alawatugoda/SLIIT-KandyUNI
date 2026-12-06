// research-tier.js — research tier per UGC Commission Circular No. 05/2018 (i)
// "Transparent Research Performance Scheme": h-index based, field-weighted.
// Needs circular916.js (OpenAlex helpers) to be loaded first.

// Table 1 — minimum h-index to qualify for Tier 1, 2, 3, 4, 4*
const TIER_NAMES = ['Tier 1', 'Tier 2', 'Tier 3', 'Tier 4', 'Tier 4*'];
const TIER_FIELDS = {
  medical: { label: 'Indigenous Medicine, Medical and Dental Sciences', min: [0, 2, 7, 13, 20] },
  pure:    { label: 'Pure Sciences except Mathematics',                  min: [0, 2, 6, 11, 17] },
  applied: { label: 'Agriculture, Allied Health Sciences, Applied Sciences, Engineering, IT and Computing, Quantity Surveying, Veterinary Sciences', min: [0, 2, 5, 9, 14] },
  arts:    { label: 'Architecture, Arts, Design, Fine Arts, Humanities & Social Sciences, Law, Management, Mathematics, Town and Country Planning', min: [0, 1, 4, 7, 11] },
};

// Discipline group for a member. members.json can set it directly with
//   "research_field": "medical" | "pure" | "applied" | "arts"
// otherwise it is guessed from the department name (default: IT & Computing).
function tierFieldFor(m) {
  if (m.research_field && TIER_FIELDS[m.research_field]) return m.research_field;
  const d = `${m.department || ''} ${m.faculty || ''}`.toLowerCase();
  if (/medic|dental|ayurved|siddha|unani/.test(d)) return 'medical';
  if (/business|manage|account|financ|marketing|human resource|econom|law|humanit|social|\barts?\b|design|architect|math|education|language|english|tourism|hospitality|town/.test(d)) return 'arts';
  if (/physics|chemistry|biolog|zoolog|botany|pure science/.test(d)) return 'pure';
  return 'applied';
}

// h-index over all works (Google Scholar also counts every item)
function hIndexFromWorks(works) {
  const c = (works || []).map(w => w.cited_by_count || 0).sort((a, b) => b - a);
  let h = 0;
  while (h < c.length && c[h] >= h + 1) h++;
  return h;
}

// The circular uses the Google Scholar h-index, so "google_scholar_h_index"
// in members.json wins; otherwise the OpenAlex h-index is used.
function tierHIndex(m, works) {
  if (m.google_scholar_h_index != null && m.google_scholar_h_index !== '')
    return { h: Number(m.google_scholar_h_index), source: 'Google Scholar' };
  if (m.h_index != null) return { h: Number(m.h_index), source: 'OpenAlex' };
  if (works) return { h: hIndexFromWorks(works), source: 'OpenAlex' };
  return null;
}

function researchTier(m, works) {
  const hi = tierHIndex(m, works);
  if (!hi || isNaN(hi.h)) return null;
  const field = tierFieldFor(m);
  const mins = TIER_FIELDS[field].min;
  let idx = 0;
  mins.forEach((min, i) => { if (hi.h >= min) idx = i; });
  return {
    h: hi.h, source: hi.source, field, fieldLabel: TIER_FIELDS[field].label, mins,
    idx, name: TIER_NAMES[idx],
    nextName: TIER_NAMES[idx + 1] || null,
    nextMin: idx < 4 ? mins[idx + 1] : null,
  };
}

// ── Profile totals (hybrid) ───────────────────────────────────────
// Google Scholar totals (written monthly by the GitHub Action, or a
// manually entered h-index) win; OpenAlex values are the fallback.
// The publication list itself always comes from OpenAlex.
function profileTotals(m, oaCitations) {
  const gsCites = m.google_scholar_citations != null;
  const gsH = m.google_scholar_h_index != null && m.google_scholar_h_index !== '';
  return {
    citations: gsCites ? Number(m.google_scholar_citations)
      : (oaCitations ?? m.total_citations ?? m.cited_by_count ?? 0),
    citationsSource: gsCites ? 'Google Scholar' : 'OpenAlex',
    h: gsH ? Number(m.google_scholar_h_index) : (m.h_index ?? null),
    hSource: gsH ? 'Google Scholar' : 'OpenAlex',
    i10: m.google_scholar_i10_index ?? null,
    updated: m.google_scholar_updated || null,
  };
}

// Short "source" label for a set of totals
function totalsSourceLabel(t) {
  if (t.citationsSource === t.hSource) return t.citationsSource;
  return `citations: ${t.citationsSource} · h-index: ${t.hSource}`;
}

function tierBadge(t) {
  const next = t.nextName ? ` · ${t.nextName} needs h-index ${t.nextMin}` : '';
  return `<span class="tier-badge tier-t${t.idx}" title="UGC Circular 05/2018 (i) — h-index ${t.h} (${t.source})${next}">${t.name}</span>`;
}

// ── Publications per year chart (member + department pages) ──────
// Stacked columns: journal / conference / other, with legend, hover
// tooltips and a table view. Colours validated for colour-blind readers
// in light and dark mode (blue + orange; grey for "other").
const YEAR_CHART_SERIES = [
  { key: 'journal',    label: 'Journal' },
  { key: 'conference', label: 'Conference' },
  { key: 'other',      label: 'Other (books, chapters, theses…)' },
];

function injectYearChartStyles() {
  if (document.getElementById('yc-styles')) return;
  const st = document.createElement('style'); st.id = 'yc-styles';
  st.textContent = `
.yc{--yc-journal:#257de0;--yc-conference:#f47230;--yc-other:#8f8a84;--yc-grid:#ecebe8;--yc-text:var(--fg-muted,#6b6762);--yc-surface:var(--surface,#fff);
  background:var(--surface,#fff);border:1px solid var(--border,#e2e0db);border-radius:12px;padding:16px 18px 10px;margin:0 0 20px;position:relative;}
@media(prefers-color-scheme:dark){.yc{--yc-journal:#338ced;--yc-conference:#e76624;--yc-other:#7a756f;--yc-grid:#2e2d2a;}}
.yc-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:6px;}
.yc-title{font-weight:700;font-size:.92rem;}
.yc-legend{display:flex;gap:14px;flex-wrap:wrap;font-size:.76rem;color:var(--yc-text);}
.yc-legend span{display:inline-flex;align-items:center;gap:6px;}
.yc-legend i{width:10px;height:10px;border-radius:3px;display:inline-block;}
.yc svg{display:block;max-width:100%;height:auto;overflow:visible;}
.yc svg text{font-family:inherit;fill:var(--yc-text);font-size:11px;}
.yc .yc-col:hover .yc-hit,.yc .yc-col:focus .yc-hit{fill:var(--yc-grid);}
.yc .yc-col{outline:none;cursor:default;}
.yc-tip{position:absolute;pointer-events:none;background:var(--surface,#fff);border:1px solid var(--border,#e2e0db);border-radius:8px;padding:7px 10px;
  font-size:.76rem;box-shadow:0 6px 18px rgba(0,0,0,.12);white-space:nowrap;display:none;z-index:5;}
.yc-tip b{display:block;margin-bottom:2px;}
.yc-tip i{width:8px;height:8px;border-radius:2px;display:inline-block;margin-right:6px;}
.yc details{margin-top:4px;font-size:.76rem;color:var(--yc-text);}
.yc summary{cursor:pointer;}
.yc table{border-collapse:collapse;margin-top:6px;font-size:.76rem;}
.yc th,.yc td{padding:3px 10px;border-bottom:1px solid var(--yc-grid);text-align:right;}
.yc th:first-child,.yc td:first-child{text-align:left;}`;
  document.head.appendChild(st);
}

// works: OpenAlex works; classify: function(work) → 'journal' | 'conference' | …
function renderYearChart(el, works, classify, title = 'Publications per year') {
  if (!el) return;
  injectYearChartStyles();
  const cat = w => { const c = classify(w); return c === 'journal' || c === 'conference' ? c : 'other'; };
  const byYear = {};
  (works || []).forEach(w => {
    const y = w.publication_year; if (!y) return;
    (byYear[y] = byYear[y] || { journal: 0, conference: 0, other: 0 })[cat(w)]++;
  });
  const ys = Object.keys(byYear).map(Number);
  if (!ys.length) { el.innerHTML = ''; return; }
  const thisYear = new Date().getFullYear();
  const maxY = Math.min(Math.max(...ys), thisYear);
  const minY = Math.max(Math.min(...ys), maxY - 14);           // at most 15 years
  const years = []; for (let y = minY; y <= maxY; y++) years.push(y);
  const rows = years.map(y => ({ y, ...(byYear[y] || { journal: 0, conference: 0, other: 0 }) }));
  rows.forEach(r => r.total = r.journal + r.conference + r.other);
  const hasOther = rows.some(r => r.other);
  const series = YEAR_CHART_SERIES.filter(s => s.key !== 'other' || hasOther);

  const draw = () => {
    const avail = el.clientWidth - 38;
    if (avail <= 0) return;                     // hidden: drawn when it becomes visible (ResizeObserver)
    const W = Math.max(260, avail), H = 190, padL = 28, padB = 22, padT = 16;
    const plotW = W - padL, plotH = H - padB - padT;
    const peak = Math.max(1, ...rows.map(r => r.total));
    const step = peak <= 5 ? 1 : peak <= 10 ? 2 : peak <= 25 ? 5 : peak <= 50 ? 10 : Math.ceil(peak / 50) * 10;
    const top = Math.ceil(peak / step) * step;
    const yPx = v => padT + plotH - (v / top) * plotH;
    const slot = plotW / rows.length, bw = Math.min(24, slot * 0.62);
    const labelEvery = Math.ceil(rows.length / Math.max(1, Math.floor(plotW / 38)));
    let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${title}">`;
    for (let v = 0; v <= top; v += step) {
      svg += `<line x1="${padL}" x2="${W}" y1="${yPx(v)}" y2="${yPx(v)}" stroke="var(--yc-grid)" stroke-width="1"/>`
           + `<text x="${padL - 6}" y="${yPx(v) + 4}" text-anchor="end">${v}</text>`;
    }
    rows.forEach((r, i) => {
      const cx = padL + slot * i + slot / 2, x = cx - bw / 2;
      let g = `<g class="yc-col" tabindex="0" data-i="${i}"><rect class="yc-hit" x="${padL + slot * i + 1}" y="${padT - 6}" width="${slot - 2}" height="${plotH + 6}" fill="transparent" rx="4"/>`;
      let base = yPx(0);
      const segs = series.map(s => ({ s, v: r[s.key] })).filter(d => d.v > 0);
      segs.forEach((d, k) => {
        const h = (d.v / top) * plotH, isTop = k === segs.length - 1;
        if (isTop) {   // top segment: 4px rounded data-end, square at the baseline side
          const yTop = base - h, rr = Math.min(4, h, bw / 2);
          g += `<path d="M${x},${base} V${yTop + rr} Q${x},${yTop} ${x + rr},${yTop} H${x + bw - rr} Q${x + bw},${yTop} ${x + bw},${yTop + rr} V${base} Z" fill="var(--yc-${d.s.key})"/>`;
        } else {       // lower segments leave a 2px surface gap above them
          g += `<rect x="${x}" y="${base - h + 2}" width="${bw}" height="${Math.max(0.5, h - 2)}" fill="var(--yc-${d.s.key})"/>`;
        }
        base -= h;
      });
      if (r.total && rows.length <= 15) g += `<text x="${cx}" y="${yPx(r.total) - 5}" text-anchor="middle" style="font-weight:600;fill:var(--fg,#1a1917)">${r.total}</text>`;
      if (i % labelEvery === 0 || i === rows.length - 1) g += `<text x="${cx}" y="${H - 5}" text-anchor="middle">${r.y}</text>`;
      svg += g + '</g>';
    });
    svg += `<line x1="${padL}" x2="${W}" y1="${yPx(0)}" y2="${yPx(0)}" stroke="var(--yc-text)" stroke-width="1" opacity=".5"/></svg>`;
    el.querySelector('.yc-plot').innerHTML = svg;
  };

  el.innerHTML = `<div class="yc">
    <div class="yc-head"><div class="yc-title">${title}</div>
      <div class="yc-legend">${series.map(s => `<span><i style="background:var(--yc-${s.key})"></i>${s.label}</span>`).join('')}</div></div>
    <div class="yc-plot"></div><div class="yc-tip"></div>
    <details><summary>Show as table</summary><table>
      <tr><th>Year</th>${series.map(s => `<th>${s.label.split(' (')[0]}</th>`).join('')}<th>Total</th></tr>
      ${rows.slice().reverse().filter(r => r.total).map(r => `<tr><td>${r.y}</td>${series.map(s => `<td>${r[s.key]}</td>`).join('')}<td><b>${r.total}</b></td></tr>`).join('')}
    </table></details></div>`;
  draw();

  const box = el.querySelector('.yc'), tip = el.querySelector('.yc-tip');
  const show = (g, evt) => {
    const r = rows[+g.dataset.i];
    tip.innerHTML = `<b>${r.y} — ${r.total} publication${r.total === 1 ? '' : 's'}</b>`
      + series.filter(s => r[s.key]).map(s => `<div><i style="background:var(--yc-${s.key})"></i>${s.label.split(' (')[0]}: ${r[s.key]}</div>`).join('');
    tip.style.display = 'block';
    // beside the column (right side, or left near the edge), so it never covers the title or legend
    const bb = box.getBoundingClientRect(), gb = g.getBoundingClientRect();
    let left = gb.right - bb.left + 4;
    if (left + tip.offsetWidth > bb.width - 4) left = gb.left - bb.left - tip.offsetWidth - 4;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = Math.max(40, gb.top - bb.top + gb.height / 2 - tip.offsetHeight / 2) + 'px';
  };
  box.addEventListener('mouseover', e => { const g = e.target.closest('.yc-col'); if (g) show(g, e); });
  box.addEventListener('focusin', e => { const g = e.target.closest('.yc-col'); if (g) show(g, e); });
  box.addEventListener('mouseleave', () => tip.style.display = 'none');
  box.addEventListener('focusout', () => tip.style.display = 'none');
  // redraw at the real width whenever it changes (also when a hidden page section is shown)
  el._ycDraw = draw;
  if (!el._ycObserver && window.ResizeObserver) {
    let lastW = 0;
    el._ycObserver = new ResizeObserver(() => { const w = el.clientWidth; if (w && w !== lastW) { lastW = w; el._ycDraw(); } });
    el._ycObserver.observe(el);
  }
}

// ── Annual report (department pages) ──────────────────────────────
// o = { deptName, members (all dept members), memberWorks (oaId → works),
//       works (deduplicated dept works, each with _staff names), classify, year ('all' or 2025) }
function buildDeptReport(o) {
  const all = o.year === 'all';
  const inYear = w => all || w.publication_year === +o.year;
  const kind = w => { const c = o.classify(w); return c === 'journal' || c === 'conference' ? c : (c === 'book' || c === 'chapter') ? 'book' : 'other'; };
  const order = { journal: 0, conference: 1, book: 2, other: 3 };
  const pubs = o.works.filter(inYear).sort((a, b) =>
    (b.publication_year || 0) - (a.publication_year || 0) || order[kind(a)] - order[kind(b)] || String(a.display_name).localeCompare(String(b.display_name)));
  const count = list => list.reduce((c, w) => (c[kind(w)]++, c.total++, c), { journal: 0, conference: 0, book: 0, other: 0, total: 0 });
  const staff = o.members.map(m => {
    const c = count((o.memberWorks[m.openalex_id] || []).filter(inYear));
    const t = profileTotals(m), tier = researchTier(m);
    const hasCites = m.openalex_id || m.google_scholar_citations != null;
    return { name: m.name, title: m.title || '', ...c,
      citations: hasCites ? t.citations : null, h: t.h, source: hasCites ? totalsSourceLabel(t) : '', tier: tier ? tier.name : '' };
  }).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const tiers = {};
  staff.forEach(s => { const k = s.tier || 'No data'; tiers[k] = (tiers[k] || 0) + 1; });
  const tierRows = [...TIER_NAMES.slice().reverse(), 'No data'].filter(k => tiers[k]).map(k => [k, tiers[k]]);
  return {
    deptName: o.deptName, yearLabel: all ? 'All years' : String(o.year), year: o.year,
    generated: new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
    totals: count(pubs), pubs: pubs.map(w => ({
      year: w.publication_year || '', type: ({ journal: 'Journal', conference: 'Conference', book: 'Book / chapter', other: 'Other' })[kind(w)],
      title: w.display_name || 'Untitled', venue: w.primary_location?.source?.display_name || '',
      staff: (w._staff || []).join(', '),
      authors: (w.authorships || []).map(a => a.author?.display_name).filter(Boolean).join(', '),
      doi: w.doi || '' })),
    staff, staffCount: staff.length, activeStaff: staff.filter(s => s.total > 0).length, tierRows,
  };
}

function reportFileName(r, ext) {
  return `${r.deptName.replace(/[^A-Za-z0-9]+/g, '_')}_publications_${r.yearLabel.replace(/\s+/g, '_')}.${ext}`;
}

function loadSheetJS() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
    s.onload = () => window.XLSX ? res(window.XLSX) : rej(new Error('Excel library did not load'));
    s.onerror = () => rej(new Error('Could not load the Excel library — check the internet connection'));
    document.head.appendChild(s);
  });
}

async function downloadReportExcel(r) {
  const XLSX = await loadSheetJS();
  const t = r.totals;
  const summary = [
    [`${r.deptName} — Research Publications`], ['Year', r.yearLabel], ['Generated', r.generated], [],
    ['Publications', t.total], ['Journal articles', t.journal], ['Conference papers', t.conference],
    ['Books & chapters', t.book], ['Other', t.other],
    ['Staff with publications', `${r.activeStaff} of ${r.staffCount}`], [],
    ['Research tiers (current, UGC Circular 05/2018)', 'Staff'], ...r.tierRows, [],
    ['Papers: OpenAlex. Citations and h-index: Google Scholar where available, otherwise OpenAlex (current values).'],
  ];
  const staff = [['Name', 'Title', 'Journal', 'Conference', 'Books & chapters', 'Other', 'Total', 'Citations (current)', 'h-index (current)', 'Source', 'Research tier'],
    ...r.staff.map(s => [s.name, s.title, s.journal, s.conference, s.book, s.other, s.total, s.citations ?? '', s.h ?? '', s.source, s.tier])];
  const pubs = [['Year', 'Type', 'Title', 'Venue', 'Staff', 'All authors', 'DOI'],
    ...r.pubs.map(p => [p.year, p.type, p.title, p.venue, p.staff, p.authors, p.doi])];
  const wb = XLSX.utils.book_new();
  const add = (rows, name, widths) => { const ws = XLSX.utils.aoa_to_sheet(rows); ws['!cols'] = widths.map(w => ({ wch: w })); XLSX.utils.book_append_sheet(wb, ws, name); };
  add(summary, 'Summary', [48, 18]);
  add(staff, 'Staff', [28, 22, 9, 11, 15, 7, 7, 17, 15, 26, 13]);
  add(pubs, 'Publications', [6, 14, 70, 40, 30, 50, 34]);
  XLSX.writeFile(wb, reportFileName(r, 'xlsx'));
}

function openReportPrint(r) {
  const e = x => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const t = r.totals;
  const groups = ['Journal', 'Conference', 'Book / chapter', 'Other'].map(k => [k, r.pubs.filter(p => p.type === k)]).filter(([, l]) => l.length);
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>${e(reportFileName(r, 'pdf').replace(/\.pdf$/, ''))}</title>
<style>
@page{size:A4;margin:16mm 14mm;}
body{font-family:Inter,system-ui,-apple-system,'Segoe UI',sans-serif;color:#1a1917;font-size:11pt;line-height:1.45;margin:0;padding:24px;}
.bar{position:sticky;top:0;background:#f1f0ee;padding:10px 14px;border-radius:8px;margin-bottom:18px;display:flex;gap:10px;align-items:center;font-size:10pt;}
.bar button{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:7px 14px;font-weight:600;cursor:pointer;font-size:10pt;}
h1{font-size:18pt;margin:0 0 2px;} h2{font-size:13pt;margin:22px 0 8px;border-bottom:1.5px solid #e2e0db;padding-bottom:4px;}
h3{font-size:11pt;margin:14px 0 6px;} .sub{color:#6b6762;font-size:10pt;}
.cards{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin-top:14px;}
.card{border:1px solid #e2e0db;border-radius:8px;padding:8px 10px;} .card b{display:block;font-size:16pt;} .card span{font-size:8.5pt;color:#6b6762;}
table{border-collapse:collapse;width:100%;font-size:9.5pt;} th,td{border-bottom:1px solid #e2e0db;padding:4px 6px;text-align:left;vertical-align:top;}
th{background:#f4f3f1;font-weight:600;} td.n,th.n{text-align:right;}
ol{padding-left:22px;margin:0;} li{margin-bottom:6px;font-size:9.5pt;} .meta{color:#6b6762;font-size:8.5pt;}
.note{color:#6b6762;font-size:8.5pt;margin-top:18px;}
tr{page-break-inside:avoid;} li{page-break-inside:avoid;}
@media print{.bar{display:none;} body{padding:0;}}
</style></head><body>
<div class="bar"><button onclick="print()">🖨 Print / Save as PDF</button><span>In the print window choose <b>Save as PDF</b> as the printer.</span></div>
<h1>${e(r.deptName)} — Research Publications</h1>
<div class="sub">${e(r.yearLabel)} · SLIIT KandyUni · Generated ${e(r.generated)}</div>
<div class="cards">
  <div class="card"><b>${t.total}</b><span>Publications</span></div>
  <div class="card"><b>${t.journal}</b><span>Journal articles</span></div>
  <div class="card"><b>${t.conference}</b><span>Conference papers</span></div>
  <div class="card"><b>${t.book + t.other}</b><span>Books, chapters &amp; other</span></div>
  <div class="card"><b>${r.activeStaff}/${r.staffCount}</b><span>Staff with publications</span></div>
</div>
<h2>Staff</h2>
<table><tr><th>Name</th><th>Title</th><th class="n">Journal</th><th class="n">Conf.</th><th class="n">Other</th><th class="n">Total</th><th class="n">Citations*</th><th class="n">h-index*</th><th>Tier*</th></tr>
${r.staff.map(s => `<tr><td>${e(s.name)}</td><td>${e(s.title)}</td><td class="n">${s.journal}</td><td class="n">${s.conference}</td><td class="n">${s.book + s.other}</td><td class="n"><b>${s.total}</b></td><td class="n">${s.citations ?? '—'}</td><td class="n">${s.h ?? '—'}</td><td>${e(s.tier || '—')}</td></tr>`).join('')}
</table>
<h3>Research tiers* (UGC Circular 05/2018)</h3>
<table style="width:auto">${r.tierRows.map(([k, n]) => `<tr><td>${e(k)}</td><td class="n">${n}</td></tr>`).join('')}</table>
<h2>Publications (${t.total})</h2>
${groups.map(([k, list]) => `<h3>${e(k)} (${list.length})</h3><ol>${list.map(p => `<li>${e(p.title)}${p.venue ? `. <i>${e(p.venue)}</i>` : ''}${p.year ? `, ${p.year}` : ''}.
  <div class="meta">${e(p.authors)}${p.doi ? ` · ${e(p.doi.replace('https://doi.org/', 'doi:'))}` : ''}</div></li>`).join('')}</ol>`).join('') || '<p class="sub">No publications for this year.</p>'}
<div class="note">* Current values, not limited to ${e(r.yearLabel)}. Papers from OpenAlex; citations and h-index from Google Scholar where available, otherwise OpenAlex. Research tiers are indicative — the official tier is decided by the Research Management Committee appointed by the Senate.</div>
<script>setTimeout(()=>print(),400);<\/script>
</body></html>`;
  const win = window.open('', '_blank');
  if (!win) throw new Error('The browser blocked the report window — allow pop-ups for this site and try again');
  win.document.open(); win.document.write(html); win.document.close();
}
