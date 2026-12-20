package com.anonymous.bulwarkmobile

import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Optional device-credential / biometric screen unlock (#203).
 * JS side: src/lib/app-lock.ts.
 */
class BulwarkAppLockModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "BulwarkAppLock"

    override fun getConstants(): MutableMap<String, Any> =
        mutableMapOf("initialAppLockEnabled" to isAppLockEnabled(reactApplicationContext))

    @ReactMethod
    fun isAvailable(promise: Promise) {
        try {
            val ctx = reactApplicationContext
            val biometricManager = BiometricManager.from(ctx)
            val keyguard = ctx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            val hasBiometric = biometricManager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK) ==
                BiometricManager.BIOMETRIC_SUCCESS
            val hasDeviceCredential = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                biometricManager.canAuthenticate(BiometricManager.Authenticators.DEVICE_CREDENTIAL) ==
                    BiometricManager.BIOMETRIC_SUCCESS
            } else {
                keyguard?.isDeviceSecure == true
            }
            val map = Arguments.createMap().apply {
                putBoolean("available", hasBiometric || hasDeviceCredential)
                putBoolean("hasBiometric", hasBiometric)
                putBoolean("hasDeviceCredential", hasDeviceCredential)
            }
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("APP_LOCK_CHECK_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun authenticate(title: String, subtitle: String, promise: Promise) {
        val settled = AtomicBoolean(false)
        fun resolveOnce(value: Boolean) {
            if (settled.compareAndSet(false, true)) promise.resolve(value)
        }
        fun rejectOnce(code: String, message: String) {
            if (settled.compareAndSet(false, true)) promise.reject(code, message)
        }

        UiThreadUtil.runOnUiThread {
            val activity = reactApplicationContext.getCurrentActivity() as? FragmentActivity
            if (activity == null || activity.isFinishing || activity.isDestroyed) {
                rejectOnce("NO_ACTIVITY", "No active screen available to show the unlock prompt.")
                return@runOnUiThread
            }
            try {
                val promptInfoBuilder = BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                if (subtitle.isNotBlank()) {
                    promptInfoBuilder.setSubtitle(subtitle)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    promptInfoBuilder.setAllowedAuthenticators(
                        BiometricManager.Authenticators.BIOMETRIC_WEAK or
                            BiometricManager.Authenticators.DEVICE_CREDENTIAL
                    )
                } else {
                    @Suppress("DEPRECATION")
                    promptInfoBuilder.setDeviceCredentialAllowed(true)
                }

                val executor = ContextCompat.getMainExecutor(activity)
                val prompt = BiometricPrompt(
                    activity,
                    executor,
                    object : BiometricPrompt.AuthenticationCallback() {
                        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                            resolveOnce(true)
                        }

                        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                            when (errorCode) {
                                BiometricPrompt.ERROR_USER_CANCELED,
                                BiometricPrompt.ERROR_NEGATIVE_BUTTON,
                                BiometricPrompt.ERROR_CANCELED -> resolveOnce(false)
                                else -> rejectOnce("AUTH_ERROR_$errorCode", errString.toString())
                            }
                        }
                    }
                )
                prompt.authenticate(promptInfoBuilder.build())
            } catch (e: Exception) {
                rejectOnce("AUTH_FAILED", e.message ?: "Failed to start device unlock prompt.")
            }
        }
    }

    @ReactMethod
    fun setAppLockEnabled(enabled: Boolean, promise: Promise) {
        try {
            prefs(reactApplicationContext).edit().putBoolean(KEY_ENABLED, enabled).apply()
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("APP_LOCK_SAVE_FAILED", e.message, e)
        }
    }

    companion object {
        private const val PREFS_NAME = "bulwark_app_lock"
        private const val KEY_ENABLED = "enabled"

        private fun prefs(context: Context) =
            context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

        fun isAppLockEnabled(context: Context): Boolean =
            prefs(context).getBoolean(KEY_ENABLED, false)
    }
}
