# Onderdelen van anderen

Voor Koormap zelf (de eigen code in deze repo) is nog geen licentie gekozen; zie de
[README](README.md). De onderdelen hieronder zijn van anderen en vallen onder hun eigen licentie.
Die voorwaarden gelden los van de licentie van Koormap.

| Onderdeel | Waar in de repo | Licentie | Bron |
|---|---|---|---|
| Verovio 6.5.0 (notenzetter, WASM) | `app/src/main/assets/web/vendor/verovio-toolkit-wasm.js` | LGPL v3 | https://www.verovio.org · https://github.com/rism-digital/verovio |
| pdf.js (PDF-weergave) | `app/src/main/assets/web/vendor/pdfjs/` | Apache 2.0 | https://github.com/mozilla/pdf.js |
| Tinos (lettertype voor liedtekst) | `app/src/main/assets/web/fonts/` | SIL Open Font License 1.1 | https://github.com/googlefonts/tinos |
| Piano- en koorklank uit FluidR3_GM | `app/src/main/assets/web/sounds/piano/`, `sounds/koor/` | CC BY 3.0 | https://github.com/gleitz/midi-js-soundfonts |
| Vrouwen- en mannenkoor uit Sonatina Symphonic Orchestra | `app/src/main/assets/web/sounds/vrouwen/`, `sounds/mannen/` | CC Sampling Plus 1.0 | https://github.com/peastman/sso |
| Sopraan, alt, tenor en bas uit epic-choir (afgeleid van VocalSet) | `app/src/main/assets/web/sounds/sopraan/`, `sounds/alt/`, `sounds/tenor/`, `sounds/bas/` | CC BY 4.0 | https://github.com/thepok/epic-choir · https://doi.org/10.5281/zenodo.1442513 |
| Orkestinstrumenten uit VSCO 2 Community Edition (Versilian Studios, Ivy Audio) | `app/src/main/assets/web/sounds/viool/` en de andere instrumentmappen | CC0 1.0 | https://github.com/sgossner/VSCO-2-CE |
| AndroidX (core-ktx, activity-ktx, webkit) | niet in de repo; wordt bij het bouwen opgehaald | Apache 2.0 | https://developer.android.com/jetpack/androidx |

## Toelichting

- **Verovio** wordt ongewijzigd meegeleverd als één los bestand, dat door een andere versie te
  vervangen is. Verovio bevat zelf muziekfonts en bibliotheken van derden; zie de licentie-informatie
  in het Verovio-project.
- **pdf.js**: de licentietekst staat bovenaan de meegeleverde bestanden.
- **Tinos**: de volledige licentietekst staat in `app/src/main/assets/web/fonts/Tinos-LICENSE.txt`.
- **Klanken**: herkomst, bewerking en naamsvermelding staan in
  `app/src/main/assets/web/sounds/LICENSE.txt`. FluidR3_GM.sf2: Copyright (c) 2000-2002, 2008
  Frank Wen. Sonatina Symphonic Orchestra: Mattias Westlund.
- **Let op bij de Sonatina-koorklanken**: de licentie staat verspreiden alleen toe voor
  niet-commercieel gebruik. Wie Koormap commercieel verspreidt, moet de mappen `sounds/vrouwen/`
  en `sounds/mannen/` weglaten; de klankstand "Vrouwen en mannen" werkt dan niet.
