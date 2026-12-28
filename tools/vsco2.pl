#!/usr/bin/perl
# Maakt de orkestklanken in sounds/<instrument>/ uit VSCO 2 Community Edition (CC0, zie
# sounds/LICENSE.txt). Haalt alleen de opnames op die nodig zijn.
# Gebruik: perl tools/vsco2.pl <werkmap voor de downloads> <map met ffmpeg.exe>
# Per instrument: de aangehouden tonen, per opgenomen toon één opname (de sterkte die bij een
# gewone aanslag hoort), mono, 32 kHz, mp3 56 kbit/s. De toonhoogte van elke opname komt uit de
# sfz-bestanden van het pakket (tak SFZ). Aangehouden klanken: op gelijke gemiddelde sterkte, en
# het bestand begint waar de toon bijna op sterkte is (6 dB onder het aangehouden niveau).
# Wegstervende klanken (harp, pauken): op gelijke piek, stilte aan het begin eraf.
# Schrijft aan het eind de tabel voor SOUNDS in player.js naar de uitvoer.
use strict; use warnings;
my ($work, $ffdir) = @ARGV;
die "gebruik: vsco2.pl <werkmap> <ffmpeg-map>\n" unless $work && $ffdir;
my $ff = "$ffdir/ffmpeg.exe";
(my $out = $0) =~ s{[^/\\]+$}{../app/src/main/assets/web/sounds};
my $raw = 'https://raw.githubusercontent.com/sgossner/VSCO-2-CE';
# naam => [sfz-bestanden, wegstervend?]
my @inst = (
  [viool => ['ViolinEnsSusVib'], 0], [altviool => ['ViolaEnsSusVib'], 0], [cello => ['CelloEnsSusVib'], 0],
  [contrabas => ['ContrabassSusVB'], 0], [fluit => ['FluteSusVib'], 0], [hobo => ['OboeSusVib'], 0],
  [klarinet => ['ClarinetSus'], 0], [fagot => ['BassoonSus'], 0], [hoorn => ['FHornSus'], 0],
  [trompet => ['TrumpetSus'], 0], [trombone => ['TromboneSus'], 0], [tuba => ['TubaSus'], 0],
  [pauken => ['Timpani'], 1], [harp => ['Harp'], 1], [orgel => ['OrganLoudPedal', 'OrganLoud'], 0],
);
mkdir $work; mkdir "$work/sfz"; mkdir "$work/wav";
sub fetch { my ($url, $to) = @_; return if -s $to; system('curl', '-s', '--fail', '-L', '-o', $to, $url) == 0 or die "download mislukt: $url\n"; }
sub enc { my $p = shift; $p =~ s/([^A-Za-z0-9_.\/-])/sprintf('%%%02X', ord $1)/ge; $p }
sub run { my $cmd = join ' ', map { "\"$_\"" } @_; return scalar `$cmd 2>&1`; }
my @table;
for my $i (@inst) {
  my ($name, $sfzs, $decay) = @$i;
  my %pick; # toon => [pad, lovel, hivel]
  for my $sfz (@$sfzs) {
    fetch("$raw/SFZ/$sfz.sfz", "$work/sfz/$sfz.sfz");
    open my $h, '<', "$work/sfz/$sfz.sfz" or die; local $/; my $t = <$h>; close $h;
    $t =~ s/\r//g;
    my ($path) = $t =~ /default_path=([^\n]*)/; $path =~ s/\\/\//g; $path =~ s/\s+$//;
    my $seq = 1;
    for my $part (split /(?=<group>|<region>)/, $t) {
      if ($part =~ /^<group>/) { $seq = $part =~ /seq_position=(\d+)/ ? $1 : 1; next; }
      next unless $part =~ /^<region>/ && $seq == 1;
      my ($s) = $part =~ /sample=([^\n]*)/ or next; $s =~ s/\s+$//;
      my ($key) = $part =~ /pitch_keycenter=(\d+)/ or next;
      my $lo = $part =~ /lovel=(\d+)/ ? $1 : 0;
      my $hi = $part =~ /hivel=(\d+)/ ? $1 : 127;
      next if $part =~ /seq_position=([2-9])/;
      # de opname voor een gewone aanslag (90); anders de luidste die er is
      my $cur = $pick{$key};
      my $fits = $lo <= 90 && 90 <= $hi;
      next if $cur && $cur->[3] && !$fits;
      next if $cur && !$fits && $cur->[2] >= $hi;
      next if $cur && $fits && $cur->[3];
      $pick{$key} = ["$path$s", $lo, $hi, $fits];
    }
  }
  system('rm', '-rf', "$out/$name"); mkdir "$out/$name";
  my $minlen = 99;
  for my $key (sort { $a <=> $b } keys %pick) {
    my $p = $pick{$key}[0];
    (my $local = "$work/wav/$name-$key.wav");
    fetch("$raw/master/" . enc($p), $local);
    my ($dur) = run($ff, '-hide_banner', '-i', $local) =~ /Duration: (\d+):(\d+):([\d.]+)/ ? ($1 * 3600 + $2 * 60 + $3) : (0);
    my ($ss, $len, $af);
    if ($decay) {
      $ss = 0; $len = $dur < 4 ? $dur : 4;
      my ($peak) = run($ff, '-hide_banner', '-nostats', '-i', $local, '-af', 'volumedetect', '-f', 'null', '-') =~ /max_volume: ([-\d.]+) dB/;
      my $gain = sprintf '%.1f', -3 - ($peak // 0);
      my $fo = sprintf '%.2f', $len - 0.3;
      $af = "volume=${gain}dB,silenceremove=start_periods=1:start_threshold=-45dB:start_duration=0.002,afade=t=out:st=$fo:d=0.3";
    } else {
      my @v = map { /RMS_level=(\S+)/ ? ($1 eq '-inf' ? -120 : $1) : () } split /\n/, run($ff, '-hide_banner', '-nostats', '-t', '4', '-i', $local, '-af',
        'asetnsamples=882,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-');
      my ($sum, $cnt) = (0, 0);
      for my $j (50 .. 150) { next unless defined $v[$j]; $sum += $v[$j]; $cnt++; }
      my $steady = $cnt ? $sum / $cnt : -20;
      my $at = 4;
      for my $j (0 .. $#v - 2) { if ($v[$j] >= $steady - 6 && $v[$j + 1] >= $steady - 8 && $v[$j + 2] >= $steady - 8) { $at = $j; last; } }
      $ss = $at * 0.02 - 0.02; $ss = 0 if $ss < 0; $ss = 1.2 if $ss > 1.2;
      # niet tot in het wegsterven aan het eind van de opname
      $len = $dur - $ss - 0.9; $len = 5 if $len > 5; $len = 1 if $len < 1;
      my ($mean) = run($ff, '-hide_banner', '-nostats', '-ss', $ss, '-t', $len, '-i', $local, '-af', 'volumedetect', '-f', 'null', '-') =~ /mean_volume: ([-\d.]+) dB/;
      my $gain = sprintf '%.1f', -17 - ($mean // -17);
      my $fo = sprintf '%.2f', $len - 0.1;
      $af = "volume=${gain}dB,alimiter=limit=0.95,afade=t=in:d=0.012,afade=t=out:st=$fo:d=0.1";
    }
    run($ff, '-hide_banner', '-loglevel', 'error', '-y', '-ss', $ss, '-t', $len, '-i', $local, '-af', $af, '-ac', '1', '-ar', '32000', '-b:a', '56k', "$out/$name/$key.mp3");
    die "omzetten mislukt: $name $key\n" unless (-s "$out/$name/$key.mp3" || 0) > 2000;
    $minlen = $len if $len < $minlen;
    printf STDERR "%s %d: %s (%.1f s, begin %.2f, lengte %.2f)\n", $name, $key, $p, $dur, $ss, $len;
  }
  push @table, sprintf("    %s: { notes: [%s], ext: 'mp3', vol: %s, len: %.2f%s },", $name, join(', ', sort { $a <=> $b } keys %pick),
    $decay ? '1.2' : '0.6', $minlen - 0.05, $decay ? ', decay: true' : ', attack: 0.015');
}
print "$_\n" for @table;
