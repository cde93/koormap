#!/bin/sh
# Maakt de klanken in sounds/sopraan, alt, tenor en bas uit epic-choir (zie sounds/LICENSE.txt).
# Gebruik: tools/epic-choir.sh <map met uitgepakte epic-choir> <map met ffmpeg.exe en ffprobe.exe>
# Per stem: klinker "ah", tien tonen (hele toonsafstanden), drie sterktes (p, mf, f).
# Elk bestand: 5,5 s, mono, mp3 64 kbit/s, op gelijke gemiddelde sterkte gezet: het volume regelt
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
  mkdir -p "$OUT/$name"
  for f in "$SRC/samples/$p/${p}_ah_"*.wav; do
    b=$(basename "$f" .wav); rest=${b#${p}_ah_}; layer=${rest%%_*}; note=${rest#*_}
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
      -af "volume=${gain}dB,alimiter=limit=0.95,afade=t=in:d=0.012,afade=t=out:st=5.4:d=0.1" -ac 1 -ar 44100 -b:a 64k "$OUT/$name/$m$l.mp3"
    echo "$name $m$l begint op $ss s"
  done
  echo "$name: $(ls "$OUT/$name" | wc -l) bestanden"
done
