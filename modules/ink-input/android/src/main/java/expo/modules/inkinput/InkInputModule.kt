package expo.modules.inkinput

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class InkInputModule : Module() {
  private fun checkpointPath(uri: String, files: java.io.File): java.io.File {
    val path = java.io.File(android.net.Uri.parse(uri).path ?: throw IllegalArgumentException("Invalid path")).canonicalFile
    require(path.path.startsWith(files.path + java.io.File.separator) &&
      path.path.split(java.io.File.separator).contains("drawing-checkpoints-v1")) { "Invalid checkpoint path" }
    return path
  }

  private fun syncDirectories(parent: java.io.File, files: java.io.File) {
    var dir: java.io.File? = parent
    while (dir != null && dir.path.startsWith(files.path)) {
      val fd = android.system.Os.open(dir.path, android.system.OsConstants.O_RDONLY, 0)
      try { android.system.Os.fsync(fd) } finally { android.system.Os.close(fd) }
      if (dir == files) break
      dir = dir.parentFile
    }
  }

  override fun definition() = ModuleDefinition {
    Name("InkInput")

    /** True when the device can draw ink natively (InkLiveView): Android 10 and later. */
    Constant("nativeInk") { InkLiveView.supported() }

    /** Write an already encrypted drawing checkpoint and flush it to storage. */
    AsyncFunction("writeDrawingCheckpoint") { uri: String, ciphertext: String ->
      val context = appContext.reactContext ?: throw IllegalStateException("No context")
      val files = context.filesDir.canonicalFile
      val path = checkpointPath(uri, files)
      val parent = path.parentFile ?: throw IllegalArgumentException("Invalid directory")
      if (!parent.exists() && !parent.mkdirs()) throw java.io.IOException("Cannot create checkpoint directory")
      java.io.FileOutputStream(path).use { stream ->
        stream.write(ciphertext.toByteArray(Charsets.UTF_8))
        stream.fd.sync()
      }
      syncDirectories(parent, files)
    }

    /** Remove all generations of this drawing and persist the directory change. */
    AsyncFunction("removeDrawingCheckpoint") { uri: String ->
      val context = appContext.reactContext ?: throw IllegalStateException("No context")
      val files = context.filesDir.canonicalFile
      val path = checkpointPath(uri, files)
      require(path.name.endsWith(".0")) { "Invalid checkpoint base" }
      val parent = path.parentFile ?: throw IllegalArgumentException("Invalid directory")
      if (parent.exists()) {
        val stem = path.name.removeSuffix(".0")
        for (entry in parent.listFiles() ?: throw java.io.IOException("Cannot list checkpoints")) {
          if (entry.name == "$stem.0" || entry.name == "$stem.1" || entry.name.startsWith("$stem.p")) {
            if (!entry.delete()) throw java.io.IOException("Cannot remove checkpoint")
          }
        }
        syncDirectories(parent, files)
      }
    }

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
