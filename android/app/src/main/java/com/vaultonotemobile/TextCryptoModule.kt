package com.vaultonotemobile

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableType
import java.util.concurrent.Executors

/**
 * Decrypts many stored note texts in one call (TextGcm), off the JS and UI
 * threads: reading the notes at launch no longer runs AES-GCM in JS for each
 * of them. Null entries are decrypted by the JS side as before. The JS side
 * checks this module against its own implementation once per launch and
 * falls back to it if the module is missing or disagrees.
 */
class TextCryptoModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
    private val executor = Executors.newSingleThreadExecutor()

    override fun getName(): String = "VaultoTextCrypto"

    @ReactMethod
    fun decryptAll(keyHex: String, texts: ReadableArray, promise: Promise) {
        executor.execute {
            try {
                val input = Array<String?>(texts.size()) { i ->
                    if (texts.getType(i) == ReadableType.String) texts.getString(i) else null
                }
                val plain = TextGcm.decryptAll(TextGcm.keyFromHex(keyHex), input)
                val result = Arguments.createArray()
                for (text in plain) {
                    if (text == null) result.pushNull() else result.pushString(text)
                }
                promise.resolve(result)
            } catch (error: Exception) {
                promise.reject("TEXT_DECRYPT_FAILED", error)
            }
        }
    }
}
