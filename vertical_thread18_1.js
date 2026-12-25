// vertical_thread18_1.js
// Fast-default, dual-engine, dual-ledger Sourceverse thread pipeline aligned with model-registry.js.
// Defaults with NO switches:
//   - Text   : Gemini (DEFAULT_GEMINI_MODEL -> gemini-helium) with GEMINI_SAFETY_BLOCK_NONE
//              writing to fresh ledger gemini_thread_ledger.json (Grok keeps cumulative_thread_model.json)
//   - Image  : Krea 2 Turbo (run_krea.js)
//   - Music  : YuE2 3B (run_yue.js)
//   - Video  : OFF (opt-in via --ltx / --video / --t2v / --gemini-video)
//   - TTS    : OFF (opt-in via --kokoro / --tts, or auto-enabled with --kokoro-cover)

import path from 'path';
import fs from 'fs/promises';
import { existsSync, copyFileSync } from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import { execFile, execSync, spawnSync } from 'child_process';
import util from 'util';
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GROK_MODEL,
  resolveModelFromArgs,
  callGeminiText
} from './model-registry.js';

const execFileAsync = util.promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// =========================================================================
// 1. CONSTANTS & PATHS
// =========================================================================
const MAX_CANONICAL_HYPOTHESES = 2;
const MAX_AI_HYPOTHESES = 2;

const PROMPTS_DIR = path.join(__dirname, 'prompts-dramatic-v7');
const CANONICAL_HYPOTHESES_DIR = path.join(__dirname, 'canonical-hypotheses');
const CANONICAL_HYPOTHESES_FILE = path.join(__dirname, 'canonical-hypotheses.json');
const DEFAULT_REF_POOL_DIR = path.join(__dirname, 'ref_audio_pool');
const PROMPT_STATE_FILE = path.join(__dirname, '.prompt_state.json');
const VOICE_STATE_FILE = path.join(__dirname, '.voice_state.json');

const POSTS_DIR = 'posts';
const IMAGES_DIR = 'images';
const ASTRO_PUBLIC_IMAGES_DIR = path.join(process.cwd(), 'site/public/images');
const X_DIR = './x';

// Isolated Knowledge Bases: Grok keeps cumulative_thread_model.json untouched;
// Gemini writes to its own fresh ledger.
const GROK_LEDGER_PATH = 'cumulative_thread_model.json';
const GEMINI_LEDGER_PATH = 'gemini_thread_ledger.json';
const LOCAL_LEDGER_PATH = 'local_thread_ledger.json';

const MAX_CHARS_BY_PROVIDER = {
  gemini: 1900000,
  xai: 50000,
  local: 32000
};

const VOICE_CYCLE = [
  'Bass-Baritone male vocals',
  'Mezzo-Soprano female vocals',
  'Lyric Tenor male vocals',
  'Dramatic Soprano female vocals'
];

const RAW_ACE_STYLES = [
  "Acid House", "Acid Techno", "Afro House", "Afro Tech", "Afrobesats", "Alternative / Indie", "Alternative Rock", "Amapiano", "Ambient", "Ambient Techno", "Americana", "Andean Music", "Arrocha", "Axe", "Bachata", "Banda Music", "Bass House", "Bassline", "Big Room", "Bluegrass", "Blues", "Bolero", "Bossa Nova", "Bounce", "Brazilian Bass", "Brazilian Popular Music", "Breakbeat", "Breakcore", "Brega", "Brega Funk", "Brega Funk (Recife)", "Brostep", "Celtic Folk", "Children", "Chillhop", "Chillstep", "Chillwave", "Choro", "City Pop", "Classical", "Coldwave", "Corridos", "Country", "Coupe Decale", "Cuarteto", "Cumbia", "Cyber-Punk", "Cyberpunk", "Dance", "Dancehall", "Dark Ambient", "Darkstep", "Darksynth", "Darkwave", "Deep House", "Dembow", "Detroit Techno", "Disco", "Downtempo", "Dream Pop", "Drill Funk", "Drone", "Drum and Bass", "Drumstep", "Dubstep", "Dubstep (Deep)", "Electro", "Electro House", "Electro-Funk", "Electro-Jazz", "Electro-Swing", "Electroacoustic", "Electroclash", "Electronic", "Electronica", "Electropop", "Emocore", "Eurobeat", "Eurodance", "Experimental", "Experimental Electronic", "Fado", "Flamenco / Bulerias", "Folk", "Forro", "Forró Eletrônico", "French House", "Funk", "Future Bass", "Future Funk", "Future Garage", "Future Rave", "Futurepop", "G-House", "Gabber", "Glitch", "Glitch Hop", "Goa Trance", "Gospel / Religious", "Gothic", "Gqom", "Grime", "Grunge", "Guarania", "Hands Up", "Hard Rock", "Hardcore", "Hardstyle", "Hardtechno", "Heavy Metal", "Highlife", "Hip Hop / Rap", "House", "Hybrid Trap", "Hyperpop", "IDM", "Indie Folk", "Industrial", "Industrial Techno", "Instrumental", "International Funk", "Irish Folk", "Italo Disco", "J-Pop / J-Rock", "Jazz", "Jersey Club", "Jovem Guarda", "Juke / Footwork", "Jungle", "K-Pop", "Kizomba", "Kuduro", "Liquid Drum and Bass", "Liquid Funk", "Lo-Fi Hip Hop", "Lofi House", "Mambo", "Marches / Anthems", "Mariachi", "Math Rock", "Melodic Techno", "Merengue", "Metal", "Micro House", "Microhouse", "Midwest Emo", "Minimal / Deep Tech", "Minimal Techno", "Moombahton", "Nativist Folk", "Neurofunk", "New Age", "New Retro Wave", "New Wave", "Nu-Funk", "Old Guard Samba", "Organic House", "Pagode", "Pagotrap", "Philly Soul", "Phonk", "Phonk House", "Piseiro", "Pop", "Pop Rock", "Post-Hardcore", "Post-Punk", "Post-Rock", "Power-Pop", "Progressive Electronic", "Progressive House", "Progressive Rock", "Psychedelia", "Psytrance", "Punk Rap / Emo Rap", "Punk Rock", "R&B", "Ragga Jungle", "Ranchera", "Rave", "Reggae", "Reggaeton", "Regional", "Retrowave", "Riddim", "Rock", "Rock and Roll", "Rockabilly", "Romantic", "Salsa", "Samba", "Samba Enredo", "Schranz", "Sertanejo", "Sertanejo Universitário", "Shoegaze", "Ska", "Soft Rock", "Soul", "Soulful House", "Surf Music", "Synthpop", "Synthwave", "Synthwave-Darkwave", "Tango", "Tech House", "Tech Trance", "Tech-Funk", "Techno", "Technopop", "Trance", "Trap", "Trip Hop", "Trova", "Turreo RKT", "UK Drill", "UK Garage", "Uplifting Trance", "Vallenato", "Vapor-Trap", "Vaporwave", "Vocal Trance", "Wave", "World Music", "Xote", "Zamba", "Zouk", "Zouk Bass"
];
const EXCLUDED_STYLES = [];

const EARLY_MUSIC_REF_RE = /(tpgettys|bwv|hwv|twv|\brv\d|bach|handel|vivaldi|telemann|baroque|renaissance|early|lute|choir|aria|cantata|harpsichord|madrigal|consort|gamba|recorder|dowland|purcell|byrd|gibbons|coprario|hilton|ravenscroft|hingeston|oswald)/i;
const ELECTRONIC_TAG_RE = /(synth|techno|house|electro|industrial|dubstep|trap|trance|edm|cyber|rave|phonk|glitch|ambient techno|darkwave|vapor|drum and bass|dnb|acid|breakcore|gabber|trip hop)/i;

// =========================================================================
// 2. CLI ARGUMENT PARSING & MODEL-REGISTRY RESOLUTION
// =========================================================================
const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: bun vertical_thread18_1.js [options]

Defaults (zero switches):
  Text   : ${DEFAULT_GEMINI_MODEL} (Gemini via model-registry.js, safety=BLOCK_NONE)
  Ledger : ${GEMINI_LEDGER_PATH}
  Image  : Krea 2 Turbo (run_krea.js)
  Music  : YuE2 3B (run_yue.js)
  Video  : OFF (skipped for speed; opt-in with --ltx / --video / --t2v / --gemini-video)
  TTS    : OFF (skipped by default; opt-in with --kokoro / --tts)

Text Generation Engine (model-registry.js):
  --gemini                   Use default Gemini (${DEFAULT_GEMINI_MODEL}) + fresh ledger (${GEMINI_LEDGER_PATH})
  --grok                     Use xAI Grok (${DEFAULT_GROK_MODEL}) + legacy ledger (${GROK_LEDGER_PATH})
  --helium | --4-hydrogen | --4-argon | --4-neon | --3.8-flash | --3.5-lite | --12b | --e4b
  --model=<id>               Explicit model ID override from model-registry.js
  --thinking=<level>         Gemini thinking level: minimal | low | medium | high | xhigh

Knowledge Base & Paradigm Seeding:
  --thread=<tN>              Process a single ./x/t* folder
  --no-memory                Stateless run (do not read or write any thread ledger)
  --ledger=<file>            Override knowledge base JSON path
  --idea="<text>"            Inject an explicit conjecture/paradigm string
  --idea-file=<path>         Seed paradigm from a file or Epistemic Balladeer .md export (alias: --seed=<path>)
  --canonical | --fortune | --limericks

Media Backends & Toggles:
  --krea (default) | --lens | --qwen | --z-turbo | --t2i <model>   Local ComfyUI image engine
  --gemini-image | --grok-imagine                                  Cloud image backend
  --no-image                                                       Skip image generation
  --yue2 (default) | --acestep (or --ace-step, --ace)              Music engine
  --no-music (or --no-song)                                        Skip music generation
  --ltx (or --video) | --t2v | --gemini-video                      Opt-in video generation (OFF by default)
  --no-video (or --no-ltx)                                         Explicitly keep video OFF
  --kokoro (or --tts)                                              Opt-in Kokoro TTS recitation (OFF by default)
  --no-tts (or --no-kokoro)                                        Explicitly keep Kokoro TTS OFF
  --ref-audio[=<file|dir>]                                         Reference audio file or pool directory
  --early-music                                                    Force Early Music sung ballad conditioning
  --yue-cfg=N | --cfg=N | --ref-pocket | --raw-audio | --no-promote-vocals | --no-mid-break
  --intro-systems=N | --cot=MODE | --kokoro-cover | --speech-first | --duration=128`);
  process.exit(0);
}

function getFlagValue(prefixes) {
  const list = Array.isArray(prefixes) ? prefixes : [prefixes];
  for (const prefix of list) {
    const eqArg = args.find(a => a.startsWith(`${prefix}=`));
    if (eqArg) return eqArg.split('=').slice(1).join('=').trim();
    const idx = args.indexOf(prefix);
    if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('-')) {
      return args[idx + 1].trim();
    }
  }
  return null;
}

function resolveLedgerPath(modelSpec) {
  const override = getFlagValue(['--ledger', '--memory-file']);
  if (override) return override;
  if (modelSpec.provider === 'xai') return GROK_LEDGER_PATH;
  if (modelSpec.provider === 'local') return LOCAL_LEDGER_PATH;
  return GEMINI_LEDGER_PATH;
}

function resolveImageBackend(argv = args) {
  let backend = 'krea'; // Default: Krea 2 Turbo
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-image') { backend = 'none'; continue; }
    if (arg === '--krea' || arg === '--krea2') { backend = 'krea'; continue; }
    if (arg === '--lens') { backend = 'lens'; continue; }
    if (arg === '--qwen') { backend = 'qwen'; continue; }
    if (arg === '--z-turbo' || arg === '--zturbo' || arg === '--z_turbo') { backend = 'z_turbo'; continue; }
    if (arg === '--gemini-image') { backend = 'gemini-image'; continue; }
    if (arg === '--grok-imagine') { backend = 'grok-imagine'; continue; }

    let t2iVal = null;
    if (arg.startsWith('--t2i=')) t2iVal = arg.split('=').slice(1).join('=').trim().toLowerCase();
    else if ((arg === '--t2i' || arg === '-t') && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      t2iVal = argv[++i].trim().toLowerCase();
    }
    if (t2iVal) {
      if (['krea', 'krea2', 'krea-2'].includes(t2iVal)) backend = 'krea';
      else if (t2iVal === 'lens') backend = 'lens';
      else if (['qwen', 'qwen-image', 'qwen2.1'].includes(t2iVal)) backend = 'qwen';
      else if (['zturbo', 'z-turbo', 'z_turbo'].includes(t2iVal)) backend = 'z_turbo';
      else backend = t2iVal;
    }
  }
  return backend;
}

function resolveMusicBackend(argv = args) {
  let backend = 'yue2'; // Default: YuE2 3B
  for (const arg of argv) {
    if (arg === '--no-music' || arg === '--no-song') backend = 'none';
    else if (arg === '--yue' || arg === '--yue2') backend = 'yue2';
    else if (arg === '--acestep' || arg === '--ace-step' || arg === '--ace') backend = 'acestep';
  }
  return backend;
}

function resolveVideoBackend(argv = args) {
  let backend = 'none'; // Default: OFF for speed
  let isT2V = false;
  for (const arg of argv) {
    if (arg === '--no-video' || arg === '--no-ltx') {
      backend = 'none';
      isT2V = false;
    } else if (arg === '--ltx' || arg === '--video') {
      backend = 'ltx';
    } else if (arg === '--t2v') {
      backend = 'ltx';
      isT2V = true;
    } else if (arg === '--gemini-video') {
      backend = 'gemini-video';
      isT2V = false;
    }
  }
  return { backend, isT2V };
}

function resolveKokoroEnabled(argv = args) {
  let enabled = false; // Default: OFF
  for (const arg of argv) {
    if (arg === '--no-tts' || arg === '--no-kokoro') enabled = false;
    else if (arg === '--tts' || arg === '--kokoro' || arg === '--kokoro-cover') enabled = true;
  }
  return enabled;
}

const activeModelSpec = resolveModelFromArgs(args, DEFAULT_GEMINI_MODEL);
const activeLedgerPath = resolveLedgerPath(activeModelSpec);
const imageBackend = resolveImageBackend(args);
const musicBackend = resolveMusicBackend(args);
const videoConfig = resolveVideoBackend(args);
const enableKokoro = resolveKokoroEnabled(args);

const flags = {
  noMemory: args.includes('--no-memory'),
  imageBackend,
  musicBackend,
  videoBackend: videoConfig.backend,
  forceT2V: videoConfig.isT2V,
  enableKokoro,
  useYue: musicBackend === 'yue2',
  useLimericks: args.includes('--limericks'),
  useCanonical: args.includes('--canonical'),
  useFortune: args.includes('--fortune'),
  useEarlyMusic: args.includes('--early-music'),
  useRefPocket: args.includes('--ref-pocket'),
  useRawAudio: args.includes('--raw-audio'),
  noPromoteVocals: args.includes('--no-promote-vocals'),
  noMidBreak: args.includes('--no-mid-break'),
  useKokoroCover: args.includes('--kokoro-cover') && enableKokoro,
  speechFirst: args.includes('--speech-first'),
  introSystemsOverride: getFlagValue('--intro-systems'),
  cotOverride: getFlagValue('--cot'),
  customIdea: getFlagValue('--idea'),
  ideaFile: getFlagValue(['--idea-file', '--seed']),
  targetThread: getFlagValue('--thread'),
  hasDurationArg: Boolean(getFlagValue('--duration')),
  generationDuration: parseInt(getFlagValue('--duration') || '128', 10) || 128
};

const rawRefArg = args.find(a => /^--?ref-audio(=|$)/i.test(a));
const refAudioSetting = rawRefArg
  ? (rawRefArg.includes('=') ? rawRefArg.split('=').slice(1).join('=').trim() : 'pool')
  : null;

const rawYueCfg = getFlagValue(['--yue-cfg', '--cfg']);
const yueCfgOverride = rawYueCfg !== null && !Number.isNaN(parseFloat(rawYueCfg))
  ? parseFloat(rawYueCfg)
  : null;

// Lazily validate only the API keys required for this run
const GEMINI_API_KEY = process.env.GEMINI_API_KEY1 || process.env.GEMINI_API_KEY || '';
if (activeModelSpec.provider === 'xai' && !process.env.XAI_API_KEY) {
  throw new Error(`XAI_API_KEY missing for ${activeModelSpec.id}`);
}
if (activeModelSpec.provider === 'gemini' && !GEMINI_API_KEY) {
  throw new Error(`GEMINI_API_KEY1 (or GEMINI_API_KEY) missing for ${activeModelSpec.id}`);
}
if ((flags.imageBackend === 'gemini-image' || flags.videoBackend === 'gemini-video') && !GEMINI_API_KEY) {
  throw new Error('GEMINI_API_KEY1 (or GEMINI_API_KEY) missing for Gemini cloud media');
}
if (flags.imageBackend === 'grok-imagine' && !process.env.XAI_API_KEY) {
  throw new Error('XAI_API_KEY missing for --grok-imagine');
}

// =========================================================================
// 3. GENERAL UTILITIES & FILE HELPERS
// =========================================================================
const slugify = (t) =>
  (t || '').toString().toLowerCase().replace(/\s+/g, '-').replace(/[^\w\-]+/g, '').replace(/^-+|-+$/g, '');

function cleanVerseText(text) {
  if (!text) return '';
  return text
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/```/g, '')
    .replace(/\*\*|__|###/g, '')
    .replace(/<[^>]*>?/gm, '')
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try { await fs.unlink(filePath); } catch (_) {}
}

function mirrorToAstroPublic(srcPath, filename) {
  if (!srcPath || !filename || !existsSync(srcPath) || !existsSync(ASTRO_PUBLIC_IMAGES_DIR)) return;
  try {
    copyFileSync(srcPath, path.join(ASTRO_PUBLIC_IMAGES_DIR, filename));
  } catch (_) {}
}

async function freeComfyVRAM() {
  console.log('🧹 Releasing local ComfyUI VRAM nodes...');
  try {
    await fetch('http://127.0.0.1:8188/free', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true })
    });
  } catch (_) {}
}

async function advanceCyclicState(stateFilePath, listLength) {
  let idx = 0;
  try {
    const data = JSON.parse(await fs.readFile(stateFilePath, 'utf8'));
    idx = (Number(data.lastIndex) || 0) + 1;
  } catch (_) {}
  if (idx >= listLength || Number.isNaN(idx)) idx = 0;
  await fs.writeFile(stateFilePath, JSON.stringify({ lastIndex: idx }), 'utf8');
  return idx;
}

function getShuffledAceStyles() {
  const filtered = RAW_ACE_STYLES.filter(style => !EXCLUDED_STYLES.includes(style));
  for (let i = filtered.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [filtered[i], filtered[j]] = [filtered[j], filtered[i]];
  }
  return filtered.join(', ');
}

// =========================================================================
// 4. REFERENCE AUDIO POOL RESOLUTION
// =========================================================================
async function collectPoolAudioFiles(rootDir, maxDepth = 2, depth = 0) {
  let results = [];
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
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

async function resolveReferenceAudio(refArgValue) {
  let targetPoolDir = DEFAULT_REF_POOL_DIR;

  if (refArgValue && !['true', 'pool', 'auto'].includes(refArgValue)) {
    try {
      const stats = await fs.stat(refArgValue);
      if (stats.isFile()) {
        console.log(`\n🎧 [Ref-Audio] Explicit anchor audio track locked: ${path.basename(refArgValue)}\n`);
        return refArgValue;
      }
      if (stats.isDirectory()) {
        targetPoolDir = refArgValue;
        console.log(`🎧 [Ref-Audio Pool] Custom directory: ${targetPoolDir}`);
      }
    } catch {
      console.warn(`⚠️ Path not found (${refArgValue}). Falling back to default pool.`);
    }
  }

  try {
    await fs.mkdir(targetPoolDir, { recursive: true });
    const audioPaths = await collectPoolAudioFiles(targetPoolDir, 2);
    if (audioPaths.length > 0) {
      const chosenPath = audioPaths[Math.floor(Math.random() * audioPaths.length)];
      const relChosen = path.relative(targetPoolDir, chosenPath);
      console.log(`\n======================================================================`);
      console.log(`🎧 [REF-AUDIO POOL] ANCHOR REFERENCE CONDITIONING SELECTED:`);
      console.log(`   👉 Selected File : ${relChosen} (from ${audioPaths.length} pool track(s))`);
      console.log(`   👉 Pool Directory: ${targetPoolDir}`);
      console.log(`======================================================================\n`);
      return chosenPath;
    }
    console.log(`\nℹ️ [Ref-Audio Pool] Directory is empty (${targetPoolDir}). Running unconditioned.\n`);
  } catch (err) {
    console.warn(`⚠️ Error reading ref-audio pool: ${err.message}`);
  }
  return null;
}

// =========================================================================
// 5. PROMPTS, HYPOTHESES & DUAL-LEDGER MEMORY ENGINE
// =========================================================================
async function loadPrompts() {
  const files = (await fs.readdir(PROMPTS_DIR)).filter(f => f.endsWith('.json')).sort();
  const available = [];
  for (const file of files) {
    const p = JSON.parse(await fs.readFile(path.join(PROMPTS_DIR, file), 'utf8'));
    if (!p.system || !p.chat) continue;
    const style = p.style?.[Math.floor(Math.random() * p.style.length)] || '';
    const poet = p.poet?.[Math.floor(Math.random() * p.poet.length)] || '';
    const repl = (s) => s.replace(/\[\[style]]/g, style).replace(/\[\[poet]]/g, poet);
    available.push({
      name: path.basename(file, '.json'),
      system: repl(p.system),
      chat: repl(p.chat),
      artisticMode: p.artisticMode || 'traditional'
    });
  }
  return available;
}

function classifyDomain(richContextBlock) {
  const cleanText = richContextBlock
    .replace(/alexa science space environment wildlife/gi, '')
    .replace(/sections? titles|nav-menu|sign in/gi, '');

  if (/\b(trump|election|political|politics|senate|midterm|democrat|republican|vandal|aoc|musk|elon|capitalism|capitalist|journalism|journalist|newsroom|media|scandal|huckabee|free beacon|national review|wsj|opinion)\b/i.test(cleanText)) {
    return 'political';
  }
  if (/\b(quantum|galaxy|science|physics|nuclear|atoms|ion|thorium|lattice|clock|cosmology)\b/i.test(cleanText)) {
    return 'scientific';
  }
  if (/\b(art|music|baroque|bach|harpsichord|cantata|aria|theatrical|canvas|poem|poetry|sonnet)\b/i.test(cleanText)) {
    return 'artistic';
  }
  return 'technological';
}

function isStrongHypothesis(claim) {
  if (!claim || typeof claim !== 'string') return false;
  const trimmed = claim.trim();
  if (trimmed.length < 120) return false;
  if (/no new|no hypothesis/i.test(trimmed)) return false;
  if (/institutional gatekeeping|ai-origin cinema|dropped project|narrative containment/i.test(trimmed)) {
    return false;
  }
  return true;
}

function deduplicateAndFilterHypotheses(hypotheses, ledger, maxItems = 4) {
  if (!hypotheses?.length) return [];

  const normalize = (t) => t.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const jaccard = (a, b) => {
    const setA = new Set(a.split(' '));
    const setB = new Set(b.split(' '));
    const inter = [...setA].filter(x => setB.has(x)).length;
    const union = new Set([...setA, ...setB]).size;
    return union === 0 ? 0 : inter / union;
  };

  const recentHistory = (ledger?.predictionHistory || [])
    .slice(-25)
    .map(h => normalize(h.hypothesis || ''));

  const seen = [];
  const result = [];

  for (const h of hypotheses) {
    if (!h.claim || h.claim.length < 25) continue;
    const norm = normalize(h.claim);

    if (seen.some(existing => jaccard(norm, existing) > 0.65)) continue;
    if (recentHistory.some(recent => jaccard(norm, recent) > 0.70)) continue;
    if (/institutional gatekeeping|ai-origin cinema|dropped project|narrative containment|de-facto veto/i.test(h.claim) && result.length > 0) {
      continue;
    }

    seen.push(norm);
    result.push(h);
    if (result.length >= maxItems) break;
  }
  return result;
}

async function loadCanonicalHypotheses(domain) {
  let canonicalHyps = [];
  try {
    const files = await fs.readdir(CANONICAL_HYPOTHESES_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const content = JSON.parse(await fs.readFile(path.join(CANONICAL_HYPOTHESES_DIR, file), 'utf8'));
      if (Array.isArray(content.hypotheses)) canonicalHyps.push(...content.hypotheses);
    }
  } catch (_) {
    try {
      const unified = JSON.parse(await fs.readFile(CANONICAL_HYPOTHESES_FILE, 'utf8'));
      if (Array.isArray(unified.hypotheses)) canonicalHyps = unified.hypotheses;
    } catch (_) {}
  }

  const domainLower = (domain || '').toLowerCase();
  return canonicalHyps.filter(h => {
    const hd = (h.domain || '').toLowerCase();
    return hd === domainLower || hd === 'general';
  });
}

async function loadAndMergeHypotheses(domain, ledger, isTraditional = false, includeCanonical = false) {
  let selectedCanonical = [];
  let selectedAI = [];

  if (includeCanonical) {
    const filtered = await loadCanonicalHypotheses(domain);
    if (isTraditional || filtered.length <= MAX_CANONICAL_HYPOTHESES) {
      selectedCanonical = filtered.slice(0, MAX_CANONICAL_HYPOTHESES);
    } else {
      selectedCanonical = filtered
        .map(h => ({ h, sort: Math.random() }))
        .sort((a, b) => a.sort - b.sort)
        .slice(0, MAX_CANONICAL_HYPOTHESES)
        .map(item => item.h);
    }
  }

  if (ledger?.predictionHistory?.length) {
    const validEntries = ledger.predictionHistory.filter(e => e.hypothesis && e.hypothesis.length > 25);
    if (isTraditional) {
      selectedAI = validEntries.slice(-1).map(entry => ({
        id: entry.id || `ai-${Date.now()}`,
        claim: entry.hypothesis,
        source: 'ai'
      }));
    } else {
      const candidates = validEntries.slice(-MAX_AI_HYPOTHESES).map(entry => ({
        id: entry.id || `ai-${Date.now()}`,
        claim: entry.hypothesis,
        source: 'ai'
      }));
      selectedAI = deduplicateAndFilterHypotheses(candidates, ledger, MAX_AI_HYPOTHESES);
    }
  }

  return [
    ...selectedCanonical.map(h => ({ ...h, source: 'canonical' })),
    ...selectedAI
  ];
}

function createEmptyLedger(modelSpec) {
  const base = { dramaticPlays: {}, predictionHistory: [], narrativeArcs: {} };
  if (modelSpec.provider === 'xai') return base;
  return {
    ledger: path.basename(activeLedgerPath, '.json'),
    provider: modelSpec.provider,
    createdAt: new Date().toISOString(),
    lastModelUsed: modelSpec.id,
    ...base
  };
}

async function loadThreadLedger(ledgerPath, modelSpec) {
  const empty = createEmptyLedger(modelSpec);
  try {
    const parsed = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));
    return {
      ...empty,
      ...parsed,
      dramaticPlays: parsed.dramaticPlays || {},
      predictionHistory: parsed.predictionHistory || [],
      narrativeArcs: parsed.narrativeArcs || {}
    };
  } catch (_) {
    return empty;
  }
}

async function commitThreadLedger(ledgerPath, modelSpec, domain, nextActNumber, folder, parsed, activeHypotheses) {
  const ledger = await loadThreadLedger(ledgerPath, modelSpec);
  const nowIso = new Date().toISOString();
  const isLegacyGrok = ledgerPath === GROK_LEDGER_PATH && modelSpec.provider === 'xai';

  if (!isLegacyGrok) {
    ledger.lastModelUsed = modelSpec.id;
    ledger.lastUpdated = nowIso;
  }

  if (!ledger.narrativeArcs[domain]) {
    ledger.narrativeArcs[domain] = { currentArc: '', lastUpdated: '', forecastHistory: [] };
  }
  const arc = ledger.narrativeArcs[domain];

  if (parsed.narrative_synthesis && parsed.narrative_synthesis.trim().length > 50) {
    const combined = `${arc.currentArc}\n\n${parsed.narrative_synthesis.trim()}`.trim();
    arc.currentArc = combined.length > 4500 ? combined.slice(-4200) : combined;
    arc.lastUpdated = nowIso;
    console.log(`📖 Narrative arc updated for [${domain}]`);
  }

  let forecastAppended = false;
  if (parsed.forecast && parsed.forecast.trim().length > 40) {
    if (!arc.forecastHistory) arc.forecastHistory = [];
    const forecastText = parsed.forecast.trim();
    const benchmarkMatch = forecastText.match(/\*\*Benchmark\*\*\s*—\s*(.+?)(?=\n\*\*|$)/s);
    const triggerMatch   = forecastText.match(/\*\*Trigger Condition\*\*\s*—\s*(.+?)(?=\n\*\*|$)/s);
    const vectorMatch    = forecastText.match(/\*\*Expected Vector\*\*\s*—\s*(.+?)(?=\n|$)/s);

    arc.forecastHistory.push({
      act: nextActNumber,
      timestamp: nowIso,
      ...(isLegacyGrok ? {} : { modelUsed: modelSpec.id }),
      forecast: forecastText,
      benchmark: benchmarkMatch ? benchmarkMatch[1].trim() : null,
      trigger: triggerMatch ? triggerMatch[1].trim() : null,
      expectedVector: vectorMatch ? vectorMatch[1].trim() : null
    });

    if (arc.forecastHistory.length > 8) {
      arc.forecastHistory = arc.forecastHistory.slice(-8);
    }
    arc.lastUpdated = nowIso;
    forecastAppended = true;
  }

  if (!ledger.dramaticPlays[domain]) ledger.dramaticPlays[domain] = [];
  ledger.dramaticPlays[domain].push({
    thread: folder,
    act: nextActNumber,
    timestamp: nowIso,
    ...(isLegacyGrok ? {} : { modelUsed: modelSpec.id }),
    chorusSnapshot: '',
    activeHypothesesSnapshot: (activeHypotheses || []).map(h => ({
      source: h.source,
      id: h.id || 'exploratory',
      summary: h.claim ? h.claim.substring(0, 120) : ''
    }))
  });

  if (parsed.hypothesis && isStrongHypothesis(parsed.hypothesis)) {
    ledger.predictionHistory.push({
      timestamp: nowIso,
      actRef: nextActNumber,
      domain,
      ...(isLegacyGrok ? {} : { modelUsed: modelSpec.id }),
      hypothesis: parsed.hypothesis.trim()
    });
  }

  await fs.writeFile(ledgerPath, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  console.log(`💾 Ledger state committed to ${ledgerPath}`);
  return forecastAppended;
}

function buildNarrativeContext(domain, ledger) {
  const arc = ledger.narrativeArcs?.[domain];
  if (!arc) {
    return { context: 'Initial act of the narrative trajectory.', injected: 0 };
  }

  let context = `--- HISTORICAL RECORD MEMORY LAYERS ---\n${arc.currentArc || ''}\n\n`;
  context += `CRITICAL RUNTIME INSTRUCTION: Treat the historical records above strictly as background baseline. You are forbidden from repeating their specific phrasing, thematic metaphors, or titles.\n\n`;

  let injected = 0;
  if (arc.forecastHistory?.length) {
    const recent = arc.forecastHistory.slice(-2);
    context += '--- RECENT UNRESOLVED PREDICTIVE TELEMETRY ---\n';
    for (const f of recent) {
      const shortForecast = f.forecast.length > 220 ? `${f.forecast.substring(0, 217)}...` : f.forecast;
      context += `Act ${f.act} Trajectory Projection: ${shortForecast}\n`;
    }
    injected = recent.length;
    console.log(`   📜 Isolated Context: Injected ${injected} historical telemetry metric(s) into stream.`);
  }

  return { context, injected };
}

async function resolveParadigmInjection(domain, nextActNumber) {
  if (flags.ideaFile) {
    let rawSeed = (await fs.readFile(flags.ideaFile, 'utf8')).trim();
    // Strip YAML front matter if seeded directly from an Epistemic Balladeer .md export
    rawSeed = rawSeed.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim();
    if (rawSeed.length > 3500) rawSeed = rawSeed.slice(0, 3500).trim() + '\n[Seed Truncated]';
    return {
      payload: rawSeed,
      mode: `SEEDED FILE PARADIGM [${path.basename(flags.ideaFile)}]`
    };
  }

  if (flags.customIdea) {
    return { payload: flags.customIdea, mode: 'DIRECT INJECTED IDEA PARADIGM' };
  }

  if (flags.useLimericks) {
    try {
      return {
        payload: execSync('fortune limericks', { encoding: 'utf8' }).trim(),
        mode: 'SYSTEM LIMERICK SUBVERSION ACTIVE'
      };
    } catch {
      console.warn('   ⚠️ Scriptorium Alert: fortune limericks execution failed.');
    }
  } else if (flags.useCanonical) {
    const canonicalClaims = await loadCanonicalHypotheses(domain);
    if (canonicalClaims.length > 0) {
      const chosen = canonicalClaims[Math.floor(Math.random() * canonicalClaims.length)];
      console.log(`🔥 [CANONICAL] Ingested Hypothesis Active for Act ${nextActNumber}: [${chosen.id || 'exploratory'}]`);
      return {
        payload: chosen.claim,
        mode: `CANONICAL SYSTEM LOG Matrix ON [Domain: ${domain.toUpperCase()}]`
      };
    }
    return runFortuneProverbFallback('CANONICAL FALLBACK: System Fortune Proverbs');
  } else if (flags.useFortune) {
    return runFortuneProverbFallback('SYSTEM FORTUNE PROVERBS ACTIVE');
  }

  return { payload: '', mode: 'CLEAN CORE RUN (No Paradigm Injection)' };
}

function runFortuneProverbFallback(modePrefix) {
  try {
    const targetDbs = ['wisdom', 'tao', 'paradoxum', 'politics'];
    const selectedDb = targetDbs[Math.floor(Math.random() * targetDbs.length)];
    const text = execSync(`fortune ${selectedDb}`, { encoding: 'utf8' }).trim().replace(/\s+/g, ' ');
    return { payload: text, mode: `${modePrefix} [File: ${selectedDb}]` };
  } catch {
    console.warn('   ⚠️ Scriptorium Alert: fortune execution failed.');
    return { payload: '', mode: 'CLEAN CORE RUN (Fortune Unavailable)' };
  }
}

// =========================================================================
// 6. UNIFIED TEXT GENERATION (VIA model-registry.js) & PARSING
// =========================================================================
async function generateText(system, user, modelSpec) {
  const maxChars = MAX_CHARS_BY_PROVIDER[modelSpec.provider] || 50000;
  const truncatedUser = user.length > maxChars
    ? `${user.substring(0, maxChars)}\n\n[Input Truncated]`
    : user;

  const craftDirective =
    modelSpec.provider === 'gemini'
      ? `\n\nPROSODIC & CANDOR DIRECTIVE: Prioritize unvarnished analytical truth, crisp comic/satirical wit, and effortless acoustic meter. Use your native metrical ear for clean stress cadence and true end-rhymes without padding or archaic filler.`
      : `\n\nEXECUTION DIRECTIVE: Prioritize unvarnished analytical truth, sharp comic/satirical wit, and natural acoustic rhythm. Compose verse directly by ear—do NOT count syllables word-by-word or draft trial versions in your internal reasoning scratchpad.`;

  const finalSystem = `${system}${craftDirective}`;

  if (modelSpec.provider === 'gemini') {
    const thinkingLvl = modelSpec.generationConfig?.thinkingConfig?.thinkingLevel || 'default';
    console.log(`🧠 Generating with Gemini [${modelSpec.id}] (thinking=${thinkingLvl}, safety=BLOCK_NONE)...`);
    const content = await callGeminiText(modelSpec.id, {
      systemInstruction: finalSystem,
      prompt: truncatedUser,
      temperature: 1.0,
      maxOutputTokens: 8192,
      thinkingLevel: modelSpec.generationConfig?.thinkingConfig?.thinkingLevel,
      timeoutMs: 120000
    });
    return { content, modelUsed: modelSpec.id };
  }

  if (modelSpec.provider === 'local') {
    const apiModel = modelSpec.apiModel || modelSpec.id;
    console.log(`🧠 Generating with local llama.cpp [${apiModel}]...`);
    const res = await fetch('http://localhost:8080/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(120000),
      body: JSON.stringify({
        model: apiModel,
        messages: [
          { role: 'system', content: finalSystem },
          { role: 'user', content: truncatedUser }
        ],
        chat_template_kwargs: { enable_thinking: false },
        temperature: modelSpec.generationConfig?.temperature ?? 0.7,
        max_tokens: 8192
      })
    });
    if (!res.ok) throw new Error(`Local LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    const content = String(data.choices?.[0]?.message?.content || '').trim();
    if (!content) throw new Error(`Empty response from local model (${apiModel}).`);
    return { content, modelUsed: modelSpec.id };
  }

  // Provider: xai (Grok)
  const grokModel = modelSpec.id || DEFAULT_GROK_MODEL;
  console.log(`🧠 Generating with Grok [${grokModel}]...`);
  const res = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.XAI_API_KEY}`
    },
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({
      model: grokModel,
      messages: [
        { role: 'system', content: finalSystem },
        { role: 'user', content: truncatedUser }
      ],
      temperature: 1.0,
      reasoning_effort: modelSpec.generationConfig?.reasoning_effort || 'low',
      max_tokens: 8192
    })
  });

  const bodyText = await res.text();
  let data = {};
  try { data = JSON.parse(bodyText); } catch { data = {}; }

  const choice = data.choices?.[0];
  const msg = choice?.message || {};
  const content = String(msg.content || '').trim();

  if (/(can'?t|cannot|unable to|won'?t)\s+(help|comply|generate|create|assist)|content.?policy|against (my|the) (guidelines|policies)/i.test(content.slice(0, 400))) {
    console.error(`🚫 Grok refusal — aborting. ${content.slice(0, 280)}`);
    process.exit(1);
  }

  const finish = choice?.finish_reason || choice?.native_finish_reason || '';
  const refusal =
    data.error?.message ||
    data.error ||
    msg.refusal ||
    (!res.ok && `HTTP ${res.status}: ${bodyText.slice(0, 400)}`) ||
    (finish && !/^stop$/i.test(finish) && `finish_reason=${finish}`) ||
    (!content && (msg.reasoning_content ? 'empty content (reasoning only)' : 'empty content')) ||
    '';

  if (refusal || !content) {
    console.error(`🚫 Grok refusal — aborting. ${String(refusal || 'empty Grok content').slice(0, 500)}`);
    process.exit(1);
  }

  return { content, modelUsed: grokModel };
}

function parseUnifiedOutput(text) {
  const sections = {
    verse: '',
    forecast: '',
    hypothesis: '',
    hypothesis_limerick: '',
    diagram: '',
    narrative_synthesis: '',
    image: '',
    t2v: '',
    music: ''
  };
  let current = 'verse';

  for (const line of text.split('\n')) {
    const l = line.trim().toLowerCase();
    if (/^(#+|\*\*|__|-)*\s*narrative synthesis/i.test(l)) current = 'narrative_synthesis';
    else if (/^(#+|\*\*|__|-)*\s*(forecast|prediction)/i.test(l)) current = 'forecast';
    else if (/^(#+|\*\*|__|-)*\s*(hypothesis|paradigm)\s*limerick/i.test(l)) current = 'hypothesis_limerick';
    else if (/^(#+|\*\*|__|-)*\s*(semantic (architecture )?diagram|mermaid( diagram)?)/i.test(l)) current = 'diagram';
    else if (/^(#+|\*\*|__|-)*\s*(image|visual)( generation)? prompt/i.test(l)) current = 'image';
    else if (/^(#+|\*\*|__|-)*\s*(t2v|text[- ]to[- ]video|video)( generation)? prompt/i.test(l)) current = 't2v';
    else if (/^(#+|\*\*|__|-)*\s*(music|audio|song|soundtrack)( generation)? prompt/i.test(l)) current = 'music';
    else if (/^(#+|\*\*|__|-)*\s*hypothesis/i.test(l)) current = 'hypothesis';
    else if (/^(#+|\*\*|__|-)*\s*(verse|poem|poetry|spoken text|reading|dramatic verse)/i.test(l)) current = 'verse';
    else if (sections[current] !== undefined) sections[current] += `${line}\n`;
  }

  const stripMd = (s) => s.replace(/```[a-z]*\n?/gi, '').replace(/```/g, '').replace(/\*\*|__|###/g, '').trim();

  let diagram = '';
  const rawDiagram = sections.diagram.trim();
  if (rawDiagram) {
    const match = rawDiagram.match(/```(?:mermaid)?([\s\S]*?)```/i);
    if (match) diagram = `\`\`\`mermaid\n${match[1].trim()}\n\`\`\``;
    else if (rawDiagram.includes('graph ') || rawDiagram.includes('flowchart ')) {
      diagram = `\`\`\`mermaid\n${rawDiagram}\n\`\`\``;
    }
  }

  const rawMusic = sections.music.trim().replace(/```[a-z]*\n?/gi, '').replace(/```/g, '');
  const lyricsSplit = rawMusic.split(/[*_#`]*LYRICS:[*_#`]*/i);
  const metaText = lyricsSplit.length > 1 ? lyricsSplit[0] : rawMusic;
  const lyrics = (lyricsSplit.length > 1 ? lyricsSplit.slice(1).join('LYRICS:') : rawMusic).trim();

  let tags = 'Celtic Folk, Folk, Baroque lute ballad';
  const tagMatch = metaText.match(/TAGS:\s*([^\n]+)/i);
  if (tagMatch) {
    const tagArray = tagMatch[1].replace(/[*_`#]/g, '').trim().split(',').map(t => t.trim()).filter(Boolean);
    if (tagArray.length > 0) tags = tagArray.join(', ');
  }

  const durMatch = metaText.match(/DURATION:\s*(\d+)/i);

  return {
    verse: cleanVerseText(sections.verse),
    forecast: stripMd(sections.forecast),
    hypothesis: stripMd(sections.hypothesis),
    hypothesisLimerick: cleanVerseText(sections.hypothesis_limerick),
    diagram,
    narrative_synthesis: sections.narrative_synthesis.trim(),
    image: sections.image.trim(),
    t2v: sections.t2v.trim(),
    musicTags: tags,
    musicDuration: durMatch ? durMatch[1].trim() : '128',
    musicLyrics: lyrics
  };
}

function sanitizeMusicTags(rawMusicTags, assignedVoice, isEarlyMusicRun) {
  const rawTokens = (rawMusicTags || '')
    .replace(/[\[\]()]/g, '')
    .split(',')
    .map(t => t.trim())
    .filter(t => {
      if (!t) return false;
      if (/baritone|tenor|soprano|mezzo|vocals|vocal|duet|male|female|instrumental/i.test(t)) return false;
      if (isEarlyMusicRun && (/^classical$/i.test(t) || ELECTRONIC_TAG_RE.test(t))) return false;
      return true;
    });

  let matchedAce = rawTokens.filter(t => RAW_ACE_STYLES.some(s => s.toLowerCase() === t.toLowerCase()));
  let descriptive = rawTokens.filter(t => !matchedAce.includes(t));

  let cleanTags;
  if (isEarlyMusicRun) {
    const extraFolk = matchedAce.filter(t => !/^(celtic folk|folk)$/i.test(t));
    matchedAce = ['Celtic Folk', 'Folk', ...extraFolk].slice(0, 3);
    const hasEarlyDescriptor = descriptive.some(t =>
      /baroque|renaissance|early|lute|harpsichord|chamber|aria|cantata|madrigal|continuo|acoustic|harp|gamba|recorder|ballad/i.test(t)
    );
    if (!hasEarlyDescriptor) {
      descriptive = ['Baroque folk ballad', 'Renaissance lute', 'warm chamber strings', ...descriptive];
    }
    cleanTags = [...matchedAce, ...descriptive.slice(0, 3), assignedVoice];
  } else {
    if (matchedAce.length === 0) matchedAce = ['Folk', 'Americana', 'Bluegrass'];
    cleanTags = flags.useYue
      ? [...matchedAce.slice(0, 3), ...descriptive.slice(0, 2), assignedVoice]
      : [...matchedAce.slice(0, 3), assignedVoice];
  }

  return [...new Set(cleanTags)].join(', ');
}

// =========================================================================
// 7. MEDIA GENERATION WORKERS
// =========================================================================
async function runGeminiImageWithFallback(promptText, slug) {
  const filename = `img_${slug}_${Date.now()}.jpg`;
  const destPath = path.join(IMAGES_DIR, filename);

  if (GEMINI_API_KEY) {
    const targetUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite-image:generateContent?key=${GEMINI_API_KEY}`;
    try {
      console.log('\n🤖 [Cloud Track] Querying Gemini Nano Banana 2 Lite (9:16)...');
      const response = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptText }] }],
          generationConfig: {
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio: '9:16' }
          }
        })
      });

      if (!response.ok) {
        throw new Error(`Google API Gate Reject (${response.status}): ${await response.text()}`);
      }

      const data = await response.json();
      const finishReason = data.candidates?.[0]?.finishReason;
      if (finishReason && finishReason !== 'STOP') {
        throw new Error(`Inference blocked by safety rules (${finishReason})`);
      }

      const part = (data.candidates?.[0]?.content?.parts || []).find(p => p.inlineData?.data);
      if (!part) throw new Error('API returned 200 without inline image bytes.');

      await fs.writeFile(destPath, Buffer.from(part.inlineData.data, 'base64'));
      mirrorToAstroPublic(destPath, filename);
      console.log(`⚡ Cloud Render Successful: ${destPath}`);

      return {
        success: true,
        filename,
        engine: 'Gemini Nano Banana 2 Lite',
        markdown: `<p><img src="/images/${filename}" style="max-width:100%; border-radius:8px;" alt="Visual Anchor" /></p>`
      };
    } catch (cloudError) {
      console.error(`❌ Cloud Generation Failed: ${cloudError.message}`);
    }
  }

  console.log('🔄 Falling back to local Krea 2 Turbo image engine...');
  return runLocalImageGen(promptText, 'krea');
}

async function runGrokImagine(imagePrompt, slug) {
  const filename = `grok_imagine_${slug}_${Date.now()}.jpg`;
  const destPath = path.join(IMAGES_DIR, filename);
  try {
    const response = await fetch('https://api.x.ai/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.XAI_API_KEY}`
      },
      body: JSON.stringify({ model: 'grok-imagine-image', prompt: `${imagePrompt} --ar 9:16 --style raw`, n: 1 })
    });
    const data = await response.json();
    const imageUrl = data.data?.[0]?.url;
    if (imageUrl) {
      const imgRes = await fetch(imageUrl);
      await fs.writeFile(destPath, Buffer.from(await imgRes.arrayBuffer()));
      mirrorToAstroPublic(destPath, filename);
      return {
        success: true,
        filename,
        engine: 'Grok Imagine',
        markdown: `<p><img src="/images/${filename}" style="max-width:100%; border-radius:8px;" /></p>`
      };
    }
  } catch (e) {
    console.error(`❌ Grok Imagine error: ${e.message}`);
  }
  return { success: false, filename: '', engine: 'Failed', markdown: '' };
}

async function runLocalImageGen(prompt, backend = flags.imageBackend) {
  const stateFile = path.join(os.tmpdir(), `state-${Date.now()}.json`);
  const scriptMap = {
    krea: ['run_krea.js', 'Krea 2 Turbo'],
    lens: ['run_lens.js', 'Lens'],
    qwen: ['run_qwen.js', 'Qwen-Image 2.1'],
    z_turbo: ['run_z_turbo.js', 'Z-Turbo']
  };
  const [scriptFile, engineName] = scriptMap[backend] || scriptMap.krea;

  try {
    console.log(`🎨 Rendering image with ${engineName} (${scriptFile})...`);
    await fs.writeFile('prompt.txt', prompt || 'Abstract composition', 'utf8');
    await execFileAsync('bun', [scriptFile, '--state-file', stateFile]);
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const filename = state.filename;
    if (filename) mirrorToAstroPublic(path.join(IMAGES_DIR, filename), filename);

    return {
      success: Boolean(filename),
      filename: filename || '',
      engine: engineName,
      markdown: filename
        ? `<p><img src="/images/${filename}" style="max-width:100%; border-radius:8px;" alt="Visual Artifact" /></p>`
        : ''
    };
  } catch (e) {
    console.error(`Local image worker (${scriptFile}) failed: ${e.message}`);
    return { success: false, filename: '', engine: 'Failed', markdown: '' };
  } finally {
    await safeUnlink(stateFile);
    await safeUnlink('prompt.txt');
  }
}

async function runGeminiVideo(prompt, slug) {
  try {
    const startRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-generate-preview:predictLongRunning?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instances: [{ prompt: prompt || 'Cinematic wide shot' }],
          parameters: { aspectRatio: '9:16' }
        })
      }
    );
    const startData = await startRes.json();
    if (startData.error) throw new Error(startData.error.message);

    let pollData;
    while (true) {
      await new Promise(r => setTimeout(r, 10000));
      const pollRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/${startData.name}?key=${GEMINI_API_KEY}`);
      pollData = await pollRes.json();
      if (pollData.done) break;
    }

    const videoUri = pollData.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
    if (videoUri) {
      const videoRes = await fetch(videoUri, { headers: { 'x-goog-api-key': GEMINI_API_KEY } });
      const filename = `gemini_vid_${slug}_${Date.now()}.mp4`;
      const destPath = path.join(IMAGES_DIR, filename);
      await fs.writeFile(destPath, Buffer.from(await videoRes.arrayBuffer()));
      mirrorToAstroPublic(destPath, filename);
      return {
        success: true,
        filename,
        engine: 'Veo 3.1 Preview',
        markdown: `\n<p><video controls src="/images/${filename}" style="max-width: 100%; border-radius: 8px;" loop muted></video></p>\n`
      };
    }
  } catch (e) {
    console.error(`❌ Gemini Video Error: ${e.message}`);
  }
  return { success: false, filename: '', engine: 'Failed', markdown: '' };
}

async function runLocalVideoGen(videoPrompt, anchorImageName, isT2V) {
  const stateFile = path.join(os.tmpdir(), `vid-state-${Date.now()}.json`);
  try {
    const runnerArgs = ['run_ltx_video.js', '--state-file', stateFile, '--prompt', videoPrompt];
    if (isT2V || !anchorImageName) runnerArgs.push('--t2v');
    else runnerArgs.push('--image', anchorImageName);

    await execFileAsync('bun', runnerArgs);
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const filename = state.filename || path.basename(state.savedFilePath);
    if (filename) mirrorToAstroPublic(path.join(IMAGES_DIR, filename), filename);

    return {
      success: Boolean(filename),
      filename: filename || '',
      engine: 'LTX-Video',
      markdown: filename
        ? `\n<p><video controls src="/images/${filename}" style="max-width: 100%; border-radius: 8px;" loop muted></video></p>\n`
        : ''
    };
  } catch (e) {
    console.error(`Video worker failed: ${e.message}`);
    return { success: false, filename: '', engine: 'Failed', markdown: '' };
  } finally {
    await safeUnlink(stateFile);
  }
}

async function runPoetryTTS(poemText) {
  const stateFile = path.join(os.tmpdir(), `tts-state-${Date.now()}.json`);
  const poemFile = 'temp_poem.txt';
  try {
    await fs.writeFile(poemFile, poemText || 'Silence.', 'utf8');
    await execFileAsync('bun', ['run_kokoro_tts.js', '--state-file', stateFile, '--prompt-file', poemFile]);
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));

    const rawFlacPath = state.savedFilePath;
    const finalOpusFilename = state.filename.replace(/\.(flac|wav)$/, '.opus');
    const finalOpusPath = path.join(IMAGES_DIR, finalOpusFilename);

    console.log('   🎵 Applying Spatial Field and Opus compression...');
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
      engine: 'Kokoro',
      markdown: `\n<p><audio controls src="/images/${finalOpusFilename}"></audio></p>\n`
    };
  } catch (e) {
    console.error(`TTS synthesis failed: ${e.message}`);
    return { success: false, filename: '', stanzaFiles: [], engine: 'Failed', markdown: '' };
  } finally {
    await safeUnlink(stateFile);
    await safeUnlink(poemFile);
  }
}

async function stageReferenceAudioEmbed(referenceAudio) {
  if (!referenceAudio) return { refAudioName: null, refAudioMarkdown: '' };
  const refAudioName = path.basename(referenceAudio);
  const destRefPath = path.join(IMAGES_DIR, refAudioName);
  try {
    await fs.copyFile(referenceAudio, destRefPath);
    mirrorToAstroPublic(destRefPath, refAudioName);
  } catch (_) {}

  return {
    refAudioName,
    refAudioMarkdown: `\n<div class="reference-audio-embed" style="margin: 0.75rem 0 1.25rem;">
  <p style="font-size: 0.85em; margin-bottom: 4px; opacity: 0.8;">🎧 <strong>Anchor Reference Audio (${refAudioName}):</strong></p>
  <audio controls src="/images/${refAudioName}"></audio>
</div>\n`
  };
}

async function runAceStepGen(tags, lyrics, slug, duration, referenceAudio = null) {
  const stateFile = path.join(os.tmpdir(), `acestep-state-${Date.now()}.json`);
  try {
    const runnerArgs = [
      'run_acestep.js',
      '--state-file', stateFile,
      '--tags', tags,
      '--lyrics', lyrics,
      '--duration', duration.toString()
    ];

    const { refAudioName, refAudioMarkdown } = await stageReferenceAudioEmbed(referenceAudio);
    if (referenceAudio) runnerArgs.push('--ref-audio', referenceAudio);

    await execFileAsync('bun', runnerArgs);
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const rawFlacPath = state.savedFilePath;
    const modeStamp = referenceAudio ? '' : 'text_to_music_';
    const opusFilename = `acestep_${modeStamp}${slug}_${Date.now()}.opus`;
    const opusPath = path.join(IMAGES_DIR, opusFilename);

    await execFileAsync('ffmpeg', [
      '-y', '-i', rawFlacPath,
      '-af', `afade=t=out:st=${Math.max(0, duration - 5)}:d=5`,
      '-c:a', 'libopus', '-b:a', '128k', opusPath
    ]);
    mirrorToAstroPublic(opusPath, opusFilename);
    await safeUnlink(rawFlacPath);

    return {
      success: true,
      filename: opusFilename,
      duration,
      engine: 'ACE-Step 1.5',
      refAudioName: refAudioName || 'None (Unconditioned)',
      refAudioMarkdown,
      markdown: `\n<p><audio class="soundtrack-audio" controls src="/images/${opusFilename}"></audio></p>\n`
    };
  } catch (e) {
    console.error(`ACE-Step execution failed: ${e.message}`);
    return { success: false, engine: 'Failed', refAudioName: 'None', refAudioMarkdown: '', markdown: '' };
  } finally {
    await safeUnlink(stateFile);
  }
}

async function runYueGen(tags, lyrics, slug, duration, referenceAudio = null, ttsAudioPath = null, stanzaFiles = [], earlyMusicMode = false) {
  const stateFile = path.join(os.tmpdir(), `yue-state-${Date.now()}.json`);
  try {
    const runnerArgs = [
      'run_yue.js',
      '--state-file', stateFile,
      '--tags', tags,
      '--lyrics', lyrics,
      '--duration', duration.toString()
    ];

    if (earlyMusicMode) runnerArgs.push('--early-music');
    if (flags.useRefPocket) runnerArgs.push('--ref-pocket');
    if (flags.noPromoteVocals) runnerArgs.push('--no-promote-vocals');
    if (flags.noMidBreak) runnerArgs.push('--no-mid-break');
    if (flags.introSystemsOverride !== null) runnerArgs.push('--intro-systems', flags.introSystemsOverride);
    if (flags.cotOverride) runnerArgs.push('--cot', flags.cotOverride);
    if (yueCfgOverride !== null) runnerArgs.push('--cfg', yueCfgOverride.toString());

    const hasTtsGuide = Boolean(flags.useKokoroCover && ttsAudioPath && existsSync(ttsAudioPath));
    const validStanzas = flags.useKokoroCover ? (stanzaFiles || []).filter(p => p && existsSync(p)) : [];

    let { refAudioName, refAudioMarkdown } = await stageReferenceAudioEmbed(referenceAudio);
    if (referenceAudio) runnerArgs.push('--ref-audio', referenceAudio);

    if (flags.useKokoroCover && validStanzas.length > 0 && referenceAudio) {
      console.log(`🎙️ [YuE2 Cover] --kokoro-cover enabled: interleaving ${validStanzas.length} Kokoro stanzas over ducked reference.`);
      runnerArgs.push('--stanza-files', JSON.stringify(validStanzas));
      if (flags.speechFirst) runnerArgs.push('--speech-first');
    } else if (flags.useKokoroCover && hasTtsGuide) {
      console.log('🎙️ [YuE2 Cover] --kokoro-cover enabled: using pure Kokoro TTS cadence guide.');
      runnerArgs.push('--tts-audio', ttsAudioPath);
      if (!referenceAudio) refAudioName = `${path.basename(ttsAudioPath)} (Pure Kokoro Cadence Guide)`;
    } else if (referenceAudio) {
      console.log('🎶 [YuE2 Pure Musical Cover] Bypassing Kokoro interleaving (pass --kokoro-cover for spoken guide).');
    }

    spawnSync('bun', runnerArgs, { stdio: 'inherit' });

    const state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const rawFlacPath = state.savedFilePath;
    const actualDur = state.duration || duration;
    const modeStamp = (referenceAudio || hasTtsGuide) ? '' : 'text_to_music_';
    const opusFilename = `yue2_${modeStamp}${slug}_${Date.now()}.opus`;
    const opusPath = path.join(IMAGES_DIR, opusFilename);

    const yueOutputAf = flags.useRawAudio
      ? `afade=t=out:st=${Math.max(0, actualDur - 5)}:d=5`
      : `equalizer=f=3200:t=q:w=1.2:g=-2,highshelf=f=9000:g=-2,alimiter=limit=-1.2dB,afade=t=out:st=${Math.max(0, actualDur - 5)}:d=5`;

    await execFileAsync('ffmpeg', [
      '-y', '-i', rawFlacPath,
      '-af', yueOutputAf,
      '-c:a', 'libopus', '-b:a', '128k', opusPath
    ]);
    mirrorToAstroPublic(opusPath, opusFilename);
    await safeUnlink(rawFlacPath);

    return {
      success: true,
      filename: opusFilename,
      duration: actualDur,
      engine: 'YuE2 3B (BF16)',
      refAudioName: refAudioName || 'None (Unconditioned)',
      refAudioMarkdown,
      abcScore: state.abcScore || '',
      abcFilename: state.abcFilename || '',
      midiFilename: state.midiFilename || '',
      trioAbcFilename: state.trioAbcFilename || '',
      trioAbcScore: state.trioAbcScore || '',
      markdown: `\n<p><audio class="soundtrack-audio" controls src="/images/${opusFilename}"></audio></p>\n`
    };
  } catch (e) {
    console.error(`YuE2 pipeline failed: ${e.message}`);
    return { success: false, engine: 'Failed', refAudioName: 'None', refAudioMarkdown: '', markdown: '' };
  } finally {
    await safeUnlink(stateFile);
  }
}

// =========================================================================
// 8. ASTRO MARKDOWN ASSEMBLY
// =========================================================================
function buildScoreArtifactsMarkdown(audioRes) {
  if (!audioRes?.abcScore) return '';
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

${audioRes.midiFilename ? `
<div class="midi-playback-panel" style="margin-bottom: 1rem; padding: 10px 14px; background: #161b22; border: 1px solid #30363d; border-radius: 8px;">
  <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
    <span style="font-size: 0.8em; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: #8b949e;">
      Chamber Trio Arrangement (Flute, Clarinet, Piano)
    </span>
    <span style="font-size: 0.75em; color: #58a6ff;">Web Audio SoundFont</span>
  </div>
  <midi-player
    src="/images/${audioRes.midiFilename}"
    sound-font="https://storage.googleapis.com/magentadata/js/soundfonts/sgm_plus"
    style="width: 100%; display: block;">
  </midi-player>
</div>` : ''}

<div class="score-viewport-frame" style="position: relative; max-height: 580px; overflow-y: auto; overflow-x: hidden; border: 1px solid #30363d; border-radius: 8px; background: #ffffff; scroll-behavior: smooth;">
  <div class="score-playhead-tracker" style="position: absolute; left: 0; right: 0; height: 3px; background: #e63946; box-shadow: 0 0 10px #e63946, 0 0 3px #ffffff; z-index: 100; pointer-events: none; display: none; transform: translateY(-50%);">
    <span style="position: absolute; right: 8px; top: -18px; font-size: 10px; font-weight: 700; color: #e63946; background: rgba(255,255,255,0.95); padding: 1px 5px; border-radius: 3px; border: 1px solid #e63946; text-transform: uppercase;">Playing</span>
  </div>
  <div class="abc-score-sheet" id="sheet-${uniqueId}" data-abc="${encodeURIComponent(audioRes.abcScore)}" style="background: #ffffff; color: #000000; padding: 16px; box-sizing: border-box; width: 100%; cursor: pointer;"></div>
</div>

${audioRes.trioAbcScore ? `
<details style="margin-top: 1.25rem; border: 1px solid #30363d; border-radius: 8px; background: #ffffff; overflow: hidden;">
  <summary style="padding: 10px 16px; background: #161b22; color: #c9d1d9; cursor: pointer; font-weight: 600; font-size: 0.9em; user-select: none; display: flex; justify-content: space-between; align-items: center;">
    <span>🎼 View Full Chamber Trio Score (Flute, Clarinet, Piano — 4 Staves)</span>
    <span style="font-size: 0.8em; font-weight: normal; color: #8b949e;">Arrangement from MIDI</span>
  </summary>
  <div style="max-height: 580px; overflow-y: auto; overflow-x: hidden; padding: 16px; background: #ffffff;">
    <div class="abc-score-sheet" id="sheet-trio-${uniqueId}" data-abc="${encodeURIComponent(audioRes.trioAbcScore)}" style="background: #ffffff; color: #000000; width: 100%;"></div>
  </div>
</details>
` : ''}

<details style="margin-top: 1rem;">
<summary style="cursor: pointer; opacity: 0.8;">View Raw ABC Notation Plan</summary>

\`\`\`plaintext
${audioRes.abcScore}
\`\`\`

</details>
`;
}

function buildPostMarkdown({
  title, domain, nextActNumber, actualModelUsed, selPrompt, userPrompt,
  paradigm, originalThematicPoem, parsed, imgRes, vidRes, ttsRes, audioRes,
  safeMusicTagsString, finalDuration
}) {
  const postDate = new Date().toISOString();
  const providerLabel = activeModelSpec.provider === 'xai'
    ? 'Grok'
    : activeModelSpec.provider === 'local'
    ? 'Local LLM'
    : 'Gemini';

  const frontMatter = [
    `title: ${JSON.stringify(`${title} - Transmuted Pass`)}`,
    `date: "${postDate}"`,
    `pubDate: "${postDate.split('T')[0]}"`,
    `author: ${JSON.stringify(`${providerLabel} (${actualModelUsed}) + Core Single Pass Pipeline`)}`,
    `source: "thread"`,
    `domain: ${JSON.stringify(domain)}`,
    `act: ${nextActNumber}`
  ];
  if (imgRes.success) frontMatter.push(`image: "/images/${imgRes.filename}"`);
  if (vidRes.success) frontMatter.push(`video: "/images/${vidRes.filename}"`);

  const showVideoSection = flags.videoBackend !== 'none' || vidRes.success;
  const showImageSection = flags.imageBackend !== 'none' || imgRes.success;
  const showMusicSection = flags.musicBackend !== 'none' || audioRes.success;

  const navItems = [
    '- [Ongoing Narrative Arc](#ongoing-narrative-arc)',
    ...(parsed.diagram ? ['- [Semantic Architecture](#semantic-architecture)'] : []),
    '- [Primary Poetic Artifact](#primary-poetic-artifact)',
    ...(showVideoSection ? ['- [Kinetic Dynamic Video](#kinetic-dynamic-video)'] : []),
    ...(showImageSection ? ['- [Visual Anchor Representation](#visual-anchor-representation)'] : []),
    ...(showMusicSection ? ['- [Generated Musical Score](#generated-musical-score)'] : []),
    '- [Pipeline & Debug Analytics](#pipeline-and-debug-analytics)'
  ].join('\n');

  const scoreArtifactsMarkdown = buildScoreArtifactsMarkdown(audioRes);
  const ledgerDisplay = flags.noMemory ? 'Stateless (--no-memory)' : activeLedgerPath;

  return `---
${frontMatter.join('\n')}
---

<script src="/chroma-drift.js" type="module"></script>
<script src="/score-renderer.js" type="module"></script>

## Navigation
${navItems}
---

${paradigm.payload ? `
### Active Underlying Paradigm

> **Scriptorium Operational Parameter [${paradigm.mode}]:**
> ${paradigm.payload.split('\n').join('\n> ')}

${parsed.hypothesisLimerick ? `
> **Paradigm Limerick Distillation:**
> ${parsed.hypothesisLimerick.split('\n').join('\n> ')}
` : ''}

---
` : ''}

${originalThematicPoem && originalThematicPoem.length > 60 && originalThematicPoem.length < 700 ? `
### Thematic Seed

<div class="thematic-seed">
${originalThematicPoem.split('\n').map(line => line.trim() ? `<p>${line}</p>` : '').join('')}
</div>
` : ''}

## Ongoing Narrative Arc

${parsed.narrative_synthesis || '_No narrative synthesis generated this cycle._'}

${parsed.forecast && parsed.forecast.length > 30 ? `

### Forecast

${parsed.forecast}
` : ''}

${parsed.diagram ? `
---

## Semantic Architecture

${parsed.diagram}
` : ''}

---

### Primary Poetic Artifact

<div class="poetry-verse">
${parsed.verse || '_Poetic text generation unavailable._'}
</div>

${ttsRes.markdown || ''}

${showVideoSection ? `
---

### Kinetic Dynamic Video

${vidRes.markdown || '_Kinetic video tracking element skipped._'}

##### Video Generation Prompt
<blockquote>
<strong>Target Prompt Parameters:</strong> ${parsed.t2v || '_No video prompt generated._'}
</blockquote>
` : ''}

${showImageSection ? `
---

### Visual Anchor Representation

${imgRes.markdown || '_Visual anchor asset rendering unavailable._'}

##### Image Generation Prompt
<blockquote>
<strong>Target Prompt Parameters:</strong> ${parsed.image || '_No image prompt generated._'}
</blockquote>
` : ''}

${showMusicSection ? `
---

### Generated Musical Score

${audioRes.markdown || '_Generated background score audio embed is unavailable._'}

${audioRes.refAudioMarkdown || ''}

<div class="score-lyrics-card" style="margin: 1.25rem 0; background: rgba(255, 255, 255, 0.03); border: 1px solid rgba(255, 255, 255, 0.12); border-radius: 8px; padding: 1rem 1.25rem;">
  <p style="margin: 0 0 0.5rem 0; font-size: 0.9em; font-weight: 600; opacity: 0.85;">📜 Sung Lyrics & Vocal Realization:</p>
  <pre style="margin: 0; background: transparent; border: none; padding: 0; font-size: 0.88em; line-height: 1.5; max-height: 240px; overflow-y: auto;">${parsed.musicLyrics || '_No lyrical words configuration found._'}</pre>
</div>

##### Musical Score Vocal & Instrument Prompt Mapping
<blockquote>
<strong>Target Music Metadata Tags:</strong> <code>${safeMusicTagsString}</code><br>
<strong>Target Score Audio Duration:</strong> ${audioRes?.duration || finalDuration} seconds<br>
<strong>Reference Anchor Conditioning:</strong> <code>${audioRes.refAudioName || 'None (Unconditioned)'}</code>
</blockquote>

${scoreArtifactsMarkdown}
` : ''}

---

<h2 id="pipeline-and-debug-analytics">Pipeline & Debug Analytics</h2>

<strong>Active Text Inference Core Platform:</strong> <code>${actualModelUsed}</code> (${activeModelSpec.label})<br>
<strong>Knowledge Base Ledger:</strong> <code>${ledgerDisplay}</code><br>
<strong>Style Context Profile:</strong> <code>${selPrompt.name}.json</code><br>
<strong>Image Asset Processing Worker:</strong> <code>${imgRes.engine || 'Skipped'}</code><br>
<strong>Video Asset Processing Worker:</strong> <code>${vidRes.engine || 'Disabled (default)'}</code><br>
<strong>TTS Spoken Audio Worker:</strong> <code>${ttsRes.engine || 'Disabled (default)'}</code><br>
<strong>Soundtrack Audio Score Worker:</strong> <code>${audioRes.engine || 'Skipped'}</code><br>
<strong>Soundtrack Reference Anchor:</strong> <code>${audioRes.refAudioName || 'None'}</code>

<br>

${!showVideoSection && parsed.t2v ? `
<details style="margin-bottom: 0.75rem;">
<summary>Unused Video Prompt (video disabled — pass --ltx or --t2v to render)</summary>

> ${parsed.t2v}

</details>
` : ''}

<details>
<summary>Complete Core Prompt Log</summary>

#### System Directive
\`\`\`text
${selPrompt.system}
\`\`\`

#### Final Prompt Payload
\`\`\`text
${userPrompt}
\`\`\`

</details>
`;
}

// =========================================================================
// 9. MAIN PIPELINE LOOP
// =========================================================================
async function main() {
  await Promise.all([fs.mkdir(POSTS_DIR, { recursive: true }), fs.mkdir(IMAGES_DIR, { recursive: true })]);

  console.log(`\n======================================================================`);
  console.log(`🚀 vertical_thread18_1 — Fast-Default Dual-Engine Pipeline`);
  console.log(`   👉 Text Engine   : ${activeModelSpec.label} [${activeModelSpec.id}] (provider=${activeModelSpec.provider})`);
  console.log(`   👉 Knowledge Base: ${flags.noMemory ? 'STATELESS (--no-memory)' : activeLedgerPath}`);
  console.log(`   👉 Image Engine  : ${flags.imageBackend === 'none' ? 'OFF (--no-image)' : flags.imageBackend}`);
  console.log(`   👉 Music Engine  : ${flags.musicBackend === 'none' ? 'OFF (--no-music)' : flags.musicBackend}`);
  console.log(`   👉 Video Engine  : ${flags.videoBackend === 'none' ? 'OFF (default; pass --ltx / --t2v / --gemini-video)' : `${flags.videoBackend}${flags.forceT2V ? ' (t2v)' : ' (i2v)'}`}`);
  console.log(`   👉 Kokoro TTS    : ${flags.enableKokoro ? 'ON' : 'OFF (default; pass --kokoro / --tts)'}`);
  console.log(`======================================================================`);

  const prompts = await loadPrompts();
  if (prompts.length === 0) throw new Error(`No prompt files found in ${PROMPTS_DIR}.`);

  const promptIndex = await advanceCyclicState(PROMPT_STATE_FILE, prompts.length);
  const selPrompt = prompts[promptIndex];
  const isTraditional = selPrompt.artisticMode === 'traditional';

  const voiceIndex = await advanceCyclicState(VOICE_STATE_FILE, VOICE_CYCLE.length);
  const assignedVoice = VOICE_CYCLE[voiceIndex];

  console.log(`🎙️ Stateful Voice Assigned : [${assignedVoice}]`);
  console.log(`📄 Contextual Prompt Style : ${selPrompt.name} [Artistic Mode: ${selPrompt.artisticMode}]`);

  const threadFolders = (await fs.readdir(X_DIR)).filter(f => /^t\d+$/.test(f)).sort();
  const toProcess = flags.targetThread ? threadFolders.filter(f => f === flags.targetThread) : threadFolders;

  let forecastsProcessed = 0;
  let forecastsAppended = 0;
  let forecastsInjected = 0;

  for (const folder of toProcess) {
    console.log(`\n--- Production Layer Execution Node: ${folder} ---`);

    let payload;
    try {
      payload = JSON.parse(await fs.readFile(path.join(X_DIR, folder, 'payload.json'), 'utf8'));
    } catch {
      continue;
    }

    const activeRefAudio = (flags.musicBackend !== 'none' && refAudioSetting)
      ? await resolveReferenceAudio(refAudioSetting)
      : null;
    const refLooksEarlyMusic = Boolean(activeRefAudio && EARLY_MUSIC_REF_RE.test(path.basename(activeRefAudio)));
    const promptIsAcoustic = /traditional|cantata|polyphony|opera|baroque|early/i.test(selPrompt.name);
    const isEarlyMusicRun = flags.useEarlyMusic || promptIsAcoustic || (flags.useYue && refLooksEarlyMusic);

    if (isEarlyMusicRun) {
      console.log('🎻 [Early-Music Conditioning Active] Acoustic vocal aria directives & tag preservation enabled.');
    }

    const title = payload.title || folder.toUpperCase();
    const originalThematicPoem = payload.grok_poem || '';

    let richContextBlock = `THEMATIC SUMMARY:\n${originalThematicPoem}\n\nRAW SOURCES TO TRANSMUTE:\n`;
    (payload.sources || []).forEach((src, idx) => {
      richContextBlock += `\n--- SOURCE ${idx + 1} ---\nURL: ${src.url}\nDATA ANALYSIS:\n${src.rich_text || src.description_short}\n`;
    });

    const domain = classifyDomain(richContextBlock);
    console.log(`📡 Domain Classification: [${domain.toUpperCase()}]`);

    const ledger = flags.noMemory
      ? createEmptyLedger(activeModelSpec)
      : await loadThreadLedger(activeLedgerPath, activeModelSpec);

    const nextActNumber = flags.noMemory ? 1 : ((ledger.dramaticPlays?.[domain]?.length || 0) + 1);
    const paradigm = await resolveParadigmInjection(domain, nextActNumber);

    console.log(`\n======================================================================`);
    console.log(`🔮 [ORACLE ENGINE] NODE ${folder.toUpperCase()} | ACT ${nextActNumber} | ${paradigm.mode}`);
    if (paradigm.payload) {
      console.log(`   👉 Active Injected Frame:\n\n${paradigm.payload}\n`);
    } else {
      console.log('   👉 Active Injected Frame: [Pure Data Pass - Clean Arena]');
    }
    console.log(`======================================================================\n`);

    const mergedHypotheses = await loadAndMergeHypotheses(domain, ledger, isTraditional, flags.useCanonical);
    let hypothesisBlock = '';
    if (paradigm.payload) {
      hypothesisBlock = `### RUNTIME HYPOTHESES IN PLAY\n1. [SYSTEM INTEGRATED CONJECTURE] The context window has absorbed this active underlying proposition, which must explicitly filter and color all subsequent prose and metrical text blocks:\n"${paradigm.payload}"\n\n`;
      mergedHypotheses
        .filter(h => h.source === 'ai')
        .forEach((h, idx) => { hypothesisBlock += `${idx + 2}. [AI CONJECTURE] ${h.claim}\n`; });
    } else if (mergedHypotheses.length > 0) {
      hypothesisBlock = '### RUNTIME HYPOTHESES IN PLAY\n';
      mergedHypotheses.forEach((h, idx) => {
        const tag = h.source === 'canonical' ? 'CANONICAL' : 'AI CONJECTURE';
        hypothesisBlock += `${idx + 1}. [${tag}] ${h.claim}\n`;
      });
    }

    const { context: narrativeContext, injected } = buildNarrativeContext(domain, ledger);
    forecastsInjected += injected;

    // Synthesize User Prompt
    const defaultTagExample = isEarlyMusicRun
      ? `TAGS: Celtic Folk, Folk, Baroque folk ballad, Renaissance lute, ${assignedVoice}`
      : `TAGS: Folk, Americana, ${assignedVoice}`;

    let userPrompt = selPrompt.chat
      .replace(/TAGS:\s*.*?(Bass-Baritone|Lyric Tenor|Mezzo-Soprano|Dramatic Soprano)\s*(male|female)?\s*vocals/gi, defaultTagExample)
      .replace(/### SONIC GENRE WHITELIST[\s\S]*$/, '')
      .trim()
      .replace(/## MUSIC PROMPT/i, '## MUSIC PROMPT\n\n### REFERENCE GENRE WHITELIST (CHOOSE 2-3 TERMS MAX FROM THIS LIST):\n[[ace_styles]]');

    if (isTraditional) {
      userPrompt = userPrompt.replace(
        /\[Write bold, unflinching, truth-revealing metrical rhymed verse dialogue featuring named characters and stage directions\..*?Maintain strict metrical and rhyme discipline\.\]/s,
        '[Write traditional metrical rhymed verse in a unified lyrical voice. Do not use named character dialogue, stage directions, or theatrical play format. Focus on compressed insight, symbolic imagery, musical language, direct observation, and thematic resonance. Maintain perfect end-rhymes and consistent meter across stanzas.]'
      );
    }

    userPrompt = userPrompt
      .replace(/\[\[narrative_context\]\]/g, narrativeContext)
      .replace(/\[\[chunk\]\]/g, richContextBlock)
      .replace(/\[\[ace_styles\]\]/g, getShuffledAceStyles())
      .replace(/\[\[act_number\]\]/g, nextActNumber.toString());

    userPrompt = userPrompt.includes('[[hypotheses_block]]')
      ? userPrompt.replace(/\[\[hypotheses_block\]\]/g, hypothesisBlock)
      : `${userPrompt}\n\n## ACCUMULATING STRUCTURAL TENSIONS\n${hypothesisBlock}`;

    userPrompt += isEarlyMusicRun
      ? '\n\n--- CRITICAL SONIC & VOCAL DIRECTIVE (EARLY MUSIC SUNG BALLAD) ---\n' +
        'The music pipeline is configured for an ACOUSTIC EARLY MUSIC VOCAL RUN. ' +
        'Anchor the genre tags in Celtic Folk, Folk, or Irish Folk blended with early-music acoustic instruments ' +
        '(e.g., Celtic Folk, Folk, Baroque folk ballad, Renaissance lute, harpsichord continuo, viola da gamba, acoustic harp). ' +
        'Do NOT use the tag "Classical" (it causes 20th-century chromatic drift in YuE2) and do NOT use electronic, synth, darksynth, techno, or industrial tags.\n' +
        'For the LYRICS section, write rich, continuously singable stanzas structured with alternating ' +
        '[Intro], [Verse 1], [Chorus], [Verse 2], [Chorus], [Bridge], [Outro] markers. ' +
        'Keep lyric lines compact (6 to 10 syllables per line) with strong repeated refrain lines in [Chorus] so the singer sustains melodic phrases rather than speaking prose.'
      : '\n\n--- CRITICAL SONIC DIRECTIVE ---\n' +
        'The music pipeline is configured for a SYNTHESIZED DRAMATIC RUN. ' +
        'You are encouraged to leverage modern electronic, atmospheric, or heavy production textures (such as Darksynth, Industrial Techno, Ambient, or Trip Hop).';

    const { content: rawOutput, modelUsed: actualModelUsed } = await generateText(selPrompt.system, userPrompt, activeModelSpec);
    const parsed = parseUnifiedOutput(rawOutput);

    const forecastLower = parsed.forecast.toLowerCase();
    const hasStructuredFormat =
      forecastLower.includes('benchmark') &&
      forecastLower.includes('trigger condition') &&
      forecastLower.includes('expected vector');
    console.log(hasStructuredFormat
      ? '✅ Forecast followed structured Benchmark/Trigger/Vector format'
      : '⚠️ Forecast did NOT follow structured Benchmark/Trigger/Vector format');

    if (parsed.forecast && parsed.forecast.trim().length > 40) forecastsProcessed++;

    const safeMusicTagsString = sanitizeMusicTags(parsed.musicTags, assignedVoice, isEarlyMusicRun);
    console.log(`🎵 Sanitized Music Tags: "${safeMusicTagsString}"`);

    if (!flags.noMemory) {
      const appended = await commitThreadLedger(
        activeLedgerPath, activeModelSpec, domain, nextActNumber, folder, parsed, mergedHypotheses
      );
      if (appended) forecastsAppended++;
    } else {
      console.log(`🛡️ Stateless run (--no-memory): skipping ledger updates for ${folder}`);
    }

    // Dispatch Media Workers
    const slug = slugify(title);

    // 1. Image (default: Krea 2 Turbo)
    let imgRes = { success: false, filename: '', engine: 'Disabled (--no-image)', markdown: '' };
    if (flags.imageBackend === 'grok-imagine') {
      imgRes = await runGrokImagine(parsed.image, slug);
    } else if (flags.imageBackend === 'gemini-image') {
      const creativePrompt = `${parsed.image || slug}, dramatic counterpoint layout, highly-detailed traditional theatrical framing`;
      imgRes = await runGeminiImageWithFallback(creativePrompt, slug);
    } else if (flags.imageBackend !== 'none') {
      imgRes = await runLocalImageGen(parsed.image, flags.imageBackend);
      await freeComfyVRAM();
    } else {
      console.log('⏭️ Image generation skipped (--no-image).');
    }

    // 2. Video (OFF by default; opt-in via --ltx / --video / --t2v / --gemini-video)
    let vidRes = { success: false, filename: '', engine: 'Disabled (default)', markdown: '' };
    if (flags.videoBackend === 'gemini-video') {
      vidRes = await runGeminiVideo(parsed.t2v, slug);
    } else if (flags.videoBackend === 'ltx') {
      vidRes = await runLocalVideoGen(parsed.t2v, imgRes.filename, flags.forceT2V);
      await freeComfyVRAM();
    } else {
      console.log('⏭️ Video generation skipped (OFF by default — pass --ltx or --t2v to enable).');
    }

    // 3. Kokoro TTS (OFF by default; opt-in via --kokoro / --tts / --kokoro-cover)
    let ttsRes = { success: false, filename: '', stanzaFiles: [], engine: 'Disabled (default)', markdown: '' };
    if (flags.enableKokoro) {
      ttsRes = await runPoetryTTS(parsed.verse);
      await freeComfyVRAM();
    } else {
      console.log('⏭️ Kokoro TTS skipped (OFF by default — pass --kokoro or --tts to enable).');
    }

    // 4. Music (default: YuE2 3B; override with --acestep or --no-music)
    const parsedDuration = parseInt(parsed.musicDuration, 10) || flags.generationDuration;
    const finalDuration = (!activeRefAudio && !flags.useKokoroCover && !flags.hasDurationArg && parsedDuration < 165)
      ? 165
      : parsedDuration;
    const activeTtsPath = ttsRes.filename ? path.join(IMAGES_DIR, ttsRes.filename) : null;

    let audioRes = { success: false, engine: 'Disabled (--no-music)', refAudioName: 'None', refAudioMarkdown: '', markdown: '' };
    if (flags.musicBackend === 'yue2') {
      audioRes = await runYueGen(
        safeMusicTagsString, parsed.musicLyrics, slug, finalDuration,
        activeRefAudio, activeTtsPath, ttsRes.stanzaFiles, isEarlyMusicRun
      );
      await freeComfyVRAM();
    } else if (flags.musicBackend === 'acestep') {
      audioRes = await runAceStepGen(safeMusicTagsString, parsed.musicLyrics, slug, finalDuration, activeRefAudio);
      await freeComfyVRAM();
    } else {
      console.log('⏭️ Music generation skipped (--no-music).');
    }

    for (const stPath of (ttsRes.stanzaFiles || [])) await safeUnlink(stPath);

    // Clean up raw audio intermediates in images/
    for (const file of await fs.readdir(IMAGES_DIR)) {
      if (file.endsWith('.flac') || file.endsWith('.wav')) {
        await safeUnlink(path.join(IMAGES_DIR, file));
      }
    }

    const markdownPost = buildPostMarkdown({
      title, domain, nextActNumber, actualModelUsed, selPrompt, userPrompt,
      paradigm, originalThematicPoem, parsed, imgRes, vidRes, ttsRes, audioRes,
      safeMusicTagsString, finalDuration
    });

    const baseSlug = `${slug.substring(0, 40)}-${folder}-${Date.now()}`;
    let finalFilePath = path.join(POSTS_DIR, `${baseSlug}.md`);
    let counter = 1;
    while (existsSync(finalFilePath)) {
      finalFilePath = path.join(POSTS_DIR, `${baseSlug}-${counter++}.md`);
    }

    await fs.writeFile(finalFilePath, markdownPost, 'utf8');
    console.log(`💾 Post written: ${path.basename(finalFilePath)}`);
  }

  console.log(`\n📊 Run complete — ${forecastsProcessed} processed | ${forecastsAppended} appended | ${forecastsInjected} injected.`);
}

main().catch(err => {
  console.error('Fatal pipeline loop exception:', err);
  process.exit(1);
});
