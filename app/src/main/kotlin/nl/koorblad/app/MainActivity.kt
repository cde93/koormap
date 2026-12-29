package nl.koorblad.app

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Log
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.IntentCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class MainActivity : ComponentActivity(), KoorbladBridge.Host {

    private lateinit var webView: WebView
    private val io = Executors.newSingleThreadExecutor()

    // Alleen aangeraakt op de UI-thread.
    private var jsReady = false
    private val pending = ArrayList<String>() // JSON-strings, klaar om af te leveren

    private val picker =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            // Bij annuleren een lege lijst sturen, zodat de wachtende import in JS afrondt.
            if (!uris.isNullOrEmpty()) readAndDeliver(uris) else send("[]")
        }

    // Opslaan buiten de app: de webapp schrijft eerst naar een tijdelijk bestand,
    // daarna kiest de gebruiker in het opslagvenster van Android waar het komt (bv. Drive).
    private val exportFile: File get() = File(cacheDir, "export.tmp")
    @Volatile private var exportName = "koorblad-backup.koorblad"
    @Volatile private var exportOpen = false

    private val saver =
        registerForActivityResult(
            ActivityResultContracts.CreateDocument("application/octet-stream")
        ) { uri -> finishExport(uri) }

    // --- Synchronisatiebestand: één keer aanwijzen, de app houdt blijvend toegang ---

    private val prefs by lazy { getSharedPreferences("koorblad", MODE_PRIVATE) }

    private val syncCreate =
        registerForActivityResult(
            ActivityResultContracts.CreateDocument("application/octet-stream")
        ) { uri -> syncPicked(uri) }

    private val syncOpen =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> syncPicked(uri) }

    private fun syncUri(): Uri? = prefs.getString(PREF_SYNC_URI, null)?.let { Uri.parse(it) }

    private fun syncPicked(uri: Uri?) {
        if (uri == null) {
            sendSync(JSONObject().put("ok", false).put("cancelled", true))
            return
        }
        try {
            val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            contentResolver.takePersistableUriPermission(uri, flags)
            // Toegang tot een eerder gekozen bestand loslaten.
            syncUri()?.let { old ->
                if (old != uri) {
                    try { contentResolver.releasePersistableUriPermission(old, flags) } catch (e: Exception) { }
                }
            }
            prefs.edit().putString(PREF_SYNC_URI, uri.toString()).apply()
            sendSync(JSONObject().put("ok", true).put("name", displayName(uri)))
        } catch (e: Exception) {
            sendSync(
                JSONObject().put("ok", false)
                    .put("error", "Deze opslagplek geeft geen blijvende toegang. Kies een andere plek.")
            )
        }
    }

    /** Moet op de UI-thread. */
    private fun sendSync(json: JSONObject) {
        val literal = JSONObject.quote(json.toString())
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
        webView.evaluateJavascript(
            "if (window.__koorbladSync) window.__koorbladSync($literal);", null
        )
    }

    override fun onSyncInfo(): String {
        val uri = syncUri() ?: return JSONObject().put("set", false).toString()
        val json = JSONObject().put("set", true)
        val held = contentResolver.persistedUriPermissions.any {
            it.uri == uri && it.isReadPermission && it.isWritePermission
        }
        if (!held) return json.put("lost", true).put("name", "").toString()
        // Vraag de opslag-app (Drive) om verse gegevens; niet elke aanbieder doet daar iets mee.
        try { contentResolver.refresh(uri, null, null) } catch (e: Exception) { }
        try {
            contentResolver.query(uri, null, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val n = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (n >= 0 && !c.isNull(n)) json.put("name", c.getString(n))
                    val s = c.getColumnIndex(OpenableColumns.SIZE)
                    if (s >= 0 && !c.isNull(s)) json.put("size", c.getLong(s))
                    val m = c.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
                    if (m >= 0 && !c.isNull(m)) json.put("modified", c.getLong(m))
                } else {
                    json.put("lost", true)
                }
            } ?: json.put("lost", true)
        } catch (e: Exception) {
            json.put("lost", true)
        }
        return json.toString()
    }

    override fun onSyncPick(mode: String) {
        runOnUiThread {
            try {
                if (mode == "open") syncOpen.launch(arrayOf("*/*"))
                else syncCreate.launch("koorblad-sync.koorblad")
            } catch (e: Exception) {
                sendSync(JSONObject().put("ok", false).put("error", "Geen opslagvenster beschikbaar op dit apparaat."))
            }
        }
    }

    override fun onSyncForget() {
        val uri = syncUri() ?: return
        try {
            contentResolver.releasePersistableUriPermission(
                uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            )
        } catch (e: Exception) {
            // toegang was al weg
        }
        prefs.edit().remove(PREF_SYNC_URI).apply()
    }

    /** Kopieert het klaargezette bestand (saveBegin/saveChunk) naar het synchronisatiebestand. */
    override fun onSyncWriteEnd() {
        val uri = syncUri()
        if (!exportOpen || uri == null) {
            exportOpen = false
            runOnUiThread { sendSync(JSONObject().put("ok", false).put("error", "Er is geen synchronisatiebestand gekozen.")) }
            return
        }
        exportOpen = false
        try {
            io.execute {
                var error: String? = null
                try {
                    val out = try {
                        contentResolver.openOutputStream(uri, "wt")
                    } catch (e: Exception) {
                        contentResolver.openOutputStream(uri, "w")
                    } ?: throw java.io.IOException("Kan het bestand niet openen")
                    out.use { o -> exportFile.inputStream().use { it.copyTo(o) } }
                } catch (e: Exception) {
                    error = e.message ?: "Schrijven mislukt."
                }
                exportFile.delete()
                val json = JSONObject().put("ok", error == null)
                if (error != null) json.put("error", error)
                runOnUiThread { sendSync(json) }
            }
        } catch (e: Exception) {
            runOnUiThread { sendSync(JSONObject().put("ok", false).put("error", "Schrijven mislukt.")) }
        }
    }

    /** Het synchronisatiebestand als antwoord op https://<host>/sync/file (WebView-achtergrondthread). */
    private fun syncResponse(): WebResourceResponse {
        val headers = mapOf("Cache-Control" to "no-store")
        return try {
            val uri = syncUri() ?: throw java.io.FileNotFoundException()
            val stream = contentResolver.openInputStream(uri) ?: throw java.io.FileNotFoundException()
            WebResourceResponse("application/octet-stream", null, 200, "OK", headers, stream)
        } catch (e: Exception) {
            WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers, null)
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // Bladmuziek lees je zonder het scherm aan te raken: het scherm blijft altijd aan.
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        goFullScreen()

        if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }

        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain(HOST)
            .addPathHandler("/assets/", AssetHandler(this))
            .build()

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            )
            overScrollMode = WebView.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            setBackgroundColor(getColor(R.color.koorblad_background))
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                setSupportMultipleWindows(false)
                javaScriptCanOpenWindowsAutomatically = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
            }
            // Nodig om confirm()/alert() van de webapp als dialoog te tonen.
            webChromeClient = android.webkit.WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView, request: WebResourceRequest
                ): WebResourceResponse? {
                    val url = request.url
                    if (url.host == HOST && url.path == "/sync/file") return syncResponse()
                    if (url.host == HOST) return assetLoader.shouldInterceptRequest(url)
                    // Alles buiten de app blokkeren.
                    return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), null)
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView, request: WebResourceRequest
                ): Boolean = request.url.host != HOST

                override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                    // Bij (her)laden moet JS opnieuw ready() aanroepen.
                    jsReady = false
                }
            }
            addJavascriptInterface(
                KoorbladBridge(FileStore(File(filesDir, "koorblad")), this@MainActivity),
                "KoorbladBridge"
            )
        }

        val root = FrameLayout(this).apply {
            setBackgroundColor(getColor(R.color.koorblad_background))
            addView(webView)
        }
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        if (savedInstanceState == null) {
            webView.loadUrl(START_URL)
            handleIntent(intent)
        } else {
            webView.restoreState(savedInstanceState)
        }
    }

    /** Volledig scherm: status- en navigatiebalk weg; vegen vanaf de rand toont ze even. */
    private fun goFullScreen() {
        val c = WindowCompat.getInsetsController(window, window.decorView)
        c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        c.hide(WindowInsetsCompat.Type.systemBars())
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) goFullScreen()
    }

    // --- Knop op de pen ---
    // De webweergave geeft de knop niet betrouwbaar door; daarom hier zelf uitlezen en melden.
    private var penButton = false
    private var lastPenClick = -1L

    private fun watchPen(ev: MotionEvent) {
        var stylus = false
        for (i in 0 until ev.pointerCount) {
            val t = ev.getToolType(i)
            if (t == MotionEvent.TOOL_TYPE_STYLUS || t == MotionEvent.TOOL_TYPE_ERASER) stylus = true
        }
        if (!stylus && !penButton) return
        val mask = MotionEvent.BUTTON_STYLUS_PRIMARY or MotionEvent.BUTTON_STYLUS_SECONDARY or
            MotionEvent.BUTTON_SECONDARY or MotionEvent.BUTTON_TERTIARY
        val down = stylus && (ev.buttonState and mask) != 0
        if (down == penButton) return
        penButton = down
        Log.i(TAG, "penknop=$down buttonState=${ev.buttonState} action=${ev.actionMasked}")
        if (jsReady) {
            webView.evaluateJavascript(
                "if (window.__koorbladPenButton) window.__koorbladPenButton($down);", null
            )
        }
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        watchPen(ev)
        return super.dispatchTouchEvent(ev)
    }

    // De pen komt boven het scherm of gaat weg: de webweergave meldt het weggaan niet, daarom
    // hier doorgeven (aanwijzer weghalen, de vinger mag weer bladeren).
    private fun watchHover(ev: MotionEvent) {
        val a = ev.actionMasked
        if (a != MotionEvent.ACTION_HOVER_ENTER && a != MotionEvent.ACTION_HOVER_EXIT) return
        val t = ev.getToolType(0)
        if (t != MotionEvent.TOOL_TYPE_STYLUS && t != MotionEvent.TOOL_TYPE_ERASER) return
        if (!jsReady) return
        val on = a == MotionEvent.ACTION_HOVER_ENTER
        Log.i(TAG, "pen boven scherm=$on")
        webView.evaluateJavascript(
            "if (window.__koorbladPenHover) window.__koorbladPenHover($on);", null
        )
    }

    override fun dispatchGenericMotionEvent(ev: MotionEvent): Boolean {
        watchPen(ev)
        watchHover(ev)
        return super.dispatchGenericMotionEvent(ev)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        // De Lenovo-pen meldt zijn knop via bluetooth als een klik op toets 601, pas na het
        // loslaten en twee keer achter elkaar. Ingedrukt houden is dus niet te zien: de klik
        // wisselt in de webapp tussen gum en pen.
        if (event.keyCode !in KEY_LENOVO_PEN_FIRST..KEY_LENOVO_PEN_LAST) {
            Log.i(TAG, "toets ${event.keyCode} actie=${event.action} scan=${event.scanCode} apparaat=${event.deviceId}")
        }
        // Enkele klik = 600, dubbelklik = 601, lang indrukken = 603. Van 600 en 603 komt
        // alleen het loslaten binnen; elke melding komt dubbel (zelfde downTime).
        if (event.keyCode in KEY_LENOVO_PEN_FIRST..KEY_LENOVO_PEN_LAST && event.scanCode == 240) {
            val stamp = event.downTime * 16 + (event.keyCode - KEY_LENOVO_PEN_FIRST)
            if (stamp != lastPenClick) {
                lastPenClick = stamp
                val kind = when (event.keyCode) {
                    600 -> "enkel"
                    601 -> "dubbel"
                    603 -> "lang"
                    else -> null
                }
                Log.i(TAG, "penknop toets=${event.keyCode} soort=$kind")
                if (kind != null && jsReady) {
                    webView.evaluateJavascript(
                        "if (window.__koorbladPenClick) window.__koorbladPenClick('$kind');", null
                    )
                }
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        io.shutdown()
        webView.removeJavascriptInterface("KoorbladBridge")
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    // --- KoorbladBridge.Host (aangeroepen vanaf een WebView-thread) ---

    override fun onPickFiles() {
        runOnUiThread {
            try {
                picker.launch(arrayOf("*/*"))
            } catch (e: Exception) {
                // geen kiezer beschikbaar
            }
        }
    }

    override fun onWebReady() {
        runOnUiThread {
            jsReady = true
            flushPending()
        }
    }

    override fun onKeepScreenOn(on: Boolean) {
        runOnUiThread {
            // Het scherm blijft altijd aan (zie onCreate); de oude instelling doet niets meer.
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    override fun onOrientation(mode: String) {
        runOnUiThread {
            requestedOrientation = when (mode) {
                "staand" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
                "liggend" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
        }
    }

    override fun onSaveBegin(name: String, mime: String): Boolean {
        return try {
            // Alleen een kale bestandsnaam toestaan.
            val clean = name.substringAfterLast('/').substringAfterLast('\\')
                .replace(Regex("[\\u0000-\\u001f:*?\"<>|]"), "_").take(120)
            exportName = clean.ifBlank { "koorblad-backup.koorblad" }
            exportFile.outputStream().use { }
            exportOpen = true
            true
        } catch (e: Exception) {
            exportOpen = false
            false
        }
    }

    override fun onSaveChunk(base64: String): Boolean {
        if (!exportOpen) return false
        return try {
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            if (exportFile.length() + bytes.size > MAX_EXPORT_BYTES) {
                exportOpen = false
                return false
            }
            java.io.FileOutputStream(exportFile, true).use { it.write(bytes) }
            true
        } catch (e: Exception) {
            exportOpen = false
            false
        }
    }

    override fun onSaveEnd() {
        if (!exportOpen) {
            runOnUiThread { sendSaved(false, "Het bestand kon niet worden klaargezet.", false) }
            return
        }
        exportOpen = false
        runOnUiThread {
            try {
                saver.launch(exportName)
            } catch (e: Exception) {
                sendSaved(false, "Geen opslagvenster beschikbaar op dit apparaat.", false)
            }
        }
    }

    /** Kopieert het tijdelijke bestand naar de gekozen plek. `uri` is null bij annuleren. */
    private fun finishExport(uri: Uri?) {
        if (uri == null) {
            exportFile.delete()
            sendSaved(false, "Geannuleerd.", true)
            return
        }
        try {
            io.execute {
                var error: String? = null
                try {
                    val out = contentResolver.openOutputStream(uri, "w")
                        ?: throw java.io.IOException("Kan het bestand niet openen")
                    out.use { o -> exportFile.inputStream().use { it.copyTo(o) } }
                } catch (e: Exception) {
                    error = e.message ?: "Opslaan mislukt."
                }
                exportFile.delete()
                runOnUiThread { sendSaved(error == null, error, false) }
            }
        } catch (e: Exception) {
            sendSaved(false, "Opslaan mislukt.", false)
        }
    }

    /** Moet op de UI-thread. */
    private fun sendSaved(ok: Boolean, error: String?, cancelled: Boolean) {
        val json = JSONObject().put("ok", ok).put("cancelled", cancelled)
        if (error != null) json.put("error", error)
        val literal = JSONObject.quote(json.toString())
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
        webView.evaluateJavascript(
            "if (window.__koorbladSaved) window.__koorbladSaved($literal);", null
        )
    }

    // --- Binnenkomende bestanden ---

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        val uris = LinkedHashSet<Uri>()
        when (intent.action) {
            Intent.ACTION_VIEW -> intent.data?.let { uris.add(it) }
            Intent.ACTION_SEND ->
                IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                    ?.let { uris.add(it) }
            Intent.ACTION_SEND_MULTIPLE ->
                IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                    ?.let { uris.addAll(it) }
            else -> return
        }
        val clip = intent.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { uris.add(it) }
        }
        // Voorkom dat dezelfde intent opnieuw wordt verwerkt.
        setIntent(Intent(this, MainActivity::class.java))
        if (uris.isNotEmpty()) readAndDeliver(uris.toList())
    }

    private fun readAndDeliver(uris: List<Uri>) {
        try {
            io.execute {
                val arr = JSONArray()
                for (uri in uris) {
                    try {
                        val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: continue
                        if (bytes.size > MAX_FILE_BYTES) continue
                        arr.put(
                            JSONObject()
                                .put("name", displayName(uri))
                                .put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                        )
                    } catch (e: Exception) {
                        // dit bestand overslaan
                    }
                }
                if (arr.length() > 0) {
                    val json = arr.toString()
                    runOnUiThread {
                        if (jsReady) send(json) else pending.add(json)
                    }
                }
            }
        } catch (e: Exception) {
            // executor is gestopt
        }
    }

    private fun displayName(uri: Uri): String {
        try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (i >= 0) c.getString(i)?.let { if (it.isNotBlank()) return it }
                }
            }
        } catch (e: Exception) {
            // terugval hieronder
        }
        return uri.lastPathSegment?.substringAfterLast('/') ?: "bestand"
    }

    private fun flushPending() {
        if (pending.isEmpty()) return
        val items = ArrayList(pending)
        pending.clear()
        items.forEach { send(it) }
    }

    /** Moet op de UI-thread. `json` is een JSON-array; ze gaat als string-literal naar JS. */
    private fun send(json: String) {
        val literal = JSONObject.quote(json)
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
        webView.evaluateJavascript(
            "if (window.__koorbladFiles) window.__koorbladFiles($literal);", null
        )
    }

    private companion object {
        const val TAG = "Koormap"
        const val PREF_SYNC_URI = "syncUri"
        const val KEY_LENOVO_PEN_FIRST = 600
        const val KEY_LENOVO_PEN_LAST = 609
        const val HOST ="appassets.androidplatform.net"
        const val START_URL = "https://$HOST/assets/web/index.html"
        const val MAX_FILE_BYTES = 64 * 1024 * 1024
        const val MAX_EXPORT_BYTES = 512L * 1024 * 1024
    }
}