#!/usr/bin/env python3
"""Daily GRE article curator for LexisDaily.

Fetches candidate articles from Scientific American, The Economist,
The Atlantic (World), and Arts & Letters Daily, filters out podcasts/audio
and paywalled/gated pages, scopes extraction to the article body, preserves
full paragraph arrays, and writes data/articles.json for static hosting.
"""

from __future__ import annotations

import datetime as dt
import email.utils
import gzip
import hashlib
import html
import io
import json
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_FILE = ROOT_DIR / "data" / "articles.json"

REQUEST_TIMEOUT = 15
MAX_DOWNLOAD_BYTES = 3_000_000
MAX_PARAGRAPHS_PER_ARTICLE = 120
USER_AGENT = (
    "Mozilla/5.0 (compatible; LexisDailyBot/1.1; +https://github.com/)"
)

PAYWALLED_DOMAINS = {
    "wsj.com",
    "ft.com",
    "nytimes.com",
    "bloomberg.com",
    "barrons.com",
    "washingtonpost.com",
    "newyorker.com",
    "foreignaffairs.com",
    "foreignpolicy.com",
    "thetimes.co.uk",
    "telegraph.co.uk",
    "harpers.org",
    "thetls.co.uk",
}

OPEN_ESSAY_DOMAINS = {
    "aeon.co",
    "psyche.co",
    "publicdomainreview.org",
    "quantamagazine.org",
    "nautil.us",
    "bostonreview.net",
    "lareviewofbooks.org",
    "theconversation.com",
    "openculture.com",
    "3quarksdaily.com",
    "plato.stanford.edu",
    "knowablemagazine.org",
    "undark.org",
    "longreads.com",
    "hedgehogreview.com",
    "literaryhub.com",
    "lithub.com",
}

AUDIO_URL_RE = re.compile(
    r"(?i)("
    r"/(podcasts?|audio|video|listen|episodes?|radio|recordings?)(/|$)|"
    r"acast\.com|megaphone\.fm|libsyn\.com|soundcloud\.com|spotify\.com/episode|"
    r"\.(mp3|m4a|aac|ogg|opus|wav|flac)(\?|$)"
    r")"
)

PODCAST_META_RE = re.compile(
    r"(?i)("
    r"\b(podcast|episode|audio edition|listen now|hosted on acast|"
    r"the intelligence|checks and balance|boss bar|babbage)\b|"
    r"\b\d+\s*min\s+listen\b"
    r")"
)

PAYWALL_PATTERNS = re.compile(
    r"(?i)("
    r"isAccessibleForFree[\"']?\s*:\s*false|"
    r"subscriber[-_\s]?only|"
    r"subscription[-_\s]?required|"
    r"subscribe\s+to\s+(continue|read|unlock)|"
    r"already\s+a\s+subscriber|"
    r"tp-modal|piano[-_]?offer|regwall|paywall[-_]?gate|metered[-_]?wall|"
    r"you\s+have\s+reached\s+your\s+(monthly\s+)?(free\s+)?article\s+limit"
    r")"
)

PROMO_PARAGRAPH_PATTERNS = re.compile(
    r"(?i)(sign up for|subscribe now|already have an account|read more:|"
    r"advertisement|newsletter|cookie policy|all rights reserved|support independent journalism)"
)

SOURCES = [
    {
        "sourceKey": "sciam",
        "source": "Scientific American",
        "feeds": [
            "https://www.scientificamerican.com/platform/syndication/rss/",
            "http://rss.sciam.com/ScientificAmerican-Global",
        ],
    },
    {
        "sourceKey": "economist",
        "source": "The Economist",
        "feeds": [
            "https://www.economist.com/latest/rss.xml",
            "https://www.economist.com/the-world-this-week/rss.xml",
        ],
    },
    {
        "sourceKey": "atlantic",
        "source": "The Atlantic — World",
        "feeds": [
            "https://www.theatlantic.com/feed/channel/world/",
            "https://www.theatlantic.com/feed/channel/international/",
            "https://www.theatlantic.com/feed/all/",
        ],
        "worldFilter": True,
    },
    {
        "sourceKey": "aldaily",
        "source": "Arts & Letters Daily",
        "feeds": [
            "https://www.aldaily.com/feed/",
        ],
        "htmlFallback": "https://www.aldaily.com/",
    },
]


class ArticleHTMLParser(HTMLParser):
    """HTML parser that scopes paragraphs to <article>/<main> when available."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.in_p = False
        self.in_ld_json = False
        self.skip_depth = 0
        self.article_depth = 0
        self.main_depth = 0
        self.has_audio_tag = False

        self.current_p: list[str] = []
        self.current_ld: list[str] = []

        self.scoped_paragraphs: list[str] = []
        self.fallback_paragraphs: list[str] = []
        self.json_lds: list[str] = []
        self.links: list[tuple[str, str]] = []

        self.in_a = False
        self.current_href = ""
        self.current_a_text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k.lower(): v for k, v in attrs}
        lower_tag = tag.lower()

        if lower_tag in {"audio", "source"}:
            src = (attr_map.get("src") or "").lower()
            mime = (attr_map.get("type") or "").lower()
            if lower_tag == "audio" or mime.startswith("audio/") or AUDIO_URL_RE.search(src):
                self.has_audio_tag = True

        if lower_tag == "article":
            self.article_depth += 1
        elif lower_tag == "main" or attr_map.get("role") == "main":
            self.main_depth += 1

        if lower_tag in {"script", "style", "noscript", "nav", "footer", "aside", "header"}:
            if lower_tag == "script" and (attr_map.get("type") or "").lower() == "application/ld+json":
                self.in_ld_json = True
                self.current_ld = []
            else:
                self.skip_depth += 1
        elif lower_tag == "p" and self.skip_depth == 0:
            self.in_p = True
            self.current_p = []
        elif lower_tag == "a" and self.skip_depth == 0:
            self.in_a = True
            self.current_href = attr_map.get("href") or ""
            self.current_a_text = []

    def handle_endtag(self, tag: str) -> None:
        lower_tag = tag.lower()

        if lower_tag in {"script", "style", "noscript", "nav", "footer", "aside", "header"}:
            if lower_tag == "script" and self.in_ld_json:
                self.in_ld_json = False
                raw = "".join(self.current_ld).strip()
                if raw:
                    self.json_lds.append(raw)
            elif self.skip_depth > 0:
                self.skip_depth -= 1
        elif lower_tag == "p" and self.in_p:
            self.in_p = False
            text = clean_whitespace("".join(self.current_p))
            if len(text.split()) >= 12 and not PROMO_PARAGRAPH_PATTERNS.search(text):
                if self.article_depth > 0 or self.main_depth > 0:
                    self.scoped_paragraphs.append(text)
                else:
                    self.fallback_paragraphs.append(text)
        elif lower_tag == "a" and self.in_a:
            self.in_a = False
            label = clean_whitespace("".join(self.current_a_text))
            if self.current_href and label:
                self.links.append((self.current_href, label))

        if lower_tag == "article" and self.article_depth > 0:
            self.article_depth -= 1
        elif lower_tag == "main" and self.main_depth > 0:
            self.main_depth -= 1

    def handle_data(self, data: str) -> None:
        if self.in_ld_json:
            self.current_ld.append(data)
        elif self.in_p and self.skip_depth == 0:
            self.current_p.append(data)
        if self.in_a and self.skip_depth == 0:
            self.current_a_text.append(data)

    @property
    def paragraphs(self) -> list[str]:
        return self.scoped_paragraphs if self.scoped_paragraphs else self.fallback_paragraphs


def clean_whitespace(text: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(text or "")).strip()


def strip_html(raw_html: str) -> str:
    text = re.sub(r"<[^>]+>", " ", raw_html or "")
    return clean_whitespace(text)


def extract_feed_paragraphs(raw_html: str) -> list[str]:
    if not raw_html:
        return []
    parser = ArticleHTMLParser()
    parser.feed(raw_html)
    paras = parser.paragraphs
    if paras:
        return paras
    fallback = strip_html(raw_html)
    return [fallback] if len(fallback.split()) >= 40 else []


def canonicalize_url(url: str) -> str:
    parsed = urllib.parse.urlsplit(url.strip())
    query = urllib.parse.parse_qsl(parsed.query, keep_blank_values=False)
    filtered_query = [
        (k, v)
        for k, v in query
        if not k.lower().startswith("utm_")
        and k.lower() not in {"ref", "source", "fbclid", "gclid", "mc_cid", "mc_eid"}
    ]
    return urllib.parse.urlunsplit(
        (
            parsed.scheme or "https",
            parsed.netloc.lower(),
            parsed.path.rstrip("/") or "/",
            urllib.parse.urlencode(filtered_query),
            "",
        )
    )


def url_id(url: str) -> str:
    return hashlib.sha1(canonicalize_url(url).encode("utf-8")).hexdigest()[:14]


def domain_of(url: str) -> str:
    host = urllib.parse.urlsplit(url).netloc.lower()
    return host[4:] if host.startswith("www.") else host


def decode_body(raw_bytes: bytes, content_encoding: str) -> bytes:
    enc = (content_encoding or "").lower()
    if "gzip" in enc:
        try:
            return gzip.GzipFile(fileobj=io.BytesIO(raw_bytes)).read()
        except OSError:
            return raw_bytes
    return raw_bytes


def fetch_url(url: str) -> tuple[str, str]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Encoding": "gzip, identity",
        },
    )
    with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as resp:
        final_url = resp.geturl()
        raw_bytes = resp.read(MAX_DOWNLOAD_BYTES)
        decoded = decode_body(raw_bytes, resp.headers.get("Content-Encoding", ""))
        charset = resp.headers.get_content_charset() or "utf-8"
        return final_url, decoded.decode(charset, errors="replace")


def parse_iso_date(raw_date: str | None) -> str:
    if not raw_date:
        return dt.datetime.now(dt.timezone.utc).isoformat()
    raw_date = raw_date.strip()
    try:
        parsed_dt = email.utils.parsedate_to_datetime(raw_date)
        if parsed_dt.tzinfo is None:
            parsed_dt = parsed_dt.replace(tzinfo=dt.timezone.utc)
        return parsed_dt.astimezone(dt.timezone.utc).isoformat()
    except (TypeError, ValueError):
        pass
    try:
        parsed_dt = dt.datetime.fromisoformat(raw_date.replace("Z", "+00:00"))
        if parsed_dt.tzinfo is None:
            parsed_dt = parsed_dt.replace(tzinfo=dt.timezone.utc)
        return parsed_dt.astimezone(dt.timezone.utc).isoformat()
    except ValueError:
        return dt.datetime.now(dt.timezone.utc).isoformat()


def is_podcast_candidate(item: dict[str, str]) -> bool:
    url = item.get("url", "")
    enc_url = item.get("enclosureUrl", "")
    enc_type = (item.get("enclosureType") or "").lower()
    categories = (item.get("categories") or "").lower()
    text = f"{item.get('title', '')} {item.get('summary', '')} {categories}"

    if AUDIO_URL_RE.search(url) or AUDIO_URL_RE.search(enc_url):
        return True
    if enc_type.startswith(("audio/", "video/")):
        return True
    if any(tok in categories for tok in ("podcast", "audio", "video")):
        return True
    return bool(PODCAST_META_RE.search(text))


def parse_feed_items(xml_text: str) -> list[dict[str, str]]:
    """Parse RSS 2.0 or Atom feed XML into uniform candidate dictionaries."""
    items: list[dict[str, str]] = []
    root = ET.fromstring(xml_text)
    tag_name = root.tag.lower()

    if tag_name.endswith("feed"):
        ns = {"atom": "http://www.w3.org/2005/Atom"}
        entries = root.findall("atom:entry", ns) or root.findall("entry")
        for entry in entries:
            title = clean_whitespace(
                entry.findtext("atom:title", default="", namespaces=ns)
                or entry.findtext("title", default="")
            )
            link_el = (
                entry.find("atom:link[@rel='alternate']", ns)
                or entry.find("atom:link", ns)
                or entry.find("link")
            )
            link = (link_el.attrib.get("href", "") if link_el is not None else "").strip()
            enc_el = entry.find("atom:link[@rel='enclosure']", ns)
            enc_url = (enc_el.attrib.get("href", "") if enc_el is not None else "").strip()
            enc_type = (enc_el.attrib.get("type", "") if enc_el is not None else "").strip()

            raw_content = (
                entry.findtext("atom:content", default="", namespaces=ns)
                or entry.findtext("atom:summary", default="", namespaces=ns)
                or entry.findtext("summary", default="")
            )
            summary = strip_html(raw_content)
            cats = [
                clean_whitespace(c.attrib.get("term") or c.text or "")
                for c in entry.findall("atom:category", ns)
            ]
            pub = (
                entry.findtext("atom:published", default="", namespaces=ns)
                or entry.findtext("atom:updated", default="", namespaces=ns)
                or entry.findtext("updated", default="")
            )
            if title and link:
                items.append(
                    {
                        "title": title,
                        "url": link,
                        "summary": summary,
                        "rawContent": raw_content,
                        "enclosureUrl": enc_url,
                        "enclosureType": enc_type,
                        "categories": " ".join(c for c in cats if c),
                        "publishedAt": parse_iso_date(pub),
                    }
                )
    else:
        channel = root.find("channel")
        rss_items = channel.findall("item") if channel is not None else root.findall(".//item")
        for item in rss_items:
            title = clean_whitespace(item.findtext("title", default=""))
            link = clean_whitespace(item.findtext("link", default=""))
            enc_el = item.find("enclosure")
            enc_url = (enc_el.attrib.get("url", "") if enc_el is not None else "").strip()
            enc_type = (enc_el.attrib.get("type", "") if enc_el is not None else "").strip()

            raw_content = (
                item.findtext("{http://purl.org/rss/1.0/modules/content/}encoded", default="")
                or item.findtext("description", default="")
            )
            summary = strip_html(item.findtext("description", default="") or raw_content)
            cats = [clean_whitespace(c.text or "") for c in item.findall("category")]
            pub = (
                item.findtext("pubDate", default="")
                or item.findtext("{http://purl.org/dc/elements/1.1/}date", default="")
            )
            if title and link:
                items.append(
                    {
                        "title": title,
                        "url": link,
                        "summary": summary,
                        "rawContent": raw_content,
                        "enclosureUrl": enc_url,
                        "enclosureType": enc_type,
                        "categories": " ".join(c for c in cats if c),
                        "publishedAt": parse_iso_date(pub),
                    }
                )

    return items


def inspect_json_ld(json_lds: list[str]) -> tuple[bool | None, bool]:
    """Return (is_accessible_for_free, is_audio_or_podcast)."""
    free_status: bool | None = None
    is_audio = False

    for block in json_lds:
        try:
            payload = json.loads(block)
        except json.JSONDecodeError:
            continue
        nodes = payload if isinstance(payload, list) else [payload]
        for node in nodes:
            if not isinstance(node, dict):
                continue
            node_type = node.get("@type", "")
            types = [node_type] if isinstance(node_type, str) else (node_type if isinstance(node_type, list) else [])
            if any(t in {"PodcastEpisode", "PodcastSeries", "AudioObject"} for t in types):
                is_audio = True
            val = node.get("isAccessibleForFree")
            if isinstance(val, bool):
                free_status = val
            elif isinstance(val, str):
                if val.lower() == "false":
                    free_status = False
                elif val.lower() == "true":
                    free_status = True

    return free_status, is_audio


def verify_free_article(
    candidate: dict[str, str],
    source_cfg: dict[str, Any],
    existing_ids: set[str],
) -> dict[str, Any] | None:
    """Fetch candidate URL, reject podcasts/paywalls, and extract full article text."""
    if is_podcast_candidate(candidate):
        return None

    url = candidate["url"]
    if domain_of(url) in PAYWALLED_DOMAINS:
        return None

    try:
        final_url, html_text = fetch_url(url)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, ValueError, OSError):
        return None

    final_canon = canonicalize_url(final_url)
    final_id = url_id(final_canon)
    if final_id in existing_ids:
        return None

    final_dom = domain_of(final_canon)
    if final_dom in PAYWALLED_DOMAINS:
        return None
    if AUDIO_URL_RE.search(final_canon):
        return None

    parser = ArticleHTMLParser()
    parser.feed(html_text)

    ld_free, ld_audio = inspect_json_ld(parser.json_lds)
    if ld_audio or parser.has_audio_tag:
        return None
    if ld_free is False:
        return None

    paragraphs = parser.paragraphs
    if len(" ".join(paragraphs).split()) < 220:
        feed_paras = extract_feed_paragraphs(candidate.get("rawContent", ""))
        if len(" ".join(feed_paras).split()) > len(" ".join(paragraphs).split()):
            paragraphs = feed_paras

    joined = " ".join(paragraphs)
    word_count = len(joined.split())

    has_paywall_signal = bool(PAYWALL_PATTERNS.search(html_text))
    if has_paywall_signal and ld_free is not True:
        if word_count < 450:
            return None
        if final_dom in {"scientificamerican.com", "economist.com", "theatlantic.com"}:
            return None

    if word_count < 220:
        return None

    length_type = "long" if word_count >= 1100 else "short"
    read_time_min = max(2, round(word_count / 220))
    access_status = (
        "free_verified"
        if (ld_free is True or final_dom in OPEN_ESSAY_DOMAINS)
        else "free_checked"
    )

    summary = candidate.get("summary") or (paragraphs[0][:240] + "..." if paragraphs else "")
    if len(summary) > 260:
        summary = summary[:257].rsplit(" ", 1)[0] + "..."

    kept_paragraphs = paragraphs[:MAX_PARAGRAPHS_PER_ARTICLE]

    return {
        "id": final_id,
        "sourceKey": source_cfg["sourceKey"],
        "source": source_cfg["source"],
        "title": candidate["title"],
        "url": final_canon,
        "publishedAt": candidate["publishedAt"],
        "lengthType": length_type,
        "wordCount": word_count,
        "readTimeMin": read_time_min,
        "accessStatus": access_status,
        "isStarter": False,
        "summary": summary,
        "paragraphs": kept_paragraphs,
        "excerptParagraphs": kept_paragraphs[:4],
        "isTruncated": len(paragraphs) > MAX_PARAGRAPHS_PER_ARTICLE,
    }


def fetch_source_candidates(source_cfg: dict[str, Any], limit: int = 16) -> list[dict[str, str]]:
    candidates: list[dict[str, str]] = []
    seen_urls: set[str] = set()

    for feed_url in source_cfg.get("feeds", []):
        try:
            _, xml_text = fetch_url(feed_url)
            items = parse_feed_items(xml_text)
        except Exception:
            continue

        for item in items:
            if is_podcast_candidate(item):
                continue
            if source_cfg.get("worldFilter"):
                lowered = item["url"].lower()
                if not any(tok in lowered for tok in ("/international/", "/world/", "/global/")):
                    continue
            canon = canonicalize_url(item["url"])
            if canon not in seen_urls:
                seen_urls.add(canon)
                candidates.append(item)
            if len(candidates) >= limit:
                break
        if candidates:
            break

    if not candidates and source_cfg.get("htmlFallback"):
        try:
            _, page_html = fetch_url(source_cfg["htmlFallback"])
            parser = ArticleHTMLParser()
            parser.feed(page_html)
            for href, label in parser.links:
                if href.startswith("http") and "aldaily.com" not in href and len(label.split()) >= 5:
                    cand = {
                        "title": label,
                        "url": href,
                        "summary": "Curated essay linked from Arts & Letters Daily.",
                        "rawContent": "",
                        "enclosureUrl": "",
                        "enclosureType": "",
                        "categories": "",
                        "publishedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
                    }
                    if is_podcast_candidate(cand):
                        continue
                    canon = canonicalize_url(href)
                    if canon not in seen_urls:
                        seen_urls.add(canon)
                        candidates.append(cand)
                if len(candidates) >= limit:
                    break
        except Exception:
            pass

    return candidates


def load_existing_articles() -> list[dict[str, Any]]:
    if not DATA_FILE.exists():
        return []
    try:
        payload = json.loads(DATA_FILE.read_text(encoding="utf-8"))
        return payload.get("articles", [])
    except Exception:
        return []


def run_update() -> int:
    existing = load_existing_articles()
    starters = [a for a in existing if a.get("isStarter")]
    archive = {a["id"]: a for a in existing if not a.get("isStarter") and a.get("id")}

    new_count = 0
    for source_cfg in SOURCES:
        candidates = fetch_source_candidates(source_cfg, limit=16)
        verified_for_source = 0
        for cand in candidates:
            cid = url_id(cand["url"])
            if cid in archive:
                continue
            existing_ids = set(archive.keys())
            verified = verify_free_article(cand, source_cfg, existing_ids)
            if verified:
                archive[verified["id"]] = verified
                verified_for_source += 1
                new_count += 1
            if verified_for_source >= 5:
                break

    live_articles = sorted(
        archive.values(),
        key=lambda a: a.get("publishedAt", ""),
        reverse=True,
    )[:140]

    combined = live_articles + starters
    output = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "mode": "live_and_starter" if live_articles else "starter_library",
        "articles": combined,
    }
    DATA_FILE.parent.mkdir(parents=True, exist_ok=True)
    DATA_FILE.write_text(json.dumps(output, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Updated {DATA_FILE}: {len(live_articles)} live articles ({new_count} new), {len(starters)} starters.")
    return 0


if __name__ == "__main__":
    raise SystemExit(run_update())
