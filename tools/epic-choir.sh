#!/bin/sh
# Maakt de klanken in sounds/sopraan, alt, tenor en bas uit epic-choir (zie sounds/LICENSE.txt).
# Gebruik: tools/epic-choir.sh <map met uitgepakte epic-choir> <map met ffmpeg.exe en ffprobe.exe>
# Per stem vijf klinkers (mappen a, o, oe, ie, e), tien tonen (hele toonsafstanden), drie sterktes
# (p, mf, f). Elk bestand: 5,5 s, mono, 32 kHz, mp3 56 kbit/s, op gelijke gemiddelde sterkte gezet: het volume regelt
# de speler zelf. De zangers zetten langzaam in (0,5 tot 1 s aanzwellen); voor het afspelen van
# noten is dat te traag, dus elk bestand begint waar de toon bijna op sterkte is (4 dB onder het
# aangehouden niveau, gemeten in stukjes van 20 ms), met een korte infade.
set -e
SRC="$1"; FF="$2"
OUT="$(dirname "$0")/../app/src/main/assets/web/sounds"
midi() { # C4 → 60, As2 → 46
  n=$(echo "$1" | sed 's/[0-9]*$//'); o=$(echo "$1" | sed 's/^[A-Za-z]*//')
  case $n in C) s=0;; Cs) s=1;; D) s=2;; Ds) s=3;; E) s=4;; F) s=5;; Fs) s=6;; G) s=7;; Gs) s=8;; A) s=9;; As) s=10;; B) s=11;; *) echo "onbekende toon $1" >&2; exit 1;; esac
  echo $(( (o + 1) * 12 + s ))
}
for pair in S:sopraan A:alt T:tenor B:bas; do
  p=${pair%%:*}; name=${pair##*:}
  rm -rf "$OUT/$name"
  for vp in ah:a oh:o oo:oe ee:ie eh:e; do
  src=${vp%%:*}; vw=${vp##*:}
  mkdir -p "$OUT/$name/$vw"
  for f in "$SRC/samples/$p/${p}_${src}_"*.wav; do
    b=$(basename "$f" .wav); rest=${b#${p}_${src}_}; layer=${rest%%_*}; note=${rest#*_}
    case $layer in p) l=p;; mf) l=m;; f) l=f;; *) continue;; esac
    m=$(midi "$note")
    ss=$("$FF/ffmpeg.exe" -hide_banner -nostats -t 4 -i "$f" -af "asetnsamples=882,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-" -f null - 2>/dev/null \
      | sed -n 's/.*RMS_level=//p' | awk '{ v[NR] = ($1 == "-inf" ? -120 : $1) } END {
          for (i = 76; i <= 175; i++) { sum += v[i]; cnt++ } steady = sum / cnt;
          at = 4; for (i = 1; i <= NR - 2; i++) if (v[i] >= steady - 4 && v[i+1] >= steady - 6 && v[i+2] >= steady - 6) { at = i; break }
          t = (at - 1) * 0.02 - 0.02; if (t < 0.08) t = 0.08; if (t > 1.6) t = 1.6; printf "%.2f", t }')
    mean=$("$FF/ffmpeg.exe" -hide_banner -nostats -ss $ss -t 5.5 -i "$f" -af volumedetect -f null - 2>&1 | sed -n 's/.*mean_volume: \([-0-9.]*\) dB.*/\1/p')
    gain=$(awk "BEGIN { printf \"%.1f\", -17 - ($mean) }")
    "$FF/ffmpeg.exe" -hide_banner -loglevel error -y -ss $ss -t 5.5 -i "$f" \
      -af "volume=${gain}dB,alimiter=limit=0.95,afade=t=in:d=0.012,afade=t=out:st=5.4:d=0.1" -ac 1 -ar 32000 -b:a 56k "$OUT/$name/$vw/$m$l.mp3"
    echo "$name $vw $m$l begint op $ss s"
  done
  done
  echo "$name: $(find "$OUT/$name" -name '*.mp3' | wc -l) bestanden"
done
# Het pakket mist een enkele opname (alt: "ee" zacht en "oo" midden op de laagste toon). Zo'n gat
# vullen met een andere sterkte van dezelfde toon, zodat de speler altijd een opname vindt.
for d in "$OUT"/sopraan/* "$OUT"/alt/* "$OUT"/tenor/* "$OUT"/bas/*; do
  for f in "$d"/*m.mp3 "$d"/*p.mp3 "$d"/*f.mp3; do
    [ -f "$f" ] || continue
    b=$(basename "$f" .mp3); m=${b%?}
    for l in p m f; do
      [ -f "$d/$m$l.mp3" ] || { cp "$f" "$d/$m$l.mp3"; echo "gat gevuld: $d/$m$l.mp3 (kopie van $b)"; }
    done
  done
done
