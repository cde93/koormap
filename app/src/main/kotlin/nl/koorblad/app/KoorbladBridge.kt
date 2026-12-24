package nl.koorblad.app

import android.webkit.JavascriptInterface

/**
 * Brug tussen de webapp en Android. Alle methoden zijn synchroon en werken met strings;
 * ze draaien op een WebView-achtergrondthread.
 */
class KoorbladBridge(
    private val store: FileStore,
    private val host: Host,
) {
    interface Host {
        fun onPickFiles()
        fun onWebReady()
        fun onKeepScreenOn(on: Boolean)
        fun onOrientation(mode: String)
        fun onSaveBegin(name: String, mime: String): Boolean
        fun onSaveChunk(base64: String): Boolean
        fun onSaveEnd()
        fun onSyncInfo(): String
        fun onSyncPick(mode: String)
        fun onSyncForget()
        fun onSyncWriteEnd()
    }

    // --- Synchronisatiebestand (één vast bestand, bv. in Google Drive) ---
    // Lezen gaat via https://<host>/sync/file; schrijven via saveBegin/saveChunk + syncWriteEnd.
    // Antwoorden op kiezen en schrijven komen via window.__koorbladSync(json).

    @JavascriptInterface
    fun syncInfo(): String = host.onSyncInfo()

    @JavascriptInterface
    fun syncPick(mode: String) = host.onSyncPick(mode)

    @JavascriptInterface
    fun syncForget() = host.onSyncForget()

    @JavascriptInterface
    fun syncWriteEnd() = host.onSyncWriteEnd()

    // --- Bestand opslaan buiten de app (backup): begin, stukken, einde ---
    // Het resultaat komt asynchroon terug via window.__koorbladSaved(json).

    @JavascriptInterface
    fun saveBegin(name: String, mime: String): Boolean = host.onSaveBegin(name, mime)

    @JavascriptInterface
    fun saveChunk(base64: String): Boolean = host.onSaveChunk(base64)

    @JavascriptInterface
    fun saveEnd() = host.onSaveEnd()

    @JavascriptInterface
    fun readText(path: String): String = store.readText(path)

    @JavascriptInterface
    fun writeText(path: String, text: String): Boolean = store.writeText(path, text)

    @JavascriptInterface
    fun deleteFile(path: String): Boolean = store.deleteFile(path)

    @JavascriptInterface
    fun listFiles(dir: String): String = store.listFiles(dir)

    @JavascriptInterface
    fun pickFiles() = host.onPickFiles()

    @JavascriptInterface
    fun ready() = host.onWebReady()

    /** Schermstand: "staand", "liggend" of "auto" (het apparaat bepaalt). */
    @JavascriptInterface
    fun setOrientation(mode: String) = host.onOrientation(mode)

    @JavascriptInterface
    fun setKeepScreenOn(on: Boolean) = host.onKeepScreenOn(on)
}