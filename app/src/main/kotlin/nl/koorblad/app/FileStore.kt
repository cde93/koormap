package nl.koorblad.app

import org.json.JSONArray
import java.io.File
import java.io.FileOutputStream
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * Bestandsopslag onder één hoofdmap (filesDir/koorblad).
 * Alleen relatieve paden met [A-Za-z0-9._/-], zonder "..", zonder beginnende of dubbele "/".
 */
class FileStore(rootDir: File) {

    private val root: File = rootDir.apply { mkdirs() }.canonicalFile

    /** Geeft het bestand terug, of null als het pad ongeldig is. */
    private fun resolve(path: String, allowEmpty: Boolean = false): File? {
        if (path.isEmpty()) return if (allowEmpty) root else null
        if (!PATH_REGEX.matches(path)) return null
        if (path.startsWith("/") || path.endsWith("/") || path.contains("//")) return null
        if (path.split('/').any { it == ".." || it == "." }) return null
        if (path.contains("..")) return null
        val file = File(root, path).canonicalFile
        val prefix = root.path + File.separator
        return if (file.path.startsWith(prefix) || (allowEmpty && file == root)) file else null
    }

    fun readText(path: String): String {
        val f = resolve(path) ?: return ""
        return try {
            if (f.isFile) f.readText(Charsets.UTF_8) else ""
        } catch (e: Exception) {
            ""
        }
    }

    fun writeText(path: String, text: String): Boolean {
        val f = resolve(path) ?: return false
        return try {
            val parent = f.parentFile ?: return false
            if (!parent.isDirectory && !parent.mkdirs()) return false
            val tmp = File(parent, f.name + TMP_SUFFIX)
            FileOutputStream(tmp).use { out ->
                out.write(text.toByteArray(Charsets.UTF_8))
                out.flush()
                out.fd.sync()
            }
            try {
                Files.move(
                    tmp.toPath(), f.toPath(),
                    StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING
                )
            } catch (e: AtomicMoveNotSupportedException) {
                Files.move(tmp.toPath(), f.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
            true
        } catch (e: Exception) {
            false
        }
    }

    fun deleteFile(path: String): Boolean {
        val f = resolve(path) ?: return false
        return try {
            f.isFile && f.delete()
        } catch (e: Exception) {
            false
        }
    }

    /** JSON-array met namen van bestanden (geen mappen, geen tijdelijke bestanden). */
    fun listFiles(dir: String): String {
        val arr = JSONArray()
        val d = resolve(dir, allowEmpty = true)
        try {
            if (d != null && d.isDirectory) {
                d.listFiles()
                    ?.filter { it.isFile && !it.name.endsWith(TMP_SUFFIX) }
                    ?.map { it.name }
                    ?.sorted()
                    ?.forEach { arr.put(it) }
            }
        } catch (e: Exception) {
            // lege lijst
        }
        return arr.toString()
    }

    private companion object {
        val PATH_REGEX = Regex("^[A-Za-z0-9._/-]+$")
        const val TMP_SUFFIX = ".tmp"
    }
}