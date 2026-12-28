#!/bin/sh
# Maakt de klanken in sounds/sopraan, alt, tenor en bas uit epic-choir (zie sounds/LICENSE.txt).
# Gebruik: tools/epic-choir.sh <map met uitgepakte epic-choir> <map met ffmpeg.exe en ffprobe.exe>
# Per stem: klinker "ah", tien tonen (hele toonsafstanden), drie sterktes (p, mf, f).
# Elk bestand: 80 ms overgeslagen (zoals de sfz van het pakket doet), 6 s, mono, mp3 64 kbit/s,
# en op gelijke gemiddelde sterkte gezet (-17 dB): het volume regelt de speler zelf.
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
    mean=$("$FF/ffmpeg.exe" -hide_banner -nostats -ss 0.08 -t 6 -i "$f" -af volumedetect -f null - 2>&1 | sed -n 's/.*mean_volume: \([-0-9.]*\) dB.*/\1/p')
    gain=$(awk "BEGIN { printf \"%.1f\", -17 - ($mean) }")
    "$FF/ffmpeg.exe" -hide_banner -loglevel error -y -ss 0.08 -t 6 -i "$f" \
      -af "volume=${gain}dB,alimiter=limit=0.95,afade=t=out:st=5.9:d=0.1" -ac 1 -ar 44100 -b:a 64k "$OUT/$name/$m$l.mp3"
  done
  echo "$name: $(ls "$OUT/$name" | wc -l) bestanden"
done
