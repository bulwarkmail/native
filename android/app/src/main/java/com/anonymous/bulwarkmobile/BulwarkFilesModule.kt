package com.anonymous.bulwarkmobile

import android.net.Uri
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.IOException
import kotlin.concurrent.thread

/**
 * Copies a file into a document of a folder the user picked. expo-file-system
 * writes such a document only in one go, from a copy of the whole file in
 * memory; this one copies in pieces, whatever the file's size.
 */
class BulwarkFilesModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "BulwarkFiles"

    @ReactMethod
    fun copyToDocument(fromUri: String, toUri: String, promise: Promise) {
        thread(name = "bulwark-copy") {
            try {
                val resolver = reactApplicationContext.contentResolver
                val from = resolver.openInputStream(Uri.parse(fromUri)) ?: throw IOException("Cannot read the file")
                from.use { input ->
                    val to = resolver.openOutputStream(Uri.parse(toUri)) ?: throw IOException("Cannot write the document")
                    to.use { input.copyTo(it) }
                }
                promise.resolve(null)
            } catch (e: Exception) {
                promise.reject("copy_failed", e.message, e)
            }
        }
    }
}
