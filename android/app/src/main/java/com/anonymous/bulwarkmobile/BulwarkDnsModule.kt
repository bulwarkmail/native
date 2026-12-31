package com.anonymous.bulwarkmobile

import android.net.DnsResolver
import android.os.Build
import android.os.CancellationSignal
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class BulwarkDnsModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    override fun getName() = "BulwarkDns"

    private companion object {
        val deadlines = Executors.newSingleThreadScheduledExecutor()
        val callbacks = Executors.newFixedThreadPool(2)
    }

    @ReactMethod
    fun querySrv(name: String, timeoutMs: Double, promise: Promise) =
        query(name, DnsAnswers.SRV, timeoutMs, promise)

    @ReactMethod
    fun queryMx(name: String, timeoutMs: Double, promise: Promise) =
        query(name, DnsAnswers.MX, timeoutMs, promise)

    private fun query(name: String, type: Int, timeout: Double, promise: Promise) {
        if (Build.VERSION.SDK_INT < 29 || timeout.toLong() <= 0) {
            promise.resolve(Arguments.createArray())
            return
        }
        val signal = CancellationSignal()
        val done = AtomicBoolean()
        val timer = deadlines.schedule({
            if (done.compareAndSet(false, true)) {
                promise.resolve(Arguments.createArray())
                signal.cancel()
            }
        }, timeout.toLong(), TimeUnit.MILLISECONDS)

        fun finish(records: List<Map<String, Any>> = emptyList()) {
            if (done.compareAndSet(false, true)) {
                timer.cancel(false)
                promise.resolve(Arguments.makeNativeArray(records))
            }
        }

        try {
            DnsResolver.getInstance().rawQuery(null, name, 1, type, 0, callbacks, signal,
                object : DnsResolver.Callback<ByteArray> {
                    override fun onAnswer(answer: ByteArray, rcode: Int) {
                        if (rcode == 0) finish(DnsAnswers.parse(answer, type)) else finish()
                    }

                    override fun onError(error: DnsResolver.DnsException) = finish()
                })
        } catch (_: Exception) {
            finish()
        }
    }
}
