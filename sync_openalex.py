"""
Daily OpenAlex sync for research/data/members.json.

For every member with an openalex_id it updates:
  - profile totals:  works_count, cited_by_count, h_index
  - per-type counts: journal_count, conference_count, book_count,
                     chapter_count, preprint_count, dissertation_count,
                     journal_conference_count, jc_cited_by_count, total_citations
  - last_synced
The per-type counts use the same classification as the web pages
(review papers go to journal or conference by venue type), so the
admin page's "Sync All" is no longer needed for them.

Google Scholar fields are not touched (see scripts/sync_google_scholar.py).

Env ONLY_ID=<member id> syncs just that member (used when the admin page
adds a member or changes an OpenAlex ID); sync_meta.json is then left alone.
"""
import json
import os
import time
from datetime import datetime, timezone

import requests

members_path = 'research/data/members.json'
meta_path    = 'research/data/sync_meta.json'

API = os.environ.get('OPENALEX_URL', 'https://api.openalex.org')
API_KEY = os.environ.get('OPENALEX_API_KEY', '')  # optional
HEADERS = {'User-Agent': 'SLIIT-KandyUNI-sync/1.0'}
ONLY_ID = os.environ.get('ONLY_ID', '').strip()
TYPES = ['journal', 'conference', 'book', 'chapter', 'preprint', 'dissertation', 'other']


def get(path, params=None):
    params = dict(params or {})
    if API_KEY:
        params['api_key'] = API_KEY
    for attempt in range(4):
        r = requests.get(f"{API}{path}", params=params, headers=HEADERS, timeout=30)
        if r.status_code == 429 or r.status_code >= 500:
            time.sleep(3 * (attempt + 1))
            continue
        r.raise_for_status()
        return r.json()
    r.raise_for_status()


def classify_work(w):
    """Same rules as classifyWork() in the web pages."""
    t = (w.get('type') or '').lower()
    tc = (w.get('type_crossref') or '').lower()
    src = (((w.get('primary_location') or {}).get('source') or {}).get('type') or '').lower()
    if t in ('article', 'review', 'journal-article', 'proceedings-article', 'conference-paper'):
        if src == 'conference' or tc == 'proceedings-article' or t in ('proceedings-article', 'conference-paper'):
            return 'conference'
        return 'journal'
    if t == 'book':
        return 'book'
    if t == 'book-chapter':
        return 'chapter'
    if t == 'preprint':
        return 'preprint'
    if t == 'dissertation':
        return 'dissertation'
    return 'other'


def type_counts(oa_id):
    counts = dict.fromkeys(TYPES, 0)
    cites = dict.fromkeys(TYPES, 0)
    page = 1
    while page <= 20:
        d = get('/works', {
            'filter': f'author.id:{oa_id}',
            'select': 'type,type_crossref,primary_location,cited_by_count',
            'per-page': 200,
            'page': page,
        })
        results = d.get('results') or []
        for w in results:
            cat = classify_work(w)
            counts[cat] += 1
            cites[cat] += w.get('cited_by_count') or 0
        if not results or page * 200 >= (d.get('meta') or {}).get('count', 0):
            break
        page += 1
        time.sleep(0.2)
    return {
        'journal_count':      counts['journal'],
        'conference_count':   counts['conference'],
        'book_count':         counts['book'],
        'chapter_count':      counts['chapter'],
        'preprint_count':     counts['preprint'],
        'dissertation_count': counts['dissertation'],
        'journal_conference_count': counts['journal'] + counts['conference'],
        'jc_cited_by_count':  cites['journal'] + cites['conference'],
        'total_citations':    sum(cites.values()),
    }


with open(members_path) as f:
    members = json.load(f)

updated, failed = 0, 0
for m in members:
    if not m.get('openalex_id') or (ONLY_ID and m.get('id') != ONLY_ID):
        continue
    try:
        d = get(f"/authors/{m['openalex_id']}")
        m['works_count']    = d.get('works_count', 0)
        m['cited_by_count'] = d.get('cited_by_count', 0)
        m['h_index']        = (d.get('summary_stats') or {}).get('h_index')
        m.update(type_counts(m['openalex_id']))
        m['last_synced']    = datetime.now(timezone.utc).isoformat()
        updated += 1
        print(f"Synced {m['name']}: {m['works_count']} works, "
              f"{m['journal_count']} journal, {m['conference_count']} conference")
    except Exception as e:
        failed += 1
        print(f"Error syncing {m['name']}: {e}")
    time.sleep(0.3)

with open(members_path, 'w') as f:
    json.dump(members, f, indent=2)

if ONLY_ID:
    print(f'Single-member sync ({ONLY_ID}): {updated} updated, {failed} failed')
    raise SystemExit(1 if failed else 0)

meta = {
    'last_sync': datetime.now(timezone.utc).isoformat(),
    'status': 'success' if failed == 0 else 'partial',
    'updated_count': updated,
    'failed_count': failed,
}
with open(meta_path, 'w') as f:
    json.dump(meta, f, indent=2)

print(f'Sync complete: {updated} updated, {failed} failed')
