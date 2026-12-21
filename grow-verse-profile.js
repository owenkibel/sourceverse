import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { exec, execFile } from 'child_process';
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
const execFileAsync = promisify(execFile);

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
const rawModeArg = args.find(a => a.startsWith('--mode='))?.split('=').slice(1).join('=').trim().toLowerCase() || '';
const explicitMode = (rawModeArg === 'ensemble' || rawModeArg === 'panel' || args.includes('--ensemble'))
  ? 'ensemble'
  : (rawModeArg === 'solo' ? 'solo' : null);
const castArg = args.find(a => a.startsWith('--cast='))?.split('=').slice(1).join('=').trim() || '';
const explicitCast = castArg
  ? castArg.split(',').map(s => s.trim()).filter(Boolean)
  : [];
const targetSpeakerArg = args.find(a => a.startsWith('--target-speaker='))?.split('=').slice(1).join('=').trim() || '';
const fromEnsembleArg = args.find(a => a.startsWith('--from-ensemble='))?.split('=').slice(1).join('=').trim() || '';
const rawExcludeSpeakersArg =
  args.find(a => a.startsWith('--exclude-speakers='))?.split('=').slice(1).join('=').trim() ||
  args.find(a => a.startsWith('--interviewers='))?.split('=').slice(1).join('=').trim() ||
  '';
const explicitExcludedSpeakers = rawExcludeSpeakersArg
  ? rawExcludeSpeakersArg.split(',').map(s => s.trim()).filter(Boolean)
  : [];
const allowPaidPreview = args.includes('--allow-paid-preview');
const backfillMusic = args.includes('--backfill-music');
const noWhisper = args.includes('--no-whisper');
const noFollowYouTube = args.includes('--no-follow-youtube');
const noYtContext = args.includes('--no-yt-context');
const keepAds = args.includes('--keep-ads');
const slicesArg = args.find(a => a.startsWith('--slices='))?.split('=')[1];
const slicesCount = Math.max(1, Math.min(12, parseInt(slicesArg || '1', 10) || 1));
const holdoutLast = args.includes('--holdout-last');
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
  const turns = []; // Each entry: { hasMarker: boolean, segments: string[], text: string }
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
      // YouTube rolling captions often repeat `>> same opening words...` across consecutive cues
      if (prevBody === turnBody) return;
      if (turnBody.startsWith(prevBody)) {
        active.segments = [turnBody];
        active.text = turnBody;
        return;
      }
      if (prevBody.endsWith(turnBody)) return;
      // Also guard against a rolling cue whose first 3+ words already appear at the start of the active turn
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

    // Split on `>>` speaker-change chevrons whether leading or mid-line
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
  if (noYtContext) return null;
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
      // Keep informative lines (cast, guests, show notes, timestamps) and drop pure social/merch clutter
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

/**
 * Samples 3 evenly distributed windows (Opening, Middle, Closing) from long texts/transcripts
 * so 90-120 minute podcasts capture early banter, mid-show debates, and closing verdicts
 * within the same token budget, snapping cuts to `>> ` speaker-turn or paragraph boundaries.
 */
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

  // Window 1: Opening
  const w1Start = 0;
  const w1End = snapEndBackward(Math.min(clean.length, winBudget), Math.floor(winBudget * 0.6));

  // Window 2: Middle (centered at 50%)
  const midCenter = Math.floor(clean.length * 0.5);
  const rawW2Start = Math.max(w1End + 1, midCenter - Math.floor(winBudget / 2));
  const w2Start = snapStartForward(rawW2Start, clean.length);
  const rawW2End = Math.min(clean.length, w2Start + winBudget);
  const w2End = snapEndBackward(rawW2End, w2Start + Math.floor(winBudget * 0.6));

  // Window 3: Closing
  const rawW3Start = Math.max(w2End + 1, clean.length - winBudget);
  const w3Start = snapStartForward(rawW3Start, clean.length);
  const w3End = clean.length;

  const w1 = clean.slice(w1Start, w1End).trim();
  const w2 = clean.slice(w2Start, w2End).trim();
  const w3 = clean.slice(w3Start, w3End).trim();

  const sampled = [
    `[WINDOW 1 OF 3 — OPENING SEGMENT]`,
    w1,
    `[WINDOW 2 OF 3 — MIDDLE SEGMENT]`,
    w2,
    `[WINDOW 3 OF 3 — CLOSING SEGMENT]`,
    w3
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

  // 1. Fetch transcript + YouTube cast/chapter metadata in parallel
  const [vttRes, ytContext] = await Promise.all([
    extractYouTubeTranscript(canonicalYtUrl),
    fetchYouTubeVideoContext(canonicalYtUrl)
  ]);

  let { transcript, method } = vttRes;
  if (!transcript) {
    console.log(`   ⚠️ No VTT subtitles found; falling back to local Whisper audio transcription...`);
    transcript = await extractAudioViaWhisper(canonicalYtUrl, maxAudioSeconds);
    if (transcript) method = `YouTube Audio -> Local Whisper (${maxAudioSeconds}s)`;
  }

  if (ytContext?.title) {
    title = ytContext.title;
  } else {
    try {
      const { result } = await ogs({ url: canonicalYtUrl, timeout: 12000 });
      if (result?.ogTitle) title = result.ogTitle.trim();
    } catch (_) {}
  }

  if (!transcript) return null;

  const adStrip = stripSponsorAdReads(transcript, { enabled: !keepAds });
  transcript = adStrip.text;
  if (adStrip.removedCount > 0) {
    console.log(`   🧹 Stripped ${adStrip.removedCount} podcast sponsor/bumper block(s) (~${adStrip.removedChars} chars removed).`);
  }

  const words = transcript.split(/\s+/).filter(Boolean).length;
  const speakerTurnCount = countSpeakerTurns(transcript);
  const turnTag = speakerTurnCount > 0 ? `, ${speakerTurnCount} >> speaker turns` : '';
  const chapterTag = ytContext?.chapters?.length ? `, ${ytContext.chapters.length} chapters` : '';
  console.log(`   ✅ Extracted ${transcript.length} chars (${words}w${turnTag}${chapterTag}) via ${method}.`);

  return {
    title,
    text: transcript,
    canonicalUrl: canonicalYtUrl,
    isTranscript: true,
    speakerTurnCount,
    ytContext,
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
            speakerTurnCount: ytPkg.speakerTurnCount || 0,
            ytContext: ytPkg.ytContext || null,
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

const ENSEMBLE_GENRE_TAXONOMY = `
1. RESTORATION_SALON_DIALOGUE: Brisk rhymed iambic pentameter or tetrameter couplets (AABB) staged as an urbane multi-voice salon debate with bold SPEAKER cues (**NAME:**), witty interruptions, and shared-couplet repartee where one speaker sets up line A and a rival caps line B (Congreve, Dryden, Pope). Best for sharp insider roundtables and banter-driven panels like the All-In Podcast.
2. ARISTOPHANIC_DEBATE_AGON: Structured comic debate in rhymed quatrains (ABAB or AABB) with a moderator framing the motion, competing panelists delivering contrasting theses, rapid stichomythia (1-to-2-line volleys), and an ironic closing verdict. Best for structured policy, tech, or macro-economic debates.
3. GILBERTIAN_COMIC_ENSEMBLE: Nimble anapestic/trochaic patter stanzas (ABABCC) alternating brisk solo patter turns with a punchy recurring ensemble refrain or chorus (Gilbert & Sullivan). Best for high-energy banter, hype-vs-skepticism routines, and playful roasting.
4. TAVERN_FLYTING_QUATRAINS: Muscular 4-beat ballad or cross-rhymed quatrains (ABAB / ABCB) where panelists trade rotating 4-line roasts, counter-bets, and deadpan punctuations. Best for irreverent, combative panels with recurring inside jokes.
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

async function resolveSpeakerIsolationContext({
  authorName,
  profileMode,
  explicitCastList = [],
  targetSpeaker = '',
  fromEnsembleSlug = '',
  excludedSpeakers = []
}) {
  if (profileMode === 'ensemble') {
    return {
      active: false,
      targetSpeaker: '',
      fromEnsembleSlug: '',
      targetFingerprint: null,
      ensembleExemplars: [],
      negativeFilters: [],
      combinedCast: explicitCastList
    };
  }

  const hasIsolationTrigger = Boolean(
    targetSpeaker || fromEnsembleSlug || excludedSpeakers.length > 0
  );
  if (!hasIsolationTrigger) {
    return {
      active: false,
      targetSpeaker: '',
      fromEnsembleSlug: '',
      targetFingerprint: null,
      ensembleExemplars: [],
      negativeFilters: [],
      combinedCast: explicitCastList
    };
  }

  const resolvedTarget = targetSpeaker || authorName;
  let ensembleProfile = null;
  let cleanEnsembleSlug = '';

  if (fromEnsembleSlug) {
    cleanEnsembleSlug = fromEnsembleSlug.replace(/\.json$/i, '').toLowerCase();
    const ensemblePath = path.join(PROFILES_DIR, `${cleanEnsembleSlug}.json`);
    try {
      ensembleProfile = JSON.parse(await fs.readFile(ensemblePath, 'utf8'));
    } catch (err) {
      throw new Error(`Could not load --from-ensemble profile at ${ensemblePath}: ${err.message}`);
    }
  }

  let targetFingerprint = null;
  const negativeFilters = [];
  const seenNegNorms = new Set();

  const addNegativeFilter = (entry) => {
    const norm = normalizeSpeakerMatchStr(entry.speaker);
    if (!norm || seenNegNorms.has(norm)) return;
    if (speakerNamesMatch(entry.speaker, entry.shortLabel || '', resolvedTarget)) return;
    seenNegNorms.add(norm);
    negativeFilters.push(entry);
  };

  const dynamics = Array.isArray(ensembleProfile?.castDynamics) ? ensembleProfile.castDynamics : [];
  for (const dyn of dynamics) {
    if (speakerNamesMatch(dyn.speaker, dyn.shortLabel, resolvedTarget)) {
      targetFingerprint = dyn;
    } else {
      addNegativeFilter({
        speaker: dyn.speaker,
        shortLabel: dyn.shortLabel || '',
        role: dyn.role || 'Co-host',
        verbalTics: dyn.verbalTics || '',
        framingInstinct: dyn.framingInstinct || ''
      });
    }
  }

  for (const exName of excludedSpeakers) {
    addNegativeFilter({
      speaker: exName,
      shortLabel: '',
      role: 'Interviewer / Co-host (exclude)',
      verbalTics: '',
      framingInstinct: ''
    });
  }

  for (const castMember of explicitCastList) {
    addNegativeFilter({
      speaker: castMember,
      shortLabel: '',
      role: 'Other participant on panel (exclude)',
      verbalTics: '',
      framingInstinct: ''
    });
  }

  const ensembleExemplars = (Array.isArray(ensembleProfile?.voiceExemplars) ? ensembleProfile.voiceExemplars : [])
    .filter(ex => ex && ex.speaker && speakerNamesMatch(ex.speaker, '', resolvedTarget))
    .slice(0, 3);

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
    ensembleExemplars,
    negativeFilters,
    combinedCast
  };
}

function buildSpeakerIsolationPromptBlock(isolation) {
  if (!isolation?.active) return '';
  const lines = [
    `=== TARGET SPEAKER ISOLATION (STRICT — ACTIVE FOR "${isolation.targetSpeaker}") ===`,
    `- Isolate ONLY turns spoken by **${isolation.targetSpeaker}**. Ignore all questions, prompts, banter, ad reads, introductions, or counter-arguments spoken by interviewers, co-hosts, or guests.`,
    `- Note on role shifts: Even if ${isolation.targetSpeaker} occasionally interviews a guest in a given video, still ignore the guest's answers and mine ONLY ${isolation.targetSpeaker}'s own framing, commentary, and rhetorical cadence.`,
    `- Absent-Speaker Guard: If **${isolation.targetSpeaker}** is actually absent from this recording (for example, a co-host filling in for ${isolation.targetSpeaker}, or an episode ${isolation.targetSpeaker} sat out) or contributes fewer than 3 substantive turns, set "targetSpeakerPresent": false in your JSON output and explain briefly in "targetSpeakerNotes".`
  ];

  if (isolation.targetFingerprint) {
    const tf = isolation.targetFingerprint;
    lines.push(
      `- **Target Speaker Fingerprint (from \`${isolation.fromEnsembleSlug}.json\`):** ${tf.speaker}${tf.shortLabel ? ` (${tf.shortLabel})` : ''} — Role: ${tf.role}. Verbal tics: ${tf.verbalTics}. Framing instinct: ${tf.framingInstinct}. Friction pairs: ${tf.frictionPairs}.`
    );
  }

  if (isolation.ensembleExemplars?.length > 0) {
    lines.push(`- **Known Target Reference Lines (from \`${isolation.fromEnsembleSlug}.json\` — use to recognize ${isolation.targetSpeaker}'s voice across ">> " turns):**`);
    for (const ex of isolation.ensembleExemplars) {
      lines.push(`  * "${ex.quote}" (${ex.device})`);
    }
  }

  if (isolation.negativeFilters?.length > 0) {
    lines.push(`- **EXCLUDED SPEAKERS (NEGATIVE-FILTER HINTS — DO NOT ATTRIBUTE THESE TURNS TO ${isolation.targetSpeaker}):**`);
    for (const nf of isolation.negativeFilters) {
      const detailParts = [
        nf.role ? `Role: ${nf.role}` : '',
        nf.verbalTics ? `Tics: ${nf.verbalTics}` : '',
        nf.framingInstinct ? `Framing: ${nf.framingInstinct}` : ''
      ].filter(Boolean).join(' | ');
      lines.push(`  * **${nf.speaker}**${detailParts ? ` (${detailParts})` : ''}`);
    }
  }

  return lines.join('\n') + '\n\n';
}

async function evolveProfileWithLLM(
  authorName,
  existingProfile,
  columnData,
  sourceUrl,
  profileMode = 'solo',
  activeCast = [],
  speakerIsolation = null,
  sliceMeta = null
) {
  const iterationNum = (existingProfile?.readingsCount || 0) + 1;
  const isEnsemble = profileMode === 'ensemble';

  let genreConstraintDirective = '';
  if (forceGenreArg) {
    genreConstraintDirective = `\nCRITICAL GENRE OVERRIDE: You MUST set "primaryGenreKey" to "${forceGenreArg}" and design the entire prosodic profile around adapting ${authorName}'s voice into ${forceGenreArg}.`;
  } else if (excludeGenreArg && !isEnsemble) {
    genreConstraintDirective = `\nCRITICAL GENRE DIVERSITY RULE: Do NOT select ${excludeGenreArg} (already assigned to other columnists). Choose the best matching form from the remaining genres in the taxonomy.`;
  }

  const musicalSpec = buildMusicalProfileSpec(authorName);
  const { sampled: sampleText, wasSampled } = sampleTranscriptWindows(columnData.text, 28000);
  if (wasSampled) {
    console.log(`   📐 Applied 3-window sampling (Opening / Middle / Closing) across ${columnData.text.length} chars -> ${sampleText.length} chars.`);
  }

  const ytContextHeader = formatYouTubeContextHeader(columnData.ytContext, activeCast);
  const hasTurnMarkers = (columnData.speakerTurnCount || 0) > 0;

  const isolationActive = Boolean(!isEnsemble && speakerIsolation?.active);
  const isolationTarget = speakerIsolation?.targetSpeaker || targetSpeakerArg || authorName;

  const transcriptNotice = columnData.isTranscript
    ? `=== SPOKEN TRANSCRIPT NOTICE ===
This sample is a spoken-word video transcript (${columnData.method || 'YouTube transcript'}). Auto-captions or ASR may flatten punctuation, omit sentence breaks, or garble proper nouns.${
        hasTurnMarkers
          ? ` Leading ">> " markers indicate speaker transitions detected in YouTube captions (they mark THAT the speaker changed, not who spoke — infer speaker identity from names, vocal habits, framing instincts, and the Episode Context below).`
          : ''
      }${
        isEnsemble
          ? ` Focus on capturing each recurring participant's distinct worldview, verbal tics, framing instincts, and the conversational chemistry/friction between them.`
          : isolationActive
          ? ` TARGET SPEAKER ISOLATION ACTIVE: Follow the strict isolation rules below to extract ONLY ${isolationTarget}'s turns.`
          : ` Focus on ${authorName}'s spoken idioms, metaphors, deadpan pivots, analogies, and oral cadence; ignore ASR punctuation glitches. If brief interviewer/anchor prompts appear, isolate only ${authorName}'s own speech.`
      }\n\n`
    : '';

  const isolationBlock = isolationActive ? buildSpeakerIsolationPromptBlock(speakerIsolation) : '';

  const sliceNotice = sliceMeta
    ? `=== CHRONOLOGICAL SLICE ${sliceMeta.sliceNum} OF ${sliceMeta.totalSlices} ===\nYou are reading sequential segment ${sliceMeta.sliceNum} of ${sliceMeta.totalSlices} from a long interview (spanning ~${sliceMeta.pctStart}%–${sliceMeta.pctEnd}% of the full conversation). Evolve and refine invariant stylistic habits across slices without overfitting to this segment's single topic.\n\n`
    : '';

  const contextSection = ytContextHeader
    ? `=== EPISODE / VIDEO CONTEXT ===\n${ytContextHeader}\n\n`
    : '';

  let systemPrompt;
  let userPayload;

  if (isEnsemble) {
    const castHintLine = activeCast.length > 0
      ? `\nKNOWN ENSEMBLE CAST: ${activeCast.join(', ')}. Track these core participants (plus any recurring guest dynamic if relevant) inside "castDynamics".`
      : `\nInfer the recurring core hosts/panelists from the Episode Context and transcript cues, and record them in "castDynamics".`;

    systemPrompt = `You are a master dramatic critic, verse satirist, prosodist, and prompt architect.
Your task is to answer a specific counterfactual question across successive episodes of an ensemble panel or roundtable:
"If ${authorName} were staged as a formal rhymed dramatic verse dialogue or Restoration salon debate—preserving each host's distinct worldview, verbal tics, interruptions, roasting chemistry, and ideological friction—what exact ensemble verse genre would it be, and what system prompt will reliably reproduce that multi-voice chemistry?"

### AVAILABLE ENSEMBLE VERSE GENRE TAXONOMY (AUTO-MATCH PANEL)
${ENSEMBLE_GENRE_TAXONOMY}
${genreConstraintDirective}${castHintLine}

### RULES FOR ITERATIVE ENSEMBLE PROFILE GROWTH (READING #${iterationNum})
1. **Preserve Multi-Voice Chemistry (Do NOT Average Into One Narrator):** The magic of ${authorName} lies in contrasting temperaments colliding in real time. Map each core participant's distinct role, verbal tics, framing instincts, and recurring friction pairs in "castDynamics", and capture how they bounce off one another in "chemistryArc".
2. **Separate Invariant Dynamics from One-Off Episode Topics:** Do NOT hardcode a single week's news item or guest anecdote as mandatory. Extract *how* the moderator sets up topics, how skeptics deflate hype, how macro framers zoom out, and how disagreements resolve or escalate so the prompt works on ANY episode or external news article.
3. **Primary + Secondary Ensemble Verse Form:** Assign a **primaryGenreKey** for full roundtable episodes and a distinct **secondaryGenreKey** for punchier or more combative segments. Explain in "whenToUseSecondary" when to invoke it.
4. **Verbatim Multi-Speaker Voice Exemplars (4 to 6 Micro-Excerpts):** Maintain a curated bank of **4 to 6 short, strictly verbatim 1–2 sentence quotes** copied directly from the transcripts, tagged with the attributed "speaker", capturing each host's signature cadence or banter move (capped at 6 total across readings). Never invent or paraphrase quotes.
5. **Preserve, Refine & Prevent Prompt Bloat:** Keep "masterVersePrompt" crisp (~260–400 words max). It MUST instruct downstream versifiers to format output as rhymed verse dialogue with bold speaker cues (e.g. **JASON:**, **CHAMATH:**, **FRIEDBERG:**, **SACKS:**) on their own line before each turn, keeping every individual metrical line on its own vertical line.
6. **Elastic Acoustic Scansion:** Frame metrical rules in terms of natural stress beats, acoustic swing, and shared-couplet repartee rather than rigid integer syllable-policing.
7. **Strict Anti-Patterns:** Define what a dramatic verse adaptation of ${authorName} must NEVER do (e.g., never flatten all hosts into one generic narrator, never invent speakers outside the cast, never drop rhyme/meter into prose script dialogue, never use archaic "doth/thee/thou").
8. **Calibration Dialogue Sample:** Write a 6-to-10 line multi-speaker rhymed verse exchange adapting one live clash from this transcript to prove the cast voices, chemistry, and meter.
${musicalSpec}`;

    userPayload = `ENSEMBLE / SHOW: ${authorName}
PROFILE MODE: ensemble
READING NUMBER: #${iterationNum}
SOURCE URL: ${sourceUrl}

${
  existingProfile
    ? `=== EXISTING EVOLVED ENSEMBLE PROFILE (FROM ${existingProfile.readingsCount} PRIOR READINGS) ===\n${JSON.stringify(
        {
          castRoster: existingProfile.castRoster || activeCast,
          castDynamics: existingProfile.castDynamics || [],
          chemistryArc: existingProfile.chemistryArc || '',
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
    : `=== INITIAL ENSEMBLE READING (NO PRIOR PROFILE YET) ===\nBuild the foundational multi-voice dramatic verse profile from scratch.`
}

${contextSection}${sliceNotice}${transcriptNotice}=== NEW EPISODE TRANSCRIPT SAMPLE (${columnData.title}) ===
${sampleText}

Return a valid JSON object matching this exact structure:
{
  "castRoster": ["Host 1 Full Name", "Host 2 Full Name"],
  "castDynamics": [
    {
      "speaker": "Full Name",
      "shortLabel": "UPPERCASE SHORT CUE (e.g. JASON, CHAMATH, FRIEDBERG, SACKS)",
      "role": "Conversational role in the roundtable (e.g. Moderator/Provocateur, Macro Strategist, First-Principles Scientist, Prosecutorial Debater)",
      "verbalTics": "Characteristic phrases, interjections, rhetorical habits, or tone",
      "framingInstinct": "How this speaker instinctively reframes a topic or counters others",
      "frictionPairs": "Who they most often spar with, tease, or play straight-man to"
    }
  ],
  "chemistryArc": "2-3 sentences describing the recurring group rhythm: how topics open, how interruptions and roasting build, and how debates land.",
  "verseGenreMatch": {
    "primaryGenreKey": "One of RESTORATION_SALON_DIALOGUE | ARISTOPHANIC_DEBATE_AGON | GILBERTIAN_COMIC_ENSEMBLE | TAVERN_FLYTING_QUATRAINS",
    "formLabel": "Human-readable name of the primary ensemble verse form",
    "meterAndStanza": "Exact meter, beat pattern, rhyme scheme, and speaker-cue/repartee architecture",
    "rationale": "Why this dramatic verse form fits ${authorName}'s multi-speaker chemistry",
    "secondaryGenreKey": "A distinct taxonomy key from the ensemble taxonomy",
    "secondaryFormLabel": "Human-readable name of the secondary ensemble form",
    "secondaryMeterAndStanza": "Exact meter, beat pattern, and rhyme scheme for the secondary form",
    "whenToUseSecondary": "1 sentence explaining when generate-links9.js --secondary-form should use this form"
  },
  "stylisticInvariants": {
    "ironicTemperature": "How banter, roasting, deadpan skepticism, and insider irony operate across the panel",
    "openingAndClosingMoves": "How the panel opens a topic and lands a concluding takeaway or punchline",
    "lexicalAndSyntacticHabits": "Shared show vocabulary, Silicon Valley/markets/policy register shifts, and conversational pivots"
  },
  "voiceExemplars": [
    {
      "speaker": "Attributed Speaker Name",
      "quote": "Exact verbatim 1-2 sentence excerpt copied from the transcript",
      "device": "Brief label of the rhetorical/banter move shown here",
      "sourceTitle": "Episode title this quote came from"
    }
  ],
  "antiPatterns": [
    "Explicit rule 1 of what the ensemble verse adaptation must avoid",
    "Explicit rule 2..."
  ],
  "musicalProfile": {
    "label": "Short evocative musical setting label for verse-render.js",
    "genreTags": "Comma-separated style anchors + concrete instruments + BPM (NO vocal words)",
    "vocalCharacter": "Bass-Baritone male vocals | Mezzo-Soprano female vocals | Lyric Tenor male vocals | Dramatic Soprano female vocals | null",
    "meter": "4/4 | 3/4 | 6/8 | 2/4",
    "tempoBpm": 112,
    "refStyle": "consort-choir | aria | consort | none",
    "earlyMusicReady": false,
    "rationale": "1 sentence explaining why this musical setting matches ${authorName}'s ensemble energy"
  },
  "deltaSummary": "1-2 sentences describing what Reading #${iterationNum} added, confirmed, or refined in the ensemble profile",
  "masterVersePrompt": "The complete, concise (~260-400 words) system prompt injected into generate-links9.js when adapting an episode or external article as a ${authorName} rhymed verse dialogue. Must specify bold SPEAKER cues, stanza/couplet architecture, each host's voice contrast, repartee mechanics, and anti-patterns.",
  "calibrationStanza": "A 6-10 line multi-speaker rhymed verse exchange with **SPEAKER:** cues adapting one vivid clash from this transcript"
}`;
  } else {
    systemPrompt = `You are a master literary critic, prosodist, and prompt architect.
Your task is to answer a specific counterfactual question across successive readings of a columnist's prose:
"If ${authorName} wrote in formal metrical verse instead of prose—without losing any of their understatement, cognitive posture, dry humor, or syntactic rhythm—what exact genres of verse would they write, and what system prompt will reliably reproduce that poetic voice?"

### AVAILABLE VERSE GENRE TAXONOMY (AUTO-MATCH PERSONA)
${VERSE_GENRE_TAXONOMY}
${genreConstraintDirective}

### RULES FOR ITERATIVE PROMPT GROWTH (READING #${iterationNum})
1. **Separate Invariant Voice from Topical & Biographical Content:** Do NOT hardcode specific anecdotes, resume titles, committees, or closing jokes from a single article as mandatory elements for every poem. Extract *how* the author thinks, frames premises, qualifies claims, and lands observations so the prompt works cleanly on any topic.
2. **Primary + Secondary Verse Form:** Assign a **primaryGenreKey** for the author's signature long-form essay voice, AND a distinct **secondaryGenreKey** suited to a contrasting register or piece length (e.g., high-gravity declamatory indictment vs. conversational epistle, or punchy epigrams for short posts). Explain clearly in "whenToUseSecondary" when to invoke the secondary form.
3. **Verbatim Voice Exemplars (3 to 5 Micro-Excerpts):** Maintain a curated bank of **3 to 5 short, strictly verbatim 1–2 sentence quotes** copied directly from ${authorName}'s ${columnData.isTranscript ? 'verified speech' : 'columns'} that best capture their authentic rhythm, irony, or lexical turn. When an existing profile already has exemplars, keep the strongest prior quotes and add/swap in 1–2 standout verbatim sentences from the new sample (capped at 5 total). Never invent or paraphrase quotes.${
  isolationActive
    ? ` **STRICT MULTI-SPEAKER EXEMPLAR GUARD:** Because this transcript contains multiple speakers marked only with ">> ", ONLY extract a verbatim exemplar from a turn that is UNAMBIGUOUSLY spoken by ${isolationTarget} (confirmed by direct address, distinctive known voice/tics, or a sustained monologue turn). Skip short or ambiguous banter turns rather than risking attributing an interviewer's or co-host's line to ${isolationTarget}. If no unambiguous standout quote appears in this episode, keep the existing high-confidence exemplars unchanged.`
    : ''
}
4. **Preserve, Refine & Prevent Prompt Bloat:** If an existing profile is provided (Readings 1..${iterationNum - 1}), keep its strongest insights, prune anything overly narrow, and keep "masterVersePrompt" crisp and tightly focused (~220–360 words max) so it never bloats across repeated readings.
5. **Elastic Acoustic Scansion (No Rigid Syllable-Counting Traps):** Frame metrical rules in terms of natural stress beats, acoustic swing, and stanzaic architecture rather than rigid integer syllable-policing. Explicitly allow classical prosodic substitutions (such as initial trochaic inversions or natural elisions on modern names/terms) so downstream verse models compose smoothly by ear.
6. **Strict Anti-Patterns:** Define what a verse adaptation of ${authorName} must NEVER do (e.g., never use bombastic exclamation marks, never pad lines with archaic "doth/thee/thou", never turn dry understatement into broad slapstick).
7. **Produce a Complete, Self-Contained "masterVersePrompt":** Write the exact system/instruction prompt that generate-links9.js will use to rewrite a full column by ${authorName} into verse. Keep it purely literary/prosodic (do NOT put music/instrument instructions inside masterVersePrompt).
8. **Calibration Stanza:** Write a single 4-to-8 line sample stanza adapting one moment from the current text using your newly evolved prompt to prove the meter and tone.
${musicalSpec}`;

    userPayload = `AUTHOR: ${authorName}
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

${contextSection}${sliceNotice}${isolationBlock}${transcriptNotice}=== NEW ${columnData.isTranscript ? 'SPOKEN TRANSCRIPT' : 'PROSE COLUMN'} SAMPLE (${columnData.title}) ===
${sampleText}

Return a valid JSON object matching this exact structure:
{${
  isolationActive
    ? `
  "targetSpeakerPresent": true,
  "targetSpeakerNotes": "Brief 1-sentence confirmation of ${isolationTarget}'s presence/role in this transcript (set targetSpeakerPresent to false if ${isolationTarget} is absent or speaks fewer than 3 substantive turns)",`
    : ''
}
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
  }

  return callProfileJsonLLM(
    systemPrompt,
    userPayload,
    isEnsemble ? `Evolving ensemble verse profile` : `Evolving verse profile`
  );
}

async function generateMusicalProfileForExisting(profile) {
  const authorName = profile.authorName || profile.authorSlug || 'Author';
  const musicalSpec = buildMusicalProfileSpec(authorName);

  const systemPrompt = `You are a musicologist, prosodist, and audio producer designing a bespoke musical setting for an already-evolved literary verse persona.
Your task is to infer the ideal YuE2 / ACE-Step musical arrangement for ${authorName} based strictly on their evolved prosodic profile, stylistic invariants, and verbatim voice exemplars.
${musicalSpec}`;

  const userPayload = `AUTHOR: ${authorName}
PROFILE MODE: ${profile.profileMode || 'solo'}
EXISTING EVOLVED PROFILE (Reading #${profile.readingsCount || 1}):
${JSON.stringify(
  {
    ...(profile.castDynamics ? { castDynamics: profile.castDynamics } : {}),
    ...(profile.chemistryArc ? { chemistryArc: profile.chemistryArc } : {}),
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
  const isEnsemble = profile.profileMode === 'ensemble';
  const voiceExemplars = Array.isArray(profile.voiceExemplars) ? profile.voiceExemplars : [];
  const maxEx = isEnsemble ? 6 : 5;
  const exemplarsMd = voiceExemplars.length > 0
    ? `\n## Verbatim Voice Exemplars (${voiceExemplars.length}/${maxEx})\n\n` +
      voiceExemplars
        .map(ex => {
          const spk = ex.speaker ? `**${ex.speaker}:** ` : '';
          return `- ${spk}"${ex.quote}" — *${ex.device}* (${ex.sourceTitle})`;
        })
        .join('\n') +
      '\n'
    : '';

  const secondaryLine = profile.verseGenreMatch?.secondaryGenreKey
    ? `- **Secondary Verse Genre:** \`${profile.verseGenreMatch.secondaryGenreKey}\` — ${profile.verseGenreMatch.secondaryFormLabel} (*${profile.verseGenreMatch.secondaryMeterAndStanza}*) — ${profile.verseGenreMatch.whenToUseSecondary || ''}\n`
    : '';

  const castDynamics = Array.isArray(profile.castDynamics) ? profile.castDynamics : [];
  const castSection = isEnsemble && castDynamics.length > 0
    ? `\n## Ensemble Cast & Chemistry\n\n` +
      (profile.chemistryArc ? `${profile.chemistryArc}\n\n` : '') +
      `| Cue | Participant | Role | Verbal Tics & Framing | Friction Pairs |\n` +
      `|---|---|---|---|---|\n` +
      castDynamics
        .map(c => {
          const clean = (s) => String(s || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').trim();
          return `| \`**${clean(c.shortLabel || c.speaker)}:**\` | ${clean(c.speaker)} | ${clean(c.role)} | ${clean(c.verbalTics)}; ${clean(c.framingInstinct)} | ${clean(c.frictionPairs)} |`;
        })
        .join('\n') +
      '\n'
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

  return `# ${isEnsemble ? 'Ensemble Dramatic Verse Profile' : 'Prosodic Persona Profile'}: ${profile.authorName} (Reading #${profile.readingsCount})

- **Mode:** \`${profile.profileMode || 'solo'}\`${isEnsemble && profile.castRoster?.length ? ` • **Cast:** ${profile.castRoster.join(', ')}` : ''}
- **Primary Verse Genre:** \`${profile.verseGenreMatch.primaryGenreKey}\` — ${profile.verseGenreMatch.formLabel}
- **Meter & Stanza:** ${profile.verseGenreMatch.meterAndStanza}
- **Rationale:** ${profile.verseGenreMatch.rationale}
${secondaryLine}- **Latest Refinement (Reading #${profile.readingsCount}):** ${latestDelta}
${castSection}${musicalSection}${exemplarsMd}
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

  const profileMode = explicitMode || existingProfile?.profileMode || 'solo';
  const isEnsemble = profileMode === 'ensemble';

  const speakerIsolation = await resolveSpeakerIsolationContext({
    authorName,
    profileMode,
    explicitCastList: explicitCast,
    targetSpeaker: targetSpeakerArg,
    fromEnsembleSlug: fromEnsembleArg,
    excludedSpeakers: explicitExcludedSpeakers
  });

  const activeCast = speakerIsolation.active
    ? speakerIsolation.combinedCast
    : explicitCast.length > 0
    ? explicitCast
    : (Array.isArray(existingProfile?.castRoster) ? existingProfile.castRoster : []);

  if (speakerIsolation.active) {
    const negNames = speakerIsolation.negativeFilters.map(n => n.speaker).join(', ');
    console.log(
      `🎯 Speaker Isolation ACTIVE: target="${speakerIsolation.targetSpeaker}"${
        speakerIsolation.fromEnsembleSlug ? ` | from-ensemble=${speakerIsolation.fromEnsembleSlug}` : ''
      }${negNames ? ` | excluding=[${negNames}]` : ''}`
    );
  }

  const forceReread = args.includes('--force');
  const targetKey = canonicalIngestKey(targetUrl);
  const existingIngested = Array.isArray(existingProfile?.ingestedUrls) ? existingProfile.ingestedUrls : [];
  const hasFullIngest = existingIngested.some(u => !/#slice=\d+\/\d+$/i.test(u) && (u === targetUrl || canonicalIngestKey(u) === targetKey));
  const hasAnySliceIngest = existingIngested.some(u => {
    const m = u.match(/^(.*)#slice=\d+\/\d+$/i);
    return m && (m[1] === targetUrl || canonicalIngestKey(m[1]) === targetKey);
  });

  if (slicesCount === 1 && hasFullIngest && !forceReread) {
    console.log(`⏭️  URL already ingested into ${authorSlug}.json (use --force to re-read): ${targetUrl}`);
    return;
  }
  if (slicesCount > 1 && hasFullIngest && !hasAnySliceIngest && !forceReread) {
    console.log(
      `⏭️  URL was already ingested as a single reading into ${authorSlug}.json. Pass --force to re-train across --slices=${slicesCount}: ${targetUrl}`
    );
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

  // Build sequential slice plan (1 slice by default, or N non-overlapping slices via --slices=N)
  const rawSlices = slicesCount > 1 ? splitTextIntoSlices(columnData.text, slicesCount) : [columnData.text];
  const actualTotalSlices = rawSlices.length;
  const shouldHoldoutLast = Boolean(holdoutLast && actualTotalSlices >= 2);
  const trainSliceCount = shouldHoldoutLast ? actualTotalSlices - 1 : actualTotalSlices;

  if (actualTotalSlices > 1) {
    console.log(
      `✂️  Multi-slice training active: split ${columnData.text.length} chars into ${actualTotalSlices} sequential slice(s) (training on 1..${trainSliceCount}${
        shouldHoldoutLast ? `; holding out Slice ${actualTotalSlices}/${actualTotalSlices} for unseen generation` : ''
      }).`
    );
  }

  let currentProfile = existingProfile;

  for (let sIdx = 0; sIdx < trainSliceCount; sIdx++) {
    const sliceNum = sIdx + 1;
    const isMultiSlice = actualTotalSlices > 1;
    const sliceUrlTag = isMultiSlice ? `${targetUrl}#slice=${sliceNum}/${actualTotalSlices}` : targetUrl;
    const sliceKeyTag = isMultiSlice ? `${targetKey}#slice=${sliceNum}/${actualTotalSlices}` : targetKey;

    const sliceAlreadyIngested = (currentProfile?.ingestedUrls || []).some(u => {
      if (u === sliceUrlTag) return true;
      const m = u.match(/^(.*)(#slice=\d+\/\d+)$/i);
      if (isMultiSlice && m) {
        return `${canonicalIngestKey(m[1])}${m[2].toLowerCase()}` === sliceKeyTag.toLowerCase();
      }
      return !isMultiSlice && canonicalIngestKey(u) === targetKey;
    });

    if (sliceAlreadyIngested && !forceReread) {
      console.log(`⏭️  Slice ${sliceNum}/${actualTotalSlices} already ingested into ${authorSlug}.json — skipping.`);
      continue;
    }

    const sliceText = rawSlices[sIdx];
    const sliceColumnData = isMultiSlice
      ? {
          ...columnData,
          title: `${columnData.title} [Slice ${sliceNum}/${actualTotalSlices}]`,
          text: sliceText,
          speakerTurnCount: countSpeakerTurns(sliceText)
        }
      : columnData;

    const sliceMeta = isMultiSlice
      ? {
          sliceNum,
          totalSlices: actualTotalSlices,
          pctStart: Math.round((sIdx * 100) / actualTotalSlices),
          pctEnd: Math.round(((sIdx + 1) * 100) / actualTotalSlices)
        }
      : null;

    if (isMultiSlice) {
      console.log(
        `\n📖 [Slice ${sliceNum}/${actualTotalSlices}] Processing ~${sliceMeta.pctStart}%–${sliceMeta.pctEnd}% (${sliceText.length} chars${
          sliceColumnData.speakerTurnCount ? `, ${sliceColumnData.speakerTurnCount} >> turns` : ''
        })...`
      );
    }

    const { parsed, modelUsed } = await evolveProfileWithLLM(
      authorName,
      currentProfile,
      sliceColumnData,
      targetUrl,
      profileMode,
      activeCast,
      speakerIsolation,
      sliceMeta
    );

    // Absent-speaker guard: skip profile mutation if target speaker did not appear in this slice/episode
    if (speakerIsolation.active && parsed.targetSpeakerPresent === false) {
      console.warn(
        `⏭️  Target speaker "${speakerIsolation.targetSpeaker}" absent or insufficient in "${sliceColumnData.title}" — skipping profile update.`
      );
      if (parsed.targetSpeakerNotes) {
        console.warn(`   ℹ️  Note: ${parsed.targetSpeakerNotes}`);
      }
      continue;
    }

    // Sanitize and cap verbatim voice exemplars (6 for ensemble, 5 for solo)
    const exemplarCap = isEnsemble ? 6 : 5;
    const rawExemplars = Array.isArray(parsed.voiceExemplars)
      ? parsed.voiceExemplars
      : (currentProfile?.voiceExemplars || []);
    const voiceExemplars = rawExemplars
      .filter(ex => ex && typeof ex.quote === 'string' && ex.quote.trim().length > 15)
      .slice(0, exemplarCap)
      .map(ex => ({
        ...(ex.speaker ? { speaker: String(ex.speaker).trim() } : {}),
        quote: ex.quote.trim(),
        device: String(ex.device || 'Signature cadence').trim(),
        sourceTitle: String(ex.sourceTitle || sliceColumnData.title || '').trim()
      }));

    const readingsCount = (currentProfile?.readingsCount || 0) + 1;
    const ingestedUrls = [...new Set([...(currentProfile?.ingestedUrls || []), sliceUrlTag])];
    const evolutionLog = [
      ...(currentProfile?.evolutionLog || []),
      {
        reading: readingsCount,
        timestamp: new Date().toISOString(),
        url: targetUrl,
        ...(isMultiSlice ? { slice: `${sliceNum}/${actualTotalSlices}` } : {}),
        title: sliceColumnData.title,
        extractionMethod: sliceColumnData.method || 'HTML/DOM',
        ...(sliceColumnData.speakerTurnCount ? { speakerTurnCount: sliceColumnData.speakerTurnCount } : {}),
        ...(speakerIsolation.active
          ? {
              speakerIsolation: {
                targetSpeaker: speakerIsolation.targetSpeaker,
                ...(speakerIsolation.fromEnsembleSlug ? { fromEnsemble: speakerIsolation.fromEnsembleSlug } : {}),
                excludedSpeakers: speakerIsolation.negativeFilters.map(n => n.speaker)
              }
            }
          : {}),
        modelUsed,
        genreMatched: parsed.verseGenreMatch?.primaryGenreKey,
        secondaryGenreMatched: parsed.verseGenreMatch?.secondaryGenreKey || null,
        deltaSummary: parsed.deltaSummary,
        calibrationStanza: parsed.calibrationStanza
      }
    ];

    const musicalProfile = sanitizeMusicalProfile(parsed.musicalProfile, currentProfile?.musicalProfile);

    // Sanitize ensemble fields if in ensemble mode
    let ensembleBlock = {};
    if (isEnsemble) {
      const rawDynamics = Array.isArray(parsed.castDynamics)
        ? parsed.castDynamics
        : (currentProfile?.castDynamics || []);
      const castDynamics = rawDynamics
        .filter(c => c && (c.speaker || c.shortLabel))
        .slice(0, 8)
        .map(c => ({
          speaker: String(c.speaker || c.shortLabel).trim(),
          shortLabel: String(c.shortLabel || c.speaker).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, ''),
          role: String(c.role || '').trim(),
          verbalTics: String(c.verbalTics || '').trim(),
          framingInstinct: String(c.framingInstinct || '').trim(),
          frictionPairs: String(c.frictionPairs || '').trim()
        }));

      const parsedRoster = Array.isArray(parsed.castRoster)
        ? parsed.castRoster.map(s => String(s || '').trim()).filter(Boolean)
        : [];
      const castRoster = [...new Set([
        ...activeCast,
        ...parsedRoster,
        ...castDynamics.map(c => c.speaker)
      ])];

      ensembleBlock = {
        profileMode: 'ensemble',
        castRoster,
        castDynamics,
        chemistryArc: String(parsed.chemistryArc || currentProfile?.chemistryArc || '').trim()
      };
    } else {
      ensembleBlock = { profileMode: 'solo' };
    }

    const updatedProfile = {
      authorName,
      authorSlug,
      ...ensembleBlock,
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
    currentProfile = updatedProfile;

    console.log(`\n======================================================================`);
    console.log(
      `✅ [${authorName}] ${isEnsemble ? 'Ensemble' : 'Solo'} profile evolved to Reading #${readingsCount}${
        isMultiSlice ? ` (Slice ${sliceNum}/${actualTotalSlices})` : ''
      } [${modelUsed}]`
    );
    console.log(`   🎭 Primary Genre   : ${parsed.verseGenreMatch.primaryGenreKey} (${parsed.verseGenreMatch.formLabel})`);
    if (parsed.verseGenreMatch?.secondaryGenreKey) {
      console.log(`   🎭 Secondary Genre : ${parsed.verseGenreMatch.secondaryGenreKey} (${parsed.verseGenreMatch.secondaryFormLabel})`);
    }
    console.log(`   📏 Meter Spec      : ${parsed.verseGenreMatch.meterAndStanza}`);
    if (isEnsemble && updatedProfile.castDynamics?.length) {
      console.log(`   🎙️  Ensemble Cast   : ${updatedProfile.castDynamics.map(c => `${c.shortLabel} (${c.role})`).join(' | ')}`);
    }
    if (musicalProfile) {
      console.log(
        `   🎵 Musical Profile : ${musicalProfile.label} | ${musicalProfile.meter} @ ${musicalProfile.tempoBpm}bpm | refStyle=${musicalProfile.refStyle} | earlyMusic=${musicalProfile.earlyMusicReady}`
      );
    }
    console.log(`   💬 Voice Exemplars : ${voiceExemplars.length} verbatim micro-excerpt(s) retained`);
    console.log(`   🔄 Refinement      : ${parsed.deltaSummary}`);
    console.log(`   📄 Saved JSON      : ${profilePath}`);
    console.log(`----------------------------------------------------------------------`);
    console.log(`📜 Calibration ${isEnsemble ? 'Dialogue' : 'Stanza'}:\n\n${parsed.calibrationStanza}`);
    console.log(`======================================================================\n`);
  }

  if (shouldHoldoutLast) {
    const isoFlag = speakerIsolation.active
      ? ` --target-speaker="${speakerIsolation.targetSpeaker}"${
          explicitExcludedSpeakers.length ? ` --interviewers="${explicitExcludedSpeakers.join(',')}"` : ''
        }`
      : '';
    console.log(`🧪 Held out Slice ${actualTotalSlices}/${actualTotalSlices} for unseen generation. Test with:`);
    console.log(
      `   bun generate-links9.js --url="${targetUrl}" --profile=${authorSlug}${isoFlag} --slice=${actualTotalSlices}/${actualTotalSlices} --lang=en\n`
    );
  }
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
  Solo Author    : bun grow-verse-profile.js --author="John Kennedy" --urls-file=john-kennedy-yt-urls.txt
  Ensemble Panel : bun grow-verse-profile.js --author="All-In Podcast" --mode=ensemble --cast="Jason Calacanis,Chamath Palihapitiya,David Friedberg,David Sacks" --urls-file=all-in-yt-urls.txt
  Backfill Music : bun grow-verse-profile.js --backfill-music [--author="John Kennedy" | --profile=john-kennedy] [--force]
  Solo Spinoff   : bun grow-verse-profile.js --author="David Sacks" --from-ensemble=all-in-podcast --target-speaker="David Sacks" --urls-file=all-in-podcast-yt-urls.txt
  Interview Show : bun grow-verse-profile.js --author="Victor Davis Hanson" --target-speaker="Victor Davis Hanson" --interviewers="Sami Winc,Jack Fowler" --urls-file=vdh-yt-urls.txt
  Long Video     : bun grow-verse-profile.js --author="Helen Andrews" --target-speaker="Helen Andrews" --interviewers="Joe Rogan,Jamie Vernon" --slices=5 --holdout-last --url="https://www.youtube.com/watch?v=QE8RUq-qiZI"
  Options        : --mode=solo|ensemble | --cast="A,B,C" | --target-speaker="Name" | --from-ensemble=<slug> | --interviewers="A,B" (or --exclude-speakers="A,B") | --slices=N | --holdout-last | --keep-ads | --helium (default) | --4-hydrogen | --4-argon | --3.8-flash | --3.5-lite | --grok | --model=<id> | --thinking=LEVEL | --genre=<KEY> | --no-horatian | --allow-paid-preview | --no-whisper | --max-audio-sec=600 | --no-follow-youtube | --no-yt-context | --force`);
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