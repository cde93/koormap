package nl.koorblad.app

import android.content.Context
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import java.io.IOException
import java.util.Locale

/**
 * Serveert assets met expliciete MIME-types (ES-modules eisen een JavaScript-type,
 * .wasm moet application/wasm zijn).
 */
class AssetHandler(context: Context) : WebViewAssetLoader.PathHandler {

    private val assets = context.applicationContext.assets

    override fun handle(path: String): WebResourceResponse? {
        if (path.isEmpty() || path.contains("..") || path.startsWith("/")) return null
        return try {
            val stream = assets.open(path)
            val ext = path.substringAfterLast('.', "").lowercase(Locale.ROOT)
            val mime = MIME[ext] ?: "application/octet-stream"
            val enc = if (mime.startsWith("text/") || mime.endsWith("json") || mime.endsWith("xml")) "utf-8" else null
            WebResourceResponse(mime, enc, stream)
        } catch (e: IOException) {
            null
        }
    }

    private companion object {
        val MIME = mapOf(
            "html" to "text/html",
            "js" to "text/javascript",
            "mjs" to "text/javascript",
            "css" to "text/css",
            "json" to "application/json",
            "svg" to "image/svg+xml",
            "wasm" to "application/wasm",
            "xml" to "application/xml",
            "musicxml" to "application/xml",
            "png" to "image/png",
            "jpg" to "image/jpeg",
            "jpeg" to "image/jpeg",
            "ico" to "image/x-icon",
            "woff" to "font/woff",
            "woff2" to "font/woff2",
            "ttf" to "font/ttf",
            "txt" to "text/plain",
        )
    }
}