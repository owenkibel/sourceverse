#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Operational Configurations
const DEFAULT_MAX_PAGE_SIZE = 50; // Configurable upper limit target per post
const DEFAULT_FETCH_TIMEOUT_MS = 8000;
const DEFAULT_CONCURRENCY = 6;
const TIMESTAMP_FILE = 'last-bookmark-timestamp.txt';
const TARGET_DIR = path.join(process.cwd(), 'posts');

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';
const WIKI_USER_AGENT =
  'SourceverseFastDigest/4.2 (https://github.com/owenkibel/sourceverse)';

// Note: x.com / twitter.com /status/<id> URLs are routed to FxTwitter JSON API
// before PROBLEMATIC_DOMAINS is checked. Non-status X URLs (profiles, /i/trending/)
// still hit PROBLEMATIC_DOMAINS so bare HTML fetches don't waste time on X's JS shell.
const PROBLEMATIC_DOMAINS = [
  'x.com', 'twitter.com', 't.co',
  'instagram.com', 'facebook.com', 'linkedin.com', 'reddit.com',
  'washingtonpost.com', 'nytimes.com', 'wsj.com', 'ft.com',
  'theatlantic.com', 'newyorker.com', 'bloomberg.com', 'economist.com'
];

const CHALLENGE_TITLE_RE =
  /^\s*(?:just a moment|attention required|access denied|robot or human|are you a robot|verify you are human|pardon our interruption|403 forbidden|your browser is deprecated)/i;

// Catches unrendered client-side template bindings like {{::og.title}}, {{ og.image }}, {{title}}
const UNRENDERED_TEMPLATE_RE = /\{\{[^}]{1,120}\}\}|%7B%7B[^%]{1,120}%7D%7D/i;

const WIKI_NON_ARTICLE_NS_RE =
  /^(?:Special|Talk|User|User_talk|Wikipedia|Wikipedia_talk|File|File_talk|MediaWiki|MediaWiki_talk|Template|Template_talk|Help|Help_talk|Category|Category_talk|Portal|Portal_talk|Draft|Draft_talk|Module|Module_talk):/i;

// --- CLI Argument Parser ---
const rawArgs = process.argv.slice(2);

if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
  console.log(`Usage:
  bun fast-paginated-digest4.js [options]

Options:
  --bookmarks=PATH       Explicit path to chrome-bookmarks.json or Chrome Bookmarks file
  --browser-fallback     Retry 403/429/503/timeout/challenge/unrendered-template pages via headless Firefox
  --concurrency=N        Max concurrent network fetches (default: ${DEFAULT_CONCURRENCY})
  --timeout=MS           Per-request timeout in ms (default: ${DEFAULT_FETCH_TIMEOUT_MS})
  --page-size=N          Max bookmarks per digest page (default: ${DEFAULT_MAX_PAGE_SIZE})
  --x-avatar-fallback    Use author's X avatar if a text-only X post has no photo/video/article/link media
  --no-state             Re-sample latest page-size bookmarks without reading/writing ${TIMESTAMP_FILE}
  --verbose, -v          Log per-URL AMP unwraps, Wikipedia API hits, cache reuses, and FxTwitter hits`);
  process.exit(0);
}

const MAX_PAGE_SIZE = Math.max(
  1,
  parseInt(rawArgs.find(a => a.startsWith('--page-size='))?.split('=')[1] || '', 10) || DEFAULT_MAX_PAGE_SIZE
);
const FETCH_TIMEOUT_MS = Math.max(
  1000,
  parseInt(rawArgs.find(a => a.startsWith('--timeout='))?.split('=')[1] || '', 10) || DEFAULT_FETCH_TIMEOUT_MS
);
const CONCURRENCY = Math.max(
  1,
  parseInt(rawArgs.find(a => a.startsWith('--concurrency='))?.split('=')[1] || '', 10) || DEFAULT_CONCURRENCY
);
const BROWSER_FALLBACK = rawArgs.includes('--browser-fallback') || rawArgs.includes('--playwright');
const X_AVATAR_FALLBACK = rawArgs.includes('--x-avatar-fallback');
const NO_STATE = rawArgs.includes('--no-state') || rawArgs.includes('--test-latest');
const VERBOSE = rawArgs.includes('--verbose') || rawArgs.includes('-v');

function findBookmarksPath() {
  const cliArg = rawArgs.find(a => a.startsWith('--bookmarks='))?.split('=').slice(1).join('=').trim();
  if (cliArg && fs.existsSync(cliArg)) return cliArg;

  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home) return './Bookmarks';

  const possiblePaths = [
    path.join(home, 'Downloads', 'chrome-bookmarks.json'),
    path.join(home, 'bookmarks.json'),
    path.join(home, '.config', 'google-chrome-unstable', 'Default', 'Bookmarks'),
    path.join(home, '.config', 'cachyos-browser', 'Default', 'Bookmarks'),
    path.join(home, '.config', 'google-chrome', 'Default', 'Bookmarks'),
    path.join(home, '.config', 'chromium', 'Default', 'Bookmarks'),
    path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default', 'Bookmarks'),
    path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Bookmarks')
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) return p;
  }
  return './Bookmarks';
}

function toUnixMs(ts) {
  const n = Number(ts) || 0;
  if (!n) return 0;
  // Convert 17-digit WebKit microseconds (epoch 1601) to 13-digit Unix milliseconds (epoch 1970)
  return n > 1e13 ? Math.floor((n / 1000) - 11644473600000) : n;
}

function formatHumanDate(ts) {
  const ms = toUnixMs(ts);
  if (!ms) return null;
  try {
    return new Date(ms).toLocaleDateString('en-US', {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  } catch {
    return null;
  }
}

function formatArticleDate(dateStr) {
  if (!dateStr) return null;
  try {
    const parsed = new Date(dateStr);
    if (isNaN(parsed.getTime())) return dateStr;
    return parsed.toLocaleDateString('en-US', {
      year: 'numeric', month: 'short', day: 'numeric'
    });
  } catch {
    return dateStr;
  }
}

function decodeHtmlEntities(str) {
  if (!str) return str;
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function cleanSingleLine(str, maxLen = 0) {
  const cleaned = String(str || '').replace(/\s+/g, ' ').trim();
  if (maxLen > 0 && cleaned.length > maxLen) {
    return cleaned.slice(0, maxLen - 1).trimEnd() + '…';
  }
  return cleaned;
}

function hasUnrenderedTemplateToken(str) {
  return Boolean(str && UNRENDERED_TEMPLATE_RE.test(String(str)));
}

function extractYouTubeVideoId(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('youtube.com') || host === 'youtu.be' || host.endsWith('.youtu.be')) {
      if (parsed.pathname === '/attribution_link' && parsed.searchParams.has('u')) {
        const inner = new URL(parsed.searchParams.get('u'), 'https://www.youtube.com');
        return inner.searchParams.get('v');
      }
      const pathMatch = parsed.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
      if (pathMatch) return pathMatch[1];
      if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
        return parsed.pathname.slice(1).split(/[/?#]/)[0] || null;
      }
      return parsed.searchParams.get('v');
    }
  } catch {
    return null;
  }
  return null;
}

function extractXStatusInfo(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase().replace(/^(?:www\.|mobile\.)/, '');
    if (host !== 'x.com' && host !== 'twitter.com') return null;
    const m = parsed.pathname.match(/^\/([^/]+)\/status\/(\d+)/i);
    if (m) return { handle: m[1], statusId: m[2] };
    const idOnly = parsed.pathname.match(/\/status\/(\d+)/i);
    if (idOnly) return { handle: null, statusId: idOnly[1] };
  } catch {
    return null;
  }
  return null;
}

function extractWikipediaInfo(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const hostMatch = host.match(/^([a-z0-9-]+)\.(?:m\.)?wikipedia\.org$/i);
    if (!hostMatch) return null;
    const lang = hostMatch[1];
    if (lang === 'www' || lang === 'meta' || lang === 'commons') return null;

    const pathMatch = parsed.pathname.match(/^\/wiki\/(.+)$/);
    if (!pathMatch || !pathMatch[1]) return null;

    const rawSlug = pathMatch[1].replace(/\/+$/, '');
    let decodedSlug = rawSlug;
    try {
      decodedSlug = decodeURIComponent(rawSlug);
    } catch {}

    if (!decodedSlug || WIKI_NON_ARTICLE_NS_RE.test(decodedSlug)) return null;

    const encodedSlug = encodeURIComponent(decodedSlug).replace(/%2F/gi, '/');
    return {
      lang,
      slug: decodedSlug,
      cacheKey: `${lang}:${decodedSlug}`,
      apiUrl: `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodedSlug}`
    };
  } catch {
    return null;
  }
}

/**
 * Unwraps Google AMP cache URLs (*.cdn.ampproject.org) and trailing /amp or .amp
 * paths into the publisher's canonical article URL.
 */
function unwrapAmpUrl(urlStr) {
  if (!urlStr) return { url: urlStr, unwrapped: false };
  let current = String(urlStr).trim();
  let unwrapped = false;

  // 1. Google AMP Cache: https://thehill-com.cdn.ampproject.org/v/s/thehill.com/... or /c/s/...
  const ampCacheMatch = current.match(
    /^https?:\/\/[^/]+\.cdn\.ampproject\.org\/[vc]\/(s\/)?(.+)$/i
  );
  if (ampCacheMatch) {
    const scheme = ampCacheMatch[1] ? 'https://' : 'http://';
    current = `${scheme}${ampCacheMatch[2]}`;
    unwrapped = true;
  }

  try {
    const parsed = new URL(current);
    const origPath = parsed.pathname;

    // 2. Strip trailing /amp/, /amp, .amp, or .amp.html suffixes
    let cleanPath = origPath
      .replace(/\/amp\/?$/i, '/')
      .replace(/\.amp(?:\.html)?$/i, '');

    if (cleanPath !== origPath) {
      parsed.pathname = cleanPath || '/';
      unwrapped = true;
    }

    // 3. Remove AMP proxy query parameters & webview hash
    const ampParams = ['amp_js_v', 'amp_gsa', 'usqp', 'amp', 'outputType'];
    let removedParam = false;
    for (const p of ampParams) {
      if (parsed.searchParams.has(p)) {
        parsed.searchParams.delete(p);
        removedParam = true;
      }
    }
    if (parsed.hash === '#webview=1') {
      parsed.hash = '';
      removedParam = true;
    }
    if (removedParam) unwrapped = true;

    return { url: parsed.toString(), unwrapped };
  } catch {
    return { url: current, unwrapped };
  }
}

const CONTENT_ID_PARAMS = ['id', 'p', 'item', 'article', 'post', 'story', 'doc', 'topic'];

function canonicalUrlKey(urlStr) {
  if (!urlStr) return '';
  const ytId = extractYouTubeVideoId(urlStr);
  if (ytId) return `youtube:${ytId}`;

  const xInfo = extractXStatusInfo(urlStr);
  if (xInfo) return `x:status:${xInfo.statusId}`;

  try {
    const { url: unwrapped } = unwrapAmpUrl(urlStr);
    const parsed = new URL(unwrapped);
    const host = parsed.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';

    const isGenericEndpoint = /^\/(?:|item|post|article|story|view|read|thread|index\.php)$/i.test(cleanPath);
    if (isGenericEndpoint) {
      for (const key of CONTENT_ID_PARAMS) {
        const val = parsed.searchParams.get(key);
        if (val) return `https://${host}${cleanPath}?${key}=${val}`;
      }
    }

    return `https://${host}${cleanPath === '/' ? '' : cleanPath}`;
  } catch {
    return String(urlStr).split('#')[0].split('?')[0].replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * Normalizes a bookmark URL for scraping:
 * - Unwraps Google AMP cache URLs & /amp/ or .amp suffixes
 * - Rewrites music.youtube.com -> www.youtube.com
 */
function getScrapeUrl(urlStr) {
  const { url: ampUnwrapped, unwrapped } = unwrapAmpUrl(urlStr);
  try {
    const parsed = new URL(ampUnwrapped);
    if (parsed.hostname.toLowerCase() === 'music.youtube.com') {
      parsed.hostname = 'www.youtube.com';
      return { url: parsed.toString(), ampUnwrapped: unwrapped };
    }
    return { url: parsed.toString(), ampUnwrapped: unwrapped };
  } catch {
    return { url: ampUnwrapped, ampUnwrapped: unwrapped };
  }
}

function extractBookmarksRecursively(folder) {
  let items = [];
  if (!folder || !folder.children) return items;
  for (const child of folder.children) {
    if (child.type === 'url') {
      items.push({
        title: child.name,
        url: child.url,
        dateAdded: toUnixMs(child.date_added)
      });
    } else if (child.type === 'folder') {
      items.push(...extractBookmarksRecursively(child));
    }
  }
  return items;
}

function checkProblematicDomain(urlStr) {
  try {
    const { url: scrapeCandidate } = unwrapAmpUrl(urlStr);
    const parsed = new URL(scrapeCandidate);
    const host = parsed.hostname.toLowerCase();
    return PROBLEMATIC_DOMAINS.some(domain => host === domain || host.endsWith('.' + domain));
  } catch {
    return true;
  }
}

function resolveAbsoluteImageUrl(rawImg, baseUrl) {
  if (!rawImg || typeof rawImg !== 'string') return '';
  const trimmed = decodeHtmlEntities(rawImg).trim();
  if (!trimmed || /^data:/i.test(trimmed) || hasUnrenderedTemplateToken(trimmed)) return '';
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (!/^https?:$/i.test(resolved.protocol)) return '';
    const href = resolved.toString();
    if (hasUnrenderedTemplateToken(href)) return '';
    return href;
  } catch {
    return '';
  }
}

// --- Wikipedia REST Summary API Extractor ---

async function fetchWikipediaSummary(urlStr) {
  const wiki = extractWikipediaInfo(urlStr);
  if (!wiki) return { ok: false, reason: 'not-wikipedia' };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(wiki.apiUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': WIKI_USER_AGENT,
        'Accept': 'application/json'
      }
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      return { ok: false, status: res.status, reason: `HTTP ${res.status}` };
    }

    const data = await res.json();
    if (!data || typeof data !== 'object') {
      return { ok: false, status: res.status, reason: 'wiki-empty' };
    }

    const title = cleanSingleLine(data.title || data.titles?.normalized || '');
    const rawDesc = data.extract || data.description || '';
    const description = rawDesc ? cleanSingleLine(rawDesc, 500) : 'No summary details compiled.';

    // Prefer web-safe raster originalimage when <= 2000px wide; otherwise use Wikimedia's rendered thumbnail
    // (avoids embedding raw .svg/.tif files or 15MB originals)
    let rawImage = '';
    const orig = data.originalimage;
    const thumb = data.thumbnail;
    if (
      orig?.source &&
      /\.(?:jpe?g|png|webp)(?:\?|$)/i.test(orig.source) &&
      (!orig.width || orig.width <= 2000)
    ) {
      rawImage = orig.source;
    } else if (thumb?.source) {
      rawImage = thumb.source;
    } else if (orig?.source && !/\.(?:tif|tiff|pdf|ogv|webm)(?:\?|$)/i.test(orig.source)) {
      rawImage = orig.source;
    }

    return {
      ok: true,
      status: res.status,
      meta: {
        title: title ? `${title} — Wikipedia` : '',
        description,
        image: resolveAbsoluteImageUrl(rawImage, `https://${wiki.lang}.wikipedia.org`),
        publishedTime: data.timestamp || '',
        siteName: `Wikipedia (${wiki.lang.toUpperCase()})`,
        author: ''
      }
    };
  } catch (err) {
    clearTimeout(timeoutId);
    const reason = err?.name === 'AbortError' ? `timeout ${FETCH_TIMEOUT_MS}ms` : (err?.message || 'wiki-error');
    return { ok: false, status: 0, reason };
  }
}

function fetchWikipediaSummaryCached(urlStr, wikiCache) {
  const wiki = extractWikipediaInfo(urlStr);
  if (!wiki) return Promise.resolve({ ok: false, reason: 'not-wikipedia', fromCache: false });
  if (wikiCache.has(wiki.cacheKey)) {
    return wikiCache.get(wiki.cacheKey).then(res => ({ ...res, fromCache: true }));
  }
  const p = fetchWikipediaSummary(urlStr);
  wikiCache.set(wiki.cacheKey, p);
  return p.then(res => ({ ...res, fromCache: false }));
}

// --- JSON-LD + Robust Meta Tag Metadata Parser ---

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

function extractJsonLdImage(field) {
  if (!field) return '';
  if (typeof field === 'string') return field.trim();
  if (Array.isArray(field)) {
    for (const item of field) {
      const found = extractJsonLdImage(item);
      if (found) return found;
    }
    return '';
  }
  if (typeof field === 'object') {
    const candidate = field.url || field.contentUrl || field['@id'] || '';
    return typeof candidate === 'string' ? candidate.trim() : '';
  }
  return '';
}

function parseJsonLdMetadata(html, baseUrl) {
  const out = { title: '', description: '', image: '', publishedTime: '', siteName: '', author: '' };
  if (!html) return out;

  const blocks = html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  );

  const allNodes = [];
  const nodesById = new Map();

  for (const m of blocks) {
    const raw = m[1].trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      for (const node of flattenJsonLdNodes(parsed)) {
        allNodes.push(node);
        if (typeof node['@id'] === 'string' && node['@id'].trim()) {
          nodesById.set(node['@id'].trim(), node);
        }
      }
    } catch {
      continue;
    }
  }

  const scoreNode = (node) => {
    const types = (Array.isArray(node['@type']) ? node['@type'] : [node['@type']])
      .map(t => String(t || ''));
    if (types.some(t => /(?:NewsArticle|Article|BlogPosting|OpinionNewsArticle|ReportageNewsArticle|AnalysisNewsArticle)/i.test(t))) return 3;
    if (types.some(t => /(?:VideoObject|WebPage|ItemPage)/i.test(t))) return 2;
    if (types.some(t => /(?:Organization|WebSite)/i.test(t))) return 1;
    return 0;
  };

  const ranked = allNodes
    .map(n => ({ node: n, score: scoreNode(n) }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score);

  for (const { node, score } of ranked) {
    if (score >= 2) {
      if (!out.title && (node.headline || node.name)) {
        const cand = cleanSingleLine(decodeHtmlEntities(node.headline || node.name));
        if (cand && !hasUnrenderedTemplateToken(cand)) out.title = cand;
      }
      if (!out.description && node.description) {
        const cand = cleanSingleLine(decodeHtmlEntities(node.description));
        if (cand && !hasUnrenderedTemplateToken(cand)) out.description = cand;
      }
      if (!out.image) {
        const rawImg = extractJsonLdImage(node.image) || extractJsonLdImage(node.thumbnailUrl);
        if (rawImg) out.image = resolveAbsoluteImageUrl(rawImg, baseUrl);
      }
      if (!out.publishedTime && (node.datePublished || node.dateCreated || node.uploadDate)) {
        out.publishedTime = String(node.datePublished || node.dateCreated || node.uploadDate).trim();
      }
      if (!out.author && (node.author || node.creator)) {
        const rawAuthors = node.author || node.creator;
        const list = Array.isArray(rawAuthors) ? rawAuthors : [rawAuthors];
        const names = list
          .map(a => {
            if (typeof a === 'string') return decodeHtmlEntities(a).trim();
            if (a && typeof a === 'object') {
              const resolved =
                !a.name && typeof a['@id'] === 'string' && nodesById.has(a['@id'].trim())
                  ? nodesById.get(a['@id'].trim())
                  : a;
              return decodeHtmlEntities(resolved?.name || a?.name || '').trim();
            }
            return '';
          })
          .filter(n => n && !hasUnrenderedTemplateToken(n));
        if (names.length > 0) out.author = [...new Set(names)].join(', ');
      }
    }

    if (!out.siteName && node.publisher) {
      const pub =
        typeof node.publisher === 'object' && !node.publisher.name && node.publisher['@id']
          ? nodesById.get(node.publisher['@id']) || node.publisher
          : node.publisher;
      const pubName = typeof pub === 'string' ? pub : pub?.name || '';
      if (pubName && !hasUnrenderedTemplateToken(pubName)) {
        out.siteName = cleanSingleLine(decodeHtmlEntities(pubName));
      }
    } else if (!out.siteName && score === 1 && node.name && !hasUnrenderedTemplateToken(node.name)) {
      out.siteName = cleanSingleLine(decodeHtmlEntities(node.name));
    }
  }

  return out;
}

function extractTagAttributes(tagStr) {
  const attrs = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const m of tagStr.matchAll(attrRe)) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] || '';
    attrs[key] = val;
  }
  return attrs;
}

/**
 * Enhanced Metadata Scanner:
 * - Scans all <meta> tags regardless of attribute order or line breaks
 * - Rejects unrendered client-side template placeholders ({{::og.title}}, {{::og.image}}, etc.)
 *   and flags `hasUnrenderedTemplate: true` so --browser-fallback can hydrate them via Firefox
 * - Supports og:image:secure_url, og:image, og:image:url, twitter:image, twitter:image:src, <link rel="image_src">
 * - Falls back to Schema.org JSON-LD for image, title, description, datePublished, publisher, and author
 * - Resolves relative image URLs against baseUrl
 */
function parseMetadata(html, baseUrl = '') {
  const metaMap = new Map();
  let hasUnrenderedTemplate = false;

  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = extractTagAttributes(m[0]);
    const key = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase().trim();
    const content = attrs.content !== undefined ? decodeHtmlEntities(attrs.content).trim() : '';
    if (!key || !content) continue;
    if (hasUnrenderedTemplateToken(content)) {
      hasUnrenderedTemplate = true;
      continue;
    }
    if (!metaMap.has(key)) {
      metaMap.set(key, content);
    }
  }

  const pickMeta = (...keys) => {
    for (const k of keys) {
      const v = metaMap.get(k);
      if (v && !hasUnrenderedTemplateToken(v)) return v;
    }
    return '';
  };

  const jsonLd = parseJsonLdMetadata(html, baseUrl);

  // 1. Title
  let title = cleanSingleLine(pickMeta('og:title', 'twitter:title'));
  if (!title) {
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch && titleMatch[1]) {
      const rawTitle = cleanSingleLine(decodeHtmlEntities(titleMatch[1]));
      if (hasUnrenderedTemplateToken(rawTitle)) {
        hasUnrenderedTemplate = true;
      } else if (rawTitle && !CHALLENGE_TITLE_RE.test(rawTitle)) {
        title = rawTitle;
      }
    }
  }
  if (!title && jsonLd.title) title = jsonLd.title;

  // 2. Description
  const rawDesc =
    pickMeta('og:description', 'twitter:description', 'description') || jsonLd.description;
  const description = rawDesc ? cleanSingleLine(rawDesc, 500) : 'No summary details compiled.';

  // 3. Image Asset Allocation (meta -> link rel=image_src -> JSON-LD)
  let image = '';
  for (const imgKey of [
    'og:image:secure_url',
    'og:image',
    'og:image:url',
    'twitter:image',
    'twitter:image:src'
  ]) {
    const candidate = resolveAbsoluteImageUrl(metaMap.get(imgKey), baseUrl);
    if (candidate) {
      image = candidate;
      break;
    }
  }

  if (!image) {
    for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
      const attrs = extractTagAttributes(m[0]);
      if ((attrs.rel || '').toLowerCase().split(/\s+/).includes('image_src') && attrs.href) {
        if (hasUnrenderedTemplateToken(attrs.href)) {
          hasUnrenderedTemplate = true;
          continue;
        }
        const candidate = resolveAbsoluteImageUrl(attrs.href, baseUrl);
        if (candidate) {
          image = candidate;
          break;
        }
      }
    }
  }

  if (!image && jsonLd.image) {
    image = jsonLd.image;
  }

  // 4. Published date
  const publishedTime =
    pickMeta(
      'article:published_time',
      'og:article:published_time',
      'published_time',
      'pubdate',
      'parsely-pub-date',
      'dc.date.issued'
    ) || jsonLd.publishedTime;

  // 5. Site name
  const siteName = cleanSingleLine(pickMeta('og:site_name', 'application-name') || jsonLd.siteName);

  // 6. Author
  let author = cleanSingleLine(
    pickMeta('author', 'parsely-author', 'dc.creator', 'article:author') || jsonLd.author
  );
  if (/^https?:\/\//i.test(author)) {
    author = jsonLd.author || '';
  }

  return { title, description, image, publishedTime, siteName, author, hasUnrenderedTemplate };
}

function looksLikeBotChallenge(html, meta) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawPageTitle = titleMatch ? cleanSingleLine(decodeHtmlEntities(titleMatch[1])) : '';
  if (CHALLENGE_TITLE_RE.test(rawPageTitle)) return true;
  if (!meta.image && html.length < 15000 && /cf-browser-verification|challenge-platform|px-captcha|datadome/i.test(html)) {
    return true;
  }
  return false;
}

// --- FxTwitter API Extractor for X / Twitter Status URLs ---

function extractFxMediaImage(t) {
  if (!t || typeof t !== 'object') return '';

  // 1. X Article cover image
  const artCover =
    t.article?.cover_media?.media_info?.original_img_url ||
    t.article?.cover_media?.media_url_https ||
    '';
  if (artCover) return artCover;

  const media = t.media;
  if (media && typeof media === 'object') {
    // 2. Photos (prefer mosaic when 2+ photos exist, otherwise first photo)
    if (Array.isArray(media.photos) && media.photos.length > 0) {
      if (media.photos.length > 1 && media.mosaic?.formats?.jpeg) {
        return media.mosaic.formats.jpeg;
      }
      if (media.photos[0]?.url) return media.photos[0].url;
    }
    // 3. Videos thumbnail
    if (Array.isArray(media.videos) && media.videos.length > 0) {
      const thumb = media.videos[0]?.thumbnail_url || media.videos[0]?.poster;
      if (thumb) return thumb;
    }
    // 4. External / generic media array
    if (media.external?.thumbnail_url) return media.external.thumbnail_url;
    if (Array.isArray(media.all) && media.all.length > 0) {
      const first = media.all[0];
      if (first?.thumbnail_url || first?.url) return first.thumbnail_url || first.url;
    }
  }

  return '';
}

function extractFxTweetText(t) {
  if (!t || typeof t !== 'object') return { text: '', articleTitle: '' };

  if (t.article) {
    const art = t.article;
    const articleTitle = cleanSingleLine(art.title || '');
    let artBody = '';
    if (typeof art.preview_text === 'string' && art.preview_text.trim()) {
      artBody = art.preview_text.trim();
    } else if (Array.isArray(art.content?.blocks) && art.content.blocks.length > 0) {
      artBody = art.content.blocks
        .map(b => String(b?.text || '').trim())
        .filter(Boolean)
        .slice(0, 4)
        .join(' ');
    } else if (typeof art.full_text === 'string' && art.full_text.trim()) {
      artBody = art.full_text.trim();
    }
    if (artBody || articleTitle) {
      return { text: artBody || articleTitle, articleTitle };
    }
  }

  const candidates = [
    typeof t.raw_text === 'string' ? t.raw_text : t.raw_text?.text,
    t.text,
    t.full_text
  ]
    .filter(s => typeof s === 'string')
    .map(s => s.trim());

  const bestText = candidates.sort((a, b) => b.length - a.length)[0] || '';
  return { text: bestText, articleTitle: '' };
}

function getFxParentStatusId(t) {
  const raw =
    t?.replying_to_status ||
    t?.replyingToStatus ||
    t?.replyingToID ||
    t?.replying_to?.status ||
    t?.replying_to?.id ||
    t?.in_reply_to_status_id_str ||
    t?.in_reply_to_status_id ||
    '';
  return String(raw).trim() || null;
}

/**
 * Extracts expanded non-X external URLs (YouTube videos, news articles, Wikipedia)
 * from FxTwitter facets and tweet text so media-less link-share tweets can inherit
 * preview images from the linked resource.
 */
function extractFxExternalUrls(t) {
  if (!t || typeof t !== 'object') return [];
  const urls = [];
  const seen = new Set();

  const addCandidate = (rawUrl) => {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    const cleaned = rawUrl.trim().replace(/[),.;:!?\]"'>]+$/, '');
    if (!/^https?:\/\//i.test(cleaned)) return;
    try {
      const host = new URL(cleaned).hostname.toLowerCase().replace(/^(?:www\.|mobile\.)/, '');
      if (
        host === 'x.com' ||
        host === 'twitter.com' ||
        host === 't.co' ||
        host === 'pic.x.com' ||
        host === 'pic.twitter.com' ||
        host === 'pbs.twimg.com'
      ) {
        return;
      }
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        urls.push(cleaned);
      }
    } catch {}
  };

  // 1. FxTwitter v2 facets (most reliable expanded URLs)
  if (Array.isArray(t.raw_text?.facets)) {
    for (const f of t.raw_text.facets) {
      if (f?.type === 'url') {
        addCandidate(f.replacement || f.original);
      }
    }
  }

  // 2. External media card URL
  if (t.media?.external?.url) {
    addCandidate(t.media.external.url);
  }

  // 3. Expanded URLs inside tweet text
  for (const field of [t.text, t.full_text, typeof t.raw_text === 'string' ? t.raw_text : t.raw_text?.text]) {
    if (typeof field !== 'string') continue;
    for (const m of field.matchAll(/https?:\/\/[^\s<>"')\]}]+/gi)) {
      addCandidate(m[0]);
    }
  }

  return urls;
}

async function fetchFxStatusRaw(statusId) {
  const endpoints = [
    `https://api.fxtwitter.com/2/status/${statusId}`,
    `https://api.fxtwitter.com/status/${statusId}`
  ];

  let lastStatus = 0;
  let lastReason = 'fx-empty';

  for (const ep of endpoints) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(ep, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Sourceverse-Fast-Digest/4.2',
          'Accept': 'application/json'
        }
      });
      clearTimeout(timeoutId);

      if (!res.ok) {
        lastStatus = res.status;
        lastReason = `HTTP ${res.status}`;
        continue;
      }

      const data = await res.json();
      const t = data?.status || data?.tweet || data;
      if (t && typeof t === 'object') {
        return { ok: true, status: res.status, tweet: t };
      }
    } catch (err) {
      clearTimeout(timeoutId);
      lastReason = err?.name === 'AbortError' ? `timeout ${FETCH_TIMEOUT_MS}ms` : err?.message || 'network-error';
    }
  }

  return { ok: false, status: lastStatus, reason: lastReason, tweet: null };
}

function fetchFxStatusCached(statusId, fxCache) {
  if (!statusId) return Promise.resolve({ ok: false, status: 0, reason: 'no-id', tweet: null });
  if (fxCache.has(statusId)) return fxCache.get(statusId);
  const p = fetchFxStatusRaw(statusId);
  fxCache.set(statusId, p);
  return p;
}

async function fetchFxThreadParts(statusId) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`https://api.fxtwitter.com/2/thread/${statusId}`, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Sourceverse-Fast-Digest/4.2',
        'Accept': 'application/json'
      }
    });
    clearTimeout(timeoutId);
    if (!res.ok) return [];
    const data = await res.json();
    const parts = data?.thread || data?.tweets || data?.statuses || [];
    return Array.isArray(parts) ? parts : [];
  } catch {
    clearTimeout(timeoutId);
    return [];
  }
}

/**
 * Inherits preview media from parent/root ancestors when a bookmarked X post is a
 * media-less reply (e.g., a reply posted under an X Article or media tweet).
 */
async function resolveFxReplyAncestorMedia(statusId, tweet, fxCache) {
  const directParentId = getFxParentStatusId(tweet);
  if (!directParentId) return { image: '', ancestorExternalUrls: [] };

  const ancestorExternalUrls = [];

  // 1. Try /2/thread/:id first — recovers the full [root, ..., parent, current] chain in one request
  const parts = await fetchFxThreadParts(statusId);
  if (parts.length > 1) {
    // Walk from closest ancestor back to root (index length-2 down to 0)
    for (let i = parts.length - 2; i >= 0; i--) {
      const anc = parts[i];
      if (!anc || typeof anc !== 'object') continue;
      const img = extractFxMediaImage(anc) || extractFxMediaImage(anc.quote || anc.quoted_tweet);
      if (img) return { image: img, ancestorExternalUrls };
      for (const u of extractFxExternalUrls(anc)) {
        if (!ancestorExternalUrls.includes(u)) ancestorExternalUrls.push(u);
      }
    }
    return { image: '', ancestorExternalUrls };
  }

  // 2. Fallback: walk upward up to 2 parent hops via cached /2/status/:id
  let curParentId = directParentId;
  const seen = new Set([statusId]);
  for (let hop = 0; hop < 2 && curParentId && !seen.has(curParentId); hop++) {
    seen.add(curParentId);
    const parentRes = await fetchFxStatusCached(curParentId, fxCache);
    if (!parentRes.ok || !parentRes.tweet) break;
    const pt = parentRes.tweet;
    const img = extractFxMediaImage(pt) || extractFxMediaImage(pt.quote || pt.quoted_tweet);
    if (img) return { image: img, ancestorExternalUrls };
    for (const u of extractFxExternalUrls(pt)) {
      if (!ancestorExternalUrls.includes(u)) ancestorExternalUrls.push(u);
    }
    curParentId = getFxParentStatusId(pt);
  }

  return { image: '', ancestorExternalUrls };
}

/**
 * Resolves a preview image from expanded external links inside an X post
 * (YouTube thumbnail, Wikipedia REST thumbnail, or shared per-run cached article og:image).
 */
async function resolveExternalLinkPreviewImage(urls, caches, stats) {
  let retryCandidate = null;

  for (const linkUrl of urls.slice(0, 2)) {
    // 1. Instant YouTube thumbnail (zero extra HTTP traffic)
    const ytId = extractYouTubeVideoId(linkUrl);
    if (ytId) {
      return {
        image: `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
        source: 'youtube',
        fromCache: false,
        retryCandidate: null
      };
    }

    // 2. Wikipedia REST summary thumbnail
    if (extractWikipediaInfo(linkUrl)) {
      const wikiRes = await fetchWikipediaSummaryCached(linkUrl, caches.wikiCache);
      if (wikiRes.fromCache) stats.cacheHits++;
      if (wikiRes.ok && wikiRes.meta?.image) {
        return {
          image: wikiRes.meta.image,
          source: 'wikipedia',
          fromCache: wikiRes.fromCache,
          retryCandidate: null
        };
      }
      continue;
    }

    // 3. Standard article og:image via shared per-run scrapeCache
    if (checkProblematicDomain(linkUrl)) continue;
    const res = await fastScrapeCached(linkUrl, caches.scrapeCache);
    if (res.fromCache) stats.cacheHits++;
    if (res.ok && res.meta?.image) {
      return {
        image: res.meta.image,
        source: 'article',
        fromCache: res.fromCache,
        retryCandidate: null
      };
    }
    if (!retryCandidate && BROWSER_FALLBACK && res.retryable) {
      retryCandidate = {
        scrapeTarget: res.scrapeTarget,
        originalUrl: linkUrl,
        reason: res.reason
      };
    }
  }

  return { image: '', source: null, fromCache: false, retryCandidate };
}

async function fetchXMetadataViaFx(urlStr, fallbackTitle, caches, stats) {
  const xInfo = extractXStatusInfo(urlStr);
  if (!xInfo) return { ok: false, reason: 'not-x-status', status: 0 };

  const raw = await fetchFxStatusCached(xInfo.statusId, caches.fxCache);
  if (!raw.ok || !raw.tweet) {
    return { ok: false, status: raw.status, reason: raw.reason };
  }

  const t = raw.tweet;
  const authorName = cleanSingleLine(t.author?.name || '');
  const screenName = cleanSingleLine(t.author?.screen_name || xInfo.handle || '');
  const authorLabel =
    authorName && screenName
      ? `${authorName} (@${screenName})`
      : authorName || (screenName ? `@${screenName}` : '');

  const { text: mainText, articleTitle } = extractFxTweetText(t);
  const quote = t.quote || t.quoted_tweet || t.quoted_status || null;
  const quoteExtracted = quote ? extractFxTweetText(quote) : { text: '', articleTitle: '' };
  const quoteHandle = quote?.author?.screen_name ? `@${quote.author.screen_name}` : '';

  let combinedDesc = mainText;
  if (quoteExtracted.text) {
    const qPrefix = quoteHandle ? `Quoted ${quoteHandle}: ` : 'Quoted: ';
    combinedDesc = combinedDesc
      ? `${combinedDesc} — [${qPrefix}${quoteExtracted.text}]`
      : `${qPrefix}${quoteExtracted.text}`;
  }

  let image = extractFxMediaImage(t);
  let imageOrigin = image ? 'native' : '';
  let linkRetryCandidate = null;

  if (!image && quote) {
    image = extractFxMediaImage(quote);
    if (image) imageOrigin = 'quote';
  }

  // Patch 1: Resolve preview images from expanded YouTube / Wikipedia / article links inside the tweet (or quote)
  if (!image) {
    const externalUrls = [
      ...extractFxExternalUrls(t),
      ...(quote ? extractFxExternalUrls(quote) : [])
    ];
    if (externalUrls.length > 0) {
      const linkImg = await resolveExternalLinkPreviewImage(externalUrls, caches, stats);
      if (linkImg.image) {
        image = linkImg.image;
        imageOrigin = `link:${linkImg.source}${linkImg.fromCache ? '(cached)' : ''}`;
        stats.fxLinkMedia++;
      } else if (linkImg.retryCandidate) {
        linkRetryCandidate = linkImg.retryCandidate;
      }
    }
  }

  // Patch 2: Inherit parent/root media for media-less X replies (e.g., reply under an X Article)
  if (!image && getFxParentStatusId(t)) {
    const ancestor = await resolveFxReplyAncestorMedia(xInfo.statusId, t, caches.fxCache);
    if (ancestor.image) {
      image = ancestor.image;
      imageOrigin = 'parent';
      stats.fxParentMedia++;
    } else if (ancestor.ancestorExternalUrls.length > 0) {
      const ancLink = await resolveExternalLinkPreviewImage(ancestor.ancestorExternalUrls, caches, stats);
      if (ancLink.image) {
        image = ancLink.image;
        imageOrigin = `parent-link:${ancLink.source}`;
        stats.fxParentMedia++;
      }
    }
  }

  // Optional final fallback: author's X avatar (--x-avatar-fallback)
  if (!image && X_AVATAR_FALLBACK && t.author?.avatar_url) {
    image = String(t.author.avatar_url).replace('_normal.', '_400x400.');
    imageOrigin = 'avatar';
  }

  const title = articleTitle
    ? `${articleTitle}${authorLabel ? ` — ${authorLabel}` : ''}`
    : fallbackTitle || (authorLabel ? `${authorLabel} on X` : 'X Post');

  const description = combinedDesc
    ? cleanSingleLine(combinedDesc, 560)
    : 'No summary details compiled.';

  return {
    ok: true,
    status: raw.status,
    imageOrigin,
    linkRetryCandidate,
    meta: {
      title,
      description,
      image: resolveAbsoluteImageUrl(image, 'https://x.com'),
      publishedTime: t.created_at || t.createdAt || '',
      siteName: articleTitle ? 'X Article' : 'X',
      author: authorLabel
    }
  };
}

// --- Standard Fast HTTP Scrape (with AMP Unwrapping, 403/404 AMP Fallback, Template Guard & Cache) ---

async function fetchHtmlOnce(targetUrl) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(targetUrl, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none'
      }
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      const retryable = [401, 403, 429, 503].includes(response.status);
      return {
        ok: false,
        status: response.status,
        reason: `HTTP ${response.status}`,
        retryable,
        finalUrl: response.url || targetUrl
      };
    }

    const html = await response.text();
    const finalUrl = response.url || targetUrl;
    const meta = parseMetadata(html, finalUrl);

    if (looksLikeBotChallenge(html, meta)) {
      return {
        ok: false,
        status: response.status,
        reason: 'bot-challenge',
        retryable: true,
        finalUrl
      };
    }

    // Patch 3: If page served unrendered {{...}} client-side template tags and lacks core metadata,
    // mark retryable so --browser-fallback can hydrate the page in headless Firefox.
    if (
      meta.hasUnrenderedTemplate &&
      (!meta.image || !meta.title || meta.description === 'No summary details compiled.')
    ) {
      return {
        ok: false,
        status: response.status,
        reason: 'unrendered-template',
        retryable: true,
        finalUrl,
        partialMeta: meta
      };
    }

    return { ok: true, status: response.status, meta, finalUrl, retryable: false };
  } catch (err) {
    clearTimeout(timeoutId);
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      reason: isTimeout ? `timeout ${FETCH_TIMEOUT_MS}ms` : (err?.message || 'fetch-error'),
      retryable: true,
      finalUrl: targetUrl
    };
  }
}

async function fastScrape(url) {
  const { url: scrapeTarget, ampUnwrapped } = getScrapeUrl(url);
  if (ampUnwrapped && VERBOSE) {
    console.log(`   🔗 AMP unwrapped -> ${scrapeTarget}`);
  }

  const primary = await fetchHtmlOnce(scrapeTarget);
  if (primary.ok) {
    return { ...primary, scrapeTarget, originalUrl: url, ampUnwrapped, ampFallbackUsed: false };
  }

  // Patch 4: Fall back to the original AMP / AMP-cache URL on HTTP 403, HTTP 404, or bot-challenge
  const shouldTryOriginalAmp =
    ampUnwrapped &&
    scrapeTarget !== url &&
    (primary.status === 403 || primary.status === 404 || primary.reason === 'bot-challenge');

  if (shouldTryOriginalAmp) {
    if (VERBOSE) {
      console.log(`   ↩️  Origin failed [${primary.reason}]; retrying original AMP URL -> ${url}`);
    }
    const ampRetry = await fetchHtmlOnce(url);
    if (ampRetry.ok) {
      return { ...ampRetry, scrapeTarget: url, originalUrl: url, ampUnwrapped: false, ampFallbackUsed: true };
    }
  }

  return { ...primary, scrapeTarget, originalUrl: url, ampUnwrapped, ampFallbackUsed: false };
}

function fastScrapeCached(url, scrapeCache) {
  const key = canonicalUrlKey(url);
  if (scrapeCache.has(key)) {
    return scrapeCache.get(key).then(res => ({ ...res, fromCache: true }));
  }
  const p = fastScrape(url);
  scrapeCache.set(key, p);
  return p.then(res => ({ ...res, fromCache: false }));
}

// --- Optional Playwright Headless Firefox Fallback (--browser-fallback) ---

async function runBrowserFallbackBatch(retryQueue) {
  if (!BROWSER_FALLBACK || retryQueue.length === 0) return 0;

  // Deduplicate retry targets by scrapeTarget so linked articles shared by multiple items load once
  const grouped = new Map(); // scrapeTarget -> { scrapeTarget, originalUrl, reason, jobs: [] }
  for (const job of retryQueue) {
    const key = job.scrapeTarget;
    if (!grouped.has(key)) {
      grouped.set(key, {
        scrapeTarget: job.scrapeTarget,
        originalUrl: job.originalUrl || job.scrapeTarget,
        reason: job.reason,
        jobs: []
      });
    }
    grouped.get(key).jobs.push(job);
  }

  console.log(
    `\n🌐 Running --browser-fallback (headless Firefox) on ${grouped.size} unique blocked/template/timed-out URL(s)...`
  );

  let firefox;
  try {
    ({ firefox } = await import('playwright'));
  } catch (err) {
    console.warn(`⚠️  Could not load playwright for --browser-fallback: ${err.message}`);
    return 0;
  }

  let browser = null;
  let context = null;
  let recovered = 0;

  async function tryBrowserLoad(targetUrl, waitForTemplates = false) {
    const page = await context.newPage();
    try {
      const resp = await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        timeout: Math.max(FETCH_TIMEOUT_MS * 2, 18000)
      });

      if (waitForTemplates) {
        // Give Angular/Vue/SPA frameworks a moment to hydrate <title> and <meta> tags
        await page
          .waitForFunction(() => document.title && !document.title.includes('{{'), { timeout: 5000 })
          .catch(() => {});
      }
      await page.waitForTimeout(1500);

      const html = await page.content();
      const finalUrl = page.url() || targetUrl;
      const meta = parseMetadata(html, finalUrl);

      // If client-side SPA hydrated content images in DOM without populating og:image, grab primary image
      if (!meta.image && waitForTemplates) {
        const domImg = await page
          .evaluate(() => {
            const imgs = Array.from(document.querySelectorAll('main img, article img, img'));
            for (const img of imgs) {
              const src = img.currentSrc || img.getAttribute('src') || '';
              if (!src || /^data:/i.test(src) || src.includes('{{')) continue;
              if (/logo|icon|avatar|spinner|pixel|badge/i.test(src)) continue;
              return src;
            }
            return '';
          })
          .catch(() => '');
        const resolvedDomImg = resolveAbsoluteImageUrl(domImg, finalUrl);
        if (resolvedDomImg) meta.image = resolvedDomImg;
      }

      const isChallenge = looksLikeBotChallenge(html, meta);
      return { status: resp?.status() || 0, meta, isChallenge };
    } finally {
      await page.close();
    }
  }

  try {
    browser = await firefox.launch({ headless: true });
    context = await browser.newContext({
      userAgent: USER_AGENT,
      locale: 'en-US'
    });

    // Skip downloading heavy media/fonts/stylesheets while allowing scripts/DOM/<meta>/JSON-LD
    await context.route('**/*', (route) => {
      const rType = route.request().resourceType();
      if (['image', 'media', 'font', 'stylesheet'].includes(rType)) {
        return route.abort();
      }
      return route.continue();
    });

    for (const group of grouped.values()) {
      try {
        const waitTemplates = group.reason === 'unrendered-template';
        let attempt = await tryBrowserLoad(group.scrapeTarget, waitTemplates);

        // If origin still hit challenge and original URL was a distinct AMP URL, try original AMP URL once
        if (
          (attempt.isChallenge || (!attempt.meta.image && attempt.status === 403)) &&
          group.originalUrl &&
          group.originalUrl !== group.scrapeTarget
        ) {
          attempt = await tryBrowserLoad(group.originalUrl, waitTemplates);
        }

        if (attempt.isChallenge) {
          console.warn(
            `   ⚠️ Browser fallback still hit challenge on ${group.scrapeTarget} (HTTP ${attempt.status || '?'})`
          );
          continue;
        }

        const meta = attempt.meta;
        const hasUsefulData = Boolean(
          meta.image ||
          (meta.description && meta.description !== 'No summary details compiled.') ||
          meta.publishedTime
        );

        if (!hasUsefulData) {
          console.warn(`   ⚠️ Browser fallback found no metadata on ${group.scrapeTarget}`);
          continue;
        }

        for (const job of group.jobs) {
          if (job.imageOnly) {
            if (meta.image && !job.item.image) {
              job.item.image = meta.image;
              recovered++;
            }
          } else {
            if (meta.title) job.item.title = meta.title;
            if (meta.description && meta.description !== 'No summary details compiled.') {
              job.item.description = meta.description;
            }
            if (meta.image) job.item.image = meta.image;
            if (meta.publishedTime) job.item.publishedTime = meta.publishedTime;
            if (meta.siteName) job.item.siteName = meta.siteName;
            if (meta.author) job.item.author = meta.author;
            recovered++;
          }
        }

        console.log(
          `   ✅ Browser recovered: ${cleanSingleLine(meta.title || group.scrapeTarget, 70)}${
            meta.image ? ' [image ✓]' : ' [text only]'
          }`
        );
      } catch (err) {
        console.warn(`   ⚠️ Browser fallback failed for ${group.scrapeTarget}: ${err.message}`);
      }
    }
  } finally {
    try { if (context) await context.close(); } catch {}
    try { if (browser) await browser.close(); } catch {}
  }

  return recovered;
}

// --- Bounded Concurrency Mapper (Preserves Input Order) ---

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function runWorker() {
    while (true) {
      const current = nextIdx++;
      if (current >= items.length) break;
      results[current] = await worker(items[current], current);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function main() {
  let lastSavedTimestamp = 0;
  const isFirstRun = NO_STATE || !fs.existsSync(TIMESTAMP_FILE);
  if (!isFirstRun) {
    lastSavedTimestamp = toUnixMs(fs.readFileSync(TIMESTAMP_FILE, 'utf-8').trim());
  }

  const bookmarksSrc = findBookmarksPath();
  console.log(`📖 Target database resolved at: ${bookmarksSrc}`);

  if (!fs.existsSync(bookmarksSrc)) {
    console.error(`❌ Source Bookmarks file missing.`);
    process.exit(1);
  }

  const rawData = JSON.parse(fs.readFileSync(bookmarksSrc, 'utf-8'));
  const targetRoot = rawData.roots?.other;
  if (!targetRoot) {
    console.error("❌ Isolation Error: 'Other' bookmark node missing.");
    process.exit(1);
  }

  let bookmarksPool = extractBookmarksRecursively(targetRoot);
  bookmarksPool.sort((a, b) => b.dateAdded - a.dateAdded);

  if (bookmarksPool.length === 0) {
    console.log('💤 "Other" bookmarks folder is empty.');
    process.exit(0);
  }

  const absoluteNewestTimestamp = bookmarksPool[0].dateAdded;

  // Collapse duplicate URLs across the pool (keeping newest occurrence) and track oldest occurrence
  const seenMap = new Map(); // canonicalKey -> { newest, oldestDateAdded }
  for (const item of bookmarksPool) {
    const key = canonicalUrlKey(item.url);
    const existing = seenMap.get(key);
    if (!existing) {
      seenMap.set(key, { newest: item, oldestDateAdded: item.dateAdded });
    } else if (item.dateAdded < existing.oldestDateAdded) {
      existing.oldestDateAdded = item.dateAdded;
    }
  }

  const dedupedPool = Array.from(seenMap.values()).map(entry => entry.newest);
  if (dedupedPool.length < bookmarksPool.length) {
    console.log(
      `🧹 Deduplicated pool: collapsed ${bookmarksPool.length - dedupedPool.length} duplicate URLs (${dedupedPool.length} unique).`
    );
  }

  let toProcess = [];

  if (isFirstRun) {
    console.log(
      `🚀 ${NO_STATE ? '--no-state Test Mode' : 'First Run Baseline Anchor'}: Sampling latest ${MAX_PAGE_SIZE} unique elements.`
    );
    toProcess = dedupedPool.slice(0, MAX_PAGE_SIZE);
  } else {
    toProcess = dedupedPool.filter(item => {
      if (item.dateAdded <= lastSavedTimestamp) return false;
      const meta = seenMap.get(canonicalUrlKey(item.url));
      return !meta || meta.oldestDateAdded > lastSavedTimestamp;
    });

    if (toProcess.length === 0) {
      fs.writeFileSync(TIMESTAMP_FILE, absoluteNewestTimestamp.toString(), 'utf-8');
      console.log('💤 No new unique folder changes detected (timestamp baseline updated).');
      process.exit(0);
    }
    console.log(`✨ Sync payload identified. Queueing up ${toProcess.length} unique elements for digestion.`);
  }

  if (!fs.existsSync(TARGET_DIR)) {
    fs.mkdirSync(TARGET_DIR, { recursive: true });
  }

  console.log(
    `⚡ Scanning ${toProcess.length} endpoints (concurrency: ${CONCURRENCY}, timeout: ${FETCH_TIMEOUT_MS}ms${BROWSER_FALLBACK ? ', browser-fallback: ON' : ''})...`
  );

  // Shared per-run caches for articles, FxTwitter statuses, and Wikipedia summaries
  const caches = {
    scrapeCache: new Map(),
    fxCache: new Map(),
    wikiCache: new Map()
  };

  const stats = {
    fxHits: 0,
    fxMedia: 0,
    fxLinkMedia: 0,
    fxParentMedia: 0,
    fxFailed: 0,
    wikiHits: 0,
    wikiMedia: 0,
    ampUnwrapped: 0,
    ampFallbackRecovered: 0,
    templateRejected: 0,
    cacheHits: 0,
    blocked: 0,
    httpFailed: 0,
    browserRecovered: 0
  };
  const browserRetryQueue = [];

  const scrapedItems = await mapWithConcurrency(toProcess, CONCURRENCY, async (entry) => {
    let title = entry.title || 'Untitled Reference Links';
    let description = 'No summary details compiled.';
    let image = '';
    let publishedTime = '';
    let siteName = '';
    let author = '';

    const isMusicUrl = entry.url.includes('music.youtube.com');
    const isYouTubeUrl = isMusicUrl || entry.url.includes('youtube.com') || entry.url.includes('youtu.be');
    const xStatus = extractXStatusInfo(entry.url);
    const wikiInfo = extractWikipediaInfo(entry.url);

    let retryJobInfo = null;

    if (xStatus) {
      // 1A. X/Twitter status URL -> FxTwitter JSON API (+ link cards + reply ancestor media)
      const fx = await fetchXMetadataViaFx(entry.url, title, caches, stats);
      if (fx.ok && fx.meta) {
        stats.fxHits++;
        if (fx.meta.image) stats.fxMedia++;
        title = fx.meta.title || title;
        description = fx.meta.description || description;
        image = fx.meta.image || '';
        publishedTime = fx.meta.publishedTime || '';
        siteName = fx.meta.siteName || 'X';
        author = fx.meta.author || '';
        if (!image && fx.linkRetryCandidate) {
          retryJobInfo = { ...fx.linkRetryCandidate, imageOnly: true };
        }
        if (VERBOSE) {
          console.log(
            `   🐦 FxTwitter OK (${xStatus.statusId})${image ? ` [image ✓ ${fx.imageOrigin}]` : ' [text]'}`
          );
        }
      } else {
        stats.fxFailed++;
        siteName = 'X';
        console.warn(`⚠️  FxTwitter failed [${fx.reason}] ${entry.url}`);
      }
    } else if (wikiInfo) {
      // 1B. Wikipedia article -> Wikipedia REST summary API (lead paragraph + thumbnail)
      const wikiRes = await fetchWikipediaSummaryCached(entry.url, caches.wikiCache);
      if (wikiRes.fromCache) stats.cacheHits++;
      if (wikiRes.ok && wikiRes.meta) {
        stats.wikiHits++;
        if (wikiRes.meta.image) stats.wikiMedia++;
        title = wikiRes.meta.title || title;
        description = wikiRes.meta.description || description;
        image = wikiRes.meta.image || '';
        publishedTime = wikiRes.meta.publishedTime || '';
        siteName = wikiRes.meta.siteName || 'Wikipedia';
        author = wikiRes.meta.author || '';
        if (VERBOSE) {
          console.log(
            `   📚 Wikipedia REST OK (${wikiInfo.slug})${image ? ' [image ✓]' : ' [summary only]'}`
          );
        }
      } else {
        // Fallback to standard HTML scrape if REST endpoint failed
        const res = await fastScrapeCached(entry.url, caches.scrapeCache);
        if (res.ok && res.meta) {
          title = res.meta.title || title;
          description = res.meta.description || description;
          image = res.meta.image || '';
          publishedTime = res.meta.publishedTime || '';
          siteName = res.meta.siteName || 'Wikipedia';
          author = res.meta.author || '';
        }
      }
    } else if (checkProblematicDomain(entry.url)) {
      // 1C. Known paywalled/JS-only domains (WSJ, NYT, non-status X pages, etc.)
      stats.blocked++;
      console.log(`🛑 Blocked Domain: Local metadata match preserved for ${entry.url}`);
    } else {
      // 1D. Standard web page (with shared per-run cache, AMP unwrapping/fallback, JSON-LD, & template guard)
      const res = await fastScrapeCached(entry.url, caches.scrapeCache);
      if (res.fromCache) stats.cacheHits++;
      if (res.ampUnwrapped) stats.ampUnwrapped++;
      if (res.ampFallbackUsed) stats.ampFallbackRecovered++;

      if (res.ok && res.meta) {
        title = res.meta.title || title;
        description = res.meta.description || description;
        image = res.meta.image || '';
        publishedTime = res.meta.publishedTime || '';
        siteName = res.meta.siteName || '';
        author = res.meta.author || '';
      } else {
        if (res.reason === 'unrendered-template') {
          stats.templateRejected++;
          // Apply any clean non-template metadata (e.g. siteName) while preserving Chrome title
          if (res.partialMeta?.siteName) siteName = res.partialMeta.siteName;
          if (res.partialMeta?.publishedTime) publishedTime = res.partialMeta.publishedTime;
        }
        stats.httpFailed++;
        console.warn(`⚠️  Scrape failed [${res.reason}] ${res.scrapeTarget}`);
        if (BROWSER_FALLBACK && res.retryable) {
          retryJobInfo = {
            scrapeTarget: res.scrapeTarget,
            originalUrl: res.originalUrl || entry.url,
            reason: res.reason,
            imageOnly: false
          };
        }
      }
    }

    // 2. Promote YouTube / YouTube Music thumbnail resolutions if mqdefault was returned
    if (image && image.includes('ytimg.com')) {
      image = image.replace('/mqdefault.', '/hqdefault.');
    }

    // 3. Fallback: Generate YouTube thumbnail if no image was scraped
    if (!image && isYouTubeUrl) {
      const videoId = extractYouTubeVideoId(entry.url);
      if (videoId) {
        image = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      }
    }

    // 4. Enforce accurate platform name
    if (isMusicUrl) {
      siteName = 'YouTube Music';
    } else if (!siteName && isYouTubeUrl) {
      siteName = 'YouTube';
    }

    const itemObj = {
      title,
      url: entry.url,
      description,
      image,
      dateAdded: entry.dateAdded,
      publishedTime,
      siteName,
      author
    };

    if (retryJobInfo) {
      browserRetryQueue.push({ ...retryJobInfo, item: itemObj });
    }

    return itemObj;
  });

  // Optional Playwright headless Firefox retry pass for 403/429/503/timeout/challenge/template pages
  if (BROWSER_FALLBACK && browserRetryQueue.length > 0) {
    stats.browserRecovered = await runBrowserFallbackBatch(browserRetryQueue);
  }

  const totalWithImages = scrapedItems.filter(i => Boolean(i.image)).length;
  const totalWithSummaries = scrapedItems.filter(
    i => i.description && i.description !== 'No summary details compiled.'
  ).length;

  console.log(
    `\n📊 Scrape Summary: ${totalWithImages}/${scrapedItems.length} with images | ${totalWithSummaries}/${scrapedItems.length} with summaries`
  );
  console.log(
    `   FxTwitter: ${stats.fxHits} ok (${stats.fxMedia} w/ media: ${stats.fxLinkMedia} via link, ${stats.fxParentMedia} via parent; ${stats.fxFailed} failed) | Wikipedia: ${stats.wikiHits} (${stats.wikiMedia} w/ img) | Cache hits: ${stats.cacheHits}`
  );
  console.log(
    `   AMP unwrapped: ${stats.ampUnwrapped} (${stats.ampFallbackRecovered} recovered via AMP fallback) | Unrendered templates: ${stats.templateRejected} | HTTP failed: ${stats.httpFailed}${BROWSER_FALLBACK ? ` (${stats.browserRecovered} browser-recovered)` : ''} | Blocked: ${stats.blocked}`
  );

  console.log(`\n📦 Translating memory queues into markdown documents...`);

  // --- BALANCED CHUNKING LOGIC ---
  const chunks = [];
  const totalItems = scrapedItems.length;

  if (totalItems <= MAX_PAGE_SIZE) {
    chunks.push(scrapedItems);
  } else {
    const totalPages = Math.ceil(totalItems / MAX_PAGE_SIZE);
    let remainingItems = totalItems;
    let remainingPages = totalPages;
    let cursor = 0;

    while (remainingPages > 0) {
      const currentChunkSize = Math.ceil(remainingItems / remainingPages);
      chunks.push(scrapedItems.slice(cursor, cursor + currentChunkSize));
      cursor += currentChunkSize;
      remainingItems -= currentChunkSize;
      remainingPages--;
    }
  }

  let pageCounter = 1;
  for (const chunk of chunks) {
    const topChunkTimestamp = chunk[0].dateAdded;

    let finalIsoTime;
    if (topChunkTimestamp > 1e13) {
      finalIsoTime = new Date((topChunkTimestamp / 1000) - 11644473600000).toISOString();
    } else {
      finalIsoTime = new Date(topChunkTimestamp || Date.now()).toISOString();
    }

    const batchSlugTimestamp = Math.floor(topChunkTimestamp / 1000).toString().slice(-6);
    const postFileName = `bookmarks-digest-p${pageCounter}-${batchSlugTimestamp}.md`;
    const outputMarkdownPath = path.join(TARGET_DIR, postFileName);

    const postDate = finalIsoTime || new Date().toISOString();

    let markdownBody = `---\n`;
    markdownBody += `title: ${JSON.stringify(`Bookmarks Digest — Page ${pageCounter}`)}\n`;
    markdownBody += `date: "${postDate}"\n`;
    markdownBody += `source: "digest"\n`;
    markdownBody += `description: "Fast compilation update containing ${chunk.length} curated resources."\n`;
    markdownBody += `---\n\n`;

    chunk.forEach((item, idx) => {
      markdownBody += `### ${idx + 1}. [${item.title}](${item.url})\n`;

      markdownBody += `<small>\n`;
      markdownBody += `📂 **Saved to Folder:** ${formatHumanDate(item.dateAdded) || 'Unknown'}<br>\n`;
      if (item.publishedTime) {
        markdownBody += `📅 **Original Publication:** ${formatArticleDate(item.publishedTime)}<br>\n`;
      }
      if (item.siteName) {
        markdownBody += `🏛️ **Platform/Host:** ${item.siteName}<br>\n`;
      }
      if (item.author) {
        markdownBody += `✍️ **Author Reference:** ${item.author}<br>\n`;
      }
      markdownBody += `</small>\n\n`;

      if (item.image) markdownBody += `![Preview Image](${item.image})\n\n`;
      markdownBody += `> ${item.description}\n\n`;
      markdownBody += `* [Direct Resource Link](${item.url})\n\n---\n\n`;
    });

    let directory = path.dirname(outputMarkdownPath);
    let ext = path.extname(outputMarkdownPath);
    let baseFilename = path.basename(outputMarkdownPath, ext);

    let counter = 1;
    let finalOutputPath = outputMarkdownPath;

    while (fs.existsSync(finalOutputPath)) {
      finalOutputPath = path.join(directory, `${baseFilename}-${counter}${ext}`);
      counter++;
    }

    fs.writeFileSync(finalOutputPath, markdownBody, 'utf-8');
    console.log(`💾 Saved: ${finalOutputPath} [Contains: ${chunk.length} URLs]`);
    pageCounter++;
  }

  if (NO_STATE) {
    console.log(`\nℹ️  --no-state active: ${TIMESTAMP_FILE} left untouched.`);
  } else {
    const nextSavedTimestamp = isFirstRun
      ? absoluteNewestTimestamp
      : Math.max(...toProcess.map(b => b.dateAdded), 0);
    fs.writeFileSync(TIMESTAMP_FILE, nextSavedTimestamp.toString(), 'utf-8');
    console.log(`\n📝 State Token Synchronized. Baseline set to: ${nextSavedTimestamp}`);
  }
}

main().catch(console.error);
