package com.anonymous.bulwarkmobile

import android.app.AlarmManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Exact alarms for calendar reminders. expo-notifications sets an exact alarm
 * only when AlarmManager.canScheduleExactAlarms() says it may, and otherwise
 * an inexact one that Android delays by minutes. The GitHub build holds
 * USE_EXACT_ALARM, granted at install; the Play build may only ask for
 * SCHEDULE_EXACT_ALARM, which Android 14+ leaves off until the user allows
 * "Alarms & reminders" in the system settings. JS side: src/lib/exact-alarms.ts.
 */
class BulwarkAlarmsModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "BulwarkAlarms"

    @ReactMethod
    fun canScheduleExactAlarms(promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            promise.resolve(true)
            return
        }
        val alarms = reactApplicationContext.getSystemService(AlarmManager::class.java)
        promise.resolve(alarms?.canScheduleExactAlarms() ?: false)
    }

    /** Opens this app's "Alarms & reminders" page; false when there is none to open. */
    @ReactMethod
    fun openExactAlarmSettings(promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            promise.resolve(false)
            return
        }
        try {
            val intent = Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM)
                .setData(Uri.parse("package:${reactApplicationContext.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            reactApplicationContext.startActivity(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.resolve(false)
        }
    }
}
