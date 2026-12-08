#!/usr/bin/env python3
"""
Sync Google Scholar profile totals for every member that has a "scholar_id":
    google_scholar_citations, google_scholar_h_index,
    google_scholar_i10_index, google_scholar_updated   → members.json
plus scholar_meta.json (last run, SerpApi searches left).

One SerpApi search per member. Members without a scholar_id are left untouched.

Usage:
    SERPAPI_KEY=... python scripts/sync_google_scholar.py [path/to/members.json]
Optional env:
    SERPAPI_URL   override the API endpoint (used for testing)
    ONLY_ID       sync just one member id
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

MEMBERS_PATH = sys.argv[1] if len(sys.argv) > 1 else "research/data/members.json"
API_URL = os.environ.get("SERPAPI_URL", "https://serpapi.com/search.json")
API_KEY = os.environ.get("SERPAPI_KEY", "")
ONLY_ID = os.environ.get("ONLY_ID", "").strip()
META_PATH = os.path.join(os.path.dirname(MEMBERS_PATH), "scholar_meta.json")
ACCOUNT_URL = os.environ.get("SERPAPI_ACCOUNT_URL", "https://serpapi.com/account.json")
# Seconds between requests. SerpApi's free plan allows 50 searches per hour,
# so 75 s keeps a run of any size under that limit (100 members ≈ 2 hours).
DELAY = float(os.environ.get("SERPAPI_DELAY", "75"))

# SerpApi's cited_by table uses English keys with hl=en; accept the
# localised variants too, just in case.
KEY_ALIASES = {
    "citations": "citations", "citas": "citations",
    "h_index": "h_index", "indice_h": "h_index",
    "i10_index": "i10_index", "indice_i10": "i10_index",
}


def fetch_author(scholar_id):
    params = urllib.parse.urlencode({
        "engine": "google_scholar_author",
        "author_id": scholar_id,
        "hl": "en",
        "num": 1,            # only the profile totals are needed
        "api_key": API_KEY,
    })
    last_err = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(f"{API_URL}?{params}", timeout=60) as r:
                data = json.load(r)
            if data.get("error"):
                raise RuntimeError(data["error"])
            return data
        except urllib.error.HTTPError as e:
            last_err = e
            if e.code in (429, 500, 502, 503):
                time.sleep(5 * (attempt + 1))
                continue
            raise
        except urllib.error.URLError as e:
            last_err = e
            time.sleep(5 * (attempt + 1))
    raise RuntimeError(f"request failed: {last_err}")


def parse_totals(data):
    """Return {'citations': int, 'h_index': int, 'i10_index': int} (all-time)."""
    out = {}
    for row in (data.get("cited_by") or {}).get("table") or []:
        for key, vals in row.items():
            name = KEY_ALIASES.get(key)
            if not name or not isinstance(vals, dict):
                continue
            # "all" is the all-time column; fall back to the first value
            val = vals.get("all", next(iter(vals.values()), None))
            try:
                out[name] = int(str(val).replace(",", ""))
            except (TypeError, ValueError):
                pass
    return out


def searches_left():
    """SerpApi Account API (free, not counted in the quota)."""
    try:
        q = urllib.parse.urlencode({"api_key": API_KEY})
        with urllib.request.urlopen(f"{ACCOUNT_URL}?{q}", timeout=30) as r:
            a = json.load(r)
        return {
            "searches_left": a.get("total_searches_left", a.get("plan_searches_left")),
            "searches_per_month": a.get("searches_per_month"),
            "this_month_usage": a.get("this_month_usage"),
            "plan_renewal_date": a.get("plan_renewal_date"),
        }
    except Exception as e:
        print(f"Could not read SerpApi account: {e}", file=sys.stderr)
        return {}


def main():
    if not API_KEY:
        sys.exit("SERPAPI_KEY is not set")

    with open(MEMBERS_PATH, encoding="utf-8") as f:
        members = json.load(f)

    targets = [m for m in members if m.get("scholar_id") and (not ONLY_ID or m.get("id") == ONLY_ID)]
    print(f"{len(targets)} member(s) with a Google Scholar ID")

    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    updated, failed = 0, []
    for i, m in enumerate(targets, 1):
        name = m.get("name", m.get("id"))
        try:
            data = fetch_author(m["scholar_id"])
            totals = parse_totals(data)
            if not totals and data.get("author"):
                # The profile exists but has no citations yet, so Google shows
                # no "Cited by" table. Record zeros instead of failing.
                totals = {"citations": 0, "h_index": 0, "i10_index": 0}
            if "h_index" not in totals:
                raise RuntimeError("no h-index in response (check the scholar_id)")
            m["google_scholar_citations"] = totals.get("citations")
            m["google_scholar_h_index"] = totals["h_index"]
            m["google_scholar_i10_index"] = totals.get("i10_index")
            m["google_scholar_updated"] = now
            updated += 1
            print(f"[{i}/{len(targets)}] {name}: h={totals['h_index']} "
                  f"citations={totals.get('citations')} i10={totals.get('i10_index')}")
        except Exception as e:  # keep the old values for this member
            failed.append(name)
            print(f"[{i}/{len(targets)}] {name}: FAILED — {e}", file=sys.stderr)
        if i < len(targets):
            time.sleep(DELAY)

    with open(MEMBERS_PATH, "w", encoding="utf-8") as f:
        # same format as sync_openalex.py, so the two syncs don't
        # rewrite each other's lines in git
        json.dump(members, f, indent=2)

    meta = {"last_run": now, "member_id": ONLY_ID or None,
            "updated_count": updated, "failed": failed}
    if not ONLY_ID:
        meta["last_full_sync"] = now
    else:
        try:  # keep the date of the last full run
            with open(META_PATH, encoding="utf-8") as f:
                old = json.load(f)
            if old.get("last_full_sync"):
                meta["last_full_sync"] = old["last_full_sync"]
        except (FileNotFoundError, ValueError):
            pass
    meta.update(searches_left())
    with open(META_PATH, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2)

    print(f"Updated {updated}, failed {len(failed)}")
    if failed:
        print("Failed: " + ", ".join(failed), file=sys.stderr)
    # fail the run only if nothing could be updated at all
    if targets and updated == 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
