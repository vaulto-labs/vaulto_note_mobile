package expo.modules.inkinput

import com.google.android.gms.tasks.Tasks
import com.google.mlkit.common.MlKitException
import com.google.mlkit.common.model.DownloadConditions
import com.google.mlkit.common.model.RemoteModelManager
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognition
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognitionModel
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognitionModelIdentifier
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognizer
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognizerOptions
import com.google.mlkit.vision.digitalink.recognition.Ink
import com.google.mlkit.vision.digitalink.recognition.RecognitionContext
import com.google.mlkit.vision.digitalink.recognition.WritingArea
import expo.modules.kotlin.Promise
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Handwriting recognition on the device (ML Kit Digital Ink). The ink never
 * leaves the phone; only the language model is downloaded once from Google.
 * Every call but the download blocks, so it runs on Expo's background queue (AsyncFunction).
 */
object InkRecognizer {
  private val recognizers = ConcurrentHashMap<String, DigitalInkRecognizer>()
  private val manager by lazy { RemoteModelManager.getInstance() }

  /** The model for a BCP-47 tag ("ru", "en-US"), trying the bare language too; null if unsupported. */
  private fun modelFor(tag: String): DigitalInkRecognitionModel? {
    val candidates = listOf(tag, tag.substringBefore('-'))
    for (candidate in candidates.distinct()) {
      val identifier = try {
        DigitalInkRecognitionModelIdentifier.fromLanguageTag(candidate)
      } catch (_: MlKitException) {
        null
      } ?: continue
      return DigitalInkRecognitionModel.builder(identifier).build()
    }
    return null
  }

  /** "unsupported", "missing" (not downloaded yet) or "ready". */
  fun status(tag: String): String {
    val model = modelFor(tag) ?: return "unsupported"
    val downloaded = Tasks.await(manager.isModelDownloaded(model), 10, TimeUnit.SECONDS)
    return if (downloaded) "ready" else "missing"
  }

  /**
   * Downloads the language model (any network); resolves with true once it is
   * on the device. Does not block: every module's async calls share one queue,
   * and writing is still read in the previous language meanwhile.
   */
  fun download(tag: String, promise: Promise) {
    val model = modelFor(tag)
    if (model == null) {
      promise.resolve(false)
      return
    }
    manager.download(model, DownloadConditions.Builder().build())
      .addOnCompleteListener { task -> promise.resolve(task.isSuccessful) }
  }

  private fun recognizerFor(tag: String): DigitalInkRecognizer? {
    recognizers[tag]?.let { return it }
    val model = modelFor(tag) ?: return null
    val recognizer = DigitalInkRecognition.getClient(DigitalInkRecognizerOptions.builder(model).build())
    return recognizers.putIfAbsent(tag, recognizer) ?: recognizer
  }

  /**
   * The best reading of each line, in order ("" where nothing was read).
   * A line is { strokes: [[x, y, t, ...], ...], width, height }; the text of
   * the line before it is given as context, which helps word boundaries.
   */
  fun recognize(tag: String, lines: List<Map<String, Any?>>): List<String> {
    val recognizer = recognizerFor(tag) ?: return lines.map { "" }
    val out = ArrayList<String>(lines.size)
    var previous = ""
    for (line in lines) {
      val ink = Ink.builder()
      @Suppress("UNCHECKED_CAST")
      val strokes = line["strokes"] as? List<List<Number>> ?: emptyList()
      for (flat in strokes) {
        if (flat.size < 3) continue
        val stroke = Ink.Stroke.builder()
        var i = 0
        while (i + 2 < flat.size) {
          stroke.addPoint(Ink.Point.create(flat[i].toFloat(), flat[i + 1].toFloat(), flat[i + 2].toLong()))
          i += 3
        }
        ink.addStroke(stroke.build())
      }
      val width = (line["width"] as? Number)?.toFloat() ?: 0f
      val height = (line["height"] as? Number)?.toFloat() ?: 0f
      val context = RecognitionContext.builder()
        .setPreContext(previous.takeLast(20))
        .apply { if (width > 0f && height > 0f) setWritingArea(WritingArea(width, height)) }
        .build()
      val text = try {
        Tasks.await(recognizer.recognize(ink.build(), context), 10, TimeUnit.SECONDS)
          .candidates.firstOrNull()?.text ?: ""
      } catch (_: Exception) {
        ""
      }
      out.add(text)
      if (text.isNotBlank()) previous = text
    }
    return out
  }
}
