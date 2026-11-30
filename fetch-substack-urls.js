import fs from 'fs/promises';
import path from 'path';
import ogs from 'open-graph-scraper';
import { convert } from 'html-to-text';

const DEFAULT_LIMIT = 7;
const DEFAULT_MIN_WORDS = 200;
const DEFAULT_PAGE_SIZE = 12; // Substack UI default; archive API now caps at 25 and rejects 50
const MAX_PAGE_SIZE = 25;
const ARCHIVE_PAGE_DELAY_MS = 400;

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
let pageSize = DEFAULT_PAGE_SIZE;
let customOutFile = null;
let explicitAuthorName = null;
let searchFilter = '';
let overwriteFile = false;
let verifyCharLength = false;
let includeGated = false;
let includeAudio = false;
let anyAuthor = false;
let forceRss = false;
const positional = [];

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg.startsWith('--limit=')) {
    limit = parseInt(arg.split('=')[1], 10) || DEFAULT_LIMIT;
  } else if (arg.startsWith('--min-words=')) {
    minWords = parseInt(arg.split('=')[1], 10) || 0;
  } else if (arg.startsWith('--page-size=')) {
    pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, parseInt(arg.split('=')[1], 10) || DEFAULT_PAGE_SIZE));
  } else if (arg.startsWith('--out=')) {
    customOutFile = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--author=')) {
    explicitAuthorName = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--search=')) {
    searchFilter = arg.split('=').slice(1).join('=').trim();
  } else if (arg === '--overwrite' || arg === '--replace') {
    overwriteFile = true;
  } else if (arg === '--probe-chars') {
    verifyCharLength = true;
  } else if (arg === '--include-paid' || arg === '--include-gated' || arg === '--include-subscribers') {
    includeGated = true;
  } else if (arg === '--include-audio') {
    includeAudio = true;
  } else if (arg === '--any-author') {
    anyAuthor = true;
  } else if (arg === '--rss' || arg === '--feed') {
    forceRss = true;
  } else if (!arg.startsWith('--')) {
    positional.push(arg);
  }
}

function resolveSubstackHost(input) {
  const clean = (input || '').trim().toLowerCase();
  if (!clean) return null;

  const handleMatch = clean.match(/(?:substack\.com\/@|^@)([a-z0-9_-]+)/i);
  if (handleMatch) {
    return `${handleMatch[1]}.substack.com`;
  }

  if (clean.startsWith('http://') || clean.startsWith('https://')) {
    try {
      return new URL(clean).hostname;
    } catch (_) {}
  }

  if (!clean.includes('.')) {
    return `${clean.replace(/[^a-z0-9]/g, '')}.substack.com`;
  }

  return clean.replace(/\/.*$/, '');
}

function isGatedAudience(audience) {
  const norm = String(audience || 'everyone').toLowerCase().trim();
  return norm !== '' && norm !== 'everyone';
}

function isCustomApexHost(hostname) {
  const h = String(hostname || '').toLowerCase().trim();
  if (!h) return false;
  if (h === 'substack.com' || h.endsWith('.substack.com')) return false;
  if (h.startsWith('www.')) return false;
  return true;
}

// Fetch from a Substack host and retry with www.<effectiveHost> if a custom-domain apex returns 404.
// Handles both direct custom-domain inputs and .substack.com hosts that 301-redirect onto a custom apex.
async function fetchWithWwwFallback(host, pathAndQuery, headers, timeoutMs = 15000) {
  const primaryUrl = `https://${host}${pathAndQuery}`;
  let res = await fetch(primaryUrl, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });

  let effectiveHost = host;
  try {
    if (res.url) {
      const parsed = new URL(res.url);
      if (parsed.hostname) effectiveHost = parsed.hostname;
    }
  } catch (_) {}

  if (res.status === 404 && isCustomApexHost(effectiveHost)) {
    const wwwHost = `www.${effectiveHost}`;
    const retryUrl = `https://${wwwHost}${pathAndQuery}`;
    console.log(`🔄 Custom-domain apex returned 404 (${effectiveHost}); retrying via ${wwwHost}...`);
    const retryRes = await fetch(retryUrl, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (retryRes.ok) {
      let retryHost = wwwHost;
      try {
        if (retryRes.url) {
          const parsedRetry = new URL(retryRes.url);
          if (parsedRetry.hostname) retryHost = parsedRetry.hostname;
        }
      } catch (_) {}
      return { res: retryRes, effectiveHost: retryHost, requestedUrl: retryUrl };
    }
    return { res: retryRes, effectiveHost: wwwHost, requestedUrl: retryUrl };
  }

  return { res, effectiveHost, requestedUrl: primaryUrl };
}

function matchesTargetAuthor(post, targetAuthor) {
  if (!targetAuthor || anyAuthor) return true;
  const bylines = post.publishedBylines || [];
  if (bylines.length === 0) return true;

  const targetLower = targetAuthor.toLowerCase().trim();
  const targetSlug = slugify(targetAuthor).replace(/-/g, '');

  return bylines.some((b) => {
    const name = (b.name || '').toLowerCase().trim();
    const handle = (b.handle || '').toLowerCase().trim();
    const nameSlug = slugify(name).replace(/-/g, '');
    return (
      name.includes(targetLower) ||
      targetLower.includes(name) ||
      handle === targetSlug ||
      nameSlug === targetSlug
    );
  });
}

function matchesCreatorString(creator, targetAuthor) {
  if (!targetAuthor || anyAuthor || !creator) return true;
  const targetLower = targetAuthor.toLowerCase().trim();
  const targetSlug = slugify(targetAuthor).replace(/-/g, '');
  const creatorLower = creator.toLowerCase().trim();
  const creatorSlug = slugify(creatorLower).replace(/-/g, '');
  return (
    creatorLower.includes(targetLower) ||
    targetLower.includes(creatorLower) ||
    creatorSlug === targetSlug
  );
}

function extractXmlTag(block, tagName) {
  const regex = new RegExp(
    `<${tagName}[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tagName}>`,
    'i'
  );
  const m = block.match(regex);
  if (!m) return '';
  return (m[1] !== undefined ? m[1] : m[2] || '').trim();
}

function decodeBasicXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

function cleanCanonicalUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '');
  } catch {
    return rawUrl.split('?')[0].replace(/\/$/, '');
  }
}

function formatGatedSkipSummary(countsByAudience) {
  const entries = Object.entries(countsByAudience).filter(([, n]) => n > 0);
  if (entries.length === 0) return '';
  const total = entries.reduce((acc, [, n]) => acc + n, 0);
  const breakdown = entries.map(([aud, n]) => `${n} ${aud}`).join(', ');
  return `${total} gated post(s) (${breakdown})`;
}

async function probeArticleCharLength(url) {
  try {
    const { html } = await ogs({ url, timeout: 10000 });
    if (!html) return 0;
    const bodyMatch =
      html.match(/<article[\s\S]*?>([\s\S]*?)<\/article>/i) ||
      html.match(/<main[\s\S]*?>([\s\S]*?)<\/main>/i);
    const raw = bodyMatch ? bodyMatch[1] : html;
    const textOnly = raw
      .replace(/<(script|style|nav|footer|header)[\s\S]*?>[\s\S]*?<\/\1>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return textOnly.length;
  } catch {
    return 0;
  }
}

async function fetchSubstackArchive(initialHost, maxItems, minWordCount) {
  const collected = [];
  const seenIds = new Set();
  const seenUrls = new Set();
  const seenNormalizedTitles = new Set();
  const seenTitleAndLength = new Set();
  const seenCursors = new Set();
  const skippedGatedCounts = {};

  let activeHost = initialHost;
  let cursor = null;
  let pageCount = 0;
  const maxPages = explicitAuthorName ? 60 : 20;

  const headers = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Sourceverse-Substack-Fetcher',
    'Accept': 'application/json',
    'Cache-Control': 'no-cache'
  };

  while (collected.length < maxItems && pageCount < maxPages) {
    if (pageCount > 0) {
      await sleep(ARCHIVE_PAGE_DELAY_MS);
    }

    const params = new URLSearchParams({
      sort: 'new',
      limit: String(pageSize)
    });
    if (searchFilter) {
      params.set('search', searchFilter);
    }
    if (cursor) {
      params.set('cursor', cursor);
    }

    const pathAndQuery = `/api/v1/archive?${params.toString()}`;
    let { res, effectiveHost, requestedUrl } = await fetchWithWwwFallback(
      activeHost,
      pathAndQuery,
      headers,
      15000
    );

    // One polite backoff retry on HTTP 429 rate-limiting
    if (res.status === 429) {
      console.warn(`⏳ Rate-limited (HTTP 429) on page ${pageCount + 1}; pausing 2.5s before retry...`);
      await sleep(2500);
      ({ res, effectiveHost, requestedUrl } = await fetchWithWwwFallback(
        effectiveHost,
        pathAndQuery,
        headers,
        15000
      ));
    }

    // Cache the working host (including www. fallback or 301 custom domain) for subsequent cursor pages
    activeHost = effectiveHost;

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const detail = errBody ? `\nResponse body: ${errBody.slice(0, 600)}` : '';
      const err = new Error(`Substack API returned HTTP ${res.status} for ${requestedUrl}${detail}`);
      if (collected.length > 0) {
        console.warn(`⚠️  Stopping cursor pagination at page ${pageCount + 1}: ${err.message}`);
        break;
      }
      throw err;
    }

    const payload = await res.json();
    // Support Substack's current { posts, nextCursor } response shape (and legacy bare array fallback)
    const posts = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.posts)
      ? payload.posts
      : [];

    if (posts.length === 0) break;

    for (const post of posts) {
      if (collected.length >= maxItems) break;

      const postId = post.id;
      const canonicalUrl = cleanCanonicalUrl(
        post.canonical_url ||
        (post.slug ? `https://${activeHost}/p/${post.slug}` : '')
      );

      if (!canonicalUrl || seenIds.has(postId) || seenUrls.has(canonicalUrl)) {
        continue;
      }

      // Filter by author byline on multi-author publications (e.g. www.thefp.com, www.public.news)
      if (!matchesTargetAuthor(post, explicitAuthorName)) {
        continue;
      }

      const rawTitle = (post.title || 'Untitled').trim();
      const audience = post.audience || 'everyone';

      // 1. Skip all non-public gated posts (only_paid, only_subscribers, founding) by default
      if (!includeGated && isGatedAudience(audience)) {
        skippedGatedCounts[audience] = (skippedGatedCounts[audience] || 0) + 1;
        continue;
      }

      // 2. Skip "(Audio)" or podcast/video-only editions by default
      if (
        !includeAudio &&
        (post.type === 'podcast' ||
          /^\s*\(audio\)/i.test(rawTitle) ||
          /\/audio-?/i.test(canonicalUrl))
      ) {
        continue;
      }

      const wordCount = Number(post.wordcount) || 0;
      if (minWordCount > 0 && wordCount > 0 && wordCount < minWordCount) {
        continue;
      }

      let charLength = 0;
      if (verifyCharLength) {
        charLength = await probeArticleCharLength(canonicalUrl);
      }

      const baseTitleClean = rawTitle
        .replace(/^\s*\(audio\)\s*/i, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');

      if (/^\s*\(audio\)/i.test(rawTitle) && seenNormalizedTitles.has(baseTitleClean)) {
        continue;
      }

      const lengthFingerprint = `${baseTitleClean}:${wordCount || charLength}`;
      if (seenTitleAndLength.has(lengthFingerprint)) {
        continue;
      }

      seenIds.add(postId);
      seenUrls.add(canonicalUrl);
      seenNormalizedTitles.add(baseTitleClean);
      seenTitleAndLength.add(lengthFingerprint);

      const bylineNames = (post.publishedBylines || []).map(b => b.name).filter(Boolean);
      const authorFromPost =
        bylineNames.join(', ') || explicitAuthorName || activeHost.split('.')[0];

      collected.push({
        id: postId,
        title: rawTitle,
        subtitle: (post.subtitle || '').trim(),
        url: canonicalUrl,
        date: (post.post_date || new Date().toISOString()).slice(0, 10),
        wordCount,
        charLength,
        audience,
        authorName: authorFromPost,
        sourceMode: 'archive-api'
      });
    }

    pageCount++;
    const nextCursor = !Array.isArray(payload) && typeof payload?.nextCursor === 'string'
      ? payload.nextCursor.trim()
      : null;

    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  const skippedSummary = formatGatedSkipSummary(skippedGatedCounts);
  if (skippedSummary) {
    console.log(
      `ℹ️ Skipped ${skippedSummary} by ${
        explicitAuthorName || 'this author'
      } (pass --include-paid or --include-gated to include them).`
    );
  }

  return { posts: collected, resolvedHost: activeHost };
}

// Best-effort single-post JSON lookup for RSS fallback items (reveals exact audience & wordcount if reachable)
async function probeSubstackPostMeta(canonicalUrl) {
  try {
    const parsed = new URL(canonicalUrl);
    const m = parsed.pathname.match(/^\/p\/([^/?#]+)/i);
    if (!m) return null;
    const { res } = await fetchWithWwwFallback(
      parsed.hostname,
      `/api/v1/posts/${encodeURIComponent(m[1])}`,
      {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Sourceverse-Substack-Fetcher',
        'Accept': 'application/json'
      },
      8000
    );
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('json')) return null;
    const data = await res.json();
    const post = data?.post || data;
    if (!post || typeof post !== 'object') return null;
    return {
      id: post.id || null,
      audience: post.audience || null,
      wordCount: Number(post.wordcount) || 0,
      type: post.type || null
    };
  } catch (_) {
    return null;
  }
}

async function fetchSubstackRssFeed(initialHost, maxItems, minWordCount) {
  console.log(`📡 Falling back to Substack RSS feed: https://${initialHost}/feed ...`);

  const { res, effectiveHost, requestedUrl } = await fetchWithWwwFallback(
    initialHost,
    '/feed',
    {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Sourceverse-Substack-RSS',
      'Accept': 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      'Cache-Control': 'no-cache'
    },
    15000
  );

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const detail = errBody ? `\nResponse body: ${errBody.slice(0, 600)}` : '';
    throw new Error(`Substack RSS feed returned HTTP ${res.status} for ${requestedUrl}${detail}`);
  }

  const xml = await res.text();
  if (!xml.includes('<item>')) {
    throw new Error(`Substack RSS feed at ${requestedUrl} contained no <item> entries.`);
  }

  const itemBlocks = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map(m => m[1]);
  const collected = [];
  const seenUrls = new Set();
  const seenNormalizedTitles = new Set();
  const seenTitleAndLength = new Set();
  const skippedGatedCounts = {};

  const searchLower = searchFilter.toLowerCase().trim();

  for (const block of itemBlocks) {
    if (collected.length >= maxItems) break;

    const rawTitle = decodeBasicXmlEntities(extractXmlTag(block, 'title')) || 'Untitled';
    const rawLink = decodeBasicXmlEntities(extractXmlTag(block, 'link'));
    const guid = decodeBasicXmlEntities(extractXmlTag(block, 'guid'));
    const creator = decodeBasicXmlEntities(extractXmlTag(block, 'dc:creator'));
    const pubDateRaw = extractXmlTag(block, 'pubDate');
    const description = decodeBasicXmlEntities(extractXmlTag(block, 'description'));
    const contentHtml = extractXmlTag(block, 'content:encoded') || description;
    const hasAudioEnclosure = /<enclosure[^>]+type=["']audio\//i.test(block);

    const canonicalUrl = cleanCanonicalUrl(rawLink || guid);
    if (!canonicalUrl || seenUrls.has(canonicalUrl)) continue;

    if (!matchesCreatorString(creator, explicitAuthorName)) continue;

    if (
      !includeAudio &&
      (hasAudioEnclosure || /^\s*\(audio\)/i.test(rawTitle) || /\/audio-?/i.test(canonicalUrl))
    ) {
      continue;
    }

    const plainText = convert(contentHtml, { wordwrap: false })
      .replace(/\s+/g, ' ')
      .trim();

    if (searchLower) {
      const hay = `${rawTitle} ${description} ${plainText}`.toLowerCase();
      if (!hay.includes(searchLower)) continue;
    }

    const rssWordCount = plainText ? plainText.split(/\s+/).length : 0;

    // Best-effort check against /api/v1/posts/<slug> for exact audience & full wordcount
    const postMeta = await probeSubstackPostMeta(canonicalUrl);
    const heuristicPaid =
      /this post is for paid subscribers|upgrade to paid/i.test(plainText);
    const heuristicSubOnly =
      /this post is for subscribers|subscribe now to keep reading|subscribers only/i.test(plainText);

    const audience =
      postMeta?.audience ||
      (heuristicPaid ? 'only_paid' : heuristicSubOnly ? 'only_subscribers' : 'everyone');
    const wordCount = postMeta?.wordCount || rssWordCount;

    if (!includeGated && isGatedAudience(audience)) {
      skippedGatedCounts[audience] = (skippedGatedCounts[audience] || 0) + 1;
      continue;
    }

    if (!includeAudio && postMeta?.type === 'podcast') {
      continue;
    }

    if (minWordCount > 0 && wordCount > 0 && wordCount < minWordCount) {
      continue;
    }

    let charLength = plainText.length;
    if (verifyCharLength) {
      charLength = await probeArticleCharLength(canonicalUrl);
    }

    const baseTitleClean = rawTitle
      .replace(/^\s*\(audio\)\s*/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');

    if (/^\s*\(audio\)/i.test(rawTitle) && seenNormalizedTitles.has(baseTitleClean)) {
      continue;
    }

    const lengthFingerprint = `${baseTitleClean}:${wordCount || charLength}`;
    if (seenTitleAndLength.has(lengthFingerprint)) {
      continue;
    }

    seenUrls.add(canonicalUrl);
    seenNormalizedTitles.add(baseTitleClean);
    seenTitleAndLength.add(lengthFingerprint);

    let isoDate = new Date().toISOString().slice(0, 10);
    if (pubDateRaw) {
      const parsedDate = new Date(pubDateRaw);
      if (!isNaN(parsedDate.getTime())) {
        isoDate = parsedDate.toISOString().slice(0, 10);
      }
    }

    const slugMatch = canonicalUrl.match(/\/p\/([^/?#]+)/i);
    const postId = postMeta?.id || (slugMatch ? slugMatch[1] : canonicalUrl);

    collected.push({
      id: postId,
      title: rawTitle,
      subtitle: description && description !== rawTitle ? description.slice(0, 140) : '',
      url: canonicalUrl,
      date: isoDate,
      wordCount,
      charLength,
      audience,
      authorName: creator || explicitAuthorName || effectiveHost.split('.')[0],
      sourceMode: 'rss-feed'
    });
  }

  const skippedSummary = formatGatedSkipSummary(skippedGatedCounts);
  if (skippedSummary) {
    console.log(
      `ℹ️ Skipped ${skippedSummary} in RSS feed (pass --include-paid or --include-gated to include them).`
    );
  }

  return { posts: collected, resolvedHost: effectiveHost };
}

async function main() {
  const targetInput = positional.join(' ').trim();
  if (!targetInput && !explicitAuthorName) {
    console.log(`Usage:
  bun fetch-substack-urls.js conradblack --author="Conrad Black" --limit=10 --min-words=300 --overwrite
  bun fetch-substack-urls.js www.thefp.com --author="Nellie Bowles" --overwrite
  bun fetch-substack-urls.js bigtechnology.com --limit=10 --overwrite

Options:
  --author="Name"       Filter multi-author publications by byline & set output slug
  --search="Term"       Optional Substack search filter (e.g. --search="Trump Doctrine")
  --any-author          Disable strict byline filtering even when --author is set
  --limit=N             Number of recent public columns to fetch (default: ${DEFAULT_LIMIT})
  --min-words=N         Skip short notes/teasers under N words (default: ${DEFAULT_MIN_WORDS})
  --page-size=N         Archive API page size, 1-${MAX_PAGE_SIZE} (default: ${DEFAULT_PAGE_SIZE})
  --rss                 Skip /api/v1/archive and read the publication's RSS /feed directly
  --include-paid        Include gated posts ('only_paid', 'only_subscribers', 'founding')
  --include-gated       Alias for --include-paid
  --include-audio       Include '(Audio)' or podcast posts (skipped by default)
  --probe-chars         Fetch each page to log exact extracted HTML character length
  --out=FILE            Custom output file (default: <author-slug>-urls.txt)
  --overwrite           Replace the output file instead of appending`);
    process.exit(1);
  }

  const host = resolveSubstackHost(targetInput || explicitAuthorName);
  let posts = [];
  let activeSourceLabel = `https://${host}/archive`;

  if (forceRss) {
    const rssRes = await fetchSubstackRssFeed(host, limit, minWords);
    posts = rssRes.posts;
    activeSourceLabel = `https://${rssRes.resolvedHost}/feed (RSS)`;
  } else {
    console.log(
      `\n📡 Querying Substack archive API at: https://${host}/api/v1/archive (cursor paging, pageSize=${pageSize})${
        explicitAuthorName ? ` [Byline Filter: "${explicitAuthorName}"]` : ''
      }${searchFilter ? ` [Search: "${searchFilter}"]` : ''}...`
    );
    try {
      const apiRes = await fetchSubstackArchive(host, limit, minWords);
      posts = apiRes.posts;
      activeSourceLabel = `https://${apiRes.resolvedHost}/archive`;
    } catch (archiveErr) {
      console.warn(`\n⚠️  Archive API failed: ${archiveErr.message}`);
      const rssRes = await fetchSubstackRssFeed(host, limit, minWords);
      posts = rssRes.posts;
      activeSourceLabel = `https://${rssRes.resolvedHost}/feed (RSS fallback)`;
    }
  }

  if (posts.length === 0) {
    console.log(`⚠️ No public posts found on ${host} matching criteria.`);
    process.exit(0);
  }

  const resolvedAuthor = explicitAuthorName || posts[0].authorName || host;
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
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('#'))
        .forEach(u => existingUrls.add(cleanCanonicalUrl(u)));
    } catch (_) {}
  }

  const newPosts = posts.filter(p => !existingUrls.has(p.url));
  if (newPosts.length === 0) {
    console.log(
      `ℹ️ Fetched ${posts.length} recent column(s) from ${host}, but all are already in ${path.basename(outputFilePath)} (use --overwrite to replace).`
    );
    process.exit(0);
  }

  const linesToWrite = [];
  if (!existingContent || overwriteFile) {
    linesToWrite.push(
      `# Substack Training URLs for ${resolvedAuthor} (${new Date().toISOString().slice(0, 10)})`,
      `# Source: ${activeSourceLabel} (min-words: ${minWords}, public-only: ${!includeGated})`,
      `# Delete or '#' comment out any unsuitable URL lines before running grow-verse-profile.js`,
      ``
    );
  } else {
    linesToWrite.push(
      ``,
      `# Appended Substack slice (${new Date().toISOString().slice(0, 10)})`
    );
  }

  console.log(`\n🔎 Retrieved ${newPosts.length} unique column(s) for ${resolvedAuthor}:\n`);

  newPosts.forEach((p, idx) => {
    const subLabel = p.subtitle ? ` — ${p.subtitle}` : '';
    const metrics = [
      `id:${p.id}`,
      `by:${p.authorName}`,
      p.wordCount ? `${p.wordCount}w` : null,
      p.charLength ? `${p.charLength} chars` : null,
      p.audience !== 'everyone' ? p.audience : 'public',
      p.sourceMode === 'rss-feed' ? 'rss' : null
    ]
      .filter(Boolean)
      .join(', ');

    console.log(
      `  ${idx + 1}. [${p.date}] ${p.title}${subLabel} (${metrics})\n     ${p.url}`
    );

    linesToWrite.push(`# [${p.date}] ${p.title}${subLabel} (${metrics})`);
    linesToWrite.push(p.url);
  });

  const payload = linesToWrite.join('\n') + '\n';
  if (overwriteFile) {
    await fs.writeFile(outputFilePath, payload, 'utf8');
  } else {
    await fs.appendFile(outputFilePath, payload, 'utf8');
  }

  console.log(`\n======================================================================`);
  console.log(`✅ ${overwriteFile ? 'Wrote' : 'Appended'} ${newPosts.length} canonical Substack URL(s) to: ${outputFilePath}`);
  console.log(`👉 Train profile with:`);
  console.log(`   bun grow-verse-profile.js --author="${resolvedAuthor}" --urls-file=${path.basename(outputFilePath)}`);
  console.log(`======================================================================\n`);
}

main().catch(err => {
  console.error('Fatal error in fetch-substack-urls:', err.message);
  process.exit(1);
});
