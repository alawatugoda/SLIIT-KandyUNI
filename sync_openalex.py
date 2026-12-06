"""
Daily OpenAlex sync for research/data/members.json.

For every member with an openalex_id it updates:
  - profile totals:  works_count, cited_by_count, h_index
  - per-type counts: journal_count, conference_count, book_count,
                     chapter_count, preprint_count, dissertation_count,
                     journal_conference_count, jc_cited_by_count, total_citations
  - research_areas (top subfields) and research_topics (top topics) of their papers,
    plus method tags such as "AI" and "Machine Learning" found in paper titles/keywords;
    research_areas_manual (set in the admin page) replaces the automatic areas
  - journal_quartiles: journal papers per SJR quartile (when an SJR file is present)
  - last_synced
It also writes research/data/collaborations.json: which staff write together,
and the outside institutions and countries their co-authors come from, and
research/data/journal_quartiles.json: the SJR quartile of every journal the
staff publish in. For that, download the SJR list once a year from
https://www.scimagojr.com/journalrank.php (the "Download data" button) and put
the file in research/data/ as "scimagojr 2025.csv" (the year in the name).

The same paper listed twice in OpenAlex (a preprint and the published version,
or two records of one article) is counted once, as in the web pages.

The per-type counts use the same classification as the web pages
(review papers go to journal or conference by venue type).
Google Scholar fields are not touched (see scripts/sync_google_scholar.py).

Env ONLY_ID=<member id> syncs just that member (used when the admin page
adds a member or changes an OpenAlex ID); sync_meta.json and
collaborations.json are then left alone.
"""
import csv
import glob
import json
import os
import re
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone

import requests

members_path = 'research/data/members.json'
meta_path    = 'research/data/sync_meta.json'
collab_path  = 'research/data/collaborations.json'
quart_path   = 'research/data/journal_quartiles.json'

API = os.environ.get('OPENALEX_URL', 'https://api.openalex.org')
API_KEY = os.environ.get('OPENALEX_API_KEY', '')  # optional
HEADERS = {'User-Agent': 'SLIIT-KandyUNI-sync/1.0'}
ONLY_ID = os.environ.get('ONLY_ID', '').strip()
TYPES = ['journal', 'conference', 'book', 'chapter', 'preprint', 'dissertation', 'other']
# co-authors at these institutions are colleagues, not outside collaborators
HOME_INSTITUTION = re.compile(r'sri lanka institute of information technology|\bsliit\b', re.I)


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


def member_works(oa_id):
    works, page = [], 1
    while page <= 20:
        d = get('/works', {
            'filter': f'author.id:{oa_id}',
            'select': 'id,display_name,publication_year,type,type_crossref,primary_location,cited_by_count,doi,authorships,primary_topic,keywords',
            'per-page': 200,
            'page': page,
        })
        results = d.get('results') or []
        works += results
        if not results or page * 200 >= (d.get('meta') or {}).get('count', 0):
            break
        page += 1
        time.sleep(0.2)
    return works


# ── duplicates: same rules as dedupeWorks() in research-tier.js ──
VERSION_RANK = {'journal': 0, 'conference': 1, 'chapter': 2, 'book': 3, 'dissertation': 4, 'preprint': 5, 'other': 6}
SECONDARY_VERSION = {'preprint', 'dissertation', 'other'}


def norm_title(t):
    import unicodedata
    t = unicodedata.normalize('NFKD', str(t or '').lower())
    t = ''.join(ch for ch in t if not unicodedata.combining(ch))
    t = re.sub(r'<[^>]+>', ' ', t)
    return re.sub(r'[^a-z0-9]+', ' ', t).strip()


def same_version_group(a, b):
    ca, cb = classify_work(a), classify_work(b)
    if ca == cb:
        return abs((a.get('publication_year') or 0) - (b.get('publication_year') or 0)) <= 1
    return ca in SECONDARY_VERSION or cb in SECONDARY_VERSION


def dedupe_works(works):
    """Keep one copy of each paper (the best version: journal > conference > … > preprint).
    Titles shorter than 4 words / 20 letters are never merged, and a conference
    paper is never merged with a journal paper (extended versions count separately)."""
    out, by_key = [], {}
    for w in works:
        key = norm_title(w.get('display_name'))
        if len(key) < 20 or len(key.split()) < 4:
            out.append(w)
            continue
        group = by_key.setdefault(key, [])
        hit = next((k for k in group if same_version_group(out[k], w)), None)
        if hit is None:
            group.append(len(out))
            out.append(w)
            continue
        prev = out[hit]
        better = (VERSION_RANK[classify_work(w)] - VERSION_RANK[classify_work(prev)]) \
            or ((prev.get('cited_by_count') or 0) - (w.get('cited_by_count') or 0)) \
            or (-1 if not prev.get('doi') and w.get('doi') else 0)
        if better < 0:
            out[hit] = w
    return out


# ── journal quartiles (SCImago SJR) ──
def load_sjr():
    """ISSN → {q, sjr, title} from the newest research/data/scimagojr*.csv."""
    files = glob.glob('research/data/scimagojr*.csv') + glob.glob('research/data/scimagojr*.CSV')
    if not files:
        return None, {}
    year_of = lambda f: int((re.findall(r'(20\d\d)', os.path.basename(f)) or ['0'])[-1])
    path = max(files, key=lambda f: (year_of(f), os.path.getmtime(f)))
    by_issn = {}
    with open(path, encoding='utf-8-sig', errors='replace', newline='') as f:
        rows = csv.reader(f, delimiter=';')
        head = [h.strip().lower() for h in next(rows)]
        col = lambda name: head.index(name) if name in head else None
        c_issn, c_q, c_sjr, c_title = col('issn'), col('sjr best quartile'), col('sjr'), col('title')
        if c_issn is None or c_q is None:
            print(f'SJR file {path}: Issn / SJR Best Quartile columns not found, quartiles skipped')
            return None, {}
        for r in rows:
            if len(r) <= max(c_issn, c_q):
                continue
            q = r[c_q].strip().upper()
            if q not in ('Q1', 'Q2', 'Q3', 'Q4'):
                continue
            try:
                sjr = float(r[c_sjr].replace(',', '.')) if c_sjr is not None and r[c_sjr].strip() else None
            except ValueError:
                sjr = None
            info = {'q': q, 'sjr': sjr, 'title': r[c_title] if c_title is not None else ''}
            for issn in re.findall(r'\d{7}[\dXx]', r[c_issn].replace('-', '')):
                by_issn.setdefault(issn.upper(), info)
    year = year_of(path) or None
    print(f'SJR {year or "(year not in file name)"}: {len(by_issn)} ISSNs from {os.path.basename(path)}')
    return year, by_issn


def journal_quartile(w, by_issn):
    """(OpenAlex source id, SJR info) for a journal paper, or (None, None)."""
    if not by_issn or classify_work(w) != 'journal':
        return None, None
    src = (w.get('primary_location') or {}).get('source') or {}
    issns = [src.get('issn_l')] + list(src.get('issn') or [])
    for i in issns:
        hit = by_issn.get(str(i or '').replace('-', '').upper())
        if hit:
            return short_id(src.get('id')), hit
    return None, None


def type_counts(works):
    counts = dict.fromkeys(TYPES, 0)
    cites = dict.fromkeys(TYPES, 0)
    for w in works:
        cat = classify_work(w)
        counts[cat] += 1
        cites[cat] += w.get('cited_by_count') or 0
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


# OpenAlex files a paper under the problem it solves ("AI for flood forecasting"
# -> Environmental Engineering), so methods like machine learning never show up
# as an area. These tags are added when the words appear in the paper's title,
# keywords or topic. (?i:...) parts ignore case; short ones like AI, ML, NLP must be capitals.
METHOD_TAGS = [
    ('AI', re.compile(
        r'(?i:artificial intelligence|large language model|generative ai|chatgpt|\bgpt-?\d'
        r'|\bai[- ](?:driven|based|powered|enabled|assisted))'
        r'|\bA\.?I\b|\bLLMs?\b|\bGenAI\b')),
    ('Machine Learning', re.compile(
        r'(?i:machine[- ]learning|deep[- ]learning|neural network|reinforcement learning'
        r'|convolutional|random forest|support vector machine|xgboost|federated learning'
        r'|transfer learning)|\bML\b|\bCNNs?\b|\bLSTM\b')),
    ('IoT', re.compile(r'(?i:internet of things|\biot\b|wireless sensor network)')),
    ('Blockchain', re.compile(r'(?i:blockchain|smart contracts?|cryptocurrenc|distributed ledger)')),
    ('Cybersecurity', re.compile(
        r'(?i:cyber[- ]?security|cyber[- ]?attacks?|intrusion detection|malware|phishing'
        r'|ransomware|network security|information security)')),
    ('Data Science', re.compile(
        r'(?i:data science|data analytics|big data|data mining|predictive analytics|business intelligence)')),
    ('Natural Language Processing', re.compile(
        r'(?i:natural language processing|sentiment analysis|text classification|chatbot'
        r'|speech recognition|machine translation)|\bNLP\b|\bBERT\b')),
]


def work_text(w):
    t = w.get('primary_topic') or {}
    kws = [k.get('display_name') or '' for k in (w.get('keywords') or [])]
    return ' | '.join([w.get('display_name') or '', t.get('display_name') or ''] + kws)


def method_tags(works):
    """Method tags found in at least 2 papers (1 for members with 1-3 papers)."""
    hits, papers = Counter(), 0
    for w in works:
        if classify_work(w) == 'other':
            continue
        papers += 1
        text = work_text(w)
        for name, rx in METHOD_TAGS:
            if rx.search(text):
                hits[name] += 1
    need = 1 if papers <= 3 else 2
    return [name for name, n in hits.most_common() if n >= need][:4]


def research_profile(works):
    """Top subfields (broad areas) and topics (specific) across the member's papers.

    OpenAlex guesses each paper's topic automatically, and a single paper can
    land in an unrelated area. So an area or topic is shown only when it comes
    up in at least 2 papers. Members with only a few papers (1-3) get their
    most common one even if it appears once, so they are not left blank.
    """
    areas, topics = Counter(), Counter()
    papers = 0
    for w in works:
        if classify_work(w) == 'other':
            continue
        papers += 1
        t = w.get('primary_topic') or {}
        if t.get('display_name'):
            topics[t['display_name']] += 1
        sub = (t.get('subfield') or {}).get('display_name')
        if sub:
            areas[sub] += 1

    def pick(counter, limit, fallback):
        repeated = [name for name, n in counter.most_common(limit) if n >= 2]
        if repeated or papers > 3:
            return repeated
        return [name for name, _ in counter.most_common(fallback)]

    methods = method_tags(works)
    domain = pick(areas, 4, 1)
    if 'AI' in methods:  # same thing, keep one name
        domain = [a for a in domain if a != 'Artificial Intelligence']
    return {
        'research_areas':  methods + domain,
        'research_topics': pick(topics, 6, 2),
    }


def short_id(url):
    return (url or '').rstrip('/').split('/')[-1].upper()


def collaborations(members, works_by_member):
    """Faculty-wide collaboration summary from every staff paper (each paper once)."""
    staff_by_oa = {m['openalex_id'].upper(): m['id'] for m in members if m.get('openalex_id')}
    papers, staff_on = {}, defaultdict(set)
    for mid, works in works_by_member.items():
        for w in works:
            if classify_work(w) == 'other' or not w.get('id'):
                continue
            papers[w['id']] = w
            staff_on[w['id']].add(mid)
            for a in w.get('authorships') or []:          # staff found in the byline too
                sid = staff_by_oa.get(short_id((a.get('author') or {}).get('id')))
                if sid:
                    staff_on[w['id']].add(sid)

    pairs = Counter()
    inst = {}                                  # institution id → {name, country, works}
    countries = Counter()
    per_member = defaultdict(lambda: {'staff': Counter(), 'inst': Counter(), 'countries': Counter()})
    external = international = 0
    for wid, w in papers.items():
        staff = sorted(staff_on[wid])
        for i, a in enumerate(staff):
            for b in staff[i + 1:]:
                pairs[(a, b)] += 1
                per_member[a]['staff'][b] += 1
                per_member[b]['staff'][a] += 1
        w_inst, w_countries = {}, set()
        for a in w.get('authorships') or []:
            if short_id((a.get('author') or {}).get('id')) in staff_by_oa:
                continue                               # staff member, not an outside co-author
            for i in a.get('institutions') or []:
                name = i.get('display_name') or ''
                if not name or HOME_INSTITUTION.search(name):
                    continue
                key = i.get('id') or name
                w_inst[key] = (name, i.get('country_code') or '')
                if i.get('country_code'):
                    w_countries.add(i['country_code'])
            if not a.get('institutions'):
                w_countries.update(a.get('countries') or [])
        if w_inst or w_countries:
            external += 1
        if any(c != 'LK' for c in w_countries):
            international += 1
        for key, (name, cc) in w_inst.items():
            inst.setdefault(key, {'name': name, 'country': cc, 'works': 0})['works'] += 1
            for mid in staff:
                per_member[mid]['inst'][key] += 1
        for cc in w_countries:
            countries[cc] += 1
            for mid in staff:
                per_member[mid]['countries'][cc] += 1

    top_inst = lambda counter, n: [dict(inst[k], works=c) for k, c in counter.most_common(n)]
    return {
        'updated': datetime.now(timezone.utc).isoformat(),
        'works': len(papers),
        'works_external': external,
        'works_international': international,
        'institutions_count': len(inst),
        'countries': [{'code': c, 'works': n} for c, n in countries.most_common()],
        'institutions': sorted(inst.values(), key=lambda x: (-x['works'], x['name']))[:40],
        'internal': [{'a': a, 'b': b, 'works': n} for (a, b), n in pairs.most_common()],
        'members': {
            mid: {
                'staff': [{'id': s, 'works': n} for s, n in d['staff'].most_common()],
                'institutions': top_inst(d['inst'], 8),
                'countries': [{'code': c, 'works': n} for c, n in d['countries'].most_common()],
            } for mid, d in per_member.items()
        },
    }


with open(members_path) as f:
    members = json.load(f)

SJR_YEAR, SJR = load_sjr()
quart_sources = {}
if ONLY_ID and SJR and os.path.exists(quart_path):     # keep the other members' journals
    try:
        with open(quart_path) as f:
            quart_sources = json.load(f).get('sources') or {}
    except Exception:
        quart_sources = {}

updated, failed = 0, 0
works_by_member = {}
for m in members:
    if not m.get('openalex_id') or (ONLY_ID and m.get('id') != ONLY_ID):
        continue
    try:
        d = get(f"/authors/{m['openalex_id']}")
        works = dedupe_works(member_works(m['openalex_id']))
        works_by_member[m['id']] = works
        m['works_count']    = d.get('works_count', 0)
        m['cited_by_count'] = d.get('cited_by_count', 0)
        m['h_index']        = (d.get('summary_stats') or {}).get('h_index')
        m.update(type_counts(works))
        prof = research_profile(works)
        m['research_areas_auto'] = prof['research_areas']        # what OpenAlex suggests
        m['research_topics'] = prof['research_topics']
        # areas set by hand in the admin page win over the automatic ones
        m['research_areas'] = m.get('research_areas_manual') or prof['research_areas']
        if SJR:
            qc = dict.fromkeys(['Q1', 'Q2', 'Q3', 'Q4'], 0)
            for w in works:
                sid, info = journal_quartile(w, SJR)
                if info:
                    qc[info['q']] += 1
                    if sid:
                        quart_sources[sid] = info
            m['journal_quartiles'] = qc
        m['last_synced']    = datetime.now(timezone.utc).isoformat()
        updated += 1
        print(f"Synced {m['name']}: {m['works_count']} works, "
              f"{m['journal_count']} journal, {m['conference_count']} conference; "
              f"areas: {', '.join(m['research_areas']) or '-'}")
    except Exception as e:
        failed += 1
        print(f"Error syncing {m['name']}: {e}")
    time.sleep(0.3)

with open(members_path, 'w') as f:
    json.dump(members, f, indent=2)

if SJR:
    with open(quart_path, 'w') as f:
        json.dump({'sjr_year': SJR_YEAR, 'updated': datetime.now(timezone.utc).isoformat(),
                   'sources': dict(sorted(quart_sources.items()))}, f, indent=1)
    print(f'Journal quartiles: {len(quart_sources)} journals written to {quart_path}')

if ONLY_ID:
    print(f'Single-member sync ({ONLY_ID}): {updated} updated, {failed} failed')
    raise SystemExit(1 if failed else 0)

with open(collab_path, 'w') as f:
    json.dump(collaborations(members, works_by_member), f, indent=1)

meta = {
    'last_sync': datetime.now(timezone.utc).isoformat(),
    'status': 'success' if failed == 0 else 'partial',
    'updated_count': updated,
    'failed_count': failed,
}
with open(meta_path, 'w') as f:
    json.dump(meta, f, indent=2)

print(f'Sync complete: {updated} updated, {failed} failed')
