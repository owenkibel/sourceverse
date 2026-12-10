import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { execFile, spawnSync } from 'child_process';
import { promisify } from 'util';
import {
  DEFAULT_GEMINI_MODEL,
  resolveModelFromArgs,
  callGeminiText
} from './model-registry.js';

const execFileAsync = promisify(execFile);

const COMFY_URL = "http://127.0.0.1:8188";

// Public Sourceverse blog directories
const POSTS_DIR = path.join(process.cwd(), 'posts');
const IMAGES_DIR = path.join(process.cwd(), 'images');
const ASTRO_PUBLIC_IMAGES = path.join(process.cwd(), 'site/public/images');
const PROFILES_DIR = path.join(process.cwd(), 'author-profiles');
const DEFAULT_REF_POOL_DIR = path.join(process.cwd(), 'ref_audio_pool');
const VOICE_STATE_FILE = path.join(process.cwd(), '.voice_state.json');

// Krea-2 Turbo default model filenames (from run_krea.js)
const DEFAULT_KREA_UNET = "krea2_turbo_fp8_scaled.safetensors";
const DEFAULT_KREA_CLIP = "qwen3vl_4b_fp8_scaled.safetensors";
const DEFAULT_KREA_VAE  = "qwen_image_vae.safetensors";

// --- Musical Constants & 9-Genre Taxonomy Defaults (Shared with ballad_pipeline.js) ---

const RAW_ACE_STYLES = [
  "Acid House", "Acid Techno", "Alternative / Indie", "Alternative Rock", "Ambient",
  "Americana", "Bluegrass", "Blues", "Bossa Nova", "Celtic Folk", "Chamber",
  "Chillwave", "Classical", "Coldwave", "Country", "Dark Ambient", "Darksynth",
  "Darkwave", "Disco", "Downtempo", "Dream Pop", "Electro", "Electro-Jazz",
  "Electro-Swing", "Electronic", "Electropop", "Experimental", "Fado",
  "Flamenco / Bulerias", "Folk", "French House", "Funk", "Gothic", "Hard Rock",
  "Heavy Metal", "Hip Hop / Rap", "House", "IDM", "Indie Folk", "Industrial",
  "Instrumental", "Irish Folk", "Italo Disco", "Jazz", "Lo-Fi Hip Hop",
  "Math Rock", "Melodic Techno", "Metal", "Minimal Techno", "New Age", "New Wave",
  "Organic House", "Pop", "Pop Rock", "Post-Punk", "Post-Rock",
  "Progressive Electronic", "Progressive House", "Progressive Rock", "Psychedelia",
  "Punk Rock", "R&B", "Reggae", "Rock", "Rockabilly", "Shoegaze", "Ska",
  "Soft Rock", "Soul", "Surf Music", "Synthpop", "Synthwave", "Tango",
  "Tech House", "Techno", "Trance", "Trip Hop", "World Music"
];

const VOICE_CYCLE = [
  "Bass-Baritone male vocals",
  "Mezzo-Soprano female vocals",
  "Lyric Tenor male vocals",
  "Dramatic Soprano female vocals"
];

const EARLY_MUSIC_REF_RE = /(tpgettys|bwv|hwv|twv|\brv\d|bach|handel|vivaldi|telemann|baroque|renaissance|early|lute|choir|aria|cantata|harpsichord|madrigal|consort|gamba|recorder|dowland|purcell|byrd|gibbons|coprario|hilton|ravenscroft|hingeston|oswald|playford|ferrabosco|loeillet)/i;
const ELECTRONIC_TAG_RE = /(synth|techno|house|electro|industrial|dubstep|trap|trance|edm|cyber|rave|phonk|glitch|ambient techno|darkwave|vapor|drum and bass|dnb|acid|breakcore|gabber|trip hop)/i;

const REF_STYLE_PATTERNS = {
  'consort-choir': /(consort[_-]?choir|choir|kbh|vocal|madrigal|motet|chorale|cantata|consort)/i,
  'aria': /(aria|solo|lute|ayre|harpsichord|sonata|dowland|handel|hwv|bwv|suite)/i,
  'consort': /(consort|fantasia|fancy|gamba|recorder|pavan|pavane|galliard|coprario|hilton|gibbons|byrd|hingeston|purcell|ferrabosco)/i
};

const TRIPLE_METER_RE = /(6[_-]?8|3[_-]?4|3[_-]?8|triple|jig|gigue|galliard|gaillard|courante|coranto|saraband|minuet|menuet|branle|siciliana|saltarello|canary|hornpipe|reel|scots|oswald|waltz)/i;
const DUPLE_METER_RE = /(4[_-]?4|2[_-]?4|duple|pavan|pavane|allemande|alman|fantasia|fancy|in[_-]?nomine|prelude|fugue|march|bourree|gavotte|ayre|air|chorale|sonata|madrigal)/i;

const FAST_MOVEMENT_RE = /(allegro|presto|vivace|gigue|jig|galliard|gaillard|courante|coranto|hornpipe|reel|bourree|gavotte|canary|saltarello)/i;
const MODERATE_MOVEMENT_RE = /(moderato|andante|allemande|alman|minuet|menuet|air|ayre|fantasia|fancy|sonata|madrigal)/i;
const SLOW_MOVEMENT_RE = /(adagio|largo|lento|pavan|pavane|saraband|lachrimae|lament|chorale|in[_-]?nomine)/i;

// Static fallback musical defaults keyed by the 9-genre taxonomy
// (overridden automatically when author-profiles/<slug>.json includes a `musicalProfile` object)
const GENRE_MUSIC_DEFAULTS = {
  HORATIAN_EPISTOLARY_COUPLETS: {
    label: "Baroque Harpsichord & Lute",
    genreTags: "Celtic Folk, Folk, Baroque lute ballad, harpsichord continuo, Renaissance lute, viola da gamba, 102 bpm, courtly wit",
    meter: "4/4",
    tempoBpm: 102,
    refStyle: "aria",
    earlyMusicReady: true
  },
  SWIFTIAN_HUDIBRASTIC_OCTOSYLLABICS: {
    label: "Americana Acoustic Satire",
    genreTags: "Americana, Folk, Bluegrass, brisk acoustic guitar, fiddle, upright bass, 114 bpm, witty comic storytelling",
    meter: "4/4",
    tempoBpm: 114,
    refStyle: "consort",
    earlyMusicReady: false
  },
  BYRONIC_OTTAVA_RIMA: {
    label: "Theatrical Narrative Ballad",
    genreTags: "Celtic Folk, Folk, Baroque folk ballad, acoustic guitar, harpsichord, cello, 106 bpm, sardonic storytelling",
    meter: "3/4",
    tempoBpm: 106,
    refStyle: "aria",
    earlyMusicReady: true
  },
  AUDENESQUE_SOCIETY_QUATRAINS: {
    label: "Chamber Folk Cabaret",
    genreTags: "Folk, Chamber, Indie Folk, dry acoustic guitar, harpsichord, upright bass, cello, 108 bpm, detached modern irony",
    meter: "4/4",
    tempoBpm: 108,
    refStyle: "aria",
    earlyMusicReady: true
  },
  KIPLINGESQUE_COPYBOOK_BALLAD: {
    label: "Driving Folk March",
    genreTags: "Celtic Folk, Folk, driving acoustic rhythm, bodhran, fiddle, bassoon, recorder consort, 112 bpm, resolute march ballad",
    meter: "4/4",
    tempoBpm: 112,
    refStyle: "consort-choir",
    earlyMusicReady: true
  },
  CHESTERTONIAN_PARADOX_CHANT: {
    label: "Celtic Tavern 6/8 Jig",
    genreTags: "Celtic Folk, Irish Folk, Folk, lively fiddle, acoustic guitar, bodhran, pennywhistle, 118 bpm, spirited tavern ballad",
    meter: "6/8",
    tempoBpm: 118,
    refStyle: "consort-choir",
    earlyMusicReady: true
  },
  JUVENALIAN_DECLAMATORY_SATIRE: {
    label: "Baroque Consort Choir",
    genreTags: "Celtic Folk, Folk, Baroque chamber consort, viola da gamba, harpsichord continuo, solemn strings, 92 bpm, declamatory gravity",
    meter: "4/4",
    tempoBpm: 92,
    refStyle: "consort-choir",
    earlyMusicReady: true
  },
  MARTIAL_PARKER_EPIGRAMS: {
    label: "Electro-Swing Cabaret",
    genreTags: "Electro-Swing, Electro-Jazz, Jazz, theatrical harpsichord, upright bass, punchy brass, 120 bpm, razor-sharp cabaret wit",
    meter: "4/4",
    tempoBpm: 120,
    refStyle: "none",
    earlyMusicReady: false
  },
  DRY_COMMON_MEASURE_BALLAD: {
    label: "Traditional Folk Parable",
    genreTags: "Folk, Celtic Folk, Americana, warm acoustic guitar, Renaissance lute, viola da gamba, 100 bpm, deadpan narrative ballad",
    meter: "4/4",
    tempoBpm: 100,
    refStyle: "consort",
    earlyMusicReady: true
  }
};

const DEFAULT_MUSIC_HINT = {
  label: "Baroque Acoustic Ballad",
  genreTags: "Celtic Folk, Folk, Baroque folk ballad, Renaissance lute, acoustic guitar, warm chamber strings, 108 bpm",
  meter: "4/4",
  tempoBpm: 108,
  refStyle: "consort",
  earlyMusicReady: true
};

// --- CLI Argument Parser ---

function printUsage() {
  console.log(`Usage:
  bun verse-render.js [options]

Image Options:
  --lens | --krea (or --krea2)   ComfyUI image engine (default: lens)
  --no-image                     Skip image rendering (useful when adding TTS/music to existing posts)
  --images=N                     Number of scene prompts to render per post (default: 3)
  --unet=<file>                  Override Krea-2 UNET filename
  --lora=<file>                  Attach Krea-2 LoRA (--lora-strength=0.6)

Audio & Musical Options:
  --tts                          Synthesize full-poem Kokoro TTS recitation (.opus)
  --yue2 (or --yue)              Synthesize sung musical realization via run_yue.js (YuE2 3B)
  --acestep                      Synthesize sung musical realization via run_acestep.js (ACE-Step 1.5)
  --audio                        Convenience alias enabling both --tts and --yue2
  --append-song                  Append an alternate non-cover track alongside an existing song
  --duration=N                   Song length in seconds (default: 128 cover / 165 text-to-music)
  --ref-audio[=<file|dir>]       Condition song on a file or scored track from ref_audio_pool/
  --force-ref                    Force ref-audio even if genre/profile specifies refStyle: "none"
  --early-music                  Force Early Music Celtic Folk/Folk conditioning
  --yue-cfg=N | --cfg=N          Override YuE2GenerateMusic.cfg_scale
  --ref-pocket | --raw-audio     Temp conditioning EQ pocket / bypass output de-harshing EQ
  --no-promote-vocals            Disable YuE2 2-pass SheetSage2 vocal promotion
  --intro-systems=N              Instrumental intro systems before vocals (default: 1)
  --no-mid-break                 Disable mid-song instrumental breather
  --cot=MODE                     Override YuE2 mode/cot
  --kokoro-cover [--speech-first] Opt-in ducked Kokoro stanza interleaving for YuE2 Cover mode
  --tags="..."                   Explicitly override musical style tags
  --voice="..."                  Explicitly override vocal timbre (otherwise cycles VOICE_CYCLE)
  --llm-lyrics                   Distill long poems into a singable Chorus/Verse cut via Gemini
  --full-lyrics                  Disable duration-based stanza budgeting in classical lyric mode

Selection & Control:
  --file=<filename.md>           Restrict rendering to one post under posts/
  --profile=<slug>               Restrict rendering to posts matching verse-<slug>*
  --limit=N | --latest N         Max posts to process in one run
  --model=<id> | --4-argon ...   Override Gemini model for fallback prompts / --llm-lyrics
  --force                        Re-render already-rendered assets (respects --no-image)`);
}

function parseCliArgs() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  const resolvedPromptModel = resolveModelFromArgs(args, DEFAULT_GEMINI_MODEL);
  const promptModel = resolvedPromptModel.provider === 'gemini'
    ? resolvedPromptModel.id
    : DEFAULT_GEMINI_MODEL;

  const useAudioBundle = args.includes('--audio');
  const wantYue = args.includes('--yue2') || args.includes('--yue') || (useAudioBundle && !args.includes('--acestep'));
  const wantAceStep = args.includes('--acestep');
  const wantTts = args.includes('--tts') || useAudioBundle;
  const appendSong = args.includes('--append-song');
  const wantSong = wantYue || wantAceStep || appendSong;

  const rawRefArg = args.find(a => /^--?ref-audio(=|$)/i.test(a));
  const refAudioSetting = rawRefArg
    ? (rawRefArg.includes('=') ? rawRefArg.split('=').slice(1).join('=').trim() : 'pool')
    : null;

  const durArg = args.find(a => a.startsWith('--duration='));
  const explicitDuration = durArg ? parseInt(durArg.split('=')[1], 10) || null : null;

  const introSysArg = args.find(a => a.startsWith('--intro-systems='));
  const introSystemsOverride = introSysArg ? introSysArg.split('=')[1].trim() : null;

  const cotArg = args.find(a => a.startsWith('--cot='));
  const cotOverride = cotArg ? cotArg.split('=')[1].trim() : null;

  let yueCfgOverride = null;
  const yueCfgArg = args.find(a => /^--(yue-cfg|cfg)=/i.test(a));
  if (yueCfgArg) {
    const parsedCfg = parseFloat(yueCfgArg.split('=')[1]);
    if (!Number.isNaN(parsedCfg)) yueCfgOverride = parsedCfg;
  }

  const config = {
    engine: args.includes('--krea') || args.includes('--krea2') ? 'krea' : 'lens',
    skipImage: args.includes('--no-image'),
    promptModel,
    unet: DEFAULT_KREA_UNET,
    lora: null,
    loraStrength: 0.6,
    limit: Infinity,
    targetFile: null,
    profileFilter: null,
    countPerPost: 3,
    force: args.includes('--force'),

    // Audio & music switches
    wantTts,
    wantSong,
    useYue: wantYue || (appendSong && !wantAceStep),
    appendSong,
    explicitDuration,
    refAudioSetting,
    forceRef: args.includes('--force-ref'),
    useEarlyMusic: args.includes('--early-music'),
    useRefPocket: args.includes('--ref-pocket'),
    useRawAudio: args.includes('--raw-audio'),
    noPromoteVocals: args.includes('--no-promote-vocals'),
    noMidBreak: args.includes('--no-mid-break'),
    introSystemsOverride,
    cotOverride,
    yueCfgOverride,
    useKokoroCover: args.includes('--kokoro-cover'),
    speechFirst: args.includes('--speech-first'),
    llmLyrics: args.includes('--llm-lyrics'),
    fullLyrics: args.includes('--full-lyrics'),
    explicitTags: null,
    explicitVoice: null
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--krea' || arg === '--krea2') config.engine = 'krea';
    else if (arg === '--lens') config.engine = 'lens';
    else if (arg === '--unet' && args[i + 1]) config.unet = args[++i];
    else if (arg.startsWith('--unet=')) config.unet = arg.split('=').slice(1).join('=');
    else if (arg === '--lora' && args[i + 1]) config.lora = args[++i];
    else if (arg.startsWith('--lora=')) config.lora = arg.split('=').slice(1).join('=');
    else if (arg === '--lora-strength' && args[i + 1]) config.loraStrength = parseFloat(args[++i]);
    else if (arg.startsWith('--lora-strength=')) config.loraStrength = parseFloat(arg.split('=')[1]);
    else if (arg === '--file' && args[i + 1]) config.targetFile = args[++i];
    else if (arg.startsWith('--file=')) config.targetFile = arg.split('=').slice(1).join('=');
    else if (arg.startsWith('--profile=')) config.profileFilter = arg.split('=')[1].toLowerCase();
    else if (arg.startsWith('--images=')) config.countPerPost = parseInt(arg.split('=')[1], 10) || 3;
    else if (arg === '--tags' && args[i + 1]) config.explicitTags = args[++i];
    else if (arg.startsWith('--tags=')) config.explicitTags = arg.split('=').slice(1).join('=').trim();
    else if (arg === '--voice' && args[i + 1]) config.explicitVoice = args[++i];
    else if (arg.startsWith('--voice=')) config.explicitVoice = arg.split('=').slice(1).join('=').trim();
    else if ((arg === '--latest' || arg === '--limit') && args[i + 1]) config.limit = parseInt(args[++i], 10);
    else if (arg === '--model' && args[i + 1]) i++;
    else if (arg.startsWith('--model=')) {}
    else if (arg.startsWith('--limit=')) config.limit = parseInt(arg.split('=')[1], 10);
    else if (!arg.startsWith('--') && !isNaN(parseInt(arg, 10))) config.limit = parseInt(arg, 10);
  }
  return config;
}

// --- Shared File / VRAM / Front-Matter Utilities ---

const slugify = (t) =>
  (t || 'verse')
    .toString()
    .toLowerCase()
    .replace(/[\/_\s&]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

async function safeUnlink(filePath) {
  if (!filePath) return;
  try { await fsp.unlink(filePath); } catch (_) {}
}

function mirrorToAstroPublic(srcPath, filename) {
  if (fs.existsSync(ASTRO_PUBLIC_IMAGES)) {
    try {
      fs.copyFileSync(srcPath, path.join(ASTRO_PUBLIC_IMAGES, filename));
    } catch (_) {}
  }
}

async function freeComfyVRAM() {
  try {
    await fetch(`${COMFY_URL}/free`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true })
    });
  } catch (_) {}
}

function extractFmValue(fm, key, fallback = '') {
  const regex = new RegExp(`^${key}:\\s*"?([^"\\r\\n]+)"?`, 'm');
  const m = fm.match(regex);
  return m ? m[1].replace(/\\"/g, '"').trim() : fallback;
}

// --- Classical Poem Extraction & Deterministic YuE2 Lyric Formatter ---

function extractPurePoem(body) {
  if (!body) return '';

  // Isolate the poem region above the first horizontal rule or injected media/debug sections
  const cutMarkers = [
    /\r?\n---\r?\n/,
    /\r?\n<details\s+class="scrape-debug-drawer"/i,
    /\r?\n###\s+Spoken\s+Verse\s+Recitation/i,
    /\r?\n##\s+Generated\s+Editorial\s+Imagery/i,
    /\r?\n##\s+Generated\s+Musical\s+Score/i,
    /\r?\n##+\s+Visual\s+Scene\s+Prompts/i
  ];

  let segment = body;
  let earliestIdx = segment.length;
  for (const re of cutMarkers) {
    const m = segment.match(re);
    if (m && m.index !== undefined && m.index < earliestIdx) {
      earliestIdx = m.index;
    }
  }
  segment = segment.slice(0, earliestIdx);

  // Strip script tags, Prosodic Alter-Ego blockquote banner, and bare source link lines
  const lines = segment
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .split(/\r?\n/);

  const cleanedLines = [];
  let inLeadingMeta = true;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (inLeadingMeta) {
      if (!trimmed) continue;
      if (trimmed.startsWith('>')) continue;
      if (/^\[["']?https?:\/\/[^\]]+\]\(["']?https?:\/\/[^)]+\)$/.test(trimmed)) continue;
      if (/^#\s+/.test(trimmed)) continue;
      inLeadingMeta = false;
    }
    cleanedLines.push(rawLine.trimEnd());
  }

  return cleanedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanLineForAudio(line) {
  return String(line || '')
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
    .replace(/_{1,3}([^_]+)_{1,3}/g, '$1')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s*—\s*/g, ', ')
    .replace(/\b(AGs)\b/g, 'A Gs')
    .replace(/\b(CEOs)\b/g, 'C E Os')
    .replace(/\b(GPUs)\b/g, 'G P Us')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanPoemForTTS(poemText) {
  return poemText
    .split(/\r?\n/)
    .map(l => (l.trim() ? cleanLineForAudio(l) : ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Splits oversized stanzas (e.g., 8-line or 10-line couplet stanzas) into 4-to-6 line blocks
 * along even couplet boundaries so YuE2 stays in its 4-6 line section sweet spot.
 */
function splitIntoSingableBlocks(poemText) {
  const rawStanzas = poemText
    .split(/\n\s*\n/)
    .map(st =>
      st
        .split('\n')
        .map(cleanLineForAudio)
        .filter(Boolean)
    )
    .filter(lines => lines.length > 0);

  const blocks = [];
  for (const lines of rawStanzas) {
    if (lines.length <= 6) {
      blocks.push(lines);
      continue;
    }
    let idx = 0;
    while (idx < lines.length) {
      const rem = lines.length - idx;
      if (rem <= 6) {
        blocks.push(lines.slice(idx));
        break;
      }
      // Keep couplets paired: 8 -> 4+4, 10 -> 4+6, 12 -> 4+4+4
      const take = rem === 7 ? 3 : 4;
      blocks.push(lines.slice(idx, idx + take));
      idx += take;
    }
  }
  return blocks;
}

/**
 * Deterministic classical poem-to-YuE2 lyrics formatter.
 * - Preserves 100% verbatim poetic lines.
 * - Budgets stanza count proportionally to song duration so YuE2 sings cleanly without rushing or truncating.
 * - Wraps output in [Intro], [Verse N], [Bridge], [Outro] blocks.
 */
function formatPoemToYueLyrics(poemText, durationSec = 165, fullLyrics = false) {
  const allBlocks = splitIntoSingableBlocks(poemText);
  if (allBlocks.length === 0) {
    return {
      lyrics: `[Intro]\n\n[Verse 1]\n${cleanPoemForTTS(poemText)}\n\n[Outro]`,
      keptBlocks: 1,
      totalBlocks: 1,
      keptLines: 0,
      totalLines: 0,
      budgeted: false
    };
  }

  const totalLines = allBlocks.reduce((acc, b) => acc + b.length, 0);

  // Target sung line budget calibrated to YuE2 pacing (~20-28s per 4-line block + intro/outro)
  let maxLines;
  if (fullLyrics || durationSec >= 240) {
    maxLines = Infinity;
  } else if (durationSec <= 90) {
    maxLines = 16;
  } else if (durationSec <= 140) {
    maxLines = 22; // 128s Cover sweet spot (~4-5 quatrains)
  } else if (durationSec <= 185) {
    maxLines = 28; // 165s Text-to-Music sweet spot (~6-7 quatrains)
  } else {
    maxLines = 36;
  }

  let selectedIndices;
  let budgeted = false;

  if (totalLines <= maxLines || allBlocks.length <= 3) {
    selectedIndices = allBlocks.map((_, idx) => idx);
  } else {
    budgeted = true;
    const firstIdx = 0;
    const lastIdx = allBlocks.length - 1;
    const picked = new Set([firstIdx, lastIdx]);
    let lineSum = allBlocks[firstIdx].length + allBlocks[lastIdx].length;

    const middleCount = allBlocks.length - 2;
    const avgBlockLines = Math.max(3, totalLines / allBlocks.length);
    const targetMiddleSlots = Math.max(
      1,
      Math.min(middleCount, Math.floor((maxLines - lineSum) / avgBlockLines))
    );

    // Sample evenly spaced middle blocks across the poem's narrative arc
    for (let slot = 1; slot <= targetMiddleSlots; slot++) {
      const idealIdx = Math.round((slot * (allBlocks.length - 1)) / (targetMiddleSlots + 1));
      let chosenIdx = Math.max(1, Math.min(lastIdx - 1, idealIdx));

      // If colliding with an already-picked index, step outward to nearest unused middle block
      let offset = 0;
      while (picked.has(chosenIdx) && offset < middleCount) {
        offset++;
        if (chosenIdx + offset < lastIdx && !picked.has(chosenIdx + offset)) {
          chosenIdx += offset;
          break;
        }
        if (chosenIdx - offset > firstIdx && !picked.has(chosenIdx - offset)) {
          chosenIdx -= offset;
          break;
        }
      }

      if (!picked.has(chosenIdx) && lineSum + allBlocks[chosenIdx].length <= maxLines + 4) {
        picked.add(chosenIdx);
        lineSum += allBlocks[chosenIdx].length;
      }
    }

    selectedIndices = [...picked].sort((a, b) => a - b);
  }

  const chosenBlocks = selectedIndices.map(i => allBlocks[i]);
  const keptLines = chosenBlocks.reduce((acc, b) => acc + b.length, 0);

  // Assign YuE2 structural section tags
  const sections = ['[Intro]'];
  let verseNum = 1;

  for (let i = 0; i < chosenBlocks.length; i++) {
    const isLast = i === chosenBlocks.length - 1;
    const isPenultimate = i === chosenBlocks.length - 2;

    let label;
    if (isLast && chosenBlocks.length >= 3) {
      label = '[Outro]';
    } else if (isPenultimate && chosenBlocks.length >= 4) {
      label = '[Bridge]';
    } else {
      label = `[Verse ${verseNum++}]`;
    }
    sections.push(`${label}\n${chosenBlocks[i].join('\n')}`);
  }

  if (chosenBlocks.length < 3) {
    sections.push('[Outro]');
  }

  return {
    lyrics: sections.join('\n\n'),
    keptBlocks: chosenBlocks.length,
    totalBlocks: allBlocks.length,
    keptLines,
    totalLines,
    budgeted
  };
}

async function generateLlmSingableLyrics(poemText, title, durationSec, modelId = DEFAULT_GEMINI_MODEL) {
  const targetLines = durationSec <= 140 ? '18-24' : '24-30';
  console.log(`   🎼 Distilling singable lyrics (--llm-lyrics) via ${modelId} (target ${targetLines} lines)...`);
  const raw = await callGeminiText(modelId, {
    prompt: `Convert the following formal metrical poem into singable YuE2 song lyrics lasting about ${durationSec} seconds (${targetLines} sung lines total).

Rules:
- Preserve the poem's exact voice, wit, rhyme scheme, and best verbatim lines — do NOT turn it into generic pop clichés.
- Structure into [Intro] (empty), [Verse 1], [Chorus], [Verse 2], [Chorus], [Bridge], [Outro] (4 lines per section).
- Write the [Chorus] out in full each time (never write "(repeat chorus)").
- Keep lines crisp, rhythmic, and singable (6-10 syllables).
- Output ONLY the bracketed lyrics sections with no markdown fences, commentary, or stage directions.

Title: ${title}

Poem:
${poemText.slice(0, 12000)}`,
    maxOutputTokens: 2048
  });

  return raw
    .replace(/^```[a-z]*\r?\n?/i, '')
    .replace(/\r?\n?```$/i, '')
    .trim();
}

// --- Musical Profile & Reference Pool Matching (Mirrors ballad_pipeline.js) ---

function lookupGenreKeyFromLabel(genreLabel) {
  const norm = String(genreLabel || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (GENRE_MUSIC_DEFAULTS[norm]) return norm;

  const lower = String(genreLabel || '').toLowerCase();
  if (/horatian|epistolary|couplet/.test(lower)) return 'HORATIAN_EPISTOLARY_COUPLETS';
  if (/swift|hudibrastic|octosyllabic/.test(lower)) return 'SWIFTIAN_HUDIBRASTIC_OCTOSYLLABICS';
  if (/byron|ottava/.test(lower)) return 'BYRONIC_OTTAVA_RIMA';
  if (/auden|society quatrain|analytical quatrain/.test(lower)) return 'AUDENESQUE_SOCIETY_QUATRAINS';
  if (/kipling|copybook/.test(lower)) return 'KIPLINGESQUE_COPYBOOK_BALLAD';
  if (/chesterton|paradox|chant/.test(lower)) return 'CHESTERTONIAN_PARADOX_CHANT';
  if (/juvenal|declamatory/.test(lower)) return 'JUVENALIAN_DECLAMATORY_SATIRE';
  if (/martial|parker|epigram/.test(lower)) return 'MARTIAL_PARKER_EPIGRAMS';
  if (/common measure|ballad/.test(lower)) return 'DRY_COMMON_MEASURE_BALLAD';
  return null;
}

function loadAuthorProfileJson(profileSlug) {
  if (!profileSlug) return null;
  const cleanSlug = profileSlug.replace(/\.json$/i, '').toLowerCase();
  const profilePath = path.join(PROFILES_DIR, `${cleanSlug}.json`);
  try {
    if (fs.existsSync(profilePath)) {
      return JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    }
  } catch (_) {}
  return null;
}

function resolveMusicalHints(frontMatter, config) {
  const profileSlug = extractFmValue(frontMatter, 'verse_profile', '');
  const verseGenreLabel = extractFmValue(frontMatter, 'verse_genre', '');
  const profileJson = loadAuthorProfileJson(profileSlug);

  // 1. Prefer explicit musicalProfile inside author-profiles/<slug>.json if present
  const mp = profileJson?.musicalProfile;
  const profileGenreKey = profileJson?.verseGenreMatch?.primaryGenreKey || '';
  const genreKey = lookupGenreKeyFromLabel(verseGenreLabel) || lookupGenreKeyFromLabel(profileGenreKey);
  const baseDefault = (genreKey && GENRE_MUSIC_DEFAULTS[genreKey]) || DEFAULT_MUSIC_HINT;

  const rawGenreTags = config.explicitTags || mp?.genreTags || baseDefault.genreTags;
  const meter = mp?.meter || baseDefault.meter;
  const tempoBpm = Number(mp?.tempoBpm) || baseDefault.tempoBpm;
  const refStyle = mp?.refStyle || baseDefault.refStyle;
  const earlyMusicReadyExplicit =
    typeof mp?.earlyMusicReady === 'boolean'
      ? mp.earlyMusicReady
      : typeof baseDefault.earlyMusicReady === 'boolean'
      ? baseDefault.earlyMusicReady
      : null;

  return {
    source: config.explicitTags ? 'cli:--tags' : mp?.genreTags ? `profile:${profileSlug}` : `genre:${genreKey || 'default'}`,
    musicGenre: mp?.label || baseDefault.label,
    styleTags: rawGenreTags,
    preferredVoice: config.explicitVoice || mp?.vocalCharacter || null,
    meter,
    tempoBpm,
    refStyle,
    earlyMusicReadyExplicit
  };
}

function sanitizeTagsForMusic(rawTags, assignedVoice, earlyMusicMode = false) {
  const tokens = (rawTags || '')
    .replace(/[\[\]()]/g, '')
    .split(',')
    .map(t => t.trim())
    .filter(t => {
      if (!t) return false;
      if (/baritone|tenor|soprano|mezzo|vocals|vocal|duet|male|female|instrumental/i.test(t)) return false;
      if (earlyMusicMode && (/^classical$/i.test(t) || ELECTRONIC_TAG_RE.test(t))) return false;
      return true;
    });

  const matchedAce = tokens.filter(t =>
    RAW_ACE_STYLES.some(s => s.toLowerCase() === t.toLowerCase())
  );
  let descriptive = tokens.filter(t => !matchedAce.includes(t));

  let baseGenres;
  if (earlyMusicMode) {
    const extraFolk = matchedAce.filter(t => !/^(celtic folk|folk)$/i.test(t));
    baseGenres = ['Celtic Folk', 'Folk', ...extraFolk].slice(0, 3);
    const hasEarlyDescriptor = descriptive.some(t =>
      /baroque|renaissance|early|lute|harpsichord|chamber|aria|cantata|madrigal|continuo|acoustic|harp|gamba|recorder|ballad/i.test(t)
    );
    if (!hasEarlyDescriptor) {
      descriptive = ['Baroque folk ballad', 'Renaissance lute', 'warm chamber strings', ...descriptive];
    }
  } else {
    baseGenres = matchedAce.length > 0 ? matchedAce.slice(0, 3) : ['Folk', 'Americana'];
  }

  return [...new Set([...baseGenres, ...descriptive.slice(0, 4), assignedVoice])].join(', ');
}

async function collectPoolAudioFiles(rootDir, maxDepth = 2, depth = 0) {
  let results = [];
  let entries;
  try {
    entries = await fsp.readdir(rootDir, { withFileTypes: true });
  } catch (_) {
    return results;
  }

  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory() && depth < maxDepth) {
      results = results.concat(await collectPoolAudioFiles(fullPath, maxDepth, depth + 1));
    } else if (entry.isFile() && /\.(opus|mp4|wav|flac|mp3)$/i.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function scoreReferenceCandidate(relPath, hints = {}) {
  const target = (relPath || '').toLowerCase();
  let score = 0;
  const reasons = [];

  const refStyle = (hints.refStyle || '').toLowerCase();
  if (refStyle && REF_STYLE_PATTERNS[refStyle]) {
    if (REF_STYLE_PATTERNS[refStyle].test(target)) {
      score += 40;
      reasons.push(`ref_style=${refStyle}`);
    }
    const pathParts = target.split(/[\\/]/);
    if (pathParts.slice(0, -1).some(seg => seg.replace(/_/g, '-') === refStyle)) {
      score += 25;
      reasons.push(`folder=${refStyle}`);
    }
  }

  const meter = (hints.meter || '').trim();
  if (meter === '6/8' || meter === '3/4' || meter === '3/8') {
    if (TRIPLE_METER_RE.test(target)) {
      score += 30;
      reasons.push(`meter=${meter}(triple)`);
    } else if (DUPLE_METER_RE.test(target)) {
      score -= 8;
    }
  } else if (meter === '4/4' || meter === '2/4') {
    if (DUPLE_METER_RE.test(target)) {
      score += 24;
      reasons.push(`meter=${meter}(duple)`);
    } else if (TRIPLE_METER_RE.test(target)) {
      score -= 8;
    }
  }

  const tempoBpm = Number(hints.tempoBpm) || 0;
  if (tempoBpm > 0) {
    const bpmMatch = target.match(/(?:^|[^0-9])(\d{2,3})\s*bpm\b|\bbpm[_-]?(\d{2,3})\b/i);
    if (bpmMatch) {
      const fileBpm = parseInt(bpmMatch[1] || bpmMatch[2], 10);
      const diff = Math.abs(fileBpm - tempoBpm);
      if (diff <= 12) {
        score += 15;
        reasons.push(`bpm~${fileBpm}`);
      } else if (diff <= 24) {
        score += 8;
        reasons.push(`bpm~${fileBpm}`);
      }
    } else if (tempoBpm >= 110 && FAST_MOVEMENT_RE.test(target)) {
      score += 12;
      reasons.push('tempo>=110(fast)');
    } else if (tempoBpm >= 98 && tempoBpm < 110 && MODERATE_MOVEMENT_RE.test(target)) {
      score += 10;
      reasons.push('tempo~mod');
    } else if (tempoBpm < 98 && SLOW_MOVEMENT_RE.test(target)) {
      score += 12;
      reasons.push('tempo<98(slow)');
    }
  }

  if (hints.earlyMusicReadyExplicit && EARLY_MUSIC_REF_RE.test(target)) {
    score += 5;
  }

  return { score, reasons };
}

async function resolveReferenceAudio(refArgValue, hints = null, usedRefPaths = null, forceRef = false) {
  if (!refArgValue) return null;
  let targetPoolDir = DEFAULT_REF_POOL_DIR;

  if (refArgValue !== 'true' && refArgValue !== 'pool' && refArgValue !== 'auto') {
    try {
      const stats = await fsp.stat(refArgValue);
      if (stats.isFile()) {
        console.log(`🎧 [Ref-Audio] Explicit file locked: ${path.basename(refArgValue)}`);
        return refArgValue;
      }
      if (stats.isDirectory()) targetPoolDir = refArgValue;
    } catch (_) {}
  }

  if (hints && (hints.refStyle || '').toLowerCase() === 'none' && !forceRef) {
    console.log(`⏭️  [Ref-Audio] Genre specifies refStyle: "none" (${hints.musicGenre}) — running unconditioned Text-to-Music (pass --force-ref to override).`);
    return null;
  }

  const audioPaths = await collectPoolAudioFiles(targetPoolDir, 2);
  if (audioPaths.length === 0) return null;

  const scored = audioPaths.map(fullPath => {
    const relPath = path.relative(targetPoolDir, fullPath);
    const { score, reasons } = scoreReferenceCandidate(relPath, hints || {});
    const alreadyUsedPenalty = usedRefPaths && usedRefPaths.has(fullPath) ? -25 : 0;
    return {
      fullPath,
      relPath,
      rawScore: score,
      effectiveScore: score + alreadyUsedPenalty,
      reasons
    };
  });

  scored.sort((a, b) => b.effectiveScore - a.effectiveScore);
  const bestScore = scored[0].effectiveScore;
  const topTier = scored.filter(c => c.effectiveScore >= bestScore - 8).slice(0, 5);
  const pick = topTier[Math.floor(Math.random() * topTier.length)];
  if (usedRefPaths) usedRefPaths.add(pick.fullPath);

  const reasonStr = pick.reasons.length > 0 ? pick.reasons.join(', ') : 'pool fallback';
  console.log(
    `🎧 [Ref-Audio Match] Selected "${pick.relPath}" (score=${pick.rawScore} | ${reasonStr}) from ${audioPaths.length} pool track(s).`
  );
  return pick.fullPath;
}

// --- Image Workflows (Lens Turbo BF16 & Krea-2 Turbo FP8) ---

function buildLensPayload(promptText, seed, timeStamp) {
  return {
    client_id: "lens_verse_prod",
    prompt: {
      "35": { inputs: { aspect_ratio: "1:1 (Square)", megapixels: 2 }, class_type: "ResolutionSelector" },
      "43": { inputs: { filename_prefix: `Lens_Verse_${timeStamp}`, images: ["34:5", 0] }, class_type: "SaveImage" },
      "34:9": { inputs: { vae_name: "flux2-vae.safetensors" }, class_type: "VAELoader" },
      "34:2": { inputs: { clip_name: "gpt_oss_20b_nvfp4.safetensors", type: "lens", device: "default" }, class_type: "CLIPLoader" },
      "34:3": { inputs: { text: promptText, clip: ["34:2", 0] }, class_type: "CLIPTextEncode" },
      "34:7": { inputs: { text: "", clip: ["34:2", 0] }, class_type: "CLIPTextEncode" },
      "34:8": { inputs: { width: ["34:32", 1], height: ["34:33", 1], batch_size: 1 }, class_type: "EmptyLatentImage" },
      "34:16": { inputs: { scheduler: "simple", steps: 4, denoise: 1, model: ["34:21", 0] }, class_type: "BasicScheduler" },
      "34:18": { inputs: { sampler_name: "euler" }, class_type: "KSamplerSelect" },
      "34:23": { inputs: { strength: 1, pre_cfg: false, model: ["34:21", 0] }, class_type: "CFGNorm" },
      "34:10": { inputs: { unet_name: "lens_turbo_bf16.safetensors", weight_dtype: "default" }, class_type: "UNETLoader" },
      "34:14": {
        inputs: {
          add_noise: true,
          noise_seed: seed,
          cfg: 1,
          model: ["34:23", 0],
          positive: ["34:3", 0],
          negative: ["34:7", 0],
          sampler: ["34:18", 0],
          sigmas: ["34:16", 0],
          latent_image: ["34:8", 0]
        },
        class_type: "SamplerCustom"
      },
      "34:5": { inputs: { samples: ["34:14", 0], vae: ["34:9", 0] }, class_type: "VAEDecode" },
      "34:21": { inputs: { max_shift: 1.15, base_shift: 0.5, width: ["34:32", 1], height: ["34:33", 1], model: ["34:10", 0] }, class_type: "ModelSamplingFlux" },
      "34:30": { inputs: { value: 1064 }, class_type: "PrimitiveInt" },
      "34:31": { inputs: { value: 1888 }, class_type: "PrimitiveInt" },
      "34:32": { inputs: { expression: "a & -8", "values.a": ["34:30", 0] }, class_type: "ComfyMathExpression" },
      "34:33": { inputs: { expression: "a & -8", "values.a": ["34:31", 0] }, class_type: "ComfyMathExpression" }
    }
  };
}

function buildKreaPayload(promptText, seed, timeStamp, options = {}) {
  const unetName = options.unet || DEFAULT_KREA_UNET;
  const loraName = options.lora || null;
  const loraStrength = options.loraStrength ?? 0.6;
  const activeModelNode = loraName ? ["18", 0] : ["10", 0];

  const promptGraph = {
    "10": { inputs: { unet_name: unetName, weight_dtype: "default" }, class_type: "UNETLoader" },
    "11": { inputs: { clip_name: DEFAULT_KREA_CLIP, type: "krea2", device: "default" }, class_type: "CLIPLoader" },
    "12": { inputs: { vae_name: DEFAULT_KREA_VAE }, class_type: "VAELoader" },
    "13": { inputs: { text: promptText, clip: ["11", 0] }, class_type: "CLIPTextEncode" },
    "14": { inputs: { text: "", clip: ["11", 0] }, class_type: "CLIPTextEncode" },
    "15": { inputs: { width: 1056, height: 1888, batch_size: 1 }, class_type: "EmptyLatentImage" },
    "16": {
      inputs: {
        seed: seed,
        steps: 8,
        cfg: 1.0,
        sampler_name: "euler",
        scheduler: "simple",
        denoise: 1.0,
        model: activeModelNode,
        positive: ["13", 0],
        negative: ["14", 0],
        latent_image: ["15", 0]
      },
      class_type: "KSampler"
    },
    "17": { inputs: { samples: ["16", 0], vae: ["12", 0] }, class_type: "VAEDecode" },
    "43": { inputs: { filename_prefix: `Krea2_Verse_${timeStamp}`, images: ["17", 0] }, class_type: "SaveImage" }
  };

  if (loraName) {
    promptGraph["18"] = {
      inputs: { lora_name: loraName, strength_model: loraStrength, model: ["10", 0] },
      class_type: "LoraLoaderModelOnly"
    };
  }

  return { client_id: "krea2_verse_prod", prompt: promptGraph };
}

async function renderPrompt(promptText, outputFilename, config) {
  const timeStamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const seed = Math.floor(Math.random() * 1e14);

  const payload =
    config.engine === 'krea'
      ? buildKreaPayload(promptText, seed, timeStamp, config)
      : buildLensPayload(promptText, seed, timeStamp);

  const res = await fetch(`${COMFY_URL}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error(`ComfyUI Queue Error: ${await res.text()}`);

  const { prompt_id } = await res.json();
  const startTime = Date.now();
  while (Date.now() - startTime < 180000) {
    await new Promise(r => setTimeout(r, 2000));
    const hRes = await fetch(`${COMFY_URL}/history/${prompt_id}`);
    const history = await hRes.json();

    if (history[prompt_id]?.outputs?.["43"]?.images?.length > 0) {
      const file = history[prompt_id].outputs["43"].images[0];
      const dlRes = await fetch(`${COMFY_URL}/view?filename=${file.filename}&subfolder=${file.subfolder}&type=${file.type}`);
      const imgBuffer = Buffer.from(await dlRes.arrayBuffer());

      const primaryPath = path.join(IMAGES_DIR, outputFilename);
      fs.writeFileSync(primaryPath, imgBuffer);
      mirrorToAstroPublic(primaryPath, outputFilename);
      return `/images/${outputFilename}`;
    }
    if (history[prompt_id]?.status?.status_str === 'error') {
      const errMsgs = JSON.stringify(history[prompt_id]?.status?.messages || []);
      throw new Error(`ComfyUI Node Execution Error: ${errMsgs}`);
    }
  }
  throw new Error("Timeout waiting for ComfyUI");
}

async function generatePromptsFromPoem(poemContent, count = 3, modelId = DEFAULT_GEMINI_MODEL) {
  console.log(`   ✨ Generating ${count} visual scene prompts via ${modelId}...`);
  return callGeminiText(modelId, {
    prompt: `Read the following satirical/editorial poem and provide a section titled '## Visual Scene Prompts' containing ${count} distinct, highly descriptive visual prompts (FLUX/Krea editorial illustration style) capturing the poem's key scenes and ironic metaphors. Format each on its own line starting with 'Prompt 1:', 'Prompt 2:', etc.\n\nPoem:\n${poemContent.slice(0, 8000)}`,
    maxOutputTokens: 2048
  });
}

// --- Kokoro TTS & YuE2/ACE-Step Audio Workers (Mirrors ballad_pipeline.js) ---

async function runVerseTTS(poemText) {
  const runStamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const stateFile = path.join(os.tmpdir(), `verse-tts-${runStamp}.json`);
  const poemFile = path.join(os.tmpdir(), `verse-poem-${runStamp}.txt`);

  try {
    console.log(`🎙️ [ComfyUI TTS] Synthesizing full-poem recitation via run_kokoro_tts.js...`);
    await fsp.writeFile(poemFile, poemText || 'Silence.', 'utf8');
    await execFileAsync('bun', ['run_kokoro_tts.js', '--state-file', stateFile, '--prompt-file', poemFile]);
    const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));

    const rawFlacPath = state.savedFilePath;
    const finalOpusFilename = state.filename.replace(/\.(flac|wav)$/i, '.opus');
    const finalOpusPath = path.join(IMAGES_DIR, finalOpusFilename);

    const filterGraph = [
      '[0:a]loudnorm=I=-16:TP=-1.5:LRA=11[norm]',
      '[norm]stereotools=mlev=0.9:slev=1.2[wide]',
      '[wide]treble=g=3:f=6000:w=0.5[crisp]',
      '[crisp]alimiter=limit=-1.5dB[final_audio]'
    ].join(';');

    await execFileAsync('ffmpeg', [
      '-y', '-i', rawFlacPath,
      '-filter_complex', filterGraph, '-map', '[final_audio]',
      '-c:a', 'libopus', '-b:a', '128k', finalOpusPath
    ]);

    mirrorToAstroPublic(finalOpusPath, finalOpusFilename);
    await safeUnlink(rawFlacPath);

    return {
      success: true,
      filename: finalOpusFilename,
      stanzaFiles: state.stanzaFiles || [],
      engine: 'Kokoro TTS',
      markdown: `\n<p><audio controls src="/images/${finalOpusFilename}"></audio></p>\n`
    };
  } catch (e) {
    console.error(`❌ Kokoro TTS synthesis failed: ${e.message}`);
    return { success: false, filename: '', stanzaFiles: [], markdown: '' };
  } finally {
    await safeUnlink(stateFile);
    await safeUnlink(poemFile);
  }
}

async function runVerseSongWorker(tags, lyrics, slug, duration, referenceAudio, ttsAudioPath, stanzaFiles, earlyMusicMode, config) {
  const runStamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const stateFile = path.join(os.tmpdir(), `verse-song-${runStamp}.json`);
  const useYue = config.useYue;
  const scriptName = useYue ? 'run_yue.js' : 'run_acestep.js';
  const prefix = useYue ? 'yue2' : 'acestep';

  try {
    console.log(`🎵 [ComfyUI Song] Running ${scriptName} (${duration}s)...`);
    const runnerArgs = [
      scriptName,
      '--state-file', stateFile,
      '--tags', tags,
      '--lyrics', lyrics,
      '--duration', duration.toString()
    ];

    if (useYue) {
      if (earlyMusicMode) runnerArgs.push('--early-music');
      if (config.useRefPocket) runnerArgs.push('--ref-pocket');
      if (config.noPromoteVocals) runnerArgs.push('--no-promote-vocals');
      if (config.noMidBreak) runnerArgs.push('--no-mid-break');
      if (config.introSystemsOverride !== null) runnerArgs.push('--intro-systems', config.introSystemsOverride);
      if (config.cotOverride) runnerArgs.push('--cot', config.cotOverride);
      if (config.yueCfgOverride !== null) runnerArgs.push('--cfg', config.yueCfgOverride.toString());
    }

    let refAudioName = null;
    let refAudioMarkdown = '';
    const hasTtsGuide = Boolean(useYue && config.useKokoroCover && ttsAudioPath && fs.existsSync(ttsAudioPath));
    const validStanzas = (useYue && config.useKokoroCover)
      ? (stanzaFiles || []).filter(p => p && fs.existsSync(p))
      : [];

    if (referenceAudio) {
      runnerArgs.push('--ref-audio', referenceAudio);
      refAudioName = path.basename(referenceAudio);
      const destRefPath = path.join(IMAGES_DIR, refAudioName);
      try {
        await fsp.copyFile(referenceAudio, destRefPath);
        mirrorToAstroPublic(destRefPath, refAudioName);
      } catch (_) {}
      refAudioMarkdown = `\n<div class="reference-audio-embed" style="margin: 0.75rem 0 1.25rem;">
  <p style="font-size: 0.85em; margin-bottom: 4px; opacity: 0.8;">🎧 <strong>Anchor Reference Audio (${refAudioName}):</strong></p>
  <audio controls src="/images/${refAudioName}"></audio>
</div>\n`;
    }

    if (useYue && config.useKokoroCover && validStanzas.length > 0 && referenceAudio) {
      console.log(`🎙️ [YuE2 Cover] --kokoro-cover enabled: interleaving ${validStanzas.length} Kokoro stanzas over ducked reference audio.`);
      runnerArgs.push('--stanza-files', JSON.stringify(validStanzas));
      if (config.speechFirst) runnerArgs.push('--speech-first');
    } else if (useYue && config.useKokoroCover && hasTtsGuide) {
      console.log(`🎙️ [YuE2 Cover] --kokoro-cover enabled: using pure Kokoro TTS cadence guide.`);
      runnerArgs.push('--tts-audio', ttsAudioPath);
      if (!referenceAudio) refAudioName = `${path.basename(ttsAudioPath)} (Pure Kokoro Cadence Guide)`;
    } else if (useYue && referenceAudio) {
      console.log(`🎶 [YuE2 Pure Musical Cover] Bypassing Kokoro interleaving (pass --kokoro-cover to enable spoken guide).`);
    }

    spawnSync('bun', runnerArgs, { stdio: 'inherit' });

    const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
    const rawFlacPath = state.savedFilePath;
    const actualDur = state.duration || duration;
    const modeStamp = (referenceAudio || hasTtsGuide) ? '' : 'text_to_music_';
    const opusFilename = `${prefix}_${modeStamp}${slug}_${Date.now()}.opus`;
    const opusPath = path.join(IMAGES_DIR, opusFilename);

    const outputAf = (useYue && !config.useRawAudio)
      ? `equalizer=f=3200:t=q:w=1.2:g=-2,highshelf=f=9000:g=-2,alimiter=limit=-1.2dB,afade=t=out:st=${Math.max(0, actualDur - 5)}:d=5`
      : `afade=t=out:st=${Math.max(0, actualDur - 5)}:d=5`;

    await execFileAsync('ffmpeg', [
      '-y', '-i', rawFlacPath,
      '-af', outputAf,
      '-c:a', 'libopus', '-b:a', '128k', opusPath
    ]);
    mirrorToAstroPublic(opusPath, opusFilename);
    await safeUnlink(rawFlacPath);

    return {
      success: true,
      filename: opusFilename,
      engine: useYue ? 'YuE2 3B (BF16)' : 'ACE-Step 1.5',
      refAudioName: refAudioName || 'None (Unconditioned)',
      refAudioMarkdown,
      abcScore: state.abcScore || '',
      abcFilename: state.abcFilename || '',
      midiFilename: state.midiFilename || '',
      trioAbcFilename: state.trioAbcFilename || '',
      markdown: `\n<p><audio class="soundtrack-audio" controls src="/images/${opusFilename}"></audio></p>\n`
    };
  } catch (e) {
    console.error(`❌ Song worker (${scriptName}) failed: ${e.message}`);
    return { success: false, filename: '', engine: '', refAudioName: '', refAudioMarkdown: '', markdown: '' };
  } finally {
    await safeUnlink(stateFile);
  }
}

function buildScoreEmbed(audioRes) {
  if (!audioRes || !audioRes.abcScore) return '';
  const uniqueId = `score_${Date.now()}`;
  return `
---

### Compositional Score & Interactive Notation

<div class="score-controls" style="margin-bottom: 0.75rem; display: flex; gap: 12px; flex-wrap: wrap; align-items: center;">
  ${audioRes.midiFilename ? `<a class="download-btn" href="/images/${audioRes.midiFilename}" download style="padding: 6px 14px; background: #24292e; color: #58a6ff; border: 1px solid #30363d; border-radius: 6px; text-decoration: none; font-size: 0.9em; font-weight: 500;">🎹 Download MIDI (.mid)</a>` : ''}
  ${audioRes.abcFilename ? `<a class="download-btn" href="/images/${audioRes.abcFilename}" download style="padding: 6px 14px; background: #24292e; color: #58a6ff; border: 1px solid #30363d; border-radius: 6px; text-decoration: none; font-size: 0.9em; font-weight: 500;">🎼 Download Lead Score (.abc)</a>` : ''}
  ${audioRes.trioAbcFilename ? `<a class="download-btn" href="/images/${audioRes.trioAbcFilename}" download style="padding: 6px 14px; background: #24292e; color: #58a6ff; border: 1px solid #30363d; border-radius: 6px; text-decoration: none; font-size: 0.9em; font-weight: 500;">📜 Download Trio Score (.abc)</a>` : ''}
  <span style="font-size: 0.8em; opacity: 0.65; margin-left: auto;">💡 Click top score to scrub audio</span>
</div>

<div class="score-viewport-frame" style="position: relative; max-height: 580px; overflow-y: auto; overflow-x: hidden; border: 1px solid #30363d; border-radius: 8px; background: #ffffff; scroll-behavior: smooth;">
  <div class="score-playhead-tracker" style="position: absolute; left: 0; right: 0; height: 3px; background: #e63946; box-shadow: 0 0 10px #e63946, 0 0 3px #ffffff; z-index: 100; pointer-events: none; display: none; transform: translateY(-50%);"></div>
  <div class="abc-score-sheet" id="sheet-${uniqueId}" data-abc="${encodeURIComponent(audioRes.abcScore)}" style="background: #ffffff; color: #000000; padding: 16px; box-sizing: border-box; width: 100%; cursor: pointer;"></div>
</div>
`;
}

function buildLyricsDrawer(lyricsText, metaSummary) {
  const safeLyrics = String(lyricsText || '').replace(/```/g, "'''").trim();
  return `\n<details class="lyrics-debug-drawer" style="margin-top: 0.75rem; border: 1px solid rgba(128,128,128,0.3); border-radius: 8px; padding: 0.5rem 0.9rem;">
<summary style="cursor: pointer; font-size: 0.85rem; font-family: monospace; opacity: 0.8;">🎤 Sung Lyrics Sent to Worker (${metaSummary})</summary>

\`\`\`text
${safeLyrics}
\`\`\`
</details>\n`;
}

// --- Section Injection Helpers (Idempotent on Re-Runs) ---

function upsertTtsSection(body, ttsMarkdown) {
  // Strip any previous Spoken Verse Recitation block cleanly
  let cleaned = body.replace(
    /\n*###\s+Spoken\s+Verse\s+Recitation[\s\S]*?(?=\n---\n|\n##\s+|$)/i,
    ''
  );

  const ttsBlock = `\n\n### Spoken Verse Recitation (Kokoro TTS)\n${ttsMarkdown.trim()}\n`;
  const firstHrIdx = cleaned.indexOf('\n---');
  if (firstHrIdx !== -1) {
    return `${cleaned.slice(0, firstHrIdx).trimEnd()}${ttsBlock}\n${cleaned.slice(firstHrIdx + 1)}`;
  }
  return `${cleaned.trimEnd()}${ttsBlock}`;
}

function upsertImagerySection(body, imageryBlock) {
  // Strip any previous Generated Editorial Imagery block cleanly
  const cleaned = body.replace(
    /\n*---\n+##\s+Generated\s+Editorial\s+Imagery[\s\S]*?(?=\n---\n+##\s+Generated\s+Musical\s+Score|\n---\n+###\s+Alternate\s+Musical\s+Realization|$)/i,
    ''
  );

  const songIdx = cleaned.search(/\n*---\n+##\s+Generated\s+Musical\s+Score/i);
  if (songIdx !== -1) {
    return `${cleaned.slice(0, songIdx).trimEnd()}${imageryBlock}\n\n${cleaned.slice(songIdx).trimStart()}`;
  }
  return `${cleaned.trimEnd()}${imageryBlock}`;
}

function upsertMusicalSection(body, audioRes, safeTags, musicalHints, lyricsDrawer, appendSong = false) {
  const hintsLine = [
    musicalHints.musicGenre ? `Genre: ${musicalHints.musicGenre}` : '',
    musicalHints.meter ? `Meter: ${musicalHints.meter}` : '',
    musicalHints.tempoBpm ? `Tempo: ${musicalHints.tempoBpm} bpm` : '',
    musicalHints.refStyle ? `Ref Style: ${musicalHints.refStyle}` : '',
    `Source: ${musicalHints.source}`
  ].filter(Boolean).join(' • ');

  const scoreEmbed = buildScoreEmbed(audioRes);

  if (appendSong && /##\s+Generated\s+Musical\s+Score/i.test(body)) {
    const altBlock = `\n\n---\n\n### Alternate Musical Realization (${audioRes.engine})\n${audioRes.markdown}\n${audioRes.refAudioMarkdown || ''}\n<blockquote><strong>Sanitized Worker Tags:</strong> <code>${safeTags}</code><br><strong>Musical Hints:</strong> <code>${hintsLine}</code></blockquote>\n${lyricsDrawer}${scoreEmbed}\n`;
    return `${body.trimEnd()}${altBlock}`;
  }

  // Replace any previous Generated Musical Score section cleanly
  const cleaned = body.replace(/\n*---\n+##\s+Generated\s+Musical\s+Score[\s\S]*$/i, '').trimEnd();
  const mainBlock = `\n\n---\n\n## Generated Musical Score (${audioRes.engine})\n${audioRes.markdown}\n${audioRes.refAudioMarkdown || ''}\n<blockquote><strong>Sanitized Worker Tags:</strong> <code>${safeTags}</code><br><strong>Musical Hints:</strong> <code>${hintsLine}</code></blockquote>\n${lyricsDrawer}${scoreEmbed}\n`;
  return `${cleaned}${mainBlock}`;
}

// --- Main Runner ---

async function main() {
  fs.mkdirSync(POSTS_DIR, { recursive: true });
  fs.mkdirSync(IMAGES_DIR, { recursive: true });

  const config = parseCliArgs();
  const { limit, targetFile, profileFilter, countPerPost, force, engine, skipImage, wantTts, wantSong, appendSong } = config;
  const engineLabel = engine === 'krea' ? 'Krea-2 Turbo' : 'Lens Turbo';

  const modeTags = [
    skipImage ? 'Images: OFF' : `Images: ${engineLabel}`,
    wantTts ? 'TTS: Kokoro' : null,
    wantSong ? `Music: ${config.useYue ? 'YuE2 3B' : 'ACE-Step 1.5'}${appendSong ? ' (append)' : ''}` : null,
    `Prompt Model: ${config.promptModel}`
  ].filter(Boolean).join(' | ');

  console.log(`🚀 Starting verse-render [${modeTags}]`);

  let mdFiles = fs.readdirSync(POSTS_DIR)
    .filter(f => f.startsWith('verse-') && f.endsWith('.md'))
    .map(f => ({ name: f, time: fs.statSync(path.join(POSTS_DIR, f)).mtimeMs }))
    .sort((a, b) => b.time - a.time)
    .map(f => f.name);

  if (targetFile) {
    mdFiles = mdFiles.filter(f => f.toLowerCase() === path.basename(targetFile).toLowerCase());
  }
  if (profileFilter) {
    mdFiles = mdFiles.filter(f => f.toLowerCase().includes(`verse-${profileFilter}`));
  }

  let voiceIdx = 0;
  try {
    const vState = JSON.parse(fs.readFileSync(VOICE_STATE_FILE, 'utf8'));
    voiceIdx = (Number(vState.lastIndex) || 0) + 1;
  } catch (_) {}

  const usedRefPaths = new Set();
  let processedCount = 0;

  for (const file of mdFiles) {
    if (processedCount >= limit) break;

    const filePath = path.join(POSTS_DIR, file);
    const content = fs.readFileSync(filePath, 'utf8');

    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!fmMatch) continue;

    let frontMatter = fmMatch[1];
    let body = fmMatch[2];

    const hasImages =
      /^rendered:\s*true/m.test(frontMatter) ||
      /^status:\s*"rendered"/m.test(frontMatter) ||
      /##\s+Generated\s+Editorial\s+Imagery/i.test(body);
    const hasTts = /###\s+Spoken\s+Verse\s+Recitation/i.test(body);
    const hasSong = /##\s+Generated\s+Musical\s+Score/i.test(body);

    const existingTtsMatch = body.match(
      /###\s+Spoken\s+Verse\s+Recitation[\s\S]*?<audio[^>]+src="\/images\/([^"]+\.opus)"/i
    );
    const existingTtsFilename = existingTtsMatch ? existingTtsMatch[1] : '';

    const doImages = !skipImage && (!hasImages || force);
    const doTts = wantTts && (!hasTts || force);
    const doSong = wantSong && (!hasSong || force || appendSong);

    if (!doImages && !doTts && !doSong) {
      continue;
    }

    const postTitle = extractFmValue(frontMatter, 'title', path.basename(file, '.md'));
    const slug = slugify(postTitle.replace(/^Verse:\s*/i, ''));
    const baseName = path.basename(file, '.md').slice(0, 45);
    const purePoem = extractPurePoem(body);

    let firstImageUrl = null;
    let didAnyWork = false;
    let ttsRes = { success: false, filename: '', stanzaFiles: [], markdown: '' };
    let audioRes = { success: false, filename: '', engine: '', refAudioName: '', refAudioMarkdown: '', markdown: '' };

    // -----------------------------------------------------------------------
    // 1. Editorial Image Rendering (Lens Turbo / Krea-2 Turbo)
    // -----------------------------------------------------------------------
    if (doImages) {
      let promptMatches = [...body.matchAll(/Prompt\s*\d+:\s*(.*)/gi)];
      if (promptMatches.length === 0) {
        try {
          const generatedSection = await generatePromptsFromPoem(purePoem || body, countPerPost, config.promptModel);
          body = `${body.trim()}\n\n---\n\n${generatedSection}\n`;
          promptMatches = [...generatedSection.matchAll(/Prompt\s*\d+:\s*(.*)/gi)];
        } catch (err) {
          console.error(`❌ Could not generate scene prompts for ${file}: ${err.message}`);
        }
      }

      if (promptMatches.length > 0) {
        console.log(`\n🎨 Rendering ${engineLabel} illustrations for ${file}...`);
        let renderedImageMarkdown = `\n\n---\n\n## Generated Editorial Imagery (${engineLabel})\n`;

        const maxPrompts = Math.min(promptMatches.length, countPerPost);
        for (let i = 0; i < maxPrompts; i++) {
          const promptText = promptMatches[i][1].replace(/^[*`"']+|[*`"']+$/g, '').trim();
          const imageFilename = `${baseName}_${engine}_img_${i + 1}_${Date.now().toString(36)}.png`;
          try {
            console.log(`   🖼️ [${engineLabel}] Prompt ${i + 1}: "${promptText.slice(0, 55)}..."`);
            const url = await renderPrompt(promptText, imageFilename, config);
            if (!firstImageUrl) firstImageUrl = url;
            renderedImageMarkdown += `\n![${promptText.replace(/[\[\]]/g, '')}](${url})\n*${promptText}*\n`;
          } catch (err) {
            console.error(`❌ Image ${i + 1} failed: ${err.message}`);
          }
        }

        if (firstImageUrl) {
          body = upsertImagerySection(body, renderedImageMarkdown);
          didAnyWork = true;
          await freeComfyVRAM();
        }
      }
    }

    // -----------------------------------------------------------------------
    // 2. Full-Poem Kokoro TTS Recitation (--tts / --audio)
    // -----------------------------------------------------------------------
    if (doTts) {
      if (!purePoem || purePoem.length < 20) {
        console.warn(`⚠️  Could not isolate poem text for TTS in ${file}; skipping Kokoro TTS.`);
      } else {
        console.log(`\n🎙️ Synthesizing Kokoro TTS for ${file}...`);
        ttsRes = await runVerseTTS(cleanPoemForTTS(purePoem));
        await freeComfyVRAM();
        if (ttsRes.success) {
          body = upsertTtsSection(body, ttsRes.markdown);
          didAnyWork = true;
        }
      }
    }

    // -----------------------------------------------------------------------
    // 3. Musical Realization via YuE2 / ACE-Step (--yue2 / --acestep / --audio)
    // -----------------------------------------------------------------------
    let activeSafeTags = '';
    if (doSong) {
      if (!purePoem || purePoem.length < 20) {
        console.warn(`⚠️  Could not isolate poem text for music generation in ${file}; skipping song.`);
      } else {
        const musicalHints = resolveMusicalHints(frontMatter, config);
        const assignedVoice = musicalHints.preferredVoice || VOICE_CYCLE[voiceIdx % VOICE_CYCLE.length];
        if (!musicalHints.preferredVoice) {
          fs.writeFileSync(VOICE_STATE_FILE, JSON.stringify({ lastIndex: voiceIdx % VOICE_CYCLE.length }), 'utf8');
          voiceIdx++;
        }

        const effectiveRefSetting = (appendSong && !config.forceRef) ? null : config.refAudioSetting;
        const activeRef = await resolveReferenceAudio(
          effectiveRefSetting,
          musicalHints,
          usedRefPaths,
          config.forceRef
        );

        const defaultDuration = (!activeRef && !config.useKokoroCover) ? 165 : 128;
        const activeDuration = config.explicitDuration || defaultDuration;

        const refLooksEarlyMusic = Boolean(activeRef && EARLY_MUSIC_REF_RE.test(path.basename(activeRef)));
        const isEarlyMusicRun = config.useEarlyMusic
          ? true
          : musicalHints.earlyMusicReadyExplicit === false
          ? false
          : Boolean(config.useYue && (musicalHints.earlyMusicReadyExplicit === true || refLooksEarlyMusic));

        activeSafeTags = sanitizeTagsForMusic(musicalHints.styleTags, assignedVoice, isEarlyMusicRun);

        let songLyrics = '';
        let lyricsMetaSummary = '';

        if (config.llmLyrics) {
          try {
            songLyrics = await generateLlmSingableLyrics(purePoem, postTitle, activeDuration, config.promptModel);
            lyricsMetaSummary = `LLM distilled via ${config.promptModel}`;
          } catch (err) {
            console.warn(`⚠️  --llm-lyrics failed (${err.message}); falling back to classical formatter.`);
          }
        }

        if (!songLyrics) {
          const formatted = formatPoemToYueLyrics(purePoem, activeDuration, config.fullLyrics);
          songLyrics = formatted.lyrics;
          lyricsMetaSummary = formatted.budgeted
            ? `Classical formatter: ${formatted.keptBlocks}/${formatted.totalBlocks} blocks (${formatted.keptLines}/${formatted.totalLines} lines) for ${activeDuration}s`
            : `Classical formatter: full ${formatted.totalBlocks} blocks (${formatted.totalLines} lines)`;
        }

        console.log(`\n🎵 Synthesizing ${config.useYue ? 'YuE2 3B' : 'ACE-Step 1.5'} song for ${file}...`);
        console.log(`   🎼 Musical Profile : ${musicalHints.musicGenre} (${musicalHints.source}) | Voice: [${assignedVoice}]`);
        console.log(`   🏷️  Worker Tags     : "${activeSafeTags}"`);
        console.log(`   📝 Lyrics Prep     : ${lyricsMetaSummary}`);

        const ttsFile = ttsRes.filename || existingTtsFilename;
        const activeTtsPath = ttsFile ? path.join(IMAGES_DIR, ttsFile) : null;

        audioRes = await runVerseSongWorker(
          activeSafeTags,
          songLyrics,
          slug,
          activeDuration,
          activeRef,
          activeTtsPath,
          ttsRes.stanzaFiles,
          isEarlyMusicRun,
          config
        );
        await freeComfyVRAM();

        if (audioRes.success) {
          const drawer = buildLyricsDrawer(songLyrics, lyricsMetaSummary);
          body = upsertMusicalSection(body, audioRes, activeSafeTags, musicalHints, drawer, appendSong);
          didAnyWork = true;
        }
      }
    }

    // Clean up temporary individual Kokoro stanza files after song generation
    for (const stPath of (ttsRes.stanzaFiles || [])) {
      await safeUnlink(stPath);
    }

    if (!didAnyWork) continue;

    // Update YAML Front Matter cleanly without clobbering existing fields when doing audio-only runs
    let fmLines = frontMatter.split(/\r?\n/);
    const setFmField = (key, formattedVal) => {
      fmLines = fmLines.filter(l => !new RegExp(`^${key}:`).test(l.trim()));
      fmLines.push(`${key}: ${formattedVal}`);
    };

    if (firstImageUrl) {
      setFmField('image', JSON.stringify(firstImageUrl));
      setFmField('image_engine', JSON.stringify(engineLabel));
      setFmField('rendered', 'true');
      setFmField('status', '"rendered"');
    }
    if (ttsRes.success) {
      setFmField('tts_audio', JSON.stringify(`/images/${ttsRes.filename}`));
    }
    if (audioRes.success) {
      setFmField('audio_engine', JSON.stringify(audioRes.engine));
      setFmField('media_enriched', 'true');
    }

    // Ensure client scripts are injected at top of body
    const needsScoreRenderer = audioRes.success || /abc-score-sheet/i.test(body);
    let scriptsPrefix = '';
    if (!body.includes('/chroma-drift.js')) {
      scriptsPrefix += `<script src="/chroma-drift.js" type="module"></script>\n`;
    }
    if (needsScoreRenderer && !body.includes('/score-renderer.js')) {
      scriptsPrefix += `<script src="/score-renderer.js" type="module"></script>\n`;
    }
    if (scriptsPrefix) {
      body = `${scriptsPrefix}\n${body.trim()}`;
    }

    const updatedMarkdown = `---\n${fmLines.join('\n')}\n---\n\n${body.trim()}\n`;
    fs.writeFileSync(filePath, updatedMarkdown, 'utf8');

    const completedParts = [
      firstImageUrl ? `${engineLabel} imagery` : null,
      ttsRes.success ? 'Kokoro TTS' : null,
      audioRes.success ? audioRes.engine : null
    ].filter(Boolean).join(', ');
    console.log(`✅ Updated ${file} with ${completedParts}.\n`);
    processedCount++;
  }

  if (processedCount > 0) {
    await freeComfyVRAM();
  }
}

main().catch(err => {
  console.error("Fatal error in verse-render:", err);
  process.exit(1);
});
