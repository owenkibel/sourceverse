import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const DEFAULT_LIMIT = 10;
const DEFAULT_MIN_DURATION = 180;  // 3 minutes (skips Shorts & brief soundbites)
const DEFAULT_MAX_DURATION = 1500; // 25 minutes (avoids 2-hour multi-guest podcasts; 0 = unlimited)
const YTDLP_TIMEOUT_MS = 60000;

// Heuristic multi-speaker / third-party commentary filter (enabled via --solo-only)
const MULTI_SPEAKER_TITLE_RE =
  /\b(?:reacts?|reaction|debate|panel|roundtable|hearing|committee\s+hearing|q\s*&\s*a|questions?\s+(?:witness|nominee|official|director|secretary|general)|grilled|grills|interview(?:ed|s)?\s+(?:by|with)|joins\s+(?:hannity|ingraham|watters|kudlow|bartiromo|baier|kilmeade|fox|cnn|msnbc|cnbc)|podcast|full\s+episode|livestream|live\s+stream|compilation)\b/i;

const UNAVAILABLE_TITLE_RE =
  /^\[(?:private|deleted|unavailable)\s+video\]$/i;

const slugify = (t) =>
  (t || 'author')
    .toString()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/^-+|-+$/g, '');

// --- CLI Argument Parser ---
const rawArgs = process.argv.slice(2);

let limit = DEFAULT_LIMIT;
let scanCount = null;
let minDuration = DEFAULT_MIN_DURATION;
let maxDuration = DEFAULT_MAX_DURATION;
let explicitAuthorName = null;
let customOutFile = null;
let searchQuery = null;
let sortMode = 'relevance'; // relevance | date (for --search mode)
let channelTab = 'videos';  // videos | streams | shorts
let overwriteFile = false;
let soloOnly = false;
let commentExcluded = false;
let requireSubs = false;
let useCookies = false;
let verbose = false;
const includeTitleTerms = [];
const excludeTitleTerms = [];
const includeChannels = [];
const excludeChannels = [];
const positional = [];

function parseCsvArg(arg) {
  return arg
    .split('=')
    .slice(1)
    .join('=')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === '--help' || arg === '-h') {
    printUsage();
    process.exit(0);
  } else if (arg.startsWith('--limit=')) {
    limit = Math.max(1, parseInt(arg.split('=')[1], 10) || DEFAULT_LIMIT);
  } else if (arg.startsWith('--scan=')) {
    scanCount = Math.max(1, parseInt(arg.split('=')[1], 10) || 40);
  } else if (arg.startsWith('--min-duration=')) {
    const val = parseInt(arg.split('=')[1], 10);
    minDuration = isNaN(val) ? DEFAULT_MIN_DURATION : Math.max(0, val);
  } else if (arg.startsWith('--max-duration=')) {
    const val = parseInt(arg.split('=')[1], 10);
    maxDuration = isNaN(val) ? DEFAULT_MAX_DURATION : Math.max(0, val);
  } else if (arg.startsWith('--author=')) {
    explicitAuthorName = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--out=')) {
    customOutFile = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--search=')) {
    searchQuery = arg.split('=').slice(1).join('=').trim();
  } else if (arg.startsWith('--sort=')) {
    sortMode = arg.split('=')[1].trim().toLowerCase();
  } else if (arg.startsWith('--tab=')) {
    channelTab = arg.split('=')[1].trim().toLowerCase() || 'videos';
  } else if (arg.startsWith('--include-title=')) {
    includeTitleTerms.push(...parseCsvArg(arg));
  } else if (arg.startsWith('--exclude-title=')) {
    excludeTitleTerms.push(...parseCsvArg(arg));
  } else if (arg.startsWith('--channel=')) {
    includeChannels.push(...parseCsvArg(arg));
  } else if (arg.startsWith('--exclude-channel=')) {
    excludeChannels.push(...parseCsvArg(arg));
  } else if (arg === '--solo-only' || arg === '--solo') {
    soloOnly = true;
  } else if (arg === '--comment-excluded') {
    commentExcluded = true;
  } else if (arg === '--require-subs') {
    requireSubs = true;
  } else if (arg === '--cookies') {
    useCookies = true;
  } else if (arg === '--overwrite' || arg === '--replace') {
    overwriteFile = true;
  } else if (arg === '--verbose' || arg === '-v') {
    verbose = true;
  } else if (!arg.startsWith('-')) {
    positional.push(arg);
  }
}

function printUsage() {
  console.log(`Usage:
  Channel  : bun fetch-youtube-urls.js @SenatorJohnKennedy --author="John Kennedy" --solo-only --overwrite
  Playlist : bun fetch-youtube-urls.js "https://www.youtube.com/playlist?list=PL..." --author="John Kennedy" --overwrite
  Search   : bun fetch-youtube-urls.js --search="Thomas Sowell lecture" --author="Thomas Sowell" --channel="Hoover" --overwrite

Options:
  --author="Name"         Author display name & output slug (default: inferred from channel/query)
  --search="Query"        Discover videos via YouTube search (ytsearch / ytsearchdate)
  --sort=relevance|date   Search sort order when using --search (default: relevance)
  --tab=videos|streams    Channel tab to scan for bare channel handles/URLs (default: videos)
  --limit=N               Max active qualifying video URLs to collect (default: ${DEFAULT_LIMIT})
  --scan=N                Max raw entries to request from yt-dlp before filtering (default: max(limit*4, 40))
  --min-duration=SEC      Minimum video length in seconds (default: ${DEFAULT_MIN_DURATION}; 0 = no min)
  --max-duration=SEC      Maximum video length in seconds (default: ${DEFAULT_MAX_DURATION}; 0 = unlimited)
  --solo-only             Filter out likely multi-speaker hearings, debates, panels, Q&As, and TV interviews
  --comment-excluded      Keep --solo-only / --exclude-title matches pre-commented ('# https://...') in output
  --include-title=a,b     Only keep videos whose title contains at least one of these terms
  --exclude-title=a,b     Skip videos whose title contains any of these terms
  --channel=a,b           Only keep videos whose channel/uploader matches one of these substrings
  --exclude-channel=a,b   Skip videos from channels matching any of these substrings
  --require-subs          Probe each qualifying video to confirm English captions/auto-captions exist
  --cookies               Pass Chrome Unstable cookies to yt-dlp
  --verbose, -v           Log every skipped video with its exact skip reason
  --out=FILE              Custom output file (default: <author-slug>-yt-urls.txt)
  --overwrite             Replace the output file instead of appending`);
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

function formatViews(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M views`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K views`;
  return `${num} views`;
}

function formatUploadDate(rawDate, timestamp) {
  if (typeof rawDate === 'string' && /^\d{8}$/.test(rawDate)) {
    return `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
  }
  if (Number.isFinite(Number(timestamp)) && Number(timestamp) > 0) {
    const d = new Date(Number(timestamp) * 1000);
    if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  return 'approx-date';
}

function resolveTarget(input, query, maxScan) {
  if (query) {
    const prefix = sortMode === 'date' ? 'ytsearchdate' : 'ytsearch';
    return {
      mode: 'search',
      ytdlpTarget: `${prefix}${maxScan}:${query}`,
      sourceLabel: `YouTube ${sortMode === 'date' ? 'date-sorted ' : ''}search ("${query}")`,
      inferredName: query
    };
  }

  const clean = String(input || '').trim();
  if (!clean) return null;

  // Bare @handle (e.g. @SenatorJohnKennedy)
  if (/^@[A-Za-z0-9._-]{2,}$/.test(clean)) {
    return {
      mode: 'channel',
      ytdlpTarget: `https://www.youtube.com/${clean}/${channelTab}`,
      sourceLabel: `https://www.youtube.com/${clean}/${channelTab}`,
      inferredName: clean.replace(/^@/, '')
    };
  }

  // Bare playlist ID (PL..., UU..., OL...)
  if (/^(?:PL|UU|OL|LL)[A-Za-z0-9_-]{10,}$/.test(clean)) {
    const url = `https://www.youtube.com/playlist?list=${clean}`;
    return {
      mode: 'playlist',
      ytdlpTarget: url,
      sourceLabel: url,
      inferredName: 'youtube-playlist'
    };
  }

  // Full URL (channel, playlist, or handle URL)
  let normalized = clean;
  if (!/^https?:\/\//i.test(normalized) && /youtube\.com|youtu\.be/i.test(normalized)) {
    normalized = `https://${normalized}`;
  }

  if (/^https?:\/\//i.test(normalized)) {
    const parsed = new URL(normalized);
    if (parsed.pathname === '/playlist' || parsed.searchParams.has('list')) {
      return {
        mode: 'playlist',
        ytdlpTarget: parsed.toString(),
        sourceLabel: parsed.toString(),
        inferredName: 'youtube-playlist'
      };
    }

    // Channel URL: append /videos (or --tab) if pointing to channel root
    const hasExplicitTab = /\/(?:videos|streams|shorts|playlists|live)\/?$/i.test(parsed.pathname);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const targetUrl = hasExplicitTab
      ? `${parsed.origin}${cleanPath}`
      : `${parsed.origin}${cleanPath}/${channelTab}`;

    const handleMatch = cleanPath.match(/\/(@[^/]+|c\/[^/]+|user\/[^/]+|channel\/[^/]+)/i);
    const inferred = handleMatch
      ? handleMatch[1].replace(/^(?:@|c\/|user\/|channel\/)/i, '')
      : 'youtube-channel';

    return {
      mode: 'channel',
      ytdlpTarget: targetUrl,
      sourceLabel: targetUrl,
      inferredName: inferred
    };
  }

  // Fallback: treat bare channel name as @handle
  return {
    mode: 'channel',
    ytdlpTarget: `https://www.youtube.com/@${clean}/${channelTab}`,
    sourceLabel: `https://www.youtube.com/@${clean}/${channelTab}`,
    inferredName: clean
  };
}

function buildCookieArgs() {
  if (!useCookies) return [];
  return [
    '--cookies-from-browser',
    `chrome:${path.join(os.homedir(), '.config/google-chrome-unstable')}`
  ];
}

async function discoverViaYtDlp(targetInfo, maxScan) {
  const ytdlpArgs = [
    '--flat-playlist',
    '--dump-json',
    '--ignore-errors',
    '--no-warnings',
    '--extractor-args',
    'youtubetab:approximate_date',
    ...buildCookieArgs()
  ];

  if (targetInfo.mode !== 'search') {
    ytdlpArgs.push('--playlist-end', String(maxScan));
  }
  ytdlpArgs.push(targetInfo.ytdlpTarget);

  let stdout = '';
  let stderr = '';
  try {
    const res = await execFileAsync('yt-dlp', ytdlpArgs, {
      timeout: YTDLP_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024
    });
    stdout = res.stdout || '';
    stderr = res.stderr || '';
  } catch (err) {
    // yt-dlp may exit non-zero on a single unavailable entry while still dumping valid JSON lines
    stdout = err.stdout || '';
    stderr = err.stderr || err.message || '';
    if (!stdout.trim()) {
      throw new Error(`yt-dlp failed: ${stderr.trim().split('\n').pop()}`);
    }
  }

  if (verbose && stderr.trim()) {
    console.log(`   ℹ️  yt-dlp notes: ${stderr.trim().split('\n').slice(0, 3).join(' | ')}`);
  }

  const entries = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && obj.id) entries.push(obj);
    } catch (_) {}
  }
  return entries;
}

async function videoHasEnglishCaptions(videoId) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  try {
    const { stdout } = await execFileAsync(
      'yt-dlp',
      [
        '--dump-single-json',
        '--skip-download',
        '--no-playlist',
        '--no-warnings',
        ...buildCookieArgs(),
        url
      ],
      { timeout: 25000, maxBuffer: 16 * 1024 * 1024 }
    );
    const info = JSON.parse(stdout);
    const hasEn = (map) =>
      Boolean(map && Object.keys(map).some((k) => /^en(?:[-_]|$)/i.test(k)));
    return hasEn(info.subtitles) || hasEn(info.automatic_captions);
  } catch (_) {
    return false;
  }
}

function evaluateEntry(entry) {
  const id = String(entry.id || '').trim();
  const title = String(entry.title || '').replace(/\s+/g, ' ').trim();
  const rawUrl = String(entry.url || entry.webpage_url || '');
  const duration = Number(entry.duration);
  const channel = String(entry.channel || entry.uploader || entry.playlist_uploader || '').trim();
  const channelId = String(entry.channel_id || entry.uploader_id || '').trim();
  const liveStatus = String(entry.live_status || '').toLowerCase();

  if (!id || !title || UNAVAILABLE_TITLE_RE.test(title)) {
    return { status: 'skip', reason: 'unavailable' };
  }
  if (rawUrl.includes('/shorts/') && channelTab !== 'shorts') {
    return { status: 'skip', reason: 'short-url' };
  }
  if (liveStatus === 'is_live' || liveStatus === 'is_upcoming') {
    return { status: 'skip', reason: `live(${liveStatus})` };
  }

  if (minDuration > 0 && (!Number.isFinite(duration) || duration < minDuration)) {
    return {
      status: 'skip',
      reason: `short(${Number.isFinite(duration) ? formatDuration(duration) : 'unknown'})`
    };
  }
  if (maxDuration > 0 && Number.isFinite(duration) && duration > maxDuration) {
    return { status: 'skip', reason: `too-long(${formatDuration(duration)})` };
  }

  const channelHaystack = `${channel} ${channelId}`.toLowerCase();
  if (includeChannels.length > 0 && !includeChannels.some((c) => channelHaystack.includes(c))) {
    return { status: 'skip', reason: `channel-mismatch(${channel || 'unknown'})` };
  }
  if (excludeChannels.length > 0 && excludeChannels.some((c) => channelHaystack.includes(c))) {
    return { status: 'skip', reason: `excluded-channel(${channel || 'unknown'})` };
  }

  const titleLower = title.toLowerCase();
  if (includeTitleTerms.length > 0 && !includeTitleTerms.some((t) => titleLower.includes(t))) {
    return { status: 'skip', reason: 'include-title-mismatch' };
  }

  const matchedExplicitExclude = excludeTitleTerms.find((t) => titleLower.includes(t));
  if (matchedExplicitExclude) {
    return {
      status: commentExcluded ? 'comment' : 'skip',
      reason: `exclude-title(${matchedExplicitExclude})`
    };
  }

  if (soloOnly && MULTI_SPEAKER_TITLE_RE.test(title)) {
    return {
      status: commentExcluded ? 'comment' : 'skip',
      reason: 'multi-speaker-title'
    };
  }

  return { status: 'keep', reason: '' };
}

async function main() {
  const targetInput = positional.join(' ').trim();
  const effectiveScan = scanCount || Math.max(limit * 4, 40);
  const targetInfo = resolveTarget(targetInput, searchQuery, effectiveScan);

  if (!targetInfo) {
    printUsage();
    process.exit(1);
  }

  const filterSummary = [
    `min: ${minDuration}s`,
    maxDuration > 0 ? `max: ${maxDuration}s` : 'max: none',
    `scan: ${effectiveScan}`,
    soloOnly ? 'solo-only' : null,
    requireSubs ? 'require-subs' : null
  ]
    .filter(Boolean)
    .join(', ');

  console.log(`\n📡 Scanning ${targetInfo.sourceLabel} (${filterSummary})...`);
  if (includeTitleTerms.length > 0) console.log(`   🎯 Title include  : ${includeTitleTerms.join(', ')}`);
  if (excludeTitleTerms.length > 0) console.log(`   🚫 Title exclude  : ${excludeTitleTerms.join(', ')}`);
  if (includeChannels.length > 0) console.log(`   📺 Channel filter : ${includeChannels.join(', ')}`);

  const rawEntries = await discoverViaYtDlp(targetInfo, effectiveScan);
  if (rawEntries.length === 0) {
    console.log(`⚠️  No videos returned by yt-dlp for ${targetInfo.sourceLabel}.`);
    process.exit(0);
  }

  console.log(`   🔍 Evaluating ${rawEntries.length} candidate video(s)...`);

  const collected = [];
  const seenIds = new Set();
  const skipStats = {};
  let activeCount = 0;

  const bumpSkip = (reason, title, id) => {
    const key = reason.replace(/\(.*\)$/, '');
    skipStats[key] = (skipStats[key] || 0) + 1;
    if (verbose) {
      console.log(`   [skip] ${reason} | ${title} | https://www.youtube.com/watch?v=${id}`);
    }
  };

  for (const entry of rawEntries) {
    if (activeCount >= limit) break;
    const id = String(entry.id || '').trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const title = String(entry.title || '').replace(/\s+/g, ' ').trim();
    const verdict = evaluateEntry(entry);

    if (verdict.status === 'skip') {
      bumpSkip(verdict.reason, title, id);
      continue;
    }

    if (verdict.status === 'keep' && requireSubs) {
      const hasSubs = await videoHasEnglishCaptions(id);
      if (!hasSubs) {
        bumpSkip('no-en-subs', title, id);
        continue;
      }
    }

    const commentedOut = verdict.status === 'comment';
    const channelName = String(entry.channel || entry.uploader || entry.playlist_uploader || '').trim();
    const durationSec = Number(entry.duration) || 0;
    const durationStr = entry.duration_string || (durationSec ? formatDuration(durationSec) : '?:??');
    const approxDate = formatUploadDate(entry.upload_date, entry.timestamp);
    const viewsStr = formatViews(entry.view_count);

    collected.push({
      id,
      url: `https://www.youtube.com/watch?v=${id}`,
      title,
      date: approxDate,
      durationStr,
      durationSec,
      viewsStr,
      channelName,
      commentedOut,
      commentReason: verdict.reason
    });

    if (commentedOut) {
      if (verbose) {
        console.log(`   [comment] ${verdict.reason} | ${title} (${durationStr})`);
      }
    } else {
      activeCount++;
    }
  }

  const skipSummary = Object.entries(skipStats)
    .map(([k, v]) => `${v} ${k}`)
    .join(', ');
  if (skipSummary) {
    console.log(`   ℹ️  Skipped: ${skipSummary}`);
  }

  if (collected.length === 0) {
    console.log(
      `⚠️  No videos matched criteria. Try adjusting --min-duration, --max-duration, --scan, or dropping --solo-only.`
    );
    process.exit(0);
  }

  const inferredChannelName =
    targetInfo.mode === 'channel'
      ? collected.find((c) => c.channelName)?.channelName || targetInfo.inferredName
      : targetInfo.inferredName;
  const resolvedAuthor = explicitAuthorName || inferredChannelName || 'YouTube Speaker';
  const fileSlug = slugify(resolvedAuthor);
  const outputFilePath = path.resolve(
    process.cwd(),
    customOutFile || `${fileSlug}-yt-urls.txt`
  );

  let existingContent = '';
  const existingVideoIds = new Set();
  if (!overwriteFile) {
    try {
      existingContent = await fs.readFile(outputFilePath, 'utf8');
      for (const line of existingContent.split('\n')) {
        const clean = line.trim().replace(/^#\s*/, '');
        const m = clean.match(/(?:v=|youtu\.be\/)([A-Za-z0-9_-]{11})/);
        if (m) existingVideoIds.add(m[1]);
      }
    } catch (_) {}
  }

  const newVideos = collected.filter((v) => !existingVideoIds.has(v.id));
  if (newVideos.length === 0) {
    console.log(
      `ℹ️  Found ${collected.length} qualifying video(s), but all are already in ${path.basename(outputFilePath)} (use --overwrite to replace).`
    );
    process.exit(0);
  }

  const linesToWrite = [];
  if (!existingContent || overwriteFile) {
    linesToWrite.push(
      `# YouTube Transcript Training URLs for ${resolvedAuthor} (${new Date().toISOString().slice(0, 10)})`,
      `# Source: ${targetInfo.sourceLabel} (${filterSummary})`,
      `# Delete or '#' comment out any interviews/hearings plus 1 held-out speech before running grow-verse-profile.js`,
      ``
    );
  } else {
    linesToWrite.push(``, `# Appended YouTube slice (${new Date().toISOString().slice(0, 10)})`);
  }

  const newActiveCount = newVideos.filter((v) => !v.commentedOut).length;
  const newCommentedCount = newVideos.filter((v) => v.commentedOut).length;

  console.log(
    `\n🔎 Retrieved ${newActiveCount} active${
      newCommentedCount > 0 ? ` (+ ${newCommentedCount} pre-commented)` : ''
    } YouTube video(s) for ${resolvedAuthor}:\n`
  );

  newVideos.forEach((v, idx) => {
    const metaParts = [
      v.durationStr,
      v.viewsStr,
      v.channelName || null,
      v.commentedOut ? `commented:${v.commentReason}` : null
    ]
      .filter(Boolean)
      .join(', ');
    const prefix = v.commentedOut ? '# ' : '';
    console.log(`  ${idx + 1}. [${v.date}] ${v.title} (${metaParts})\n     ${prefix}${v.url}`);
    linesToWrite.push(`# [${v.date}] ${v.title} (${metaParts})`);
    linesToWrite.push(`${prefix}${v.url}`);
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
    } YouTube URL(s) to: ${outputFilePath}`
  );
  console.log(`👉 Train profile with:`);
  console.log(
    `   bun grow-verse-profile.js --author="${resolvedAuthor}" --urls-file=${path.basename(outputFilePath)} --no-horatian`
  );
  console.log(`======================================================================\n`);
}

main().catch((err) => {
  console.error('Fatal error in fetch-youtube-urls:', err.message);
  process.exit(1);
});