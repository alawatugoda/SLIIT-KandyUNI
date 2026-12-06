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
    .replace(/<[^>]+>/g, ' ')                               // stray HTML tags
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')      // accents
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

// ── Title matching (Google Scholar ↔ OpenAlex) ────────────────────
// 1. exact title (after normalising case, punctuation, accents, HTML)
// 2. same first 50 characters (long titles with a cut/extended subtitle)
// 3. similar title — only when ALL of these hold:
//      • ≥ 90% of the meaningful words are shared (Dice), after
//        British/American spelling and plural differences are evened out
//      • the numbers in the titles are identical (Part 1 ≠ Part 2, 4G ≠ 5G)
//      • the years differ by at most 1
//      • both titles have at least 4 meaningful words
// Every Google Scholar paper is used for one OpenAlex paper only, and
// journal / conference versions are matched before preprints.
const SIMILAR_MIN = 0.9;
const STOPWORDS = new Set(('a an the of for and or in on to with by from at as is are be its their into via '
  + 'using based toward towards through under over between within').split(' '));
const ROMAN = /^(i|ii|iii|iv|v|vi|vii|viii|ix|x)$/;

function titleTokens(t) {
  return normTitle(t).split(' ').filter(w => w && !STOPWORDS.has(w)).map(w => {
    if (/\d/.test(w) || ROMAN.test(w)) return w;            // keep numbers as they are
    w = w.replace(/isation/g, 'ization').replace(/ise(d|s)?$/, 'ize$1').replace(/ising$/, 'izing')
         .replace(/yse(d|s)?$/, 'yze$1').replace(/our$/, 'or').replace(/our(s|ed)$/, 'or$1');
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);   // plural → singular
    return w;
  });
}
const titleNumbers = toks => toks.filter(w => /\d/.test(w) || ROMAN.test(w)).sort().join(' ');
function titleSimilarity(a, b) {
  const A = new Set(a), B = new Set(b);
  if (!A.size || !B.size) return 0;
  let shared = 0; A.forEach(w => { if (B.has(w)) shared++; });
  return 2 * shared / (A.size + B.size);
}

// Lookup table for the given members' Google Scholar papers. Pass the
// OpenAlex works too, to match them all at once (one-to-one).
function buildScholarIndex(memberIds, works) {
  const byKey = new Map();
  (memberIds || []).forEach(id => (SCHOLAR_CITES?.[id]?.articles || []).forEach(a => {
    const key = normTitle(a.title);
    if (!key) return;
    const prev = byKey.get(key);  // co-authors list the same paper: keep the higher count
    if (!prev || (a.cites || 0) > prev.cites)
      byKey.set(key, { key, title: a.title, year: a.year || null, cites: a.cites || 0, toks: titleTokens(a.title) });
  }));
  const idx = { articles: [...byKey.values()], size: byKey.size, byWork: null, used: new Set() };
  if (works) matchWorks(works, idx);
  return idx;
}

function matchWorks(works, idx) {
  const res = new Map(), used = idx.used;
  const order = { journal: 0, conference: 0, book: 1, chapter: 1, dissertation: 2, other: 2, preprint: 3 };
  const rank = w => order[typeof classifyWork === 'function' ? classifyWork(w) : 'other'] ?? 2;
  const list = (works || []).filter(w => w && w.id).slice().sort((a, b) => rank(a) - rank(b));
  const titleOf = w => w.display_name || w.title || '';
  const byKey = new Map(idx.articles.map(a => [a.key, a]));
  const byPrefix = new Map();
  idx.articles.forEach(a => { if (a.key.length >= 50 && !byPrefix.has(a.key.slice(0, 50))) byPrefix.set(a.key.slice(0, 50), a); });
  const take = (w, a, how, score) => { res.set(w.id, { n: a.cites, src: 'GS', how, score, gsTitle: a.title, gsYear: a.year }); used.add(a.key); };

  const yearOk = (w, a) => !a.year || !w.publication_year || Math.abs(a.year - w.publication_year) <= 1;
  const exactPass = sameYearOnly => {           // exact title, then first 50 characters
    for (const w of list) {
      if (res.has(w.id)) continue;
      const k = normTitle(titleOf(w));
      const a = byKey.get(k) || (k.length >= 50 ? byPrefix.get(k.slice(0, 50)) : null);
      if (a && !used.has(a.key) && (!sameYearOnly || yearOk(w, a))) take(w, a, 'exact', 1);
    }
  };
  const similarPass = () => {                   // similar title (rules above)
    const cands = [];
    for (const w of list) {
      if (res.has(w.id)) continue;
      const toks = titleTokens(titleOf(w));
      if (toks.length < 4) continue;
      const nums = titleNumbers(toks);
      for (const a of idx.articles) {
        if (used.has(a.key) || a.toks.length < 4 || titleNumbers(a.toks) !== nums || !yearOk(w, a)) continue;
        const score = titleSimilarity(toks, a.toks);
        if (score >= SIMILAR_MIN) cands.push({ score, w, a });
      }
    }
    cands.sort((x, y) => y.score - x.score);
    for (const { score, w, a } of cands) if (!res.has(w.id) && !used.has(a.key)) take(w, a, 'similar', score);
  };
  exactPass(true);    // 1. same title, same year (±1)
  similarPass();      // 2. similar title, same year (±1)
  exactPass(false);   // 3. same title, any year (e.g. a conference paper republished later)
  idx.byWork = res;
  return res;
}

// { n, src: 'GS' | 'OA', how?, gsTitle? } for one OpenAlex work
function citationsFor(w, idx) {
  if (idx && idx.byWork) return idx.byWork.get(w.id) || { n: w.cited_by_count || 0, src: 'OA' };
  if (idx && idx.size) {                        // index built without works: exact only
    const a = idx.articles.find(x => x.key === normTitle(w.display_name || w.title));
    if (a) return { n: a.cites, src: 'GS', how: 'exact', gsTitle: a.title };
  }
  return { n: w.cited_by_count || 0, src: 'OA' };
}

// Google Scholar papers that matched no OpenAlex paper
function unmatchedScholar(idx) { return (idx?.articles || []).filter(a => !idx.used.has(a.key)); }

// An unmatched OpenAlex paper whose title equals (or is very close to) an
// already matched Google Scholar paper is just another version of it
// (preprint, earlier conference copy) — not a paper missing from the profile.
function isOtherVersion(w, idx) {
  if (!idx) return false;
  const k = normTitle(w.display_name || w.title), t = titleTokens(w.display_name || w.title);
  return idx.articles.some(a => idx.used.has(a.key) &&
    (a.key === k || (t.length >= 4 && titleSimilarity(t, a.toks) >= SIMILAR_MIN)));
}

// Breakdown of the citations of the listed papers, for the profile note:
// { gs, gsPapers, oa, oaPapers, versions }  (null when there is no Google Scholar data)
function citationBreakdown(works, idx) {
  if (!idx || !idx.size || !idx.byWork) return null;
  const out = { gs: 0, gsPapers: 0, oa: 0, oaPapers: 0, versions: 0 };
  (works || []).forEach(w => {
    const c = citationsFor(w, idx);
    if (c.src === 'GS') { out.gs += c.n; out.gsPapers++; }
    else if (isOtherVersion(w, idx)) out.versions++;
    else { out.oa += c.n; out.oaPapers++; }
  });
  return out;
}

function citeSourceTag(c) {
  const e = x => String(x ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  if (c.src !== 'GS')
    return `<span class="cite-src" title="No matching Google Scholar paper — citations from OpenAlex">OpenAlex</span>`;
  const tip = c.how === 'similar'
    ? `Citations from Google Scholar — matched by similar title: “${e(c.gsTitle)}”`
    : 'Citations from Google Scholar';
  return `<span class="cite-src" title="${tip}">Google Scholar${c.how === 'similar' ? ' ≈' : ''}</span>`;
}

function tierBadge(t) {
  const next = t.nextName ? ` · ${t.nextName} needs h-index ${t.nextMin}` : '';
  return `<span class="tier-badge tier-t${t.idx}" title="UGC Circular 05/2018 (i) — h-index ${t.h} (${t.source})${next}">${t.name}</span>`;
}
