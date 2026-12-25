import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import os from 'os';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import ogs from 'open-graph-scraper';
import { firefox } from 'playwright';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GROK_MODEL,
  MODEL_REGISTRY,
  resolveThinkingLevelFromArgs,
  getModelSpec,
  callGeminiText
} from './model-registry.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// --- Configuration ---
const DEPTH = 40; // bookmarks per batch
const DEFAULT_MODEL = DEFAULT_GROK_MODEL;
const OUTPUT_DIR = './posts';
const X_OUTPUT_DIR = './x';

/**
 * Resolves the active text model from CLI args via model-registry.js.
 * Ensures explicit --gemini maps to DEFAULT_GEMINI_MODEL (currently gemini-helium)
 * and --grok maps to DEFAULT_GROK_MODEL (grok-4.7), while supporting all registered
 * model flags (--helium, --4-hydrogen, --4-argon, --4-neon, --3.8-flash, --3.5-lite,
 * --12b, --e4b), --model=<id>, and --thinking=<level>.
 */
function resolveCliModel(argv = process.argv.slice(2), defaultModelId = DEFAULT_GEMINI_MODEL) {
  const cliThinking = resolveThinkingLevelFromArgs(argv);

  const attachThinking = (spec) => {
    if (cliThinking && spec.provider === 'gemini') {
      return {
        ...spec,
        generationConfig: {
          ...(spec.generationConfig || {}),
          thinkingConfig: {
            ...(spec.generationConfig?.thinkingConfig || {}),
            thinkingLevel: cliThinking
          }
        }
      };
    }
    return spec;
  };

  // 1. Explicit --model=<id> or --model <id> takes highest priority
  const eqArg = argv.find(a => a.startsWith('--model='));
  if (eqArg) {
    const id = eqArg.split('=').slice(1).join('=').trim();
    if (id) return attachThinking(getModelSpec(id));
  }
  const idx = argv.indexOf('--model');
  if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) {
    return attachThinking(getModelSpec(argv[idx + 1].trim()));
  }

  // 2. Scan provider switches (--gemini / --grok) and registered model flags (last wins)
  let matchedId = null;
  for (const arg of argv) {
    if (arg === '--gemini' || arg === '--use-gemini') {
      matchedId = DEFAULT_GEMINI_MODEL;
      continue;
    }
    if (arg === '--grok' || arg === '--use-grok') {
      matchedId = DEFAULT_GROK_MODEL;
      continue;
    }
    for (const [id, spec] of Object.entries(MODEL_REGISTRY)) {
      if (Array.isArray(spec.flags) && spec.flags.includes(arg) && arg !== '--gemini') {
        matchedId = id;
      }
    }
  }

  return attachThinking(getModelSpec(matchedId || defaultModelId));
}

// Whisper Configuration (from kitchen-ingest)
const WHISPER_BIN = path.join(os.homedir(), 'whisper.cpp/build/bin/whisper-cli');
const WHISPER_MODEL = path.join(os.homedir(), 'whisper.cpp/models/ggml-large-v3-turbo.bin');

// Collect everything after --ignore until the next flag or end of argv
const ignoreArgs = [];
const ignoreIdx = process.argv.indexOf('--ignore');
if (ignoreIdx !== -1) {
  for (let i = ignoreIdx + 1; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg.startsWith('--')) break;
    ignoreArgs.push(arg.replace(/\/$/, '')); // normalize trailing slash
  }
}

function resolveBookmarksPath() {
  const cliArg = process.argv.find(a => a.startsWith('--bookmarks='))?.split('=').slice(1).join('=').trim();
  const candidates = [
    cliArg,
    path.join(os.homedir(), 'Downloads', 'chrome-bookmarks.json'),
    path.join(os.homedir(), 'bookmarks.json'),
    path.join(os.homedir(), '.config', 'google-chrome-unstable', 'Default', 'Bookmarks')
  ].filter(Boolean);

  const found = candidates.find(p => existsSync(p));
  if (!found) {
    throw new Error(`No bookmarks JSON found. Checked:\n  - ${candidates.join('\n  - ')}`);
  }
  return found;
}

function shouldIgnoreUrl(url) {
  if (!ignoreArgs.length) return false;
  const normalized = url.toLowerCase();
  return ignoreArgs.some(prefix => {
    const p = prefix.toLowerCase();
    // Match hostname or full path prefix
    return normalized.includes(p) || normalized.startsWith(p);
  });
}

const transcriptArg = process.argv.find(a => a.startsWith('--transcript='));
const TRANSCRIPT_MAX_CHARS = transcriptArg
  ? parseInt(transcriptArg.split('=')[1] || '2500', 10) || 2500
  : 2500;

const BATCH_SIZE = DEPTH;
const batchArg = process.argv.find(a => a.startsWith('--batch='))?.split('=')[1] || '0';
const batchIndex = parseInt(batchArg, 10) || 0;

const YTDLP_TIMEOUT_MS = 45000;
const TEMP_DIR = os.tmpdir();

const PROBLEMATIC_DOMAINS = [ 
  'washingtonpost.com', 'nytimes.com', 'wsj.com', 'ft.com', 
  'theatlantic.com', 'newyorker.com', 'bloomberg.com', 'economist.com', 'usnews.com'
];

// --- Utilities ---

function findBestMatchForUrl(url, enrichedData) {
  const videoID = getYouTubeVideoID(url);
  if (videoID) {
    const match = enrichedData.find(item => getYouTubeVideoID(item.url) === videoID);
    if (match) return match;
  }
  const normalized = normalizeUrl(url);
  let match = enrichedData.find(item => normalizeUrl(item.url) === normalized);
  if (match) return match;

  if (!videoID) {
    const urlSlug = url.split('/').pop().toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 15);
    return enrichedData.find(item => {
      const titleSlug = (item.og_title || item.original_title || '').toLowerCase()
        .replace(/[^a-z0-9]/g, '').substring(0, 15);
      return titleSlug && urlSlug && titleSlug.includes(urlSlug);
    }) || {};
  }
  return {};
}

function isXUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com';
  } catch {
    return /x\.com|twitter\.com/i.test(String(url));
  }
}

function xStatusId(url) {
  const m = String(url).match(/status\/(\d+)/);
  return m ? m[1] : null;
}

function extractFxArticle(t) {
  const art = t?.article;
  if (!art) return null;

  const title = String(art.title || '').trim();
  let body = '';

  if (typeof art.full_text === 'string' && art.full_text.trim().length > 0) {
    body = art.full_text.trim();
  } else if (Array.isArray(art.content?.blocks)) {
    body = art.content.blocks
      .map(b => {
        const txt = String(b?.text || '').trim();
        if (!txt) return '';
        if (b.type === 'header-one') return `## ${txt}`;
        if (b.type === 'header-two' || b.type === 'header-three') return `### ${txt}`;
        if (b.type === 'blockquote') return `> ${txt}`;
        return txt;
      })
      .filter(Boolean)
      .join('\n\n');
  } else if (art.preview_text) {
    body = String(art.preview_text).trim();
  }

  const coverImage =
    art.cover_media?.media_info?.original_img_url ||
    art.cover_media?.media_url_https ||
    null;

  return body ? { title, body, coverImage } : null;
}

function tweetText(t) {
  const art = extractFxArticle(t);
  const stdText = String(t?.text || t?.full_text || '').trim();
  if (art && art.body.length > stdText.length) {
    return art.title ? `${art.title}\n\n${art.body}` : art.body;
  }
  return stdText;
}

function tweetStatusId(t) {
  return String(t?.id || t?.id_str || t?.rest_id || t?.tweetID || '').trim();
}

function tweetHandle(t) {
  return String(t?.author?.screen_name || t?.user_screen_name || t?.author?.handle || '').toLowerCase();
}

function buildCanonicalXUrl(t) {
  const id = tweetStatusId(t);
  const handle = t?.author?.screen_name || t?.user_screen_name || t?.author?.handle || '';
  if (id && handle) return `https://x.com/${handle}/status/${id}`;
  return null;
}

function packFxTweet(tweet, extraText = '', kind = 'x-fx') {
  const art = extractFxArticle(tweet);
  const text = tweetText(tweet);
  if (!text) return null;

  const author = tweet.author?.name || tweet.user_name || tweet.authorName || '';
  const handle = tweet.author?.screen_name || tweet.user_screen_name || '';
  const quote = tweet.quote || tweet.quoted_tweet || tweet.quoted_status;
  const quoteText = quote
    ? `\n\nQuoted:\n${quote.author?.name || quote.user_name || ''} ${tweetText(quote)}`.trim()
    : '';

  const defaultTitle = [author, handle && `@${handle}`].filter(Boolean).join(' ') || 'X post';

  return {
    ogTitle: art?.title ? `${art.title} — ${defaultTitle}` : defaultTitle,
    ogDescription: [text + quoteText, extraText].filter(Boolean).join('\n\n'),
    ogImage: art?.coverImage || null,
    canonicalUrl: buildCanonicalXUrl(tweet),
    kind: art ? 'x-fx-article' : kind,
  };
}

function getParentStatusId(t) {
  const raw =
    t?.replyingToID ||
    t?.replying_to_status ||
    t?.replyingToStatus ||
    t?.replying_to?.status ||
    t?.replying_to?.id ||
    t?.in_reply_to_status_id_str ||
    t?.in_reply_to_status_id ||
    '';
  return String(raw).trim() || null;
}

function getReplyingToHandle(t) {
  const raw =
    t?.replying_to ||
    t?.replying_to_user ||
    t?.replyingTo ||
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

function isAddressedToOtherHandle(t, targetHandle) {
  const target = String(targetHandle || '').toLowerCase();
  if (!target) return false;

  const replyToHandle = getReplyingToHandle(t);
  if (replyToHandle && replyToHandle !== target) return true;

  const leadingMentions = getLeadingMentions(tweetText(t));
  if (leadingMentions.some((m) => m !== target)) return true;

  return false;
}

function filterStrictSelfThreadParts(parts, targetHandle) {
  const target = String(targetHandle || '').toLowerCase();
  if (!Array.isArray(parts) || parts.length === 0) return [];

  const root = parts[0];
  if (target && tweetHandle(root) && tweetHandle(root) !== target) return [];

  const rootId = tweetStatusId(root);
  const kept = [root];
  const keptIds = new Set(rootId ? [rootId] : []);

  // Pin X Articles strictly to their canonical root post (never merge replies underneath)
  if (extractFxArticle(root)) {
    return kept;
  }

  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (target && tweetHandle(p) && tweetHandle(p) !== target) continue;
    if (isAddressedToOtherHandle(p, target)) continue;

    const parentId = getParentStatusId(p);
    if (parentId && keptIds.size > 0 && !keptIds.has(parentId)) {
      continue;
    }

    const pid = tweetStatusId(p);
    if (pid && keptIds.has(pid)) continue;
    kept.push(p);
    if (pid) keptIds.add(pid);
  }

  return kept;
}

async function fetchSingleFxTweet(id) {
  let primaryTweet = null;

  // 1. Fetch from FxTwitter (best for full X Articles & long-form text)
  for (const ep of [
    `https://api.fxtwitter.com/status/${id}`,
    `https://api.fxtwitter.com/2/status/${id}`
  ]) {
    try {
      const res = await fetch(ep, {
        headers: { 'User-Agent': 'Mozilla/5.0 Sourceverse-fx' },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const t = data.tweet || data.status || data;
      if (t && (tweetText(t) || extractFxArticle(t))) {
        primaryTweet = t;
        break;
      }
    } catch (_) {}
  }

  // 2. If FxTwitter omitted the parent reply pointer, query VxTwitter for replyingToID
  if (!primaryTweet || !getParentStatusId(primaryTweet)) {
    try {
      const vxRes = await fetch(`https://api.vxtwitter.com/Twitter/status/${id}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 Sourceverse-vx' },
        signal: AbortSignal.timeout(10000),
      });
      if (vxRes.ok) {
        const vxData = await vxRes.json();
        const vxTweet = vxData.tweet || vxData;
        if (!primaryTweet && vxTweet && tweetText(vxTweet)) {
          primaryTweet = vxTweet;
        } else if (primaryTweet && vxTweet) {
          const vxParent = getParentStatusId(vxTweet);
          if (vxParent) primaryTweet.replyingToID = vxParent;
        }
      }
    } catch (_) {}
  }

  // 3. Fallback to Twitter Syndication embed JSON for in_reply_to_status_id_str
  if (primaryTweet && !getParentStatusId(primaryTweet)) {
    try {
      const synRes = await fetch(
        `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=0`,
        {
          headers: { 'User-Agent': 'Mozilla/5.0 Sourceverse-syndication' },
          signal: AbortSignal.timeout(8000),
        }
      );
      if (synRes.ok) {
        const synData = await synRes.json();
        const synParent =
          synData?.in_reply_to_status_id_str || synData?.parent?.id_str || null;
        if (synParent) primaryTweet.in_reply_to_status_id_str = String(synParent);
      }
    } catch (_) {}
  }

  return primaryTweet;
}

async function fetchXViaFx(url) {
  const id = xStatusId(url);
  if (!id) return null;

  // 1. Try FxTwitter v2 /2/thread/:id endpoint first
  try {
    const res = await fetch(`https://api.fxtwitter.com/2/thread/${id}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 Sourceverse-fx-thread' },
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) {
      const data = await res.json();
      const parts = data.thread || data.tweets || data.statuses || [];
      if (parts.length > 0) {
        const root = parts[0];
        const rootHandle = tweetHandle(root);
        const requestedPart = parts.find((p) => tweetStatusId(p) === id);
        const requestedHandle = requestedPart ? tweetHandle(requestedPart) : '';

        // If the root is an X Article by the same author, pin directly to the canonical root article
        // and discard any reader replies or comment exchanges underneath it.
        if (extractFxArticle(root) && (!requestedHandle || !rootHandle || requestedHandle === rootHandle)) {
          const packedArticle = packFxTweet(root, '', 'x-fx-article');
          if (packedArticle) {
            packedArticle.threadCount = 1;
            return packedArticle;
          }
        }

        // Only unroll a self-thread when the requested status belongs to the root author
        if (parts.length > 1 && (!requestedHandle || !rootHandle || requestedHandle === rootHandle)) {
          const strictChain = filterStrictSelfThreadParts(parts, rootHandle);
          if (strictChain.length > 1) {
            const body = strictChain.map(tweetText).filter(Boolean).join('\n\n');
            const packed = packFxTweet(root, '', 'x-fx-thread');
            if (packed) {
              packed.ogDescription = body;
              packed.threadCount = strictChain.length;
              return packed;
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn(`  fx thread failed: ${err.message}`);
  }

  // 2. Fetch the target tweet (and enrich its parent pointer via VxTwitter/Syndication)
  const startTweet = await fetchSingleFxTweet(id);
  if (!startTweet) return null;

  // An X Article is already its own canonical root; never walk upward or merge replies
  if (extractFxArticle(startTweet)) {
    const packedArticle = packFxTweet(startTweet, '', 'x-fx-article');
    if (packedArticle) {
      packedArticle.threadCount = 1;
      return packedArticle;
    }
  }

  const authorHandle = tweetHandle(startTweet);
  const chain = [startTweet];
  const seenIds = new Set([tweetStatusId(startTweet) || id]);

  // 3. Walk UPWARD via replyingToID / replying_to_status (deterministic tail -> root)
  let currentParentId = getParentStatusId(startTweet);
  let depth = 0;
  while (currentParentId && !seenIds.has(currentParentId) && depth < 15) {
    console.log(`  ↪ Walking upward in X thread to parent status: ${currentParentId}`);
    seenIds.add(currentParentId);
    depth++;
    const parentTweet = await fetchSingleFxTweet(currentParentId);
    if (!parentTweet) break;
    if (authorHandle && tweetHandle(parentTweet) && tweetHandle(parentTweet) !== authorHandle) {
      break;
    }
    chain.unshift(parentTweet);
    currentParentId = getParentStatusId(parentTweet);
  }

  if (chain.length > 1) {
    const root = chain[0];
    if (extractFxArticle(root)) {
      const packedArticle = packFxTweet(root, '', 'x-fx-article');
      if (packedArticle) {
        packedArticle.threadCount = 1;
        return packedArticle;
      }
    }

    const strictChain = filterStrictSelfThreadParts(chain, authorHandle);
    if (strictChain.length > 1) {
      const body = strictChain.map(tweetText).filter(Boolean).join('\n\n');
      const packed = packFxTweet(strictChain[0], '', 'x-fx-thread');
      if (packed) {
        packed.ogDescription = body;
        packed.threadCount = strictChain.length;
        return packed;
      }
    }
    return packFxTweet(strictChain[0] || startTweet, '', 'x-fx');
  }

  return packFxTweet(startTweet, '', 'x-fx');
}

function getYouTubeVideoID(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('youtube.com') || host === 'youtu.be' || host.endsWith('.youtu.be')) {
      if (parsed.pathname === '/attribution_link' && parsed.searchParams.has('u')) {
        const inner = new URL(parsed.searchParams.get('u'), 'https://www.youtube.com');
        return inner.searchParams.get('v');
      }
      const pathMatch = parsed.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
      if (pathMatch) return pathMatch[1];
      if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
        return parsed.pathname.replace(/^\//, '').split(/[/?#]/)[0] || null;
      }
      return parsed.searchParams.get('v');
    }
  } catch {
    const regex = /(?:v=|\/shorts\/|\/embed\/|\/live\/|\/v\/|youtu\.be\/)([^&\n?#]+)/;
    const match = String(url).match(regex);
    return match ? match[1] : null;
  }
  return null;
}

const CONTENT_ID_PARAMS = ['id', 'p', 'item', 'article', 'post', 'story', 'doc', 'topic'];

function canonicalUrlKey(u) {
  if (!u) return '';
  const ytId = getYouTubeVideoID(u);
  if (ytId) return `youtube:${ytId}`;

  const xId = xStatusId(u);
  if (isXUrl(u) && xId) return `x:status:${xId}`;

  try {
    const parsed = new URL(
      u.replace(/^https?:\/\/[^/]+\.cdn\.ampproject\.org\/[vc]\/(s\/)?/i, 'https://')
       .replace(/\.amp(\?.*|#.*)?$/i, '')
    );
    const host = parsed.hostname.toLowerCase().replace(/^(?:www\.|m\.)/, '');
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';

    if ((host === 'youtube.com' || host === 'music.youtube.com') && cleanPath === '/playlist' && parsed.searchParams.has('list')) {
      return `youtube:playlist:${parsed.searchParams.get('list')}`;
    }

    // Preserve a content-ID query param only on generic index/item endpoints; strip all other query strings
    const isGenericEndpoint = /^\/(?:|item|post|article|story|view|read|thread|index\.php)$/i.test(cleanPath);
    if (isGenericEndpoint) {
      for (const key of CONTENT_ID_PARAMS) {
        const val = parsed.searchParams.get(key);
        if (val) return `https://${host}${cleanPath}?${key}=${val}`;
      }
    }

    return `https://${host}${cleanPath === '/' ? '' : cleanPath}`;
  } catch {
    return String(u).split('#')[0].split('?')[0].replace(/\/+$/, '').toLowerCase();
  }
}

function normalizeUrl(u) {
  return canonicalUrlKey(u);
}

function chromeDateToJsDate(chromeDateStr) {
  const raw = BigInt(String(chromeDateStr || '0'));
  // WebKit timestamps (> 1e13) are microseconds since 1601; Chrome extension timestamps are JS epoch ms
  if (raw > 10000000000000n) {
    const milliseconds = raw / 1000n;
    const epochDifference = 11644473600000n;
    return new Date(Number(milliseconds - epochDifference));
  }
  return new Date(Number(raw));
}

function collectBookmarks(node, allBookmarks) {
  if (node.url) {
    allBookmarks.push({ name: node.name, url: node.url, date_added: node.date_added });
  }
  if (node.children) {
    for (const child of node.children) {
      collectBookmarks(child, allBookmarks);
    }
  }
}

function extractMainArticleText(html) {
  if (!html) return '';
  let targetHtml = html;
  
  const articleMatch = html.match(/<article[\s\S]*?>([\s\S]*?)<\/article>/i);
  if (articleMatch && articleMatch[1].trim().length > 200) {
    targetHtml = articleMatch[1];
  } else {
    const mainMatch = html.match(/<main[\s\S]*?>([\s\S]*?)<\/main>/i);
    if (mainMatch && mainMatch[1].trim().length > 200) {
      targetHtml = mainMatch[1];
    }
  }
  
  return targetHtml
    .replace(/<nav[\s\S]*?>[\s\S]*?<\/nav>/gi, '')
    .replace(/<footer[\s\S]*?>[\s\S]*?<\/footer>/gi, '')
    .replace(/<header[\s\S]*?>[\s\S]*?<\/header>/gi, '')
    .replace(/<aside[\s\S]*?>[\s\S]*?<\/aside>/gi, '')
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
    .replace(/<form[\s\S]*?>[\s\S]*?<\/form>/gi, '');
}

function chunkTextSmart(text, maxChunkSize = 20000) {
  const paragraphs = text.split('\n\n');
  const chunks = [];
  let currentChunk = '';
  
  for (const para of paragraphs) {
    const trimmedPara = para.trim();
    if (!trimmedPara) continue;
    
    if ((currentChunk + '\n\n' + trimmedPara).length > maxChunkSize) {
      if (currentChunk) {
        chunks.push(currentChunk.trim());
        currentChunk = trimmedPara;
      } else {
        let subIndex = 0;
        while (subIndex < trimmedPara.length) {
          chunks.push(trimmedPara.substring(subIndex, subIndex + maxChunkSize));
          subIndex += maxChunkSize;
        }
      }
    } else {
      currentChunk = currentChunk ? currentChunk + '\n\n' + trimmedPara : trimmedPara;
    }
  }
  if (currentChunk) chunks.push(currentChunk.trim());
  return chunks;
}

// --- Audio Transcription Pipeline via local Whisper ---

async function extractAndAnalyzeAudio(url, maxSeconds = 30) {
  if (url.includes('/playlist?list=') || url.includes('/view_playlist') || url.includes('/channel/')) {
    console.log(`  [Audio Pipeline] Skipping playlist container URL.`);
    return "";
  }

  const videoID = getYouTubeVideoID(url) || url.replace(/https?:\/\/(www\.)?/, '').replace(/[^a-z0-9]/gi, '-').substring(0, 15);
  const runId = Date.now().toString(36);
  const tempRawAudio = path.join(TEMP_DIR, `raw-${videoID}-${runId}.%(ext)s`);
  const tempProcessedWav = path.join(TEMP_DIR, `proc-${videoID}-${runId}.wav`);
  let actualRawFile = null;

  try {
    console.log(`  [Audio Pipeline] Extracting initial ${maxSeconds}s English audio stream...`);
    await execAsync(
      `yt-dlp --download-sections "*00:00-${maxSeconds}" -f "ba[language^=en]/ba[format_note*=original]/ba/b" -x --audio-format wav --no-playlist --quiet --no-warnings -o "${tempRawAudio}" "${url}"`,
      { timeout: 120000 }
    );

    const files = await fs.readdir(TEMP_DIR);
    actualRawFile = files.find(f => f.startsWith(`raw-${videoID}-${runId}`));
    if (!actualRawFile) throw new Error("Range stream extraction failed to produce a temporary audio file.");

    console.log(`  [Audio Pipeline] Filtering noise and converting to 16kHz mono pcm_s16le for Whisper...`);
    await execAsync(
      `ffmpeg -y -i "${path.join(TEMP_DIR, actualRawFile)}" -af "afftdn=nr=12:nf=-30" -ar 16000 -ac 1 -c:a pcm_s16le "${tempProcessedWav}" -loglevel error`
    );

    console.log(`  [Audio Pipeline] Running Whisper CLI (ggml-large-v3-turbo)...`);
    const { stdout: transcript } = await execAsync(
      `"${WHISPER_BIN}" -m "${WHISPER_MODEL}" -f "${tempProcessedWav}" --no-timestamps --language en -nt 2>/dev/null`,
      { timeout: 180000 }
    );

    const cleanTranscript = (transcript || '').trim();
    if (!cleanTranscript) {
      console.log(`  [Audio Pipeline] Whisper produced an empty transcript.`);
      return "";
    }

    return `\n\n[Local Whisper Transcript]:\n${cleanTranscript}`;

  } catch (err) {
    const errDetail = (err.stderr || err.message || '').trim().split('\n').pop();
    console.warn(`  ⚠️ Local Whisper transcription bypassed: ${errDetail}`);
    return "";
  } finally {
    if (actualRawFile) {
      await fs.unlink(path.join(TEMP_DIR, actualRawFile)).catch(() => {});
    }
    await fs.unlink(tempProcessedWav).catch(() => {});
  }
}

// --- Dynamic Content Scraping Fallbacks ---

async function fetchWithPlaywright(url, browser, skipTruncate = false) {
  let attempts = 0;
  const maxAttempts = 2;
  while (attempts < maxAttempts) {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });

     if (url.includes('x.com') || url.includes('twitter.com')) {
        await page
          .waitForSelector(
            'article[data-testid="tweet"], [data-testid="twitterArticleRichTextView"], [data-testid="twitterArticleReadView"]',
            { timeout: 12000 }
          )
          .catch(() => {});
        await page.waitForTimeout(1000);

        const data = await page.evaluate(async (targetUrl) => {
          const isTrending = /\/i\/trending\//.test(targetUrl);
          const articleTitleEl = document.querySelector('[data-testid="twitter-article-title"]');
          const articleBodyEl =
            document.querySelector('[data-testid="twitterArticleRichTextView"]') ||
            document.querySelector('[data-testid="twitterArticleReadView"]');

          if (articleBodyEl) {
            const title = (articleTitleEl?.innerText || document.title || '').trim();
            const paragraphs = Array.from(
              articleBodyEl.querySelectorAll('p, [data-block="true"], .public-DraftStyleDefault-block, h1, h2, h3, li')
            )
              .map(el => el.innerText.trim())
              .filter(t => t.length > 20);

            const fullText = paragraphs.length
              ? paragraphs.join('\n\n')
              : articleBodyEl.innerText.trim();

            const cover =
              document.querySelector('[data-testid="twitterArticleReadView"] [data-testid="tweetPhoto"] img') ||
              document.querySelector('meta[property="og:image"]');

            return {
              ogTitle: title || 'X Article',
              paragraphs: [fullText],
              threadCount: 1,
              ogImage: cover?.src || cover?.content || null,
              kind: 'article'
            };
          }

          if (isTrending) {
            const summaryCandidates = Array.from(
              document.querySelectorAll('div[dir="auto"], [data-testid="tweetText"], article, h1, h2')
            )
              .map(el => el.innerText.trim())
              .filter(t => t.length > 80 && !t.startsWith('Show') && !t.includes('·'));

            const mainSummary = summaryCandidates[0] || document.title || '';
            const relatedPosts = Array.from(document.querySelectorAll('[data-testid="tweetText"]'))
              .map(el => el.innerText.trim())
              .filter(t => t.length > 25)
              .slice(0, 12);

            return {
              ogTitle: (document.querySelector('h1, h2')?.innerText || document.title || 'X Trending').trim(),
              paragraphs: [mainSummary, ...relatedPosts],
              threadCount: relatedPosts.length,
              ogImage: document.querySelector('meta[property="og:image"]')?.content || null,
              kind: 'trending'
            };
          }

          const urlHandleMatch = targetUrl.match(/(?:x\.com|twitter\.com)\/([A-Za-z0-9_]+)\/status\//i);
          let targetHandle = urlHandleMatch ? urlHandleMatch[1].toLowerCase() : null;

          const harvestedMap = new Map(); // statusId -> tweet text
          let cleanHeader = document.title || 'X Post';
          let firstImage = null;

          const harvestVisibleTweets = () => {
            document.querySelectorAll('button, div[role="button"]').forEach(btn => {
              const t = (btn.innerText || '').toLowerCase().trim();
              if (t === 'show more' || t === 'read more') {
                try { btn.click(); } catch {}
              }
            });

            const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
            for (const art of articles) {
              const userEl = art.querySelector('[data-testid="User-Name"]');
              const userText = (userEl?.innerText || '').toLowerCase();

              if (!targetHandle) {
                const handleMatch = userText.match(/@([a-z0-9_]+)/i);
                if (handleMatch) targetHandle = handleMatch[1].toLowerCase();
              }

              if (targetHandle && userText.includes(`@${targetHandle}`)) {
                if (userEl && (!cleanHeader || cleanHeader === document.title)) {
                  cleanHeader = userEl.innerText.split('\n').slice(0, 2).join(' ').trim();
                }
                const textEls = Array.from(art.querySelectorAll('[data-testid="tweetText"]'));
                const mergedTweet = textEls.map(el => el.innerText.trim()).filter(Boolean).join('\n');
                if (!mergedTweet) continue;

                // Skip follow-up replies addressed to another @handle when unrolling threads in DOM
                if (harvestedMap.size > 0) {
                  const replyingBanner = Array.from(art.querySelectorAll('div'))
                    .map(el => (el.innerText || '').trim())
                    .find(t => /^Replying to\s+@/i.test(t) && t.length < 160);
                  if (replyingBanner) {
                    const replyHandles = [...replyingBanner.matchAll(/@([a-z0-9_]{1,15})/gi)]
                      .map(m => m[1].toLowerCase());
                    if (replyHandles.some(h => h !== targetHandle)) continue;
                  }
                  const leadMatch = mergedTweet.trimStart().match(/^@([a-z0-9_]{1,15})\b/i);
                  if (leadMatch && leadMatch[1].toLowerCase() !== targetHandle) continue;
                }

                // Find the status ID link inside this tweet article
                let statusId = null;
                const links = Array.from(art.querySelectorAll('a[href*="/status/"]'));
                for (const a of links) {
                  const m = (a.getAttribute('href') || '').match(/\/status\/(\d+)/);
                  if (m) {
                    statusId = m[1];
                    break;
                  }
                }
                const key = statusId || `idx_${harvestedMap.size}_${mergedTweet.slice(0, 24)}`;
                const existing = harvestedMap.get(key);
                if (!existing || mergedTweet.length > existing.length) {
                  harvestedMap.set(key, mergedTweet);
                }

                if (!firstImage) {
                  const imgEl = art.querySelector('img[src^="https://pbs.twimg.com/media/"]');
                  if (imgEl?.src) firstImage = imgEl.src;
                }
              }
            }
          };

          // 1. Harvest at initial viewport (before virtual scroller unmounts top tweets)
          harvestVisibleTweets();

          // 2. Scroll to top (y = 0) in case X opened a reply tweet mid-page with parent above it
          window.scrollTo(0, 0);
          await new Promise(r => setTimeout(r, 700));
          harvestVisibleTweets();

          // 3. Step downward incrementally, harvesting at each step
          for (let i = 0; i < 4; i++) {
            window.scrollBy(0, 750);
            await new Promise(r => setTimeout(r, 600));
            harvestVisibleTweets();
          }

          // Sort harvested tweets chronologically by numeric status ID
          const sortedEntries = [...harvestedMap.entries()].sort((a, b) => {
            const isNumA = /^\d+$/.test(a[0]);
            const isNumB = /^\d+$/.test(b[0]);
            if (isNumA && isNumB) {
              return BigInt(a[0]) < BigInt(b[0]) ? -1 : BigInt(a[0]) > BigInt(b[0]) ? 1 : 0;
            }
            return 0;
          });

          const orderedParagraphs = sortedEntries.map(e => e[1]);

          return {
            ogTitle: cleanHeader,
            paragraphs: orderedParagraphs,
            threadCount: orderedParagraphs.length,
            ogImage: firstImage || document.querySelector('meta[property="og:image"]')?.content || null,
            kind: 'post'
          };
        }, url);

        await context.close();
        if (data && data.paragraphs && data.paragraphs.length > 0) {
          const processedParas = skipTruncate ? data.paragraphs : data.paragraphs.slice(0, 80);
          return {
            ogTitle: data.ogTitle,
            ogDescription: processedParas.join('\n\n').trim(),
            threadCount: data.threadCount || processedParas.length,
            ogImage: data.ogImage,
            kind: data.kind
          };
        }
        return null;
      }

      // General article extractor for non-X sites (e.g. Medium, National Post) when OGS is blocked
      await page.waitForTimeout(1500);
      const articleData = await page.evaluate(() => {
        const title =
          document.querySelector('h1')?.innerText?.trim() ||
          document.querySelector('meta[property="og:title"]')?.content ||
          document.title ||
          '';
        const root =
          document.querySelector('article') ||
          document.querySelector('main') ||
          document.body;
        const paras = Array.from(root.querySelectorAll('p, h2, h3, blockquote'))
          .map(el => el.innerText.trim())
          .filter(t => t.length > 25 && !/^Sign up|^Sign in|^Member-only story/i.test(t));
        const img = document.querySelector('meta[property="og:image"]')?.content || null;
        return { ogTitle: title, paragraphs: paras, ogImage: img };
      });
      await context.close();
      if (articleData && articleData.paragraphs.length > 0) {
        return {
          ogTitle: articleData.ogTitle,
          ogDescription: articleData.paragraphs.join('\n\n').trim(),
          ogImage: articleData.ogImage
        };
      }
      return null;
    } catch (error) {
      attempts++;
      console.warn(`Playwright attempt ${attempts}/${maxAttempts} failed for ${url}: ${error.message}`);
      await context.close();
      if (attempts >= maxAttempts) return null;
      await new Promise(resolve => setTimeout(resolve, 4000));
    }
  }
}

async function extractYouTubeTranscript(url, skipTruncate = false) {
  if (url.includes('music.youtube.com')) return { transcript: '', cacheReused: false };
  const videoID = getYouTubeVideoID(url);
  if (!videoID) {
    console.warn(`  Could not parse a valid Video ID from URL: ${url}`);
    return { transcript: '', cacheReused: false };
  }

  const canonicalYtUrl = `https://www.youtube.com/watch?v=${videoID}`;
  const runId = Date.now().toString(36) + Math.random().toString(36).slice(2);
  const outPrefix = path.join(TEMP_DIR, `${videoID}-${runId}`);

  try {
    const files = await fs.readdir(TEMP_DIR);
    for (const file of files) {
      if (file.startsWith(`${videoID}-`) && file.endsWith('.vtt')) {
        await fs.unlink(path.join(TEMP_DIR, file)).catch(() => {});
      }
    }
  } catch (e) {}

  let transcript = '';
  let cacheReused = false;
  let matchedVttFile = null;

  const ytdlpAttempts = [
    `yt-dlp --ignore-errors --write-subs --write-auto-subs --skip-download --sub-langs "en-US,en-orig,en" --sub-format "vtt/best" --convert-subs vtt --no-playlist -o "${outPrefix}" "${canonicalYtUrl}"`,
    `yt-dlp --ignore-errors --cookies-from-browser chrome:/home/owen/.config/google-chrome-unstable --write-subs --write-auto-subs --skip-download --sub-langs "en.*,en" --convert-subs vtt --no-playlist -o "${outPrefix}" "${canonicalYtUrl}"`
  ];

  for (let attempt = 0; attempt < ytdlpAttempts.length; attempt++) {
    try {
      console.log(
        `  Running yt-dlp for transcript (ID: ${videoID}${attempt > 0 ? ', with browser cookies' : ''})`
      );
      await execAsync(ytdlpAttempts[attempt], { timeout: YTDLP_TIMEOUT_MS });
    } catch (e) {
      const stderrLine = (e.stderr || e.message || '').trim().split('\n').pop();
      console.warn(`  ⚠️ yt-dlp attempt ${attempt + 1} note: ${stderrLine}`);
    }

    // Always check TEMP_DIR even if yt-dlp exited non-zero on a secondary track
    try {
      const files = await fs.readdir(TEMP_DIR);
      matchedVttFile = files.find(
        f => f.startsWith(`${videoID}-${runId}`) && f.endsWith('.vtt')
      );
      if (matchedVttFile) {
        transcript = await fs.readFile(path.join(TEMP_DIR, matchedVttFile), 'utf8');
        if (transcript && transcript.includes('WEBVTT')) break;
      }
    } catch (e) {}
  }

  if (matchedVttFile) {
    await fs.unlink(path.join(TEMP_DIR, matchedVttFile)).catch(() => {});
  }

  if (!transcript || !transcript.includes('WEBVTT')) {
    return { transcript: '', cacheReused: false, speakerTurnCount: 0 };
  }

  let cleanTranscript = cleanWebVttToTranscript(transcript);
  const speakerTurnCount = countSpeakerTurns(cleanTranscript);

  if (!skipTruncate && cleanTranscript.length > TRANSCRIPT_MAX_CHARS) {
    cleanTranscript =
      cleanTranscript.substring(0, TRANSCRIPT_MAX_CHARS) + '\n\n[Transcript truncated]';
  }
  return { transcript: cleanTranscript, cacheReused, speakerTurnCount };
}

function decodeVttEntities(str) {
  return String(str || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function trimRollingWordOverlap(prevText, nextText) {
  if (!prevText || !nextText) return nextText;
  const prevWords = prevText.split(/\s+/);
  const curWords = nextText.split(/\s+/);
  const maxOverlap = Math.min(prevWords.length, curWords.length, 12);
  let overlap = 0;
  for (let k = maxOverlap; k >= 2; k--) {
    const tail = prevWords.slice(-k).join(' ').toLowerCase();
    const head = curWords.slice(0, k).join(' ').toLowerCase();
    if (tail === head) {
      overlap = k;
      break;
    }
  }
  return overlap > 0 ? curWords.slice(overlap).join(' ').trim() : nextText;
}

/**
 * Cleans YouTube WebVTT cues while preserving `>>` speaker-transition markers as
 * structured paragraph breaks (`\n\n>> ...`) and trimming rolling 2-line caption overlaps.
 */
function cleanWebVttToTranscript(vttText) {
  if (!vttText || !vttText.includes('WEBVTT')) return '';

  const lines = vttText.split(/\r?\n/);
  const turns = [];
  let inCue = false;

  const appendToActiveTurn = (segmentText) => {
    if (!segmentText) return;
    if (turns.length === 0) {
      turns.push({ hasMarker: false, segments: [segmentText], text: segmentText });
      return;
    }
    const active = turns[turns.length - 1];
    const prevSeg = active.segments[active.segments.length - 1] || '';
    if (prevSeg === segmentText) return;
    if (prevSeg && segmentText.startsWith(prevSeg)) {
      active.segments[active.segments.length - 1] = segmentText;
      active.text = active.segments.join(' ').replace(/\s+/g, ' ').trim();
      return;
    }
    if (prevSeg && prevSeg.endsWith(segmentText)) return;

    const trimmed = trimRollingWordOverlap(active.text, segmentText);
    if (!trimmed) return;
    active.segments.push(trimmed);
    active.text = active.segments.join(' ').replace(/\s+/g, ' ').trim();
  };

  const startOrUpdateMarkedTurn = (turnBody) => {
    if (!turnBody) return;
    if (turns.length > 0 && turns[turns.length - 1].hasMarker) {
      const active = turns[turns.length - 1];
      const prevBody = active.text;
      if (prevBody === turnBody) return;
      if (turnBody.startsWith(prevBody)) {
        active.segments = [turnBody];
        active.text = turnBody;
        return;
      }
      if (prevBody.endsWith(turnBody)) return;
      const prevWords = prevBody.split(/\s+/);
      const curWords = turnBody.split(/\s+/);
      const prefixCheck = Math.min(prevWords.length, curWords.length, 4);
      if (
        prefixCheck >= 3 &&
        prevWords.slice(0, prefixCheck).join(' ').toLowerCase() ===
          curWords.slice(0, prefixCheck).join(' ').toLowerCase()
      ) {
        if (turnBody.length > prevBody.length) {
          active.segments = [turnBody];
          active.text = turnBody;
        }
        return;
      }
    }
    turns.push({ hasMarker: true, segments: [turnBody], text: turnBody });
  };

  for (const rawLine of lines) {
    const trimmedRaw = rawLine.trim();
    if (!trimmedRaw) continue;
    if (
      trimmedRaw === 'WEBVTT' ||
      trimmedRaw.startsWith('Kind:') ||
      trimmedRaw.startsWith('Language:') ||
      trimmedRaw.startsWith('Style:') ||
      trimmedRaw.startsWith('NOTE') ||
      /^\d+$/.test(trimmedRaw) ||
      trimmedRaw.includes('-->')
    ) {
      inCue = trimmedRaw.includes('-->');
      continue;
    }

    if (!inCue && turns.length === 0) continue;

    const decoded = decodeVttEntities(trimmedRaw);
    if (!decoded) continue;

    if (/>>+/.test(decoded)) {
      const parts = decoded.split(/(?=>>+)/);
      for (const rawPart of parts) {
        const p = rawPart.trim();
        if (!p) continue;
        if (/^>>+/.test(p)) {
          const body = p.replace(/^>>+\s*/, '').trim();
          if (body) startOrUpdateMarkedTurn(body);
        } else {
          appendToActiveTurn(p);
        }
      }
    } else {
      appendToActiveTurn(decoded);
    }
  }

  const markedCount = turns.filter(t => t.hasMarker).length;
  if (markedCount >= 2) {
    return turns
      .map(t => (t.hasMarker ? `>> ${t.text}` : t.text))
      .filter(Boolean)
      .join('\n\n')
      .trim();
  }

  return turns
    .map(t => t.text)
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function countSpeakerTurns(text) {
  if (!text) return 0;
  const matches = String(text).match(/^>>\s+/gm);
  return matches ? matches.length : 0;
}

function formatSecondsClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

async function fetchYouTubeVideoContext(canonicalYtUrl) {
  if (process.argv.includes('--no-yt-context')) return null;
  const attempts = [
    ['--dump-single-json', '--skip-download', '--no-playlist', '--no-warnings', canonicalYtUrl],
    [
      '--cookies-from-browser',
      `chrome:${path.join(os.homedir(), '.config/google-chrome-unstable')}`,
      '--dump-single-json',
      '--skip-download',
      '--no-playlist',
      '--no-warnings',
      canonicalYtUrl
    ]
  ];

  for (const ytdlpArgs of attempts) {
    try {
      const { stdout } = await execFileAsync('yt-dlp', ytdlpArgs, {
        timeout: 25000,
        maxBuffer: 16 * 1024 * 1024
      });
      const info = JSON.parse(stdout);
      const rawChapters = Array.isArray(info.chapters) ? info.chapters : [];
      const chapters = rawChapters
        .filter(c => c && c.title)
        .slice(0, 25)
        .map(c => ({
          time: formatSecondsClock(c.start_time || 0),
          title: String(c.title).replace(/\s+/g, ' ').trim()
        }));

      const rawDesc = String(info.description || '').trim();
      const descLines = rawDesc
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l && !/^(?:subscribe|follow us|merch|shop:|instagram:|tiktok:|spotify:|apple podcasts:)/i.test(l));
      const descriptionExcerpt = descLines.join('\n').slice(0, 1400).trim();

      return {
        title: String(info.title || '').trim(),
        channel: String(info.channel || info.uploader || '').trim(),
        durationStr: info.duration ? formatSecondsClock(info.duration) : '',
        chapters,
        descriptionExcerpt
      };
    } catch (_) {}
  }

  return null;
}

function formatYouTubeContextHeader(ytContext, castList = []) {
  const lines = [];
  if (ytContext?.channel) lines.push(`Show / Channel: ${ytContext.channel}`);
  if (ytContext?.title) lines.push(`Episode Title: ${ytContext.title}`);
  if (ytContext?.durationStr) lines.push(`Duration: ${ytContext.durationStr}`);
  if (Array.isArray(castList) && castList.length > 0) {
    lines.push(`Known Cast / Participants: ${castList.join(', ')}`);
  }
  if (Array.isArray(ytContext?.chapters) && ytContext.chapters.length > 0) {
    lines.push(`Episode Chapters:`);
    for (const ch of ytContext.chapters) {
      lines.push(`  - [${ch.time}] ${ch.title}`);
    }
  }
  if (ytContext?.descriptionExcerpt) {
    lines.push(`Episode Description Excerpt:\n${ytContext.descriptionExcerpt}`);
  }
  return lines.length > 0 ? lines.join('\n') : '';
}

function sampleTranscriptWindows(text, maxChars = 28000) {
  const clean = String(text || '').trim();
  if (clean.length <= maxChars) {
    return { sampled: clean, wasSampled: false };
  }

  const overhead = 260;
  const winBudget = Math.max(2000, Math.floor((maxChars - overhead) / 3));

  const snapStartForward = (pos, limitEnd) => {
    if (pos <= 0) return 0;
    const searchEnd = Math.min(limitEnd, pos + 700);
    const slice = clean.slice(pos, searchEnd);
    const turnBreak = slice.indexOf('\n\n>> ');
    if (turnBreak !== -1) return pos + turnBreak + 2;
    const paraBreak = slice.indexOf('\n\n');
    if (paraBreak !== -1) return pos + paraBreak + 2;
    const spaceIdx = slice.indexOf(' ');
    return spaceIdx !== -1 ? pos + spaceIdx + 1 : pos;
  };

  const snapEndBackward = (pos, limitStart) => {
    if (pos >= clean.length) return clean.length;
    const searchStart = Math.max(limitStart, pos - 700);
    const slice = clean.slice(searchStart, pos);
    const turnBreak = slice.lastIndexOf('\n\n>> ');
    if (turnBreak !== -1) return searchStart + turnBreak;
    const paraBreak = slice.lastIndexOf('\n\n');
    if (paraBreak !== -1) return searchStart + paraBreak;
    const spaceIdx = slice.lastIndexOf(' ');
    return spaceIdx !== -1 ? searchStart + spaceIdx : pos;
  };

  const w1Start = 0;
  const w1End = snapEndBackward(Math.min(clean.length, winBudget), Math.floor(winBudget * 0.6));

  const midCenter = Math.floor(clean.length * 0.5);
  const rawW2Start = Math.max(w1End + 1, midCenter - Math.floor(winBudget / 2));
  const w2Start = snapStartForward(rawW2Start, clean.length);
  const rawW2End = Math.min(clean.length, w2Start + winBudget);
  const w2End = snapEndBackward(rawW2End, w2Start + Math.floor(winBudget * 0.6));

  const rawW3Start = Math.max(w2End + 1, clean.length - winBudget);
  const w3Start = snapStartForward(rawW3Start, clean.length);
  const w3End = clean.length;

  const sampled = [
    `[WINDOW 1 OF 3 — OPENING SEGMENT]`,
    clean.slice(w1Start, w1End).trim(),
    `[WINDOW 2 OF 3 — MIDDLE SEGMENT]`,
    clean.slice(w2Start, w2End).trim(),
    `[WINDOW 3 OF 3 — CLOSING SEGMENT]`,
    clean.slice(w3Start, w3End).trim()
  ].join('\n\n');

  return { sampled, wasSampled: true };
}

/**
 * Strips host-read podcast sponsor blocks (e.g., JRE mid-roll ads for BioOptimizers,
 * Visible, Armra, Squarespace, ZipRecruiter) and standard show intro bumpers while
 * preserving surrounding conversation cleanly.
 */
function stripSponsorAdReads(text, { enabled = true } = {}) {
  const original = String(text || '');
  if (!enabled || !original) {
    return { text: original, removedCount: 0, removedChars: 0 };
  }

  let working = original;
  let removedCount = 0;
  let removedChars = 0;

  // 1. Strip standard JRE opening bumper if present near the start
  const bumperRe = /^(?:>>\s*)?joe\s+rogan\s+podcast\s+check\s+it\s+out[\s\S]{0,160}?all\s+day\b[.,!?\s]*/i;
  const bumperMatch = working.match(bumperRe);
  if (bumperMatch) {
    removedChars += bumperMatch[0].length;
    removedCount++;
    working = working.slice(bumperMatch[0].length).replace(/^\s+/, '');
  }

  // Closing anchors that reliably terminate a podcast sponsor read
  const AD_END_ANCHOR_RE = new RegExp(
    [
      'network\\s+management\\s+details',
      'money[\\s-]*back\\s+guarantee(?:\\s+that\'?s\\s+\\S+(?:\\s+(?:promo\\s+|offer\\s+)?code\\s+[a-z0-9_-]+)?)?',
      'terms\\s+apply(?:\\s+see\\s+\\S+(?:\\s+for\\s+plan\\s+features(?:\\s+and\\s+network\\s+management\\s+details)?)?)?',
      'while\\s+supplies\\s+last',
      'first\\s+purchase\\s+of\\s+a\\s+website\\s+or\\s+domain',
      '(?:use\\s+(?:the\\s+)?)?(?:promo|offer|discount)\\s+code\\s+[a-z0-9_-]+(?:\\s+(?:to\\s+(?:save|get)\\s+[^\\n]{0,70}?(?:domain|off|trial|guarantee|plan|glasses)|\\$\\d+\\s+a\\s+month[^\\n]{0,80}?details))?',
      '(?:go\\s+to|head\\s+to|visit|that\'?s)\\s+[a-z0-9.-]+\\.(?:com|io|co|org|ai)(?:\\/[a-z0-9_-]+)?(?:\\s+(?:and\\s+)?(?:use\\s+)?(?:the\\s+)?(?:promo\\s+|offer\\s+)?code\\s+[a-z0-9_-]+)?',
      'code\\s+rogan\\b'
    ].join('|'),
    'gi'
  );

  // 2. Explicit "This episode is brought to you by ..." / "We're also brought to you by ..." blocks
  const EXPLICIT_AD_START_RE =
    /(?:this|today'?s)\s+(?:episode|podcast|show)\s+is\s+(?:brought\s+to\s+you|sponsored)\s+by\b|we'?re\s+also\s+brought\s+to\s+you\s+by\b/gi;

  const stripExplicitAdsInBlock = (block) => {
    let out = block;
    let safety = 0;
    while (safety < 8) {
      safety++;
      EXPLICIT_AD_START_RE.lastIndex = 0;
      const startMatch = EXPLICIT_AD_START_RE.exec(out);
      if (!startMatch) break;

      const startIdx = startMatch.index;
      const windowSlice = out.slice(startIdx, startIdx + 1450);

      let lastEnd = -1;
      AD_END_ANCHOR_RE.lastIndex = 0;
      let endMatch;
      while ((endMatch = AD_END_ANCHOR_RE.exec(windowSlice)) !== null) {
        lastEnd = endMatch.index + endMatch[0].length;
      }

      if (lastEnd !== -1 && lastEnd >= 45) {
        // Consume trailing punctuation/spaces cleanly
        let cutEnd = startIdx + lastEnd;
        while (cutEnd < out.length && /[.,!?\s]/.test(out[cutEnd])) cutEnd++;
        removedChars += cutEnd - startIdx;
        removedCount++;
        out = (out.slice(0, startIdx).trimEnd() + ' ' + out.slice(cutEnd).trimStart()).trim();
      } else if (
        out.length - startIdx <= 900 &&
        /(?:\.com\/|%\s*off|promo\s+code|offer\s+code|free\s+trial|money[\s-]*back)/i.test(windowSlice)
      ) {
        removedChars += out.length - startIdx;
        removedCount++;
        out = out.slice(0, startIdx).trimEnd();
      } else {
        // Avoid stripping genuine conversation if no commercial closing anchor exists
        break;
      }
    }
    return out;
  };

  // 3. Unprefixed mid-roll ad reads containing unmistakable legal/promo boilerplate
  //    (e.g., Visible Wireless: "T the season ... Visible wireless ... promo code ... terms apply ... network management details")
  const HARD_BOILERPLATE_END_RE =
    /(?:terms\s+apply\s+see\s+[a-z0-9.-]+\.com(?:[^.\n]{0,90}network\s+management\s+details)?|for\s+plan\s+features\s+and\s+network\s+management\s+details|backed\s+by\s+a\s+\d+[\s-]*day\s+money[\s-]*back\s+guarantee(?:\s+that'?s\s+\S+(?:\s+code\s+\S+)?)?)/gi;

  const stripUnprefixedAdsInBlock = (block) => {
    let out = block;
    let safety = 0;
    while (safety < 4) {
      safety++;
      HARD_BOILERPLATE_END_RE.lastIndex = 0;
      const m = HARD_BOILERPLATE_END_RE.exec(out);
      if (!m) break;

      const endIdx = m.index + m[0].length;
      const lookbackStart = Math.max(0, m.index - 850);
      const preSlice = out.slice(lookbackStart, endIdx);

      // Require a strong secondary commercial signal inside the lookback window
      if (!/(?:promo\s+code|offer\s+code|\$\d+\s+a\s+month|\d+%\s*off|unlimited\s+5g|wireless|free\s+trial|\.com\/)/i.test(preSlice)) {
        break;
      }

      // Snap start backwards to a clear ad-opener cue or sentence boundary within the lookback window
      let adStart = lookbackStart;
      const openerMatch = preSlice.match(
        /(?:(?:^|[.!?]["'”’]?\s+|\s+)(?:t\s+the\s+season|tis\s+the\s+season|switch\s+today|if\s+you'?ve\s+been\s+thinking|most\s+electrolyte|every\s+week\s+there'?s|so\s+you'?ve\s+been\s+thinking))/i
      );
      if (openerMatch && openerMatch.index !== undefined) {
        const leadingPunc = openerMatch[0].match(/^(?:[.!?]["'”’]?\s+|\s+)/);
        adStart = lookbackStart + openerMatch.index + (leadingPunc ? leadingPunc[0].length : 0);
      } else {
        const sentenceMatches = [...preSlice.slice(0, Math.max(0, preSlice.length - m[0].length - 120)).matchAll(/[.!?]\s+/g)];
        if (sentenceMatches.length > 0) {
          const earliest = sentenceMatches[0];
          adStart = lookbackStart + earliest.index + earliest[0].length;
        }
      }

      let cutEnd = endIdx;
      while (cutEnd < out.length && /[.,!?\s]/.test(out[cutEnd])) cutEnd++;
      removedChars += cutEnd - adStart;
      removedCount++;
      out = (out.slice(0, adStart).trimEnd() + ' ' + out.slice(cutEnd).trimStart()).trim();
    }
    return out;
  };

  // Process paragraph-by-paragraph (preserving `>> ` speaker-turn structure)
  const blocks = working.split(/\n\n+/);
  const cleanedBlocks = [];
  for (const blk of blocks) {
    const hadChevron = /^>>\s+/.test(blk);
    const body = hadChevron ? blk.replace(/^>>\s+/, '') : blk;
    let nextBody = stripExplicitAdsInBlock(body);
    nextBody = stripUnprefixedAdsInBlock(nextBody);
    nextBody = nextBody.replace(/\s+/g, ' ').trim();
    if (!nextBody) continue;
    cleanedBlocks.push(hadChevron ? `>> ${nextBody}` : nextBody);
  }

  const finalText = blocks.length > 1
    ? cleanedBlocks.join('\n\n').trim()
    : cleanedBlocks.join(' ').trim();

  return { text: finalText, removedCount, removedChars };
}

/**
 * Splits a long transcript/article into N sequential, non-overlapping slices,
 * snapping boundaries cleanly to `\n\n>> ` speaker turns, paragraph breaks, or sentences.
 * Shared identically by grow-verse-profile.js (--slices=N) and generate-links9.js (--slice=K/N).
 */
function splitTextIntoSlices(text, totalSlices = 1) {
  const clean = String(text || '').trim();
  const n = Math.max(1, Math.floor(Number(totalSlices) || 1));
  if (n === 1 || clean.length < 2500) {
    return [clean];
  }

  const snapBoundary = (targetPos, minPos, maxPos) => {
    const lo = Math.max(minPos, targetPos - 1800);
    const hi = Math.min(maxPos, targetPos + 1800);
    const windowStr = clean.slice(lo, hi);

    const findNearest = (re, offsetAdjust = 0) => {
      let bestPos = -1;
      let bestDist = Infinity;
      for (const m of windowStr.matchAll(re)) {
        const candidate = lo + m.index + offsetAdjust;
        if (candidate <= minPos || candidate >= maxPos) continue;
        const dist = Math.abs(candidate - targetPos);
        if (dist < bestDist) {
          bestDist = dist;
          bestPos = candidate;
        }
      }
      return bestPos;
    };

    // 1. Prefer speaker-transition boundary (`\n\n>> `)
    const turnPos = findNearest(/\n\n>> /g, 2);
    if (turnPos !== -1) return turnPos;

    // 2. Fallback to paragraph break (`\n\n`)
    const paraPos = findNearest(/\n\n/g, 2);
    if (paraPos !== -1) return paraPos;

    // 3. Fallback to sentence boundary
    const sentPos = findNearest(/[.!?]\s+/g, 2);
    if (sentPos !== -1) return sentPos;

    // 4. Fallback to whitespace
    const spaceIdx = clean.indexOf(' ', targetPos);
    return spaceIdx !== -1 && spaceIdx < maxPos ? spaceIdx + 1 : targetPos;
  };

  const cuts = [0];
  for (let i = 1; i < n; i++) {
    const target = Math.round((i * clean.length) / n);
    const prevCut = cuts[cuts.length - 1];
    const minPos = prevCut + Math.max(400, Math.floor(clean.length / (n * 4)));
    const maxPos = clean.length - Math.max(400, Math.floor(((n - i) * clean.length) / (n * 4)));
    const cut = minPos < maxPos ? snapBoundary(target, minPos, maxPos) : target;
    cuts.push(Math.max(prevCut + 1, Math.min(clean.length - 1, cut)));
  }
  cuts.push(clean.length);

  const slices = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const piece = clean.slice(cuts[i], cuts[i + 1]).trim();
    if (piece) slices.push(piece);
  }
  return slices.length > 0 ? slices : [clean];
}

function parseSliceSpec(rawSpec) {
  if (!rawSpec) return null;
  const m = String(rawSpec).trim().match(/^(\d+)\s*(?:\/|of|:|-)\s*(\d+)$/i);
  if (!m) return null;
  const part = parseInt(m[1], 10);
  const total = parseInt(m[2], 10);
  if (!Number.isFinite(part) || !Number.isFinite(total) || total < 1 || part < 1 || part > total) {
    return null;
  }
  return { part, total };
}

// --- Versification Engine Branch ---

async function fetchSubstackPostDirect(rawUrl) {
  const cleanUrl = String(rawUrl || '')
    .trim()
    .replace(/^https?:\/\/[^/]+\.cdn\.ampproject\.org\/[vc]\/(s\/)?/i, 'https://')
    .replace(/\.amp(\?.*|#.*)?$/i, '');

  let apiUrl = null;
  let lookupLabel = '';

  // 1. Substack Reader URL: https://substack.com/@user/p-123456 or /home/post/p-123456
  const readerIdMatch = cleanUrl.match(
    /^https?:\/\/(?:www\.)?substack\.com\/(?:@[^/]+|home\/post)\/p-(\d+)/i
  );
  if (readerIdMatch) {
    apiUrl = `https://substack.com/api/v1/posts/by-id/${readerIdMatch[1]}`;
    lookupLabel = `Substack API (by-id:${readerIdMatch[1]})`;
  } else {
    // 2. Canonical Substack or custom-domain post URL: https://<host>/p/<slug>
    try {
      const parsed = new URL(cleanUrl);
      const slugMatch = parsed.pathname.match(/^\/p\/([^/?#]+)\/?$/i);
      if (slugMatch && slugMatch[1]) {
        const slug = slugMatch[1];
        apiUrl = `https://${parsed.hostname}/api/v1/posts/${encodeURIComponent(slug)}`;
        lookupLabel = `Substack API (${parsed.hostname}/p/${slug})`;
      }
    } catch (_) {}
  }

  if (!apiUrl) return null;

  try {
    const res = await fetch(apiUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Sourceverse-Substack-Extractor',
        'Accept': 'application/json'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) return null;

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('json')) return null;

    const data = await res.json();
    const post = data?.post || data;
    if (!post || typeof post !== 'object') return null;

    const bodyHtml = post.body_html || '';
    const fallbackText = post.truncated_body_text || '';
    if (!bodyHtml && !fallbackText) return null;

    let text = '';
    if (bodyHtml) {
      const cleanedHtml = bodyHtml
        .replace(/<div[^>]*class="[^"]*subscription-widget[^"]*"[^>]*>[\s\S]*?<\/div>/gi, '')
        .replace(/<button[\s\S]*?<\/button>/gi, '');
      const { convert } = await import('html-to-text');
      text = convert(cleanedHtml, {
        wordwrap: false,
        selectors: [
          { selector: 'a', options: { ignoreHref: true } },
          { selector: 'img', format: 'skip' }
        ]
      })
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    } else {
      text = String(fallbackText).trim();
    }

    if (text.length < 60) return null;

    const audience = post.audience || 'everyone';
    const reportedWords = Number(post.wordcount) || 0;
    const extractedWords = text.split(/\s+/).filter(Boolean).length;
    const isPaywalled = audience === 'only_paid' || audience === 'founding';
    const isTruncated =
      isPaywalled &&
      ((reportedWords > 0 && extractedWords < reportedWords * 0.65) || extractedWords < 350);

    return {
      title: String(post.title || 'Substack Post').trim(),
      subtitle: String(post.subtitle || '').trim(),
      text,
      canonicalUrl: post.canonical_url || cleanUrl,
      audience,
      reportedWords,
      extractedWords,
      isPaywalled,
      isTruncated,
      coverImage: post.cover_image || null,
      method: `${lookupLabel}${isTruncated ? ` [PAYWALLED PREVIEW ${extractedWords}/${reportedWords || '?'}w]` : ''}`
    };
  } catch (_) {
    return null;
  }
}

const LANG_DISPLAY_NAMES = {
  en: 'English',
  fr: 'French',
  es: 'Spanish',
  de: 'German',
  it: 'Italian',
  pt: 'Portuguese'
};

function resolveOutputLanguage(code) {
  if (!code) return null;
  const clean = String(code).trim().toLowerCase();
  if (!clean) return null;
  return LANG_DISPLAY_NAMES[clean] || clean;
}

function buildLanguageLockBlock(code, { isBatch = false } = {}) {
  const langName = resolveOutputLanguage(code);
  if (!langName) return '';
  if (isBatch) {
    return `
HARD OUTPUT LANGUAGE LOCK (--lang=${code}):
- Write ALL group headings, poems, and bookmark descriptions strictly in natural, idiomatic ${langName}.
- Even if a bookmarked article, X post, or transcript is in French or another language, summarize and versify it cleanly in ${langName} without switching languages.`;
  }
  return `
HARD OUTPUT LANGUAGE LOCK (--lang=${code}):
- Write the ENTIRE poem, stanzas, and every line of the "## Visual Scene Prompts" section strictly in natural, idiomatic ${langName}.
- Even if the scraped source text, quotations, or headings are in French or another language, transpose all arguments, idioms, and claims cleanly into metrical ${langName} verse.
- Do NOT code-switch or leave full clauses or stanzas in the source language (isolated proper nouns or established terms excepted).
- Maintain strict ${langName} prosody, stress rhythm, and rhyme throughout.`;
}

async function callGeminiVersifier(modelName, promptText) {
  return callGeminiText(modelName || DEFAULT_GEMINI_MODEL, {
    prompt: promptText,
    maxOutputTokens: 8192
  });
}

/**
 * Dispatches bookmark batch curation through model-registry.js so Gemini (default: Helium
 * with GEMINI_SAFETY_BLOCK_NONE), Grok (--grok), and local llama.cpp (--12b / --e4b) all
 * share the exact same model flags and conventions as --url= mode, grow-verse-profile.js,
 * and vertical_thread18.js.
 */
async function callBatchCurationLLM(modelSpec, fullPrompt) {
  let rawMarkdown = '';

  if (modelSpec.provider === 'gemini') {
    const thinkingLvl = modelSpec.generationConfig?.thinkingConfig?.thinkingLevel || 'default';
    console.log(`🧠 Curating bookmark batch with Gemini [${modelSpec.id}] (thinking=${thinkingLvl}, safety=BLOCK_NONE)...`);
    rawMarkdown = await callGeminiText(modelSpec.id, {
      prompt: fullPrompt,
      temperature: 1.0,
      maxOutputTokens: 12288,
      thinkingLevel: modelSpec.generationConfig?.thinkingConfig?.thinkingLevel,
      timeoutMs: 180000
    });
  } else if (modelSpec.provider === 'local') {
    const apiModel = modelSpec.apiModel || modelSpec.id;
    console.log(`🧠 Curating bookmark batch with local llama.cpp [${apiModel}]...`);
    const response = await fetch('http://localhost:8080/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(180000),
      body: JSON.stringify({
        model: apiModel,
        messages: [{ role: 'user', content: fullPrompt }],
        chat_template_kwargs: { enable_thinking: false },
        temperature: modelSpec.generationConfig?.temperature ?? 0.65,
        max_tokens: 12288
      })
    });
    if (!response.ok) {
      throw new Error(`Local LLM API error (${response.status}): ${(await response.text()).slice(0, 300)}`);
    }
    const apiData = await response.json();
    rawMarkdown = String(apiData.choices?.[0]?.message?.content || '').trim();
  } else {
    const grokModel = modelSpec.id || DEFAULT_GROK_MODEL;
    console.log(`🧠 Curating bookmark batch with Grok [${grokModel}]...`);
    const response = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.XAI_API_KEY}`
      },
      signal: AbortSignal.timeout(180000),
      body: JSON.stringify({
        model: grokModel,
        messages: [{ role: 'user', content: fullPrompt }],
        temperature: 1,
        max_tokens: 12288,
        reasoning_effort: modelSpec.generationConfig?.reasoning_effort || 'low'
      })
    });
    if (!response.ok) {
      throw new Error(`Grok API error (${response.status}): ${(await response.text()).slice(0, 300)}`);
    }
    const apiData = await response.json();
    const message = apiData.choices?.[0]?.message || {};
    rawMarkdown = String(message.content || '').trim();
    if (!rawMarkdown && message.reasoning_content) {
      rawMarkdown = String(message.reasoning_content)
        .replace(/<thought>|<\/thought>|Thinking\.\.\.|\.\.\.done thinking\./gi, '')
        .trim();
    }
  }

  // Strip accidental outer markdown code fence if the model wrapped the full digest
  const cleaned = rawMarkdown
    .replace(/^```(?:markdown|md)?\s*\r?\n/i, '')
    .replace(/\r?\n```\s*$/i, '')
    .trim();

  if (!cleaned) {
    throw new Error(`Empty curation output returned by ${modelSpec.id}.`);
  }
  return cleaned;
}

function normalizeSpeakerMatchStr(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function speakerNamesMatch(candidateName, candidateShort, targetName) {
  const targetNorm = normalizeSpeakerMatchStr(targetName);
  if (!targetNorm) return false;
  const candNorm = normalizeSpeakerMatchStr(candidateName);
  const shortNorm = normalizeSpeakerMatchStr(candidateShort);

  if (candNorm && (candNorm === targetNorm || candNorm.includes(targetNorm) || targetNorm.includes(candNorm))) {
    return true;
  }
  if (shortNorm && (shortNorm === targetNorm || targetNorm.split(' ').includes(shortNorm))) {
    return true;
  }

  const targetTokens = targetNorm.split(' ').filter(t => t.length > 2);
  const candTokens = candNorm.split(' ').filter(t => t.length > 2);
  if (targetTokens.length >= 2 && candTokens.length >= 2) {
    const tLast = targetTokens[targetTokens.length - 1];
    const cLast = candTokens[candTokens.length - 1];
    if (tLast === cLast && targetTokens[0] === candTokens[0]) return true;
  }
  return false;
}

async function resolveGenSpeakerIsolation({
  isEnsembleMode,
  authorProfile,
  explicitTargetSpeaker = '',
  fromEnsembleSlug = '',
  excludedSpeakers = [],
  explicitCastList = []
}) {
  if (isEnsembleMode) {
    return {
      active: false,
      targetSpeaker: '',
      fromEnsembleSlug: '',
      targetFingerprint: null,
      negativeFilters: [],
      combinedCast: explicitCastList
    };
  }

  const hasTrigger = Boolean(
    explicitTargetSpeaker || fromEnsembleSlug || excludedSpeakers.length > 0
  );
  if (!hasTrigger) {
    return {
      active: false,
      targetSpeaker: '',
      fromEnsembleSlug: '',
      targetFingerprint: null,
      negativeFilters: [],
      combinedCast: explicitCastList
    };
  }

  const resolvedTarget = explicitTargetSpeaker || authorProfile?.authorName || '';
  if (!resolvedTarget) {
    return {
      active: false,
      targetSpeaker: '',
      fromEnsembleSlug: '',
      targetFingerprint: null,
      negativeFilters: [],
      combinedCast: explicitCastList
    };
  }

  let ensembleProfile = null;
  let cleanEnsembleSlug = '';
  if (fromEnsembleSlug) {
    cleanEnsembleSlug = fromEnsembleSlug.replace(/\.json$/i, '').toLowerCase();
    const ensemblePath = path.join(process.cwd(), 'author-profiles', `${cleanEnsembleSlug}.json`);
    try {
      ensembleProfile = JSON.parse(await fs.readFile(ensemblePath, 'utf8'));
    } catch (e) {
      console.error(`❌ Could not load --from-ensemble profile at ${ensemblePath}: ${e.message}`);
      process.exit(1);
    }
  }

  let targetFingerprint = null;
  const negativeFilters = [];
  const seenNeg = new Set();

  const addNeg = (entry) => {
    const norm = normalizeSpeakerMatchStr(entry.speaker);
    if (!norm || seenNeg.has(norm)) return;
    if (speakerNamesMatch(entry.speaker, entry.shortLabel || '', resolvedTarget)) return;
    seenNeg.add(norm);
    negativeFilters.push(entry);
  };

  const dynamics = Array.isArray(ensembleProfile?.castDynamics) ? ensembleProfile.castDynamics : [];
  for (const dyn of dynamics) {
    if (speakerNamesMatch(dyn.speaker, dyn.shortLabel, resolvedTarget)) {
      targetFingerprint = dyn;
    } else {
      addNeg({
        speaker: dyn.speaker,
        shortLabel: dyn.shortLabel || '',
        role: dyn.role || 'Co-host',
        verbalTics: dyn.verbalTics || '',
        framingInstinct: dyn.framingInstinct || ''
      });
    }
  }

  for (const exName of excludedSpeakers) {
    addNeg({
      speaker: exName,
      shortLabel: '',
      role: 'Interviewer / Co-host (exclude)',
      verbalTics: '',
      framingInstinct: ''
    });
  }

  for (const castMember of explicitCastList) {
    addNeg({
      speaker: castMember,
      shortLabel: '',
      role: 'Other participant on panel (exclude)',
      verbalTics: '',
      framingInstinct: ''
    });
  }

  const combinedCast = [...new Set([
    ...explicitCastList,
    ...(Array.isArray(ensembleProfile?.castRoster) ? ensembleProfile.castRoster : []),
    resolvedTarget,
    ...excludedSpeakers
  ].filter(Boolean))];

  return {
    active: true,
    targetSpeaker: resolvedTarget,
    fromEnsembleSlug: cleanEnsembleSlug,
    targetFingerprint,
    negativeFilters,
    combinedCast
  };
}

function buildGenSpeakerIsolationBlock(isolation) {
  if (!isolation?.active) return '';
  const lines = [
    `\n### TARGET SPEAKER ISOLATION (ACTIVE — "${isolation.targetSpeaker}" ONLY)`,
    `- Versify ONLY the arguments, observations, anecdotes, and conclusions spoken by **${isolation.targetSpeaker}**.`,
    `- Treat interviewer questions, co-host banter, ad reads, or guest remarks purely as silent conversational context — do NOT adopt other speakers' theses, stories, or jokes as the narrator's own.`,
    `- Even if ${isolation.targetSpeaker} occasionally asks questions as an interviewer, focus the poem on ${isolation.targetSpeaker}'s own framing and commentary rather than turning the guest's answers into ${isolation.targetSpeaker}'s voice.`,
    `- If a chunk contains virtually no substantive turns from ${isolation.targetSpeaker}, output exactly \`[NO_TARGET_SPEAKER_TURNS]\` and nothing else for that chunk.`
  ];

  if (isolation.targetFingerprint) {
    const tf = isolation.targetFingerprint;
    lines.push(
      `- **Target Speaker Fingerprint (from \`${isolation.fromEnsembleSlug}.json\`):** ${tf.speaker}${tf.shortLabel ? ` (${tf.shortLabel})` : ''} — Role: ${tf.role}. Verbal tics: ${tf.verbalTics}. Framing instinct: ${tf.framingInstinct}.`
    );
  }

  if (isolation.negativeFilters?.length > 0) {
    lines.push(`- **EXCLUDED SPEAKERS (NEGATIVE-FILTER HINTS — IGNORE THEIR TURNS):**`);
    for (const nf of isolation.negativeFilters) {
      const detailParts = [
        nf.role ? `Role: ${nf.role}` : '',
        nf.verbalTics ? `Tics: ${nf.verbalTics}` : '',
        nf.framingInstinct ? `Framing: ${nf.framingInstinct}` : ''
      ].filter(Boolean).join(' | ');
      lines.push(`  * **${nf.speaker}**${detailParts ? ` (${detailParts})` : ''}`);
    }
  }

  return lines.join('\n');
}

async function runVersificationMode(
  url,
  targetModel,
  profileSlug = null,
  useCriticalLens = false,
  useSecondaryForm = false,
  outputLangCode = null,
  options = {}
) {
  const {
    forceEnsemble = false,
    explicitCast = [],
    sampleWindows = false,
    maxSampleChars = 28000,
    targetSpeaker = '',
    fromEnsembleSlug = '',
    excludedSpeakers = [],
    sliceSpec = null,
    keepAds = false
  } = options;
  const outputLangName = resolveOutputLanguage(outputLangCode);
  console.log(`\n🚀 Entering Versification Mode for URL: ${url}`);
  console.log(`   Target Processing Engine: ${targetModel}`);
  if (outputLangCode) {
    console.log(`   🌐 Output Language Lock : ${outputLangName} (--lang=${outputLangCode})`);
  }
  if (forceEnsemble) {
    console.log(`   🎙️  Mode Override       : ensemble (--mode=ensemble)`);
  }

  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }
  let sharedBrowser = await firefox.launch({ headless: true });
  let fullText = '';
  let title = 'Untitled Resource';
  let scrapeMethod = 'Unknown';
  let ytContext = null;
  let speakerTurnCount = 0;

  let targetFetchUrl = url
    .replace(/^https?:\/\/[^/]+\.cdn\.ampproject\.org\/[vc]\/(s\/)?/i, 'https://')
    .replace(/\.amp(\?.*|#.*)?$/i, '');

  // Direct Substack JSON API extraction (handles both substack.com/@user/p-<id> AND https://<host>/p/<slug>)
  if (!isXUrl(targetFetchUrl) && !targetFetchUrl.includes('youtube.com') && !targetFetchUrl.includes('youtu.be')) {
    const subPost = await fetchSubstackPostDirect(targetFetchUrl);
    if (subPost?.text) {
      targetFetchUrl = subPost.canonicalUrl || targetFetchUrl;
      title = subPost.title || title;
      fullText = subPost.text;
      scrapeMethod = subPost.method;
      console.log(`  📡 Extracted ${fullText.length} chars (${subPost.extractedWords}w) via ${scrapeMethod}`);
      if (subPost.isTruncated) {
        console.warn(
          `  ⚠️ Paywall notice: Substack returned a truncated preview (${subPost.extractedWords}/${subPost.reportedWords || '?'} words, audience=${subPost.audience}).`
        );
      }
    }
  }

 if (targetFetchUrl.includes('youtube.com') || targetFetchUrl.includes('youtu.be')) {
    const videoId = getYouTubeVideoID(targetFetchUrl);
    if (videoId) targetFetchUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const [transcriptResult, fetchedYtContext] = await Promise.all([
      extractYouTubeTranscript(targetFetchUrl, true),
      fetchYouTubeVideoContext(targetFetchUrl)
    ]);
    fullText = transcriptResult.transcript;
    speakerTurnCount = transcriptResult.speakerTurnCount || 0;
    ytContext = fetchedYtContext;

    if (!fullText) {
      console.log(`  ⚠️ No VTT subtitles found; falling back to local Whisper audio transcription...`);
      fullText = await extractAndAnalyzeAudio(targetFetchUrl, 600);
    }

    if (fullText) {
      const adStrip = stripSponsorAdReads(fullText, { enabled: !keepAds });
      fullText = adStrip.text;
      if (adStrip.removedCount > 0) {
        speakerTurnCount = countSpeakerTurns(fullText);
        console.log(`  🧹 Stripped ${adStrip.removedCount} podcast sponsor/bumper block(s) (~${adStrip.removedChars} chars removed).`);
      }
    }

    const turnTag = speakerTurnCount > 0 ? `, ${speakerTurnCount} >> turns` : '';
    const chapTag = ytContext?.chapters?.length ? `, ${ytContext.chapters.length} chapters` : '';
    scrapeMethod = fullText.includes('[Local Whisper Transcript]')
      ? 'YouTube Audio -> Local Whisper'
      : `YouTube VTT Subtitles (yt-dlp${turnTag}${chapTag})`;

    if (ytContext?.title) {
      title = ytContext.title;
    } else {
      try {
        const { result } = await ogs({ url: targetFetchUrl, timeout: 12000 });
        if (result?.ogTitle) title = result.ogTitle;
      } catch (e) {}
    }
  } else {
    let ogsSuccess = fullText.length > 200;

    if (isXUrl(targetFetchUrl)) {
      try {
        console.log('  fx/vx Twitter API extract...');
        const fx = await fetchXViaFx(targetFetchUrl);
        if (fx?.ogDescription) {
          if (fx.kind === 'x-fx-article' && fx.canonicalUrl && fx.canonicalUrl !== targetFetchUrl) {
            console.log(`  📌 Pinned X Article to canonical root URL: ${fx.canonicalUrl}`);
            targetFetchUrl = fx.canonicalUrl;
          }
          title = fx.ogTitle || title;
          fullText = fx.ogDescription;
          const countTag = fx.threadCount && fx.threadCount > 1 ? `, ${fx.threadCount} posts` : '';
          scrapeMethod = `FxTwitter API (${fx.kind}${countTag})`;
          ogsSuccess = fx.kind === 'x-fx-thread' || fx.kind === 'x-fx-article';
          console.log(`  fx/vx got ${fullText.length} chars (${fx.kind})`);
        }
      } catch (e) {
        console.warn(`  fx/vx failed: ${e.message}`);
      }

      if (!ogsSuccess) {
        console.log('  Checking X page DOM via Playwright for downward self-thread replies...');
        const pwData = await fetchWithPlaywright(targetFetchUrl, sharedBrowser, true);
        if (
          pwData?.ogDescription &&
          (pwData.threadCount > 1 || pwData.kind === 'article' || !fullText) &&
          pwData.ogDescription.length > fullText.length
        ) {
          title = pwData.ogTitle || title;
          fullText = pwData.ogDescription;
          scrapeMethod = `Playwright X Thread DOM (${pwData.threadCount || 1} posts)`;
          ogsSuccess = true;
          console.log(`  Playwright expanded X thread to ${fullText.length} chars (${pwData.threadCount} posts).`);
        } else if (fullText.length > 0) {
          ogsSuccess = true; // Keep fx single-post text if no downward self-thread existed
        }
      }
    }

    if (!ogsSuccess) {
      try {
        const { result, html } = await ogs({ url: targetFetchUrl, timeout: 12000 });
        if (result?.ogTitle) title = result.ogTitle;
        if (html) {
          const cleanHtml = extractMainArticleText(html);
          const sanitizeHtml = (await import('sanitize-html')).default;
          const sanitizedHtml = sanitizeHtml(cleanHtml, { allowedTags: ['main', 'article', 'p', 'h1', 'h2', 'h3', 'section', 'blockquote'] });
          const { convert } = await import('html-to-text');
          fullText = convert(sanitizedHtml, { wordwrap: false }).replace(/\s+/g, ' ').trim();
          if (fullText.length > 200) {
            ogsSuccess = true;
            scrapeMethod = 'OGS + HTML Article Parser';
          }
        }
      } catch (e) {}
    }

    if (!ogsSuccess) {
      const pwData = await fetchWithPlaywright(targetFetchUrl, sharedBrowser, true);
      if (pwData?.ogDescription) {
        title = pwData.ogTitle || title;
        fullText = pwData.ogDescription || '';
        scrapeMethod = 'Playwright Full DOM Extractor';
      }
    }
  }
  await sharedBrowser.close();

  if (!fullText || fullText.trim().length === 0) {
    console.error("❌ Error: Extraction completely empty. Versification cannot proceed.");
    process.exit(1);
  }

// Load evolved author verse profile if --profile=<slug> was provided
  
  let authorProfile = null;
  if (profileSlug) {
    const cleanSlug = profileSlug.replace(/\.json$/i, '').toLowerCase();
    const profilePath = path.join(process.cwd(), 'author-profiles', `${cleanSlug}.json`);
    try {
      authorProfile = JSON.parse(await fs.readFile(profilePath, 'utf8'));
      console.log(`🎭 Loaded Evolved Verse Profile: ${authorProfile.authorName} (Reading #${authorProfile.readingsCount})`);
      console.log(`   👉 Genre Match: ${authorProfile.verseGenreMatch?.primaryGenreKey} — ${authorProfile.verseGenreMatch?.formLabel}`);
    } catch (e) {
      console.error(`❌ Could not load profile at ${profilePath}. Run grow-verse-profile.js first.`);
      process.exit(1);
    }
  }

  const activeGenreInfo = authorProfile
    ? (useSecondaryForm && authorProfile.verseGenreMatch?.secondaryGenreKey
        ? {
            genreKey: authorProfile.verseGenreMatch.secondaryGenreKey,
            formLabel: authorProfile.verseGenreMatch.secondaryFormLabel || authorProfile.verseGenreMatch.secondaryGenreKey,
            meterAndStanza: authorProfile.verseGenreMatch.secondaryMeterAndStanza || authorProfile.verseGenreMatch.meterAndStanza,
            isSecondary: true
          }
        : {
            genreKey: authorProfile.verseGenreMatch?.primaryGenreKey || 'TRADITIONAL_VERSE',
            formLabel: authorProfile.verseGenreMatch?.formLabel || 'Traditional Verse',
            meterAndStanza: authorProfile.verseGenreMatch?.meterAndStanza || '',
            isSecondary: false
          })
    : null;

  if (authorProfile && activeGenreInfo?.isSecondary) {
    console.log(`   🎭 Using Secondary Form (--secondary-form): ${activeGenreInfo.genreKey} — ${activeGenreInfo.formLabel}`);
  } else if (authorProfile?.verseGenreMatch?.secondaryGenreKey) {
    console.log(`   ℹ️  Secondary form available via --secondary-form: ${authorProfile.verseGenreMatch.secondaryGenreKey}`);
  }

  const isEnsembleMode = Boolean(forceEnsemble || authorProfile?.profileMode === 'ensemble');
  const speakerIsolation = await resolveGenSpeakerIsolation({
    isEnsembleMode,
    authorProfile,
    explicitTargetSpeaker: targetSpeaker,
    fromEnsembleSlug,
    excludedSpeakers,
    explicitCastList: explicitCast
  });

  const activeCastRoster = speakerIsolation.active
    ? speakerIsolation.combinedCast
    : explicitCast.length > 0
    ? explicitCast
    : (Array.isArray(authorProfile?.castRoster) ? authorProfile.castRoster : []);

  if (isEnsembleMode) {
    console.log(`   🎭 Ensemble Dialogue Mode ACTIVE${activeCastRoster.length ? ` (Cast: ${activeCastRoster.join(', ')})` : ''}`);
  } else if (speakerIsolation.active) {
    const negNames = speakerIsolation.negativeFilters.map(n => n.speaker).join(', ');
    console.log(
      `   🎯 Target Speaker Isolation ACTIVE: "${speakerIsolation.targetSpeaker}"${
        speakerIsolation.fromEnsembleSlug ? ` | from-ensemble=${speakerIsolation.fromEnsembleSlug}` : ''
      }${negNames ? ` | excluding=[${negNames}]` : ''}`
    );
  }

  const exemplarsBlock =
    authorProfile && Array.isArray(authorProfile.voiceExemplars) && authorProfile.voiceExemplars.length > 0
      ? `\n- **Verbatim Voice Exemplars (Echo this syntactic cadence & ironic register — do NOT copy topics verbatim):**\n` +
        authorProfile.voiceExemplars
          .slice(0, isEnsembleMode ? 6 : 5)
          .map(ex => `  * ${ex.speaker ? `[${ex.speaker}] ` : ''}"${ex.quote}" (${ex.device})`)
          .join('\n')
      : '';

  const castDynamicsBlock =
    isEnsembleMode && Array.isArray(authorProfile?.castDynamics) && authorProfile.castDynamics.length > 0
      ? `\n### ENSEMBLE CAST & CONVERSATIONAL CHEMISTRY\n` +
        (authorProfile.chemistryArc ? `${authorProfile.chemistryArc}\n` : '') +
        authorProfile.castDynamics
          .map(c => `- **${c.shortLabel || c.speaker}:** (${c.speaker} — ${c.role}) Tics: ${c.verbalTics} | Framing: ${c.framingInstinct} | Friction: ${c.frictionPairs}`)
          .join('\n')
      : isEnsembleMode && activeCastRoster.length > 0
      ? `\n### ENSEMBLE CAST\n- Stage the poem as a rhymed dramatic verse roundtable featuring: ${activeCastRoster.join(', ')}.`
      : '';

  const speakerIsolationBlock = buildGenSpeakerIsolationBlock(speakerIsolation);
  const ytContextHeader = formatYouTubeContextHeader(ytContext, activeCastRoster);
  const episodeContextBlock = ytContextHeader
    ? `\n### EPISODE / VIDEO CONTEXT (Use to infer speakers, guests, and topic shifts)\n${ytContextHeader}${
        speakerTurnCount > 0
          ? `\n- Note: Leading ">> " lines in the transcript indicate YouTube speaker transitions (that the speaker changed, not who spoke — infer identity from names, verbal tics, and context above).`
          : ''
      }`
    : '';

  let payloadForChunking = fullText;
  let activeSliceInfo = null;
  if (sliceSpec) {
    const allSlices = splitTextIntoSlices(fullText, sliceSpec.total);
    const chosenIdx = Math.min(sliceSpec.part, allSlices.length) - 1;
    payloadForChunking = allSlices[chosenIdx];
    activeSliceInfo = {
      part: chosenIdx + 1,
      total: allSlices.length,
      pctStart: Math.round((chosenIdx * 100) / allSlices.length),
      pctEnd: Math.round(((chosenIdx + 1) * 100) / allSlices.length),
      charLength: payloadForChunking.length
    };
    console.log(
      `✂️  --slice=${activeSliceInfo.part}/${activeSliceInfo.total} active: selected Act ${activeSliceInfo.part} of ${activeSliceInfo.total} (~${activeSliceInfo.pctStart}%–${activeSliceInfo.pctEnd}%, ${payloadForChunking.length} of ${fullText.length} chars).`
    );
  }

  let usedWindowSampling = false;
  if (sampleWindows && payloadForChunking.length > maxSampleChars) {
    const preLen = payloadForChunking.length;
    const winRes = sampleTranscriptWindows(payloadForChunking, maxSampleChars);
    payloadForChunking = winRes.sampled;
    usedWindowSampling = winRes.wasSampled;
    console.log(`📐 --sample-windows active: sampled Opening / Middle / Closing windows (${preLen} -> ${payloadForChunking.length} chars).`);
  }

  const sliceContextBlock = activeSliceInfo
    ? `\n### ACT / SLICE SCOPE (Act ${activeSliceInfo.part} of ${activeSliceInfo.total} — ~${activeSliceInfo.pctStart}%–${activeSliceInfo.pctEnd}% of full interview)\n- This payload is Act ${activeSliceInfo.part} of a ${activeSliceInfo.total}-part division of a long conversation. Shape it into a cohesive, self-contained poetic movement with a crisp opening hook and a decisive closing cadence.`
    : '';

  console.log(`Extracted text payload length: ${payloadForChunking.length} characters${usedWindowSampling || activeSliceInfo ? ` (from ${fullText.length} total)` : ''}. Fracturing into stanzas...`);
  const chunks = chunkTextSmart(payloadForChunking, 20000);
  let activePoemBody = '';

  for (let i = 0; i < chunks.length; i++) {
    console.log(`\n[Chunk ${i + 1}/${chunks.length}] Dispatching Context Block to ${targetModel}...`);

    const lensDirective =
      authorProfile && useCriticalLens
        ? isEnsembleMode
          ? `\n- **Ensemble Roundtable Lens (ACTIVE):** Treat the following external Text Segment as a fresh topic brought to the ${authorProfile.authorName} table. Preserve its factual claims, and stage the ensemble cast debating, poking holes in, and riffing on its premises in rhymed verse dialogue using each host's authentic framing instincts and friction dynamics.`
          : `\n- **Cross-Pollination Critical Lens (ACTIVE):** Treat the following Text Segment as external raw material observed through ${authorProfile.authorName}'s critical lens. Preserve the text's factual claims and events, but filter, judge, and reframe its premises through ${authorProfile.authorName}'s signature understatement, skepticism, and ironic detachment rather than adopting the original writer's sympathies.`
        : '';

    const secondaryOverrideNote =
      activeGenreInfo?.isSecondary
        ? `\n- **SECONDARY FORM OVERRIDE ACTIVE:** Adapt ${authorProfile.authorName}'s voice into their secondary form (${activeGenreInfo.formLabel}: ${activeGenreInfo.meterAndStanza}) rather than their primary form.`
        : '';

    const ensembleFormatRules = isEnsembleMode
      ? `\n- **DRAMATIC VERSE DIALOGUE FORMAT:** Format speaker turns with bold uppercase speaker cues on their own line (e.g., **JASON:**, **CHAMATH:**, **FRIEDBERG:**, **SACKS:**) immediately above that speaker's rhymed verse lines. Preserve genuine back-and-forth repartee, interruptions, shared couplets, and contrasting viewpoints — do NOT collapse the panel into a single narrator.`
      : '';

    const languageLockBlock = buildLanguageLockBlock(outputLangCode);

    const baseInstruction = authorProfile
      ? `${authorProfile.masterVersePrompt}

### MANDATORY PROSODIC SPECIFICATION (${activeGenreInfo.formLabel})
- **Target Form & Meter:** ${activeGenreInfo.meterAndStanza}${secondaryOverrideNote}
- **Ironic & Rhetorical Posture:** ${authorProfile.stylisticInvariants?.ironicTemperature}
- **Opening/Closing Cadence:** ${authorProfile.stylisticInvariants?.openingAndClosingMoves}${exemplarsBlock}
- **Strict Anti-Patterns (Forbidden):** ${(authorProfile.antiPatterns || []).join('; ')}${lensDirective}${ensembleFormatRules}${castDynamicsBlock}${speakerIsolationBlock}${episodeContextBlock}${sliceContextBlock}
- Do not add intro summaries, conversational remarks, or markdown code fences. Output the raw text poem stanzas (and the Visual Scene Prompts section when requested on the final chunk) only.
- Place every individual metrical line on its own separate vertical line (never join two lines on the same line with "|" or "/").${languageLockBlock}`
      : isEnsembleMode
      ? `You are a master dramatic satirist and verse playwright. Adapt this multi-speaker discussion into a brisk, witty Restoration salon dialogue in strict rhymed metrical verse (heroic or tetrameter couplets, AABB).
Guidelines:${ensembleFormatRules}${castDynamicsBlock}${episodeContextBlock}${sliceContextBlock}
- Preserve the distinct personalities, arguments, interruptions, and humorous friction among the speakers.
- Adhere strictly to clean rhyme and rhythmic swing; avoid loose slant rhymes or unrhymed prose script lines.
- Do not add intro summaries, conversational remarks, or markdown code fences. Output the raw verse dialogue stanzas (and the Visual Scene Prompts section when requested on the final chunk) only.
- Place every individual metrical line on its own separate vertical line (never join two lines on the same line with "|" or "/").${languageLockBlock}`
      : `You are an elite traditional poet. Adapt this text segment into high-quality, deeply insightful, truthful, and humorous traditional rhymed and metrical verse.${speakerIsolationBlock}${episodeContextBlock}${sliceContextBlock}
Guidelines:
- Arrange layout into distinct, coherent stanzas.
- Adhere strictly to traditional rhyme schemes (e.g. AABB or ABAB) and rhythm (e.g. flawless iambic pentameter or ballad meter). Avoid loose slant rhymes.
- Infuse the verses with intellectual depth, facts derived exactly from the text, and clever humor.
- Do not add intro summaries, conversational remarks, or markdown code fences. Output the raw text poem stanzas (and the Visual Scene Prompts section when requested on the final chunk) only.
- Place every individual metrical line on its own separate vertical line (never join two lines on the same line with "|" or "/").${languageLockBlock}`;

    let userSegment = `Text Segment (Chunk ${i + 1} of ${chunks.length}):\n${chunks[i]}`;

    // Multi-chunk seam control: prevent premature conclusions on early chunks and keep continuity tight on later chunks
    if (chunks.length > 1 && i < chunks.length - 1) {
      userSegment += `\n\nMULTI-CHUNK CONTINUATION (Chunk ${i + 1} of ${chunks.length}): More of the source essay follows in subsequent chunks. Do NOT write a concluding summary, grand moral, or final closing cadence yet—end cleanly at a stanza boundary that leaves momentum open for Chunk ${i + 2}.`;
    }

    if (i > 0) {
      // Pass recent stanzas (capped at ~4,500 chars) so meter/rhyme carry seamlessly without crowding the new source chunk
      const recentStanzas = activePoemBody.length > 4500
        ? `[Earlier stanzas omitted]\n\n` + activePoemBody.slice(-4500)
        : activePoemBody;
      userSegment += `\n\nCONTINUATION CONTEXT: Continue the poem directly from the stanzas below without re-introducing the topic or repeating opening lines. Maintain identical stanza architecture, meter, rhyme discipline, and ironic register:\n${recentStanzas}`;
    }

    if (i === chunks.length - 1) {
      if (chunks.length > 1) {
        userSegment += `\n\nFINAL CHUNK (${chunks.length}/${chunks.length}): Bring the poem to its definitive closing cadence and resolution now.`;
      }
      userSegment += `\n\nFINAL STEP — VISUAL SCENE PROMPTS: After completing the final stanza of the poem, leave a blank line and add a section titled exactly "## Visual Scene Prompts" containing 3 distinct, vivid, satirical/editorial image prompts (FLUX/Krea style) illustrating key scenes or metaphors from the poem. Format each on its own line starting with "Prompt 1:", "Prompt 2:", and "Prompt 3:".${outputLangName ? ` Write all 3 image prompts strictly in ${outputLangName}.` : ''}`;
    }

    try {
      let stanzas = '';
      const modelSpec = getModelSpec(targetModel);

      if (modelSpec.provider === 'gemini') {
        const fullGeminiPrompt = `${baseInstruction}\n\n${userSegment}`;
        stanzas = await callGeminiVersifier(modelSpec.id, fullGeminiPrompt);
      } else {
        let apiUrl = 'https://api.x.ai/v1/chat/completions';
        let headers = {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.XAI_API_KEY}`,
        };
        let bodyPayload = {};

        // Prevent Grok from getting stuck in a 90s syllable-counting scratchpad loop:
        const grokSystemPrompt = `${baseInstruction}\n\nEXECUTION DIRECTIVE: Compose the verse directly by natural acoustic rhythm and ear. Do NOT count syllables word-by-word, audit caesura indices, or draft multiple trial versions inside your internal reasoning scratchpad.`;

        if (modelSpec.provider === 'local') {
          apiUrl = 'http://localhost:8080/v1/chat/completions';
          headers = { 'Content-Type': 'application/json' };
          bodyPayload = {
            model: modelSpec.apiModel || modelSpec.id,
            messages: [
              { role: 'system', content: baseInstruction },
              { role: 'user', content: userSegment }
            ],
            chat_template_kwargs: { enable_thinking: false },
            temperature: modelSpec.generationConfig?.temperature ?? 0.65,
            max_tokens: 4096
          };
        } else {
          bodyPayload = {
            model: modelSpec.id || DEFAULT_MODEL,
            messages: [
              { role: 'system', content: grokSystemPrompt },
              { role: 'user', content: userSegment }
            ],
            temperature: modelSpec.generationConfig?.temperature ?? 0.85,
            max_tokens: 4096,
            reasoning_effort: modelSpec.generationConfig?.reasoning_effort || "low",
          };
        }

        const response = await fetch(apiUrl, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(90000),
          body: JSON.stringify(bodyPayload),
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => '');
          throw new Error(`API Status: ${response.status} ${errText.slice(0, 200)}`);
        }

        const apiData = await response.json();
        const message = apiData.choices[0].message;
        stanzas = (message.content || '').trim();

        if (!stanzas && message.reasoning_content) {
          console.log(`   [Engine Note] Standard content empty. Extracting from reasoning_content...`);
          stanzas = message.reasoning_content
            .replace(/<thought>|<\/thought>|Thinking\.\.\.|\.\.\.done thinking\./gi, '')
            .trim();
        }
      }

      if (speakerIsolation.active && stanzas && /\[NO_TARGET_SPEAKER_TURNS\]/i.test(stanzas)) {
        const cleanedNoTurn = stanzas.replace(/\[NO_TARGET_SPEAKER_TURNS\]/gi, '').trim();
        if (!cleanedNoTurn) {
          console.log(`⏭️ [Chunk ${i + 1}/${chunks.length}] Target speaker "${speakerIsolation.targetSpeaker}" had no substantive turns in this chunk; skipping.`);
          continue;
        }
        stanzas = cleanedNoTurn;
      }

      if (!stanzas) {
        console.warn(`⚠️ Warning: Model returned a blank string on chunk ${i + 1}.`);
      }

      console.log(`[Chunk ${i + 1}/${chunks.length}] Generation successful.`);
      activePoemBody += (activePoemBody ? '\n\n' : '') + stanzas;
    } catch (err) {
      console.error(`❌ Failed on chunk ${i + 1} with ${targetModel}: ${err.message}`);
      if (getModelSpec(targetModel).provider !== 'gemini' && (process.env.GEMINI_API_KEY1 || process.env.GEMINI_API_KEY)) {
        console.log(`🔄 Falling back to ${DEFAULT_GEMINI_MODEL} for chunk ${i + 1}...`);
        try {
          targetModel = DEFAULT_GEMINI_MODEL;
          const fallbackStanzas = await callGeminiVersifier(
            targetModel,
            `${baseInstruction}\n\n${userSegment}`
          );
          if (fallbackStanzas) {
            console.log(`✅ [Chunk ${i + 1}/${chunks.length}] Gemini fallback successful.`);
            activePoemBody += (activePoemBody ? '\n\n' : '') + fallbackStanzas;
            continue;
          }
        } catch (fallbackErr) {
          console.error(`❌ Fallback also failed: ${fallbackErr.message}`);
        }
      }
      break;
    }
  }

if (!activePoemBody.trim()) {
    console.error("❌ Aborting: No verse stanzas were generated. Skipping file write.");
    process.exit(1);
  }

  let visualPromptsSection = '';
  const sceneSplit = activePoemBody.split(/^##+\s*Visual Scene Prompts/im);
  if (sceneSplit.length > 1) {
    activePoemBody = sceneSplit[0].trim();
    visualPromptsSection = `\n\n---\n\n## Visual Scene Prompts\n\n${sceneSplit.slice(1).join('\n').trim()}`;
  }

  // Split any inline pipe-separated couplets ("Line A | Line B") onto consecutive vertical lines
  activePoemBody = activePoemBody
    .replace(/[ \t]*\|[ \t]*/g, '\n')
    .split('\n')
    .map(line => {
      const trimmed = line.trim();
      if (trimmed !== '') return line.trimEnd();
      return line;
    })
    .join('\n');

  const now = new Date();
  const timestamp = now.toISOString();
  const safeTimestamp = timestamp.replace(/[:.]/g, '-').toLowerCase();

  const engineLabel = targetModel.startsWith('gemma')
    ? 'Gemma4'
    : targetModel.startsWith('gemini-')
    ? targetModel
    : 'Grok';

  const authorDisplay = authorProfile
    ? `${authorProfile.authorName} (Verse via ${engineLabel})`
    : engineLabel;

  const genreKeySlug = activeGenreInfo?.genreKey
    ? activeGenreInfo.genreKey.toLowerCase().replace(/_/g, '-')
    : 'traditional-verse';

  const tagsList = [
    "Rewrite",
    "Verse",
    ...(isEnsembleMode ? ["ensemble", "dialogue"] : []),
    engineLabel.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
    ...(authorProfile ? [authorProfile.authorSlug, genreKeySlug] : ["versification"])
  ];

const sliceTitleSuffix = activeSliceInfo ? ` (Act ${activeSliceInfo.part}/${activeSliceInfo.total})` : '';
const frontMatter = [
 "---",
 `title: ${JSON.stringify(`Verse: ${title}${sliceTitleSuffix}`)}`,
 `date: "${timestamp}"`,
 `pubDate: "${timestamp.split('T')[0]}"`,
 `author: ${JSON.stringify(authorDisplay)}`,
 `domain: "artistic"`,
 `rendered: false`,
 `status: "draft_prompts"`,
 `tags: [${[...new Set(tagsList)].map(t => JSON.stringify(t)).join(', ')}]`,
 ...(authorProfile
   ? [
       `verse_profile: ${JSON.stringify(authorProfile.authorSlug)}`,
       `verse_genre: ${JSON.stringify(activeGenreInfo?.formLabel || '')}`,
       `profile_readings: ${authorProfile.readingsCount}`
     ]
   : []),
 ...(isEnsembleMode ? [`profile_mode: "ensemble"`] : []),
 ...(speakerIsolation.active ? [`target_speaker: ${JSON.stringify(speakerIsolation.targetSpeaker)}`] : []),
 ...(activeSliceInfo ? [`verse_slice: "${activeSliceInfo.part}/${activeSliceInfo.total}"`] : []),
 ...(outputLangCode ? [`output_language: ${JSON.stringify(outputLangCode)}`] : []),
 "---"
].join('\n');

const langBannerPart = outputLangName ? ` • **Output Language:** \`${outputLangName}\`` : '';
const targetSpeakerBannerPart = speakerIsolation.active ? ` • **Isolated Speaker:** \`${speakerIsolation.targetSpeaker}\`` : '';
const sliceBannerPart = activeSliceInfo ? ` • **Act / Slice:** \`${activeSliceInfo.part}/${activeSliceInfo.total}\` (~${activeSliceInfo.pctStart}%–${activeSliceInfo.pctEnd}%)` : '';
const castBannerLine = isEnsembleMode && activeCastRoster.length > 0
 ? `> **Ensemble Cast:** ${activeCastRoster.join(' • ')}  \n`
 : '';
const profileBanner = authorProfile
 ? `> **${isEnsembleMode ? 'Ensemble Verse Persona' : 'Prosodic Alter-Ego'}:** *${authorProfile.authorName}* (Profile Iteration #${authorProfile.readingsCount})  \n${castBannerLine}> **Matched Form:** \`${activeGenreInfo?.formLabel}\` — *${activeGenreInfo?.meterAndStanza}*  \n> **Inference Engine:** \`${engineLabel}\`${targetSpeakerBannerPart}${sliceBannerPart}${langBannerPart} • **Source:** [${targetFetchUrl}](${targetFetchUrl})\n\n`
 : isEnsembleMode
 ? `> **Ensemble Dialogue Mode:** *Restoration Salon Verse*  \n${castBannerLine}> **Inference Engine:** \`${engineLabel}\`${sliceBannerPart}${langBannerPart} • **Source:** [${targetFetchUrl}](${targetFetchUrl})\n\n`
 : `[${JSON.stringify(targetFetchUrl)}](${JSON.stringify(targetFetchUrl)})\n\n`;

 

const drawerText = activeSliceInfo ? payloadForChunking : fullText;
  const wordCount = drawerText.trim().split(/\s+/).filter(Boolean).length;
  const safeRawText = drawerText.replace(/```/g, "'''").trim();

  const debugSourceSection = [
    "",
    "",
    "---",
    "",
    `<details class="scrape-debug-drawer" style="margin-top: 1.25rem; border: 1px solid rgba(128,128,128,0.3); border-radius: 8px; padding: 0.6rem 1rem;">`,
    `<summary style="cursor: pointer; font-size: 0.85rem; font-family: monospace; opacity: 0.8;">🔎 Pipeline & Extracted Source Text (${scrapeMethod}${activeSliceInfo ? ` • Act ${activeSliceInfo.part}/${activeSliceInfo.total}` : ''} • ${wordCount} words • ${drawerText.length} chars • ${chunks.length} chunk${chunks.length === 1 ? '' : 's'})</summary>`,
    "",
    `- **Source URL:** ${targetFetchUrl}`,
    `- **Extraction Method:** \`${scrapeMethod}\``,
    `- **Extracted Payload:** ${wordCount} words (${drawerText.length} characters${activeSliceInfo ? ` in Act ${activeSliceInfo.part}/${activeSliceInfo.total} of ${fullText.length} total` : ''} across ${chunks.length} context block${chunks.length === 1 ? '' : 's'})`,
    `- **Versification Engine:** \`${engineLabel}\`${authorProfile ? ` • **Profile:** \`${authorProfile.authorSlug}\` (Reading #${authorProfile.readingsCount})` : ''}${speakerIsolation.active ? ` • **Isolated Speaker:** \`${speakerIsolation.targetSpeaker}\`` : ''}${outputLangCode ? ` • **Language Lock:** \`${outputLangName} (${outputLangCode})\`` : ''}`,
    "",
    "```text",
    safeRawText,
    "```",
    "</details>"
  ].join('\n');

  const finalMarkdownOutput = `${frontMatter}\n\n${profileBanner}${activePoemBody}${debugSourceSection}${visualPromptsSection}`;
  const urlSlug = url.replace(/https?:\/\/(www\.)?/, '').replace(/[^a-z0-9]/gi, '-').toLowerCase().substring(0, 25);
  const prefixSlug = authorProfile ? `verse-${authorProfile.authorSlug}` : `verse`;
  const sliceFileTag = activeSliceInfo ? `-s${activeSliceInfo.part}of${activeSliceInfo.total}` : '';
  const fileTarget = path.join(OUTPUT_DIR, `${prefixSlug}-${urlSlug}${sliceFileTag}-${safeTimestamp}.md`);

  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  await fs.writeFile(fileTarget, finalMarkdownOutput + '\n');
  console.log(`\n======================================================\n🎉 Creation finalized and preserved as Markdown at:\n👉 ${fileTarget}\n======================================================\n`);
}

// --- Main Standard Loop Code ---

async function processGroupToFolder(groupContent, folderName, enrichedData, sourceModelId = DEFAULT_GEMINI_MODEL) {
  const folderPath = path.join(X_OUTPUT_DIR, folderName);
  await fs.mkdir(folderPath, { recursive: true });

  const lines = groupContent.split('\n');
  let title = ''; let poemLines = []; let items = []; let foundFirstBullet = false;

  if (lines[0]?.startsWith('## ')) title = lines[0].substring(3).trim();

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      if (!foundFirstBullet) {
        poemLines.push(''); 
      }
      continue;
    }
    if (line.trim().startsWith('- ') || line.trim().startsWith('* ')) {
      foundFirstBullet = true; items.push(line);
    } else if (foundFirstBullet) {
      items[items.length - 1] += '\n' + line;
    } else {
      poemLines.push(line);
    }
  }

  let processedPoemLines = [];
  for (let line of poemLines) {
    let cleanLine = line.trim().replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1').replace(/_{1,3}([^_]+)_{1,3}/g, '$1');
    if (cleanLine === '') {
      processedPoemLines.push('');
    } else {
      processedPoemLines.push(cleanLine); 
    }
  }
  let poem = processedPoemLines.join('\n').trim();

  const mainUrls = []; const itemTexts = [];

  for (const item of items) {
    const linkMatch = item.match(/\[([^\]]+)\]\((https?:\/\/[^\s\)]+)\)/);
    if (!linkMatch) continue;
    
    const linkTitle = linkMatch[1].replace(/\*/g, '').trim(); 
    const url = linkMatch[2].replace(/[)\*]+$/, '').trim();
    
    let description = item.replace(/^[-\*\s\+]+(\*\*\/)?\[[^\]]+\]\([^\)]+\)[:\s\*\*]*/g, '').trim();
    description = description.replace(/[\*\s:]+$/g, '').trim();

    const cleanText = description || linkTitle;
    if (cleanText) { 
      itemTexts.push(cleanText); 
      mainUrls.push(url); 
    }
  }

  // Keep grok_poem key for downstream compatibility with vertical_thread17_5.js / vertical_thread18.js
  const threadPayload = {
    thread_id: folderName,
    title: title || 'Untitled Thread',
    source_model: sourceModelId,
    grok_poem: poem || '',
    sources: []
  };
  let plainText = ''; if (title) plainText += `${title}\n\n`; if (poem) plainText += `${poem}\n\n`;

  for (let i = 0; i < itemTexts.length; i++) {
    const currentUrl = mainUrls[i];
    const sourceData = findBestMatchForUrl(currentUrl, enrichedData);
    
    threadPayload.sources.push({ 
      url: currentUrl, 
      description_short: itemTexts[i], 
      og_title: sourceData.og_title || itemTexts[i], 
      rich_text: sourceData.og_description || null, 
      og_image: sourceData.og_image || null 
    });

    let bullet = `- **[${sourceData.og_title || itemTexts[i]}](${currentUrl})**: ${itemTexts[i]}`;
    if (sourceData.og_image && sourceData.og_image.startsWith('http')) {
      bullet += `\n  ![thumbnail](${sourceData.og_image})`;
    } else {
      bullet += `\n  ![thumbnail](https://via.placeholder.com/400x225/222222/FFFFFF?text=No+Image)`;
    }
    plainText += bullet + '\n\n';
  }

  await fs.writeFile(path.join(folderPath, 'payload.json'), JSON.stringify(threadPayload, null, 2) + '\n');
  await fs.writeFile(path.join(folderPath, 'x-thread.txt'), plainText.trim() + '\n');
}

async function main() {
  try {
    const outputLangCode =
      process.argv.find(a => a.startsWith('--lang='))?.split('=').slice(1).join('=').trim().toLowerCase() || null;

    const urlArg = process.argv.find(a => a.startsWith('--url='))?.substring(6);
    if (urlArg) {
      // Both --url= versification mode and bookmark batch mode use model-registry.js (default: gemini-helium)
      const resolvedModel = resolveCliModel(process.argv.slice(2), DEFAULT_GEMINI_MODEL);
      const profileSlug = process.argv.find(a => a.startsWith('--profile='))?.split('=')[1]?.trim() || null;
      const useCriticalLens = process.argv.includes('--lens') || process.argv.includes('--satirize');
      const useSecondaryForm = process.argv.includes('--secondary-form') || process.argv.includes('--alt-form');
      const rawModeArg = process.argv.find(a => a.startsWith('--mode='))?.split('=').slice(1).join('=').trim().toLowerCase() || '';
      const forceEnsemble = rawModeArg === 'ensemble' || rawModeArg === 'panel' || process.argv.includes('--ensemble');
      const castArg = process.argv.find(a => a.startsWith('--cast='))?.split('=').slice(1).join('=').trim() || '';
      const explicitCast = castArg ? castArg.split(',').map(s => s.trim()).filter(Boolean) : [];
      const sampleWindows = process.argv.includes('--sample-windows');
      const maxCharsArg = process.argv.find(a => a.startsWith('--max-chars='))?.split('=')[1];
      const maxSampleChars = Math.max(6000, parseInt(maxCharsArg || '28000', 10) || 28000);
      const targetSpeaker = process.argv.find(a => a.startsWith('--target-speaker='))?.split('=').slice(1).join('=').trim() || '';
      const fromEnsembleSlug = process.argv.find(a => a.startsWith('--from-ensemble='))?.split('=').slice(1).join('=').trim() || '';
      const rawExclArg =
        process.argv.find(a => a.startsWith('--exclude-speakers='))?.split('=').slice(1).join('=').trim() ||
        process.argv.find(a => a.startsWith('--interviewers='))?.split('=').slice(1).join('=').trim() ||
        '';
      const excludedSpeakers = rawExclArg ? rawExclArg.split(',').map(s => s.trim()).filter(Boolean) : [];
      const rawSliceArg = process.argv.find(a => a.startsWith('--slice='))?.split('=').slice(1).join('=').trim() || '';
      const sliceSpec = rawSliceArg ? parseSliceSpec(rawSliceArg) : null;
      if (rawSliceArg && !sliceSpec) {
        console.error(`❌ Invalid --slice format "${rawSliceArg}". Expected --slice=K/N (e.g., --slice=2/4 or --slice=5/5).`);
        process.exit(1);
      }
      const keepAds = process.argv.includes('--keep-ads');
      await runVersificationMode(urlArg, resolvedModel.id, profileSlug, useCriticalLens, useSecondaryForm, outputLangCode, {
        forceEnsemble,
        explicitCast,
        sampleWindows,
        maxSampleChars,
        targetSpeaker,
        fromEnsembleSlug,
        excludedSpeakers,
        sliceSpec,
        keepAds
      });
      return;
    }

    // Bookmark Batch Mode — unified with model-registry.js (default: DEFAULT_GEMINI_MODEL -> gemini-helium)
    const batchModelSpec = resolveCliModel(process.argv.slice(2), DEFAULT_GEMINI_MODEL);

    if (batchModelSpec.provider === 'xai' && !process.env.XAI_API_KEY) {
      throw new Error(`XAI_API_KEY missing for ${batchModelSpec.id}`);
    }
    if (batchModelSpec.provider === 'gemini' && !(process.env.GEMINI_API_KEY1 || process.env.GEMINI_API_KEY)) {
      throw new Error(`GEMINI_API_KEY1 (or GEMINI_API_KEY) missing for ${batchModelSpec.id}`);
    }

    console.log(`🧠 Bookmark Curation Engine: ${batchModelSpec.label} [${batchModelSpec.id}] (provider=${batchModelSpec.provider})`);
    if (outputLangCode) {
      console.log(`🌐 Output Language Lock : ${resolveOutputLanguage(outputLangCode)} (--lang=${outputLangCode})`);
    }

    const bookmarksPath = resolveBookmarksPath();
    console.log(`📖 Reading bookmarks from: ${bookmarksPath}`);
    const rawData = await fs.readFile(bookmarksPath, 'utf8');
    const bookmarksJson = JSON.parse(rawData);
    const allBookmarks = [];
    for (const key of Object.keys(bookmarksJson.roots)) {
      collectBookmarks(bookmarksJson.roots[key], allBookmarks);
    }

    const sortedBookmarks = allBookmarks
      .map(bm => ({ ...bm, date: chromeDateToJsDate(bm.date_added) }))
      .sort((a, b) => b.date - a.date);

    const nonIgnored = sortedBookmarks.filter(bm => !shouldIgnoreUrl(bm.url));

    if (ignoreArgs.length) {
      const skipped = sortedBookmarks.length - nonIgnored.length;
      console.log(`🚫 --ignore active (${ignoreArgs.join(', ')}). Skipped ${skipped} bookmarks. Remaining pool: ${nonIgnored.length}`);
    }

    const seenKeys = new Set();
    const uniqueBookmarks = [];
    for (const bm of nonIgnored) {
      const key = canonicalUrlKey(bm.url);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      uniqueBookmarks.push(bm);
    }

    if (uniqueBookmarks.length < nonIgnored.length) {
      console.log(`🧹 Deduplicated URLs: removed ${nonIgnored.length - uniqueBookmarks.length} duplicate bookmarks (${uniqueBookmarks.length} unique remaining).`);
    }

    const withDates = uniqueBookmarks.slice(batchIndex * BATCH_SIZE, (batchIndex + 1) * BATCH_SIZE);
    console.log(`Processing batch ${batchIndex} → unique bookmarks ${batchIndex * BATCH_SIZE + 1}–${(batchIndex + 1) * BATCH_SIZE} (${withDates.length} items)`);

    let sharedBrowser = await firefox.launch({ headless: true });

    const timeout = (promise, ms, url) => {
      let timerId;
      const timeoutPromise = new Promise((_, reject) => { timerId = setTimeout(() => reject(new Error(`Enrichment timeout after ${ms}ms for ${url}`)), ms); });
      return Promise.race([promise.then((v) => { clearTimeout(timerId); return v; }), timeoutPromise]);
    };

    const enriched = await Promise.all(withDates.map(async (bm, index) => {
      console.log(`\n[${index + 1}/${withDates.length}] Processing: ${bm.name} – ${bm.url}`);

      const isProblematic = PROBLEMATIC_DOMAINS.some(domain => bm.url.includes(domain));
      if (isProblematic) {
        return { original_title: bm.name, url: bm.url, added_at: bm.date.toISOString(), og_title: bm.name, og_description: '[Skipped — known problematic domain]', og_image: null };
      }

      try {
        return await timeout((async () => {
          let targetFetchUrl = bm.url;
          if (targetFetchUrl.includes('music.youtube.com/watch?v=')) {
            const videoId = getYouTubeVideoID(targetFetchUrl);
            if (videoId) targetFetchUrl = `https://www.youtube.com/watch?v=${videoId}`;
          }

          let ogData = { ogTitle: bm.name || '(no title)', ogDescription: '', ogImage: null };
          let ogsSuccess = false;

          if (!isXUrl(targetFetchUrl) && !targetFetchUrl.includes('youtube.com') && !targetFetchUrl.includes('youtu.be')) {
            const subPost = await fetchSubstackPostDirect(targetFetchUrl);
            if (subPost?.text) {
              ogData.ogTitle = subPost.title || ogData.ogTitle;
              const subExcerpt = subPost.text.length > 2500 ? subPost.text.substring(0, 2500) + '... [Truncated]' : subPost.text;
              ogData.ogDescription = `Full Substack Text:\n${subExcerpt}`;
              if (subPost.coverImage) ogData.ogImage = subPost.coverImage;
              ogsSuccess = true;
              console.log(`  Extracted Substack JSON body (~${subExcerpt.length} chars) via ${subPost.method}`);
            }
          }

          if (isXUrl(targetFetchUrl)) {
            try {
              console.log('  fx/vx Twitter API extract...');
              const fx = await fetchXViaFx(targetFetchUrl);
              if (fx?.ogDescription) {
                ogData.ogTitle = fx.ogTitle || ogData.ogTitle;
                ogData.ogDescription = fx.ogDescription;
                if (fx.ogImage) ogData.ogImage = fx.ogImage;
                ogsSuccess = fx.ogDescription.length > 200;
                console.log(`  fx/vx got ${fx.ogDescription.length} chars (${fx.kind})`);
              }
            } catch (e) {
              console.warn(`  fx/vx failed: ${e.message}`);
            }
          }

          try {
            const { result, html } = await ogs({ url: targetFetchUrl, timeout: 12000 });
            if (result?.ogTitle) {
              if (!ogData.ogDescription || ogData.ogDescription.length < 200) {
                ogData.ogTitle = result.ogTitle || bm.name;
                ogData.ogDescription = result.ogDescription || ogData.ogDescription;
              } else if (!ogData.ogTitle || ogData.ogTitle === bm.name) {
                ogData.ogTitle = result.ogTitle || ogData.ogTitle;
              }
              if (!ogData.ogImage) {
                ogData.ogImage = Array.isArray(result.ogImage) ? result.ogImage[0]?.url : result.ogImage;
              }
              ogsSuccess = ogsSuccess || true;

              if (html && !targetFetchUrl.includes('youtube.com') && !targetFetchUrl.includes('x.com')) {
                const { convert } = await import('html-to-text');
                const sanitizeHtml = (await import('sanitize-html')).default;
                
                const layoutCleanHtml = extractMainArticleText(html);
                const sanitizedHtml = sanitizeHtml(layoutCleanHtml, { allowedTags: ['main', 'article', 'p', 'h1', 'h2', 'h3', 'section'] });
                const mainText = convert(sanitizedHtml, { wordwrap: false }).replace(/\s+/g, ' ').trim();

                if (mainText.length > 200) {
                  const articleText = mainText.length > 2500 ? mainText.substring(0, 2500) + '... [Truncated]' : mainText;
                  ogData.ogDescription += `\n\nFull Article Text:\n${articleText}`;
                  console.log(`  Extracted and appended layout-filtered HTML body (~${articleText.length} chars)`);
                }
              }
            }
          } catch (e) { console.warn(`  OGS failed for ${targetFetchUrl}: ${e.message}`); }

          let transcriptResult = { transcript: '', cacheReused: false };
          const isMediaCapablePlatform = targetFetchUrl.includes('youtube.com') || targetFetchUrl.includes('youtu.be') || targetFetchUrl.includes('x.com') || targetFetchUrl.includes('twitter.com');

          if (isMediaCapablePlatform) {
            if ((targetFetchUrl.includes('youtube.com') || targetFetchUrl.includes('youtu.be')) && !bm.url.includes('music.youtube.com')) {
              transcriptResult = await extractYouTubeTranscript(targetFetchUrl, false);
            }
            
            if (!transcriptResult.transcript) {
              if (isXUrl(targetFetchUrl) && (ogData.ogDescription || '').length > 400) {
                console.log('  Skipping audio pipeline — fx/vx already returned status text.');
              } else {
                console.log(`  Text metadata absent or skipped. Initiating local sensory audio pipeline...`);
                const soundscapeAnalysis = await extractAndAnalyzeAudio(targetFetchUrl);
                if (soundscapeAnalysis) {
                  transcriptResult.transcript = soundscapeAnalysis;
                }
              }
            }
          }

          let descriptionParts = [];
          if (transcriptResult.transcript) descriptionParts.push(`Audio Enrichment Context:\n\n${transcriptResult.transcript}`);
          if (ogsSuccess && ogData.ogDescription?.trim()) {
            const ogsText = ogData.ogDescription.trim();
            if (ogsText && (!transcriptResult.transcript || !ogsText.toLowerCase().includes(transcriptResult.transcript.substring(0, 200).toLowerCase()))) {
              descriptionParts.push(`\n\nOriginal Page Description:\n\n${ogsText}`);
            }
          }
          ogData.ogDescription = descriptionParts.join('') || ogData.ogDescription;

          if (!transcriptResult.transcript && !ogsSuccess) {
            console.log(`  Falling back to Playwright for ${targetFetchUrl}`);
            const pwData = await fetchWithPlaywright(targetFetchUrl, sharedBrowser, false);
            if (pwData) {
              ogData.ogTitle = pwData.ogTitle || ogData.ogTitle;
              ogData.ogDescription = pwData.ogDescription || ogData.ogDescription;
              ogData.ogImage = pwData.ogImage || ogData.ogImage;
            }
          }

          return { original_title: bm.name, url: bm.url, added_at: bm.date.toISOString(), og_title: ogData.ogTitle, og_description: ogData.ogDescription, og_image: ogData.ogImage, transcript_cache_reused: transcriptResult.cacheReused };
        })(), 45000, bm.url);
      } catch (err) {
        console.warn(`  ⚠️ Enrichment failed/timed out for ${bm.url}`);
        return { original_title: bm.name, url: bm.url, added_at: bm.date.toISOString(), og_title: bm.name, og_description: '[Enrichment failed]', og_image: null };
      }
    }));

    await sharedBrowser.close();

    const now = new Date(); const timestamp = now.toISOString(); const safeTimestamp = timestamp.replace(/[:.]/g, '-');
    
    const fullPrompt = `You are an expert literary curator, candid analyst, and metrical poet creating a sophisticated personal blog post from recent bookmarks.
Here are my ${enriched.length} most recent bookmarks (as of ${now.toDateString()}), enriched with Open Graph metadata and (where available) full long-form text from Premium X posts, article bodies, trending topics, threads, and YouTube transcripts:
${JSON.stringify(enriched, null, 2)}
Your task is to produce a high-quality curated post using advanced grouping techniques:
- Employ sophisticated thematic analysis: detect latent connections, narrative arcs, opposing viewpoints, chronological progressions, intersections with current events, and deeper conceptual clusters.
- Create 5–12 meaningful, thematically coherent groups (aim to include as many bookmarks as possible; prefer more focused clusters over very broad ones while avoiding superficial or forced groupings).
- Choose precise, evocative topic names.
For each group:
- Start with "## Topic Name"
- Follow immediately with a crisp, truthful, witty classical rhymed and metrical poem (e.g., Shakespearean sonnet, Petrarchan sonnet, limerick sequence, heroic couplets, or similar form) with clean acoustic meter and true end-rhymes that serves as an engaging, insightful preamble capturing the theme, context, and why it matters now. Present the entire poem in italicized Markdown by wrapping the whole poem block between * and * on their own lines (like a block). NEVER add **bold** around the ## group titles — output them exactly as plain ## Title Name.
- Then list the relevant bookmarks as bullet points: - **[og_title](url)**: One sharp, engaging sentence description (hooky, informative, and additive; refine og_description or write your own if better).

Any true singletons go in a final "## Miscellaneous" section with the same format.${buildLanguageLockBlock(outputLangCode, { isBatch: true })}
Output EXACTLY the complete clean markdown body for the blog post (starting with the first ## header; no extra text, no introductions, no closing remarks, no separators).`;

    let markdownBody = await callBatchCurationLLM(batchModelSpec, fullPrompt);

    let inGlobalPoemBlock = false;
    markdownBody = markdownBody.split('\n').map(line => {
      const trimmed = line.trim();
      if (trimmed === '*') {
        inGlobalPoemBlock = !inGlobalPoemBlock;
        return line;
      }
      if (inGlobalPoemBlock && trimmed !== '') {
        return line.trimEnd(); 
      }
      return line;
    }).join('\n');

    markdownBody = markdownBody.split('\n').map((line) => {
      const trimmed = line.trim();
      if ((trimmed.startsWith('- ') || trimmed.startsWith('* ')) && trimmed.includes('[') && trimmed.includes('](')) {
        const urlMatch = trimmed.match(/\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/);
        if (urlMatch) {
          const currentUrl = urlMatch[1].trim();
          const source = findBestMatchForUrl(currentUrl, enriched);
          let updatedLine = line;
          if (source.og_image && source.og_image.startsWith('http')) {
            updatedLine += `\n  ![thumbnail](${source.og_image})`;
          } else {
            updatedLine += `\n  ![thumbnail](https://via.placeholder.com/400x225/222222/FFFFFF?text=No+Image)`;
          }
          return updatedLine;
        }
      }
      return line;
    }).join('\n');

    let cleanedBody = markdownBody
      .replace(/\*\*##/g, '##')
      .replace(/##\s+([^\n]+?)\*\*/g, '## $1')
      .replace(/\n{3,}/g, '\n\n');
    
    const rawGroups = cleanedBody.split(/(?=^## )/m).map(g => g.trim()).filter(g => g.length > 30);
    console.log(`Raw groups detected: ${rawGroups.length}`);
    
    try {
      await fs.rm(X_OUTPUT_DIR, { recursive: true, force: true });
      console.log(`🧹 Cleared old thread directories in ${X_OUTPUT_DIR} for a fresh run.`);
    } catch (e) {
      console.warn(`⚠️ Warning: Could not clear ${X_OUTPUT_DIR}: ${e.message}`);
    }

    let folderCounter = 1;
    for (const group of rawGroups) {
      if (group.startsWith('## ')) {
        const structuralFolderName = `t${folderCounter}`;
        folderCounter++;
        await processGroupToFolder(group, structuralFolderName, enriched, batchModelSpec.id);
      }
    }

    const batchAuthorLabel =
      batchModelSpec.provider === 'xai'
        ? `Grok (${batchModelSpec.id})`
        : batchModelSpec.provider === 'local'
        ? `Gemma4 (${batchModelSpec.id})`
        : `Gemini (${batchModelSpec.id})`;

    const batchLangLine = outputLangCode ? `\noutput_language: ${JSON.stringify(outputLangCode)}` : '';
    const frontMatter = [
      '---',
      `title: "Links ${timestamp}"`,
      `date: ${new Date().toISOString()}`,
      `author: ${JSON.stringify(batchAuthorLabel)}`,
      `model: ${JSON.stringify(batchModelSpec.id)}${batchLangLine}`,
      'tags:',
      '  - Bookmarks',
      '---'
    ].join('\n');

    const finalFilePath = path.join(OUTPUT_DIR, `links-${safeTimestamp.toLowerCase()}.md`);
    await fs.mkdir(OUTPUT_DIR, { recursive: true });
    await fs.writeFile(finalFilePath, frontMatter + '\n' + markdownBody + '\n');
    console.log(`Processed batch successfully with ${batchModelSpec.id}. Saved folder structures and main file to: ${finalFilePath}`);
  } catch (error) {
    console.error("Fatal exception inside main run tracker:", error);
  }
}

main();