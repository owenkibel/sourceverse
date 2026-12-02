import fs from 'fs/promises';
import path from 'path';
import { convert } from 'html-to-text';

const DEFAULT_LIMIT = 8;
const DEFAULT_MIN_WORDS = 600;
const DEFAULT_MAX_FEED_PAGES = 4;
const DEFAULT_DELAY_MS = 350;

const NYPOST_HOST = 'https://nypost.com';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0';

const EXCLUDED_PATH_RE =
  /\/(?:video|videos|podcast|podcasts|audio|photos|gallery|galleries|live-updates|tag|tags|author|page|search|shopping|betting|horoscopes|coupons)\b/i;

const EXCLUDED_TITLE_RE =
  /^\s*(?:watch|listen|podcast|video|live updates?|photos?|gallery)\s*[:\-–—]/i;

const NYPOST_BOILERPLATE_RE =
  /^(?:see also|read next|read more|related|advertisement|sponsored|subscribe to|sign up for|get the latest|follow .+ on (?:x|twitter|instagram|facebook)|listen to .+ podcast|pod force one|check out more|want more|more on:|filed under|share this|copyright|all rights reserved)/i;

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
let maxPages = DEFAULT_MAX_FEED_PAGES;
let delayMs = DEFAULT_DELAY_MS;
let customOutFile = null;
let explicitAuthorName = null;
let overwriteFile = false;
let opinionOnly = false;
const allowedSections = [];
const positional = [];

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg.startsWith('--limit=')) {
    limit = Math.max(1, parseInt(arg.split('=')[1], 10) || DEFAULT_LIMIT);
  } else if (arg.startsWith('--min-words=')) {
    minWords = Math.max(0, parseInt(arg.split('=')[1], 10) || 0);
  } else if (arg.startsWith('--max-pages=')) {
    maxPages = Math.max(1, parseInt(arg.split('=')[1], 10) || DEFAULT_MAX_FEED_PAGES);
  } else if (arg.startsWith('--delay=')) {
    delayMs = Math.max(0, parseInt(arg.split('=')[1], 10) || DEFAULT_DELAY_MS);
  } else if (arg.startsWith('--out=')) {
    customOutFile = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--author=')) {
    explicitAuthorName = arg.split('=').slice(1).join('=').trim();
  } else if (arg === '--opinion-only' || arg === '--opinion') {
    opinionOnly = true;
  } else if (arg.startsWith('--section=')) {
    arg
      .split('=')
      .slice(1)
      .join('=')
      .split(',')
      .map((s) => s.trim().toLowerCase().replace(/^\/+|\/+$/g, ''))
      .filter(Boolean)
      .forEach((s) => allowedSections.push(s));
  } else if (arg === '--overwrite' || arg === '--replace') {
    overwriteFile = true;
  } else if (!arg.startsWith('--')) {
    positional.push(arg);
  }
}

if (opinionOnly && !allowedSections.includes('opinion')) {
  allowedSections.push('opinion');
}

// --- Helpers ---

function resolveNyPostAuthorSlug(input, authorNameFallback = '') {
  const clean = String(input || '').trim();
  if (clean) {
    const urlMatch = clean.match(/nypost\.com\/author\/([a-z0-9_-]+)/i);
    if (urlMatch) return urlMatch[1].toLowerCase();
    return slugify(clean);
  }
  if (authorNameFallback) {
    return slugify(authorNameFallback);
  }
  return null;
}

function slugToDisplayName(slug) {
  return String(slug || '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function cleanCanonicalUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl.trim(), NYPOST_HOST);
    if (!/^https?:$/i.test(parsed.protocol)) return '';
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return String(rawUrl).split('#')[0].split('?')[0].replace(/\/+$/, '');
  }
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

function extractNyPostSection(urlStr) {
  try {
    // NY Post article URLs follow /YYYY/MM/DD/<section>/<slug>
    const m = new URL(urlStr).pathname.match(/^\/\d{4}\/\d{2}\/\d{2}\/([^/]+)\//i);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

function passesFilter(urlStr, title = '') {
  const cleanUrl = cleanCanonicalUrl(urlStr);
  if (!cleanUrl) return { ok: false, reason: 'invalid-url' };

  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return { ok: false, reason: 'invalid-url' };
  }

  if (!/(?:^|\.)nypost\.com$/i.test(parsed.hostname)) {
    return { ok: false, reason: 'external-host' };
  }

  const pathname = parsed.pathname.toLowerCase();
  // Require dated article permalink (/YYYY/MM/DD/...)
  if (!/^\/\d{4}\/\d{2}\/\d{2}\//.test(pathname)) {
    return { ok: false, reason: 'non-article-path' };
  }
  if (EXCLUDED_PATH_RE.test(pathname)) {
    return { ok: false, reason: 'excluded-media-path' };
  }
  if (title && EXCLUDED_TITLE_RE.test(title)) {
    return { ok: false, reason: 'excluded-title' };
  }

  if (allowedSections.length > 0) {
    const sec = extractNyPostSection(cleanUrl);
    if (!sec || !allowedSections.includes(sec)) {
      return { ok: false, reason: `section(${sec || 'other'})` };
    }
  }

  return { ok: true, reason: '' };
}

async function fetchText(url, accept = 'text/html,application/xhtml+xml,*/*;q=0.8') {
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
  if (!res.ok) {
    return { ok: false, status: res.status, text: '', finalUrl: res.url || url };
  }
  return { ok: true, status: res.status, text: await res.text(), finalUrl: res.url || url };
}

// --- Discovery: Paginated NY Post Author RSS (+ HTML Archive Fallback) ---

function parseRssItems(xml, pageNum) {
  const items = [];
  const blocks = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);

  for (const block of blocks) {
    const title = decodeHtmlEntities(extractXmlTag(block, 'title'));
    const rawLink = decodeHtmlEntities(extractXmlTag(block, 'link')) || decodeHtmlEntities(extractXmlTag(block, 'guid'));
    const url = cleanCanonicalUrl(rawLink);
    if (!url) continue;

    const date = normalizeIsoDate(extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date'));
    const creator = decodeHtmlEntities(extractXmlTag(block, 'dc:creator'));
    const hasAudio = /<enclosure[^>]+type=["']audio\//i.test(block);

    items.push({
      url,
      title,
      date,
      authorName: creator,
      hasAudio,
      discoveredVia: pageNum === 1 ? 'rss' : `rss-p${pageNum}`
    });
  }

  return items;
}

async function discoverViaRss(authorSlug) {
  const all = [];
  const seen = new Set();

  for (let p = 1; p <= maxPages; p++) {
    const feedUrl =
      p === 1
        ? `${NYPOST_HOST}/author/${authorSlug}/feed/`
        : `${NYPOST_HOST}/author/${authorSlug}/feed/?paged=${p}`;

    if (p > 1 && delayMs > 0) await sleep(delayMs);

    const res = await fetchText(
      feedUrl,
      'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
    );
    if (!res.ok || !res.text.includes('<item')) break;

    const pageItems = parseRssItems(res.text, p);
    let added = 0;
    for (const item of pageItems) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      all.push(item);
      added++;
    }
    if (added === 0) break;
  }

  return all;
}

async function discoverViaHtmlPages(authorSlug) {
  const all = [];
  const seen = new Set();

  for (let p = 1; p <= maxPages; p++) {
    const pageUrl =
      p === 1
        ? `${NYPOST_HOST}/author/${authorSlug}/`
        : `${NYPOST_HOST}/author/${authorSlug}/page/${p}/`;

    if (p > 1 && delayMs > 0) await sleep(delayMs);
    const res = await fetchText(pageUrl);
    if (!res.ok || !res.text) break;

    const scopeMatch = res.text.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    const scope = scopeMatch ? scopeMatch[1] : res.text;
    const headingLinks = scope.matchAll(
      /<h[2-4]\b[^>]*>[\s\S]*?<a\b[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h[2-4]>/gi
    );

    let added = 0;
    for (const m of headingLinks) {
      const url = cleanCanonicalUrl(decodeHtmlEntities(m[1]));
      const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' '));
      if (!url || seen.has(url) || title.length < 12) continue;
      seen.add(url);
      all.push({
        url,
        title,
        date: '',
        authorName: '',
        hasAudio: false,
        discoveredVia: `html-p${p}`
      });
      added++;
    }
    if (added === 0) break;
  }

  return all;
}

// --- Article Body & JSON-LD Extraction ---

function parseJsonLdMeta(html) {
  const meta = { headline: '', datePublished: '', authorName: '' };
  const blocks = html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  );

  for (const m of blocks) {
    let parsed;
    try {
      parsed = JSON.parse(m[1].trim());
    } catch {
      continue;
    }
    const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
    while (queue.length > 0) {
      const node = queue.shift();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node['@graph'])) queue.push(...node['@graph']);

      const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
      if (!types.some((t) => /NewsArticle|Article|OpinionNewsArticle/i.test(String(t || '')))) {
        continue;
      }

      if (!meta.headline && node.headline) meta.headline = decodeHtmlEntities(node.headline);
      if (!meta.datePublished && node.datePublished) {
        meta.datePublished = normalizeIsoDate(node.datePublished);
      }
      if (!meta.authorName && node.author) {
        const list = Array.isArray(node.author) ? node.author : [node.author];
        const names = list
          .map((a) => decodeHtmlEntities(typeof a === 'string' ? a : a?.name || ''))
          .filter(Boolean);
        if (names.length > 0) meta.authorName = names.join(', ');
      }
    }
  }
  return meta;
}

function extractNyPostBody(html) {
  // Prefer NY Post's main article content container before falling back to <article>
  let scope = html;
  const contentMatch =
    html.match(/<div\b[^>]*class=["'][^"']*(?:single__content|entry-content)[^"']*["'][^>]*>([\s\S]*?)<\/article>/i) ||
    html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) ||
    html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);

  if (contentMatch && contentMatch[1].length > 300) {
    scope = contentMatch[1];
  }

  const stripped = scope
    .replace(
      /<(?:script|style|noscript|svg|nav|header|footer|aside|form|iframe|figure|figcaption|button)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|svg|nav|header|footer|aside|form|iframe|figure|figcaption|button)>/gi,
      ' '
    )
    .replace(
      /<div\b[^>]*(?:class|id)=["'][^"']*(?:inline-module|related|recirc|newsletter|promo|podcast|video|sidebar|comments?|social|share|author-bio|ad-unit|advertisement|trending|most-popular)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi,
      ' '
    );

  const paras = [...stripped.matchAll(/<(?:p|blockquote)\b[^>]*>([\s\S]*?)<\/(?:p|blockquote)>/gi)]
    .map((m) => decodeHtmlEntities(m[1].replace(/<[^>]+>/g, ' ')))
    .filter((t) => t.length >= 30 && !NYPOST_BOILERPLATE_RE.test(t));

  let text = paras.join('\n\n').trim();
  if (text.length < 250) {
    text = convert(stripped, {
      wordwrap: false,
      selectors: [
        { selector: 'a', options: { ignoreHref: true } },
        { selector: 'img', format: 'skip' }
      ]
    })
      .replace(/\s+/g, ' ')
      .trim();
  }

  const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;
  return { wordCount, charLength: text.length };
}

async function probeArticle(cand) {
  const res = await fetchText(cand.url);
  if (!res.ok || !res.text) {
    return { ok: false, reason: `http-${res.status}` };
  }

  const meta = parseJsonLdMeta(res.text);
  const body = extractNyPostBody(res.text);

  const title = meta.headline || cand.title || 'Untitled';
  const date = meta.datePublished || cand.date || new Date().toISOString().slice(0, 10);
  const authorName = meta.authorName || cand.authorName || '';
  const finalUrl = cleanCanonicalUrl(res.finalUrl || cand.url);

  if (EXCLUDED_TITLE_RE.test(title)) {
    return { ok: false, reason: 'excluded-title' };
  }
  if (minWords > 0 && body.wordCount < minWords) {
    return { ok: false, reason: `short(${body.wordCount}w)` };
  }

  return {
    ok: true,
    article: {
      url: finalUrl,
      title,
      date,
      authorName,
      section: extractNyPostSection(finalUrl) || 'nypost',
      wordCount: body.wordCount,
      charLength: body.charLength,
      discoveredVia: cand.discoveredVia
    }
  };
}

// --- Main ---

async function main() {
  const targetInput = positional.join(' ').trim();
  const authorSlug = resolveNyPostAuthorSlug(targetInput, explicitAuthorName);

  if (!authorSlug) {
    console.log(`Usage:
  bun fetch-nypost-urls.js miranda-devine --overwrite
  bun fetch-nypost-urls.js https://nypost.com/author/miranda-devine/ --author="Miranda Devine" --limit=8 --min-words=600 --overwrite
  bun fetch-nypost-urls.js --author="Michael Goodwin" --opinion-only --limit=10 --overwrite

Options:
  --author="Name"       Display name & output filename slug (auto-derives NY Post slug if no positional arg)
  --limit=N             Number of qualifying columns to collect (default: ${DEFAULT_LIMIT})
  --min-words=N         Minimum extracted body word count (default: ${DEFAULT_MIN_WORDS})
  --opinion-only        Restrict strictly to /opinion/ columns
  --section=a,b         Restrict to specific NY Post URL sections (e.g. opinion,us-news)
  --max-pages=N         Max paginated RSS/HTML pages to walk (default: ${DEFAULT_MAX_FEED_PAGES})
  --delay=N             Polite pause in ms between requests (default: ${DEFAULT_DELAY_MS})
  --out=FILE            Custom output file (default: <author-slug>-urls.txt)
  --overwrite           Replace output file instead of appending`);
    process.exit(1);
  }

  const authorPageUrl = `${NYPOST_HOST}/author/${authorSlug}/`;
  console.log(`\n📡 Querying NY Post author feed for "${authorSlug}" (${authorPageUrl})...`);
  if (allowedSections.length > 0) {
    console.log(`   🎯 Section filter : ${allowedSections.join(', ')}`);
  }

  let candidates = await discoverViaRss(authorSlug);
  let discoveryMode = 'RSS';
  let htmlFallbackUsed = false;

  if (candidates.length > 0) {
    console.log(`   ✅ Discovered ${candidates.length} candidate(s) via paginated RSS.`);
  } else {
    console.log(`   ℹ️  RSS feed returned no items; scanning NY Post HTML archive...`);
    candidates = await discoverViaHtmlPages(authorSlug);
    discoveryMode = 'HTML';
    htmlFallbackUsed = true;
    console.log(`   ✅ Discovered ${candidates.length} candidate(s) via HTML archive.`);
  }

  const resolvedAuthor =
    explicitAuthorName ||
    candidates.find((c) => c.authorName)?.authorName ||
    slugToDisplayName(authorSlug);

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
  const seenUrls = new Set();
  const skipStats = {};
  let probed = 0;
  const maxProbes = Math.max(limit * 4, 30);

  const bumpSkip = (reason) => {
    const key = reason.startsWith('short(') ? 'too-short' : reason;
    skipStats[key] = (skipStats[key] || 0) + 1;
  };

  async function processCandidates(list) {
    for (const cand of list) {
      if (collected.length >= limit || probed >= maxProbes) break;

      const cleanUrl = cleanCanonicalUrl(cand.url);
      if (!cleanUrl || seenUrls.has(cleanUrl)) continue;
      seenUrls.add(cleanUrl);

      if (cand.hasAudio) {
        bumpSkip('audio-enclosure');
        continue;
      }

      const check = passesFilter(cleanUrl, cand.title);
      if (!check.ok) {
        bumpSkip(check.reason);
        continue;
      }

      if (probed > 0 && delayMs > 0) await sleep(delayMs);
      probed++;

      const res = await probeArticle(cand);
      if (!res.ok) {
        bumpSkip(res.reason);
        continue;
      }

      collected.push(res.article);
      console.log(
        `   [${collected.length}/${limit}] ✓ ${res.article.title} (${res.article.wordCount}w, ${res.article.section}, ${res.article.discoveredVia})`
      );
    }
  }

  console.log(`\n🔍 Verifying NY Post columns (min-words: ${minWords})...`);
  await processCandidates(candidates);

  if (collected.length < limit && !htmlFallbackUsed && probed < maxProbes) {
    console.log(`\n📄 RSS yielded ${collected.length}/${limit}; checking HTML archive pages for more...`);
    const htmlCands = await discoverViaHtmlPages(authorSlug);
    discoveryMode = 'RSS + HTML';
    await processCandidates(htmlCands);
  }

  const skipSummary = Object.entries(skipStats)
    .map(([k, v]) => `${v} ${k}`)
    .join(', ');
  if (skipSummary) {
    console.log(`\nℹ️  Skipped candidates: ${skipSummary}`);
  }

  if (collected.length === 0) {
    console.log(`⚠️  No qualifying NY Post columns found for ${resolvedAuthor}. Try lowering --min-words.`);
    process.exit(0);
  }

  const newArticles = collected.filter((a) => !existingUrls.has(a.url));
  if (newArticles.length === 0) {
    console.log(
      `ℹ️  Found ${collected.length} qualifying column(s), but all are already in ${path.basename(outputFilePath)} (use --overwrite to replace).`
    );
    process.exit(0);
  }

  const lines = [];
  if (!existingContent || overwriteFile) {
    lines.push(
      `# NY Post Training URLs for ${resolvedAuthor} (${new Date().toISOString().slice(0, 10)})`,
      `# Source: ${authorPageUrl} via ${discoveryMode} (min-words: ${minWords}${allowedSections.length ? `, sections: ${allowedSections.join(',')}` : ''})`,
      `# Delete or '#' comment out any unsuitable URL lines before running grow-verse-profile.js`,
      ``
    );
  } else {
    lines.push(``, `# Appended NY Post slice (${new Date().toISOString().slice(0, 10)})`);
  }

  console.log(`\n🔎 Retrieved ${newArticles.length} NY Post column(s) for ${resolvedAuthor}:\n`);
  newArticles.forEach((a, idx) => {
    const metrics = [`${a.wordCount}w`, `${a.charLength} chars`, a.section, a.discoveredVia].join(', ');
    console.log(`  ${idx + 1}. [${a.date}] ${a.title} (${metrics})\n     ${a.url}`);
    lines.push(`# [${a.date}] ${a.title} (${metrics})`);
    lines.push(a.url);
  });

  const payload = lines.join('\n') + '\n';
  if (overwriteFile) {
    await fs.writeFile(outputFilePath, payload, 'utf8');
  } else {
    await fs.appendFile(outputFilePath, payload, 'utf8');
  }

  console.log(`\n======================================================================`);
  console.log(`✅ ${overwriteFile ? 'Wrote' : 'Appended'} ${newArticles.length} NY Post URL(s) to: ${outputFilePath}`);
  console.log(`👉 Train profile with:`);
  console.log(`   bun grow-verse-profile.js --author="${resolvedAuthor}" --urls-file=${path.basename(outputFilePath)}`);
  console.log(`======================================================================\n`);
}

main().catch((err) => {
  console.error('Fatal error in fetch-nypost-urls:', err.message);
  process.exit(1);
});