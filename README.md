# Sourceverse

Sourceverse turns a slice of current pages — Chrome bookmarks, X posts, articles, and long-form YouTube talks/podcasts — into **metrical verse, continuing threads, and media**. It also enriches exported ballads and limericks from [The Epistemic Balladeer](https://epistemic-balladeer.vercel.app/) and [Fifth Line](https://fifth-line-gemini.vercel.app/) with artwork, spoken recitation, and sung **YuE2** / **ACE-Step** covers. The live site is [Latent Verse](https://latent-verse.pages.dev/).

Two smaller experiments run alongside the core poetry pipeline and publish to the same Astro site:
1. **Courses and prose rewrites** (`course_builder5.js` / `voice_rewrite.js`), which train analytical and craft desks from bookmarks.
2. **Author & speaker verse profiling** (`fetch-*-urls.js` → `grow-verse-profile.js` → `generate-links9.js --profile=` → `verse-render.js`), built around the counterfactual question: *if a given columnist, scientist, or podcast panel spoke in formal metrical verse instead of prose, what form would they use — and how would they render an unseen article or final interview act?*

Scripts are numbered as they evolve (`generate-links9.js`, `vertical_thread18_1.js`). Use the highest version in the repo. All core text pipelines share `model-registry.js`, defaulting Gemini calls to **`gemini-helium`** with `GEMINI_SAFETY_BLOCK_NONE`.

---

## Pipelines Overview

```mermaid
flowchart TB
  subgraph IN["1. Ingestion & Source Discovery"]
    direction LR
    EXT["Chrome Extension<br/>bookmark-auto-export/"] -->|"~/Downloads/chrome-bookmarks.json"| GLB["generate-links9.js<br/>(Bookmark Batch · model-registry)"]
    PLAT["Author Platforms<br/>X · Substack · NYPost · News · WP · Medium"] --> FETCH["fetch-*-urls.js<br/>&lt;author&gt;-urls.txt"]
    YT["Long-Form YouTube Video<br/>(One-Shot Single Video)"] -->|"yt-dlp VTT + Chapters<br/>+ Ad Stripping"| GVP
  end

  subgraph CORE["2. Thread, Ballad & Persona Pipelines"]
    direction TB
    GLB -->|"./x/t* & posts/links-*.md"| VT["vertical_thread18_1.js<br/>Default: Gemini Helium · Krea · YuE2<br/>(LTX &amp; Kokoro OFF by default)"]
    EB["Epistemic Balladeer /<br/>Fifth Line (.zip / .md)"] --> BP["ballad_pipeline.js"]
    EB -. "--seed= / --idea-file=" .-> VT
    FETCH --> GVP["grow-verse-profile.js<br/>Solo · Ensemble · Speaker Isolation<br/>One-Shot --slices=N --holdout-last"]
    GVP -->|"author-profiles/&lt;slug&gt;.json<br/>(+ musicalProfile)"| GLV["generate-links9.js --url= --profile=<br/>(--slice=N/N · --ensemble · --lens)"]
    GLV -->|"posts/verse-*.md"| VR["verse-render.js<br/>(Lens / Krea-2 Turbo)"]
  end

  subgraph STATE["3. Isolated Memory & Audio Pool"]
    direction LR
    GLED[("gemini_thread_ledger.json<br/>(Gemini default)")]
    XLED[("cumulative_thread_model.json<br/>(Legacy --grok)")]
    POOL[("ref_audio_pool/<br/>← midi2clean_opus.sh")]
  end

  VT <--> GLED
  VT <--> XLED
  POOL --> VT
  POOL --> BP

  VT --> OUT["posts/ &amp; images/ → Astro (site/) → latent-verse.pages.dev"]
  BP --> OUT
  VR --> OUT
```

Persistent thread memory uses **isolated per-provider ledgers** (narrative arcs, hypotheses, forecast history): `gemini_thread_ledger.json` is the fresh knowledge base for Gemini runs (default in `vertical_thread18_1.js`), `cumulative_thread_model.json` remains untouched for legacy `--grok` runs, and `local_thread_ledger.json` isolates local `llama.cpp` runs. Those files are for **threads only** — course memory (`cumulative_course_model.json`) and evolved verse personas (`author-profiles/`) stay separate.

---

## 1. Main Workflow: Bookmarks → Verse → Threads

### Resolving the Missing Unencrypted Chrome `Bookmarks` File (`bookmark-auto-export/`)

Recent builds of **Google Chrome Unstable (`google-chrome-dev`)** no longer leave an unencrypted plaintext `Bookmarks` JSON file on disk inside the user profile directory, storing bookmarks in encrypted storage instead. Because local Node/Bun ingestion scripts cannot read encrypted browser state directly, Sourceverse includes an unpacked Chrome Extension under `bookmark-auto-export/` (`manifest.json` and `background.js`):

1. Open `chrome://extensions` in Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select `~/sourceverse/bookmark-auto-export/`.
3. Whenever bookmarks change (or when triggered), the extension exports a fresh, unencrypted `chrome-bookmarks.json` into `~/Downloads/`.
4. `generate-links9.js` resolves bookmark files in priority order: `--bookmarks=<path>`, `~/Downloads/chrome-bookmarks.json`, `~/bookmarks.json`, and finally the legacy Chrome profile `Bookmarks` path — normalizing URLs and deduplicating entries before batching.

### Ingest (`generate-links9.js`)

Takes a batch of recent bookmarks (default 40; paginate with `--batch=N`) or a single `--url=`. Both bookmark batch curation and `--url=` versification use `model-registry.js` and default to **`gemini-helium`** (`DEFAULT_GEMINI_MODEL`) with `GEMINI_SAFETY_BLOCK_NONE`; switch models at any time with `--gemini`, `--grok`, `--helium`, `--4-hydrogen`, `--4-argon`, `--4-neon`, `--3.8-flash`, `--3.5-lite`, `--12b`, `--e4b`, `--model=<id>`, or `--thinking=<level>`.

Drops hosts with `--ignore`. X posts try the public fx/vx JSON APIs (including X Articles pinned to their canonical root URL and strict upward self-thread walking) before falling back to Playwright. YouTube URLs pull English VTT subtitles via `yt-dlp` (preserving `>>` speaker-transition markers and pulling chapter/description metadata), strip host-read podcast sponsor blocks automatically (`--keep-ads` to disable), and fall back to local `whisper.cpp` (`ggml-large-v3-turbo`) when captions are absent. Pass `--lang=en` (or any language code) to lock output verse, headings, and descriptions to a target language.

```bash
# Default bookmark batch curation (Gemini Helium via model-registry.js)
bun generate-links9.js --ignore music imagine
bun generate-links9.js --batch=1 --gemini --thinking=medium --ignore music imagine

# Curate a bookmark batch or single URL with Grok 4.7
bun generate-links9.js --grok --ignore music imagine
bun generate-links9.js --url="https://x.com/user/status/..." --grok
```

### Grow a Thread (`vertical_thread18_1.js`)

Fast-default, dual-engine, dual-ledger thread pipeline aligned with `model-registry.js`. Reads a folder under `./x`, generates metrical verse, narrative arc, Mermaid semantic diagram, and structured forecast, commits to the active provider's knowledge base, and dispatches media.

**Zero-switch fast defaults** (tuned for fast turnaround on a 16 GB VRAM workstation):
- **Text LLM:** **`gemini-helium`** (`DEFAULT_GEMINI_MODEL`) with `GEMINI_SAFETY_BLOCK_NONE` for candid analysis, comic verse, and native metrical ear, committing to its own fresh ledger **`gemini_thread_ledger.json`**.
- **Image:** **Krea 2 Turbo** (`run_krea.js`).
- **Music:** **YuE2 3B** (`run_yue.js`).
- **Video (LTX-Video) & Kokoro TTS:** **OFF by default** — opt in with `--ltx` / `--t2v` / `--gemini-video` and `--kokoro` / `--tts` whenever you want them. When video is off, the unused video prompt is still tucked inside a collapsed `<details>` block under Analytics.
- **Legacy Grok track (`--grok`):** Uses **`grok-4.7`** and continues reading/writing **`cumulative_thread_model.json`** untouched. If Grok refuses the verse pass, the run aborts immediately rather than generating media on an empty string.
- **Balladeer seeding (`--seed=` / `--idea-file=`):** Feed an exported Epistemic Balladeer `.md` file (YAML front matter is stripped automatically) or plain-text paradigm file directly into a thread pass.

```bash
# Zero-switch fast default (Gemini Helium + Krea 2 Turbo + YuE2 3B; no LTX, no Kokoro)
bun vertical_thread18_1.js --thread=t4

# Early-music YuE2 cover from the reference pool
bun vertical_thread18_1.js --thread=t4 --early-music --ref-audio=pool

# Seed directly from an Epistemic Balladeer export with medium thinking depth
bun vertical_thread18_1.js --thinking=medium \
  --seed=./posts/epistemic-ballads-2026-11-27/ballad.md \
  --ref-audio=pool --thread=t4

# Opt back into Kokoro spoken recitation and/or LTX video (or --t2v)
bun vertical_thread18_1.js --thread=t4 --kokoro --ltx

# Legacy Grok 4.7 track (continues adding to cumulative_thread_model.json untouched)
bun vertical_thread18_1.js --grok --early-music \
  --ref-audio=/home/owen/sourceverse/ref_audio_pool \
  --idea="$(cat idea.txt)" --thread=t4

# Switch music to ACE-Step 1.5, or run text-only without ComfyUI media
bun vertical_thread18_1.js --thread=t4 --acestep
bun vertical_thread18_1.js --thread=t4 --no-image --no-music
```

### `vertical_thread18_1.js` Command Switches

| Flag | Default / Behavior |
|---|---|
| `--gemini` *(default)* | Use default Gemini (`DEFAULT_GEMINI_MODEL` → `gemini-helium`) with `GEMINI_SAFETY_BLOCK_NONE` and fresh ledger `gemini_thread_ledger.json` |
| `--grok` | Use xAI (`grok-4.7`) and continue using legacy `cumulative_thread_model.json` untouched |
| `--helium` / `--4-hydrogen` / `--4-argon` / `--4-neon` / `--3.8-flash` / `--3.5-lite` / `--12b` / `--e4b` | Any model alias in `model-registry.js` (`--12b` / `--e4b` isolate into `local_thread_ledger.json`) |
| `--model=<id>` / `--thinking=<level>` | Explicit model ID override and Gemini thinking depth (`minimal`, `low`, `medium`, `high`, `xhigh`) |
| `--thread=t4` | Process a single `./x/t*` folder |
| `--no-memory` / `--ledger=<file>` | Stateless run (skip all ledger I/O) or override the active knowledge base JSON path |
| `--idea="..."` / `--seed=<path>` (`--idea-file=<path>`) | Inject an inline conjecture or seed from a file / Epistemic Balladeer `.md` export |
| `--canonical` / `--fortune` / `--limericks` | Inject a canonical hypothesis, `fortune` proverb, or limerick frame |
| `--krea` *(default)* / `--lens` / `--qwen` / `--z-turbo` / `--t2i <model>` | Local ComfyUI image engine (default: `krea`) |
| `--gemini-image` / `--grok-imagine` / `--no-image` | Cloud image backend (Gemini Nano Banana 2 Lite or Grok Imagine) or skip image rendering |
| `--yue2` *(default)* / `--acestep` (`--ace-step`, `--ace`) / `--no-music` (`--no-song`) | Music engine (default: `run_yue.js` YuE2 3B), switch to ACE-Step 1.5, or skip music |
| `--ltx` (`--video`) / `--t2v` / `--gemini-video` / `--no-video` (`--no-ltx`) | **Video is OFF by default.** Opt in with LTX image-to-video (`--ltx`), LTX text-to-video (`--t2v`), or Veo 3.1 (`--gemini-video`) |
| `--kokoro` (`--tts`) / `--no-tts` (`--no-kokoro`) | **Kokoro TTS is OFF by default.** Opt in for spoken poetry recitation (also auto-enabled by `--kokoro-cover`) |
| `--ref-audio[=<file\|dir>]` | Condition music on a locked file or recursively scan `ref_audio_pool/` (up to 2 levels deep) |
| `--early-music` | Force Early Music vocal-ballad prompt directives and `Celtic Folk, Folk` tag anchoring (auto-enabled on early-music filenames) |
| `--yue-cfg=N` / `--cfg=N` | Override `YuE2GenerateMusic.cfg_scale` (default `1.7` in Cover mode, `1.8` in Text-to-Music) |
| `--ref-pocket` / `--raw-audio` | Mild `-2.5 dB` @ 1.8 kHz EQ pocket on temp conditioning audio / bypass output de-harshing EQ (`3.2 kHz` / `9 kHz`) |
| `--no-promote-vocals` / `--intro-systems=N` / `--no-mid-break` / `--cot=MODE` | Pass-through controls for `run_yue.js` 2-pass `SheetSage2AudioToABC` vocal promotion |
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

## 6. Experiment 2: Author & Speaker Verse Profiling ("If a Columnist or Speaker Were a Poet")

A second rewriting experiment asks a different question: **if a specific columnist, scientist, podcast guest, or roundtable panel spoke in formal metrical verse instead of prose — preserving their understatement, cognitive posture, dry humor, verbal tics, and syntactic rhythm — what verse genres would they write, and how would they render an unseen column or live interview?**

Experiment 2 supports **four workflows** across prose outlets and YouTube video/podcast transcripts — all sharing `model-registry.js` (defaulting to **`gemini-helium`**):
1. **Multi-URL Solo Author Profiling** — pull free columns or speeches via `fetch-*-urls.js` and evolve a profile reading by reading.
2. **Ensemble Panel Profiling (`--mode=ensemble`)** — preserve multi-voice roundtable chemistry, interruptions, and friction pairs (e.g., *All-In Podcast*) as rhymed verse dialogue.
3. **Speaker Isolation & Solo Spinoffs (`--target-speaker`, `--interviewers`, `--from-ensemble`)** — strip interviewer questions or co-host banter to mine a single voice from multi-speaker podcasts (e.g., *Victor Davis Hanson* or a *David Sacks* spinoff from *All-In*).
4. **One-Shot Single-Video Training + Holdout Evaluation (`--slices=N --holdout-last` → `--slice=N/N`)** — slice a single 1–3 hour YouTube talk or interview into `N` clean acts, iteratively train a full prosodic & musical persona on Slices `1..(N-1)`, and immediately test it on the held-out final act (`Slice N/N`) with `generate-links9.js`.

### One-Shot Single-Video Workflow (Training → Holdout Verse → Render)

```mermaid
flowchart LR
  VID["Single Long YouTube Video<br/>(e.g. Dawkins LIVE 87m · JRE 2h+)"] --> EXTR["yt-dlp VTT + Chapters + Desc<br/>(or local Whisper fallback)"]
  EXTR --> CLEAN["cleanWebVttToTranscript()<br/>Preserves &gt;&gt; speaker turns<br/>+ stripSponsorAdReads()"]
  CLEAN --> SPLIT["splitTextIntoSlices(text, N)<br/>Snaps to &gt;&gt; turns / paragraphs"]

  SPLIT -->|"Slices 1 .. N-1<br/>(--slices=N --holdout-last)"| TRAIN["grow-verse-profile.js<br/>--target-speaker + --interviewers<br/>Iterative Reading #1 .. #(N-1)"]
  TRAIN --> PROF[("author-profiles/&lt;slug&gt;.json<br/>masterVersePrompt · exemplars<br/>primary/secondary genre · musicalProfile")]

  SPLIT -->|"Held-Out Slice N/N<br/>(unseen test act)"| GEN["generate-links9.js<br/>--profile=&lt;slug&gt; --slice=N/N<br/>--target-speaker --lang=en"]
  PROF --> GEN

  GEN -->|"posts/verse-*.md<br/>+ 3 Visual Scene Prompts"| RENDER["verse-render.js<br/>(Lens / Krea-2 Turbo<br/>+ musicalProfile)"]
  RENDER --> SITE["Astro Site (site/)<br/>latent-verse.pages.dev"]
```

### Step A: Discover Author URLs (Or Skip Straight to Step B for One-Shot Videos)

For multi-article or multi-episode runs, each `fetch-*` script writes a commented, deduplicated `<author-slug>-urls.txt` (or `-x-urls.txt`) file you can review or trim with `#` before training (holding out 1 URL gives an unseen test column):

| Script | Platform & Discovery Method | Key Flags |
|---|---|---|
| `fetch-author-urls.js` | General multi-site author fetcher (e.g. *National Review*, *New York Post*, magazine/WordPress author pages) — probes `<author-url>/feed/` and HTML `<link rel="alternate">` RSS/Atom feeds first, then paginates `/page/2/`… automatically if RSS is short or absent. Verifies anonymous body word count, checks JSON-LD paywall flags, enforces strict JSON-LD + HTML meta byline verification, and strips video/podcast/fundraising titles | `--author="Name"`, `--limit=8`, `--min-words=500`, `--include-path=a,b`, `--exclude-path=a,b`, `--allow-metered`, `--include-paid`, `--max-pages=5`, `--max-probes=N`, `--no-rss`, `--browser`, `--delay=450`, `--any-author`, `--verbose` (`-v`), `--out=FILE`, `--overwrite` |
| `fetch-nypost-urls.js` | Dedicated *New York Post* author fetcher (WordPress, free to read, no Playwright overhead) — accepts a bare slug (`miranda-devine`), full author URL, or `--author="Name"`; walks paginated RSS with HTML fallback, requires dated `/YYYY/MM/DD/` permalinks, and strips NY Post inline boilerplate | `--author="Name"`, `--limit=8`, `--min-words=600`, `--opinion-only` (`--opinion`), `--section=a,b`, `--max-pages=4`, `--delay=350`, `--out=FILE`, `--overwrite` |
| `fetch-substack-urls.js` | Substack & custom domains (e.g. `conradblack.substack.com`, `www.thefp.com`) — `/api/v1/archive` JSON API with keyset pagination, custom-domain apex → `www.` retry, and RSS fallback; skips gated audiences and audio posts by default | `--author="Name"`, `--search="Term"`, `--any-author`, `--limit=7`, `--min-words=200`, `--page-size=12` (max `25`), `--rss`, `--include-paid` (`--include-gated`), `--include-audio`, `--probe-chars`, `--out=FILE`, `--overwrite` |
| `fetch-x-urls.js` | X (Twitter) — paginates FxTwitter v2 `/2/profile/:handle/articles` and `/2/profile/:handle/statuses` (with headless Firefox fallback); pins X Articles strictly to canonical root IDs, unrolls genuine self-threads, and detects language (`detectLanguage`) for bilingual accounts | `--author="Name"`, `--min-words=150`, `--limit=10`, `--lang=CODE`, `--comment-other-lang`, `--posts-only` (`--no-articles`), `--max-pages=15`, `--delay=250`, `--no-replies`, `--verbose` (`-v`), `--out=FILE`, `--browser`, `--overwrite` |
| `fetch-wp-urls.js` | WordPress sites (e.g. `joelkotkin.com`) — `/wp-json/wp/v2/posts` REST API; detects syndicated excerpts | `--author="Name"`, `--limit=10`, `--follow-syndicated`, `--overwrite` |
| `fetch-medium-urls.js` | Medium — author RSS XML feed (`<handle>.medium.com/feed` / `medium.com/feed/@<handle>`); skips truncated Partner Program snippets by default | `--author="Name"`, `--limit=10`, `--min-words=200`, `--include-paid`, `--out=FILE`, `--overwrite` |

```bash
# General news/magazine author fetcher — target National Review /corner/
bun fetch-author-urls.js https://www.nationalreview.com/author/noah-rothman \
  --author="Noah Rothman" --include-path=/corner/ \
  --limit=8 --min-words=250 --max-probes=60 --verbose --overwrite

# Dedicated New York Post fetcher
bun fetch-nypost-urls.js miranda-devine --author="Miranda Devine" --limit=8 --min-words=600 --overwrite

# X fetcher — pull English X Articles while pre-commenting French pieces for review
bun fetch-x-urls.js brivael --author="Brivael Le Pogam" \
  --lang=en --comment-other-lang --min-words=100 --limit=10 --max-pages=15 --overwrite

# Substack, WordPress, and Medium fetchers
bun fetch-substack-urls.js conradblack --author="Conrad Black" --limit=10 --min-words=300 --overwrite
bun fetch-wp-urls.js https://joelkotkin.com --author="Joel Kotkin" --follow-syndicated --overwrite
bun fetch-medium-urls.js avi-loeb --author="Avi Loeb" --overwrite
```

### Step B: Evolve a Verse Persona (`grow-verse-profile.js`)

`grow-verse-profile.js` ingests prose articles or YouTube spoken transcripts (pulling `yt-dlp` VTT captions with `>>` speaker-transition markers, YouTube chapter/description metadata, automatic podcast sponsor ad stripping, 3-window sampling for long transcripts, and local Whisper fallback) and refines two files in `author-profiles/`:
- `author-profiles/<slug>.json` — structured profile storing `profileMode` (`solo` or `ensemble`), `readingsCount`, `ingestedUrls` (including `#slice=K/N` tags), primary and secondary `verseGenreMatch`, `stylisticInvariants`, 3–5 solo (or 4–6 ensemble) verbatim `voiceExemplars`, `antiPatterns`, optional `castRoster`/`castDynamics`/`chemistryArc`, a dedicated **`musicalProfile`** (genre tags, vocal character, meter, BPM, `refStyle`, `earlyMusicReady` — read by `verse-render.js`), a concise `masterVersePrompt`, and `evolutionLog`.
- `author-profiles/<slug>-prompt.md` — human-readable inspection card with cast table, musical profile, verbatim exemplars, and latest calibration stanza/dialogue.

**Verse taxonomies matched automatically:**
- **Solo (9 genres):** `HORATIAN_EPISTOLARY_COUPLETS`, `SWIFTIAN_HUDIBRASTIC_OCTOSYLLABICS`, `BYRONIC_OTTAVA_RIMA`, `AUDENESQUE_SOCIETY_QUATRAINS`, `KIPLINGESQUE_COPYBOOK_BALLAD`, `CHESTERTONIAN_PARADOX_CHANT`, `JUVENALIAN_DECLAMATORY_SATIRE`, `MARTIAL_PARKER_EPIGRAMS`, `DRY_COMMON_MEASURE_BALLAD`.
- **Ensemble (4 genres):** `RESTORATION_SALON_DIALOGUE`, `ARISTOPHANIC_DEBATE_AGON`, `GILBERTIAN_COMIC_ENSEMBLE`, `TAVERN_FLYTING_QUATRAINS`.

#### One-Shot Single-Video Examples (Train + Holdout in One Command)

`--slices=N --holdout-last` splits a single long YouTube interview into `N` clean, speaker-turn-aligned sequential acts, trains Readings `#1..#(N-1)` iteratively on the first `N-1` slices while isolating the target speaker from interviewers/hosts, and prints the exact `generate-links9.js --slice=N/N` command to versify the held-out final act:

```bash
# 1. Richard Dawkins LIVE (Thinkable, 87 min — fireside talk with Tom Nash + Sydney audience Q&A)
#    Trains Readings #1–#3 on the fireside conversation; holds out Slice 4/4 (Q&A) for unseen verse
bun grow-verse-profile.js \
  --author="Richard Dawkins" \
  --target-speaker="Richard Dawkins" \
  --interviewers="Tom Nash" \
  --slices=4 --holdout-last \
  --url="https://www.youtube.com/watch?v=qTO5rkuJNyA"

# 2. Joe Rogan Experience — Helen Andrews (2h+ podcast with automatic mid-roll sponsor stripping)
#    Trains Readings #1–#4 on Slices 1–4; holds out Slice 5/5 as unseen test act
bun grow-verse-profile.js \
  --author="Helen Andrews" \
  --target-speaker="Helen Andrews" \
  --interviewers="Joe Rogan,Jamie Vernon" \
  --slices=5 --holdout-last \
  --url="https://www.youtube.com/watch?v=QE8RUq-qiZI"
```

#### Multi-Episode Video, Ensemble & Spinoff Examples

```bash
# 3. Victor Davis Hanson — recurring interview show with speaker isolation
bun grow-verse-profile.js \
  --author="Victor Davis Hanson" \
  --target-speaker="Victor Davis Hanson" \
  --interviewers="Sami Winc,Jack Fowler" \
  --urls-file=vdh-yt-urls.txt

# 4. All-In Podcast — multi-voice ensemble panel (Restoration Salon / debate dialogue)
bun grow-verse-profile.js \
  --author="All-In Podcast" \
  --mode=ensemble \
  --cast="Jason Calacanis,Chamath Palihapitiya,David Friedberg,David Sacks" \
  --urls-file=all-in-yt-urls.txt

# 5. Solo Spinoff from Ensemble — isolate David Sacks using all-in-podcast.json fingerprints
#    as positive target cues and co-hosts as negative filters (with absent-speaker guard)
bun grow-verse-profile.js \
  --author="David Sacks" \
  --from-ensemble=all-in-podcast \
  --target-speaker="David Sacks" \
  --urls-file=all-in-podcast-yt-urls.txt

# 6. Prose columnist list & musicalProfile backfill on existing profiles
bun grow-verse-profile.js --author="Conrad Black" --urls-file=conrad-black-urls.txt
bun grow-verse-profile.js --backfill-music                     # all profiles missing musicalProfile
bun grow-verse-profile.js --backfill-music --profile=conrad-black --force
```

#### `grow-verse-profile.js` Command Switches

| Flag | What it does |
|---|---|
| `--author="Name"` | Author, guest, or show display name and output slug (`author-profiles/<slug>.json`) |
| `--url=<url>` / `--urls-file=<file>` | Ingest a single URL/video or iterate through a URL list |
| `--slices=N` / `--holdout-last` | **One-shot single-video mode:** split a long transcript cleanly at `>>` speaker turns into `N` sequential slices (`1..12`); `--holdout-last` trains on `1..(N-1)` and reserves Slice `N/N` for unseen testing |
| `--mode=solo\|ensemble` (`--ensemble`) / `--cast="A,B,C"` | Train a multi-voice roundtable dialogue profile tracking each panelist's role, verbal tics, and friction pairs |
| `--target-speaker="Name"` | Isolate ONLY the named speaker's turns from multi-speaker transcripts (includes absent-speaker guard) |
| `--interviewers="A,B"` (`--exclude-speakers="A,B"`) | Negative-filter list of hosts/interviewers whose questions, banter, and ad reads are ignored |
| `--from-ensemble=<slug>` | Spinoff a solo speaker using an existing ensemble profile's `castDynamics` as positive/negative voice fingerprints |
| `--backfill-music` (`--profile=<slug>`) | Generate/refresh `musicalProfile` for existing JSON profiles without altering `readingsCount` or `masterVersePrompt` |
| `--keep-ads` / `--no-yt-context` / `--no-follow-youtube` | Keep podcast sponsor reads (stripped by default), skip `yt-dlp` chapter/description lookup, or stop following X→YouTube links |
| `--no-whisper` / `--max-audio-sec=600` | Disable local Whisper fallback or cap extracted audio duration when YouTube VTT captions are unavailable |
| `--genre=<KEY>` (`--form=<KEY>`) / `--exclude=<KEY>` / `--no-horatian` | Lock or exclude a specific verse taxonomy key for persona diversity |
| `--gemini` / `--helium` *(default)* / `--4-hydrogen` / `--4-argon` / `--4-neon` / `--3.8-flash` / `--3.5-lite` / `--grok` / `--model=<id>` / `--thinking=<level>` | Select profile-evolution model via `model-registry.js` |
| `--allow-paid-preview` / `--force` | Allow training on truncated Substack previews / re-read URLs or slices already in `ingestedUrls` |

### Step C: Generate Verse on Unseen Articles or Held-Out Video Acts (`generate-links9.js --url= --profile=`)

Passing `--url=` with `--profile=<slug>` loads `author-profiles/<slug>.json` (including its `voiceExemplars` and `castDynamics`), extracts full source text (Substack API, X Articles & strict self-threads, OGS/Playwright, or YouTube VTT + chapters + sponsor-ad stripping / Whisper fallback), handles multi-chunk continuity without premature endings, and writes `posts/verse-<slug>-<url>[-sKofN]-<timestamp>.md` with `rendered: false`, `status: "draft_prompts"`, a collapsed scrape-debug drawer, and 3 editorial `## Visual Scene Prompts` (`Prompt 1:`–`Prompt 3:`).

```bash
# Versify the held-out Q&A act (Slice 4/4) of Richard Dawkins LIVE using his one-shot profile
bun generate-links9.js \
  --url="https://www.youtube.com/watch?v=qTO5rkuJNyA" \
  --profile=richard-dawkins \
  --target-speaker="Richard Dawkins" \
  --interviewers="Tom Nash" \
  --slice=4/4 --lang=en

# Versify the held-out final act (Slice 5/5) of Helen Andrews on Joe Rogan
bun generate-links9.js \
  --url="https://www.youtube.com/watch?v=QE8RUq-qiZI" \
  --profile=helen-andrews \
  --target-speaker="Helen Andrews" \
  --interviewers="Joe Rogan,Jamie Vernon" \
  --slice=5/5 --lang=en

# Stage an external article as an All-In Podcast rhymed roundtable debate (--lens)
bun generate-links9.js --url="https://..." --profile=all-in-podcast --lens

# Compress a 2-hour YouTube episode into 3 evenly spaced windows (Opening / Middle / Closing)
bun generate-links9.js --url="https://www.youtube.com/watch?v=..." --profile=all-in-podcast --sample-windows

# Cross-lingual versification: transpose a French X Article strictly into English verse
bun generate-links9.js --url="https://x.com/brivael/status/2103827598023238004" \
  --profile=brivael-le-pogam --lang=en

# Use secondary form, Grok 4.7, or local llama.cpp Gemma 4
bun generate-links9.js --url="https://..." --profile=conrad-black --secondary-form
bun generate-links9.js --url="https://..." --profile=avi-loeb --grok
bun generate-links9.js --url="https://..." --profile=avi-loeb --12b
```

| Flag | What it does |
|---|---|
| `--url=<url>` | Enter single-URL versification mode |
| `--profile=<slug>` | Load `author-profiles/<slug>.json` and apply its `masterVersePrompt`, `voiceExemplars`, meter, invariants, and anti-patterns |
| `--slice=K/N` | Select Act `K` of `N` using the exact same speaker-turn-aligned `splitTextIntoSlices()` partition as `grow-verse-profile.js --slices=N` |
| `--sample-windows` / `--max-chars=28000` | Sample Opening / Middle / Closing segments of a long video/article into a single cohesive token budget |
| `--mode=ensemble` (`--ensemble`) / `--cast="A,B,C"` | Force multi-speaker dramatic verse dialogue formatting with bold `**SPEAKER:**` cues |
| `--target-speaker="Name"` / `--from-ensemble=<slug>` / `--interviewers="A,B"` (`--exclude-speakers="A,B"`) | Isolate a single speaker's arguments from interviews or panel episodes (skips chunks with no target turns) |
| `--lang=<CODE>` | Hard output language lock (e.g. `--lang=en`) across stanzas and `## Visual Scene Prompts` |
| `--secondary-form` (`--alt-form`) | Switch from the profile's primary genre to its evolved `secondaryGenreKey` |
| `--lens` (`--satirize`) | Cross-pollination mode: preserve an external article's facts while reframing its premises through the profiled author or roundtable's lens |
| `--keep-ads` / `--no-yt-context` | Preserve podcast sponsor ad reads (stripped by default) or skip YouTube chapter/description metadata lookup |
| `--gemini` / `--helium` *(default)* / `--4-hydrogen` / `--4-argon` / `--4-neon` / `--3.8-flash` / `--3.5-lite` / `--grok` / `--12b` / `--e4b` / `--model=<id>` / `--thinking=<level>` | Choose versification engine via `model-registry.js` (`--12b` and `--e4b` hit local `llama.cpp` at `localhost:8080`) |

### Step D: Illustrate Draft Verse Posts (`verse-render.js`)

`verse-render.js` scans `posts/verse-*.md` (newest first) for unrendered drafts (`rendered: false`), reads the author profile's `musicalProfile` when synthesizing music, renders each post's `Prompt 1:`–`Prompt 3:` scenes in ComfyUI (automatically generating 3 fallback scene prompts via `model-registry.js`, defaulting to `gemini-helium`, if an older draft lacks them), mirrors images to `site/public/images/`, injects `/chroma-drift.js`, and updates front matter to `rendered: true` / `status: "rendered"`.

```bash
# Render up to 3 latest unrendered verse posts with Krea-2 Turbo
bun verse-render.js --krea --limit=3

# Render a specific author profile's verse drafts with Lens Turbo (default) and 2 images per post
bun verse-render.js --lens --profile=richard-dawkins --images=2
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
| `gemini_thread_ledger.json` | `vertical_thread18_1.js` (default Gemini track — fresh knowledge base) |
| `cumulative_thread_model.json` | `vertical_thread18_1.js --grok` (legacy Grok knowledge base, kept untouched for Grok) |
| `local_thread_ledger.json` | `vertical_thread18_1.js --12b` / `--e4b` (isolated local `llama.cpp` thread runs) |
| `cumulative_course_model.json` | `course_builder` / `voice_rewrite` (read-only in rewrite) |
| `author-profiles/<slug>.json` & `<slug>-prompt.md` | `grow-verse-profile.js` → `generate-links9.js --profile=` → `verse-render.js` |
| `model-registry.js` | Shared LLM defaults (`gemini-helium` / `grok-4.7`), `GEMINI_SAFETY_BLOCK_NONE`, & CLI model flags (`--gemini` → `DEFAULT_GEMINI_MODEL`) across `vertical_thread18_1.js`, `generate-links9.js`, `grow-verse-profile.js`, and `verse-render.js` |

Course prompts are stored as `courses/<slug>/_prompt.md` (underscore so Astro does not glob them as posts). Published prose rewrites go to `posts/` only with `--publish`.

---

## Related

- Ballads: [The Epistemic Balladeer](https://epistemic-balladeer.vercel.app/) ([repo](https://github.com/owenkibel/epistemic-balladeer))
- Limericks: [Fifth Line](https://fifth-line.grok.me/) ([repo](https://github.com/owenkibel/fifth-line)), [Gemini edition](https://fifth-line-gemini.vercel.app/) ([repo](https://github.com/owenkibel/fifth-line-gemini))
- Earlier system: [Groetry](https://groetry.pages.dev) / [sourceverse0](https://github.com/owenkibel/sourceverse0)

## Status

Active. The poetry + media pipelines (`vertical_thread18_1.js` and `ballad_pipeline.js`) are the core product. Courses/prose rewrites and author/speaker verse profiling are active parallel experiments feeding the same Astro publication.

This project is the product of conversational coding in the Gemini and Grok web interfaces using the latest models. Script names increment as workflows evolve, and certain older script versions are kept as local backups using suffixes such as `-p`, `-pr`, etc.
