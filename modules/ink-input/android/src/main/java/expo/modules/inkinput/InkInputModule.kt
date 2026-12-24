package expo.modules.inkinput

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class InkInputModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("InkInput")

    /** True when the device can draw ink natively (InkLiveView): Android 10 and later. */
    Constant("nativeInk") { InkLiveView.supported() }

    /**
     * The strokes the native layer drew that the canvas does not have yet, read
     * at once from the JS thread (the canvas is going away; see InkLiveView).
     */
    Function("takeUnfinishedStrokes") {
      val view = InkLiveView.current?.get() ?: return@Function emptyList<Map<String, Any>>()
      if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
        return@Function view.unfinishedStrokes()
      }
      val result = java.util.concurrent.atomic.AtomicReference<List<Map<String, Any>>>(emptyList())
      val done = java.util.concurrent.CountDownLatch(1)
      android.os.Handler(android.os.Looper.getMainLooper()).post {
        try {
          result.set(view.unfinishedStrokes())
        } finally {
          done.countDown()
        }
      }
      done.await(300, java.util.concurrent.TimeUnit.MILLISECONDS)
      result.get()
    }

    /** Handwriting recognition on the device (see InkRecognizer). */
    AsyncFunction("inkModelStatus") { tag: String -> InkRecognizer.status(tag) }
    AsyncFunction("downloadInkModel") { tag: String, promise: Promise -> InkRecognizer.download(tag, promise) }
    AsyncFunction("recognizeInk") { tag: String, lines: List<Map<String, Any?>> -> InkRecognizer.recognize(tag, lines) }

    /** PDF pages as JPEG files in the cache (see PdfPages). */
    AsyncFunction("renderPdfPages") { source: String, width: Int, maxPages: Int, quality: Int ->
      val context = appContext.reactContext ?: throw IllegalStateException("No context")
      PdfPages.render(context, source, width, maxPages, quality)
    }

    View(InkInputView::class) {}

    View(InkLiveView::class) {
      Name("InkLive")
      Events("onInkBegin", "onInkStroke", "onLasso")

      AsyncFunction("setConfig") { view: InkLiveView, config: Map<String, Any?> ->
        view.setConfig(config)
      }
      AsyncFunction("setTransform") { view: InkLiveView, tx: Double, ty: Double, scale: Double ->
        view.setTransform(tx, ty, scale)
      }
      AsyncFunction("release") { view: InkLiveView, ids: List<Int> ->
        view.release(ids)
      }
      AsyncFunction("clearLasso") { view: InkLiveView, id: Int ->
        view.clearLasso(id)
      }
    }
  }
}
