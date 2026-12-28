// instruments.js — instrumenten herkennen aan de naam van een partij (gedeeld door de speler en
// "mijn partij").

// Orkestinstrumenten met een eigen klank, herkend aan de naam van de partij (Nederlands, Engels,
// Duits, Italiaans, Frans en gangbare afkortingen). De volgorde telt: "violoncello" is geen viool.
export const INSTRUMENTS = ['viool', 'altviool', 'cello', 'contrabas', 'fluit', 'hobo', 'klarinet', 'fagot', 'hoorn', 'trompet', 'trombone', 'tuba', 'pauken', 'harp', 'orgel'];
const INST_RE = [
  ['', /harpsi|klavecimbel|cembalo|clavecin|clavicembalo/],               // blijft piano
  ['hobo', /engelse? hoorn|english horn|cor anglais|corno inglese|englisch ?horn/],
  ['cello', /cell|violonc|\b(vc|vlc)\b/],
  ['contrabas', /contrabas|kontrabass|double ?bass|contrabbass|contrebasse|violone|\b(cb|kb|db)\b/],
  ['altviool', /altviool|altviolen|viola|\bviole\b|bratsche|\balto(s)? ?\(?viol|\b(vla|vle|va)\b/],
  ['viool', /viool|violen|violin|violon|geige|\b(vl|vln|vn)\b|strijk|strings|streicher|archi/],
  ['fluit', /fluit|flute|flot|floete|flaut|piccolo|recorder|traverso|\bfl\b/],
  ['hobo', /hobo|oboe|oboi|hautbois|\b(ob|hb)\b/],
  ['klarinet', /klarinet|clarinet|\b(cl|kl|klar)\b/],
  ['fagot', /fagot|bassoon|basson|\b(fg|fag|bsn)\b/],
  ['trombone', /trombon|bazuin|posaune|\b(tbn|trb|pos)\b/],
  ['trompet', /trompet|trumpet|tromba|trombe|clarino|clarini|\b(tpt|trp|trba|trpt)\b/],
  ['tuba', /tuba/],
  ['hoorn', /hoorn|horn|corno|corni|\b(cor|hn)\b/],
  ['pauken', /pauk|timp/],
  ['harp', /\bharp\b|harfe|harpe|\barpa\b/],
  ['orgel', /orgel|organ|orgue|continuo|generalbas|\bbc\b/],
];
export function instOf(label) {
  const l = String(label || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]+/g, ' ').trim();
  for (const [name, re] of INST_RE) if (re.test(l)) return name;
  return '';
}

// Is deze partij een instrument (dus geen zangstem)?
export function isInstrument(label) {
  return !!instOf(label) || /piano|klavier|cembalo|harps|clavecin|clavicembalo|klavecimbel|gitaar|guitar|luit|lute|accomp|begeleid/i.test(String(label || ''));
}
