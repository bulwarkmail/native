package com.anonymous.bulwarkmobile

import com.anonymous.bulwarkmobile.sync.BulwarkDeviceSyncModule
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.internal.featureflags.ReactNativeNewArchitectureFeatureFlags
import com.facebook.react.uimanager.ViewManager

class BulwarkFcmPackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
        buildList {
            add(BulwarkFcmModule(reactContext))
            add(BulwarkUnifiedPushModule(reactContext))
            add(BulwarkClientCertModule(reactContext))
            add(BulwarkDeviceSyncModule(reactContext))
            add(BulwarkWidgetsModule(reactContext))
            add(BulwarkPdfModule(reactContext))
            add(BulwarkFilesModule(reactContext))
            add(BulwarkBuildModule(reactContext))
            add(BulwarkPointerModule(reactContext))
            add(BulwarkWebViewModule(reactContext))
            add(BulwarkAppLockModule(reactContext))
            add(BulwarkDnsModule(reactContext))
            add(BulwarkAlarmsModule(reactContext))
            // The bridge registers React Native's own module under this name.
            if (ReactNativeNewArchitectureFeatureFlags.enableBridgelessArchitecture()) {
                add(BulwarkHeadlessJsTaskSupportModule(reactContext))
            }
        }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
        emptyList()
}
