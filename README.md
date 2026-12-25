# Sourceverse

Sourceverse turns a slice of current pages — Chrome bookmarks, X posts, articles, the occasional video — into **metrical verse, a continuing thread, and media**. It also enriches exported ballads and limericks from [The Epistemic Balladeer](https://epistemic-balladeer.vercel.app/) and [Fifth Line](https://fifth-line-gemini.vercel.app/) with artwork, spoken recitation, and sung **YuE2** / **ACE-Step** covers. The live site is [Latent Verse](https://latent-verse.pages.dev/).

Two smaller experiments run alongside the core poetry pipeline and also publish to Latent Verse:
1. **Courses and prose rewrites** (`course_builder5.js` / `voice_rewrite.js`), which train analytical and craft desks from bookmarks.
2. **Author-oriented verse rewriting** (`fetch-*-urls.js` → `grow-verse-profile.js` → `generate-links9.js --profile=` → `verse-render.js`), built around the counterfactual question: *if a given columnist wrote in formal metrical verse instead of prose, how would they write?*

Scripts are numbered as they evolve (`generate-links9.js`, `vertical_thread18.js`). Use the highest version in the repo. All core text pipelines share `model-registry.js`, currently defaulting Gemini calls to **`gemini-helium`** with `GEMINI_SAFETY_BLOCK_NONE`.

---

## Pipelines Overview

```text
  Chrome (bookmark-auto-export/)                  Author platforms (X / Substack / NY Post / News / WP / Medium)
         │  writes ~/Downloads/chrome-bookmarks.json              │
         ▼                                                        ▼
  generate-links9.js   → ./x and posts/                   fetch-*-urls.js  (bypass Bookmarks)
         │                                                        │  writes <author>-urls.txt
         ▼                                                        ▼
  vertical_thread18.js             Epistemic Balladeer    grow-verse-profile.js → author-profiles/
         │                         / Fifth Line (.zip)            │
         │                                │                       ▼
         │                                ▼               generate-links9.js --url=... --profile=...
         │                        ballad_pipeline.js              │  writes posts/verse-*.md
         │                                │                       ▼
         └───────────────┬────────────────┘               verse-render.js  (Lens / Krea-2 Turbo)
                         │  (Krea / Lens / Qwen / LTX / Kokoro / run_yue.js)      │
                         │  ◄── ref_audio_pool/ ◄── midi2clean_opus.sh            │
                         ▼                                                        ▼
                  posts/ & images/  ───────────────►  Astro site (site/)  ►  latent-verse.pages.dev
```

Persistent thread memory uses **isolated per-provider ledgers** (narrative arcs, hypotheses, forecast history): `gemini_thread_ledger.json` is the fresh knowledge base for Gemini runs (default in `vertical_thread18.js`), `cumulative_thread_model.json` remains untouched for legacy `--grok` runs, and `local_thread_ledger.json` isolates local `llama.cpp` runs. Those files are for **threads only** — course memory (`cumulative_course_model.json`) and evolved verse personas (`author-profiles/`) stay separate.

---

## 1. Main Workflow: Bookmarks → Verse → Threads

### Resolving the Missing Unencrypted Chrome `Bookmarks` File (`bookmark-auto-export/`)

Recent builds of **Google Chrome Unstable (`google-chrome-dev`)** no longer leave an unencrypted plaintext `Bookmarks` JSON file on disk inside the user profile directory, storing bookmarks in encrypted storage instead. Because local Node/Bun ingestion scripts cannot read encrypted browser state directly, Sourceverse includes an unpacked Chrome Extension under `bookmark-auto-export/` (`manifest.json` and `background.js`):

1. Open `chrome://extensions` in Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select `~/sourceverse/bookmark-auto-export/`.
3. Whenever bookmarks change (or when triggered), the extension exports a fresh, unencrypted `chrome-bookmarks.json` into `~/Downloads/`.
4. `generate-links9.js` resolves bookmark files in priority order: `--bookmarks=<path>`, `~/Downloads/chrome-bookmarks.json`, `~/bookmarks.json`, and finally the legacy Chrome profile `Bookmarks` path — normalizing URLs and deduplicating entries before batching.

### Ingest (`generate-links9.js`)

Takes a batch of recent bookmarks (default 40; paginate with `--batch=N`) or a single `--url=`. Both bookmark batch curation and `--url=` versification use `model-registry.js` and default to **`gemini-helium`** (`DEFAULT_GEMINI_MODEL`) with `GEMINI_SAFETY_BLOCK_NONE`; switch providers at any time with `--gemini`, `--grok`, `--4-hydrogen`, `--4-argon`, `--4-neon`, `--3.8-flash`, `--3.5-lite`, `--12b`, `--e4b`, `--model=<id>`, or `--thinking=<level>`.

Drops hosts with `--ignore`. X posts try the public fx/vx JSON APIs (including X Articles pinned to their canonical root URL and strict upward self-thread walking) before falling back to Playwright. YouTube URLs pull English VTT subtitles via `yt-dlp` and fall back to local `whisper.cpp` (`ggml-large-v3-turbo`) when captions are absent. Pass `--lang=en` (or any language code) to lock output verse, headings, and descriptions to a target language.

```bash
# Default bookmark batch curation (Gemini Helium via model-registry.js)
bun generate-links9.js --ignore music imagine
bun generate-links9.js --batch=1 --gemini --thinking=medium --ignore music imagine

# Curate a bookmark batch or single URL with Grok 4.7
bun generate-links9.js --grok --ignore music imagine
bun generate-links9.js --url="https://x.com/user/status/..." --grok
```

### Grow a thread (`vertical_thread18.js`)

Dual-engine, dual-ledger thread pipeline aligned with `model-registry.js`. Reads a folder under `./x`, generates metrical verse, narrative arc, Mermaid semantic diagram, and structured forecast, commits to the active provider's knowledge base, and dispatches image, video, Kokoro TTS recitation, and music (`ACE-Step 1.5` or `YuE2 3B`).

- **Gemini track (default / `--gemini`):** Defaults to **`gemini-helium`** (`DEFAULT_GEMINI_MODEL`) using `GEMINI_SAFETY_BLOCK_NONE` for candid analysis and comic verse with native metrical ear, committing to its own fresh ledger **`gemini_thread_ledger.json`**.
- **Grok track (`--grok`):** Uses **`grok-4.7`** and continues reading/writing the legacy **`cumulative_thread_model.json`** untouched. If Grok refuses the verse pass, the run aborts immediately rather than generating media on an empty string.
- **Balladeer seeding (`--seed=` / `--idea-file=`):** Feed an exported Epistemic Balladeer `.md` file (YAML front matter is stripped automatically) or plain text paradigm file directly into a thread pass.

```bash
# Default Gemini Helium pass (writes to gemini_thread_ledger.json)
bun vertical_thread18.js --gemini --krea --yue2 --early-music \
  --ref-audio=/home/owen/sourceverse/ref_audio_pool --thread=t4

# Seed directly from an Epistemic Balladeer export with medium thinking depth
bun vertical_thread18.js --gemini --thinking=medium \
  --seed=./posts/epistemic-ballads-2026-11-27/ballad.md \
  --krea --yue2 --ref-audio=pool --thread=t4

# Legacy Grok 4.7 track (continues adding to cumulative_thread_model.json untouched)
bun vertical_thread18.js --grok --krea --yue2 --early-music \
  --ref-audio=/home/owen/sourceverse/ref_audio_pool \
  --idea="$(cat idea.txt)" --thread=t4

# Cloud image + text-to-video + custom YuE2 CFG
bun vertical_thread18.js --gemini --gemini-image --t2v --yue2 --yue-cfg=1.9 \
  --ref-audio=pool --duration=128 --thread=t4
```

### `vertical_thread18.js` Command Switches

| Flag | What it does |
|---|---|
| `--gemini` *(default)* | Use Gemini text generation (`DEFAULT_GEMINI_MODEL` → `gemini-helium`) with `GEMINI_SAFETY_BLOCK_NONE` and fresh ledger `gemini_thread_ledger.json` |
| `--grok` | Use xAI (`grok-4.7`) and continue using the legacy `cumulative_thread_model.json` untouched |
| `--helium` / `--4-hydrogen` / `--4-argon` / `--4-neon` / `--3.8-flash` / `--3.5-lite` / `--12b` / `--e4b` | Any model alias defined in `model-registry.js` (`--12b` / `--e4b` isolate into `local_thread_ledger.json`) |
| `--model=<id>` / `--thinking=<level>` | Explicit model ID override and Gemini thinking depth (`minimal`, `low`, `medium`, `high`, `xhigh`) |
| `--thread=t4` | Process a single `./x/t*` folder |
| `--no-memory` / `--ledger=<file>` | Stateless run (skip all ledger I/O) or override the active knowledge base JSON path |
| `--idea="..."` / `--seed=<path>` (or `--idea-file=<path>`) | Inject an inline conjecture or seed from a file / Epistemic Balladeer `.md` export |
| `--canonical` / `--fortune` / `--limericks` | Inject a canonical hypothesis, `fortune` proverb, or limerick frame |
| `--krea` / `--lens` / `--qwen` / `--t2i <model>` | Local ComfyUI image engine (default: `z_turbo`) |
| `--gemini-image` / `--grok-imagine` | Cloud image backend (Gemini Nano Banana 2 Lite or Grok Imagine) |
| `--t2v` / `--gemini-video` | Text-to-video (instead of image-to-video) or Veo 3.1 cloud video |
| `--yue2` (or `--yue`) | Use local `run_yue.js` (YuE2 3B) instead of default ACE-Step 1.5 |
| `--ref-audio[=<file\|dir>]` | Condition music on a locked file or recursively scan `ref_audio_pool/` (up to 2 levels deep) |
| `--early-music` | Force Early Music vocal-ballad prompt directives and `Celtic Folk, Folk` tag anchoring (auto-enabled on early-music filenames) |
| `--yue-cfg=N` / `--cfg=N` | Override `YuE2GenerateMusic.cfg_scale` (default `1.7` in Cover mode, `1.8` in Text-to-Music) |
| `--ref-pocket` | Apply a mild `-2.5 dB` @ 1.8 kHz EQ pocket only to the temp ComfyUI conditioning audio |
| `--raw-audio` | Bypass the gentle output de-harshing EQ (`3.2 kHz` / `9 kHz`) during YuE2 Opus encoding |
| `--no-promote-vocals` | Disable 2-pass `SheetSage2AudioToABC` vocal promotion (fall back to single-pass Cover) |
| `--intro-systems=N` / `--no-mid-break` | Control how many instrumental intro systems precede vocals (default `1`) and disable the mid-song instrumental breather |
| `--cot=MODE` | Override YuE2 `mode`/`cot` (defaults to `melody` in 2-pass Cover mode) |
| `--kokoro-cover` / `--speech-first` | Opt-in: interleave Kokoro TTS stanzas over ducked reference audio (start stanza 1 at `t=0` with `--speech-first`) |
| `--duration=128` | Target song length in seconds |

---

## 2. Enriching Balladeer & Fifth Line Exports (`ballad_pipeline.js`)

`ballad_pipeline.js` scans `posts/` (or a custom `--dir=`) for exported Markdown files from [The Epistemic Balladeer](https://epistemic-balladeer.vercel.app/) (Schema v1 & v2) and [Fifth Line](https://fifth-line-gemini.vercel.app/), embeds Krea/ComfyUI artwork, Kokoro TTS recitation, YuE2/ACE-Step songs, and interactive ABC/MIDI scores in place, and mirrors assets to `site/public/images/`.

For Schema v2 exports (`schema_version: 2`), the pipeline reads `milieu`, `pov`, `foil`, `early_music_ready`, `meter`, `tempo_bpm`, and `ref_style` to:
- Automatically populate clean Astro tags (e.g. `australian-bush`, `third-person-chronicler`, `meter-6-8`, `ref-consort-choir`).
- Honor explicit `early_music_ready: false` (so genres like Australian Bush Band are not forced into chamber early-music framing unless `--early-music` is passed).
- Score and match tracks across `ref_audio_pool/` and its subfolders (`consort-choir/`, `aria/`, `consort/`) by `ref_style`, `meter`, `milieu`, `music_genre`, and `tempo_bpm`, penalizing already-used tracks within a batch so consecutive posts stay distinct. Posts with `ref_style: "none"` (e.g., Electro-Swing) run unconditioned Text-to-Music automatically unless `--force-ref` is set.

```bash
# Process a newly unzipped Balladeer batch with automatic reference matching
bun ballad_pipeline.js --dir=./posts/epistemic-ballads-2026-11-27 \
  --krea --yue2 --ref-audio=/home/owen/sourceverse/ref_audio_pool

# Append an unconditioned YuE2 Text-to-Music track alongside an existing Cover (skips Krea & Kokoro)
bun ballad_pipeline.js --dir=./posts/epistemic-ballads-2026-11-27 --append-song --yue2

# Append an unconditioned ACE-Step 1.5 track to the same posts
bun ballad_pipeline.js --dir=./posts/epistemic-ballads-2026-11-27 --append-song

# Replace only the primary song with --force while leaving image and TTS untouched
bun ballad_pipeline.js --dir=./staging_ballads --force --no-image --no-tts \
  --yue2 --yue-cfg=1.8 --ref-audio=/home/owen/sourceverse/ref_audio_pool
```

### `ballad_pipeline.js` Command Switches

| Flag | What it does |
|---|---|
| `--dir=<path>` | Scan a specific subfolder instead of all of `posts/` |
| `--append-song` | Safely append an alternate non-cover Text-to-Music track (`YuE2` with `--yue2`, or `ACE-Step 1.5` without) in an `### Alternate Musical Realization` block above the Analytics footer, preserving existing image, video, TTS, primary cover, and score sheet (ignores `--ref-audio` and `--kokoro-cover` unless `--force-ref` is passed) |
| `--force` | Re-generate media even on posts marked `media_enriched: true`; safely strips and replaces existing TTS, image, and video subsections rather than duplicating them |
| `--backfill-meta` | Refresh YAML front matter, tags, and telemetry without running ComfyUI |
| `--no-image` / `--no-tts` / `--no-song` | Skip image generation, Kokoro TTS recitation, or music generation (`--ltx --no-image` reuses the post's existing image as its video anchor) |
| `--krea` / `--lens` / `--qwen` / `--t2i <model>` / `--gemini-image` | Image backend (default: `krea`) |
| `--ltx` (or `--video`) / `--t2v` | Enable LTX-Video generation (image-to-video by default, or text-to-video with `--t2v`) |
| `--yue2` (or `--yue`) | Use `run_yue.js` instead of `run_acestep.js` |
| `--ref-audio[=<file\|dir>]` | Enable reference-conditioned Cover mode with Schema v2 scoring across subfolders |
| `--force-ref` | Force reference conditioning even when a post specifies `ref_style: "none"` or when using `--append-song` |
| `--early-music` | Force Early Music vocal conditioning even when `early_music_ready: false` |
| `--yue-cfg=N` / `--cfg=N` | Override `YuE2GenerateMusic.cfg_scale` |
| `--ref-pocket` / `--raw-audio` | Temp conditioning pocket EQ / bypass output de-harshing EQ |
| `--no-promote-vocals` / `--no-mid-break` / `--intro-systems=N` / `--cot=MODE` | Pass-through controls for `run_yue.js` 2-pass vocal promotion |
| `--kokoro-cover` / `--speech-first` | Opt-in ducked Kokoro stanza interleaving |
| `--duration=N` | Override song duration (defaults: `60s` single limericks, `128s` covers, `165s` unconditioned ballads) |

---

## 3. Building the Early Music Reference Pool (`midi2clean_opus.sh`)

`midi2clean_opus.sh` (Fish shell, tracked in Git via `!midi2clean_opus.sh` below `*.sh` in `.gitignore`) renders archival early-music MIDI files (`tpgettys`, Handel HWV, Telemann TWV, Bach BWV, English consorts, Scots tunes) via `mido`, `fluidsynth`, and `ffmpeg` into normalized 48 kHz Opus reference tracks under `~/sourceverse/ref_audio_pool`.

Organizing the pool into style subfolders lets `ballad_pipeline.js` match each post's `ref_style` automatically:

```fish
# Full polyphonic consort with prominent vocal-formant lead (KBH Choir)
./midi2clean_opus.sh --consort-choir --auto-mount \
  --sf2 KBH-Real-Choir-V2.5.sf2 --transpose -5 --limit 8 \
  --out-dir ~/sourceverse/ref_audio_pool/consort-choir

# Monophonic solo cantabile lead + accompaniment + continuo bass
./midi2clean_opus.sh --aria --auto-mount \
  --sf2 KBH-Real-Choir-V2.5.sf2 --transpose -5 --limit 8 \
  --out-dir ~/sourceverse/ref_audio_pool/aria

# Full polyphonic instrumental consort (Recorder, Viola, Cello, Harp, Lute)
./midi2clean_opus.sh --consort --auto-mount \
  --sf2 FluidR3_GM.sf2 --limit 8 \
  --out-dir ~/sourceverse/ref_audio_pool/consort
```

### `midi2clean_opus.sh` Command Switches

| Flag | What it does |
|---|---|
| `--consort` | Preserve all counterpoint tracks with warm early-music GM instruments (Recorder `74` lead, Viola `41`, Cello `42`, Harp `46`, Lute `24`, Bassoon `70`) and stereo pan spread |
| `--consort-choir` | Full polyphonic consort with a prominent vocal-formant lead (GM `53` Voice Oohs or top choir preset) over stereo-panned harmony |
| `--aria` (or `--solo-lead`, `--lute-song`) | Monophonic solo lead + accompaniment + continuo bass (choir-SF2 aware) |
| `--choir` | Reroute all channels into 4 SATB vocal registers with octave range-folding (auto-enabled for `*choir*` SoundFonts if `--aria`/`--consort` are not set) |
| `--sf2 <file\|path>` | SoundFont file or name inside `/usr/share/soundfonts/` (default: `FluidR3_GM.sf2`) |
| `--transpose N` (or `-t N`) | Shift MIDI pitches by `N` semitones before range-fitting (e.g. `-5`) |
| `--lead-prog N` / `--accomp-prog N` / `--bass-prog N` / `--accomp-vel F` | Override GM programs and accompaniment velocity scaling in `--aria` / `--consort` |
| `--vocal-pocket` / `--no-vocal-pocket` | Opt-in gentle midrange EQ cut (`1.8 kHz` / `3.2 kHz`); default OFF so embedded example audio stays full |
| `--auto-mount` / `--uuid <UUID>` | If `MIDI_DIR` is unmounted, auto-mount its partition via `udisksctl` and remap the path via `lsblk` |
| `--dir <path>` / `--out-dir <path>` | Override source MIDI root or target `.opus` folder |
| `--limit N` (or `--max N`) / `--keep` | Cap random selection count (default `10`); `--keep` preserves existing `tpgettys_*.opus` files |
| `--filter=a,b` or `--<keyword>` | Case-insensitive path/filename OR filter (e.g. `--hwv`, `--twv`, `--bwv`, `--rv`) |

---

## 4. How YuE2 Covers Were Made to Sing Full Lyrics

Early attempts at conditioning YuE2 on instrumental early-music MIDIs produced rich wordless music, occasional singing near the end of choir tracks, or spoken-word recitation when interleaved with Kokoro TTS. Six changes across `run_yue.js`, `midi2clean_opus.sh`, and both pipelines resolved this cleanly:

1. **2-Pass `SheetSage2AudioToABC` Vocal Promotion (the core fix):**
   ComfyUI's YuE2 Cover workflow (`workflows/yue2_cover_api.json`) does not pass the raw reference waveform directly into YuE2. Instead, `SheetSage2AudioToABC` transcribes the reference track into a 2-stem ABC score (`V: Vocal` and `V: Ins`), and `YuE2GenerateMusic` only sings where `V: Vocal` has pitch notes — staying strictly instrumental over `Z4|` rests. On consort MIDI renders (recorders, viols, lutes), `SheetSage2` accurately put 100% of notes into `V: Ins` and left `V: Vocal` empty.
   `run_yue.js` now splits Cover mode into two ComfyUI passes:
   - **Pass 1:** Queues only the `LoadAudio` → `SheetSage2AudioToABC` subgraph to retrieve the raw ABC score, then unloads SheetSage2 from VRAM via `/free`.
   - **ABC Promotion (`promoteInsToVocal`):** Expands multi-bar rests (`Z4|`) bar-by-bar and moves melodic bars from `V: Ins` into `V: Vocal` while keeping a brief instrumental `[Intro]` (default `1` system / 4 bars) and an optional mid-song breather system (~58% through longer songs).
   - **Pass 2:** Traces through intermediate `PreviewAny` relay nodes (`33:41 → 33:44 → 33:25.abc`), injects the promoted ABC string directly into `YuE2GenerateMusic.abc` with `mode="melody"` (so YuE2 sings the exact early-music melody while orchestrating accompaniment freely), and safely prunes only the Pass-1 SheetSage2 nodes — leaving `SaveAudioAdvanced` and all sampling/VAE nodes untouched.

2. **Lowering Cover `cfg_scale` + Output De-Harshing:**
   Previously, pushing `cfg_scale` to `2.5` forced more singing over sparse tracks at the expense of brittle upper-mid glare. Once `V: Vocal` contains real melody bars, Cover mode defaults to **`cfg_scale = 1.7`** (`--cfg` to override), keeping continuous singing with warm stereo depth. Both pipelines also apply a gentle de-harshing filter (`equalizer=f=3200:t=q:w=1.2:g=-2,highshelf=f=9000:g=-2,alimiter=limit=-1.2dB`) during Opus encoding (`--raw-audio` to bypass).

3. **Gating Kokoro TTS Interleaving Behind `--kokoro-cover`:**
   Hard-muting reference music (`volume=0`) and splicing in unpitched Kokoro speech taught YuE2 to recite poetry during silent gaps instead of singing. Kokoro interleaving is now strictly opt-in (`--kokoro-cover`), and when enabled it ducks the harmonic bed continuously (`--duck-level`, default `0.32`) rather than muting it to silence.

4. **Anchoring Early Music Through `Celtic Folk, Folk` Instead of `Classical`:**
   Leading YuE2 prompts with standalone `Classical` nudges melodies toward erratic early-20th-century chromaticism. Early-music runs now strip standalone `Classical` and anchor style prompts in `Celtic Folk, Folk` blended with concrete acoustic instruments (`Renaissance lute`, `viola da gamba`, `harpsichord continuo`, `recorder consort`, `acoustic harp`) and compact 6–10 syllable sung lines.

5. **Full Polyphonic Consort References Without Destructive EQ:**
   `--vocal-pocket` EQ in `midi2clean_opus.sh` is now opt-in (default OFF) so the reference `.opus` embedded in blog posts sounds full and natural. If extra midrange headroom is ever needed during synthesis, `--ref-pocket` applies a mild cut only to the temporary file uploaded to ComfyUI.

6. **16-Bit PCM WAV Staging + `asetnsamples`:**
   FFmpeg's `silenceremove` filter can emit tiny initial frames (e.g. 6 samples), which causes FFmpeg's FLAC encoder to abort (`invalid block size: 6`). `run_yue.js` now stages conformed cover references as 48 kHz stereo 16-bit PCM `.wav` (`pcm_s16le`) normalized with `asetnsamples=n=4096:p=0`, logging `stderr` and automatically retrying without `silenceremove` if a track ever fails.

---

## 5. Experiment 1: Prose Courses and Rewrites

A separate memory, `cumulative_course_model.json`, stores **series** (Demagoguery 101, Snark 101, Humor 101, Satire 101, Black 101, Devine 101, …). Each run adds one layer and compresses a system prompt. No ComfyUI; output is prose modules and later rewrites.

**Train a desk** (point at one article or a long X note):

```bash
bun course_builder5.js --url="https://..." --title="Black 101" --mode=prompt
bun course_builder5.js --url="https://..." --title="Devine 101" --mode=course
```

`--mode=prompt` grows a **craft** kit (how the desk writes). `--mode=course` grows an **analyst** kit (how to diagnose the pattern). Humor and satire are their own modes. `--reset` clears only that series in the JSON; delete `courses/<slug>/` if you want the markdown gone too.

**Rewrite a neutral page in a trained voice:**

```bash
bun voice_rewrite.js --url="https://apnews.com/..." --title="Devine 101" --as=analyst
bun voice_rewrite.js --url="https://x.com/user/status/..." --title="Black 101" --as=craft
bun voice_rewrite.js --url="https://..." --title="Humor 101" --as=humor
```

`--as=` is `craft | analyst | humor | satire`. Official fact sheets and short agency tweets belong to **analyst** or skip; they will not produce a signed column. YouTube URLs pull English auto-captions as spoken source.

**Optional helpers**

```bash
bun list-bookmarks.js --n=24 --ignore=music --ignore=imagine --out=urls.txt
bun classify-slice.js --file=urls.txt
```

`classify-slice` makes one taxonomy call and stamps `--title` / `--as`. Almost every URL should come back `skip`. It does not write posts.

---

## 6. Experiment 2: Author-Oriented Verse Rewriting ("If a Columnist Were a Poet")

A second rewriting experiment asks a different question: **if a specific columnist or essayist wrote in formal metrical verse instead of prose — preserving their understatement, cognitive posture, dry humor, and syntactic rhythm — what verse genres would they write, and how would they render an article in them?**

Instead of relying on Chrome bookmarks, platform-specific and general `fetch-*-urls.js` scripts pull an author's most recent free, full-length columns directly from source outlets, feed them into `grow-verse-profile.js` to iteratively elaborate a reusable persona prompt under `author-profiles/`, rewrite target URLs via `generate-links9.js --profile=`, and illustrate the resulting verse posts with `verse-render.js`. All downstream scripts share `model-registry.js`, defaulting Gemini calls to **`gemini-helium`**.

### Step A: Discover Recent Author URLs (Bypassing `Bookmarks`)

Each `fetch-*` script writes a commented, deduplicated `<author-slug>-urls.txt` (or `-x-urls.txt`) file you can review or trim with `#` before training (holding out 1 URL gives an unseen test column):

| Script | Platform & Discovery Method | Key Flags |
|---|---|---|
| `fetch-author-urls.js` | General multi-site author fetcher (e.g. *National Review*, *New York Post*, magazine/WordPress author pages) — probes `<author-url>/feed/` and HTML `<link rel="alternate">` RSS/Atom feeds first, then paginates `/page/2/`… automatically if RSS is short or absent. Verifies each article's real anonymous body word count, checks JSON-LD `isAccessibleForFree` / `hasPart` paywall flags, enforces strict JSON-LD + HTML meta byline verification (blocking sidebar/recirculation links by other writers), and strips video/podcast/fundraising titles (`Watch:`, `Listen:`, `NR Webathon:`, `Support National Review:`) | `--author="Name"`, `--limit=8`, `--min-words=500`, `--include-path=a,b`, `--exclude-path=a,b`, `--allow-metered`, `--include-paid`, `--max-pages=5`, `--max-probes=N`, `--no-rss`, `--browser`, `--delay=450`, `--any-author`, `--verbose` (`-v`), `--out=FILE`, `--overwrite` |
| `fetch-nypost-urls.js` | Dedicated *New York Post* author fetcher (WordPress, free to read, no Playwright overhead) — accepts a bare slug (`miranda-devine`), full author URL, or `--author="Name"` (auto-deriving the slug); walks paginated RSS (`/author/<slug>/feed/?paged=N`) with HTML `/page/N/` fallback, requires dated `/YYYY/MM/DD/` permalinks, and targets `.single__content` / `.entry-content` while stripping NY Post inline `See Also` / `Read Next` / newsletter / podcast boilerplate | `--author="Name"`, `--limit=8`, `--min-words=600`, `--opinion-only` (`--opinion`), `--section=a,b`, `--max-pages=4`, `--delay=350`, `--out=FILE`, `--overwrite` |
| `fetch-substack-urls.js` | Substack & custom domains (e.g. `conradblack.substack.com`, `www.thefp.com`) — `/api/v1/archive` JSON API with `{ posts, nextCursor }` keyset pagination, automatic custom-domain apex → `www.` retry on 404, and automatic RSS `/feed` fallback; skips all gated audiences (`only_paid`, `only_subscribers`, `founding`) and audio/podcast posts by default | `--author="Name"`, `--search="Term"`, `--any-author`, `--limit=7`, `--min-words=200`, `--page-size=12` (max `25`), `--rss`, `--include-paid` (`--include-gated`), `--include-audio`, `--probe-chars`, `--out=FILE`, `--overwrite` |
| `fetch-x-urls.js` | X (Twitter) — paginates FxTwitter v2 `/2/profile/:handle/articles` and `/2/profile/:handle/statuses` (with headless Firefox fallback); pins X Articles strictly to their canonical root status ID without merging reader replies, unrolls genuine self-threads while dropping third-party `@handle` replies, and detects post language (`detectLanguage`) so bilingual accounts can filter or pre-comment non-target languages | `--author="Name"`, `--min-words=150`, `--limit=10`, `--lang=CODE`, `--comment-other-lang`, `--posts-only` (`--no-articles`), `--max-pages=15`, `--delay=250`, `--no-replies`, `--verbose` (`-v`), `--out=FILE`, `--browser`, `--overwrite` |
| `fetch-wp-urls.js` | WordPress sites (e.g. `joelkotkin.com`) — `/wp-json/wp/v2/posts` REST API; detects syndicated excerpts | `--author="Name"`, `--limit=10`, `--follow-syndicated`, `--overwrite` |
| `fetch-medium-urls.js` | Medium — author RSS XML feed (`<handle>.medium.com/feed` / `medium.com/feed/@<handle>`); skips truncated Partner Program snippets by default | `--author="Name"`, `--limit=10`, `--min-words=200`, `--include-paid`, `--out=FILE`, `--overwrite` |

```bash
# General news/magazine author fetcher — target National Review /corner/ with per-URL skip logging
bun fetch-author-urls.js https://www.nationalreview.com/author/noah-rothman \
  --author="Noah Rothman" --include-path=/corner/ \
  --limit=8 --min-words=250 --max-probes=60 --verbose --overwrite

# Dedicated New York Post fetcher (bare slug or --author auto-slug, optional --opinion-only)
bun fetch-nypost-urls.js miranda-devine --author="Miranda Devine" --limit=8 --min-words=600 --overwrite
bun fetch-nypost-urls.js --author="Michael Goodwin" --opinion-only --limit=8 --min-words=600 --overwrite

# X fetcher — pull 10 active English X Articles/posts while pre-commenting French pieces for review
bun fetch-x-urls.js brivael --author="Brivael Le Pogam" \
  --lang=en --comment-other-lang --min-words=100 --limit=10 --max-pages=15 --overwrite

# X fetcher — inspect non-article timeline posts/threads only
bun fetch-x-urls.js brivael --author="Brivael Le Pogam" \
  --posts-only --lang=en --comment-other-lang --min-words=100 --limit=10 --overwrite

# Substack, WordPress, and Medium fetchers
bun fetch-substack-urls.js conradblack --author="Conrad Black" --limit=10 --min-words=300 --overwrite
bun fetch-wp-urls.js https://joelkotkin.com --author="Joel Kotkin" --follow-syndicated --overwrite
bun fetch-medium-urls.js avi-loeb --author="Avi Loeb" --overwrite
```

> **Tip (`fetch-author-urls.js` & `fetch-x-urls.js` diagnostics):** Multi-author sites often place other writers' links inside `<main>` recirculation panels. By default `fetch-author-urls.js` verifies every probed article's JSON-LD `author`/`creator` (resolving `@graph` `@id` references) and HTML `<meta name="author">` / `rel="author"` tags against `--author` (allowing middle initials) and rejects mismatches as `wrong-author` (pass `--any-author` to disable). On bilingual X accounts, `--lang=en --comment-other-lang` keeps non-English posts visible in the `.txt` file prefixed with `# ` without consuming your `--limit` quota. Add `--verbose` (`-v`) to either script to inspect per-URL skip reasons.

### Step B: Iteratively Evolve a Verse Persona (`grow-verse-profile.js`)

`grow-verse-profile.js` reads each column in sequence (using direct Substack `/api/v1/posts/<slug>` JSON extraction when applicable, skipping already-ingested URLs unless `--force` is passed, and skipping truncated Substack paywall previews unless `--allow-paid-preview` is passed) and refines two files in `author-profiles/`:
- `author-profiles/<slug>.json` — structured profile storing `readingsCount`, `ingestedUrls`, primary and secondary `verseGenreMatch`, `stylisticInvariants`, 3–5 verbatim prose `voiceExemplars`, `antiPatterns`, a concise (~220–360 word) `masterVersePrompt`, and `evolutionLog`.
- `author-profiles/<slug>-prompt.md` — human-readable inspection card with the retained voice exemplars and latest calibration stanza.

On each reading, the LLM separates invariant voice from one-off anecdotes, enforces elastic acoustic scansion, and matches the author to a primary and secondary form from the 9-genre verse taxonomy (`HORATIAN_EPISTOLARY_COUPLETS`, `SWIFTIAN_HUDIBRASTIC_OCTOSYLLABICS`, `BYRONIC_OTTAVA_RIMA`, `AUDENESQUE_SOCIETY_QUATRAINS`, `KIPLINGESQUE_COPYBOOK_BALLAD`, `CHESTERTONIAN_PARADOX_CHANT`, `JUVENALIAN_DECLAMATORY_SATIRE`, `MARTIAL_PARKER_EPIGRAMS`, `DRY_COMMON_MEASURE_BALLAD`).

```bash
# Train from a fetched URL list (defaults to gemini-helium via model-registry.js)
bun grow-verse-profile.js --author="Conrad Black" --urls-file=conrad-black-urls.txt

# Combine free site columns and X posts into a single evolving profile
bun grow-verse-profile.js --author="Noah Rothman" --urls-file=noah-rothman-urls.txt
bun grow-verse-profile.js --author="Noah Rothman" --urls-file=noah-rothman-x-urls.txt

# Train a single URL while nudging genre diversity away from Horatian couplets
bun grow-verse-profile.js --author="Miranda Devine" \
  --url="https://nypost.com/..." --no-horatian --4-argon
```

| Flag | What it does |
|---|---|
| `--author="Name"` | Author display name and output slug (`author-profiles/<slug>.json`) |
| `--url=<url>` / `--urls-file=<file>` | Ingest a single column or iterate through a fetched URL list |
| `--genre=<KEY>` / `--form=<KEY>` | Lock `primaryGenreKey` to a specific form from the 9-genre taxonomy |
| `--exclude=<KEY>` / `--no-horatian` | Exclude an already-overused genre key to keep author personas distinct |
| `--helium` (default) / `--4-hydrogen` / `--4-argon` / `--4-neon` / `--3.8-flash` / `--3.5-lite` / `--grok` / `--model=<id>` / `--thinking=<level>` | Select profile-evolution model via `model-registry.js` |
| `--allow-paid-preview` | Allow training on a truncated Substack paywall preview (skipped by default) |
| `--force` | Re-read a URL already recorded in `ingestedUrls` |

### Step C: Rewrite Articles into Author-Profiled Verse (`generate-links9.js --url= --profile=`)

Passing `--url=` with `--profile=<slug>` loads `author-profiles/<slug>.json` (including its `voiceExemplars`), extracts the full source text (direct Substack `/api/v1/posts/<slug>` & Reader `p-<id>` API, X Articles pinned to their canonical root URL and strict self-threads, OGS/Playwright, or YouTube transcripts/Whisper fallback), handles multi-chunk essays without premature closing cadences, and writes `posts/verse-<slug>-<url>-<timestamp>.md` with `rendered: false`, `status: "draft_prompts"`, a collapsed scrape-debug drawer, and 3 editorial `## Visual Scene Prompts` (`Prompt 1:`–`Prompt 3:`).

```bash
# Rewrite a held-out article in the author's primary evolved poetic form (default: gemini-helium)
bun generate-links9.js --url="https://..." --profile=conrad-black

# Cross-lingual versification: transpose a French X Article strictly into English verse & scene prompts
bun generate-links9.js --url="https://x.com/brivael/status/2103827598023238004" \
  --profile=brivael-le-pogam --lang=en

# Use the author's evolved secondary verse form on the same piece
bun generate-links9.js --url="https://..." --profile=conrad-black --secondary-form

# Cross-pollination: filter another writer's article through this columnist's skeptical lens
bun generate-links9.js --url="https://..." --profile=miranda-devine --lens --4-argon

# Use Grok 4.7 or local llama.cpp Gemma 4 instead of Gemini
bun generate-links9.js --url="https://..." --profile=avi-loeb --grok
bun generate-links9.js --url="https://..." --profile=avi-loeb --12b
```

| Flag | What it does |
|---|---|
| `--url=<url>` | Enter single-URL versification mode |
| `--profile=<slug>` | Load `author-profiles/<slug>.json` and apply its `masterVersePrompt`, `voiceExemplars`, meter, invariants, and anti-patterns |
| `--lang=<CODE>` | Hard output language lock (e.g. `--lang=en`); keeps all stanzas and `## Visual Scene Prompts` in the target language even on foreign-language sources and records `output_language` in YAML front matter |
| `--secondary-form` (or `--alt-form`) | Switch from the profile's primary genre to its evolved `secondaryGenreKey` |
| `--lens` (or `--satirize`) | Cross-pollination mode: preserve the source article's facts while judging and reframing its premises through the profiled author's ironic lens |
| `--gemini` / `--helium` (default) / `--4-hydrogen` / `--4-argon` / `--4-neon` / `--3.8-flash` / `--3.5-lite` / `--grok` / `--12b` / `--e4b` / `--model=<id>` / `--thinking=<level>` | Choose versification engine via `model-registry.js` (`--12b` and `--e4b` hit local `llama.cpp` at `localhost:8080`) |

### Step D: Illustrate Draft Verse Posts (`verse-render.js`)

`verse-render.js` scans `posts/verse-*.md` (newest first) for unrendered drafts (`rendered: false`), renders each post's `Prompt 1:`–`Prompt 3:` scenes in ComfyUI (automatically generating 3 fallback scene prompts via `model-registry.js`, defaulting to `gemini-helium`, if an older draft lacks them), mirrors images to `site/public/images/`, injects `/chroma-drift.js`, and updates front matter to `rendered: true` / `status: "rendered"`.

```bash
# Render up to 3 latest unrendered verse posts with Krea-2 Turbo
bun verse-render.js --krea --limit=3

# Render a specific author profile's verse drafts with Lens Turbo (default) and 2 images per post
bun verse-render.js --lens --profile=conrad-black --images=2
```

| Flag | What it does |
|---|---|
| `--lens` / `--krea` (or `--krea2`) | ComfyUI image engine (default: `lens` Turbo BF16; `--krea` uses Krea-2 Turbo FP8) |
| `--unet=<file>` / `--lora=<file>` / `--lora-strength=0.6` | Optional Krea-2 UNET override and LoRA attachment |
| `--file=<filename.md>` / `--profile=<slug>` | Restrict rendering to one file or posts matching `verse-<slug>*` |
| `--images=3` | Number of scene prompts to render per post (default: `3`) |
| `--limit=N` / `--latest N` | Max number of posts to process in one run |
| `--model=<id>` / `--4-hydrogen` / `--4-argon` / `--4-neon` / `--3.8-flash` / `--3.5-lite` | Override the fallback scene-prompt model (default: `gemini-helium`) |
| `--force` | Re-render posts already marked `rendered: true` |

---

## Setup

- [Bun](https://bun.sh/)
- `XAI_API_KEY` and/or `GEMINI_API_KEY1`
- Optional: Chrome unpacked extension from `bookmark-auto-export/` (for Chrome Unstable bookmark ingestion), ComfyUI (with YuE2 3B, SheetSage2, ACE-Step 1.5, Krea2/Lens/Qwen, LTX-Video, Kokoro TTS), local `llama.cpp` server (for `--12b`/`--e4b` Gemma 4 versification), local `whisper.cpp` (`ggml-large-v3-turbo`), `ffmpeg`, `fluidsynth`, `python3` + `mido`, `abc2midi`/`midi2abc`, `yt-dlp`, Playwright (Firefox)

```bash
git clone https://github.com/owenkibel/sourceverse.git
cd sourceverse
bun install
export XAI_API_KEY=...
export GEMINI_API_KEY1=...
```

The Astro blog lives in `site/`. Generated Markdown in `posts/` is what [Latent Verse](https://latent-verse.pages.dev/) shows.

---

## Memory & Profiles (Do Not Mix)

| Path | Used by |
|---|---|
| `gemini_thread_ledger.json` | `vertical_thread18.js` (default Gemini track — fresh knowledge base) |
| `cumulative_thread_model.json` | `vertical_thread18.js --grok` (legacy Grok knowledge base, kept untouched for Grok) |
| `local_thread_ledger.json` | `vertical_thread18.js --12b` / `--e4b` (isolated local `llama.cpp` thread runs) |
| `cumulative_course_model.json` | `course_builder` / `voice_rewrite` (read-only in rewrite) |
| `author-profiles/<slug>.json` & `<slug>-prompt.md` | `grow-verse-profile.js` → `generate-links9.js --profile=` |
| `model-registry.js` | Shared LLM defaults (`gemini-helium` / `grok-4.7`), `GEMINI_SAFETY_BLOCK_NONE`, & CLI model flags across `vertical_thread18.js`, `generate-links9.js`, `grow-verse-profile.js`, and `verse-render.js` |

Course prompts are stored as `courses/<slug>/_prompt.md` (underscore so Astro does not glob them as posts). Published prose rewrites go to `posts/` only with `--publish`.

---

## Related

- Ballads: [The Epistemic Balladeer](https://epistemic-balladeer.vercel.app/) ([repo](https://github.com/owenkibel/epistemic-balladeer))
- Limericks: [Fifth Line](https://fifth-line.grok.me/) ([repo](https://github.com/owenkibel/fifth-line)), [Gemini edition](https://fifth-line-gemini.vercel.app/) ([repo](https://github.com/owenkibel/fifth-line-gemini))
- Earlier system: [Groetry](https://groetry.pages.dev) / [sourceverse0](https://github.com/owenkibel/sourceverse0)

## Status

Active. The poetry + media pipelines (`vertical_thread` and `ballad_pipeline`) are the core product. Courses/prose rewrites and author-oriented verse rewriting are active parallel experiments feeding the same Astro publication.

This project is the product of conversational coding in the Gemini and Grok web interfaces using the latest models. Script names increment as workflows evolve, and certain older script versions are kept as local backups using suffixes such as `-p`, `-pr`, etc.