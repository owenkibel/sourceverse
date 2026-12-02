import fs from 'fs/promises';
import path from 'path';
import { firefox } from 'playwright';

const DEFAULT_LIMIT = 10;
const DEFAULT_MIN_WORDS = 150;
const DEFAULT_MAX_PAGES = 15;
const DEFAULT_MAX_ARTICLE_PAGES = 5;
const DEFAULT_PAGE_COUNT = 40;
const DEFAULT_DELAY_MS = 250;

const EN_STOP_RE =
  /\b(?:the|and|that|with|this|from|have|they|their|which|about|would|there|what|why|who|not|but|for|are|was|were|into|your|our|will|can|its|has|been)\b/gi;
const FR_STOP_RE =
  /\b(?:le|la|les|de|du|des|un|une|et|au|aux|en|ce|cet|cette|ces|que|qui|dans|pour|pas|sur|avec|mais|sont|nous|vous|tout|tous|toutes|plus|pourquoi|comme|être|avoir|est|fait|par|son|sa|ses|leur|leurs|aussi|entre|contre|sans)\b/gi;
const FR_ELISION_RE = /(?:^|[\s(])(?:l|d|c|n|s|j|qu)['’][a-zàâéèêëîïôùûç]/gi;
const FR_ACCENT_RE = /[éèêëàâùûçôîïœæ]/gi;
const PLACEHOLDER_LANGS = new Set(['und', 'zxx', 'qme', 'qht', 'art', 'qam', 'qst']);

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
let targetLang = null;
let commentOtherLang = false;
let postsOnly = false;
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
  } else if (arg.startsWith('--lang=')) {
    targetLang = arg.split('=')[1].trim().toLowerCase() || null;
  } else if (arg === '--comment-other-lang' || arg === '--comment-non-lang') {
    commentOtherLang = true;
  } else if (arg === '--posts-only' || arg === '--no-articles') {
    postsOnly = true;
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
  } else if (Array.isArray(art.content?.blocks) && art.content.blocks.length > 0) {
    body = art.content.blocks
      .map((b) => String(b?.text || '').trim())
      .filter(Boolean)
      .join('\n\n');
  }

  if (!body && art.preview_text) {
    body = String(art.preview_text).trim();
  }

  return body ? { title, body } : null;
}

function isXArticleTweet(t) {
  if (t?.article && (extractFxArticle(t) || t.article.title || t.article.id)) {
    return true;
  }
  const txt = String(t?.text || t?.full_text || '');
  return /^\s*https?:\/\/(?:x\.com|twitter\.com)\/i\/article\/\d+/i.test(txt);
}

function hasFullArticleBody(t) {
  const art = extractFxArticle(t);
  if (!art) return false;
  const hasRichSource =
    (typeof t?.article?.full_text === 'string' && t.article.full_text.trim().length > 0) ||
    (typeof t?.article?.text === 'string' && t.article.text.trim().length > 0) ||
    (Array.isArray(t?.article?.content?.blocks) &&
      t.article.content.blocks.some((b) => String(b?.text || '').trim().length > 0));
  if (!hasRichSource) return false;
  return countWords(art.body).wordCount >= Math.max(minWords, 50);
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

// Zero-dependency language detector tailored to X Articles (whose wrapper tweet often has lang="zxx"/"und")
function detectLanguage(text, apiLang = null) {
  const cleanApi = typeof apiLang === 'string' ? apiLang.toLowerCase().trim() : '';

  if (cleanApi && !PLACEHOLDER_LANGS.has(cleanApi) && cleanApi !== 'en' && cleanApi !== 'fr') {
    return cleanApi;
  }

  const sample = String(text || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .slice(0, 4000);

  const enHits = (sample.match(EN_STOP_RE) || []).length;
  const frHits = (sample.match(FR_STOP_RE) || []).length;
  const frElisions = (sample.match(FR_ELISION_RE) || []).length;
  const frAccents = (sample.match(FR_ACCENT_RE) || []).length;
  const frScore = frHits + frElisions + Math.floor(frAccents / 3);

  if (enHits + frScore >= 4) {
    if (frScore > enHits * 1.15) return 'fr';
    if (enHits > frScore * 1.15) return 'en';
  }

  if (cleanApi === 'en' || cleanApi === 'fr') {
    return cleanApi;
  }

  return frScore > enHits ? 'fr' : 'en';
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
  if (typeof raw === 'string') return raw.replace(/^@/, '').toLowerCase().trim();
  if (raw && typeof raw === 'object') {
    return String(raw.screen_name || raw.handle || raw.username || '')
      .replace(/^@/, '')
      .toLowerCase()
      .trim();
  }
  return '';
}

function getLeadingMentions(text) {
  const mentions = [];
  let rest = String(text || '').trimStart();
  const re = /^@([A-Za-z0-9_]{1,15})\b\s*/;
  while (true) {
    const m = rest.match(re);
    if (!m) break;
    mentions.push(m[1].toLowerCase());
    rest = rest.slice(m[0].length);
  }
  return mentions;
}

// True when a follow-up reply is directed to another @handle (via API metadata or leading @mention)
function isAddressedToOtherHandle(t, targetHandle) {
  const target = String(targetHandle || '').toLowerCase();
  if (!target) return false;

  const replyToHandle = getReplyingToHandle(t);
  if (replyToHandle && replyToHandle !== target) return true;

  const leadingMentions = getLeadingMentions(extractTweetText(t).text);
  if (leadingMentions.some((m) => m !== target)) return true;

  return false;
}

// Build a strict chronological self-thread chain rooted at parts[0].
// - Pins X Articles to their canonical root post (never merges replies underneath).
// - Filters out follow-up replies addressed to other @handles or replying outside the self-chain.
function filterStrictSelfThreadParts(parts, targetHandle) {
  const target = String(targetHandle || '').toLowerCase();
  if (!Array.isArray(parts) || parts.length === 0) return [];

  const root = parts[0];
  if (getHandle(root) !== target) return [];

  const rootId = getStatusId(root);
  const kept = [root];
  const keptIds = new Set(rootId ? [rootId] : []);

  if (isXArticleTweet(root)) {
    return kept;
  }

  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (!p || getHandle(p) !== target) continue;
    if (isAddressedToOtherHandle(p, target)) continue;

    const parentId = getReplyingToStatus(p);
    if (parentId && keptIds.size > 0 && !keptIds.has(parentId)) {
      continue;
    }

    const pid = getStatusId(p);
    if (pid && keptIds.has(pid)) continue;
    kept.push(p);
    if (pid) keptIds.add(pid);
  }

  return kept;
}

function sortByStatusIdAsc(list) {
  return [...list].sort((a, b) => {
    const idA = getStatusId(a);
    const idB = getStatusId(b);
    if (/^\d+$/.test(idA) && /^\d+$/.test(idB)) {
      return BigInt(idA) < BigInt(idB) ? -1 : BigInt(idA) > BigInt(idB) ? 1 : 0;
    }
    return 0;
  });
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
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Sourceverse-X-Fetcher/2.3',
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

function packSingleTweet(t, handle, fallbackId, extraAllIds = []) {
  const extracted = extractTweetText(t);
  if (!extracted.text) return null;
  const id = getStatusId(t) || fallbackId;
  return {
    rootId: id,
    tailId: id,
    allIds: [...new Set([id, ...extraAllIds.filter(Boolean)])],
    authorName: t.author?.name || explicitAuthorName || handle,
    handle: t.author?.screen_name || handle,
    createdAt: t.created_at || t.createdAt || null,
    lang: t.lang || null,
    title: extracted.title,
    text: extracted.text,
    kind: extracted.kind
  };
}

// Enrich a status via /2/thread/:id (upward), /2/conversation/:id (downward self-thread), or /2/status/:id.
// X Articles are always pinned to their canonical root status ID without merging replies.
async function hydrateStatusOrThread(handle, statusId, rawTweet = null, forceHydrate = false) {
  const targetHandle = handle.toLowerCase();
  const isKnownArticle = forceHydrate || isXArticleTweet(rawTweet);

  // Fast-path for X Articles: pin strictly to the root article without merging reader replies.
  // Only reuse rawTweet if it actually contains non-empty full article blocks (never trust empty blocks: []).
  if (isKnownArticle) {
    if (rawTweet && hasFullArticleBody(rawTweet)) {
      const rawHandle = getHandle(rawTweet);
      if (rawHandle && rawHandle !== targetHandle) return null;
      return packSingleTweet(rawTweet, handle, statusId);
    }

    let bestPacked = null;
    let bestWords = -1;

    // Try v1 /:handle/status/:id and /status/:id alongside v2 /2/status/:id;
    // do NOT short-circuit on a bare "https://x.com/i/article/..." wrapper (0 words).
    for (const ep of [
      `https://api.fxtwitter.com/${handle}/status/${statusId}`,
      `https://api.fxtwitter.com/status/${statusId}`,
      `https://api.fxtwitter.com/2/status/${statusId}`
    ]) {
      const res = await fetchJsonWithRetry(ep, 'article-status', 2);
      if (!res.ok || !res.data) continue;
      const t = res.data.status || res.data.tweet || res.data;
      if (!t) continue;
      const postHandle = getHandle(t);
      if (postHandle && postHandle !== targetHandle) return null;

      const packed = packSingleTweet(t, handle, statusId);
      if (!packed) continue;
      const wc = countWords(packed.text).wordCount;
      if (wc > bestWords) {
        bestPacked = packed;
        bestWords = wc;
      }
      if (packed.kind === 'x-article' && hasFullArticleBody(t)) {
        return packed;
      }
    }

    // Last-resort article hydration via /2/thread/:id — take ONLY the root article part (never merge replies)
    if (!bestPacked || bestPacked.kind !== 'x-article' || bestWords < Math.max(minWords, 50)) {
      const threadRes = await fetchJsonWithRetry(
        `https://api.fxtwitter.com/2/thread/${statusId}`,
        'article-thread-root',
        1
      );
      if (threadRes.ok && threadRes.data) {
        const parts = threadRes.data.thread || threadRes.data.tweets || threadRes.data.statuses || [];
        const root = parts.find((p) => getStatusId(p) === statusId && isXArticleTweet(p)) || parts[0];
        if (root && (!getHandle(root) || getHandle(root) === targetHandle)) {
          const packed = packSingleTweet(root, handle, getStatusId(root) || statusId, [statusId]);
          if (packed && countWords(packed.text).wordCount > bestWords) {
            bestPacked = packed;
            bestWords = countWords(packed.text).wordCount;
          }
        }
      }
    }

    if (bestPacked) return bestPacked;
    if (rawTweet) return packSingleTweet(rawTweet, handle, statusId);
    return null;
  }

  // Fast-path: reuse timeline payload for standalone non-reply, non-thread tweets
  if (rawTweet) {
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

    if (!includeReplies && replyToHandle && replyToHandle !== targetHandle) {
      return { skippedReason: 'reply-to-other', wordCount };
    }

    if (!looksLikeThreadCue) {
      return packSingleTweet(rawTweet, handle, statusId);
    }
  }

  // 1. Try /2/thread/:id (unrolls upward threads cleanly)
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

      if (isReplyToOther) {
        if (!includeReplies) {
          return { skippedReason: 'reply-to-other', wordCount: 0 };
        }
        // Keep only the specific long reply status by targetHandle (do not merge unrelated replies in another user's thread)
        const targetReply = parts.find(
          (p) => getStatusId(p) === statusId && getHandle(p) === targetHandle
        );
        if (targetReply) {
          const packed = packSingleTweet(targetReply, handle, statusId);
          if (packed) {
            packed.kind = packed.kind === 'x-article' ? 'x-article' : 'x-reply';
            return packed;
          }
        }
      } else {
        // Root is authored by targetHandle: pin X Articles to canonical root, or keep strict self-reply chain only
        if (isXArticleTweet(root)) {
          const packed = packSingleTweet(root, handle, getStatusId(root) || statusId, [statusId]);
          if (packed) return packed;
        }

        const strictParts = filterStrictSelfThreadParts(parts, targetHandle);
        if (strictParts.length > 0) {
          const firstPart = strictParts[0];
          const lastPart = strictParts[strictParts.length - 1];
          const rootId = getStatusId(firstPart) || statusId;
          const tailId = getStatusId(lastPart) || statusId;
          const allIds = [...new Set([statusId, ...strictParts.map(getStatusId).filter(Boolean)])];

          const combinedText = strictParts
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
            lang: firstPart.lang || rawTweet?.lang || null,
            title: rootMeta.title,
            text: combinedText,
            kind:
              rootMeta.kind === 'x-article'
                ? 'x-article'
                : strictParts.length > 1
                ? `x-thread(${strictParts.length})`
                : 'x-post'
          };
        }
      }
    }
  }

  // 2. If rawTweet looks like a non-article thread starter (tweet #1 with replies), check /2/conversation/:id
  const rawReplies = Number(rawTweet?.replies || 0);
  if (rawReplies > 0 && !isXArticleTweet(rawTweet)) {
    const convRes = await fetchJsonWithRetry(
      `https://api.fxtwitter.com/2/conversation/${statusId}`,
      'conversation',
      1
    );
    if (convRes.ok && convRes.data) {
      const mainStatus = convRes.data.status || convRes.data.tweet || rawTweet;
      if (mainStatus && getHandle(mainStatus) === targetHandle) {
        if (isXArticleTweet(mainStatus)) {
          const packed = packSingleTweet(mainStatus, handle, statusId);
          if (packed) return packed;
        }

        const rawReplyList = convRes.data.replies || convRes.data.results || [];
        const sortedReplies = sortByStatusIdAsc(
          (Array.isArray(rawReplyList) ? rawReplyList : []).map((r) => r.status || r.tweet || r)
        );
        const strictChain = filterStrictSelfThreadParts([mainStatus, ...sortedReplies], targetHandle);

        if (strictChain.length > 1) {
          const lastPart = strictChain[strictChain.length - 1];
          const rootMeta = extractTweetText(mainStatus);
          return {
            rootId: getStatusId(mainStatus) || statusId,
            tailId: getStatusId(lastPart) || statusId,
            allIds: strictChain.map(getStatusId).filter(Boolean),
            authorName: mainStatus.author?.name || explicitAuthorName || handle,
            handle: mainStatus.author?.screen_name || handle,
            createdAt: mainStatus.created_at || mainStatus.createdAt || null,
            lang: mainStatus.lang || rawTweet?.lang || null,
            title: rootMeta.title,
            text: strictChain.map((p) => extractTweetText(p).text).filter(Boolean).join('\n\n'),
            kind: `x-thread(${strictChain.length})`
          };
        }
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

  if (rawTweet) return packSingleTweet(rawTweet, handle, statusId);
  return null;
}

// Primary Discovery: Paginated /2/profile/:handle/articles + paginated /2/profile/:handle/statuses
async function discoverTimelineViaFxApi(handle, maxCandidates = 240) {
  const candidates = [];
  const seenIds = new Set();
  const targetHandle = handle.toLowerCase();

  // 1. Paginate dedicated X Articles tab first unless --posts-only is set
  if (!postsOnly) {
    let artCursor = null;
    const seenArtCursors = new Set();
    let artAdded = 0;
    let artPages = 0;

    for (let p = 0; p < DEFAULT_MAX_ARTICLE_PAGES && candidates.length < maxCandidates; p++) {
      if (p > 0 && delayMs > 0) await sleep(delayMs);

      const artUrl = new URL(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}/articles`);
      artUrl.searchParams.set('count', '20');
      if (artCursor) artUrl.searchParams.set('cursor', artCursor);

      const artRes = await fetchJsonWithRetry(artUrl.toString(), `profile/articles p${p + 1}`, 2);
      if (!artRes.ok || !artRes.data) {
        const isEndOfFeed404 = artRes.status === 404 && artPages > 0;
        if (!isEndOfFeed404 && (p === 0 || verbose)) {
          console.warn(
            `   ⚠️  FxTwitter /2/profile/${handle}/articles stopped on page ${p + 1}: HTTP ${artRes.status || 'ERR'}${
              artRes.error ? ` (${artRes.error})` : ''
            }`
          );
        } else if (verbose) {
          console.log(`   ℹ️  Reached end of FxTwitter articles after ${artPages} page(s).`);
        }
        break;
      }

      artPages++;
      const artList =
        artRes.data.results ||
        artRes.data.statuses ||
        artRes.data.articles ||
        artRes.data.tweets ||
        [];
      if (!Array.isArray(artList) || artList.length === 0) break;

      let addedThisPage = 0;
      for (const item of artList) {
        const t = item.status || item.tweet || item;
        const id = getStatusId(t);
        if (!id || seenIds.has(id)) continue;
        const itemHandle = getHandle(t);
        if (itemHandle && itemHandle !== targetHandle) continue;
        seenIds.add(id);
        candidates.push({ id, rawTweet: t, fromArticles: true });
        artAdded++;
        addedThisPage++;
      }

      const nextArtCursor = extractStringCursor(artRes.data);
      if (!nextArtCursor || seenArtCursors.has(nextArtCursor) || addedThisPage === 0) break;
      seenArtCursors.add(nextArtCursor);
      artCursor = nextArtCursor;
    }

    if (artAdded > 0) {
      console.log(
        `   📰 Found ${artAdded} X Article(s) across ${artPages} page(s) via /2/profile/${handle}/articles.`
      );
    }
  } else if (verbose) {
    console.log(`   ℹ️  --posts-only active: skipping /2/profile/${handle}/articles.`);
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
      const isEndOfFeed404 = res.status === 404 && pagesFetched > 0;
      if (isEndOfFeed404) {
        if (verbose) {
          console.log(`   ℹ️  Reached end of FxTwitter guest timeline after ${pagesFetched} page(s).`);
        }
      } else {
        console.warn(
          `   ⚠️  FxTwitter /2/profile/${handle}/statuses stopped on page ${page + 1}: HTTP ${res.status || 'ERR'}${
            res.error ? ` (${res.error})` : ''
          }`
        );
      }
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

      if (postsOnly && isXArticleTweet(t)) continue;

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
    console.log(`   📄 Scanned ${pagesFetched} FxTwitter timeline page(s) -> ${candidates.length} total candidate(s).`);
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
  bun fetch-x-urls.js brivael --author="Brivael Le Pogam" --lang=en --comment-other-lang --min-words=100 --limit=10 --overwrite
  bun fetch-x-urls.js brivael --author="Brivael Le Pogam" --posts-only --min-words=100 --overwrite
  bun fetch-x-urls.js NoahCRothman --author="Noah Rothman" --min-words=80 --verbose --overwrite

Options:
  --author="Name"       Author name for profile & output filename
  --min-words=N         Minimum word count for long X posts/threads/articles (default: ${DEFAULT_MIN_WORDS})
  --limit=N             Max active qualifying URLs to collect (default: ${DEFAULT_LIMIT})
  --lang=CODE           Filter for a language code (e.g. --lang=en, --lang=fr) using body heuristics + API lang
  --comment-other-lang  Keep non-matching-language URLs pre-commented ('# https://...') without counting against --limit
  --posts-only          Skip /2/profile/:handle/articles and X Article wrappers; scan regular posts/threads only
  --max-pages=N         Max FxTwitter timeline pages to scan (default: ${DEFAULT_MAX_PAGES})
  --delay=N             Polite delay in ms between paginated API requests (default: ${DEFAULT_DELAY_MS})
  --no-replies          Exclude long replies made under other users' posts
  --verbose, -v         Log per-status skips, page counts, and API diagnostics
  --out=FILE            Custom output file (default: <author-slug>-x-urls.txt)
  --browser             Force Playwright profile scroll (limited by X logged-out cap)
  --overwrite           Replace the output file instead of appending`);
    process.exit(1);
  }

  const handle = resolveXHandle(targetInput);
  const filterTags = [
    `min-words: ${minWords}`,
    `max-pages: ${maxPages}`,
    targetLang ? `lang: ${targetLang}${commentOtherLang ? ' (comment others)' : ' (strict)'}` : null,
    postsOnly ? 'posts-only' : null
  ]
    .filter(Boolean)
    .join(', ');

  console.log(`\n📡 Scanning X account @${handle} for long posts, threads & X Articles (${filterTags})...`);

  let candidates = [];
  if (!usePlaywrightDiscovery) {
    candidates = await discoverTimelineViaFxApi(handle, Math.max(limit * 24, 240));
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
  let activeCount = 0;
  let skippedShortCount = 0;
  let skippedReplyCount = 0;
  let skippedLangCount = 0;
  let skippedArticleCount = 0;
  let longestSeenWords = 0;

  for (const cand of candidates) {
    if (activeCount >= limit) break;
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

    if (postsOnly && enriched.kind === 'x-article') {
      skippedArticleCount++;
      seenStatusIds.add(cand.id);
      continue;
    }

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
        console.log(
          `   [skip] short(${wordCount}w) | ${enriched.title} | https://x.com/${enriched.handle}/status/${enriched.tailId}`
        );
      }
      continue;
    }

    const detectedLang = detectLanguage(`${enriched.title}\n${enriched.text}`, enriched.lang);
    const isTargetLang = !targetLang || detectedLang === targetLang;

    if (!isTargetLang && !commentOtherLang) {
      skippedLangCount++;
      if (verbose) {
        console.log(
          `   [skip] lang(${detectedLang}) | ${enriched.title} | https://x.com/${enriched.handle}/status/${enriched.tailId}`
        );
      }
      continue;
    }

    let isoDate = new Date().toISOString().slice(0, 10);
    if (enriched.createdAt) {
      const d = new Date(enriched.createdAt);
      if (!isNaN(d.getTime())) isoDate = d.toISOString().slice(0, 10);
    }

    const commentedOut = !isTargetLang;
    // Pin X Articles to rootId; use tailId for genuine multi-post self-threads
    const preferredStatusId = enriched.kind === 'x-article' ? enriched.rootId : enriched.tailId;
    collected.push({
      rootId: enriched.rootId,
      tailId: preferredStatusId,
      url: `https://x.com/${enriched.handle}/status/${preferredStatusId}`,
      date: isoDate,
      title: enriched.title.replace(/\s+/g, ' ').trim(),
      wordCount,
      charLength,
      kind: enriched.kind,
      lang: detectedLang,
      commentedOut,
      authorName: explicitAuthorName || enriched.authorName || handle
    });

    if (commentedOut) {
      if (verbose) {
        console.log(`   [comment] lang(${detectedLang}) | ${enriched.title} (${wordCount}w)`);
      }
    } else {
      activeCount++;
    }
  }

  const discardParts = [];
  if (skippedShortCount > 0) discardParts.push(`${skippedShortCount} short (<${minWords}w, max seen: ${longestSeenWords}w)`);
  if (skippedLangCount > 0) discardParts.push(`${skippedLangCount} non-${targetLang}`);
  if (skippedReplyCount > 0) discardParts.push(`${skippedReplyCount} reply-to-other`);
  if (skippedArticleCount > 0) discardParts.push(`${skippedArticleCount} x-article`);
  if (discardParts.length > 0) {
    console.log(`   ℹ️ Discarded: ${discardParts.join(', ')}.`);
  }

  if (collected.length === 0) {
    console.log(
      `⚠️ No X posts on @${handle} met criteria (min-words=${minWords}, longest post seen: ${longestSeenWords}w). Try lowering --min-words, dropping --lang, or increasing --max-pages.`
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
        .map((l) => l.trim().replace(/^#\s*/, ''))
        .filter((l) => /^https?:\/\//i.test(l))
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
      `# Source: https://x.com/${handle} (${filterTags})`,
      `# Delete or '#' comment out any unsuitable URL lines before running grow-verse-profile.js`,
      ``
    );
  } else {
    linesToWrite.push(
      ``,
      `# Appended X slice (${new Date().toISOString().slice(0, 10)})`
    );
  }

  const newActiveCount = newPosts.filter((p) => !p.commentedOut).length;
  const newCommentedCount = newPosts.filter((p) => p.commentedOut).length;

  console.log(
    `\n🔎 Retrieved ${newActiveCount} active${
      newCommentedCount > 0 ? ` (+ ${newCommentedCount} pre-commented non-${targetLang})` : ''
    } long-form X post(s) for ${resolvedAuthor} (@${handle}):\n`
  );

  newPosts.forEach((p, idx) => {
    const idLabel = p.tailId !== p.rootId ? `root:${p.rootId}->tail:${p.tailId}` : `id:${p.rootId}`;
    const metrics = [
      idLabel,
      `${p.wordCount}w`,
      `${p.charLength} chars`,
      p.kind,
      `lang:${p.lang}`,
      p.commentedOut ? 'commented' : null
    ]
      .filter(Boolean)
      .join(', ');
    const prefix = p.commentedOut ? '# ' : '';
    console.log(`  ${idx + 1}. [${p.date}] ${p.title} (${metrics})\n     ${prefix}${p.url}`);
    linesToWrite.push(`# [${p.date}] ${p.title} (${metrics})`);
    linesToWrite.push(`${prefix}${p.url}`);
  });

  const payload = linesToWrite.join('\n') + '\n';
  if (overwriteFile) {
    await fs.writeFile(outputFilePath, payload, 'utf8');
  } else {
    await fs.appendFile(outputFilePath, payload, 'utf8');
  }

  console.log(`\n======================================================================`);
  console.log(
    `✅ ${overwriteFile ? 'Wrote' : 'Appended'} ${newActiveCount} active${
      newCommentedCount > 0 ? ` and ${newCommentedCount} pre-commented` : ''
    } long-form X URL(s) to: ${outputFilePath}`
  );
  console.log(`👉 Train dedicated X profile with:`);
  console.log(`   bun grow-verse-profile.js --author="${resolvedAuthor} X" --urls-file=${path.basename(outputFilePath)}`);
  console.log(`======================================================================\n`);
}

main().catch((err) => {
  console.error('Fatal error in fetch-x-urls:', err.message);
  process.exit(1);
});
