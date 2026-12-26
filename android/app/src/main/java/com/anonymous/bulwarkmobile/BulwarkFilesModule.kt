package com.anonymous.bulwarkmobile

import android.net.Uri
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.util.concurrent.Executors

/**
 * Copies a file of the app into a document the user picked a place for.
 * expo-file-system writes to such a `content://` document from memory only,
 * which a file of several hundred MB doesn't fit into.
 */
class BulwarkFilesModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "BulwarkFiles").apply { isDaemon = true } }

    override fun getName(): String = "BulwarkFiles"

    override fun invalidate() {
        worker.shutdown()
        super.invalidate()
    }

    /** Write the bytes of `fileUri` (file://) to `documentUri` (content://), a buffer at a time. */
    @ReactMethod
    fun copyToDocument(fileUri: String, documentUri: String, promise: Promise) {
        worker.execute {
            try {
                val source = File(Uri.parse(fileUri).path ?: throw IOException("No path in $fileUri"))
                val output = reactApplicationContext.contentResolver.openOutputStream(Uri.parse(documentUri))
                    ?: throw IOException("Can't write to $documentUri")
                output.use { out -> FileInputStream(source).use { it.copyTo(out) } }
                promise.resolve(null)
            } catch (e: Throwable) {
                promise.reject("E_FILE_COPY", e.message, e)
            }
        }
    }
}
