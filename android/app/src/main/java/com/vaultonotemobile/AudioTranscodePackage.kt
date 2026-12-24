@file:Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")

package com.vaultonotemobile

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class AudioTranscodePackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        return listOf(
            AudioTranscodeModule(reactContext),
            DeviceCapabilitiesModule(reactContext),
            NoteShortcutModule(reactContext),
            ShareIntentModule(reactContext),
            AudioConcatModule(reactContext),
            KeyBackupModule(reactContext),
            ModelDownloadModule(reactContext),
            KdfModule(reactContext),
            TextCryptoModule(reactContext),
            AudioFileCryptoModule(reactContext),
            ZipWriterModule(reactContext),
            ZipReaderModule(reactContext),
            ThemePreferenceModule(reactContext),
            TranscriptionForegroundModule(reactContext),
            AiWidgetsModule(reactContext),
        )
    }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}
