// circular916.js — shared OpenAlex helpers for index.html and member.html
// (fetching, localStorage cache, work classification).
// The file name is left over from an earlier version; the research tier
// logic (UGC Circular 05/2018 (i)) is in research-tier.js.

const sleep = ms => new Promise(r => setTimeout(r, ms));

// localStorage cache — expires after 24 hours
const CACHE_TTL = 24 * 60 * 60 * 1000;
const CACHE_PREFIX = 'oa2_'; // bumped so old cache (without type_crossref) is not reused
function cacheGet(key) {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + key);
    if (!raw) return null;
    const { ts, data } = JSON.parse(raw);
    if (Date.now() - ts > CACHE_TTL) { localStorage.removeItem(CACHE_PREFIX + key); return null; }
    return data;
  } catch { return null; }
}
function cacheSet(key, data) {
  try { localStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ ts: Date.now(), data })); } catch {}
}

async function fetchWithRetry(url) {
  const delays = [3000, 8000, 15000, 30000]; // progressive back-off
  for (let i = 0; i <= delays.length; i++) {
    if (i > 0) await sleep(delays[i-1]);
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': 'SLIIT-KandyUni-Research/1.0 (mailto:alawatugoda@eng.pdn.ac.lk)' }
      });
      if (r.status === 429) {
        // Check Retry-After header
        const retryAfter = r.headers.get('Retry-After');
        if (retryAfter) await sleep(parseInt(retryAfter) * 1000);
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    } catch (e) {
      if (i === delays.length) throw e;
    }
  }
  throw new Error('429');
}

async function fetchAllWorks(oaId) {
  // Return cached data if available
  const cached = cacheGet(oaId);
  if (cached) return cached;

  const baseUrl = `https://api.openalex.org/works?filter=author.id:${oaId}&per-page=50&select=id,display_name,publication_year,type,type_crossref,primary_location,cited_by_count,doi,authorships,biblio,open_access&api_key=w0kxNmNub5piF2PcfVwHpd`;
  let page = 1, results = [];
  await sleep(200); // small initial delay
  while(true) {
    const data = await fetchWithRetry(`${baseUrl}&page=${page}`);
    results = results.concat(data.results || []);
    if (results.length >= (data.meta?.count||0) || !(data.results?.length)) break;
    page++;
    if (page > 20) break;
    await sleep(200); // delay between pages
  }
  cacheSet(oaId, results); // cache for next visit
  return results;
}

// OpenAlex type → category
function classifyWork(w) {
  const t = (w.type || '').toLowerCase();
  const tc = (w.type_crossref || '').toLowerCase();
  const src = (w.primary_location?.source?.type || '').toLowerCase();
  // Articles and review papers → journal or conference, decided by the venue type
  if (['article', 'review', 'journal-article', 'proceedings-article', 'conference-paper'].includes(t)) {
    if (src === 'conference' || tc === 'proceedings-article' ||
        t === 'proceedings-article' || t === 'conference-paper') return 'conference';
    return 'journal';
  }
  if (t === 'book') return 'book';
  if (t === 'book-chapter') return 'chapter';
  if (t === 'preprint') return 'preprint';
  if (t === 'dissertation') return 'dissertation';
  return 'other';
}

