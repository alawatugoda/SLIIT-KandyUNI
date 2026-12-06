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
  - last_synced
It also writes research/data/collaborations.json: which staff write together,
and the outside institutions and countries their co-authors come from.

The per-type counts use the same classification as the web pages
(review papers go to journal or conference by venue type).
Google Scholar fields are not touched (see scripts/sync_google_scholar.py).

Env ONLY_ID=<member id> syncs just that member (used when the admin page
adds a member or changes an OpenAlex ID); sync_meta.json and
collaborations.json are then left alone.
"""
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
            'select': 'id,display_name,type,type_crossref,primary_location,cited_by_count,authorships,primary_topic,keywords',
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

updated, failed = 0, 0
works_by_member = {}
for m in members:
    if not m.get('openalex_id') or (ONLY_ID and m.get('id') != ONLY_ID):
        continue
    try:
        d = get(f"/authors/{m['openalex_id']}")
        works = member_works(m['openalex_id'])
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
