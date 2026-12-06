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

// ── Per-paper citations: Google Scholar first, OpenAlex fallback ──
// data/scholar_citations.json is written monthly by the Google Scholar sync:
//   { "<member id>": { updated, articles: [{ title, year, cites }] } }
// OpenAlex papers are matched to it by (normalised) title.
let SCHOLAR_CITES = null;
async function loadScholarCitations() {
  if (SCHOLAR_CITES) return SCHOLAR_CITES;
  try {
    const r = await fetch('data/scholar_citations.json?_=' + Date.now());
    SCHOLAR_CITES = r.ok ? await r.json() : {};
  } catch { SCHOLAR_CITES = {}; }
  return SCHOLAR_CITES;
}

function normTitle(t) {
  return String(t || '').toLowerCase()
    .replace(/<[^>]+>/g, ' ')                         // stray HTML tags
    .normalize('NFKD').replace(/[̀-ͯ]/g, '') // accents
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

// Lookup table for the given members' Google Scholar papers
function buildScholarIndex(memberIds) {
  const exact = new Map(), prefix = new Map();
  const put = (map, k, v) => map.set(k, Math.max(map.get(k) ?? 0, v));
  (memberIds || []).forEach(id => (SCHOLAR_CITES?.[id]?.articles || []).forEach(a => {
    const k = normTitle(a.title);
    if (!k) return;
    put(exact, k, a.cites || 0);
    if (k.length >= 50) put(prefix, k.slice(0, 50), a.cites || 0);
  }));
  return { exact, prefix, size: exact.size };
}

// { n, src: 'GS' | 'OA' } for one OpenAlex work
function citationsFor(w, idx) {
  const k = normTitle(w.display_name || w.title);
  if (idx && idx.size && k) {
    if (idx.exact.has(k)) return { n: idx.exact.get(k), src: 'GS' };
    // long titles: Google Scholar sometimes cuts or extends the subtitle
    if (k.length >= 50 && idx.prefix.has(k.slice(0, 50))) return { n: idx.prefix.get(k.slice(0, 50)), src: 'GS' };
  }
  return { n: w.cited_by_count || 0, src: 'OA' };
}

function citeSourceTag(c) {
  return c.src === 'GS'
    ? `<span class="cite-src" title="Citations from Google Scholar">Google Scholar</span>`
    : `<span class="cite-src" title="No matching Google Scholar paper — citations from OpenAlex">OpenAlex</span>`;
}

function tierBadge(t) {
  const next = t.nextName ? ` · ${t.nextName} needs h-index ${t.nextMin}` : '';
  return `<span class="tier-badge tier-t${t.idx}" title="UGC Circular 05/2018 (i) — h-index ${t.h} (${t.source})${next}">${t.name}</span>`;
}
