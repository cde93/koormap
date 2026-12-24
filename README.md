# Koormap

Android-app (tablet) om MusicXML-koorpartituren te lezen, met pen-aantekeningen die aan
maten verankerd zijn, herindeling naar schermformaat en uitlichten van maten of van de
eigen partij. Zie [PLAN.md](PLAN.md) voor ontwerp en modulecontract.

De app is een webapp (`app/src/main/assets/web/`, gewone ES-modules, geen buildstap) in een
WebView. Zetwerk door [Verovio](https://www.verovio.org) (WASM). De Kotlin-schil zorgt voor
opslag in de app-map, de bestandskiezer en "Openen met"/"Delen" voor `.musicxml`, `.mxl`
en `.xml`. De app vraagt geen internettoegang.

## Licentie

Voor Koormap zelf is nog geen licentie gekozen: de code is openbaar te lezen, maar nog niet vrij
te hergebruiken. De onderdelen van anderen (Verovio, pdf.js, het lettertype Tinos en de klanken)
hebben hun eigen licentie; zie [NOTICE.md](NOTICE.md).

## Webapp testen op de pc

```powershell
.\tools\serve.ps1            # http://localhost:8765/
```

In de browser gebruikt de app IndexedDB en een gewone bestandskiezer.

## Android-app bouwen

Vereist JDK 17 en de Android SDK (compileSdk 35); maak zelf `local.properties` met `sdk.dir`
en gebruik Gradle 8.11.1:

```powershell
$env:JAVA_HOME = 'C:\pad\naar\jdk-17'
gradle assembleDebug         # app\build\outputs\apk\debug\app-debug.apk
```

## MuseScore-bestanden omzetten

```powershell
.\tools\convert-mscz.ps1 -Source "$HOME\Documents\MuseScore4\Scores" -Destination .\musicxml -Recurse
```

Met `-Compressed` ontstaat `.mxl`. Bestanden met een nieuwere uitvoer worden overgeslagen.
Daarna de bestanden importeren in de app (of delen naar Koormap).

## Licentie

De licentie moet nog gekozen worden. Let op: Verovio (`vendor/verovio-toolkit-wasm.js`) is
LGPL, wat de keuze beperkt en bij distributie verplichtingen met zich meebrengt.