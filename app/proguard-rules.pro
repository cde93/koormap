# De WebView roept de bridge via reflectie aan.
-keepclassmembers class nl.koorblad.app.KoorbladBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface