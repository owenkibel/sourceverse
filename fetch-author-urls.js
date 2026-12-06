import fs from 'fs/promises';
import path from 'path';
import { convert } from 'html-to-text';

const DEFAULT_LIMIT = 8;
const DEFAULT_MIN_WORDS = 500;
const DEFAULT_MAX_PAGES = 5;
const DEFAULT_DELAY_MS = 450;

const BUILTIN_EXCLUDED_PATH_RE =
  /\/(?:videos?|podcasts?|audio|photos?|galleries|gallery|slideshow|slideshows|tags?|topics?|category|categories|author|authors|staff|contributors?|page|search|subscribe|subscriptions?|login|signin|sign-in|account|newsletters?|cartoons?|comics?|events?|about|contact|privacy|terms|store|shop)\b/i;

const BUILTIN_EXCLUDED_TITLE_RE =
  /^\s*(?:watch|listen|podcast|video|live updates?|photos?|gallery|nr webathon|support national review|support nr|donate to|sign up for)\s*[:\-–—]/i;

const MEDIA_POST_TITLE_RE =
  /^\s*(?:video|image|photo|audio)\s+post\s+from\b/i;

const HARD_PAYWALL_TEXT_RE =
  /(?:this (?:article|story|post|piece) is (?:for|exclusive to) (?:paid |nrplus )?subscribers|become an nrplus member|already a(?:n)? (?:nrplus )?subscriber\?\s*(?:sign|log)\s*in|subscribe (?:now )?to (?:keep|continue) reading|create a free account to (?:keep|continue) reading|you have reached your (?:monthly )?(?:article )?limit|unlock this (?:article|story))/i;

const BOILERPLATE_PARA_RE =
  /^(?:advertisement|sponsored|read more|read next|see also|related|more from|share this|follow us|sign up for|subscribe to|get our|copyright|all rights reserved|filed under|topics?:|tags?:|comments?|leave a comment)/i;

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';

const slugify = (t) =>
  (t || 'author')
    .toString()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/^-+|-+$/g, '');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- CLI Argument Parser ---
const rawArgs = process.argv.slice(2);

let limit = DEFAULT_LIMIT;
let minWords = DEFAULT_MIN_WORDS;
let maxPages = DEFAULT_MAX_PAGES;
let maxProbes = null;
let delayMs = DEFAULT_DELAY_MS;
let customOutFile = null;
let explicitAuthorName = null;
let overwriteFile = false;
let includePaid = false;
let allowMetered = false;
let noRss = false;
let useBrowser = false;
let anyAuthor = false;
let keepQuery = false;
let includeMediaPosts = false;
let verbose = false;
const includePaths = [];
const excludePaths = [];
const positional = [];

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg.startsWith('--limit=')) {
    limit = Math.max(1, parseInt(arg.split('=')[1], 10) || DEFAULT_LIMIT);
  } else if (arg.startsWith('--min-words=')) {
    minWords = Math.max(0, parseInt(arg.split('=')[1], 10) || 0);
  } else if (arg.startsWith('--max-pages=')) {
    maxPages = Math.max(1, parseInt(arg.split('=')[1], 10) || DEFAULT_MAX_PAGES);
  } else if (arg.startsWith('--max-probes=')) {
    maxProbes = Math.max(1, parseInt(arg.split('=')[1], 10) || 30);
  } else if (arg.startsWith('--delay=')) {
    delayMs = Math.max(0, parseInt(arg.split('=')[1], 10) || DEFAULT_DELAY_MS);
  } else if (arg.startsWith('--out=')) {
    customOutFile = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--author=')) {
    explicitAuthorName = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--include-path=')) {
    arg
      .split('=')
      .slice(1)
      .join('=')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .forEach((s) => includePaths.push(s));
  } else if (arg.startsWith('--exclude-path=')) {
    arg
      .split('=')
      .slice(1)
      .join('=')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .forEach((s) => excludePaths.push(s));
  } else if (arg === '--overwrite' || arg === '--replace') {
    overwriteFile = true;
  } else if (arg === '--include-paid' || arg === '--include-gated') {
    includePaid = true;
  } else if (arg === '--allow-metered') {
    allowMetered = true;
  } else if (arg === '--no-rss') {
    noRss = true;
  } else if (arg === '--browser' || arg === '--playwright') {
    useBrowser = true;
  } else if (arg === '--any-author') {
    anyAuthor = true;
  } else if (arg === '--keep-query') {
    keepQuery = true;
  } else if (arg === '--include-media' || arg === '--include-media-posts') {
    includeMediaPosts = true;
  } else if (arg === '--verbose' || arg === '-v') {
    verbose = true;
  } else if (!arg.startsWith('-')) {
    positional.push(arg);
  }
}

const effectiveMaxProbes = maxProbes || Math.max(limit * 5, 32);

// --- URL & Text Utilities ---

function normalizeInputUrl(input) {
  let clean = String(input || '').trim();
  if (!clean) return null;
  if (!/^https?:\/\//i.test(clean)) clean = `https://${clean}`;
  try {
    const parsed = new URL(clean);
    const base = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    return keepQuery && parsed.search ? `${base}${parsed.search}` : base;
  } catch {
    return null;
  }
}

function isFeedUrlPath(urlStr) {
  try {
    const parsed = new URL(urlStr);
    return /\/feed\/?$|(?:\.rss|\.xml)$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function cleanCanonicalUrl(rawUrl, baseOrigin = null) {
  if (!rawUrl) return '';
  try {
    const parsed = baseOrigin ? new URL(rawUrl.trim(), baseOrigin) : new URL(rawUrl.trim());
    if (!/^https?:$/i.test(parsed.protocol)) return '';
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return String(rawUrl).split('#')[0].split('?')[0].replace(/\/+$/, '');
  }
}

function sameSiteHost(hostA, hostB) {
  const norm = (h) => String(h || '').toLowerCase().replace(/^www\./, '');
  return norm(hostA) === norm(hostB);
}

function inferAuthorFromUrl(urlStr) {
  try {
    const parts = new URL(urlStr).pathname.split('/').filter(Boolean);
    const authorIdx = parts.findIndex((p) => /^(?:author|authors|writer|writers|columnist|staff|people|profile)$/i.test(p));
    const slug =
      authorIdx !== -1 && parts[authorIdx + 1]
        ? parts[authorIdx + 1]
        : parts[parts.length - 1] || 'author';
    return slug
      .replace(/[-_]+/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .trim();
  } catch {
    return 'Author';
  }
}

function extractAuthorSlugFromUrl(urlStr) {
  try {
    const parts = new URL(urlStr).pathname.split('/').filter(Boolean);
    const authorIdx = parts.findIndex((p) => /^(?:author|authors|writer|writers|columnist|staff|people|profile)$/i.test(p));
    const raw =
      authorIdx !== -1 && parts[authorIdx + 1]
        ? parts[authorIdx + 1]
        : parts[parts.length - 1] || '';
    return slugify(raw);
  } catch {
    return '';
  }
}

function normalizePersonName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^by\s+/i, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesTargetAuthor(candidateNames = [], candidateUrls = [], targetAuthor = '', authorUrlSlug = '') {
  if (anyAuthor) return true;
  const targetNorm = normalizePersonName(targetAuthor);
  const targetSlug = slugify(targetAuthor || authorUrlSlug);
  const targetTokens = targetNorm.split(' ').filter((t) => t.length > 1);

  if (!targetNorm && !targetSlug) return true;

  // Check author URLs (e.g. JSON-LD Person.url or @id ending in /author/noah-rothman)
  if (targetSlug) {
    for (const u of candidateUrls || []) {
      const clean = String(u || '').toLowerCase();
      if (
        clean.includes(`/author/${targetSlug}`) ||
        clean.includes(`/authors/${targetSlug}`) ||
        clean.includes(`/writer/${targetSlug}`) ||
        clean.includes(`/staff/${targetSlug}`) ||
        clean.endsWith(`/${targetSlug}`) ||
        clean.endsWith(`/${targetSlug}/`)
      ) {
        return true;
      }
    }
  }

  for (const rawName of candidateNames || []) {
    const candNorm = normalizePersonName(rawName);
    if (!candNorm) continue;

    if (targetNorm && (candNorm === targetNorm || candNorm.includes(targetNorm))) {
      return true;
    }

    // Allow middle names/initials (e.g. "Noah C. Rothman" matches "Noah Rothman")
    // while strictly rejecting unrelated authors
    if (targetTokens.length >= 2) {
      const candTokens = candNorm.split(' ').filter(Boolean);
      const first = targetTokens[0];
      const last = targetTokens[targetTokens.length - 1];
      if (candTokens.includes(first) && candTokens.includes(last)) {
        return true;
      }
    }
  }

  return false;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractXmlTag(block, tagName) {
  const regex = new RegExp(
    `<${tagName}(?:\\s[^>]*)?>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tagName}>`,
    'i'
  );
  const m = block.match(regex);
  if (!m) return '';
  return (m[1] !== undefined ? m[1] : m[2] || '').trim();
}

function normalizeIsoDate(rawDate) {
  if (!rawDate) return '';
  const d = new Date(rawDate);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  const m = String(rawDate).match(/\b(\d{4}-\d{2}-\d{2})\b/);
  return m ? m[1] : '';
}

function passesUrlAndTitleHygiene(urlStr, title = '', authorPageUrl = '') {
  if (!urlStr) return { ok: false, reason: 'empty-url' };

  const cleanUrl = cleanCanonicalUrl(urlStr);
  if (!cleanUrl) return { ok: false, reason: 'invalid-url' };
  if (authorPageUrl && cleanUrl.toLowerCase() === cleanCanonicalUrl(authorPageUrl).toLowerCase()) {
    return { ok: false, reason: 'author-index-self' };
  }

  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return { ok: false, reason: 'invalid-url' };
  }

  const pathname = parsed.pathname.toLowerCase();
  if (!pathname || pathname === '/' || pathname.split('/').filter(Boolean).length < 1) {
    return { ok: false, reason: 'root-path' };
  }
  if (/\.(?:jpg|jpeg|png|gif|webp|svg|pdf|mp3|mp4|xml|json|css|js)$/i.test(pathname)) {
    return { ok: false, reason: 'asset-url' };
  }

  // Explicit --include-path overrides built-in heuristics if matched, otherwise enforces match
  if (includePaths.length > 0 && !includePaths.some((p) => pathname.includes(p))) {
    return { ok: false, reason: 'include-path-mismatch' };
  }
  if (excludePaths.length > 0 && excludePaths.some((p) => pathname.includes(p))) {
    return { ok: false, reason: 'exclude-path' };
  }
  if (BUILTIN_EXCLUDED_PATH_RE.test(pathname)) {
    return { ok: false, reason: 'non-article-path' };
  }
  if (title && BUILTIN_EXCLUDED_TITLE_RE.test(title)) {
    return { ok: false, reason: 'non-article-title' };
  }
  if (!includeMediaPosts && title && MEDIA_POST_TITLE_RE.test(title)) {
    return { ok: false, reason: 'media-post-title' };
  }

  return { ok: true, reason: '' };
}

// --- Lazy Playwright Firefox Session (only started if --browser or plain fetch is blocked) ---

let sharedBrowser = null;
let sharedContext = null;

async function ensureBrowserContext() {
  if (sharedContext) return sharedContext;
  const { firefox } = await import('playwright');
  sharedBrowser = await firefox.launch({ headless: true });
  sharedContext = await sharedBrowser.newContext({
    userAgent: USER_AGENT,
    locale: 'en-US'
  });
  return sharedContext;
}

async function closeSharedBrowser() {
  try {
    if (sharedContext) await sharedContext.close();
  } catch (_) {}
  try {
    if (sharedBrowser) await sharedBrowser.close();
  } catch (_) {}
  sharedContext = null;
  sharedBrowser = null;
}

async function fetchHtml(url, { accept = 'text/html,application/xhtml+xml,*/*;q=0.8', allowBrowserFallback = true } = {}) {
  if (!useBrowser) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': accept,
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache'
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(15000)
      });

      if (res.ok) {
        const text = await res.text();
        return { ok: true, status: res.status, text, finalUrl: res.url || url, via: 'fetch' };
      }

      if (!allowBrowserFallback || ![401, 403, 429, 503].includes(res.status)) {
        return { ok: false, status: res.status, text: '', finalUrl: res.url || url, via: 'fetch' };
      }
    } catch (err) {
      if (!allowBrowserFallback) {
        return { ok: false, status: 0, text: '', finalUrl: url, via: 'fetch', error: err.message };
      }
    }
  }

  // Headless Firefox fallback (or primary when --browser is passed)
  try {
    const context = await ensureBrowserContext();
    const page = await context.newPage();
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(1200);
      const html = await page.content();
      const status = resp ? resp.status() : 200;
      return { ok: status >= 200 && status < 400, status, text: html, finalUrl: page.url() || url, via: 'playwright' };
    } finally {
      await page.close();
    }
  } catch (err) {
    return { ok: false, status: 0, text: '', finalUrl: url, via: 'playwright', error: err.message };
  }
}

// --- Stage 1A: RSS / Atom Discovery ---

function parseFeedXml(xml, baseOrigin, discoveryTag = 'rss') {
  const candidates = [];
  if (!xml) return candidates;

  // RSS 2.0 <item>
  const rssItems = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);
  for (const block of rssItems) {
    const title = decodeHtmlEntities(extractXmlTag(block, 'title'));
    const rawLink = decodeHtmlEntities(extractXmlTag(block, 'link')) || decodeHtmlEntities(extractXmlTag(block, 'guid'));
    const url = cleanCanonicalUrl(rawLink, baseOrigin);
    if (!url) continue;

    const pubDate = normalizeIsoDate(extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date'));
    const creator = decodeHtmlEntities(extractXmlTag(block, 'dc:creator') || extractXmlTag(block, 'author'));
    const hasAudioEnclosure = /<enclosure[^>]+type=["']audio\//i.test(block);
    const categories = [...block.matchAll(/<category[^>]*>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))<\/category>/gi)]
      .map((m) => decodeHtmlEntities(m[1] !== undefined ? m[1] : m[2]))
      .filter(Boolean);

    const contentHtml = extractXmlTag(block, 'content:encoded') || extractXmlTag(block, 'description');

    candidates.push({
      url,
      title,
      date: pubDate,
      authorName: creator,
      hasAudioEnclosure,
      categories,
      feedContentHtml: contentHtml,
      discoveredVia: discoveryTag
    });
  }

  if (candidates.length > 0) return candidates;

  // Atom <entry>
  const atomEntries = [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map((m) => m[1]);
  for (const block of atomEntries) {
    const title = decodeHtmlEntities(extractXmlTag(block, 'title'));
    const linkMatch =
      block.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i) ||
      block.match(/<link[^>]+href=["']([^"']+)["']/i);
    const url = cleanCanonicalUrl(linkMatch ? decodeHtmlEntities(linkMatch[1]) : '', baseOrigin);
    if (!url) continue;

    const pubDate = normalizeIsoDate(extractXmlTag(block, 'published') || extractXmlTag(block, 'updated'));
    const authorBlock = extractXmlTag(block, 'author');
    const creator = decodeHtmlEntities(extractXmlTag(authorBlock, 'name') || authorBlock);
    const contentHtml = extractXmlTag(block, 'content') || extractXmlTag(block, 'summary');

    candidates.push({
      url,
      title,
      date: pubDate,
      authorName: creator,
      hasAudioEnclosure: false,
      categories: [],
      feedContentHtml: contentHtml,
      discoveredVia: discoveryTag
    });
  }

  return candidates;
}

function findFeedLinksInHtml(html, baseOrigin) {
  const feeds = [];
  if (!html) return feeds;

  const linkTags = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  for (const tag of linkTags) {
    if (!/rel=["'][^"']*alternate[^"']*["']/i.test(tag)) continue;
    if (!/type=["']application\/(?:rss|atom)\+xml["']/i.test(tag)) continue;
    const hrefMatch = tag.match(/href=["']([^"']+)["']/i);
    if (hrefMatch && hrefMatch[1]) {
      const resolved = cleanCanonicalUrl(decodeHtmlEntities(hrefMatch[1]), baseOrigin);
      if (resolved && !/comments\/feed/i.test(resolved)) feeds.push(resolved);
    }
  }

  // Also check explicit "RSS Feed" anchor links (e.g. National Review's "Get Author's RSS Feed")
  const anchorMatches = [...html.matchAll(/<a\b[^>]+href=["']([^"']*\/feed\/?[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  for (const m of anchorMatches) {
    const href = cleanCanonicalUrl(decodeHtmlEntities(m[1]), baseOrigin);
    if (href && !/comments\/feed/i.test(href)) feeds.push(href);
  }

  return [...new Set(feeds)];
}

async function discoverCandidatesViaRss(authorUrl) {
  const parsed = new URL(authorUrl);
  const baseNoQuery = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  const isAlreadyFeed = isFeedUrlPath(authorUrl);
  const feedCandidates = isAlreadyFeed
    ? [authorUrl]
    : [`${baseNoQuery}/feed/`, `${baseNoQuery}/feed`];

  const tried = new Set();

  for (const feedUrl of feedCandidates) {
    if (tried.has(feedUrl)) continue;
    tried.add(feedUrl);

    const res = await fetchHtml(feedUrl, {
      accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      allowBrowserFallback: false
    });

    if (res.ok && /<(?:rss|feed)\b/i.test(res.text)) {
      const items = parseFeedXml(res.text, parsed.origin, 'rss');
      if (items.length > 0) {
        return { items, feedUrl: res.finalUrl || feedUrl, authorPageHtml: null };
      }
    }
  }

  // Fallback: inspect author page HTML for <link rel="alternate" type="application/rss+xml">
  const pageRes = await fetchHtml(authorUrl);
  if (pageRes.ok && pageRes.text) {
    const discoveredFeeds = findFeedLinksInHtml(pageRes.text, parsed.origin);
    for (const feedUrl of discoveredFeeds) {
      if (tried.has(feedUrl)) continue;
      tried.add(feedUrl);
      const res = await fetchHtml(feedUrl, {
        accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
        allowBrowserFallback: false
      });
      if (res.ok && /<(?:rss|feed)\b/i.test(res.text)) {
        const items = parseFeedXml(res.text, parsed.origin, 'rss');
        if (items.length > 0) {
          return { items, feedUrl: res.finalUrl || feedUrl, authorPageHtml: pageRes.text };
        }
      }
    }
    return { items: [], feedUrl: null, authorPageHtml: pageRes.text };
  }

  return { items: [], feedUrl: null, authorPageHtml: null };
}

// --- Stage 1B: Author Page HTML & Pagination Discovery ---

function extractAuthorNameFromHtml(html) {
  if (!html) return '';
  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match) {
    const clean = decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, ' '));
    if (clean && clean.length >= 3 && clean.length <= 60) {
      return clean.replace(/\s*\|\s*.*$/, '').trim();
    }
  }
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    const clean = decodeHtmlEntities(titleMatch[1]).split(/\s*[|\-–—]\s*/)[0].trim();
    if (clean && clean.length >= 3 && clean.length <= 60) return clean;
  }
  return '';
}

function extractArticleLinksFromAuthorHtml(html, authorUrl, pageNum = 1) {
  if (!html) return [];
  const parsedAuthor = new URL(authorUrl);

  // Restrict to <main> if substantial so header/footer navigation links are ignored
  let scopeHtml = html;
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch && mainMatch[1].length > 800) {
    scopeHtml = mainMatch[1];
  } else {
    scopeHtml = html
      .replace(/<(?:nav|header|footer|aside|script|style)[^>]*>[\s\S]*?<\/(?:nav|header|footer|aside|script|style)>/gi, '');
  }

  const found = [];
  const seen = new Set();

  // Prefer heading links (<h2|h3|h4><a href=...>) first as they are almost always article cards
  const headingAnchorRe = /<h[2-4]\b[^>]*>[\s\S]*?<a\b[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h[2-4]>/gi;
  const genericAnchorRe = /<a\b[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  const collectMatches = (regex, minTitleLen) => {
    for (const m of scopeHtml.matchAll(regex)) {
      const resolved = cleanCanonicalUrl(decodeHtmlEntities(m[1]), parsedAuthor.origin);
      if (!resolved || seen.has(resolved)) continue;

      let u;
      try {
        u = new URL(resolved);
      } catch {
        continue;
      }
      if (!sameSiteHost(u.hostname, parsedAuthor.hostname)) continue;

      const anchorText = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '));
      if (anchorText.length < minTitleLen) continue;

      const hygiene = passesUrlAndTitleHygiene(resolved, anchorText, authorUrl);
      if (!hygiene.ok) continue;

      seen.add(resolved);
      found.push({
        url: resolved,
        title: anchorText,
        date: '',
        authorName: '',
        hasAudioEnclosure: false,
        categories: [],
        feedContentHtml: '',
        discoveredVia: `html-p${pageNum}`
      });
    }
  };

  collectMatches(headingAnchorRe, 12);
  if (found.length < 5) {
    collectMatches(genericAnchorRe, 24);
  }

  return found;
}

async function discoverCandidatesViaHtmlPages(authorUrl, cachedPage1Html = null) {
  const all = [];
  const seen = new Set();
  const parsedAuthor = new URL(authorUrl);
  const baseNoQuery = `${parsedAuthor.origin}${parsedAuthor.pathname}`.replace(/\/+$/, '');

  for (let p = 1; p <= maxPages; p++) {
    const pageUrl = p === 1 ? authorUrl : `${baseNoQuery}/page/${p}/`;
    let html = p === 1 ? cachedPage1Html : null;

    if (!html) {
      if (p > 1) await sleep(delayMs);
      const res = await fetchHtml(pageUrl);
      if (!res.ok || !res.text) break;
      html = res.text;
    }

    const links = extractArticleLinksFromAuthorHtml(html, authorUrl, p);
    let addedOnPage = 0;
    for (const item of links) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      all.push(item);
      addedOnPage++;
    }

    if (addedOnPage === 0) break;
  }

  return all;
}

// --- Stage 2: Per-Article Free & Length Verification ---

function flattenJsonLdNodes(parsed) {
  const nodes = [];
  const visit = (item) => {
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    nodes.push(item);
    if (Array.isArray(item['@graph'])) {
      item['@graph'].forEach(visit);
    }
  };
  visit(parsed);
  return nodes;
}

function isFalseBooleanLike(val) {
  return val === false || String(val).toLowerCase().trim() === 'false';
}

function extractFallbackHtmlAuthors(html) {
  const names = [];
  const urls = [];
  if (!html) return { names, urls };

  const metaPatterns = [
    /<meta\b[^>]+(?:name|property)=["'](?:author|parsely-author|dc\.creator|dcterms\.creator|sailthru\.author)["'][^>]+content=["']([^"']+)["']/gi,
    /<meta\b[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["'](?:author|parsely-author|dc\.creator|dcterms\.creator|sailthru\.author)["']/gi
  ];

  for (const re of metaPatterns) {
    for (const m of html.matchAll(re)) {
      const val = decodeHtmlEntities(m[1]);
      if (val && !/^https?:\/\//i.test(val)) {
        val
          .split(/\s*(?:,|&|\band\b)\s*/i)
          .map((s) => s.trim())
          .filter((s) => s.length >= 3 && s.length <= 80)
          .forEach((s) => names.push(s));
      }
    }
  }

  // <meta property="article:author" content="..."> (may be a name or profile URL)
  const artAuthorPatterns = [
    /<meta\b[^>]+property=["']article:author["'][^>]+content=["']([^"']+)["']/gi,
    /<meta\b[^>]+content=["']([^"']+)["'][^>]+property=["']article:author["']/gi
  ];
  for (const re of artAuthorPatterns) {
    for (const m of html.matchAll(re)) {
      const val = decodeHtmlEntities(m[1]);
      if (!val) continue;
      if (/^https?:\/\//i.test(val)) urls.push(val);
      else if (val.length >= 3 && val.length <= 80) names.push(val);
    }
  }

  // <a rel="author" href="...">Name</a>
  const relAuthorRe = /<a\b[^>]+rel=["'][^"']*\bauthor\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(relAuthorRe)) {
    const tag = m[0];
    const hrefMatch = tag.match(/href=["']([^"']+)["']/i);
    if (hrefMatch && hrefMatch[1]) urls.push(decodeHtmlEntities(hrefMatch[1]));
    const text = decodeHtmlEntities(m[1].replace(/<[^>]+>/g, ' '));
    if (text && text.length >= 3 && text.length <= 80) names.push(text);
  }

  return {
    names: [...new Set(names)],
    urls: [...new Set(urls)]
  };
}

function parseArticleJsonLd(html) {
  const meta = {
    headline: '',
    datePublished: '',
    authorName: '',
    authorNames: [],
    authorUrls: [],
    wordCount: 0,
    isAccessibleForFree: null
  };

  if (!html) return meta;
  const blocks = [...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];

  const allNodes = [];
  const nodesById = new Map();

  for (const m of blocks) {
    const rawJson = m[1].trim();
    if (!rawJson) continue;
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      continue;
    }

    for (const node of flattenJsonLdNodes(parsed)) {
      allNodes.push(node);
      if (typeof node['@id'] === 'string' && node['@id'].trim()) {
        nodesById.set(node['@id'].trim(), node);
      }
    }
  }

  const resolvedNames = [];
  const resolvedUrls = [];

  for (const node of allNodes) {
    const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
    const isArticleNode = types.some((t) =>
      /(?:NewsArticle|Article|BlogPosting|OpinionNewsArticle|ReportageNewsArticle|AnalysisNewsArticle)/i.test(
        String(t || '')
      )
    );
    if (!isArticleNode) continue;

    if (!meta.headline && node.headline) {
      meta.headline = decodeHtmlEntities(node.headline);
    }
    if (!meta.datePublished && node.datePublished) {
      meta.datePublished = normalizeIsoDate(node.datePublished);
    }
    if (!meta.wordCount && node.wordCount) {
      meta.wordCount = Number(node.wordCount) || 0;
    }

    const rawAuthorField = node.author || node.creator;
    if (rawAuthorField) {
      const authors = Array.isArray(rawAuthorField) ? rawAuthorField : [rawAuthorField];
      for (const a of authors) {
        if (!a) continue;
        if (typeof a === 'string') {
          const clean = decodeHtmlEntities(a);
          if (clean) resolvedNames.push(clean);
          continue;
        }
        const resolved =
          !a.name && typeof a['@id'] === 'string' && nodesById.has(a['@id'].trim())
            ? nodesById.get(a['@id'].trim())
            : a;

        const name = decodeHtmlEntities(resolved?.name || a?.name || '');
        if (name) resolvedNames.push(name);

        const urlVal = resolved?.url || a?.url || resolved?.['@id'] || a?.['@id'] || '';
        if (typeof urlVal === 'string' && urlVal.trim()) {
          resolvedUrls.push(urlVal.trim());
        }
      }
    }

    if ('isAccessibleForFree' in node) {
      meta.isAccessibleForFree = !isFalseBooleanLike(node.isAccessibleForFree);
    }

    // Check Schema.org paywalled section markup (hasPart.isAccessibleForFree: false)
    const parts = Array.isArray(node.hasPart) ? node.hasPart : node.hasPart ? [node.hasPart] : [];
    for (const part of parts) {
      if (part && typeof part === 'object' && 'isAccessibleForFree' in part && isFalseBooleanLike(part.isAccessibleForFree)) {
        meta.isAccessibleForFree = false;
      }
    }
  }

  meta.authorNames = [...new Set(resolvedNames)];
  meta.authorUrls = [...new Set(resolvedUrls)];

  // Fallback to HTML meta / rel="author" only if JSON-LD did not yield author names
  if (meta.authorNames.length === 0) {
    const htmlAuthors = extractFallbackHtmlAuthors(html);
    meta.authorNames = htmlAuthors.names;
    meta.authorUrls = [...new Set([...meta.authorUrls, ...htmlAuthors.urls])];
  }

  meta.authorName = meta.authorNames.join(', ');
  return meta;
}

function extractReadableArticleText(html) {
  if (!html) return { text: '', wordCount: 0, charLength: 0, hasHardWallText: false };

  // Prefer semantic <article> or <main> container
  let scope = html;
  const articleMatch = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (articleMatch && articleMatch[1].length > 400) {
    scope = articleMatch[1];
  } else {
    const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    if (mainMatch && mainMatch[1].length > 400) {
      scope = mainMatch[1];
    }
  }

  // Strip non-body chrome, scripts, styles, navs, related sidebars, and forms
  const stripped = scope
    .replace(/<(?:script|style|noscript|svg|nav|header|footer|aside|form|iframe|button)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg|nav|header|footer|aside|form|iframe|button)>/gi, ' ')
    .replace(/<div\b[^>]*(?:class|id)=["'][^"']*(?:related|recirc|newsletter|promo|sidebar|comments?|social|share|author-bio|bio-box|ad-unit|advertisement|most-popular|trending)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, ' ');

  const hasHardWallText = HARD_PAYWALL_TEXT_RE.test(
    convert(stripped, { wordwrap: false }).slice(0, 6000)
  );

  // Extract paragraph and blockquote text blocks cleanly
  const paraBlocks = [...stripped.matchAll(/<(?:p|blockquote)\b[^>]*>([\s\S]*?)<\/(?:p|blockquote)>/gi)]
    .map((m) => decodeHtmlEntities(m[1].replace(/<[^>]+>/g, ' ')))
    .filter((t) => {
      if (t.length < 30) return false;
      if (BOILERPLATE_PARA_RE.test(t)) return false;
      return true;
    });

  let cleanText = paraBlocks.join('\n\n').trim();

  // Fallback to html-to-text if site uses <div> blocks instead of <p>
  if (cleanText.length < 250) {
    cleanText = convert(stripped, {
      wordwrap: false,
      selectors: [
        { selector: 'a', options: { ignoreHref: true } },
        { selector: 'img', format: 'skip' }
      ]
    })
      .replace(/\s+/g, ' ')
      .trim();
  }

  const words = cleanText ? cleanText.split(/\s+/).filter(Boolean).length : 0;
  return {
    text: cleanText,
    wordCount: words,
    charLength: cleanText.length,
    hasHardWallText
  };
}

async function verifyCandidateArticle(cand, targetAuthor = '', authorUrlSlug = '') {
  const res = await fetchHtml(cand.url, { allowBrowserFallback: true });
  if (!res.ok || !res.text) {
    return { ok: false, reason: `http-${res.status || 'err'}`, title: cand.title || '' };
  }

  const jsonLd = parseArticleJsonLd(res.text);
  const body = extractReadableArticleText(res.text);

  const title = jsonLd.headline || cand.title || 'Untitled';
  const date = jsonLd.datePublished || cand.date || new Date().toISOString().slice(0, 10);
  const authorName = jsonLd.authorName || cand.authorName || '';

  // Re-check title hygiene once canonical JSON-LD headline is known
  if (BUILTIN_EXCLUDED_TITLE_RE.test(title)) {
    return { ok: false, reason: 'non-article-title', title };
  }
  if (!includeMediaPosts && MEDIA_POST_TITLE_RE.test(title)) {
    return { ok: false, reason: 'media-post-title', title };
  }

  // Strict author-byline verification: reject sidebar/recirculation links authored by other writers
  if (!anyAuthor && (targetAuthor || authorUrlSlug)) {
    const pageAuthorNames = jsonLd.authorNames.length > 0
      ? jsonLd.authorNames
      : (cand.authorName ? [cand.authorName] : []);
    const pageAuthorUrls = jsonLd.authorUrls || [];

    if (
      (pageAuthorNames.length > 0 || pageAuthorUrls.length > 0) &&
      !matchesTargetAuthor(pageAuthorNames, pageAuthorUrls, targetAuthor, authorUrlSlug)
    ) {
      const foundLabel = pageAuthorNames.join(', ') || pageAuthorUrls[0] || 'unknown';
      return { ok: false, reason: `wrong-author(${foundLabel})`, title };
    }
  }

  const jsonLdPaywalled = jsonLd.isAccessibleForFree === false;
  const truncatedVsJsonLd =
    jsonLd.wordCount > 400 && body.wordCount < Math.round(jsonLd.wordCount * 0.45);
  const hardWallShort = body.hasHardWallText && body.wordCount < Math.max(minWords, 450);

  let accessLabel = 'public';
  if (jsonLdPaywalled) {
    accessLabel = truncatedVsJsonLd || hardWallShort ? 'paywalled' : 'metered/paywalled';
  } else if (hardWallShort || truncatedVsJsonLd) {
    accessLabel = 'paywalled';
  }

  if (!includePaid) {
    if (hardWallShort || truncatedVsJsonLd) {
      return { ok: false, reason: 'paywalled-truncated', title };
    }
    if (jsonLdPaywalled && !(allowMetered && body.wordCount >= minWords && !body.hasHardWallText)) {
      return { ok: false, reason: 'paywalled-jsonld', title };
    }
  }

  if (minWords > 0 && body.wordCount < minWords) {
    return { ok: false, reason: `short(${body.wordCount}w)`, title };
  }

  return {
    ok: true,
    article: {
      url: cleanCanonicalUrl(res.finalUrl || cand.url),
      title,
      date,
      authorName,
      wordCount: body.wordCount,
      charLength: body.charLength,
      access: accessLabel,
      discoveredVia: cand.discoveredVia,
      fetchedVia: res.via
    }
  };
}

// --- Main Runner ---

async function main() {
  const targetInput = positional.join(' ').trim();
  if (!targetInput) {
    console.log(`Usage:
  bun fetch-author-urls.js https://nypost.com/author/miranda-devine/ --author="Miranda Devine" --min-words=600 --overwrite
  bun fetch-author-urls.js https://www.nationalreview.com/author/noah-rothman --author="Noah Rothman" --include-path=/article/ --min-words=600 --overwrite

Options:
  --author="Name"       Author display name & output slug (default: inferred from URL/page)
  --limit=N             Max qualifying articles to collect (default: ${DEFAULT_LIMIT})
  --min-words=N         Minimum extracted body word count (default: ${DEFAULT_MIN_WORDS})
  --max-pages=N         Max HTML archive pages (/page/2/...) to scan if RSS is short/absent (default: ${DEFAULT_MAX_PAGES})
  --max-probes=N        Max candidate articles to fetch/verify (default: max(limit*5, 32))
  --include-path=a,b    Only keep URLs whose path contains one of these substrings (e.g. /article/)
  --exclude-path=a,b    Skip URLs whose path contains any of these substrings (e.g. /corner/)
  --allow-metered       Keep articles marked isAccessibleForFree:false if full anonymous body >= min-words
  --include-paid        Include paywalled articles (still applies --min-words unless --min-words=0)
  --no-rss              Skip per-author RSS discovery and scrape HTML author pages directly
  --browser             Use headless Firefox (Playwright) for discovery and article probing
  --delay=N             Polite delay in ms between article probes (default: ${DEFAULT_DELAY_MS})
  --any-author          Disable strict JSON-LD/byline author verification
  --keep-query          Preserve query parameters on the input URL (e.g. /feed?limit=500)
  --include-media       Keep archive media posts titled "Video/Image/Photo/Audio post from ..."
  --verbose, -v         Log every skipped URL with its exact skip reason
  --out=FILE            Custom output file (default: <author-slug>-urls.txt)
  --overwrite           Replace the output file instead of appending`);
    process.exit(1);
  }

  const authorUrl = normalizeInputUrl(targetInput);
  if (!authorUrl) {
    console.error(`❌ Invalid author URL: ${targetInput}`);
    process.exit(1);
  }

  console.log(`\n📡 Discovering recent articles from: ${authorUrl}`);
  if (includePaths.length > 0) console.log(`   🎯 Path include filter : ${includePaths.join(', ')}`);
  if (excludePaths.length > 0) console.log(`   🚫 Path exclude filter : ${excludePaths.join(', ')}`);

  let discovered = [];
  let cachedPage1Html = null;
  let discoverySummary = '';

  // Stage 1A: Try per-author RSS / Atom feed first
  if (!noRss) {
    const rssRes = await discoverCandidatesViaRss(authorUrl);
    cachedPage1Html = rssRes.authorPageHtml;
    if (rssRes.items.length > 0) {
      discovered = rssRes.items;
      discoverySummary = `RSS (${rssRes.feedUrl})`;
      console.log(`   ✅ Found ${discovered.length} candidate(s) via RSS: ${rssRes.feedUrl}`);
    } else {
      console.log(`   ℹ️  No per-author RSS feed found; switching to HTML archive discovery...`);
    }
  }

  // Stage 1B: Pull HTML author pages now if RSS returned nothing (or later if RSS runs short)
  let htmlPagesScanned = false;
  if (discovered.length === 0) {
    discovered = await discoverCandidatesViaHtmlPages(authorUrl, cachedPage1Html);
    htmlPagesScanned = true;
    discoverySummary = `HTML archive (${authorUrl})`;
    console.log(`   ✅ Found ${discovered.length} candidate(s) via HTML pagination.`);
  }

  const authorUrlSlug = extractAuthorSlugFromUrl(authorUrl);
  const resolvedAuthor =
    explicitAuthorName ||
    discovered.find((d) => d.authorName)?.authorName ||
    extractAuthorNameFromHtml(cachedPage1Html) ||
    inferAuthorFromUrl(authorUrl);

  const bylineTarget = explicitAuthorName || resolvedAuthor;
  if (!anyAuthor && bylineTarget) {
    console.log(`   🪪 Byline verification : "${bylineTarget}" (use --any-author to disable)`);
  }

  const fileSlug = slugify(resolvedAuthor);
  const outputFilePath = path.resolve(
    process.cwd(),
    customOutFile || `${fileSlug}-urls.txt`
  );

  let existingContent = '';
  const existingUrls = new Set();
  if (!overwriteFile) {
    try {
      existingContent = await fs.readFile(outputFilePath, 'utf8');
      existingContent
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
        .forEach((u) => existingUrls.add(cleanCanonicalUrl(u)));
    } catch (_) {}
  }

  const collected = [];
  const seenCandidateUrls = new Set();
  const skipStats = {};
  let probedCount = 0;

  const bumpSkip = (reason, url = '', title = '') => {
    let key = reason;
    if (reason.startsWith('short(')) key = 'too-short';
    else if (reason.startsWith('wrong-author(')) key = 'wrong-author';
    skipStats[key] = (skipStats[key] || 0) + 1;

    if (verbose) {
      const label = title ? `${title} | ${url}` : url;
      console.log(`   [skip] ${reason} | ${label}`);
    }
  };

  async function processQueue(queue) {
    for (const cand of queue) {
      if (collected.length >= limit || probedCount >= effectiveMaxProbes) break;

      const cleanUrl = cleanCanonicalUrl(cand.url);
      if (!cleanUrl || seenCandidateUrls.has(cleanUrl)) continue;
      seenCandidateUrls.add(cleanUrl);

      if (cand.hasAudioEnclosure) {
        bumpSkip('audio-enclosure', cleanUrl, cand.title);
        continue;
      }

      // Fast pre-probe byline check when RSS/Atom already supplies dc:creator
      if (
        !anyAuthor &&
        cand.authorName &&
        !matchesTargetAuthor([cand.authorName], [], bylineTarget, authorUrlSlug)
      ) {
        bumpSkip(`wrong-author(${cand.authorName})`, cleanUrl, cand.title);
        continue;
      }

      const hygiene = passesUrlAndTitleHygiene(cleanUrl, cand.title, authorUrl);
      if (!hygiene.ok) {
        bumpSkip(hygiene.reason, cleanUrl, cand.title);
        continue;
      }

      if (probedCount > 0 && delayMs > 0) {
        await sleep(delayMs);
      }
      probedCount++;

      const result = await verifyCandidateArticle(cand, bylineTarget, authorUrlSlug);
      if (!result.ok) {
        bumpSkip(result.reason, cleanUrl, result.title || cand.title);
        continue;
      }

      collected.push(result.article);
      console.log(
        `   [${collected.length}/${limit}] ✓ ${result.article.title} (${result.article.wordCount}w, ${result.article.access}, ${result.article.discoveredVia})`
      );
    }
  }

  console.log(`\n🔍 Probing candidates for free full-text articles (min-words: ${minWords}, max-probes: ${effectiveMaxProbes})...`);
  await processQueue(discovered);

  // If RSS feed ran out before filling --limit, automatically paginate the author's HTML archive
  // (skip HTML /page/2/ pagination when the input itself is a direct RSS/Atom feed URL)
  if (collected.length < limit && !htmlPagesScanned && !isFeedUrlPath(authorUrl) && probedCount < effectiveMaxProbes) {
    console.log(
      `\n📄 RSS yielded ${collected.length}/${limit} qualifying article(s); scanning HTML author pages (up to ${maxPages}) for more...`
    );
    const htmlCands = await discoverCandidatesViaHtmlPages(authorUrl, cachedPage1Html);
    discoverySummary = discoverySummary ? `${discoverySummary} + HTML pagination` : `HTML archive (${authorUrl})`;
    await processQueue(htmlCands);
  }

  await closeSharedBrowser();

  const skipSummary = Object.entries(skipStats)
    .map(([k, v]) => `${v} ${k}`)
    .join(', ');
  if (skipSummary) {
    console.log(`\nℹ️  Skipped candidates: ${skipSummary}`);
  }

  if (collected.length === 0) {
    console.log(
      `⚠️  No qualifying articles found for ${resolvedAuthor}. Try lowering --min-words, adding --allow-metered, or adding --browser.`
    );
    process.exit(0);
  }

  const newArticles = collected.filter((a) => !existingUrls.has(a.url));
  if (newArticles.length === 0) {
    console.log(
      `ℹ️  Found ${collected.length} qualifying article(s), but all are already in ${path.basename(outputFilePath)} (use --overwrite to replace).`
    );
    process.exit(0);
  }

  const linesToWrite = [];
  if (!existingContent || overwriteFile) {
    linesToWrite.push(
      `# Author Training URLs for ${resolvedAuthor} (${new Date().toISOString().slice(0, 10)})`,
      `# Source: ${authorUrl} via ${discoverySummary} (min-words: ${minWords}, public-only: ${!includePaid})`,
      `# Delete or '#' comment out any unsuitable URL lines before running grow-verse-profile.js`,
      ``
    );
  } else {
    linesToWrite.push(
      ``,
      `# Appended author slice (${new Date().toISOString().slice(0, 10)})`
    );
  }

  console.log(`\n🔎 Retrieved ${newArticles.length} qualifying column(s) for ${resolvedAuthor}:\n`);
  newArticles.forEach((a, idx) => {
    const metrics = [`${a.wordCount}w`, `${a.charLength} chars`, a.access, a.discoveredVia].join(', ');
    console.log(`  ${idx + 1}. [${a.date}] ${a.title} (${metrics})\n     ${a.url}`);
    linesToWrite.push(`# [${a.date}] ${a.title} (${metrics})`);
    linesToWrite.push(a.url);
  });

  const payload = linesToWrite.join('\n') + '\n';
  if (overwriteFile) {
    await fs.writeFile(outputFilePath, payload, 'utf8');
  } else {
    await fs.appendFile(outputFilePath, payload, 'utf8');
  }

  console.log(`\n======================================================================`);
  console.log(`✅ ${overwriteFile ? 'Wrote' : 'Appended'} ${newArticles.length} canonical URL(s) to: ${outputFilePath}`);
  console.log(`👉 Train profile with:`);
  console.log(`   bun grow-verse-profile.js --author="${resolvedAuthor}" --urls-file=${path.basename(outputFilePath)}`);
  console.log(`======================================================================\n`);
}

main()
  .catch(async (err) => {
    await closeSharedBrowser();
    console.error('Fatal error in fetch-author-urls:', err.message);
    process.exit(1);
  });
