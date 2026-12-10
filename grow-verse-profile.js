import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import ogs from 'open-graph-scraper';
import { firefox } from 'playwright';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GROK_MODEL,
  resolveModelFromArgs,
  callGeminiText
} from './model-registry.js';

const execAsync = promisify(exec);

const PROFILES_DIR = path.join(process.cwd(), 'author-profiles');
const TEMP_DIR = os.tmpdir();
const YTDLP_TIMEOUT_MS = 45000;
const WHISPER_BIN = path.join(os.homedir(), 'whisper.cpp/build/bin/whisper-cli');
const WHISPER_MODEL = path.join(os.homedir(), 'whisper.cpp/models/ggml-large-v3-turbo.bin');

const args = process.argv.slice(2);
const authorArg = args.find(a => a.startsWith('--author='))?.split('=').slice(1).join('=').trim();
const profileArg = args.find(a => a.startsWith('--profile='))?.split('=').slice(1).join('=').trim();
const urlArg = args.find(a => a.startsWith('--url='))?.split('=').slice(1).join('=').trim();
const urlsFileArg = args.find(a => a.startsWith('--urls-file='))?.split('=').slice(1).join('=').trim();
const allowPaidPreview = args.includes('--allow-paid-preview');
const backfillMusic = args.includes('--backfill-music');
const noWhisper = args.includes('--no-whisper');
const noFollowYouTube = args.includes('--no-follow-youtube');
const maxAudioSeconds = Math.max(
  30,
  parseInt(args.find(a => a.startsWith('--max-audio-sec='))?.split('=')[1] || '600', 10) || 600
);
const selectedModelSpec = resolveModelFromArgs(args, DEFAULT_GEMINI_MODEL);

const slugify = (t) =>
  (t || 'author')
    .toString()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/^-+|-+$/g, '');

// --- URL Extraction Helpers (Shared with generate-links7.js) ---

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
      .map(b => String(b?.text || '').trim())
      .filter(Boolean)
      .join('\n\n');
  } else if (art.preview_text) {
    body = String(art.preview_text).trim();
  }

  return body ? { title, body } : null;
}

function tweetText(t) {
  const art = extractFxArticle(t);
  const stdText = String(t?.text || t?.full_text || '').trim();
  if (art && art.body.length > stdText.length) {
    return art.title ? `${art.title}\n\n${art.body}` : art.body;
  }
  return stdText;
}

function tweetHandle(t) {
  return String(t?.author?.screen_name || t?.user_screen_name || t?.authorName || '').toLowerCase();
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

function isYouTubeUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.includes('youtube.com') || host === 'youtu.be' || host.endsWith('.youtu.be');
  } catch {
    return /youtube\.com|youtu\.be/i.test(String(url));
  }
}

function canonicalIngestKey(url) {
  const ytId = getYouTubeVideoID(url);
  if (ytId) return `youtube:${ytId}`;
  return String(url || '').trim();
}

function extractEmbeddedYouTubeUrl(t) {
  if (!t || typeof t !== 'object') return null;
  const candidates = [];

  if (Array.isArray(t.raw_text?.facets)) {
    for (const f of t.raw_text.facets) {
      if (f?.type === 'url') {
        if (f.replacement) candidates.push(f.replacement);
        if (f.original) candidates.push(f.original);
      }
    }
  }
  if (t.media?.external?.url) candidates.push(t.media.external.url);

  for (const field of [t.text, t.full_text, typeof t.raw_text === 'string' ? t.raw_text : t.raw_text?.text]) {
    if (typeof field !== 'string') continue;
    for (const m of field.matchAll(/https?:\/\/[^\s<>"')\]}]+/gi)) {
      candidates.push(m[0]);
    }
  }

  for (const raw of candidates) {
    const cleaned = String(raw || '').trim().replace(/[),.;:!?\]"'>]+$/, '');
    const vid = getYouTubeVideoID(cleaned);
    if (vid) return `https://www.youtube.com/watch?v=${vid}`;
  }
  return null;
}

function cleanWebVttToTranscript(vttText) {
  if (!vttText || !vttText.includes('WEBVTT')) return '';

  const lines = vttText.split('\n');
  const transcriptLines = [];
  let inCue = false;

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    if (
      line === 'WEBVTT' ||
      line.startsWith('Kind:') ||
      line.startsWith('Language:') ||
      line.startsWith('Style:') ||
      line.startsWith('NOTE') ||
      /^\d+$/.test(line) ||
      line.includes('-->')
    ) {
      inCue = line.includes('-->');
      continue;
    }

    if (inCue || transcriptLines.length > 0) {
      line = line
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&#39;/g, "'")
        .replace(/&quot;/gi, '"')
        .replace(/&[a-z]+;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (!line) continue;

      const prev = transcriptLines[transcriptLines.length - 1] || '';
      if (prev === line) continue;
      // Handle YouTube's rolling 2-line auto-captions where the new cue extends or repeats the prior line
      if (prev && line.startsWith(prev)) {
        transcriptLines[transcriptLines.length - 1] = line;
        continue;
      }
      if (prev && prev.endsWith(line)) continue;

      // Trim suffix-prefix word overlap between consecutive rolling auto-caption cues (2..12 words)
      if (prev) {
        const prevWords = prev.split(/\s+/);
        const curWords = line.split(/\s+/);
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
        if (overlap > 0) {
          line = curWords.slice(overlap).join(' ').trim();
          if (!line) continue;
        }
      }

      transcriptLines.push(line);
    }
  }

  return transcriptLines.join(' ').replace(/\s+/g, ' ').trim();
}

async function extractYouTubeTranscript(url) {
  if (url.includes('music.youtube.com')) return { transcript: '', method: null };
  const videoID = getYouTubeVideoID(url);
  if (!videoID) {
    console.warn(`   ⚠️ Could not parse a valid YouTube Video ID from URL: ${url}`);
    return { transcript: '', method: null };
  }

  const canonicalYtUrl = `https://www.youtube.com/watch?v=${videoID}`;
  const runId = Date.now().toString(36) + Math.random().toString(36).slice(2);
  const outPrefix = path.join(TEMP_DIR, `gvp-${videoID}-${runId}`);

  let rawVtt = '';
  let matchedVttFile = null;

  const ytdlpAttempts = [
    `yt-dlp --ignore-errors --write-subs --write-auto-subs --skip-download --sub-langs "en-US,en-orig,en" --sub-format "vtt/best" --convert-subs vtt --no-playlist -o "${outPrefix}" "${canonicalYtUrl}"`,
    `yt-dlp --ignore-errors --cookies-from-browser chrome:${path.join(os.homedir(), '.config/google-chrome-unstable')} --write-subs --write-auto-subs --skip-download --sub-langs "en.*,en" --convert-subs vtt --no-playlist -o "${outPrefix}" "${canonicalYtUrl}"`
  ];

  for (let attempt = 0; attempt < ytdlpAttempts.length; attempt++) {
    try {
      console.log(
        `   🎬 Running yt-dlp for English VTT transcript (ID: ${videoID}${attempt > 0 ? ', with Chrome cookies' : ''})...`
      );
      await execAsync(ytdlpAttempts[attempt], { timeout: YTDLP_TIMEOUT_MS });
    } catch (e) {
      const stderrLine = (e.stderr || e.message || '').trim().split('\n').pop();
      console.warn(`   ⚠️ yt-dlp subtitle attempt ${attempt + 1} note: ${stderrLine}`);
    }

    try {
      const files = await fs.readdir(TEMP_DIR);
      matchedVttFile = files.find(
        f => f.startsWith(`gvp-${videoID}-${runId}`) && f.endsWith('.vtt')
      );
      if (matchedVttFile) {
        rawVtt = await fs.readFile(path.join(TEMP_DIR, matchedVttFile), 'utf8');
        if (rawVtt && rawVtt.includes('WEBVTT')) break;
      }
    } catch (_) {}
  }

  if (matchedVttFile) {
    await fs.unlink(path.join(TEMP_DIR, matchedVttFile)).catch(() => {});
  }

  const cleaned = cleanWebVttToTranscript(rawVtt);
  if (cleaned) {
    return { transcript: cleaned, method: 'YouTube VTT Subtitles (yt-dlp)' };
  }

  return { transcript: '', method: null };
}

async function extractAudioViaWhisper(url, maxSeconds = maxAudioSeconds) {
  if (noWhisper) {
    console.log(`   ℹ️ --no-whisper set; skipping local Whisper audio fallback.`);
    return '';
  }
  if (url.includes('/playlist?list=') || url.includes('/view_playlist') || url.includes('/channel/')) {
    console.log(`   ⚠️ Skipping playlist/channel container URL for Whisper audio extraction.`);
    return '';
  }

  const videoID =
    getYouTubeVideoID(url) ||
    url.replace(/https?:\/\/(www\.)?/, '').replace(/[^a-z0-9]/gi, '-').substring(0, 15);
  const runId = Date.now().toString(36);
  const tempRawAudio = path.join(TEMP_DIR, `gvp-raw-${videoID}-${runId}.%(ext)s`);
  const tempProcessedWav = path.join(TEMP_DIR, `gvp-proc-${videoID}-${runId}.wav`);
  let actualRawFile = null;

  try {
    console.log(`   🎙️ [Whisper Fallback] Extracting up to ${maxSeconds}s English audio stream...`);
    await execAsync(
      `yt-dlp --download-sections "*00:00-${maxSeconds}" -f "ba[language^=en]/ba[format_note*=original]/ba/b" -x --audio-format wav --no-playlist --quiet --no-warnings -o "${tempRawAudio}" "${url}"`,
      { timeout: 120000 }
    );

    const files = await fs.readdir(TEMP_DIR);
    actualRawFile = files.find(f => f.startsWith(`gvp-raw-${videoID}-${runId}`));
    if (!actualRawFile) throw new Error('Audio stream extraction produced no temporary file.');

    console.log(`   🔊 [Whisper Fallback] Converting audio to 16kHz mono WAV...`);
    await execAsync(
      `ffmpeg -y -i "${path.join(TEMP_DIR, actualRawFile)}" -af "afftdn=nr=12:nf=-30" -ar 16000 -ac 1 -c:a pcm_s16le "${tempProcessedWav}" -loglevel error`
    );

    console.log(`   🧠 [Whisper Fallback] Running whisper-cli (ggml-large-v3-turbo)...`);
    const { stdout: transcript } = await execAsync(
      `"${WHISPER_BIN}" -m "${WHISPER_MODEL}" -f "${tempProcessedWav}" --no-timestamps --language en -nt 2>/dev/null`,
      { timeout: 180000 }
    );

    return (transcript || '').replace(/\s+/g, ' ').trim();
  } catch (err) {
    const errDetail = (err.stderr || err.message || '').trim().split('\n').pop();
    console.warn(`   ⚠️ Local Whisper transcription bypassed: ${errDetail}`);
    return '';
  } finally {
    if (actualRawFile) {
      await fs.unlink(path.join(TEMP_DIR, actualRawFile)).catch(() => {});
    }
    await fs.unlink(tempProcessedWav).catch(() => {});
  }
}

async function fetchYouTubeTranscriptPackage(url) {
  const videoId = getYouTubeVideoID(url);
  if (!videoId) {
    return null;
  }

  const canonicalYtUrl = `https://www.youtube.com/watch?v=${videoId}`;
  let title = 'YouTube Speech';

  // 1. Extract VTT captions first, then fall back to local Whisper if unavailable
  let { transcript, method } = await extractYouTubeTranscript(canonicalYtUrl);
  if (!transcript) {
    console.log(`   ⚠️ No VTT subtitles found; falling back to local Whisper audio transcription...`);
    transcript = await extractAudioViaWhisper(canonicalYtUrl, maxAudioSeconds);
    if (transcript) method = `YouTube Audio -> Local Whisper (${maxAudioSeconds}s)`;
  }

  // 2. Resolve video title via OGS with yt-dlp --print fallback
  try {
    const { result } = await ogs({ url: canonicalYtUrl, timeout: 12000 });
    if (result?.ogTitle) title = result.ogTitle.trim();
  } catch (_) {}

  if (title === 'YouTube Speech') {
    try {
      const { stdout } = await execAsync(
        `yt-dlp --skip-download --no-warnings --print "%(title)s" "${canonicalYtUrl}"`,
        { timeout: 15000 }
      );
      if (stdout && stdout.trim()) title = stdout.trim();
    } catch (_) {}
  }

  if (!transcript) return null;

  const words = transcript.split(/\s+/).filter(Boolean).length;
  console.log(`   ✅ Extracted ${transcript.length} chars (${words}w) via ${method}.`);

  return {
    title,
    text: transcript,
    canonicalUrl: canonicalYtUrl,
    isTranscript: true,
    method
  };
}

function packFxTweet(tweet, extraText = '', kind = 'x-fx-single') {
  const art = extractFxArticle(tweet);
  const text = tweetText(tweet);
  if (!text) return null;

  const author = tweet.author?.name || tweet.user_name || tweet.authorName || '';
  const handle = tweet.author?.screen_name || tweet.user_screen_name || '';
  const quote = tweet.quote || tweet.quoted_tweet || tweet.quoted_status;
  const quoteText = quote
    ? `\n\nQuoted:\n${quote.author?.name || quote.user_name || ''} ${tweetText(quote)}`.trim()
    : '';

  const defaultTitle = [author, handle && `@${handle}`].filter(Boolean).join(' ') || 'X Post';

  return {
    title: art?.title ? `${art.title} — ${defaultTitle}` : defaultTitle,
    text: [text + quoteText, extraText].filter(Boolean).join('\n\n'),
    kind: art ? 'x-fx-article' : kind,
    embeddedYouTubeUrl: extractEmbeddedYouTubeUrl(tweet) || (quote ? extractEmbeddedYouTubeUrl(quote) : null)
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

async function fetchSingleFxTweet(id) {
  let primaryTweet = null;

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

  try {
    const res = await fetch(`https://api.fxtwitter.com/2/thread/${id}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 Sourceverse-fx-thread' },
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) {
      const data = await res.json();
      const parts = data.thread || data.tweets || [];
      if (parts.length > 1) {
        const root = parts[0];
        const handle = tweetHandle(root);
        const same = parts.filter((p) => !handle || tweetHandle(p) === handle);
        const body = same.map(tweetText).filter(Boolean).join('\n\n');
        if (body.length > tweetText(root).length) {
          const packed = packFxTweet(root, '', 'x-fx-thread');
          if (packed) {
            packed.text = body;
            packed.threadCount = same.length;
            return packed;
          }
        }
      }
    }
  } catch (err) {
    console.warn(`  fx thread failed: ${err.message}`);
  }

  const startTweet = await fetchSingleFxTweet(id);
  if (!startTweet) return null;

  const authorHandle = tweetHandle(startTweet);
  const chain = [startTweet];
  const seenIds = new Set([String(startTweet.id || startTweet.tweetID || id)]);

  let currentParentId = getParentStatusId(startTweet);
  let depth = 0;
  while (currentParentId && !seenIds.has(currentParentId) && depth < 15) {
    console.log(`   ↪ Walking upward in X thread to parent status: ${currentParentId}`);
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
    const body = chain.map(tweetText).filter(Boolean).join('\n\n');
    const packed = packFxTweet(root, '', 'x-fx-thread');
    if (packed) {
      packed.text = body;
      packed.threadCount = chain.length;
      return packed;
    }
  }

  return packFxTweet(startTweet, '', 'x-fx-single');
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
    .replace(/<(nav|footer|header|aside|script|style|form)[\s\S]*?>[\s\S]*?<\/\1>/gi, '');
}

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

async function scrapeColumnText(rawUrl) {
  const url = rawUrl
    .replace(/^https?:\/\/[^/]+\.cdn\.ampproject\.org\/[vc]\/(s\/)?/i, 'https://')
    .replace(/\.amp(\?.*|#.*)?$/i, '');
  console.log(`\n🔎 Extracting source text from: ${url}`);

  // 0. Direct YouTube video -> yt-dlp VTT subtitles with local Whisper fallback
  if (isYouTubeUrl(url)) {
    const ytPkg = await fetchYouTubeTranscriptPackage(url);
    if (ytPkg?.text) return ytPkg;
    console.warn(`   ⚠️ Could not extract YouTube transcript for ${url}`);
    return null;
  }

  // 1. Direct Substack JSON API extraction (/api/v1/posts/<slug> and Reader /p-<id>)
  if (!isXUrl(url)) {
    const sub = await fetchSubstackPostDirect(url);
    if (sub?.text) {
      console.log(`   ✅ Extracted ${sub.text.length} chars (${sub.extractedWords}w) via ${sub.method}.`);
      return sub;
    }
  }

  let fxFallback = null;
  if (isXUrl(url)) {
    const fx = await fetchXViaFx(url);
    if (fx?.text) {
      // If a short X post links out to a YouTube speech, follow it and extract the spoken transcript
      if (
        !noFollowYouTube &&
        fx.embeddedYouTubeUrl &&
        fx.kind !== 'x-fx-article' &&
        fx.text.length < 500
      ) {
        console.log(`   ↪ X post links to YouTube video (${fx.embeddedYouTubeUrl}); extracting speech transcript...`);
        const ytPkg = await fetchYouTubeTranscriptPackage(fx.embeddedYouTubeUrl);
        if (ytPkg?.text && ytPkg.text.length > fx.text.length) {
          return {
            title: ytPkg.title || fx.title,
            text: `${fx.text}\n\n[Linked YouTube Transcript]:\n${ytPkg.text}`,
            isTranscript: true,
            method: `X -> ${ytPkg.method}`
          };
        }
      }

      // If fx already got an unrolled thread, an X Article, or a long 1000+ char post, return immediately
      if (fx.kind === 'x-fx-thread' || fx.kind === 'x-fx-article' || fx.text.length > 1000) {
        console.log(`   ✅ Extracted ${fx.text.length} chars via fxtwitter API (${fx.kind}).`);
        return { ...fx, method: `FxTwitter (${fx.kind})` };
      }
      fxFallback = fx;
    }
  }

  if (!isXUrl(url)) {
    try {
      const { result, html } = await ogs({ url, timeout: 12000 });
      if (html) {
        const cleanHtml = extractMainArticleText(html);
        const sanitizeHtml = (await import('sanitize-html')).default;
        const sanitized = sanitizeHtml(cleanHtml, {
          allowedTags: ['main', 'article', 'p', 'h1', 'h2', 'h3', 'section', 'blockquote']
        });
        const { convert } = await import('html-to-text');
        const text = convert(sanitized, { wordwrap: false }).replace(/\s+/g, ' ').trim();
        if (text.length > 250) {
          console.log(`   ✅ Extracted ${text.length} chars via OGS/HTML parser.`);
          return { title: result?.ogTitle || 'Column', text };
        }
      }
    } catch (_) {}
  }

  console.log(`   🌐 Launching headless Firefox fallback for full DOM extraction...`);
  const browser = await firefox.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });

    if (isXUrl(url)) {
      await page
        .waitForSelector('article[data-testid="tweet"], [data-testid="twitterArticleRichTextView"]', { timeout: 12000 })
        .catch(() => {});
      await page.evaluate(async () => {
        for (let i = 0; i < 5; i++) {
          window.scrollBy(0, 1000);
          await new Promise(r => setTimeout(r, 600));
        }
      });
      await page.waitForTimeout(1200);
    }

    const extracted = await page.evaluate((targetUrl) => {
      const urlHandleMatch = targetUrl.match(/(?:x\.com|twitter\.com)\/([A-Za-z0-9_]+)\/status\//i);
      let targetHandle = urlHandleMatch ? urlHandleMatch[1].toLowerCase() : null;

      const tweetArticles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
      if (tweetArticles.length > 0) {
        const authorTweets = [];
        for (const art of tweetArticles) {
          const userText = (art.querySelector('[data-testid="User-Name"]')?.innerText || '').toLowerCase();
          if (!targetHandle) {
            const m = userText.match(/@([a-z0-9_]+)/i);
            if (m) targetHandle = m[1].toLowerCase();
          }
          if (targetHandle && userText.includes(`@${targetHandle}`)) {
            const txt = Array.from(art.querySelectorAll('[data-testid="tweetText"]'))
              .map(el => el.innerText.trim())
              .filter(Boolean)
              .join('\n');
            if (txt && !authorTweets.includes(txt)) authorTweets.push(txt);
          } else if (authorTweets.length > 0) {
            break;
          }
        }
        if (authorTweets.length > 0) {
          return { title: document.title || 'X Thread', text: authorTweets.join('\n\n') };
        }
      }

      const articleBody =
        document.querySelector('[data-testid="twitterArticleRichTextView"]') ||
        document.querySelector('[data-testid="twitterArticleReadView"]') ||
        document.querySelector('article') ||
        document.querySelector('main');

      const blocks = Array.from(
        (articleBody || document.body).querySelectorAll('p, [data-block="true"], blockquote')
      )
        .map(el => el.innerText.trim())
        .filter(t => t.length > 20);

      return {
        title: document.title || 'Extracted Column',
        text: blocks.join('\n\n')
      };
    }, url);

    await context.close();
    if (fxFallback && (!extracted.text || fxFallback.text.length >= extracted.text.length)) {
      console.log(`   ✅ Kept fxtwitter single post (${fxFallback.text.length} chars).`);
      return fxFallback;
    }
    console.log(`   ✅ Extracted ${extracted.text.length} chars via Playwright.`);
    return extracted;
  } finally {
    await browser.close();
  }
}

// --- Iterative Prompt Growth Engine ---

const forceGenreArg = args.find(a => a.startsWith('--genre=') || a.startsWith('--form='))?.split('=')[1]?.trim().toUpperCase();
const excludeGenreArg = args.find(a => a.startsWith('--exclude='))?.split('=')[1]?.trim().toUpperCase()
  || (args.includes('--no-horatian') ? 'HORATIAN_EPISTOLARY_COUPLETS' : null);

const VERSE_GENRE_TAXONOMY = `
1. HORATIAN_EPISTOLARY_COUPLETS: Conversational iambic pentameter couplets (AABB) with balanced antithesis, polite litotes, and 18th-century Augustan poise (Pope, Dryden). Reserve ONLY for patrician historians, constitutional scholars, or ornate classical essayists.
2. SWIFTIAN_HUDIBRASTIC_OCTOSYLLABICS: Nimble 4-beat iambic tetrameter couplets (AABB) with brisk conversational speed, colloquial vernacular, and clever, unpretentious comic rhymes (Jonathan Swift, Samuel Butler's Hudibras, Matthew Prior). Best for sharp debunkers, fast-moving polemicists, and anti-pompous snark.
3. BYRONIC_OTTAVA_RIMA: 8-line iambic pentameter stanzas (ABABABCC) where six lines of worldly, conversational narrative and sardonic digression are punctured by a deadpan two-line couplet clinch (Byron's Don Juan). Best for digressive Substack essayists, muckrakers, and anecdotal ironists.
4. AUDENESQUE_SOCIETY_QUATRAINS: Crisp iambic quatrains (ABAB or ABCB) pairing clinical, modern sociological and bureaucratic nouns with deceptively calm stanzaic symmetry (W.H. Auden, Praed, Wendy Cope). Best for detached systems analysts and anatomists of institutional/managerial folly.
5. KIPLINGESQUE_COPYBOOK_BALLAD: Driving, muscular ballad/march cadence (ABABCCDD or 14-syllable fourteener couplets with a recurring proverbial refrain, like Kipling's 'The Gods of the Copybook Headings'). Best for plain-spoken realists, agrarian/tragic historians, and writers contrasting timeless hard truths against elite delusion.
6. CHESTERTONIAN_PARADOX_CHANT: Rolling anapestic/trochaic stanzas (AABCCB or Belloc/Chesterton Cautionary Tales rhythms) built on upside-down paradoxes, aphoristic gusto, and populist common sense.
7. JUVENALIAN_DECLAMATORY_SATIRE: High-gravity pentameter quatrains or couplets (Samuel Johnson, Juvenal) for unsparing moral and civilizational indictment where dry amusement gives way to prophetic weight.
8. MARTIAL_PARKER_EPIGRAMS: Staccato 4-line epigrammatic quatrains (ABAB or AABB) where every fourth line lands a sudden, razor-sharp punchline (Martial, Dorothy Parker, Hilaire Belloc). Best for high-density X satirists and wit-first columnists.
9. DRY_COMMON_MEASURE_BALLAD: Alternating 4-beat / 3-beat common measure quatrains (ABCB) for writers who tell a single news story as a deadpan folkloric parable.
`;

const ALLOWED_VOCAL_CHARACTERS = [
  'Bass-Baritone male vocals',
  'Mezzo-Soprano female vocals',
  'Lyric Tenor male vocals',
  'Dramatic Soprano female vocals'
];

const ALLOWED_REF_STYLES = new Set(['consort-choir', 'aria', 'consort', 'none']);
const ALLOWED_METERS = new Set(['4/4', '3/4', '6/8', '2/4']);

function buildMusicalProfileSpec(authorName) {
  return `
### MUSICAL PROFILE SPECIFICATION (SEPARATE FROM masterVersePrompt)
In addition to the verse prompt, populate a compact top-level "musicalProfile" object used exclusively by verse-render.js when synthesizing YuE2 / ACE-Step songs (do NOT mention instruments, BPM, or music inside "masterVersePrompt"):
- **label**: Short evocative name for the author's musical aesthetic (e.g., "Louisiana Front-Porch Americana", "Baroque Harpsichord & Lute", "Chamber Folk Cabaret", "Electro-Swing Satire").
- **genreTags**: Comma-separated list combining 1-3 recognized style anchors (choose from: Americana, Bluegrass, Blues, Bossa Nova, Celtic Folk, Chamber, Country, Electro-Jazz, Electro-Swing, Fado, Folk, Indie Folk, Irish Folk, Jazz, Pop Rock, Post-Punk, Rockabilly, Soft Rock, Soul, Tango, World Music) plus 3-4 concrete instruments/moods and BPM (e.g., "Americana, Bluegrass, Folk, brisk acoustic guitar, fiddle, upright bass, 114 bpm, dry deadpan satire").
  - Do NOT include vocal words (baritone/tenor/soprano/male/female/vocals) inside genreTags — put vocal timbre in vocalCharacter.
  - When earlyMusicReady is true, NEVER use bare "Classical" — anchor in "Celtic Folk, Folk" paired with concrete period instruments (harpsichord continuo, Renaissance lute, viola da gamba, recorder consort, cello).
- **vocalCharacter**: Pick the single best vocal fit from ["Bass-Baritone male vocals", "Mezzo-Soprano female vocals", "Lyric Tenor male vocals", "Dramatic Soprano female vocals"], or null to rotate voices across posts. Match natural gender/register when clear from the author's persona.
- **meter**: One of "4/4", "3/4", "6/8", or "2/4".
- **tempoBpm**: Integer BPM between 80 and 132.
- **refStyle**: One of "consort-choir" (choral/polyphonic early music), "aria" (solo Baroque lute/harpsichord continuo), "consort" (instrumental early English consort), or "none" (unconditioned Text-to-Music for Americana, Bluegrass, Jazz, Electro-Swing, Indie Folk, etc.).
- **earlyMusicReady**: Boolean (true for Baroque/Renaissance/Celtic/chamber ballad personas; false for modern/regional genres like Americana, Bluegrass, Country, Jazz, or Electro-Swing).
- **rationale**: 1 concise sentence explaining why this musical aesthetic fits ${authorName}'s voice and cadence.`;
}

function normalizeVocalCharacter(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!clean || /^null|none|auto|rotate$/i.test(clean)) return null;
  const exact = ALLOWED_VOCAL_CHARACTERS.find(v => v.toLowerCase() === clean.toLowerCase());
  if (exact) return exact;
  const lower = clean.toLowerCase();
  if (/baritone|bass/.test(lower)) return 'Bass-Baritone male vocals';
  if (/mezzo/.test(lower)) return 'Mezzo-Soprano female vocals';
  if (/tenor/.test(lower)) return 'Lyric Tenor male vocals';
  if (/soprano/.test(lower)) return 'Dramatic Soprano female vocals';
  return null;
}

function sanitizeMusicalProfile(raw, fallback = null) {
  const srcObj = raw && typeof raw === 'object' ? raw : fallback;
  if (!srcObj || typeof srcObj !== 'object') return null;

  const rawRef = String(srcObj.refStyle || '').toLowerCase().trim();
  const refStyle = ALLOWED_REF_STYLES.has(rawRef)
    ? rawRef
    : (srcObj.earlyMusicReady === true ? 'consort' : 'none');

  const earlyMusicReady =
    typeof srcObj.earlyMusicReady === 'boolean'
      ? srcObj.earlyMusicReady
      : refStyle !== 'none';

  const rawMeter = String(srcObj.meter || '').trim();
  const meter = ALLOWED_METERS.has(rawMeter) ? rawMeter : '4/4';

  const parsedBpm = Math.round(Number(srcObj.tempoBpm));
  const tempoBpm = Number.isFinite(parsedBpm)
    ? Math.max(72, Math.min(145, parsedBpm))
    : 108;

  // Strip stray vocal keywords and bare "Classical" when earlyMusicReady is true
  const rawTagTokens = String(srcObj.genreTags || fallback?.genreTags || '')
    .replace(/[\[\]()]/g, '')
    .split(',')
    .map(t => t.trim())
    .filter(t => {
      if (!t) return false;
      if (/baritone|tenor|soprano|mezzo|vocals|vocal|duet|male|female|instrumental/i.test(t)) return false;
      if (earlyMusicReady && /^classical$/i.test(t)) return false;
      return true;
    });

  const genreTags = [...new Set(rawTagTokens)].join(', ');
  if (!genreTags) return fallback || null;

  return {
    label: String(srcObj.label || fallback?.label || 'Custom Acoustic Setting').trim(),
    genreTags,
    vocalCharacter: normalizeVocalCharacter(srcObj.vocalCharacter ?? fallback?.vocalCharacter),
    meter,
    tempoBpm,
    refStyle,
    earlyMusicReady,
    rationale: String(srcObj.rationale || fallback?.rationale || '').trim()
  };
}

async function callProfileJsonLLM(systemPrompt, userPayload, taskLabel = 'Evolving verse profile') {
  if (selectedModelSpec.provider === 'xai') {
    if (!process.env.XAI_API_KEY) throw new Error("XAI_API_KEY missing for --grok");
    const model = selectedModelSpec.id || DEFAULT_GROK_MODEL;
    console.log(`🧠 ${taskLabel} with Grok (${model}) [reasoning_effort: low]...`);
    const res = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.XAI_API_KEY}`
      },
      signal: AbortSignal.timeout(60000),
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPayload }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.5,
        max_tokens: 4096,
        reasoning_effort: 'low'
      })
    });
    if (!res.ok) throw new Error(`Grok HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    const msg = data.choices?.[0]?.message || {};
    const rawContent = (msg.content || msg.reasoning_content || '')
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    return {
      parsed: JSON.parse(rawContent),
      modelUsed: model
    };
  } else {
    const model = selectedModelSpec.provider === 'gemini' ? selectedModelSpec.id : DEFAULT_GEMINI_MODEL;
    console.log(`🧠 ${taskLabel} with Gemini (${model})...`);
    const rawJson = await callGeminiText(model, {
      systemInstruction: systemPrompt,
      prompt: userPayload,
      responseMimeType: 'application/json',
      maxOutputTokens: 8192
    });
    const cleanJson = rawJson
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    return {
      parsed: JSON.parse(cleanJson),
      modelUsed: model
    };
  }
}

async function evolveProfileWithLLM(authorName, existingProfile, columnData, sourceUrl) {
  const iterationNum = (existingProfile?.readingsCount || 0) + 1;

  let genreConstraintDirective = '';
  if (forceGenreArg) {
    genreConstraintDirective = `\nCRITICAL GENRE OVERRIDE: You MUST set "primaryGenreKey" to "${forceGenreArg}" and design the entire prosodic profile around adapting ${authorName}'s voice into ${forceGenreArg}.`;
  } else if (excludeGenreArg) {
    genreConstraintDirective = `\nCRITICAL GENRE DIVERSITY RULE: Do NOT select ${excludeGenreArg} (already assigned to other columnists). Choose the best matching form from the remaining genres in the taxonomy.`;
  }

  const musicalSpec = buildMusicalProfileSpec(authorName);

  const systemPrompt = `You are a master literary critic, prosodist, and prompt architect.
Your task is to answer a specific counterfactual question across successive readings of a columnist's prose:
"If ${authorName} wrote in formal metrical verse instead of prose—without losing any of their understatement, cognitive posture, dry humor, or syntactic rhythm—what exact genres of verse would they write, and what system prompt will reliably reproduce that poetic voice?"

### AVAILABLE VERSE GENRE TAXONOMY (AUTO-MATCH PERSONA)
${VERSE_GENRE_TAXONOMY}
${genreConstraintDirective}

### RULES FOR ITERATIVE PROMPT GROWTH (READING #${iterationNum})
1. **Separate Invariant Voice from Topical & Biographical Content:** Do NOT hardcode specific anecdotes, resume titles, committees, or closing jokes from a single article as mandatory elements for every poem. Extract *how* the author thinks, frames premises, qualifies claims, and lands observations so the prompt works cleanly on any topic.
2. **Primary + Secondary Verse Form:** Assign a **primaryGenreKey** for the author's signature long-form essay voice, AND a distinct **secondaryGenreKey** suited to a contrasting register or piece length (e.g., high-gravity declamatory indictment vs. conversational epistle, or punchy epigrams for short posts). Explain clearly in "whenToUseSecondary" when to invoke the secondary form.
3. **Verbatim Voice Exemplars (3 to 5 Micro-Excerpts):** Maintain a curated bank of **3 to 5 short, strictly verbatim 1–2 sentence prose quotes** copied directly from ${authorName}'s columns that best capture their authentic rhythm, irony, or lexical turn. When an existing profile already has exemplars, keep the strongest prior quotes and add/swap in 1–2 standout verbatim sentences from the new column (capped at 5 total). Never invent or paraphrase quotes.
4. **Preserve, Refine & Prevent Prompt Bloat:** If an existing profile is provided (Readings 1..${iterationNum - 1}), keep its strongest insights, prune anything overly narrow, and keep "masterVersePrompt" crisp and tightly focused (~220–360 words max) so it never bloats across repeated readings.
5. **Elastic Acoustic Scansion (No Rigid Syllable-Counting Traps):** Frame metrical rules in terms of natural stress beats, acoustic swing, and stanzaic architecture rather than rigid integer syllable-policing. Explicitly allow classical prosodic substitutions (such as initial trochaic inversions or natural elisions on modern names/terms) so downstream verse models compose smoothly by ear.
6. **Strict Anti-Patterns:** Define what a verse adaptation of ${authorName} must NEVER do (e.g., never use bombastic exclamation marks, never pad lines with archaic "doth/thee/thou", never turn dry understatement into broad slapstick).
7. **Produce a Complete, Self-Contained "masterVersePrompt":** Write the exact system/instruction prompt that generate-links9.js will use to rewrite a full column by ${authorName} into verse. Keep it purely literary/prosodic (do NOT put music/instrument instructions inside masterVersePrompt).
8. **Calibration Stanza:** Write a single 4-to-8 line sample stanza adapting one moment from the current text using your newly evolved prompt to prove the meter and tone.
${musicalSpec}`;

  const userPayload = `AUTHOR: ${authorName}
READING NUMBER: #${iterationNum}
SOURCE URL: ${sourceUrl}

${
  existingProfile
    ? `=== EXISTING EVOLVED PROFILE (FROM ${existingProfile.readingsCount} PRIOR READINGS) ===\n${JSON.stringify(
        {
          verseGenreMatch: existingProfile.verseGenreMatch,
          stylisticInvariants: existingProfile.stylisticInvariants,
          voiceExemplars: existingProfile.voiceExemplars || [],
          antiPatterns: existingProfile.antiPatterns,
          masterVersePrompt: existingProfile.masterVersePrompt,
          ...(existingProfile.musicalProfile ? { musicalProfile: existingProfile.musicalProfile } : {})
        },
        null,
        2
      )}\n`
    : `=== INITIAL READING (NO PRIOR PROFILE YET) ===\nBuild the foundational verse profile from scratch.`
}

${
  columnData.isTranscript
    ? `=== SPOKEN TRANSCRIPT NOTICE ===
This sample is a spoken-word video transcript (${columnData.method || 'YouTube transcript'}). Auto-captions or ASR may flatten punctuation, omit sentence breaks, or garble proper nouns. Focus on ${authorName}'s spoken idioms, metaphors, deadpan pivots, analogies, and oral cadence; ignore ASR punctuation glitches. If brief interviewer/anchor prompts appear, isolate only ${authorName}'s own speech.\n\n`
    : ''
}=== NEW ${columnData.isTranscript ? 'SPOKEN TRANSCRIPT' : 'PROSE COLUMN'} SAMPLE (${columnData.title}) ===
${columnData.text.slice(0, 28000)}

Return a valid JSON object matching this exact structure:
{
  "verseGenreMatch": {
    "primaryGenreKey": "One of the taxonomy keys (e.g. HORATIAN_EPISTOLARY_COUPLETS or AUDENESQUE_SOCIETY_QUATRAINS)",
    "formLabel": "Human-readable name of the primary poetic form",
    "meterAndStanza": "Exact meter, stress-beat swing, caesura placement, and rhyme scheme for the primary form",
    "rationale": "Why this primary poetic form is the exact acoustic analogue of ${authorName}'s prose cadence",
    "secondaryGenreKey": "A distinct taxonomy key for an alternate register or shorter/higher-gravity piece",
    "secondaryFormLabel": "Human-readable name of the secondary poetic form",
    "secondaryMeterAndStanza": "Exact meter, beat pattern, and rhyme scheme for the secondary form",
    "whenToUseSecondary": "1 sentence explaining when generate-links9.js --secondary-form should use this form"
  },
  "stylisticInvariants": {
    "ironicTemperature": "How understatement, litotes, snark, or deadpan detachment operates in their sentences",
    "openingAndClosingMoves": "How they typically enter an argument and how they land a final point",
    "lexicalAndSyntacticHabits": "Characteristic diction, clause structure, parentheticals, and register shifts"
  },
  "voiceExemplars": [
    {
      "quote": "Exact verbatim 1-2 sentence excerpt copied from the author's prose",
      "device": "Brief label of the rhetorical/cadence move shown here",
      "sourceTitle": "Title of the column this quote came from"
    }
  ],
  "antiPatterns": [
    "Explicit rule 1 of what the verse adaptation must avoid",
    "Explicit rule 2..."
  ],
  "musicalProfile": {
    "label": "Short evocative musical setting label for verse-render.js",
    "genreTags": "Comma-separated style anchors + concrete instruments + BPM (NO vocal words)",
    "vocalCharacter": "Bass-Baritone male vocals | Mezzo-Soprano female vocals | Lyric Tenor male vocals | Dramatic Soprano female vocals | null",
    "meter": "4/4 | 3/4 | 6/8 | 2/4",
    "tempoBpm": 108,
    "refStyle": "consort-choir | aria | consort | none",
    "earlyMusicReady": true,
    "rationale": "1 sentence explaining why this musical setting matches ${authorName}'s prosodic persona"
  },
  "deltaSummary": "1-2 sentences describing what Reading #${iterationNum} added, confirmed, or refined in the prompt",
  "masterVersePrompt": "The complete, concise (~220-360 words) system prompt to be injected into generate-links9.js when rewriting any column by ${authorName} into verse. Must specify stanza form, acoustic meter, rhyme discipline, tone, understatement rules, and anti-patterns.",
  "calibrationStanza": "A 4-8 line verse sample adapting a thought from the current column in this exact style"
}`;

  return callProfileJsonLLM(systemPrompt, userPayload, 'Evolving verse profile');
}

async function generateMusicalProfileForExisting(profile) {
  const authorName = profile.authorName || profile.authorSlug || 'Author';
  const musicalSpec = buildMusicalProfileSpec(authorName);

  const systemPrompt = `You are a musicologist, prosodist, and audio producer designing a bespoke musical setting for an already-evolved literary verse persona.
Your task is to infer the ideal YuE2 / ACE-Step musical arrangement for ${authorName} based strictly on their evolved prosodic profile, stylistic invariants, and verbatim voice exemplars.
${musicalSpec}`;

  const userPayload = `AUTHOR: ${authorName}
EXISTING EVOLVED PROFILE (Reading #${profile.readingsCount || 1}):
${JSON.stringify(
  {
    verseGenreMatch: profile.verseGenreMatch,
    stylisticInvariants: profile.stylisticInvariants,
    voiceExemplars: profile.voiceExemplars || [],
    antiPatterns: profile.antiPatterns || [],
    latestCalibrationStanza: profile.latestCalibrationStanza || ''
  },
  null,
  2
)}

Return a valid JSON object matching this exact structure:
{
  "musicalProfile": {
    "label": "Short evocative musical setting label",
    "genreTags": "Comma-separated style anchors + concrete instruments + BPM (NO vocal words)",
    "vocalCharacter": "Bass-Baritone male vocals | Mezzo-Soprano female vocals | Lyric Tenor male vocals | Dramatic Soprano female vocals | null",
    "meter": "4/4 | 3/4 | 6/8 | 2/4",
    "tempoBpm": 108,
    "refStyle": "consort-choir | aria | consort | none",
    "earlyMusicReady": true,
    "rationale": "1 sentence explaining why this musical setting matches ${authorName}'s prosodic persona"
  }
}`;

  return callProfileJsonLLM(systemPrompt, userPayload, `Backfilling musicalProfile for ${authorName}`);
}

function buildProfileMarkdownReport(profile) {
  const voiceExemplars = Array.isArray(profile.voiceExemplars) ? profile.voiceExemplars : [];
  const exemplarsMd = voiceExemplars.length > 0
    ? `\n## Verbatim Voice Exemplars (${voiceExemplars.length}/5)\n\n` +
      voiceExemplars
        .map(ex => `- "${ex.quote}" — *${ex.device}* (${ex.sourceTitle})`)
        .join('\n') +
      '\n'
    : '';

  const secondaryLine = profile.verseGenreMatch?.secondaryGenreKey
    ? `- **Secondary Verse Genre:** \`${profile.verseGenreMatch.secondaryGenreKey}\` — ${profile.verseGenreMatch.secondaryFormLabel} (*${profile.verseGenreMatch.secondaryMeterAndStanza}*) — ${profile.verseGenreMatch.whenToUseSecondary || ''}\n`
    : '';

  const mp = profile.musicalProfile;
  const musicalSection = mp
    ? `\n## Musical Profile (Auto-Read by \`verse-render.js\`)\n\n` +
      `- **Setting:** ${mp.label}\n` +
      `- **Genre & Instrumentation Tags:** \`${mp.genreTags}\`\n` +
      `- **Vocal Character:** \`${mp.vocalCharacter || 'Cycle (VOICE_CYCLE)'}\`\n` +
      `- **Meter / Tempo / Ref Pool:** \`${mp.meter}\` • \`${mp.tempoBpm} bpm\` • \`refStyle: ${mp.refStyle}\` • \`earlyMusicReady: ${mp.earlyMusicReady}\`\n` +
      (mp.rationale ? `- **Rationale:** ${mp.rationale}\n` : '')
    : '';

  const latestLog = Array.isArray(profile.evolutionLog) && profile.evolutionLog.length > 0
    ? profile.evolutionLog[profile.evolutionLog.length - 1]
    : null;
  const latestDelta = latestLog?.deltaSummary || 'Profile updated.';
  const latestStanza = profile.latestCalibrationStanza || latestLog?.calibrationStanza || '';

  return `# Prosodic Persona Profile: ${profile.authorName} (Reading #${profile.readingsCount})

- **Primary Verse Genre:** \`${profile.verseGenreMatch.primaryGenreKey}\` — ${profile.verseGenreMatch.formLabel}
- **Meter & Stanza:** ${profile.verseGenreMatch.meterAndStanza}
- **Rationale:** ${profile.verseGenreMatch.rationale}
${secondaryLine}- **Latest Refinement (Reading #${profile.readingsCount}):** ${latestDelta}
${musicalSection}${exemplarsMd}
## Master Versification Prompt (Injected into \`generate-links9.js\`)

\`\`\`text
${profile.masterVersePrompt}
\`\`\`

## Latest Calibration Sample
> ${latestStanza.split('\n').join('\n> ')}
`;
}

async function processSingleUrl(authorName, authorSlug, targetUrl) {
  const profilePath = path.join(PROFILES_DIR, `${authorSlug}.json`);
  const promptMdPath = path.join(PROFILES_DIR, `${authorSlug}-prompt.md`);

  let existingProfile = null;
  try {
    existingProfile = JSON.parse(await fs.readFile(profilePath, 'utf8'));
  } catch (_) {}

  const targetKey = canonicalIngestKey(targetUrl);
  const alreadyIngested = (existingProfile?.ingestedUrls || []).some(
    u => u === targetUrl || canonicalIngestKey(u) === targetKey
  );
  if (alreadyIngested && !args.includes('--force')) {
    console.log(`⏭️  URL already ingested into ${authorSlug}.json (use --force to re-read): ${targetUrl}`);
    return;
  }

  const columnData = await scrapeColumnText(targetUrl);
  if (!columnData?.text || columnData.text.length < 80) {
    console.error(`❌ Could not extract sufficient prose from ${targetUrl}`);
    return;
  }

  if (columnData.isTruncated && !allowPaidPreview) {
    console.warn(
      `⚠️  Skipping paywalled Substack preview (${columnData.extractedWords}/${columnData.reportedWords || '?'} words, audience=${columnData.audience}): ${targetUrl}`
    );
    console.warn(`   Pass --allow-paid-preview if you explicitly want to train on the preview excerpt.`);
    return;
  }

  const { parsed, modelUsed } = await evolveProfileWithLLM(
    authorName,
    existingProfile,
    columnData,
    targetUrl
  );

  // Sanitize and cap verbatim voice exemplars at 5
  const rawExemplars = Array.isArray(parsed.voiceExemplars)
    ? parsed.voiceExemplars
    : (existingProfile?.voiceExemplars || []);
  const voiceExemplars = rawExemplars
    .filter(ex => ex && typeof ex.quote === 'string' && ex.quote.trim().length > 15)
    .slice(0, 5)
    .map(ex => ({
      quote: ex.quote.trim(),
      device: String(ex.device || 'Signature cadence').trim(),
      sourceTitle: String(ex.sourceTitle || columnData.title || '').trim()
    }));

  const readingsCount = (existingProfile?.readingsCount || 0) + 1;
  const ingestedUrls = [...new Set([...(existingProfile?.ingestedUrls || []), targetUrl])];
  const evolutionLog = [
    ...(existingProfile?.evolutionLog || []),
    {
      reading: readingsCount,
      timestamp: new Date().toISOString(),
      url: targetUrl,
      title: columnData.title,
      extractionMethod: columnData.method || 'HTML/DOM',
      modelUsed,
      genreMatched: parsed.verseGenreMatch?.primaryGenreKey,
      secondaryGenreMatched: parsed.verseGenreMatch?.secondaryGenreKey || null,
      deltaSummary: parsed.deltaSummary,
      calibrationStanza: parsed.calibrationStanza
    }
  ];

  const musicalProfile = sanitizeMusicalProfile(parsed.musicalProfile, existingProfile?.musicalProfile);

  const updatedProfile = {
    authorName,
    authorSlug,
    readingsCount,
    lastUpdated: new Date().toISOString(),
    lastModelUsed: modelUsed,
    ingestedUrls,
    verseGenreMatch: parsed.verseGenreMatch,
    stylisticInvariants: parsed.stylisticInvariants,
    voiceExemplars,
    antiPatterns: parsed.antiPatterns,
    ...(musicalProfile ? { musicalProfile } : {}),
    masterVersePrompt: parsed.masterVersePrompt,
    latestCalibrationStanza: parsed.calibrationStanza,
    evolutionLog
  };

  await fs.mkdir(PROFILES_DIR, { recursive: true });
  await fs.writeFile(profilePath, JSON.stringify(updatedProfile, null, 2) + '\n', 'utf8');
  await fs.writeFile(promptMdPath, buildProfileMarkdownReport(updatedProfile), 'utf8');

  console.log(`\n======================================================================`);
  console.log(`✅ [${authorName}] Profile evolved to Reading #${readingsCount} [${modelUsed}]`);
  console.log(`   🎭 Primary Genre   : ${parsed.verseGenreMatch.primaryGenreKey} (${parsed.verseGenreMatch.formLabel})`);
  if (parsed.verseGenreMatch?.secondaryGenreKey) {
    console.log(`   🎭 Secondary Genre : ${parsed.verseGenreMatch.secondaryGenreKey} (${parsed.verseGenreMatch.secondaryFormLabel})`);
  }
  console.log(`   📏 Meter Spec      : ${parsed.verseGenreMatch.meterAndStanza}`);
  if (musicalProfile) {
    console.log(
      `   🎵 Musical Profile : ${musicalProfile.label} | ${musicalProfile.meter} @ ${musicalProfile.tempoBpm}bpm | refStyle=${musicalProfile.refStyle} | earlyMusic=${musicalProfile.earlyMusicReady}`
    );
  }
  console.log(`   💬 Voice Exemplars : ${voiceExemplars.length} verbatim micro-excerpt(s) retained`);
  console.log(`   🔄 Refinement      : ${parsed.deltaSummary}`);
  console.log(`   📄 Saved JSON      : ${profilePath}`);
  console.log(`----------------------------------------------------------------------`);
  console.log(`📜 Calibration Stanza:\n\n${parsed.calibrationStanza}`);
  console.log(`======================================================================\n`);
}

async function runBackfillMusicMode() {
  await fs.mkdir(PROFILES_DIR, { recursive: true });
  const targetSlug = profileArg
    ? profileArg.replace(/\.json$/i, '').toLowerCase()
    : authorArg
    ? slugify(authorArg)
    : null;

  let jsonFiles = (await fs.readdir(PROFILES_DIR))
    .filter(f => f.endsWith('.json'))
    .sort();

  if (targetSlug) {
    const wanted = `${targetSlug}.json`;
    jsonFiles = jsonFiles.filter(f => f.toLowerCase() === wanted);
    if (jsonFiles.length === 0) {
      console.error(`❌ Profile not found: ${path.join(PROFILES_DIR, wanted)}`);
      process.exit(1);
    }
  }

  if (jsonFiles.length === 0) {
    console.log(`ℹ️  No profile JSON files found in ${PROFILES_DIR}.`);
    return;
  }

  const forceBackfill = args.includes('--force');
  let updatedCount = 0;

  for (const file of jsonFiles) {
    const profilePath = path.join(PROFILES_DIR, file);
    const profile = JSON.parse(await fs.readFile(profilePath, 'utf8'));
    const slug = profile.authorSlug || path.basename(file, '.json');
    const promptMdPath = path.join(PROFILES_DIR, `${slug}-prompt.md`);

    if (profile.musicalProfile?.genreTags && !forceBackfill) {
      console.log(`⏭️  [${profile.authorName || slug}] Already has musicalProfile ("${profile.musicalProfile.label}") — pass --force to regenerate.`);
      continue;
    }

    const { parsed, modelUsed } = await generateMusicalProfileForExisting(profile);
    const musicalProfile = sanitizeMusicalProfile(parsed.musicalProfile || parsed, profile.musicalProfile);
    if (!musicalProfile) {
      console.warn(`⚠️  [${profile.authorName || slug}] Model returned an unusable musicalProfile; skipping.`);
      continue;
    }

    // Preserve readingsCount, masterVersePrompt, ingestedUrls, and evolutionLog untouched
    const updatedProfile = {
      ...profile,
      lastUpdated: new Date().toISOString(),
      musicalProfile
    };

    await fs.writeFile(profilePath, JSON.stringify(updatedProfile, null, 2) + '\n', 'utf8');
    await fs.writeFile(promptMdPath, buildProfileMarkdownReport(updatedProfile), 'utf8');

    console.log(`✅ [${updatedProfile.authorName}] Backfilled musicalProfile [${modelUsed}]`);
    console.log(`   🎵 Setting : ${musicalProfile.label}`);
    console.log(`   🏷️  Tags    : ${musicalProfile.genreTags}`);
    console.log(`   🎙️  Voice   : ${musicalProfile.vocalCharacter || 'Cycle (VOICE_CYCLE)'}`);
    console.log(`   🧭 Hints   : ${musicalProfile.meter} • ${musicalProfile.tempoBpm} bpm • refStyle=${musicalProfile.refStyle} • earlyMusicReady=${musicalProfile.earlyMusicReady}`);
    if (musicalProfile.rationale) console.log(`   💡 Why     : ${musicalProfile.rationale}`);
    console.log('');
    updatedCount++;
  }

  console.log(`🎉 Musical profile backfill complete: updated ${updatedCount}/${jsonFiles.length} profile(s).`);
}

async function main() {
  if (backfillMusic) {
    await runBackfillMusicMode();
    return;
  }

  if (!authorArg || (!urlArg && !urlsFileArg)) {
    console.log(`Usage:
  Single URL     : bun grow-verse-profile.js --author="Black 101" --url="https://..."
  Batch File     : bun grow-verse-profile.js --author="Black 101" --urls-file=black101-urls.txt
  Backfill Music : bun grow-verse-profile.js --backfill-music [--author="John Kennedy" | --profile=john-kennedy] [--force]
  Options        : --4-hydrogen (default) | --4-argon | --3.8-flash | --3.5-lite | --grok | --model=<id> | --genre=<KEY> | --no-horatian | --allow-paid-preview | --no-whisper | --max-audio-sec=600 | --no-follow-youtube | --force`);
    process.exit(1);
  }

  const authorSlug = slugify(authorArg);
  const urlsToRead = [];

  if (urlArg) urlsToRead.push(urlArg);
  if (urlsFileArg) {
    const rawList = await fs.readFile(urlsFileArg, 'utf8');
    rawList
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
      .forEach(u => urlsToRead.push(u));
  }

  for (const u of urlsToRead) {
    await processSingleUrl(authorArg, authorSlug, u);
  }
}

main().catch(err => {
  console.error("Fatal error in grow-verse-profile:", err);
  process.exit(1);
});