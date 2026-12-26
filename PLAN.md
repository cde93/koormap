# Koormap — plan en modulecontract

Android-app (open source) om MusicXML-koorpartituren te lezen op een tablet, met
pen-aantekeningen die aan maten verankerd zijn, herindeling naar schermformaat en
uitlichten van maten en van de eigen partij.

## Keuzes

- **Zetwerk:** Verovio (WASM-toolkit, LGPL) zet MusicXML om naar SVG, per pagina op schermformaat.
- **Opbouw:** de hele app is een webapp zonder buildstap (gewone ES-modules) in
  `app/src/main/assets/web/`. Android is een dunne Kotlin-schil: één Activity met een
  WebView, bestandsopslag en bestandskiezer. Reden: dezelfde code draait in een gewone
  browser, dus alles is op de pc te testen zonder emulator.
- **Pen:** Pointer Events in de weblaag (druk, pentype, coalesced events). Als de
  vertraging op de tablet tegenvalt, kan de penlaag later native worden (Jetpack Ink)
  zonder het dataformaat te wijzigen.
- **Verankering:** aantekeningen worden opgeslagen ten opzichte van een maat en een balk,
  in eenheden van balkhoogte. Na herindeling worden ze opnieuw geplaatst.
- **Geen frameworks, geen npm.** Op de bouwmachine staat geen Node. Alleen
  `vendor/verovio-toolkit-wasm.js` is extern.
- **Taal van de interface:** Nederlands.

## Mappen en eigenaarschap

Elke agent schrijft alleen in de eigen bestanden.

```
Koormap/
  settings.gradle.kts, build.gradle.kts, gradle.properties      [D]
  app/build.gradle.kts, app/src/main/AndroidManifest.xml        [D]
  app/src/main/kotlin/nl/koorblad/app/**                        [D]
  app/src/main/res/**                                           [D]
  tools/serve.ps1, tools/convert-mscz.ps1, README.md            [D]
  app/src/main/assets/web/
    index.html, app.js, css/app.css, css/library.css            [C]
    js/storage.js, js/zip.js, js/musicxml-meta.js, js/library.js [C]
    js/score-view.js, js/engine.js, js/highlight.js, css/score.css [A]
    js/ink.js, js/anchors.js, css/ink.css                       [B]
    vendor/verovio-toolkit-wasm.js                              (aanwezig, niet wijzigen)
```

`index.html` laadt de vier css-bestanden, `vendor/verovio-toolkit-wasm.js` als klassiek
script en daarna `<script type="module" src="app.js">`. Het bevat `<div id="app">`.

## Schermen

1. **Bibliotheek** (`library.js`): compacte lijst (één regel per stuk: titel, componist,
   aantal partijen), zoekveld, sorteren op titel / componist / laatst geopend,
   importeren, verwijderen (met bevestiging), mappen/labels als eenvoudig tekstveld per stuk.
2. **Partituur** (`score-view.js`): pagina op schermformaat, bladeren met tik op
   linker/rechter rand of vegen, werkbalk die in- en uitklapt.

`app.js` wisselt tussen de twee:

```js
// library.js
export function mountLibrary(root, { onOpen /* (scoreId) => void */ }) // → { unmount() }
// score-view.js
export function mountScoreView(root, { scoreId, onBack }) // → { unmount() }
```

## storage.js [C]

```js
export const storage = {
  listScores(),               // Promise<ScoreMeta[]>
  importFiles(),              // opent kiezer; Promise<ScoreMeta[]> van nieuw toegevoegde
  getScoreXml(id),            // Promise<string>  (altijd ongecomprimeerde MusicXML)
  updateMeta(id, patch),      // Promise<ScoreMeta>
  deleteScore(id),            // Promise<void>  (ook aantekeningen)
  loadAnnotations(id),        // Promise<Annotations|null>
  saveAnnotations(id, data),  // Promise<void>
  getSettings(),              // Promise<Settings>
  saveSettings(patch),        // Promise<Settings>
  onImported(cb),             // cb(ScoreMeta[]) bij import van buitenaf ("openen met")
};
// ScoreMeta: { id, title, composer, parts: string[], label, addedAt, lastOpenedAt }
// Settings:  { myVoice: string, zoom: number (standaard 1), fingerDraws: boolean,
//              keepScreenOn: boolean, theme: 'licht'|'donker'|'sepia' }
```

`.mxl` (zip) wordt bij import in JS uitgepakt (`zip.js`, met `DecompressionStream('deflate-raw')`,
rootfile via `META-INF/container.xml`). Titel, componist en partijnamen komen uit de
MusicXML (`musicxml-meta.js`, DOMParser); zonder titel de bestandsnaam.

Twee backends met dezelfde interface:

- **Android:** `window.KoorbladBridge` bestaat (zie hieronder).
- **Browser (ontwikkelen):** IndexedDB, en `<input type="file" multiple>` als kiezer.

Bestandsindeling op Android (relatief aan de app-map): `scores/<id>.musicxml`,
`annotations/<id>.json`, `index.json` (lijst van ScoreMeta), `settings.json`.

## KoorbladBridge [D: Kotlin, C: gebruik]

`@JavascriptInterface`, alle methoden synchroon met strings. Paden zijn relatief, alleen
`[A-Za-z0-9._/-]`, zonder `..`.

```
readText(path): String        // "" als het bestand niet bestaat
writeText(path, text): Boolean   // atomair (tijdelijk bestand + rename), maakt mappen aan
deleteFile(path): Boolean
listFiles(dir): String        // JSON-array met bestandsnamen
pickFiles(): void             // opent systeemkiezer (meerdere bestanden)
ready(): void                 // JS meldt dat het klaar is om bestanden te ontvangen
setKeepScreenOn(on: Boolean): void
```

Gekozen of van buitenaf geopende bestanden levert Kotlin af via
`window.__koorbladFiles(jsonString)`, met `[{ "name": "x.mxl", "base64": "..." }]`.
Bestanden die binnenkomen vóór `ready()` worden bewaard en daarna afgeleverd.
De pagina wordt geserveerd via `WebViewAssetLoader` op
`https://appassets.androidplatform.net/assets/web/index.html`.

## engine.js [A]

Wrapper om Verovio. Coördinaten zijn CSS-pixels ten opzichte van de linkerbovenhoek van
het `stage`-element (het element waarin de SVG van de pagina staat).

```js
export async function createEngine(stage)   // wacht op Verovio-initialisatie
engine.load(xml)                 // Promise<void>
engine.setLayout({ width, height, zoom })   // herindelen; behoudt de eerste zichtbare maat
engine.pageCount                 // getter
engine.page                      // huidige pagina, 1-gebaseerd
engine.showPage(n)               // rendert, vuurt 'pagerendered'
engine.pageOfMeasure(index)      // → paginanummer
engine.getGeometry()             // → Geometry van de huidige pagina
engine.getParts()                // → [{ staff: 1, label: 'Sopraan' }, ...]
engine.on(event, cb) / engine.off(event, cb)   // 'pagerendered' (geometry), 'layout'
engine.svg                       // het huidige <svg>-element

// Geometry
{ page, staffHeight,             // px, hoogte van een vijflijnige balk bij deze zoom
  measures: [{ index,            // 0-gebaseerd volgnummer in de partituur; stabiel bij herindeling
               n,                // maatnummer als tekst
               x, y, w, h,       // omhullende van de maat over alle balken van het systeem
               staves: [{ n, top, bottom }] }] }   // n = balknummer (1-gebaseerd), top/bottom = buitenste lijnen
```

## highlight.js [A]

- **Mijn partij:** gekozen balk blijft volledig zichtbaar, de andere worden gedimd; uit te
  zetten. Standaardkeuze: de partij waarvan de naam overeenkomt met `settings.myVoice`.
- **Maatmarkering:** in markeermodus tik of sleep je over maten; die krijgen een
  gekleurde achtergrond (optioneel alleen op één balk). Nogmaals tikken haalt hem weg.

## ink.js en anchors.js [B]

```js
export function createInk({ stage, engine, annotations, settings, onChange }) // → ink
ink.setTool('pen' | 'marker' | 'eraser' | null)   // null = lezen/bladeren
ink.setColor(css), ink.setWidth(n), ink.undo(), ink.redo(), ink.destroy()
export function mountInkToolbar(el, ink)          // knoppen voor de werkbalk
```

- Doorzichtig `<canvas>` over `stage`. Bij `pagerendered` worden de halen van de maten op
  die pagina opnieuw geplaatst en getekend.
- Pen (`pointerType === 'pen'`) tekent zodra een tekengereedschap actief is; vinger
  bladert, tenzij `settings.fingerDraws`. Muis telt als pen (voor testen op de pc).
  Als de gum-knop van de pen ingedrukt is (`buttons & 32`), tijdelijk gummen.
- Halen die kort na elkaar en dicht bij elkaar gezet worden, vormen één groep met één
  anker, zodat een geschreven woord bij herindeling bij elkaar blijft en niet vervormt.
- `anchors.js` bevat alleen pure functies (`toAnchored`, `fromAnchored`, `nearestMeasure`,
  `nearestStaff`) zodat ze los te testen zijn.

## Aantekeningenformaat (versie 1)

```json
{ "version": 1,
  "myPart": 3,
  "dimOthers": true,
  "measureMarks": [ { "from": 12, "to": 15, "staff": null, "color": "#ffd54a" } ],
  "groups": [ {
      "id": "g1",
      "anchor": { "measure": 12, "staff": 3, "fx": 0.4, "fy": -0.8 },
      "strokes": [ { "tool": "pen", "color": "#c62828", "width": 0.09,
                     "points": [[0.0, 0.0, 0.5], [0.1, 0.02, 0.6]] } ] } ] }
```

- `anchor.measure` = `index` uit de geometrie; `staff` = balknummer.
- Ankerpunt op het scherm: `x = m.x + fx * m.w`, `y = staff.top + fy * staffHeight`.
- `points` zijn `[dx, dy, druk]` ten opzichte van het ankerpunt, in eenheden van
  `staffHeight` (gelijkmatig geschaald, dus handschrift vervormt niet). `width` ook.
- `score-view.js` laadt en bewaart het document (vertraagd opslaan, ook bij verlaten);
  `highlight.js` beheert `myPart`, `dimOthers`, `measureMarks`; `ink.js` beheert `groups`.

## Werkbalk van de partituur [A]

Terug · titel · pagina x/y · zoom −/+ · mijn partij · markeren · `<div class="ink-tools">`
(gevuld door `mountInkToolbar`) · thema. Grote aanraakdoelen (min. 44 px).

## Afspelen (tak `audio`) [player.js]

Stemming: a=440 of a=415 (barok), knop in de afspeelbalk, per stuk onthouden (meta.pitch, alleen op het apparaat); standaard in Instellingen → Afspelen (audioPitch).

Eigen tempo (tak `tempo`): het tempo uit het bestand is de basis; met de knop ♩=… in de afspeelbalk zet je een eigen tempo vanaf de maat onder de cursor, geldig tot de volgende wisseling (eigen of uit het bestand). Bewaard in de aantekeningen (doc.tempos: maatindex → bpm; mee in backup/sync). Tel = kwart, in 6/8 e.d. gepunteerde kwart. Nog niet: geleidelijk (rit./accel.), wisseling midden in een maat.

Doel: de partituur laten horen om in te studeren, zoals afspelen in MuseScore, zonder dat de
gewone app er trager van wordt.

**Wat er kan.** Verovio levert van het geladen stuk een MIDI-bestand (`renderToMIDI`: één spoor
per balk, met naam en tempo) en een tijdlijn met het begin van elke maat (`renderToTimemap`).
Dat is genoeg voor: afspelen en pauzeren, tempo, volume per partij, een meelopende maat en
vanzelf omslaan. Toonhoogtewijzigingen uit "Noot wijzigen" klinken mee, omdat ze in hetzelfde
geladen document zitten.

**Geen invloed op de rest.**
- `player.js` wordt pas geladen bij de eerste tik op Afspelen (dynamische import).
- De afspeelgegevens worden alleen op verzoek gemaakt, in de worker (`audio`-opdracht;
  Händel, 132 maten: ± 0,35 s).
- Instelling `audio` (Instellingen → Weergave → Afspelen). Uit: de knop is weg en er wordt
  niets geladen of berekend.

**Stap 1 (gebouwd).**
- Knop Afspelen in de werkbalk opent een afspeelbalk: afspelen/pauzeren, terug naar het begin
  van de pagina, tempo 40–150 %, per partij een knop (voluit → zacht → uit), huidige maat, Klaar.
- Afspelen begint bij de eerste maat van de pagina die voor staat; na pauze gaat het verder waar
  de cursor staat (als die maat nog in beeld is).
- De huidige maat licht op; de pagina slaat vanzelf om.
- Lang drukken op een maat (afspeelbalk open): daar beginnen, of er tijdens het spelen heen
  springen. Kort tikken blijft bladeren.
- Klank: opgenomen piano en koor (`sounds/`, uit FluidR3_GM, CC BY 3.0; elke derde toon, samen
  ± 1,1 MB), pas geladen bij het eerste afspelen. Instelling Klank: "Piano en koor" of de
  ingebouwde oefentoon (ook de terugval als laden mislukt).
- Stand "Vrouwen en mannen": sopraan en alt klinken als vrouwenkoor, tenor en bas als
  mannenkoor (`sounds/vrouwen`, `sounds/mannen`, uit Sonatina Symphonic Orchestra, CC Sampling
  Plus 1.0: alleen niet-commerciële verspreiding; ± 2 MB). Het vrouwenkoor is opgenomen vanaf g',
  lagere tonen worden omlaag gestemd.
- Zangpartijen zijn links (hoogste) tot rechts (laagste) verdeeld; piano in het midden.
- Speelt de zichtbare partijen; verborgen partijen (Partijen → verbergen) klinken niet.
- Alleen voor muzieknotatie, niet voor PDF, en pas als het hele stuk geladen is.

**Bekende beperkingen van stap 1.** Herhalingen worden niet uitgeschreven (het stuk klinkt zoals
het genoteerd staat, één keer door). Dynamiek en articulatie klinken niet. Toetsinstrumenten klinken
allemaal als piano, stemmen als koor ("aah").

**Mogelijke vervolgstappen.**
1. Een stuk herhalen (van maat … tot …).
2. Metronoom en aftellen.
3. Mengstand per stuk onthouden; voorkeuze "mijn partij luider".
4. Meer klanken (klavecimbel, orgel) en een eigen klank per partij.
5. Herhalingen uitschrijven.

## Later (niet in deze versie)

Afspelen met meelopende cursor, transponeren, alleen eigen partij tonen, setlists,
synchronisatie tussen apparaten, native penlaag.


## Te doen

- **Synchronisatie stap 2: automatisch bijwerken via één vast bestand in Google Drive.**
  De gebruiker wijst één keer een bestand in Drive aan; de app leest het bij het starten en
  schrijft het bij na wijzigingen, met `mergeDocs` uit `js/sync.js` (stap 1, backup, is klaar).
  Gebouwd op 22-12-2026 (`js/drive-sync.js`, `MainActivity` sync-deel): bestand aanwijzen met
  blijvende toegang, lezen via `/sync/file`, schrijven via saveBegin/saveChunk + syncWriteEnd.
  Synchroniseert alleen vanuit het overzicht (bij openen, terugkomen uit een stuk, app naar
  voor/achtergrond, en met de knop), dus nooit terwijl een partituur openstaat.
  Nog niet met een echt Drive-bestand en twee apparaten getest. Bekende beperkingen: een
  verwijderd stuk komt terug vanaf het bestand; volgorde in concerten en instellingen worden
  niet overgenomen als ze hier al bestaan; het hele bestand (met partituren) wordt telkens
  opnieuw geschreven.
  Bevinding 22-12-2026 (tablet + telefoon): schrijven naar het Drive-bestand werkt, maar lezen
  via het opslagvenster geeft een verouderde kopie terug (minuten later nog), dus over en weer
  werkt niet. Bruikbaar als automatische backup vanaf één apparaat. Blijven liggen op verzoek;
  uitwegen: de Drive-API met Google-login of een lokale map plus een sync-app.
  Voorkeur sinds 23-12-2026 (geparkeerd, binnenkort): WebDAV naar de Synology-NAS van de
  gebruiker — de app leest en schrijft het bestand zelf (native HTTP, ETag voor wijzigingen),
  adres/gebruiker/wachtwoord in de instellingen. Nog te vragen: NAS alleen thuis bereikbaar
  of ook van buiten (QuickConnect werkt niet voor WebDAV).
- Alles op een echte tablet testen (pen, vingertik, grote PDF's, opslagvenster naar Drive).
- Licentie kiezen voor de eigen code (onderdelen van anderen: zie NOTICE.md). Nog opengelaten op 24-12-2026; bij mogelijk commercieel gebruik eerder GPL v3 dan MIT.
- Concerten in de backup: lidmaatschap van aantekeningen die nog op een partituur wachten (backup zonder partituren) gaat niet mee.
- Lettertype Newsreader (titels) is niet meegeleverd: de app valt terug op het schreeflettertype van het apparaat. Meeleveren kan (OFL-licentie).

## Oefentool op een koorwebsite (plan, nog niet gebouwd)

Doel: Koormap als oefentool voor koorleden, ingesloten in het ledendeel van een koorwebsite, met
alleen de stukken van het komende concert. De bestaande app blijft werken zoals nu.

- Tweede ingang `oefen.html` op dezelfde code: lijst stukken/delen van het concert, partituur,
  afspelen, naar maat, mijn partij, zoom. Geen bibliotheek, import, backup of noten wijzigen.
- Geen aantekeningen in de eerste versie.
- De app wordt los gehost. De website geeft de oefenpagina één tijdelijke, ondertekende link naar
  een stukkenlijst (JSON); daarin staat per stuk en per deel een ondertekende link naar het
  MusicXML-bestand. Er is geen cookie nodig; de app weet verder niets van de website.
- Eén stuk kan uit meerdere bestanden bestaan (werk met delen, zoals een bundel in de app).
- PDF-stukken: wel tonen, niet afspelen. Koorklanken: licentie alleen niet-commercieel,
  bronvermelding tonen.

## Lege balken bij fermate/tempo (tak `lege-balken`) [verovio-worker.js]

Verovio laat in een regel met een fermate of tempo alle balken staan. Omweg in `relaxForCondense`:
fermate → `<dir type="kbfermata">` met het fermateteken; tempo → `<dir type="kbtempo bpmN">` op de
balken vanaf de oorspronkelijke t/m de bovenste met noten (bij tekenen blijft de bovenste over:
`dedupeTempo`). Het tempo voor afspelen gaat apart mee (`loadedTempos` → `getAudioData().tempos` →
speler). Kost ~10 ms op de Gloria (7,6 MB MEI). Daarnaast: bij het verbergen van partijen gaan
tempo-aanduidingen uit de verborgen (bovenste) partij mee naar de eerste zichtbare (`injectTempos`);
voorheen verdwenen ze dan uit beeld en uit het afspelen.

## Nieuwe versie van een bestand, hele bundel verwijderen

- Importeren overschrijft nooit: een gewijzigd bestand met dezelfde naam komt er als nieuw stuk bij (alleen een exact gelijk bestand wordt overgeslagen).
- Menu van een stuk → "Vervangen door nieuwe versie…": het gekozen bestand komt op de plek van het oude. Id, titel, aantekeningen, concerten, werk en instellingen blijven. Bij een ander aantal maten waarschuwt de app (aantekeningen staan per maatnummer). Alleen hetzelfde soort (notatie blijft notatie, PDF blijft PDF).
- Menu van een werk → "Hele bundel verwijderen": alle delen met hun aantekeningen in één keer weg.

## Volgend deel van een werk klaarzetten

- Op de laatste twee pagina's van een deel zet de app het volgende deel van hetzelfde werk onzichtbaar klaar (volledig scherm met eigen zetmachine-worker). Doorbladeren wisselt dan zonder laden.
- Elk open stuk heeft een eigen worker; vrije workers (hooguit twee) blijven klaarstaan.
- Alleen vooruit en alleen binnen een werk. Terugbladeren naar het vorige deel, wisselen via de lijst en losse stukken in een concert laden zoals voorheen.
- Het klaargezette deel telt pas als "geopend" (en onthoudt pas zijn plek) zodra het in beeld komt. Bij terug naar de bibliotheek, een ander stuk of gewijzigde gegevens na synchronisatie wordt het weggegooid.
- Zonder worker (terugval op de hoofdthread) wordt er niets klaargezet.

## Tekst wijzigen

- Knop "Tekst wijzigen" in de werkbalk (naast "Noot wijzigen"): tik op een lettergreep, typ de nieuwe tekst in de balk, Enter of "Opslaan". "Origineel" zet de tekst uit het bestand terug; ongedaan maken werkt ook.
- Opslag bij de aantekeningen (`lyricEdits`: maat, originele balk, rangnummer van de lettergreep, nieuwe en oorspronkelijke tekst); het bestand zelf blijft ongewijzigd. Gaat mee in backup en synchronisatie.
- De wijzigingen gaan bij het laden het bestand in voordat het gezet wordt (`js/lyric-xml.js`). Na een wijziging staat de nieuwe tekst meteen op de pagina en wordt het stuk op de achtergrond opnieuw gezet.
- Een wijziging geldt alleen zolang de tekst in het bestand nog de oorspronkelijke is (na "Vervangen door nieuwe versie" kan dat anders zijn; de wijziging blijft dan bewaard maar wordt niet toegepast).
- Alleen bestaande lettergrepen, alleen MusicXML per partij, niet in PDF. Nog niet: tekst toevoegen of weghalen, koppelstreepjes aanpassen.

## Partijen en klank (mixer in de afspeelbalk)

- Knop met schuifjes in de afspeelbalk opent het venster "Partijen en klank": per partij het volume (voluit, zacht, uit) en de klank (automatisch, vrouwenstem, mannenstem, piano).
- De herkenning op naam blijft de standaard. Een eigen keuze gaat voor en staat bij het stuk (`partSounds` in de aantekeningen: partijsleutel → `vrouwen` | `mannen` | `piano`); gaat mee in backup en synchronisatie.
- In hetzelfde venster: mijn partij kiezen (wordt ook onthouden als "mijn stem"), "andere partijen zacht, mijn partij voluit" (instelling `audioOthersSoft`), het volume van "zacht" en de klank van de zangstemmen. Alles werkt meteen.
- Verborgen partijen spelen standaard niet mee (ze worden voor het zetten uit het stuk gehaald). Vinkje in het venster "De verborgen partijen spelen mee" (`playHidden` bij het stuk): het hele bestand wordt dan apart ingelezen, alleen voor het geluid, en de verborgen partijen staan ook in de mixer (label "niet in beeld"). Eigen toonhoogtewijzigingen zitten dan niet in het geluid.

## Overlappende bladzijden: om het hoekje kijken (proef, tak `dubbele-maat`)

De laatste maat(en) van een bladzijde staan ook bovenaan de volgende; onderaan de oude bladzijde
zijn ze lichter getekend (`g.kb-ov`). Instelling `pageOverlap` (0–4 maten, standaard 1; Weergave).
Alleen bij muzieknotatie en alleen met de worker.

- **Het stuk zelf blijft ongewijzigd.** Er worden geen maten gekopieerd. Het stuk wordt twee keer
  geladen (toolkit A = bladzijden 1, 3, 5…; B = 2, 4, 6…), elk met eigen opgelegde regel- en
  bladzijdewissels (`breaks: 'encoded'`). Elke bladzijde komt dus uit het hele, echte stuk:
  overbindingen, sleutels, voortekens en tekststreepjes kloppen vanzelf en de id's zijn in beide
  gelijk. Tussen twee getoonde bladzijden van één toolkit zit een tussenstuk dat nooit getoond wordt.
- **Meten** (`ovMeasure`/`ovProbe`): wat er vanaf maat a op een bladzijde past, wordt per bladzijde
  gemeten met een venster van maten in een derde toolkit (zelfde weg als de voorvertoning).
  Volgende bladzijde begint bij `eind − herhaling + 1`. Herhaling is hooguit een kwart van de
  bladzijde (`OV_SHARE`), er is altijd minstens één nieuwe maat, en nooit drie bladzijden met
  dezelfde maat. De uitkomst wordt onthouden in `koorblad.indeling.<id>` (veld `o`), zodat een
  volgende keer openen niet meet.
- **Controles** (`ovBuild`): maten tellen in bestand en MEI; elke bladzijde bevat in zijn toolkit
  precies de bedoelde maten. Past een bladzijde bij het meten niet (`ovExcess`), dan vervalt daar
  de herhaling; past hij zonder herhaling ook niet (één regel die op zichzelf te hoog is, in de
  gewone indeling net zo), dan staat hij als `tall` genoteerd. Een nieuw gemeten indeling wordt
  daarna bladzijde voor bladzijde gezet en nagekeken: in het hele stuk kan een bladzijde hoger
  uitvallen dan in het meetvenster (Verovio houdt over het hele stuk rekening met o.a.
  tekstregels). Dan gaat de laatste regel naar een eigen bladzijde (`ovSplit`, hooguit 3 rondes,
  zonder opnieuw meten). Klopt er dan nog iets niet: de gewone indeling (`_ovBroken` als het pas
  bij een onthouden indeling blijkt).
- **Hoofdthread**: de paginatabel geeft per maat de bladzijde waar hij "echt" staat (de nieuwe).
  Aantekeningen, wijzigingen en de afspeelcursor werken per maat en verschijnen dus op beide
  bladzijden. Afspelen slaat om zodra de herhaalde maat begint.
- Bij overlap geen `redoLayout`-kortere weg en geen onthouden regelindeling voor de voorvertoning.

**Getest (pc, 30 stukken uit de bibliotheek, testopstelling `_test/ov-test.js`, niet in git):**

- 210 gevallen (7 combinaties van schermmaat, zoom en 1–4 maten): elke bladzijde sluit aan, elke
  maat staat ergens, de lichte maten zijn precies het begin van de volgende bladzijde, de
  paginatabel klopt, niets valt onder de rand tenzij de regel op zichzelf te hoog is. 0 fouten,
  0 keer teruggevallen op de gewone indeling.
- Inhoud per maat vergeleken met de gewone indeling (60 gevallen, 6042 maten, 728 dubbel
  getoond): noten op dezelfde hoogte, zelfde voortekens, lettergrepen, balken, punten, tekens.
  Enige verschil: rusten in balken die per regel als leeg worden weggelaten.
- In de app zelf: afspelen slaat om bij het begin van de herhaalde maat; pen, noot wijzigen en
  tekst wijzigen in een herhaalde maat staan op beide bladzijden (ook na opnieuw openen); zoom,
  partijen verbergen, instelling uit/1/3 maten.
- Snelheid: eerste keer openen 2,5–3,5× zo lang tot het hele stuk klaar is (72 maten: 0,7 s;
  132 maten/40 blz: 2,9 s; de eerste bladzijde komt even snel als altijd). Daarna uit de onthouden
  indeling: even snel als gewoon of sneller (72 maten: 0,2 s). Circa 25 % meer bladzijden bij
  1 maat.
- **Zwak punt: heel grote partituren.** Het hele Gloria (766 maten, 11 balken): gewoon 13 s,
  overlap de eerste keer 48 s (232 i.p.v. 175 bladzijden), daarna 13 s; geheugen van de worker
  647 MB. Op de tablet nog niet gemeten; mogelijk is daar een grens nodig (boven een bepaalde
  omvang geen overlap).
- Niet getest: tablet en telefoon, op het gehoor.

**Gewijzigde noten bij overlappende bladzijden (26-12):**

- De onthouden indeling hangt niet meer af van de nootwijzigingen (`ovKey` in `engine.js`): een
  gewijzigde noot laat niet opnieuw meten. De bladzijdewissels liggen vast, dus een andere
  toonhoogte verplaatst geen maat.
- **Verovio loopt vast (wasm `null function`) na `tk.edit` + `redoPagePitchPosLayout` als daarna
  bladzijden in willekeurige volgorde gezet worden.** Bij overlap gebeurt dat altijd (er wordt
  steeds een tussenbladzijde overgeslagen). Daarom gaan nootwijzigingen daar niet meer via
  `tk.edit`: `bake()` zet toonhoogte, octaaf en voorteken in de MEI-tekst en die wordt ingelezen.
  Na een nieuwe wijziging wordt elk deel bij de eerstvolgende bladzijde opnieuw ingelezen
  (`ovReload`, `cur.ov.dirty`).
- Stresstest (`stress()` in `_test/ov-test.js`): veel wijzigingen, 600 willekeurige bladzijden,
  ook met wijzigingen tussendoor, verse en onthouden indeling: geen uitval.
- **Ook bij de gewone indeling (26-12, opgelost):** dezelfde vastloper trad daar op (8 gewijzigde
  noten, binnen 7 willekeurige sprongen). Nu zet `plainBake()` de wijzigingen ook daar in de
  MEI-tekst en leest het stuk opnieuw in met de regel- en bladzijdewissels van de bestaande
  indeling opgelegd (`breaks: 'encoded'`), zodat er niets verschuift. Dat gebeurt bij het openen
  (alleen als het stuk gewijzigde noten heeft) en na elke nieuwe wijziging. Lukt het niet, dan
  valt de worker terug op de oude weg (`tk.edit` per bladzijde). Stresstest: 12 runs van 60–200
  sprongen op twee stukken, ook met wijzigingen tussendoor: geen uitval.
- De terugval op de hoofdthread (`engine.js`, eigen kopie van de nooteditor) gebruikt nog
  `tk.edit`; die draait alleen als de worker ontbreekt.
- De worker meldt nu bij een fatale fout waar het misging, en de engine bij welke opdracht.
