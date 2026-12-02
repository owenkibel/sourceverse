import fs from 'fs/promises';
import path from 'path';
import { firefox } from 'playwright';

const DEFAULT_LIMIT = 10;
const DEFAULT_MIN_WORDS = 150;
const DEFAULT_MAX_PAGES = 15;
const DEFAULT_PAGE_COUNT = 40;
const DEFAULT_DELAY_MS = 250;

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
let delayMs = DEFAULT_DELAY_MS;
let customOutFile = null;
let explicitAuthorName = null;
let overwriteFile = false;
let usePlaywrightDiscovery = false;
let includeReplies = true;
let verbose = false;
const positional = [];

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg.startsWith('--limit=')) {
    limit = Math.max(1, parseInt(arg.split('=')[1], 10) || DEFAULT_LIMIT);
  } else if (arg.startsWith('--min-words=')) {
    minWords = Math.max(0, parseInt(arg.split('=')[1], 10) || 0);
  } else if (arg.startsWith('--max-pages=')) {
    maxPages = Math.max(1, parseInt(arg.split('=')[1], 10) || DEFAULT_MAX_PAGES);
  } else if (arg.startsWith('--delay=')) {
    delayMs = Math.max(0, parseInt(arg.split('=')[1], 10) || DEFAULT_DELAY_MS);
  } else if (arg.startsWith('--out=')) {
    customOutFile = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--author=')) {
    explicitAuthorName = arg.split('=').slice(1).join('=').trim();
  } else if (arg === '--overwrite' || arg === '--replace') {
    overwriteFile = true;
  } else if (arg === '--browser' || arg === '--playwright') {
    usePlaywrightDiscovery = true;
  } else if (arg === '--no-replies') {
    includeReplies = false;
  } else if (arg === '--verbose' || arg === '-v') {
    verbose = true;
  } else if (!arg.startsWith('-')) {
    positional.push(arg);
  }
}

function resolveXHandle(input) {
  const clean = (input || '').trim();
  if (!clean) return null;

  const urlMatch = clean.match(/(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})/i);
  if (urlMatch) return urlMatch[1];

  return clean.replace(/^@/, '').split(/[/?#]/)[0].trim();
}

function extractFxArticle(t) {
  const art = t?.article;
  if (!art) return null;

  const title = String(art.title || '').trim();
  let body = '';

  if (typeof art.full_text === 'string' && art.full_text.trim().length > 0) {
    body = art.full_text.trim();
  } else if (typeof art.text === 'string' && art.text.trim().length > 0) {
    body = art.text.trim();
  } else if (Array.isArray(art.content?.blocks)) {
    body = art.content.blocks
      .map((b) => String(b?.text || '').trim())
      .filter(Boolean)
      .join('\n\n');
  } else if (art.preview_text) {
    body = String(art.preview_text).trim();
  }

  return body ? { title, body } : null;
}

function extractTweetText(t) {
  const art = extractFxArticle(t);
  const candidates = [
    typeof t?.raw_text === 'string' ? t.raw_text : t?.raw_text?.text,
    t?.text,
    t?.full_text
  ]
    .filter((s) => typeof s === 'string')
    .map((s) => s.trim());

  const stdText = candidates.sort((a, b) => b.length - a.length)[0] || '';

  if (art && art.body.length > stdText.length) {
    return {
      text: art.body,
      title: art.title || stdText.slice(0, 75),
      kind: 'x-article'
    };
  }
  const firstLine = stdText.split('\n')[0].replace(/\s+/g, ' ').trim();
  const snippetTitle = firstLine.length > 72 ? `${firstLine.slice(0, 72)}...` : firstLine;
  return {
    text: stdText,
    title: snippetTitle || 'X Post',
    kind: 'x-post'
  };
}

function countWords(text) {
  const clean = String(text || '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    cleanText: clean,
    charLength: clean.length,
    wordCount: clean ? clean.split(/\s+/).length : 0
  };
}

function getStatusId(t) {
  return String(t?.id || t?.id_str || t?.rest_id || '').trim();
}

function getHandle(t) {
  return String(
    t?.author?.screen_name || t?.user_screen_name || t?.author?.handle || ''
  ).toLowerCase();
}

function getReplyingToStatus(t) {
  const raw =
    t?.replying_to_status ||
    t?.replyingToStatus ||
    t?.replying_to?.status ||
    t?.replying_to?.id ||
    t?.in_reply_to_status_id_str ||
    '';
  return String(raw).trim() || null;
}

function getReplyingToHandle(t) {
  const raw =
    t?.replying_to ||
    t?.replying_to_user ||
    t?.in_reply_to_screen_name ||
    '';
  return typeof raw === 'string' ? raw.replace(/^@/, '').toLowerCase() : '';
}

function extractStringCursor(data) {
  const candidates = [
    data?.cursor?.bottom,
    data?.next_cursor,
    typeof data?.cursor === 'string' ? data.cursor : null,
    data?.pagination?.next_cursor
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim();
    }
  }
  return null;
}

async function fetchJsonWithRetry(url, label = 'FxTwitter', maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Sourceverse-X-Fetcher/2.0',
          'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(15000)
      });

      if (res.ok) {
        const data = await res.json();
        return { ok: true, status: res.status, data };
      }

      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < maxRetries) {
        const waitMs = res.status === 429 ? 2500 * (attempt + 1) : 1000 * (attempt + 1);
        if (verbose) {
          console.log(`   ⏳ [${label}] HTTP ${res.status} on ${url}; retrying in ${waitMs}ms...`);
        }
        await sleep(waitMs);
        continue;
      }

      const errSnippet = (await res.text().catch(() => '')).slice(0, 180);
      return { ok: false, status: res.status, data: null, error: errSnippet };
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      return { ok: false, status: 0, data: null, error: err.message };
    }
  }
  return { ok: false, status: 0, data: null, error: 'retries exhausted' };
}

function packSingleTweet(t, handle, fallbackId) {
  const extracted = extractTweetText(t);
  if (!extracted.text) return null;
  const id = getStatusId(t) || fallbackId;
  return {
    rootId: id,
    tailId: id,
    allIds: [id],
    authorName: t.author?.name || explicitAuthorName || handle,
    handle: t.author?.screen_name || handle,
    createdAt: t.created_at || t.createdAt || null,
    title: extracted.title,
    text: extracted.text,
    kind: extracted.kind
  };
}

// Enrich a status via /2/thread/:id (upward) or /2/conversation/:id (downward self-thread) or /2/status/:id
async function hydrateStatusOrThread(handle, statusId, rawTweet = null, forceHydrate = false) {
  const targetHandle = handle.toLowerCase();

  // Fast-path: if rawTweet from timeline is already a standalone non-reply, non-article tweet
  // with no thread signals and no truncation, avoid 1-3 extra API calls unless forced
  if (rawTweet && !forceHydrate) {
    const rawHandle = getHandle(rawTweet);
    if (rawHandle && rawHandle !== targetHandle) return null;

    const replyToStatus = getReplyingToStatus(rawTweet);
    const replyToHandle = getReplyingToHandle(rawTweet);
    const extracted = extractTweetText(rawTweet);
    const { wordCount } = countWords(extracted.text);

    const looksLikeThreadCue =
      Boolean(replyToStatus) ||
      /\b1\/\d+|\b1\/|\bthread\b|🧵|👇/i.test(extracted.text) ||
      (rawTweet.replies > 0 && wordCount >= Math.max(25, Math.floor(minWords * 0.25)));
    const needsArticleHydration =
      Boolean(rawTweet.article) && !rawTweet.article.full_text && !Array.isArray(rawTweet.article.content?.blocks);

    // If replying to someone else and --no-replies is active, drop immediately
    if (!includeReplies && replyToHandle && replyToHandle !== targetHandle) {
      return { skippedReason: 'reply-to-other', wordCount };
    }

    // Standalone long post already fully present in timeline payload
    if (!looksLikeThreadCue && !needsArticleHydration && wordCount >= minWords) {
      return packSingleTweet(rawTweet, handle, statusId);
    }

    // Short standalone non-thread post (no replies, not a reply, no article) -> skip network call
    if (!looksLikeThreadCue && !needsArticleHydration && wordCount < minWords) {
      return packSingleTweet(rawTweet, handle, statusId);
    }
  }

  // 1. Try /2/thread/:id (unrolls self-threads cleanly)
  const threadRes = await fetchJsonWithRetry(
    `https://api.fxtwitter.com/2/thread/${statusId}`,
    'thread',
    1
  );
  if (threadRes.ok && threadRes.data) {
    const parts = threadRes.data.thread || threadRes.data.tweets || threadRes.data.statuses || [];
    if (parts.length > 1) {
      const root = parts[0];
      const rootHandle = getHandle(root);
      const isReplyToOther = Boolean(rootHandle && rootHandle !== targetHandle);

      if (isReplyToOther && !includeReplies) {
        return { skippedReason: 'reply-to-other', wordCount: 0 };
      }

      const sameAuthorParts = parts.filter((p) => getHandle(p) === targetHandle);
      if (sameAuthorParts.length > 0) {
        // If replying to another user, keep only contiguous posts by targetHandle (typically the long reply itself)
        const firstPart = sameAuthorParts[0];
        const lastPart = sameAuthorParts[sameAuthorParts.length - 1];
        const rootId = getStatusId(firstPart) || statusId;
        const tailId = getStatusId(lastPart) || statusId;
        const allIds = sameAuthorParts.map(getStatusId).filter(Boolean);

        const combinedText = sameAuthorParts
          .map((p) => extractTweetText(p).text)
          .filter(Boolean)
          .join('\n\n');

        const rootMeta = extractTweetText(firstPart);
        return {
          rootId,
          tailId,
          allIds,
          authorName: firstPart.author?.name || explicitAuthorName || handle,
          handle: firstPart.author?.screen_name || handle,
          createdAt: firstPart.created_at || firstPart.createdAt || null,
          title: rootMeta.title,
          text: combinedText,
          kind:
            rootMeta.kind === 'x-article'
              ? 'x-article'
              : sameAuthorParts.length > 1
              ? `x-thread(${sameAuthorParts.length})`
              : isReplyToOther
              ? 'x-reply'
              : 'x-post'
        };
      }
    }
  }

  // 2. If rawTweet looks like a thread starter (tweet #1 with replies), try /2/conversation/:id for downward self-replies
  const rawReplies = Number(rawTweet?.replies || 0);
  if (rawReplies > 0) {
    const convRes = await fetchJsonWithRetry(
      `https://api.fxtwitter.com/2/conversation/${statusId}`,
      'conversation',
      1
    );
    if (convRes.ok && convRes.data) {
      const mainStatus = convRes.data.status || convRes.data.tweet || rawTweet;
      const replies = convRes.data.replies || convRes.data.results || [];
      const selfReplies = (Array.isArray(replies) ? replies : [])
        .map((r) => r.status || r.tweet || r)
        .filter((r) => getHandle(r) === targetHandle && getStatusId(r) !== statusId);

      if (mainStatus && getHandle(mainStatus) === targetHandle && selfReplies.length > 0) {
        const chain = [mainStatus, ...selfReplies];
        const lastPart = chain[chain.length - 1];
        const rootMeta = extractTweetText(mainStatus);
        return {
          rootId: getStatusId(mainStatus) || statusId,
          tailId: getStatusId(lastPart) || statusId,
          allIds: chain.map(getStatusId).filter(Boolean),
          authorName: mainStatus.author?.name || explicitAuthorName || handle,
          handle: mainStatus.author?.screen_name || handle,
          createdAt: mainStatus.created_at || mainStatus.createdAt || null,
          title: rootMeta.title,
          text: chain.map((p) => extractTweetText(p).text).filter(Boolean).join('\n\n'),
          kind: `x-thread(${chain.length})`
        };
      }
    }
  }

  // 3. Single status / X Article lookup via API v2 first, legacy v1 fallback
  for (const ep of [
    `https://api.fxtwitter.com/2/status/${statusId}`,
    `https://api.fxtwitter.com/${handle}/status/${statusId}`
  ]) {
    const res = await fetchJsonWithRetry(ep, 'status', 1);
    if (!res.ok || !res.data) continue;
    const t = res.data.status || res.data.tweet || res.data;
    if (!t) continue;

    const postHandle = getHandle(t);
    if (postHandle && postHandle !== targetHandle) return null;

    const packed = packSingleTweet(t, handle, statusId);
    if (packed) return packed;
  }

  // Fallback to rawTweet if hydration endpoints errored
  if (rawTweet) return packSingleTweet(rawTweet, handle, statusId);
  return null;
}

// Primary Discovery: FxTwitter v2 /2/profile/:handle/articles + /2/profile/:handle/statuses
async function discoverTimelineViaFxApi(handle, maxCandidates = 200) {
  const candidates = [];
  const seenIds = new Set();
  const targetHandle = handle.toLowerCase();

  // 1. Fetch dedicated X Articles tab first (highest-signal long-form content)
  const articlesUrl = `https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}/articles?count=20`;
  const artRes = await fetchJsonWithRetry(articlesUrl, 'profile/articles', 1);
  if (artRes.ok && artRes.data) {
    const artList =
      artRes.data.results ||
      artRes.data.statuses ||
      artRes.data.articles ||
      artRes.data.tweets ||
      [];
    if (Array.isArray(artList) && artList.length > 0) {
      let added = 0;
      for (const item of artList) {
        const t = item.status || item.tweet || item;
        const id = getStatusId(t);
        if (!id || seenIds.has(id)) continue;
        const itemHandle = getHandle(t);
        if (itemHandle && itemHandle !== targetHandle) continue;
        seenIds.add(id);
        candidates.push({ id, rawTweet: t, fromArticles: true });
        added++;
      }
      if (added > 0) {
        console.log(`   📰 Found ${added} X Article(s) via /2/profile/${handle}/articles.`);
      }
    }
  } else if (verbose && artRes.status && artRes.status !== 404) {
    console.log(`   ℹ️  /2/profile/${handle}/articles returned HTTP ${artRes.status} (${artRes.error || 'no detail'})`);
  }

  // 2. Paginate /2/profile/:handle/statuses using strict string cursor.bottom
  let cursor = null;
  const seenCursors = new Set();
  let pagesFetched = 0;

  for (let page = 0; page < maxPages && candidates.length < maxCandidates; page++) {
    if (page > 0 && delayMs > 0) await sleep(delayMs);

    const url = new URL(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}/statuses`);
    url.searchParams.set('count', String(DEFAULT_PAGE_COUNT));
    if (cursor) url.searchParams.set('cursor', cursor);

    const res = await fetchJsonWithRetry(url.toString(), `profile/statuses p${page + 1}`, 2);
    if (!res.ok || !res.data) {
      console.warn(
        `   ⚠️  FxTwitter /2/profile/${handle}/statuses stopped on page ${page + 1}: HTTP ${res.status || 'ERR'}${
          res.error ? ` (${res.error})` : ''
        }`
      );
      break;
    }

    pagesFetched++;
    const data = res.data;
    const list =
      data.results ||
      data.statuses ||
      data.tweets ||
      data.timeline ||
      (Array.isArray(data.data) ? data.data : []);

    if (!Array.isArray(list) || list.length === 0) break;

    let addedThisPage = 0;
    for (const item of list) {
      const t = item.status || item.tweet || item;
      if (t.retweeted_status || t.repost || /^RT @/i.test(t.text || '')) continue;
      const itemHandle = getHandle(t);
      if (itemHandle && itemHandle !== targetHandle) continue;

      const id = getStatusId(t);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      candidates.push({ id, rawTweet: t, fromArticles: false });
      addedThisPage++;
    }

    const nextCursor = extractStringCursor(data);
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;

    if (addedThisPage === 0 && page >= 2) break;
  }

  if (verbose) {
    console.log(`   📄 Scanned ${pagesFetched} FxTwitter timeline page(s) -> ${candidates.length} author candidate(s).`);
  }

  return candidates;
}

// Fallback Discovery: Scroll https://x.com/:handle in Headless Firefox
// Note: Logged-out X caps profiles to ~5-10 high-like posts (not chronological).
async function discoverTimelineViaPlaywright(handle, scrollPasses = 8) {
  console.log(`   🌐 Scanning https://x.com/${handle} via headless Firefox for status IDs...`);
  console.log(`   ⚠️  Note: Logged-out x.com only exposes ~5-10 popular posts (not a chronological feed).`);
  const browser = await firefox.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`https://x.com/${handle}`, {
      waitUntil: 'domcontentloaded',
      timeout: 25000
    });
    await page.waitForTimeout(2500);

    const discoveredIds = new Set();
    const handleLower = handle.toLowerCase();

    for (let i = 0; i < scrollPasses; i++) {
      const idsOnScreen = await page.evaluate((targetHandle) => {
        const links = Array.from(document.querySelectorAll('a[href*="/status/"]'));
        const results = [];
        for (const a of links) {
          const href = a.getAttribute('href') || '';
          const m = href.match(/^\/([A-Za-z0-9_]+)\/status\/(\d+)/);
          if (m && m[1].toLowerCase() === targetHandle) {
            results.push(m[2]);
          }
        }
        return results;
      }, handleLower);

      idsOnScreen.forEach((id) => discoveredIds.add(id));
      await page.evaluate(() => window.scrollBy(0, 1400));
      await page.waitForTimeout(900);
    }

    await context.close();
    return [...discoveredIds].map((id) => ({ id, rawTweet: null, fromArticles: false }));
  } finally {
    await browser.close();
  }
}

async function main() {
  const targetInput = positional.join(' ').trim();
  if (!targetInput) {
    console.log(`Usage:
  bun fetch-x-urls.js brivael --author="Brivael Le Pogam" --min-words=100 --overwrite
  bun fetch-x-urls.js NoahCRothman --author="Noah Rothman" --min-words=80 --verbose --overwrite

Options:
  --author="Name"   Author name for profile & output filename
  --min-words=N     Minimum word count for long X posts/threads/articles (default: ${DEFAULT_MIN_WORDS})
  --limit=N         Max qualifying long X URLs to collect (default: ${DEFAULT_LIMIT})
  --max-pages=N     Max FxTwitter timeline pages to scan (default: ${DEFAULT_MAX_PAGES})
  --delay=N         Polite delay in ms between paginated API requests (default: ${DEFAULT_DELAY_MS})
  --no-replies      Exclude long replies made under other users' posts
  --verbose, -v     Log per-status skips, page counts, and API diagnostics
  --out=FILE        Custom output file (default: <author-slug>-x-urls.txt)
  --browser         Force Playwright profile scroll (limited by X logged-out cap)
  --overwrite       Replace the output file instead of appending`);
    process.exit(1);
  }

  const handle = resolveXHandle(targetInput);
  console.log(
    `\n📡 Scanning X account @${handle} for long posts, threads & X Articles (min-words: ${minWords}, max-pages: ${maxPages})...`
  );

  let candidates = [];
  if (!usePlaywrightDiscovery) {
    candidates = await discoverTimelineViaFxApi(handle, Math.max(limit * 20, 180));
  }
  if (candidates.length === 0) {
    candidates = await discoverTimelineViaPlaywright(handle, 10);
  }

  if (candidates.length === 0) {
    console.log(`⚠️ Could not discover recent statuses for @${handle}.`);
    process.exit(0);
  }

  console.log(`   🔍 Evaluating ${candidates.length} candidate status(es) authored by @${handle}...`);

  const collected = [];
  const seenStatusIds = new Set();
  const seenRootIds = new Set();
  let skippedShortCount = 0;
  let skippedReplyCount = 0;
  let longestSeenWords = 0;

  for (const cand of candidates) {
    if (collected.length >= limit) break;
    if (seenStatusIds.has(cand.id)) continue;

    const enriched = await hydrateStatusOrThread(
      handle,
      cand.id,
      cand.rawTweet,
      cand.fromArticles
    );

    if (!enriched) continue;
    if (enriched.skippedReason === 'reply-to-other') {
      skippedReplyCount++;
      seenStatusIds.add(cand.id);
      continue;
    }
    if (!enriched.text) continue;

    if (seenRootIds.has(enriched.rootId)) {
      seenStatusIds.add(cand.id);
      (enriched.allIds || []).forEach((id) => seenStatusIds.add(id));
      continue;
    }

    seenRootIds.add(enriched.rootId);
    seenStatusIds.add(cand.id);
    seenStatusIds.add(enriched.rootId);
    seenStatusIds.add(enriched.tailId);
    (enriched.allIds || []).forEach((id) => seenStatusIds.add(id));

    const { wordCount, charLength } = countWords(enriched.text);
    if (wordCount > longestSeenWords) longestSeenWords = wordCount;

    if (minWords > 0 && wordCount < minWords) {
      skippedShortCount++;
      if (verbose) {
        console.log(`   [skip] short(${wordCount}w) | ${enriched.title} | https://x.com/${enriched.handle}/status/${enriched.tailId}`);
      }
      continue;
    }

    let isoDate = new Date().toISOString().slice(0, 10);
    if (enriched.createdAt) {
      const d = new Date(enriched.createdAt);
      if (!isNaN(d.getTime())) isoDate = d.toISOString().slice(0, 10);
    }

    collected.push({
      rootId: enriched.rootId,
      tailId: enriched.tailId,
      url: `https://x.com/${enriched.handle}/status/${enriched.tailId}`,
      date: isoDate,
      title: enriched.title.replace(/\s+/g, ' ').trim(),
      wordCount,
      charLength,
      kind: enriched.kind,
      authorName: explicitAuthorName || enriched.authorName || handle
    });
  }

  if (skippedShortCount > 0 || skippedReplyCount > 0) {
    const parts = [];
    if (skippedShortCount > 0) parts.push(`${skippedShortCount} short (<${minWords}w, max seen: ${longestSeenWords}w)`);
    if (skippedReplyCount > 0) parts.push(`${skippedReplyCount} reply-to-other`);
    console.log(`   ℹ️ Discarded: ${parts.join(', ')}.`);
  }

  if (collected.length === 0) {
    console.log(
      `⚠️ No X posts on @${handle} met --min-words=${minWords} (longest post seen: ${longestSeenWords}w). Try lowering --min-words or increasing --max-pages.`
    );
    process.exit(0);
  }

  const resolvedAuthor = explicitAuthorName || collected[0].authorName || handle;
  const fileSlug = slugify(resolvedAuthor);
  const outputFilePath = path.resolve(
    process.cwd(),
    customOutFile || `${fileSlug}-x-urls.txt`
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
        .forEach((u) => existingUrls.add(u));
    } catch (_) {}
  }

  const newPosts = collected.filter((p) => !existingUrls.has(p.url));
  if (newPosts.length === 0) {
    console.log(
      `ℹ️ Found ${collected.length} qualifying X post(s), but all are already in ${path.basename(outputFilePath)} (use --overwrite to replace).`
    );
    process.exit(0);
  }

  const linesToWrite = [];
  if (!existingContent || overwriteFile) {
    linesToWrite.push(
      `# X (Twitter) Long-Form Training URLs for ${resolvedAuthor} (@${handle}) (${new Date().toISOString().slice(0, 10)})`,
      `# Source: https://x.com/${handle} (min-words: ${minWords})`,
      `# Delete or '#' comment out any unsuitable URL lines before running grow-verse-profile.js`,
      ``
    );
  } else {
    linesToWrite.push(
      ``,
      `# Appended X slice (${new Date().toISOString().slice(0, 10)})`
    );
  }

  console.log(`\n🔎 Retrieved ${newPosts.length} long-form X post(s) for ${resolvedAuthor} (@${handle}):\n`);

  newPosts.forEach((p, idx) => {
    const idLabel = p.tailId !== p.rootId ? `root:${p.rootId}->tail:${p.tailId}` : `id:${p.rootId}`;
    const metrics = [idLabel, `${p.wordCount}w`, `${p.charLength} chars`, p.kind].join(', ');
    console.log(`  ${idx + 1}. [${p.date}] ${p.title} (${metrics})\n     ${p.url}`);
    linesToWrite.push(`# [${p.date}] ${p.title} (${metrics})`);
    linesToWrite.push(p.url);
  });

  const payload = linesToWrite.join('\n') + '\n';
  if (overwriteFile) {
    await fs.writeFile(outputFilePath, payload, 'utf8');
  } else {
    await fs.appendFile(outputFilePath, payload, 'utf8');
  }

  console.log(`\n======================================================================`);
  console.log(`✅ ${overwriteFile ? 'Wrote' : 'Appended'} ${newPosts.length} long-form X URL(s) to: ${outputFilePath}`);
  console.log(`👉 Train dedicated X profile with:`);
  console.log(`   bun grow-verse-profile.js --author="${resolvedAuthor} X" --urls-file=${path.basename(outputFilePath)}`);
  console.log(`======================================================================\n`);
}

main().catch((err) => {
  console.error('Fatal error in fetch-x-urls:', err.message);
  process.exit(1);
});