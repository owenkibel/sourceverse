# Sourceverse

Sourceverse turns a slice of current pages — Chrome bookmarks, X posts, articles, the occasional video — into **metrical verse, a continuing thread, and media**. It also enriches exported ballads and limericks from [The Epistemic Balladeer](https://epistemic-balladeer.vercel.app/) and [Fifth Line](https://fifth-line-gemini.vercel.app/) with artwork, spoken recitation, and sung **YuE2** / **ACE-Step** covers. The live site is [Latent Verse](https://latent-verse.pages.dev/).

A separate, smaller experiment grows **prose courses and voice rewrites** from the same kind of URL. Those posts also land on Latent Verse; they do not replace the poetry pipelines.

Scripts are numbered as they evolve (`generate-links*.js`, `vertical_thread17_5.js`). Use the highest version in the repo.

---

## Pipelines Overview

```text
  bookmarks / URLs                 Epistemic Balladeer / Fifth Line (.zip)
         │                                           │
         ▼                                           │
  generate-links*.js   → ./x and posts/              │
         │                                           ▼
         ▼                                   ballad_pipeline.js
  vertical_thread17_5.js                             │
         │                                           │
         └───────────────┬───────────────────────────┘
                         │   (Krea / Lens / Qwen / LTX / Kokoro / run_yue.js)
                         │   ◄── ref_audio_pool/  ◄── midi2clean_opus.sh (Early Music MIDIs)
                         ▼
                  posts/ & images/  →  Astro site (site/)  →  [https://latent-verse.pages.dev/](https://latent-verse.pages.dev/)
```

Persistent thread memory lives in `cumulative_thread_model.json` (narrative arcs, hypotheses, forecast history). That file is for **threads only**. Course memory lives in a separate file.

---

## 1. Main Workflow: Bookmarks → Verse → Threads

### Ingest (`generate-links*.js`)

Takes a batch of recent bookmarks (default 40) or a single `--url=`. Drops music and Imagine hosts with `--ignore`. X posts try the public fx/vx JSON APIs first; Playwright stays further down the cascade. YouTube English auto-captions use local `yt-dlp`.

```bash
bun generate-links7.js --ignore music imagine
bun generate-links7.js --url="[https://x.com/user/status/](https://x.com/user/status/)..." --grok
```

### Grow a thread (`vertical_thread17_5.js`)

Reads a folder under `./x`, updates `cumulative_thread_model.json`, generates metrical verse, narrative arc, Mermaid semantic diagram, and structured forecast, then dispatches image, video, Kokoro TTS recitation, and music (`ACE-Step 1.5` or `YuE2 3B`). If Grok refuses the verse pass, the run aborts immediately rather than generating media on an empty string.

```bash
# Early-music YuE2 sung cover with Krea stills and injected paradigm
bun vertical_thread17_5.js --grok --krea --yue2 --early-music \
  --ref-audio=/home/owen/sourceverse/ref_audio_pool \
  --idea="$(cat idea.txt)" --thread=t4

# Cloud image + text-to-video + custom YuE2 CFG
bun vertical_thread17_5.js --grok --gemini-image --t2v --yue2 --yue-cfg=1.9 \
  --ref-audio=pool --duration=128 --thread=t4
```

### `vertical_thread17_5.js` Command Switches

| Flag | What it does |
|---|---|
| `--grok` | Use xAI (`grok-4.7`) instead of Gemini for text generation |
| `--thread=t4` | Process a single `./x/t*` folder |
| `--no-memory` | Stateless run; skips reading/writing `cumulative_thread_model.json` |
| `--idea="..."` | Inject an explicit underlying conjecture/paradigm into the prompt |
| `--canonical` / `--fortune` / `--limericks` | Inject a canonical hypothesis, `fortune` proverb, or limerick frame |
| `--krea` / `--lens` / `--qwen` / `--t2i <model>` | Local ComfyUI image engine (default: `z_turbo`) |
| `--gemini-image` / `--grok-imagine` | Cloud image backend (Gemini Nano Banana 2 Lite or Grok Imagine) |
| `--t2v` / `--gemini-video` | Text-to-video (instead of image-to-video) or Veo 3.1 cloud video |
| `--yue2` (or `--yue`) / `--gemini-audio` | Use local `run_yue.js` (YuE2 3B) or Gemini audio (default: ACE-Step 1.5) |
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

# Re-render songs only with custom CFG and optional LTX video
bun ballad_pipeline.js --dir=./staging_ballads --force --no-tts \
  --krea --ltx --yue2 --yue-cfg=1.8 --ref-audio=/home/owen/sourceverse/ref_audio_pool
```

### `ballad_pipeline.js` Command Switches

| Flag | What it does |
|---|---|
| `--dir=<path>` | Scan a specific subfolder instead of all of `posts/` |
| `--force` | Re-generate media even on posts marked `media_enriched: true` |
| `--backfill-meta` | Refresh YAML front matter, tags, and telemetry without running ComfyUI |
| `--no-tts` / `--no-song` | Skip Kokoro TTS recitation or music generation |
| `--krea` / `--lens` / `--qwen` / `--t2i <model>` / `--gemini-image` | Image backend (default: `krea`) |
| `--ltx` (or `--video`) / `--t2v` | Enable LTX-Video generation (image-to-video by default, or text-to-video with `--t2v`) |
| `--yue2` (or `--yue`) | Use `run_yue.js` instead of `run_acestep.js` |
| `--ref-audio[=<file\|dir>]` | Enable reference-conditioned Cover mode with Schema v2 scoring across subfolders |
| `--force-ref` | Force reference conditioning even when a post specifies `ref_style: "none"` |
| `--early-music` | Force Early Music vocal conditioning even when `early_music_ready: false` |
| `--yue-cfg=N` / `--cfg=N` | Override `YuE2GenerateMusic.cfg_scale` |
| `--ref-pocket` / `--raw-audio` | Temp conditioning pocket EQ / bypass output de-harshing EQ |
| `--no-promote-vocals` / `--no-mid-break` / `--intro-systems=N` / `--cot=MODE` | Pass-through controls for `run_yue.js` 2-pass vocal promotion |
| `--kokoro-cover` / `--speech-first` | Opt-in ducked Kokoro stanza interleaving |
| `--duration=N` | Override song duration (defaults: `60s` single limericks, `128s` covers, `165s` unconditioned ballads) |

---

## 3. Building the Early Music Reference Pool (`midi2clean_opus.sh`)

`midi2clean_opus.sh` (Fish shell) renders archival early-music MIDI files (`tpgettys`, Handel HWV, Telemann TWV, Bach BWV, English consorts, Scots tunes) via `mido`, `fluidsynth`, and `ffmpeg` into normalized 48 kHz Opus reference tracks under `~/sourceverse/ref_audio_pool`.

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

## Setup

- [Bun](https://bun.sh/)
- `XAI_API_KEY` and/or `GEMINI_API_KEY1`
- Optional: ComfyUI (with YuE2 3B, SheetSage2, ACE-Step 1.5, Krea2/Lens/Qwen, LTX-Video, Kokoro TTS), `ffmpeg`, `fluidsynth`, `python3` + `mido`, `abc2midi`/`midi2abc`, `yt-dlp`, Playwright for stubborn X pages

```bash
git clone [https://github.com/owenkibel/sourceverse.git](https://github.com/owenkibel/sourceverse.git)
cd sourceverse
bun install
export XAI_API_KEY=...
export GEMINI_API_KEY1=...
```

The Astro blog lives in `site/`. Generated Markdown in `posts/` is what [Latent Verse](https://latent-verse.pages.dev/) shows.

---

## Courses and Rewrites (Experiment)

A second memory, `cumulative_course_model.json`, stores **series** (Demagoguery 101, Snark 101, Humor 101, Satire 101, Black 101, Devine 101, …). Each run adds one layer and compresses a system prompt. No ComfyUI; output is prose modules and later rewrites.

This is optional. Most bookmarks should stay in `generate-links` / `vertical_thread`.

**Train a desk** (point at one article or a long X note):

```bash
bun course_builder5.js --url="https://..." --title="Black 101" --mode=prompt
bun course_builder5.js --url="https://..." --title="Devine 101" --mode=course
```

`--mode=prompt` grows a **craft** kit (how the desk writes). `--mode=course` grows an **analyst** kit (how to diagnose the pattern). Humor and satire are their own modes. `--reset` clears only that series in the JSON; delete `courses/<slug>/` if you want the markdown gone too.

**Rewrite a neutral page in a trained voice:**

```bash
bun voice_rewrite.js --url="[https://apnews.com/](https://apnews.com/)..." --title="Devine 101" --as=analyst
bun voice_rewrite.js --url="[https://x.com/user/status/](https://x.com/user/status/)..." --title="Black 101" --as=craft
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

## Memory (Do Not Mix)

| File | Used by |
|---|---|
| `cumulative_thread_model.json` | `generate-links` / `vertical_thread` |
| `cumulative_course_model.json` | `course_builder` / `voice_rewrite` (read-only in rewrite) |

Course prompts are stored as `courses/<slug>/_prompt.md` (underscore so Astro does not glob them as posts). Published rewrites go to `posts/` only with `--publish`.

---

## Related

- Ballads: [The Epistemic Balladeer](https://epistemic-balladeer.vercel.app/) ([repo](https://github.com/owenkibel/epistemic-balladeer))
- Limericks: [Fifth Line](https://fifth-line.grok.me/) ([repo](https://github.com/owenkibel/fifth-line)), [Gemini edition](https://fifth-line-gemini.vercel.app/) ([repo](https://github.com/owenkibel/fifth-line-gemini))
- Earlier system: [Groetry](https://groetry.pages.dev) / [sourceverse0](https://github.com/owenkibel/sourceverse0)

## Status

Active. The poetry + media pipelines (`vertical_thread` and `ballad_pipeline`) are the core product. Courses and rewrites are a prose experiment on the same bookmark stream. Script names increment as the workflows evolve.