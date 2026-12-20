package com.anonymous.bulwarkmobile

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import android.webkit.WebViewClient
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Warms up Chromium WebView once per process after the initial UI frame so
 * the first message body opened in Android Fabric paints on its first draw
 * and skips cold WebView renderer startup latency.
 */
class BulwarkWebViewModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
    override fun getName() = "BulwarkWebView"

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun isWarmedUp(): Boolean = warmedUp

    @ReactMethod
    fun warmUpIfNeeded() {
        val activity = reactApplicationContext.currentActivity ?: return
        scheduleWarmUp(activity)
    }

    companion object {
        @Volatile
        var warmedUp: Boolean = false
            private set

        @Volatile
        private var warming: Boolean = false

        @JvmStatic
        fun scheduleWarmUp(activity: Activity) {
            if (warmedUp || warming) return
            val decor = activity.window?.decorView ?: return
            decor.post {
                Looper.myQueue().addIdleHandler {
                    warmUp(activity)
                    false
                }
            }
        }

        private fun warmUp(activity: Activity) {
            if (warmedUp || warming || activity.isFinishing || activity.isDestroyed) return
            warming = true
            try {
                val webView = WebView(activity.applicationContext)
                var cleaned = false
                val finish = {
                    if (!cleaned) {
                        cleaned = true
                        warmedUp = true
                        warming = false
                        try {
                            webView.stopLoading()
                            webView.destroy()
                        } catch (_: Throwable) {
                            // best-effort teardown
                        }
                    }
                }
                webView.webViewClient = object : WebViewClient() {
                    override fun onPageFinished(view: WebView?, url: String?) {
                        webView.post { finish() }
                    }
                }
                Handler(Looper.getMainLooper()).postDelayed({ finish() }, 3000L)
                webView.loadDataWithBaseURL(
                    null,
                    "<!doctype html><html><body></body></html>",
                    "text/html",
                    "utf-8",
                    null,
                )
            } catch (_: Throwable) {
                warming = false
            }
        }
    }
}
