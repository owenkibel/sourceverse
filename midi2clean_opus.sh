#!/bin/fish

set SF2 "/usr/share/soundfonts/FluidR3_GM.sf2"
set MIDI_DIR "/run/media/owen/6fb06969-5781-4916-a058-ba808873b5a8/archived/newmidi/tpgettys"
set OUT_DIR ~/sourceverse/ref_audio_pool
set MAX_FILES 10
set KEEP_OLD 0
set TRANSPOSE 0
set FORCE_CHOIR 0
set ARIA_MODE 0
set CONSORT_MODE 0
set CONSORT_CHOIR 0
set VOCAL_POCKET 0
set LEAD_PROG 53
set LEAD_PROG_SET 0
set ACCOMP_PROG 24
set BASS_PROG 46
set ACCOMP_VEL 0.68
set AUTO_MOUNT 0
set DISK_UUID ""
set FILTER_TERMS

# Parse CLI flags:
#   --consort                  : preserve full polyphonic counterpoint with warm early-music instruments (recorder/viola/cello/harp/lute) & stereo spread
#   --consort-choir            : full polyphonic consort with a prominent vocal-formant top melody (Choir/Voice Oohs or KBH lead) + warm consort harmony
#   --aria / --solo-lead       : monophonic solo cantabile lead + plucked/choir accompaniment + continuo bass (choir-SF2 aware!)
#   --vocal-pocket             : opt-in gentle midrange EQ pocket (1.8kHz -3.5dB, 3.2kHz -2.0dB) on saved .opus (default: OFF so example audio stays rich)
#   --no-vocal-pocket          : explicitly disable vocal-pocket EQ
#   --lead-prog N              : override GM program for top lead (default: 53 Voice Oohs in --aria/--consort-choir; 74 Recorder in --consort)
#   --accomp-prog N            : GM program for plucked accomp in --aria mode (default: 24 Nylon Guitar/Lute; try 6 Harpsichord / 46 Harp)
#   --bass-prog N              : GM program for continuo bass in --aria mode (default: 46 Orchestral Harp; try 42 Cello / 70 Bassoon)
#   --accomp-vel F             : accompaniment velocity multiplier in --aria mode (default: 0.68)
#   --auto-mount               : if MIDI_DIR is missing, attempt to mount its UUID partition via udisksctl
#   --uuid <UUID>              : explicit partition UUID for --auto-mount (otherwise auto-detected from MIDI_DIR path)
#   --choir                    : reroute all channels to pure SATB vocal presets & fold notes into playable vocal range
#   --transpose N              : shift MIDI pitches by N semitones before range-fitting (e.g. --transpose -5)
#   --sf2 <name|path>          : SoundFont file or name inside /usr/share/soundfonts/
#   --limit N / --max N        : cap output count (default: 10)
#   --keep                     : keep existing tpgettys_*.opus files in OUT_DIR
#   --dir <path>               : override source MIDI folder
#   --out-dir <path>           : override output .opus folder
#   --<any-keyword>            : case-insensitive path/filename filter (e.g. --hwv --twv --bwv --rv)
set i 1
while test $i -le (count $argv)
    set arg $argv[$i]
    switch $arg
        case -h --help
            echo "Usage: ./midi2clean_opus.sh [--consort | --consort-choir | --aria | --choir] [--vocal-pocket] [--auto-mount] [--uuid UUID] [--lead-prog N] [--accomp-prog N] [--bass-prog N] [--accomp-vel F] [--transpose N] [--sf2 FILE] [--hwv] [--twv] [--limit N] [--keep]"
            exit 0
        case --consort
            set CONSORT_MODE 1
        case --consort-choir --consort-vocal
            set CONSORT_MODE 1
            set CONSORT_CHOIR 1
        case --aria --solo-lead --lute-song
            set ARIA_MODE 1
        case --vocal-pocket
            set VOCAL_POCKET 1
        case --no-vocal-pocket
            set VOCAL_POCKET 0
        case --auto-mount --automount
            set AUTO_MOUNT 1
        case --no-auto-mount --no-automount
            set AUTO_MOUNT 0
        case --uuid
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set DISK_UUID $argv[$i]
            end
        case '--uuid=*'
            set DISK_UUID (string replace -r '^--uuid=' '' -- $arg)
        case --lead-prog
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set LEAD_PROG $argv[$i]
                set LEAD_PROG_SET 1
            end
        case '--lead-prog=*'
            set LEAD_PROG (string replace -r '^--lead-prog=' '' -- $arg)
            set LEAD_PROG_SET 1
        case --accomp-prog
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set ACCOMP_PROG $argv[$i]
            end
        case '--accomp-prog=*'
            set ACCOMP_PROG (string replace -r '^--accomp-prog=' '' -- $arg)
        case --bass-prog
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set BASS_PROG $argv[$i]
            end
        case '--bass-prog=*'
            set BASS_PROG (string replace -r '^--bass-prog=' '' -- $arg)
        case --accomp-vel
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set ACCOMP_VEL $argv[$i]
            end
        case '--accomp-vel=*'
            set ACCOMP_VEL (string replace -r '^--accomp-vel=' '' -- $arg)
        case --choir
            set FORCE_CHOIR 1
        case --keep
            set KEEP_OLD 1
        case --limit --max -n
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set MAX_FILES $argv[$i]
            end
        case '--limit=*' '--max=*'
            set MAX_FILES (string replace -r '^--(limit|max)=' '' -- $arg)
        case --transpose -t
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set TRANSPOSE $argv[$i]
            end
        case '--transpose=*'
            set TRANSPOSE (string replace -r '^--transpose=' '' -- $arg)
        case --dir
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set MIDI_DIR $argv[$i]
            end
        case '--dir=*'
            set MIDI_DIR (string replace -r '^--dir=' '' -- $arg)
        case --out-dir
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set OUT_DIR $argv[$i]
            end
        case '--out-dir=*'
            set OUT_DIR (string replace -r '^--out-dir=' '' -- $arg)
        case '--filter=*'
            set raw_terms (string replace -r '^--filter=' '' -- $arg)
            for t in (string split ',' -- $raw_terms)
                test -n "$t"; and set -a FILTER_TERMS $t
            end
        case --sf2
            set i (math "$i + 1")
            if test $i -le (count $argv)
                set SF2 $argv[$i]
            end
        case '--sf2=*'
            set SF2 (string replace -r '^--sf2=' '' -- $arg)
        case '--*'
            set term (string replace -r '^--' '' -- $arg)
            test -n "$term"; and set -a FILTER_TERMS $term
        case '*'
            set -a FILTER_TERMS $arg
    end
    set i (math "$i + 1")
end

if not string match -qr '^[+-]?\d+$' -- "$TRANSPOSE"
    echo "❌ Invalid --transpose value: '$TRANSPOSE' (expected integer semitones, e.g. -5)"
    exit 1
end

if not string match -qr '^\d+$' -- "$LEAD_PROG"; or test "$LEAD_PROG" -gt 127
    echo "❌ Invalid --lead-prog value: '$LEAD_PROG' (expected GM program 0..127)"
    exit 1
end

if not string match -qr '^\d+$' -- "$ACCOMP_PROG"; or test "$ACCOMP_PROG" -gt 127
    echo "❌ Invalid --accomp-prog value: '$ACCOMP_PROG' (expected GM program 0..127)"
    exit 1
end

if not string match -qr '^\d+$' -- "$BASS_PROG"; or test "$BASS_PROG" -gt 127
    echo "❌ Invalid --bass-prog value: '$BASS_PROG' (expected GM program 0..127)"
    exit 1
end

if not string match -qr '^\d+(\.\d+)?$' -- "$ACCOMP_VEL"
    echo "❌ Invalid --accomp-vel value: '$ACCOMP_VEL' (expected positive float, e.g. 0.68)"
    exit 1
end

# In pure --consort mode (non-choir), default lead instrument to 74 (Recorder) unless explicitly overridden
if test "$CONSORT_MODE" -eq 1 -a "$CONSORT_CHOIR" -eq 0 -a "$LEAD_PROG_SET" -eq 0
    set LEAD_PROG 74
end

# Verify MIDI_DIR exists & is mounted (with optional udisksctl auto-mount fallback)
if not test -d "$MIDI_DIR"
    if test -z "$DISK_UUID"
        set matched_uuid (string match -r '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' -- "$MIDI_DIR")
        if test -n "$matched_uuid"
            set DISK_UUID $matched_uuid
        end
    end

    if test "$AUTO_MOUNT" -eq 1
        if test -z "$DISK_UUID"
            echo "❌ MIDI_DIR does not exist and no UUID could be detected from path: $MIDI_DIR"
            echo "   Pass --uuid <UUID> or --dir <mounted_path>."
            exit 1
        end

        set dev_path "/dev/disk/by-uuid/$DISK_UUID"
        if not test -e "$dev_path"
            echo "❌ Device for UUID $DISK_UUID not found ($dev_path). Is the drive connected?"
            exit 1
        end

        set existing_mp ""
        if type -q lsblk
            set existing_mp (lsblk -no MOUNTPOINT "$dev_path" 2>/dev/null | head -n 1 | string trim)
        end

        if test -z "$existing_mp"
            if not type -q udisksctl
                echo "❌ udisksctl not found; cannot auto-mount $dev_path."
                exit 1
            end
            echo "🔌 MIDI_DIR not mounted — attempting udisksctl auto-mount for $DISK_UUID..."
            udisksctl mount -b "$dev_path"
            if test $status -ne 0
                echo "❌ udisksctl mount failed for $dev_path."
                exit 1
            end
            if type -q lsblk
                set existing_mp (lsblk -no MOUNTPOINT "$dev_path" 2>/dev/null | head -n 1 | string trim)
            end
        end

        # If mounted at a different mountpoint than expected, remap the mount prefix
        if not test -d "$MIDI_DIR"; and test -n "$existing_mp"
            set rel_subpath (string replace -r "^.*/$DISK_UUID" '' -- "$MIDI_DIR")
            set candidate_dir "$existing_mp$rel_subpath"
            if test -d "$candidate_dir"
                echo "🔀 Remapped MIDI_DIR to mounted path: $candidate_dir"
                set MIDI_DIR "$candidate_dir"
            end
        end
    end

    if not test -d "$MIDI_DIR"
        echo "❌ MIDI directory does not exist (is the drive mounted?): $MIDI_DIR"
        if test -n "$DISK_UUID"
            echo "   👉 Re-run with --auto-mount, or mount manually:"
            echo "      udisksctl mount -b /dev/disk/by-uuid/$DISK_UUID"
        else
            echo "   👉 Mount the source drive or pass --dir <path>."
        end
        exit 1
    end
end

# Extra guard when MIDI_DIR is an empty unmounted mountpoint stub
if type -q mountpoint; and string match -q '/run/media/*' -- "$MIDI_DIR"
    set mount_root (string replace -r '^(/run/media/[^/]+/[^/]+).*$' '$1' -- "$MIDI_DIR")
    if test -d "$mount_root"; and not mountpoint -q "$mount_root"
        echo "⚠️  Warning: $mount_root is not an active mountpoint; MIDI_DIR may be an empty local stub."
    end
end

mkdir -p "$OUT_DIR"
if test "$KEEP_OLD" -eq 0
    find "$OUT_DIR" -maxdepth 1 -type f -name 'tpgettys_*.opus' -delete
end

# Recursively search MIDI_DIR (following symlinks safely), apply case-insensitive OR filter, shuffle, and cap at MAX_FILES
set selected_mids (python3 -c '
import os, sys, random

root_dir = sys.argv[1]
max_files = int(sys.argv[2])
terms = [t.lower() for t in sys.argv[3:] if t.strip()]

matches = []
visited_dirs = set()
for dirpath, dirnames, filenames in os.walk(root_dir, followlinks=True):
    try:
        st = os.stat(dirpath)
        dir_key = (st.st_dev, st.st_ino)
        if dir_key in visited_dirs:
            dirnames[:] = []
            continue
        visited_dirs.add(dir_key)
    except OSError:
        dirnames[:] = []
        continue

    for fn in filenames:
        if not fn.lower().endswith((".mid", ".midi")):
            continue
        full_path = os.path.join(dirpath, fn)
        rel_path = os.path.relpath(full_path, root_dir).lower()
        if not terms or any(t in rel_path for t in terms):
            matches.append(full_path)

sys.stderr.write(f"🔎 Matched {len(matches)} MIDI file(s)")
if terms:
    joined_terms = ", ".join(terms)
    sys.stderr.write(f" for filter [{joined_terms}]")
sys.stderr.write(f" — randomly selecting up to {max_files}.\n")

random.shuffle(matches)
for p in matches[:max_files]:
    print(p)
' "$MIDI_DIR" "$MAX_FILES" $FILTER_TERMS)

if test (count $selected_mids) -eq 0
    echo "⚠️  No matching MIDI files found in $MIDI_DIR."
    exit 1
end

# Allow passing either a full path or just a filename inside /usr/share/soundfonts/
if not test -f "$SF2"; and test -f "/usr/share/soundfonts/$SF2"
    set SF2 "/usr/share/soundfonts/$SF2"
end
test -f "$SF2"; or begin; echo "❌ SoundFont not found: $SF2"; exit 1; end

# Detect choir-only SoundFont (e.g., KBH-Real-Choir-V2.5.sf2)
set IS_CHOIR_SF2 0
if string match -qi '*choir*' -- (basename "$SF2")
    set IS_CHOIR_SF2 1
    if test "$ARIA_MODE" -eq 0 -a "$CONSORT_MODE" -eq 0
        set FORCE_CHOIR 1
    end
end

set eq_prefix ""
if test "$VOCAL_POCKET" -eq 1
    # Opt-in gentle midrange pocket (left OFF by default so embedded reference .opus stays rich)
    set eq_prefix "highpass=f=70,equalizer=f=1800:t=q:w=1.0:g=-3.5,equalizer=f=3200:t=q:w=1.4:g=-2.0,"
end

set mode_label "Original GM"
if test "$CONSORT_MODE" -eq 1 -a "$CONSORT_CHOIR" -eq 1
    set mode_label "Consort+Choir Lead"
else if test "$CONSORT_MODE" -eq 1
    set mode_label "Consort"
else if test "$ARIA_MODE" -eq 1
    set mode_label "Aria Solo-Lead"
else if test "$FORCE_CHOIR" -eq 1
    set mode_label "SATB Choir"
end

echo "🔊 Active SoundFont: "(basename "$SF2")" | Mode: $mode_label | Choir SF2: $IS_CHOIR_SF2 | Vocal-Pocket EQ: $VOCAL_POCKET | Transpose: $TRANSPOSE st"

set total_selected (count $selected_mids)
set file_idx 0

for mid in $selected_mids
    test -f "$mid"; or continue
    set file_idx (math "$file_idx + 1")
    set idx_tag (printf "%02d" $file_idx)

    set base (basename "$mid" | sed -E 's/\.[mM][iI][dD][iI]?$//' | tr ' [:upper:]' '_[:lower:]' | sed 's/[^a-z0-9_-]//g')
    test -n "$base"; or set base "track_$idx_tag"

    set tmp_mid "/tmp/tpgettys_proc_$base.mid"
    set tmp_wav "/tmp/tpgettys_clean_$base.wav"
    set out_opus "$OUT_DIR/tpgettys_"$idx_tag"_$base.opus"
    set render_mid "$mid"

    if test "$CONSORT_MODE" -eq 1 -o "$ARIA_MODE" -eq 1 -o "$FORCE_CHOIR" -eq 1 -o "$TRANSPOSE" -ne 0
        python3 -c '
import sys, re, struct, mido

(
    mid_in,
    sf2_path,
    mid_out,
    shift,
    choir_mode,
    aria_mode,
    consort_mode,
    consort_choir,
    is_choir_sf2,
    lead_prog,
    accomp_prog,
    bass_prog,
    accomp_vel,
    verbose,
) = (
    sys.argv[1],
    sys.argv[2],
    sys.argv[3],
    int(sys.argv[4]),
    int(sys.argv[5]),
    int(sys.argv[6]),
    int(sys.argv[7]),
    int(sys.argv[8]),
    int(sys.argv[9]),
    int(sys.argv[10]),
    int(sys.argv[11]),
    int(sys.argv[12]),
    float(sys.argv[13]),
    int(sys.argv[14]),
)

def parse_sf2_vocal_presets(sf2_file):
    """Descends into RIFF LIST/pdta chunks to extract vocal presets and playable [lokey, hikey] bounds."""
    chunks = {}
    try:
        data = open(sf2_file, "rb").read()
        pos = 12
        while pos + 8 <= len(data):
            cid = data[pos:pos+4]
            csize = struct.unpack("<I", data[pos+4:pos+8])[0]
            if cid == b"LIST" and pos + 12 <= len(data):
                ltype = data[pos+8:pos+12]
                if ltype == b"pdta":
                    sub = pos + 12
                    end = min(len(data), pos + 8 + csize)
                    while sub + 8 <= end:
                        scid = data[sub:sub+4]
                        scsize = struct.unpack("<I", data[sub+4:sub+8])[0]
                        chunks[scid] = data[sub+8:sub+8+scsize]
                        sub += 8 + scsize + (scsize & 1)
            else:
                chunks[cid] = data[pos+8:pos+8+csize]
            pos += 8 + csize + (csize & 1)
    except Exception:
        return []

    if not all(k in chunks for k in (b"phdr", b"pbag", b"pgen", b"inst", b"ibag", b"igen")):
        return []

    pbags = [struct.unpack("<HH", chunks[b"pbag"][i:i+4]) for i in range(0, len(chunks[b"pbag"]) - 3, 4)]
    pgens = [struct.unpack("<HH", chunks[b"pgen"][i:i+4]) for i in range(0, len(chunks[b"pgen"]) - 3, 4)]
    ibags = [struct.unpack("<HH", chunks[b"ibag"][i:i+4]) for i in range(0, len(chunks[b"ibag"]) - 3, 4)]
    igens = [struct.unpack("<HH", chunks[b"igen"][i:i+4]) for i in range(0, len(chunks[b"igen"]) - 3, 4)]

    inst_ranges = {}
    inst_recs = [
        (chunks[b"inst"][i:i+20].split(b"\x00")[0].decode("latin1", "ignore").strip(),
         struct.unpack("<H", chunks[b"inst"][i+20:i+22])[0])
        for i in range(0, len(chunks[b"inst"]) - 21, 22)
    ]
    for idx in range(len(inst_recs) - 1):
        _, b_start = inst_recs[idx]
        _, b_end = inst_recs[idx + 1]
        lo, hi = 127, 0
        global_lo, global_hi = 0, 127
        for b in range(b_start, min(b_end, len(ibags) - 1)):
            g_start, g_end = ibags[b][0], ibags[b + 1][0]
            z_lo, z_hi = None, None
            has_sample = False
            for g in range(g_start, min(g_end, len(igens))):
                oper, amt = igens[g]
                if oper == 43:  # keyRange
                    z_lo, z_hi = amt & 0xFF, (amt >> 8) & 0xFF
                elif oper == 53:  # sampleID
                    has_sample = True
            if b == b_start and not has_sample:
                if z_lo is not None:
                    global_lo, global_hi = z_lo, z_hi
            else:
                eff_lo = z_lo if z_lo is not None else global_lo
                eff_hi = z_hi if z_hi is not None else global_hi
                lo, hi = min(lo, eff_lo), max(hi, eff_hi)
        inst_ranges[idx] = (lo, hi) if lo <= hi else (36, 84)

    phdr_recs = [
        (chunks[b"phdr"][i:i+20].split(b"\x00")[0].decode("latin1", "ignore").strip(),
         *struct.unpack("<HHH", chunks[b"phdr"][i+20:i+26]))
        for i in range(0, len(chunks[b"phdr"]) - 37, 38)
    ]

    vocal_re = re.compile(r"choir|chorus|vocal|voice|vox|sopran|alto|tenor|bass|aah|ooh|sing", re.I)
    bad_re = re.compile(r"drum|oon|viol|clarinet|trombone|tuba|brass|lead|pick|fret|acoust|electr", re.I)
    all_presets, vocal_presets = [], []

    for idx in range(len(phdr_recs) - 1):
        name, preset, bank, b_start = phdr_recs[idx]
        b_end = phdr_recs[idx + 1][3]
        if name == "EOP" or bank >= 128:
            continue
        p_lo, p_hi = 127, 0
        global_plo, global_phi = 0, 127
        for b in range(b_start, min(b_end, len(pbags) - 1)):
            g_start, g_end = pbags[b][0], pbags[b + 1][0]
            z_lo, z_hi, inst_id = None, None, None
            for g in range(g_start, min(g_end, len(pgens))):
                oper, amt = pgens[g]
                if oper == 43:
                    z_lo, z_hi = amt & 0xFF, (amt >> 8) & 0xFF
                elif oper == 41:  # instrument
                    inst_id = amt
            if b == b_start and inst_id is None:
                if z_lo is not None:
                    global_plo, global_phi = z_lo, z_hi
            elif inst_id is not None and inst_id in inst_ranges:
                eff_lo = z_lo if z_lo is not None else global_plo
                eff_hi = z_hi if z_hi is not None else global_phi
                i_lo, i_hi = inst_ranges[inst_id]
                p_lo = min(p_lo, max(eff_lo, i_lo))
                p_hi = max(p_hi, min(eff_hi, i_hi))
        if p_lo > p_hi:
            p_lo, p_hi = 36, 84

        entry = (bank, preset, name, p_lo, p_hi)
        all_presets.append(entry)
        if (vocal_re.search(name) or (bank == 0 and preset in (52, 53, 54, 85))) and not bad_re.search(name):
            vocal_presets.append(entry)

    chosen = all_presets if 0 < len(all_presets) <= 25 else vocal_presets
    if not chosen:
        chosen = [(0, 52, "Choir Aahs", 36, 84), (0, 53, "Voice Oohs", 36, 84)]
    return sorted(chosen, key=lambda x: (x[3], x[4], x[0], x[1]))

def fold_into_range(note, lo, hi):
    """Shifts note by octaves (+/-12) until it fits inside [lo, hi] so no note is ever silent."""
    if lo > hi:
        return max(0, min(127, note))
    while note < lo and note + 12 <= hi:
        note += 12
    while note > hi and note - 12 >= lo:
        note -= 12
    return max(lo, min(hi, note))

mid = mido.MidiFile(mid_in, clip=True)

if consort_mode == 1:
    # Full-polyphony early-music consort (preserving all counterpoint & voice leading)
    tpb = mid.ticks_per_beat or 480
    meta_events = []
    seen_meta = set()
    stream_notes = {}   # (t_idx, orig_ch) -> list of [start_t, end_t, pitch, vel]
    stream_orig_prog = {}

    for t_idx, track in enumerate(mid.tracks):
        abs_t = 0
        active = {}
        for msg in track:
            abs_t += msg.time
            if msg.is_meta:
                if msg.type in ("set_tempo", "time_signature", "key_signature"):
                    sig = (abs_t, msg.type, tuple(msg.bytes()))
                    if sig in seen_meta:
                        continue
                    seen_meta.add(sig)
                    meta_events.append((abs_t, msg.copy(time=0)))
            elif msg.type == "program_change":
                ch = getattr(msg, "channel", 0)
                if ch != 9 and (t_idx, ch) not in stream_orig_prog:
                    stream_orig_prog[(t_idx, ch)] = msg.program
            elif msg.type == "note_on" and msg.velocity > 0:
                ch = getattr(msg, "channel", 0)
                if ch == 9:
                    continue
                active.setdefault((ch, msg.note), []).append((abs_t, msg.velocity))
            elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
                ch = getattr(msg, "channel", 0)
                if ch == 9:
                    continue
                q = active.get((ch, msg.note))
                if q:
                    st_t, vel = q.pop(0)
                    stream_notes.setdefault((t_idx, ch), []).append(
                        [st_t, max(st_t + 1, abs_t), msg.note, vel]
                    )
        for (ch, pitch), q in active.items():
            for st_t, vel in q:
                stream_notes.setdefault((t_idx, ch), []).append(
                    [st_t, max(st_t + tpb // 2, abs_t), pitch, vel]
                )

    if not stream_notes:
        mid.save(mid_out)
        sys.exit(0)

    # Sort streams from highest average pitch (Lead/Soprano) to lowest (Bass)
    ranked_streams = sorted(
        stream_notes.keys(),
        key=lambda k: (sum(n[2] for n in stream_notes[k]) / len(stream_notes[k]), len(stream_notes[k])),
        reverse=True,
    )

    max_cnt = max(len(stream_notes[k]) for k in ranked_streams)
    min_lead_cnt = max(10, int(0.15 * max_cnt))
    lead_candidates = [k for k in ranked_streams if len(stream_notes[k]) >= min_lead_cnt]
    lead_key = lead_candidates[0] if lead_candidates else ranked_streams[0]

    # Allocate up to 15 non-drum MIDI channels (skipping ch 9)
    avail_channels = [c for c in range(16) if c != 9]
    presets = parse_sf2_vocal_presets(sf2_path) if is_choir_sf2 else []
    if is_choir_sf2 and not presets:
        presets = [(0, 52, "Choir Aahs", 36, 84), (0, 53, "Voice Oohs", 36, 84)]

    # Gentle stereo spread for inner/lower consort voices; lead stays centered (pan=64)
    n_other = max(1, len(ranked_streams) - 1)
    other_idx = 0
    summary_parts = []

    out_mid = mido.MidiFile(type=1, ticks_per_beat=tpb)
    meta_tr = mido.MidiTrack()
    meta_events.sort(key=lambda x: x[0])
    prev_t = 0
    for abs_t, m in meta_events:
        m.time = max(0, abs_t - prev_t)
        prev_t = abs_t
        meta_tr.append(m)
    meta_tr.append(mido.MetaMessage("end_of_track", time=0))
    out_mid.tracks.append(meta_tr)

    for rank_i, key in enumerate(ranked_streams):
        ch = avail_channels[rank_i % len(avail_channels)]
        raw_notes = stream_notes[key]
        avg_pitch = (sum(n[2] for n in raw_notes) / len(raw_notes)) + shift
        orig_p = stream_orig_prog.get(key, -1)
        is_lead = (key == lead_key)

        if is_lead:
            pan = 64
            vol = 112 if (consort_choir or is_choir_sf2) else 108
            vel_scale = 1.08
            reverb = 40 if (consort_choir or is_choir_sf2) else 34
        else:
            if n_other == 1:
                pan = 54
            else:
                # Alternate left/right gently within 38..90
                frac = other_idx / float(max(1, n_other - 1))
                pan = int(round(38 + frac * 52))
            other_idx += 1
            vol = 82 if (consort_choir or is_choir_sf2) else 88
            vel_scale = 0.80 if (consort_choir or is_choir_sf2) else 0.86
            reverb = 42 if is_choir_sf2 else 36

        bank = 0
        lo, hi = 28, 96

        if is_choir_sf2:
            # Map each polyphonic voice cleanly to a register-appropriate choir preset
            n_p = len(presets)
            if is_lead:
                bank, prog, pname, lo, hi = presets[-1]
            else:
                # Lower rank_i -> higher pitch -> higher preset index
                frac_pos = 1.0 - (rank_i / float(max(1, len(ranked_streams) - 1)))
                p_idx = min(n_p - 1, max(0, int(round(frac_pos * (n_p - 1)))))
                bank, prog, pname, lo, hi = presets[p_idx]
            role = "Lead" if is_lead else f"V{rank_i+1}"
            label = f"{role}={pname}(b{bank}:p{prog})"
        else:
            # Warm GM early-music consort instrument mapping
            is_plucked_or_kb = orig_p in (0, 1, 2, 3, 4, 5, 6, 7, 24, 25, 46)
            if is_lead:
                prog = lead_prog  # 53 Voice Oohs in --consort-choir; 74 Recorder in --consort (or --lead-prog)
                label = f"Lead=p{prog}"
            elif is_plucked_or_kb:
                prog = 46 if avg_pitch >= 56 else 24  # Orchestral Harp or Nylon Lute
                label = f"V{rank_i+1}=p{prog}"
            elif avg_pitch < 51:
                prog = 42 if (rank_i % 2 == 0) else 70  # Cello or Bassoon
                label = f"Bass=p{prog}"
            elif avg_pitch < 60:
                prog = 41 if (rank_i % 2 == 0) else 42  # Viola or Cello
                label = f"Tenor=p{prog}"
            elif avg_pitch < 68:
                prog = 41 if (rank_i % 2 == 0) else 46  # Viola or Harp
                label = f"Alto=p{prog}"
            else:
                prog = 74 if (rank_i % 2 == 0) else 41  # Recorder or Viola
                label = f"Sopr=p{prog}"

        summary_parts.append(f"{label}[pan={pan}]")

        tr = mido.MidiTrack()
        tr.append(mido.MetaMessage("track_name", name=label, time=0))
        tr.append(mido.Message("control_change", control=0,  value=bank,   channel=ch, time=0))
        tr.append(mido.Message("control_change", control=32, value=0,      channel=ch, time=0))
        tr.append(mido.Message("program_change", program=prog,             channel=ch, time=0))
        tr.append(mido.Message("control_change", control=7,  value=vol,    channel=ch, time=0))
        tr.append(mido.Message("control_change", control=10, value=pan,    channel=ch, time=0))
        tr.append(mido.Message("control_change", control=91, value=reverb, channel=ch, time=0))

        evts = []
        for st_t, en_t, pitch, vel in raw_notes:
            shifted = pitch + shift
            fitted = fold_into_range(shifted, lo, hi) if is_choir_sf2 else max(24, min(108, shifted))
            s_vel = max(24, min(120, int(round(vel * vel_scale))))
            evts.append((st_t, 1, mido.Message("note_on",  note=fitted, velocity=s_vel, channel=ch, time=0)))
            evts.append((en_t, 0, mido.Message("note_off", note=fitted, velocity=0,     channel=ch, time=0)))
        evts.sort(key=lambda x: (x[0], x[1]))

        prev_t = 0
        for abs_t, _, msg in evts:
            msg.time = max(0, abs_t - prev_t)
            prev_t = abs_t
            tr.append(msg)
        tr.append(mido.MetaMessage("end_of_track", time=0))
        out_mid.tracks.append(tr)

    if verbose:
        tag = "Consort+Choir" if (consort_choir or is_choir_sf2) else "Consort"
        sys.stderr.write(f"🎻 {tag} ({len(ranked_streams)} voices): " + ", ".join(summary_parts) + "\n")

    out_mid.save(mid_out)

elif aria_mode == 1:
    # Solo-Lead + Accompaniment + Continuo Bass arrangement (now choir-SF2 aware!)
    tpb = mid.ticks_per_beat or 480
    chord_tol = max(1, tpb // 32)
    lead_lo, lead_hi = (48, 67) if shift <= -7 else (55, 76)

    lead_bank, acc_bank, bass_bank = 0, 0, 0
    l_prog, a_prog, b_prog = lead_prog, accomp_prog, bass_prog
    acc_lo, acc_hi = 33, 84
    bass_lo, bass_hi = 33, 84

    if is_choir_sf2:
        presets = parse_sf2_vocal_presets(sf2_path)
        if not presets:
            presets = [(0, 52, "Choir Aahs", 36, 84), (0, 53, "Voice Oohs", 36, 84)]
        n_p = len(presets)
        p_bass = presets[0]
        p_mid  = presets[n_p // 2]
        p_lead = presets[-1]
        lead_bank, l_prog, _, p_llo, p_lhi = p_lead
        acc_bank,  a_prog, _, acc_lo, acc_hi = p_mid
        bass_bank, b_prog, _, bass_lo, bass_hi = p_bass
        # Intersect solo singing tessitura with preset keyrange (fallback to preset range if disjoint)
        i_lo, i_hi = max(lead_lo, p_llo), min(lead_hi, p_lhi)
        lead_lo, lead_hi = (i_lo, i_hi) if i_lo <= i_hi else (p_llo, p_lhi)

    meta_events = []
    seen_meta = set()
    notes = []  # (start_t, end_t, track_idx, orig_ch, pitch, vel)

    for t_idx, track in enumerate(mid.tracks):
        abs_t = 0
        active = {}
        for msg in track:
            abs_t += msg.time
            if msg.is_meta:
                if msg.type in ("set_tempo", "time_signature", "key_signature"):
                    sig = (abs_t, msg.type, tuple(msg.bytes()))
                    if sig in seen_meta:
                        continue
                    seen_meta.add(sig)
                    meta_events.append((abs_t, msg.copy(time=0)))
            elif msg.type == "note_on" and msg.velocity > 0:
                ch = getattr(msg, "channel", 0)
                if ch == 9:
                    continue
                active.setdefault((ch, msg.note), []).append((abs_t, msg.velocity))
            elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
                ch = getattr(msg, "channel", 0)
                if ch == 9:
                    continue
                q = active.get((ch, msg.note))
                if q:
                    st_t, vel = q.pop(0)
                    notes.append((st_t, max(st_t + 1, abs_t), t_idx, ch, msg.note, vel))
        for (ch, pitch), q in active.items():
            for st_t, vel in q:
                notes.append((st_t, max(st_t + tpb // 2, abs_t), t_idx, ch, pitch, vel))

    if not notes:
        mid.save(mid_out)
        sys.exit(0)

    stream_stats = {}
    for st_t, en_t, t_idx, ch, pitch, vel in notes:
        key = (t_idx, ch)
        acc = stream_stats.setdefault(key, [0, 0])
        acc[0] += 1
        acc[1] += pitch

    lead_stream = None
    if len(stream_stats) >= 2:
        max_cnt = max(v[0] for v in stream_stats.values())
        min_req = max(10, int(0.15 * max_cnt))
        candidates = [(v[1] / v[0], k) for k, v in stream_stats.items() if v[0] >= min_req]
        if not candidates:
            candidates = [(v[1] / v[0], k) for k, v in stream_stats.items()]
        candidates.sort(reverse=True)
        lead_stream = candidates[0][1]

    notes.sort(key=lambda x: (x[0], -x[4]))
    buckets = []
    for n in notes:
        if not buckets or (n[0] - buckets[-1][0][0]) > chord_tol:
            buckets.append([n])
        else:
            buckets[-1].append(n)

    lead_notes = []
    accomp_notes = []
    bass_notes = []

    for grp in buckets:
        chosen_lead = None
        if lead_stream is not None:
            lead_cands = [n for n in grp if (n[2], n[3]) == lead_stream]
            if lead_cands:
                chosen_lead = max(lead_cands, key=lambda x: x[4])
        else:
            chosen_lead = max(grp, key=lambda x: x[4])

        for n in grp:
            st_t, en_t, t_idx, ch, pitch, vel = n
            shifted = pitch + shift
            if n is chosen_lead:
                fitted = fold_into_range(shifted, lead_lo, lead_hi)
                l_vel = max(48, min(118, int(round(vel * 1.05))))
                lead_notes.append([st_t, en_t, fitted, l_vel])
            else:
                if shifted < 52:
                    b_pitch = fold_into_range(shifted, bass_lo, bass_hi)
                    b_vel = max(24, min(105, int(round(vel * min(0.85, accomp_vel + 0.05)))))
                    bass_notes.append([st_t, en_t, b_pitch, b_vel])
                else:
                    a_pitch = fold_into_range(shifted, acc_lo, acc_hi)
                    a_vel = max(20, min(100, int(round(vel * accomp_vel))))
                    accomp_notes.append([st_t, en_t, a_pitch, a_vel])

    # Enforce strict monophony on Solo Lead so vocal phrasing is clean and cantabile
    lead_notes.sort(key=lambda x: x[0])
    for idx in range(len(lead_notes) - 1):
        if lead_notes[idx][1] > lead_notes[idx + 1][0]:
            lead_notes[idx][1] = max(lead_notes[idx][0] + 1, lead_notes[idx + 1][0])

    def build_voice_track(name, ch, bank, prog, vol, pan, reverb, note_list):
        tr = mido.MidiTrack()
        tr.append(mido.MetaMessage("track_name", name=name, time=0))
        tr.append(mido.Message("control_change", control=0,  value=bank,   channel=ch, time=0))
        tr.append(mido.Message("control_change", control=32, value=0,      channel=ch, time=0))
        tr.append(mido.Message("program_change", program=prog,             channel=ch, time=0))
        tr.append(mido.Message("control_change", control=7,  value=vol,    channel=ch, time=0))
        tr.append(mido.Message("control_change", control=10, value=pan,    channel=ch, time=0))
        tr.append(mido.Message("control_change", control=91, value=reverb, channel=ch, time=0))

        evts = []
        for st_t, en_t, p, v in note_list:
            evts.append((st_t, 1, mido.Message("note_on",  note=p, velocity=v, channel=ch, time=0)))
            evts.append((en_t, 0, mido.Message("note_off", note=p, velocity=0, channel=ch, time=0)))
        evts.sort(key=lambda x: (x[0], x[1]))

        prev_t = 0
        for abs_t, _, msg in evts:
            msg.time = max(0, abs_t - prev_t)
            prev_t = abs_t
            tr.append(msg)
        tr.append(mido.MetaMessage("end_of_track", time=0))
        return tr

    out_mid = mido.MidiFile(type=1, ticks_per_beat=tpb)

    meta_tr = mido.MidiTrack()
    meta_events.sort(key=lambda x: x[0])
    prev_t = 0
    for abs_t, m in meta_events:
        m.time = max(0, abs_t - prev_t)
        prev_t = abs_t
        meta_tr.append(m)
    meta_tr.append(mido.MetaMessage("end_of_track", time=0))
    out_mid.tracks.append(meta_tr)

    out_mid.tracks.append(build_voice_track("Solo Lead",      0, lead_bank, l_prog, 110, 64, 38 if is_choir_sf2 else 32, lead_notes))
    out_mid.tracks.append(build_voice_track("Accompaniment",  1, acc_bank,  a_prog,  78, 52, 42 if is_choir_sf2 else 26, accomp_notes))
    out_mid.tracks.append(build_voice_track("Continuo Bass",  2, bass_bank, b_prog,  84, 76, 40 if is_choir_sf2 else 24, bass_notes))

    if verbose:
        kind = "Aria Choir Mix" if is_choir_sf2 else "Aria Mix"
        sys.stderr.write(
            f"🎻 {kind}: Solo Lead=b{lead_bank}:p{l_prog} [{lead_lo}..{lead_hi}] ({len(lead_notes)} notes) | "
            f"Accomp=b{acc_bank}:p{a_prog} ({len(accomp_notes)} notes, vel*{accomp_vel}) | "
            f"Bass=b{bass_bank}:p{b_prog} ({len(bass_notes)} notes)\n"
        )

    out_mid.save(mid_out)

elif choir_mode == 1:
    presets = parse_sf2_vocal_presets(sf2_path)
    if not presets:
        presets = [(0, 52, "Choir Aahs", 36, 84), (0, 53, "Voice Oohs", 36, 84)]
    n_p = len(presets)
    reg_presets = [
        presets[0],
        presets[min(n_p - 1, max(0, n_p // 3))],
        presets[min(n_p - 1, max(0, (2 * n_p) // 3))],
        presets[-1],
    ]
    if verbose:
        labels = ["Bass", "Tenor", "Alto", "Soprano"]
        summary = ", ".join(
            f"{lbl}={p[2]} (b{p[0]}:p{p[1]} [{p[3]}..{p[4]}])"
            for lbl, p in zip(labels, reg_presets)
        )
        sys.stderr.write(f"🎙️  Vocal Registers: {summary}\n")

    REG_CHANNELS = [0, 1, 2, 3]
    REG_PANS = [78, 52, 74, 64]

    for t_idx, track in enumerate(mid.tracks):
        new_msgs = []
        if t_idx == 0:
            for reg_i, ch in enumerate(REG_CHANNELS):
                bank_num, prog_num, _, _, _ = reg_presets[reg_i]
                new_msgs.append(mido.Message("control_change", control=0,  value=bank_num,        channel=ch, time=0))
                new_msgs.append(mido.Message("control_change", control=32, value=0,               channel=ch, time=0))
                new_msgs.append(mido.Message("program_change", program=prog_num,                  channel=ch, time=0))
                new_msgs.append(mido.Message("control_change", control=10, value=REG_PANS[reg_i], channel=ch, time=0))
                new_msgs.append(mido.Message("control_change", control=91, value=48,              channel=ch, time=0))

        active_notes = {}
        for msg in track:
            if msg.type == "program_change":
                if new_msgs:
                    new_msgs[-1].time += msg.time
                continue
            elif msg.type == "control_change" and msg.control in (0, 32):
                if new_msgs:
                    new_msgs[-1].time += msg.time
                continue
            elif msg.type == "note_on" and msg.velocity > 0:
                orig_ch = getattr(msg, "channel", 0)
                if orig_ch == 9:
                    if new_msgs:
                        new_msgs[-1].time += msg.time
                    continue
                transposed = msg.note + shift
                if transposed < 52:
                    reg = 0  # Bass
                elif transposed < 60:
                    reg = 1  # Tenor
                elif transposed < 68:
                    reg = 2  # Alto
                else:
                    reg = 3  # Soprano

                _, _, _, lo, hi = reg_presets[reg]
                fitted_note = fold_into_range(transposed, lo, hi)
                target_ch = REG_CHANNELS[reg]

                active_notes.setdefault((orig_ch, msg.note), []).append((target_ch, fitted_note))
                msg.channel = target_ch
                msg.note = fitted_note
                new_msgs.append(msg)
            elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
                orig_ch = getattr(msg, "channel", 0)
                if orig_ch == 9:
                    if new_msgs:
                        new_msgs[-1].time += msg.time
                    continue
                q = active_notes.get((orig_ch, msg.note))
                if q:
                    target_ch, fitted_note = q.pop(0)
                else:
                    target_ch = REG_CHANNELS[0]
                    fitted_note = max(0, min(127, msg.note + shift))
                msg.channel = target_ch
                msg.note = fitted_note
                new_msgs.append(msg)
            else:
                new_msgs.append(msg)
        track[:] = new_msgs
    mid.save(mid_out)
else:
    # Standard instrumental transpose (preserving original GM instruments)
    for track in mid.tracks:
        active_notes = {}
        for msg in track:
            ch = getattr(msg, "channel", 0)
            if ch == 9:
                continue
            if msg.type == "note_on" and msg.velocity > 0:
                shifted = max(0, min(127, msg.note + shift))
                active_notes.setdefault((ch, msg.note), []).append(shifted)
                msg.note = shifted
            elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
                q = active_notes.get((ch, msg.note))
                msg.note = q.pop(0) if q else max(0, min(127, msg.note + shift))
    mid.save(mid_out)
' "$mid" "$SF2" "$tmp_mid" "$TRANSPOSE" "$FORCE_CHOIR" "$ARIA_MODE" "$CONSORT_MODE" "$CONSORT_CHOIR" "$IS_CHOIR_SF2" "$LEAD_PROG" "$ACCOMP_PROG" "$BASS_PROG" "$ACCOMP_VEL" (test "$file_idx" -eq 1; and echo 1; or echo 0)

        if test $status -ne 0 -o ! -f "$tmp_mid"
            echo "   ⚠️ MIDI preprocessing failed for "(basename "$mid")", skipping..."
            rm -f "$tmp_mid"
            continue
        end
        set render_mid "$tmp_mid"
    end

    echo "🎹 [$file_idx/$total_selected] Rendering MIDI: "(basename "$mid")" ..."
    fluidsynth -ni -g 1.0 -r 48000 -F "$tmp_wav" "$SF2" "$render_mid" >/dev/null 2>&1
    rm -f "$tmp_mid"

    if not test -f "$tmp_wav"
        echo "   ⚠️ FluidSynth failed on "(basename "$mid")", skipping..."
        continue
    end

    set dur (ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "$tmp_wav" | cut -d. -f1)
    test -n "$dur"; or set dur 120

    if test "$dur" -lt 120
        ffmpeg -y -stream_loop -1 -i "$tmp_wav" -t 163 \
            -af "$eq_prefix""loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=out:st=160:d=2.5,apad=pad_dur=3,atrim=0:165" \
            -ar 48000 -ac 2 -c:a libopus -b:a 160k "$out_opus" -loglevel error
    else
        set play_dur (math "min(163, $dur)")
        set fade_start (math "max(5, $play_dur - 3)")
        ffmpeg -y -i "$tmp_wav" -t $play_dur \
            -af "$eq_prefix""loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=out:st=$fade_start:d=2.5,apad=pad_dur=3,atrim=0:$play_dur" \
            -ar 48000 -ac 2 -c:a libopus -b:a 160k "$out_opus" -loglevel error
    end

    rm -f "$tmp_wav"
    echo "   ✅ Saved: $out_opus"
end
