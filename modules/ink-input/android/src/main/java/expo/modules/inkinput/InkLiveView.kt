package expo.modules.inkinput

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.BlendMode
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.DashPathEffect
import android.graphics.LightingColorFilter
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Choreographer
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import androidx.annotation.RequiresApi
import androidx.graphics.lowlatency.CanvasFrontBufferedRenderer
import androidx.input.motionprediction.MotionEventPredictor
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

/**
 * Draws the stroke under the pen (or finger) natively, in a front-buffered
 * layer over the canvas: the ink reaches the screen within a frame of the pen
 * moving, without React Native, the gesture library or the canvas taking part.
 *
 * InkInputView, which sees every touch first, hands the touches meant for ink
 * to the view on screen ([current]). When the pen lifts, the stroke goes to JS
 * (onInkStroke) and stays drawn here until the canvas has drawn it itself and
 * calls [release].
 *
 * Everything stays in the front buffer: the stroke under the pen, lifted
 * strokes waiting for the canvas, the hover dot. Each update repaints only the
 * part of the buffer that changed, with all of them in it. The renderer's
 * commit to its multi-buffered layer is never used: it hides and clears the
 * front buffer asynchronously, and a stroke begun meanwhile vanished for a
 * frame or two (fast handwriting blinked).
 *
 * The front buffer is on screen while it is drawn into, so a repaint never
 * clears pixels first: the new picture of the changed part is put together in
 * a layer and replaces the old one in a single draw. Clearing and then drawing
 * left the part around the nib empty in between, and a long stroke, slower to
 * draw, blinked there. Only the frozen pieces a repaint touches are drawn.
 *
 * Coordinates: touches arrive in this view's pixels; the canvas works in
 * density-independent pixels, and the drawing in document units through the
 * canvas's pan and zoom ([setTransform]). The stroke is modelled in document
 * units by the same code as ink.ts (InkGeometry.kt), so the committed stroke is
 * the same shape as the one drawn here.
 */
class InkLiveView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onInkBegin by EventDispatcher()
  private val onInkStroke by EventDispatcher()
  private val onLasso by EventDispatcher()

  private val density = resources.displayMetrics.density
  private val surface = SurfaceView(context).apply {
    // Above the canvas's own SurfaceView, below the window: React views over the
    // canvas (tool bars, popovers) stay on top.
    setZOrderMediaOverlay(true)
    holder.setFormat(PixelFormat.TRANSLUCENT)
  }
  private var renderer: Any? = null

  init {
    addView(surface)
    // Built off the render thread before the first pencil stroke needs it.
    Thread { grainShader }.start()
  }

  // ---------------------------------------------------------------- config

  /** What the next stroke draws with; set from JS. */
  class Config(
    val enabled: Boolean = false,
    /** Revision of the picked tool: JS gets it back with the stroke (see toolPick.ts). */
    val rev: Double = 0.0,
    val fingers: Boolean = false,
    val tool: String = "fountain",
    val color: String = "#000000",
    val colorInt: Int = Color.BLACK,
    val size: Double = 3.0,
    val spec: InkSpec = InkSpec(0.5, 0.2, true, 0.0),
    val opacity: Float = 1f,
    val grain: Boolean = false,
    val snapShapes: Boolean = false,
    val invert: Boolean = false,
    /** How the canvas blends the stroke into what is under it: BLEND_NONE, BLEND_MULTIPLY or BLEND_SCREEN. */
    val blend: Int = BLEND_NONE,
    val hoverColor: Int = Color.BLACK,
    /** Pages clip the ink at their edges: [docWidth, pitch, pageHeight, count], or null for a canvas. */
    val pages: DoubleArray? = null,
    /** Touches draw a lasso loop (the select tool), not ink. */
    val lasso: Boolean = false,
    /**
     * The current selection, whose box and handles the canvas moves, scales and
     * turns: [minX, minY, maxX, maxY] in document units, then in screen dp the
     * box's pad, the handles' pad, the turn handle's stem and the handles' reach.
     * A lasso touch there goes to the canvas instead.
     */
    val keep: DoubleArray? = null,
  )

  @Volatile private var config = Config()
  private var clip: Path? = null

  fun setConfig(map: Map<String, Any?>) {
    fun num(key: String, fallback: Double) = (map[key] as? Number)?.toDouble() ?: fallback
    fun flag(key: String) = map[key] as? Boolean ?: false
    val color = map["color"] as? String ?: "#000000"
    val pages = (map["pages"] as? List<*>)?.mapNotNull { (it as? Number)?.toDouble() }?.toDoubleArray()
    val next = Config(
      enabled = flag("enabled"),
      rev = num("rev", 0.0),
      fingers = flag("fingers"),
      tool = map["tool"] as? String ?: "fountain",
      color = color,
      colorInt = parseColor(color),
      size = num("size", 3.0),
      spec = InkSpec(num("thinning", 0.5), num("streamline", 0.2), flag("taper"), num("nib", 0.0)),
      opacity = num("opacity", 1.0).toFloat(),
      grain = flag("grain"),
      snapShapes = flag("snapShapes"),
      invert = flag("invert"),
      blend = when (map["blend"] as? String) {
        "multiply" -> BLEND_MULTIPLY
        "screen" -> BLEND_SCREEN
        else -> BLEND_NONE
      },
      hoverColor = parseColor(map["hoverColor"] as? String ?: color),
      pages = if (pages != null && pages.size == 4) pages else null,
      lasso = flag("lasso"),
      keep = (map["keep"] as? List<*>)?.mapNotNull { (it as? Number)?.toDouble() }?.toDoubleArray()?.takeIf { it.size == 8 },
    )
    if (!next.pages.contentEquals(config.pages)) {
      clip = next.pages?.let { (docWidth, pitch, pageHeight, count) ->
        Path().apply {
          for (i in 0 until count.toInt()) {
            addRect(0f, (i * pitch).toFloat(), docWidth.toFloat(), (i * pitch + pageHeight).toFloat(), Path.Direction.CW)
          }
        }
      }
    }
    config = next
    if (!next.enabled) {
      hoverEnd()
    }
  }

  /** Document → screen (dp): x * scale + tx. */
  @Volatile private var transform = doubleArrayOf(0.0, 0.0, 1.0)

  fun setTransform(tx: Double, ty: Double, scale: Double) {
    transform = doubleArrayOf(tx, ty, scale)
  }

  /** Document units → this view's pixels. */
  private fun docMatrix(t: DoubleArray): Matrix = Matrix().apply {
    setScale((t[2] * density).toFloat(), (t[2] * density).toFloat())
    postTranslate((t[0] * density).toFloat(), (t[1] * density).toFloat())
  }

  // ------------------------------------------------------------- rendering

  /**
   * How a stroke is painted: colour, opacity, grain, dark-mode filter, page clip;
   * for a highlighter, the canvas under it ([backdrop]) and how it blends into it.
   */
  private class Style(
    val color: Int,
    val opacity: Float,
    val grain: Boolean,
    val invert: Boolean,
    val clip: Path?,
    val matrix: Matrix,
    val backdrop: Backdrop? = null,
    val blendFilter: LightingColorFilter? = null,
  )

  /**
   * What the canvas under this layer shows, copied when a highlighter stroke
   * begins. The canvas multiplies a highlighter into the ink beneath it (screen
   * in dark mode), but this layer is a surface of its own over the canvas and
   * can only paint over it: black text under a live yellow stroke turned dull
   * olive, and black again when the pen lifted. With the copy, the layer paints
   * the blended result itself, the same pixels the canvas draws after the lift.
   * [left], [top]: where the canvas's surface is, in this view's pixels.
   */
  private class Backdrop(val source: View, val left: Float, val top: Float) {
    /** Null until the copy arrives (a frame or so); the stroke is drawn plainly meanwhile. Replaced, never changed in place. */
    @Volatile var bitmap: Bitmap? = null
  }

  /** The stroke under the pen as last built: shared with the render thread, never changed. */
  private class LiveInk(
    val style: Style,
    /** Frozen pieces and the tail of the outline, in document units. */
    val pieces: List<Path>,
    /** Where each of [pieces] is, in this view's pixels. */
    val pieceBounds: List<RectF>,
    val tail: Path?,
    /** Centre line of a shape or of the predicted pen path, stroked at [lineWidth]. */
    val line: Path?,
    val lineWidth: Float,
  )

  /** A lifted stroke shown until the canvas draws it; [bounds] in this view's pixels. */
  private class Held(val id: Int, val style: Style, val path: Path?, val line: Path?, val lineWidth: Float, val bounds: RectF)

  /** The whole picture at one moment, and the pixels it changed. */
  private class Frame(
    /** Pixels to repaint; everything outside them is already right. */
    val dirty: RectF,
    val held: List<Held>,
    val live: LiveInk?,
    val hover: FloatArray?,
    val hoverColor: Int,
    /** The lasso loop, in this view's pixels. */
    val lasso: Path?,
  )

  private val held = CopyOnWriteArrayList<Held>()
  private var liveInk: LiveInk? = null
  private var hoverDot: FloatArray? = null
  private val latest = AtomicReference<Frame?>(null)

  private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply { style = Paint.Style.FILL }
  private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply { style = Paint.Style.STROKE }
  private val layerPaint = Paint()
  private val hoverPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  /** Keeps the ink drawn so far where the grain lets paper through. */
  private val grainMaskPaint = Paint(Paint.FILTER_BITMAP_FLAG).apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN) }

  /** Draws ink in the layer it needs: one opacity over the whole stroke, as the canvas fills one path. */
  private fun drawInk(canvas: Canvas, style: Style, pieces: List<Path>, tail: Path?, line: Path?, lineWidth: Float, round: Boolean) {
    val backdrop = style.backdrop
    val copy = backdrop?.bitmap
    if (backdrop != null && copy != null && style.blendFilter != null) {
      drawBlended(canvas, style, backdrop, copy, pieces, tail, line, lineWidth, round)
      return
    }
    canvas.save()
    layerPaint.alpha = (style.opacity * 255).toInt().coerceIn(0, 255)
    layerPaint.colorFilter = if (style.invert) INVERT_FILTER else null
    // The layer is opened in screen pixels, before the drawing's pan and zoom:
    // its bounds come from the repaint's whole-pixel clip. Opened after them,
    // they were mapped through the scale and lost the clip's edge column, which
    // stayed empty — a 1 px gap across a long stroke where its tail had begun.
    canvas.saveLayer(null, layerPaint)
    canvas.concat(style.matrix)
    style.clip?.let { canvas.clipPath(it) }
    fillPaint.color = style.color
    fillPaint.alpha = 255
    // Pencil: the pieces and tail are filled solid and the grain applied once
    // over all of them, as the canvas fills one path. Grain in each piece made
    // the overlaps between pieces darker until the pen lifted.
    fillPaint.shader = null
    for (piece in pieces) {
      canvas.drawPath(piece, fillPaint)
    }
    tail?.let { canvas.drawPath(it, fillPaint) }
    if (line != null) {
      linePaint.color = style.color
      linePaint.alpha = 255
      linePaint.shader = null
      linePaint.strokeWidth = lineWidth
      linePaint.strokeCap = if (round) Paint.Cap.ROUND else Paint.Cap.BUTT
      linePaint.strokeJoin = Paint.Join.ROUND
      canvas.drawPath(line, linePaint)
    }
    if (style.grain) {
      grainMaskPaint.shader = grainShader
      canvas.drawPaint(grainMaskPaint)
    }
    canvas.restore()
    canvas.restore()
  }

  private val maskPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL; color = Color.BLACK }
  private val maskLinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; color = Color.BLACK }
  private val backdropPaint = Paint(Paint.FILTER_BITMAP_FLAG).apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN) }

  /**
   * A highlighter as the canvas will draw it: the stroke's shape, opaque, filled
   * with the copy of the canvas under it, blended per channel with the
   * highlighter's colour (see highlighterBlend).
   */
  private fun drawBlended(canvas: Canvas, style: Style, backdrop: Backdrop, copy: Bitmap, pieces: List<Path>, tail: Path?, line: Path?, lineWidth: Float, round: Boolean) {
    // Opened before the pan and zoom, as in drawInk (see there).
    canvas.saveLayer(null, null)
    canvas.save()
    canvas.concat(style.matrix)
    style.clip?.let { canvas.clipPath(it) }
    // Solid: overlapping pieces make one shape, as the canvas fills one path.
    for (piece in pieces) {
      canvas.drawPath(piece, maskPaint)
    }
    tail?.let { canvas.drawPath(it, maskPaint) }
    if (line != null) {
      maskLinePaint.strokeWidth = lineWidth
      maskLinePaint.strokeCap = if (round) Paint.Cap.ROUND else Paint.Cap.BUTT
      maskLinePaint.strokeJoin = Paint.Join.ROUND
      canvas.drawPath(line, maskLinePaint)
    }
    canvas.restore()
    backdropPaint.colorFilter = style.blendFilter
    canvas.drawBitmap(copy, backdrop.left, backdrop.top, backdropPaint)
    canvas.restore()
  }

  private val mainHandler = Handler(Looper.getMainLooper())

  /** The canvas's own surface: the SurfaceView or TextureView beside this view, under it. */
  private fun canvasSurface(): View? {
    val parent = parent as? ViewGroup ?: return null
    fun find(group: ViewGroup): View? {
      for (i in 0 until group.childCount) {
        val child = group.getChildAt(i)
        if (child === this) {
          continue
        }
        if ((child is SurfaceView || child is TextureView) && child.width > 0 && child.height > 0) {
          return child
        }
        if (child is ViewGroup) {
          find(child)?.let { return it }
        }
      }
      return null
    }
    return find(parent)
  }

  private val sourceLoc = IntArray(2)
  private val viewLoc = IntArray(2)

  /**
   * Starts copying what the canvas shows now; [onCopied] runs on the main thread
   * once the copy is in, [onFailed] if it never comes. Null when no copy can be
   * started (neither runs then).
   */
  private fun copyBackdrop(source: View, onFailed: () -> Unit = {}, onCopied: (Backdrop) -> Unit): Backdrop? {
    source.getLocationInWindow(sourceLoc)
    getLocationInWindow(viewLoc)
    val backdrop = Backdrop(source, (sourceLoc[0] - viewLoc[0]).toFloat(), (sourceLoc[1] - viewLoc[1]).toFloat())
    return try {
      when (source) {
        is SurfaceView -> {
          if (!source.holder.surface.isValid) {
            return null
          }
          val bitmap = Bitmap.createBitmap(source.width, source.height, Bitmap.Config.ARGB_8888)
          PixelCopy.request(source, bitmap, { result ->
            if (result == PixelCopy.SUCCESS) {
              backdrop.bitmap = bitmap
              onCopied(backdrop)
            } else {
              onFailed()
            }
          }, mainHandler)
        }
        is TextureView -> {
          val bitmap = source.bitmap ?: return null
          backdrop.bitmap = bitmap
          mainHandler.post { onCopied(backdrop) }
        }
        else -> return null
      }
      backdrop
    } catch (_: RuntimeException) {
      // No copy (the surface went away): the stroke is drawn plainly.
      null
    } catch (_: OutOfMemoryError) {
      null
    }
  }

  /** Repaints wherever strokes drawn over [backdrop] are, now that its copy is in. */
  private fun showBackdrop(backdrop: Backdrop) {
    val dirty = RectF()
    live?.takeIf { it.style.backdrop === backdrop }?.let { dirty.union(it.allBounds) }
    held.filter { it.style.backdrop === backdrop }.forEach { dirty.union(it.bounds) }
    show(dirty)
  }

  @RequiresApi(Build.VERSION_CODES.Q)
  private fun makeRenderer() = CanvasFrontBufferedRenderer(surface, object : CanvasFrontBufferedRenderer.Callback<Unit> {
    /** Puts a layer over the buffer as it is, transparent pixels included. */
    private val replacePaint = Paint().apply { blendMode = BlendMode.SRC }

    // Both run on the renderer's own thread.
    override fun onDrawFrontBufferedLayer(canvas: Canvas, bufferWidth: Int, bufferHeight: Int, param: Unit) {
      // The renderer retains every parameter until commit(), which this layer
      // never calls. Pass only Unit; keeping Frames there retained every old
      // tail Path and every snapshot of the growing list of frozen pieces.
      // Take the newest state and all changes since the preceding draw together.
      val frame = latest.getAndSet(null) ?: return
      // Whole pixels: the layer replaces exactly what the clip lets through.
      val area = Rect().also { frame.dirty.roundOut(it) }
      val areaF = RectF(area)
      canvas.save()
      canvas.clipRect(area)
      // Not cleared first: this buffer is on screen (see the class comment).
      canvas.saveLayer(areaF, replacePaint)
      val underPen = frame.live
      // A highlighter painted over a copy of the canvas covers what is not in
      // the copy yet: such highlighters go first, and the lifted strokes the
      // canvas has not drawn (and the plain stroke under the pen) over them.
      // Decided once: a copy arriving meanwhile must not draw a stroke twice or not at all.
      val heldBlended = frame.held.map { isBlended(it.style) }
      val liveBlended = underPen != null && isBlended(underPen.style)
      for (blendedPass in booleanArrayOf(true, false)) {
        frame.held.forEachIndexed { i, stroke ->
          if (heldBlended[i] == blendedPass && RectF.intersects(stroke.bounds, areaF)) {
            drawInk(canvas, stroke.style, stroke.path?.let { listOf(it) } ?: emptyList(), null, stroke.line, stroke.lineWidth, true)
          }
        }
        if (underPen != null && liveBlended == blendedPass) {
          drawLive(canvas, underPen, areaF)
        }
      }
      frame.lasso?.let { loop ->
        canvas.drawPath(loop, lassoFill)
        canvas.drawPath(loop, lassoLine)
      }
      frame.hover?.let { (x, y, r) ->
        hoverPaint.color = frame.hoverColor
        hoverPaint.alpha = (0.18f * 255).toInt()
        canvas.drawCircle(x, y, r, hoverPaint)
      }
      canvas.restore()
      canvas.restore()
    }

    // Never committed to (see above); empty when the renderer sets itself up.
    override fun onDrawMultiBufferedLayer(canvas: Canvas, bufferWidth: Int, bufferHeight: Int, params: Collection<Unit>) {
      canvas.drawColor(Color.TRANSPARENT, BlendMode.CLEAR)
    }
  })

  /** Painted over a copy of the canvas (see [drawBlended]). */
  private fun isBlended(style: Style): Boolean = style.blendFilter != null && style.backdrop?.bitmap != null

  private fun drawLive(canvas: Canvas, ink: LiveInk, area: RectF) {
    val pieces = ink.pieces.filterIndexed { i, _ -> RectF.intersects(ink.pieceBounds[i], area) }
    drawInk(canvas, ink.style, pieces, ink.tail, ink.line, ink.lineWidth, true)
  }

  @Suppress("UNCHECKED_CAST")
  private val frontRenderer: CanvasFrontBufferedRenderer<Unit>?
    get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) renderer as? CanvasFrontBufferedRenderer<Unit> else null

  /** Repaints [dirty] (this view's pixels) with everything as it is now. */
  private fun show(dirty: RectF) {
    if (dirty.isEmpty) {
      return
    }
    latest.updateAndGet { pending ->
      Frame(RectF(dirty).apply { pending?.let { union(it.dirty) } }, held.toList(), liveInk, hoverDot, config.hoverColor, lassoShown)
    }
    frontRenderer?.renderFrontBufferedLayer(Unit)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached.removeAll { it.get() == null || it.get() === this }
    attached.add(WeakReference(this))
    current = WeakReference(this)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && renderer == null) {
      renderer = makeRenderer()
    }
  }

  override fun onDetachedFromWindow() {
    attached.removeAll { it.get() == null || it.get() === this }
    if (current?.get() === this) {
      // Another drawing still on screen (two attached at once while screens
      // change places) takes over instead of leaving touches with no layer.
      current = attached.lastOrNull()
    }
    cancelStroke()
    frontRenderer?.release(true)
    renderer = null
    super.onDetachedFromWindow()
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    surface.layout(0, 0, r - l, b - t)
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    surface.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
    surface.layout(0, 0, w, h)
  }

  // ---------------------------------------------------------------- input

  /** True when a touch at (x, y) of [from]'s coordinates should draw here. */
  fun wants(from: android.view.View, x: Float, y: Float, isPen: Boolean): Boolean {
    val cfg = config
    if (!cfg.enabled || renderer == null || !isShown || (!isPen && !cfg.fingers)) {
      return false
    }
    val local = toLocal(from, x, y)
    if (local[0] < 0 || local[1] < 0 || local[0] >= width || local[1] >= height) {
      return false
    }
    return !(cfg.lasso && onSelection(cfg, local[0], local[1]))
  }

  /** (px, py) in this view's pixels is on the selection's box or a handle (see [Config.keep]). */
  private fun onSelection(cfg: Config, px: Float, py: Float): Boolean {
    val k = cfg.keep ?: return false
    val t = transform
    val x = px / density
    val y = py / density
    val left = k[0] * t[2] + t[0]
    val top = k[1] * t[2] + t[1]
    val right = k[2] * t[2] + t[0]
    val bottom = k[3] * t[2] + t[1]
    val (boxPad, handlePad, stem, reach) = listOf(k[4], k[5], k[6], k[7])
    if (x >= left - boxPad && x <= right + boxPad && y >= top - boxPad && y <= bottom + boxPad) {
      return true
    }
    return hypot(x - (right + handlePad), y - (bottom + handlePad)) <= reach ||
      hypot(x - (left + right) / 2, y - (top - handlePad - stem)) <= reach
  }

  private val fromLoc = IntArray(2)
  private val ownLoc = IntArray(2)
  private var offsetX = 0f
  private var offsetY = 0f

  private fun toLocal(from: android.view.View, x: Float, y: Float): FloatArray {
    from.getLocationInWindow(fromLoc)
    getLocationInWindow(ownLoc)
    offsetX = (fromLoc[0] - ownLoc[0]).toFloat()
    offsetY = (fromLoc[1] - ownLoc[1]).toFloat()
    return floatArrayOf(x + offsetX, y + offsetY)
  }

  /** The stroke being drawn. */
  private class Live(
    val id: Int,
    val config: Config,
    val style: Style,
    val transform: DoubleArray,
    val isPen: Boolean,
    /** When the pen came down, on the clock of the taps on the tool buttons (ms of uptime). */
    val began: Long,
  ) {
    val points = DoubleList(512)
    val trace = InkTrace(config.size, config.spec.thinning, config.spec.streamline, config.spec.taper, config.spec.nib)
    val pieces = ArrayList<Path>()
    val pieceBounds = ArrayList<RectF>()
    var frozenTo = -1
    var snapped = false
    var stillX = 0f
    var stillY = 0f
    var stillT = 0L
    var lastX = 0f
    var lastY = 0f
    var lastT = 0L
    var lastP = 0.55
    var tailBounds = RectF()
    /** Everything the stroke has covered on screen, to clear it if it is cancelled. */
    val allBounds = RectF()
  }

  private var live: Live? = null
  private var nextId = 1
  private var predictor: MotionEventPredictor? = null
  /** Time of the last sample the predictor took. */
  private var predictorTime = Long.MIN_VALUE

  /** Starts a stroke; the event's coordinates are in [from]'s pixels. */
  fun begin(from: android.view.View, event: MotionEvent, index: Int, isPen: Boolean) {
    // A touch still open here never got its end: what it drew is kept, on its own.
    live?.let { finish(it) }
    lassoLoop?.let { finishLasso(it) }
    val cfg = config
    if (cfg.lasso) {
      beginLasso(from, event, index, isPen)
      return
    }
    val t = transform
    // The dot goes where it was; the stroke's own frames only repaint around the nib.
    hoverEnd()
    toLocal(from, 0f, 0f)
    val blendFilter = highlighterBlend(cfg.blend, cfg.colorInt, cfg.opacity)?.let { (mul, add) -> LightingColorFilter(mul, add) }
    val backdrop = if (blendFilter != null) canvasSurface()?.let { source -> copyBackdrop(source, onCopied = ::showBackdrop) } else null
    val stroke = Live(
      nextId++,
      cfg,
      Style(cfg.colorInt, cfg.opacity, cfg.grain, cfg.invert, clip, docMatrix(t), backdrop, blendFilter),
      t,
      isPen,
      event.eventTime,
    )
    live = stroke
    val x = event.getX(index) + offsetX
    val y = event.getY(index) + offsetY
    val time = event.eventTime
    val pressure = if (isPen) event.getPressure(index).toDouble() else 0.55
    stroke.lastX = x
    stroke.lastY = y
    stroke.lastT = time
    stroke.lastP = pressure
    stroke.stillX = x
    stroke.stillY = y
    stroke.stillT = time
    addSample(stroke, x, y, pressure)
    predictor = if (isPen) MotionEventPredictor.newInstance(this) else null
    predictorTime = Long.MIN_VALUE
    record(event, index)
    render(stroke)
    if (cfg.snapShapes) {
      Choreographer.getInstance().postFrameCallback(shapeWatch)
    }
    onInkBegin(mapOf("stylus" to isPen))
  }

  /** All samples of a move, oldest first. */
  fun move(event: MotionEvent, index: Int) {
    lassoLoop?.let { loop ->
      for (h in 0 until event.historySize) {
        lassoSample(loop, event.getHistoricalX(index, h) + offsetX, event.getHistoricalY(index, h) + offsetY)
      }
      lassoSample(loop, event.getX(index) + offsetX, event.getY(index) + offsetY)
      // Input can arrive much faster than the display. Publish one immutable
      // path per frame rather than copying the growing path on every move.
      if (loop.pending && !lassoFramePosted) {
        lassoFramePosted = true
        Choreographer.getInstance().postFrameCallback(lassoFrame)
      }
      return
    }
    val stroke = live ?: return
    if (stroke.snapped) {
      // The shape stays as it snapped until the pen lifts.
      return
    }
    for (h in 0 until event.historySize) {
      sample(stroke, event.getHistoricalX(index, h) + offsetX, event.getHistoricalY(index, h) + offsetY,
        event.getHistoricalPressure(index, h).toDouble(), event.getHistoricalEventTime(h))
    }
    sample(stroke, event.getX(index) + offsetX, event.getY(index) + offsetY, event.getPressure(index).toDouble(), event.eventTime)
    record(event, index)
    render(stroke)
  }

  /** The pen or finger lifted: the stroke is finished and goes to the canvas. */
  fun end(event: MotionEvent, index: Int) {
    lassoLoop?.let { loop ->
      lassoSample(loop, event.getX(index) + offsetX, event.getY(index) + offsetY, isFinal = true)
      finishLasso(loop)
      return
    }
    val stroke = live ?: return
    if (!stroke.snapped) {
      for (h in 0 until event.historySize) {
        sample(stroke, event.getHistoricalX(index, h) + offsetX, event.getHistoricalY(index, h) + offsetY,
          event.getHistoricalPressure(index, h).toDouble(), event.getHistoricalEventTime(h))
      }
      // The lift-off point ends the line, even when no move reported it.
      val end = toDoc(stroke, event.getX(index) + offsetX, event.getY(index) + offsetY)
      val pts = stroke.points
      val n = pts.size
      if (n >= 3 && hypot(end[0] - pts[n - 3], end[1] - pts[n - 2]) > 0.5) {
        pts.add(end[0], end[1], pts[n - 1])
      }
    }
    finish(stroke)
  }

  /** The touch was cancelled (a palm, a second finger): its ink is void. */
  fun cancelStroke() {
    lassoLoop?.let { loop ->
      cancelLassoFrame()
      lassoLoop = null
      clearShownLasso(loop.id)
      return
    }
    val stroke = live ?: return
    live = null
    predictor = null
    Choreographer.getInstance().removeFrameCallback(shapeWatch)
    liveInk = null
    show(RectF(stroke.allBounds))
  }

  private fun record(event: MotionEvent, index: Int) {
    val predictor = predictor ?: return
    // The predictor wants the pen alone, as a view's own events.
    val single = singlePointer(event, index) ?: return
    predictor.record(single)
    single.recycle()
  }

  /**
   * The samples the predictor has not had, each later than the one before. It divides
   * by the average time between samples with no upper limit: a pen whose first samples
   * share a millisecond made it build two billion points, and the app froze until it
   * was killed (lecture test, 30 December 2026).
   */
  private fun singlePointer(event: MotionEvent, index: Int): MotionEvent? {
    val samples = laterSamples(predictorTime, LongArray(event.historySize + 1) { h ->
      if (h < event.historySize) event.getHistoricalEventTime(h) else event.eventTime
    })
    if (samples.isEmpty()) {
      return null
    }
    val properties = MotionEvent.PointerProperties()
    event.getPointerProperties(index, properties)
    properties.id = 0
    val action = when (event.actionMasked) {
      MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> MotionEvent.ACTION_DOWN
      MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> MotionEvent.ACTION_UP
      MotionEvent.ACTION_CANCEL -> MotionEvent.ACTION_CANCEL
      else -> MotionEvent.ACTION_MOVE
    }
    fun timeAt(h: Int): Long = if (h < event.historySize) event.getHistoricalEventTime(h) else event.eventTime
    fun coordsAt(h: Int): Array<MotionEvent.PointerCoords> {
      val c = MotionEvent.PointerCoords()
      if (h < event.historySize) event.getHistoricalPointerCoords(index, h, c) else event.getPointerCoords(index, c)
      c.x += offsetX
      c.y += offsetY
      return arrayOf(c)
    }
    val first = samples[0]
    val out = MotionEvent.obtain(
      event.downTime, timeAt(first), action, 1,
      arrayOf(properties), coordsAt(first), event.metaState, event.buttonState, 1f, 1f,
      event.deviceId, 0, event.source, event.flags,
    )
    for (i in 1 until samples.size) {
      out.addBatch(timeAt(samples[i]), coordsAt(samples[i]), event.metaState)
    }
    predictorTime = timeAt(samples.last())
    return out
  }

  private fun toDoc(stroke: Live, px: Float, py: Float): DoubleArray = toDoc(stroke.transform, px, py)

  private fun toDoc(t: DoubleArray, px: Float, py: Float): DoubleArray {
    val x = px / density
    val y = py / density
    return doubleArrayOf((x - t[0]) / t[2], (y - t[1]) / t[2])
  }

  private fun addSample(stroke: Live, px: Float, py: Float, pressure: Double) {
    val d = toDoc(stroke, px, py)
    stroke.points.add(d[0], d[1], pressure)
  }

  /** One sample of a move, as DrawingCanvas's onUpdate takes it (pressure from speed for a finger). */
  private fun sample(stroke: Live, px: Float, py: Float, rawPressure: Double, time: Long) {
    val sx = px / density
    val sy = py / density
    if (hypot(sx - stroke.stillX / density, sy - stroke.stillY / density) > SHAPE_STILL_DP) {
      stroke.stillX = px
      stroke.stillY = py
      stroke.stillT = time
    }
    val pressure: Double
    if (stroke.isPen) {
      pressure = rawPressure
    } else {
      // A finger has no pressure: faster movement draws thinner, like ink.
      val dt = time - stroke.lastT
      if (dt >= SPEED_WINDOW_MS) {
        val speed = hypot(sx - stroke.lastX / density, sy - stroke.lastY / density) / dt
        val target = min(0.9, max(0.2, 0.85 - speed * 0.22))
        pressure = stroke.lastP + (target - stroke.lastP) * 0.3
        stroke.lastX = px
        stroke.lastY = py
        stroke.lastT = time
        stroke.lastP = pressure
      } else {
        pressure = stroke.lastP
      }
    }
    addSample(stroke, px, py, pressure)
  }

  /** Builds the outline of what is new and shows it. */
  private fun render(stroke: Live) {
    val matrix = stroke.style.matrix
    if (stroke.snapped) {
      // Drawn once, when it snaps: the hand-drawn line goes, the shape comes.
      val line = shapeLine(stroke.points)
      val width = shapeWidth(stroke.config.size, stroke.config.spec.thinning, stroke.points).toFloat()
      liveInk = LiveInk(stroke.style, emptyList(), emptyList(), null, line, width)
      val bounds = RectF().also { line.computeBounds(it, true) }
      bounds.inset(-width, -width)
      matrix.mapRect(bounds)
      bounds.inset(-DIRTY_PAD, -DIRTY_PAD)
      stroke.allBounds.union(bounds)
      show(RectF(stroke.allBounds))
      return
    }
    val trace = stroke.trace
    trace.append(stroke.points)
    var piece = nextFrozenPiece(stroke.frozenTo, trace.done)
    while (piece != null) {
      val path = Path()
      val pieceOutline = trace.outline(null, piece[0], piece[1], piece[0] == 0, false)
      addOutline(path, pieceOutline)
      stroke.pieces.add(path)
      stroke.pieceBounds.add(outlineBounds(pieceOutline).also {
        matrix.mapRect(it)
        it.inset(-DIRTY_PAD, -DIRTY_PAD)
      })
      stroke.frozenTo = piece[1]
      piece = nextFrozenPiece(stroke.frozenTo, trace.done)
    }
    val tail = trace.tail(stroke.points)
    if (tail.n == 0) {
      return
    }
    val from = liveTailStart(stroke.frozenTo)
    val outline = trace.outline(tail, from, tail.n - 1, from == 0, true)
    val tailPath = Path()
    addOutline(tailPath, outline)
    val bounds = outlineBounds(outline)
    // Where the pen is about to be: a short line on from the nib, redrawn with
    // each sample. It only bridges the time to the next sample.
    var prediction: Path? = null
    var predictionWidth = 0f
    val predicted = predictor?.predict()
    if (predicted != null) {
      val last = tail.n - 1 - trace.done
      val radius = if (last >= 0 && last < tail.radius.size) tail.radius[last] else trace.size / 2
      val startX = stroke.points[stroke.points.size - 3]
      val startY = stroke.points[stroke.points.size - 2]
      val line = Path().apply { moveTo(startX.toFloat(), startY.toFloat()) }
      var reach = 0.0
      var px = startX
      var py = startY
      val limit = MAX_PREDICTION_DP / stroke.transform[2]
      for (h in 0..predicted.historySize) {
        val x = if (h < predicted.historySize) predicted.getHistoricalX(0, h) else predicted.getX(0)
        val y = if (h < predicted.historySize) predicted.getHistoricalY(0, h) else predicted.getY(0)
        val d = toDoc(stroke, x, y)
        val step = hypot(d[0] - px, d[1] - py)
        if (reach + step > limit) {
          break
        }
        reach += step
        line.lineTo(d[0].toFloat(), d[1].toFloat())
        bounds.union(d[0].toFloat() - radius.toFloat(), d[1].toFloat() - radius.toFloat(), d[0].toFloat() + radius.toFloat(), d[1].toFloat() + radius.toFloat())
        px = d[0]
        py = d[1]
      }
      predicted.recycle()
      if (reach > 0) {
        prediction = line
        predictionWidth = (radius * 2).toFloat()
      }
    }
    matrix.mapRect(bounds)
    bounds.inset(-DIRTY_PAD, -DIRTY_PAD)
    val dirty = RectF(bounds)
    dirty.union(stroke.tailBounds)
    stroke.tailBounds = bounds
    stroke.allBounds.union(bounds)
    liveInk = LiveInk(stroke.style, ArrayList(stroke.pieces), ArrayList(stroke.pieceBounds), tailPath, prediction, predictionWidth)
    show(dirty)
  }

  private fun outlineBounds(outline: DoubleList): RectF {
    var minX = Double.POSITIVE_INFINITY
    var minY = Double.POSITIVE_INFINITY
    var maxX = Double.NEGATIVE_INFINITY
    var maxY = Double.NEGATIVE_INFINITY
    var i = 0
    while (i + 1 < outline.size) {
      minX = min(minX, outline[i])
      maxX = max(maxX, outline[i])
      minY = min(minY, outline[i + 1])
      maxY = max(maxY, outline[i + 1])
      i += 2
    }
    return if (minX <= maxX) RectF(minX.toFloat(), minY.toFloat(), maxX.toFloat(), maxY.toFloat()) else RectF()
  }

  /** Watches for the pen coming to rest, to straighten the stroke into a shape. */
  private val shapeWatch = object : Choreographer.FrameCallback {
    override fun doFrame(frameTimeNanos: Long) {
      val stroke = live ?: return
      if (stroke.snapped || !stroke.config.snapShapes) {
        return
      }
      if (SystemClock.uptimeMillis() - stroke.stillT >= SHAPE_HOLD_MS) {
        val shape = recognizeShape(stroke.points)
        if (shape != null) {
          stroke.snapped = true
          stroke.points.clear()
          for (i in 0 until shape.size) {
            stroke.points.add(shape[i])
          }
          performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
          render(stroke)
          return
        }
        // Not a shape: try again only after the pen moves and rests anew.
        stroke.stillT = Long.MAX_VALUE / 2
      }
      Choreographer.getInstance().postFrameCallback(this)
    }
  }

  private fun finish(stroke: Live) {
    live = null
    predictor = null
    Choreographer.getInstance().removeFrameCallback(shapeWatch)
    val points = stroke.points.toArray()
    val all = DoubleList(points.size).also { list -> points.forEach { list.add(it) } }
    // Shown as it will be committed (no prediction), until the canvas has it.
    val bounds = RectF()
    val entry = if (stroke.snapped) {
      val line = shapeLine(all)
      val width = shapeWidth(stroke.config.size, stroke.config.spec.thinning, all).toFloat()
      line.computeBounds(bounds, true)
      bounds.inset(-width, -width)
      Held(stroke.id, stroke.style, null, line, width, bounds)
    } else {
      val path = Path()
      addOutline(path, strokeOutline(all, stroke.config.size, stroke.config.spec, false))
      path.computeBounds(bounds, true)
      Held(stroke.id, stroke.style, path, null, 0f, bounds)
    }
    stroke.style.matrix.mapRect(bounds)
    bounds.inset(-DIRTY_PAD, -DIRTY_PAD)
    held.add(entry)
    liveInk = null
    // Over all the live stroke covered: the prediction ahead of the nib goes.
    show(RectF(stroke.allBounds).apply { union(bounds) })
    val payload = strokePayload(stroke, points)
    unacked[stroke.id] = payload
    onInkStroke(payload)
    // Should the canvas never report it drawn (it went away), it goes anyway.
    postDelayed({ release(listOf(stroke.id)) }, HELD_TIMEOUT_MS)
  }

  /**
   * The canvas draws these strokes now: they stop being drawn here once its
   * frame is surely on screen. The canvas reports a frame when it has drawn it,
   * and its surface shows it a frame or two later; letting go one frame after
   * the report left the stroke blank for a frame at about every third lift.
   */
  fun release(ids: List<Int>) {
    ids.forEach { unacked.remove(it) }
    afterFrames(RELEASE_FRAMES) {
      val gone = held.filter { it.id in ids }
      if (gone.isEmpty()) {
        return@afterFrames
      }
      val letGo = {
        held.removeAll(gone.toSet())
        val dirty = RectF()
        gone.forEach { dirty.union(it.bounds) }
        show(dirty)
      }
      // A highlighter under the pen covers the canvas with the copy taken when
      // it began, which lacks these strokes: copy the canvas again, now that it
      // shows them, and let go of them once the new copy is in.
      val stroke = live
      val old = stroke?.style?.backdrop
      val copying = if (stroke != null && old != null) {
        copyBackdrop(old.source, onFailed = letGo) { fresh ->
          if (live === stroke) {
            old.bitmap = fresh.bitmap
          }
          letGo()
          if (live === stroke) {
            show(RectF(stroke.allBounds))
          }
        }
      } else {
        null
      }
      if (copying == null) {
        letGo()
      }
    }
  }

  private fun afterFrames(frames: Int, action: () -> Unit) {
    Choreographer.getInstance().postFrameCallback {
      if (frames <= 1) action() else afterFrames(frames - 1, action)
    }
  }

  /** What JS gets for a stroke: its look, its samples, and the pan and zoom it was mapped with. */
  private fun strokePayload(stroke: Live, points: DoubleArray): Map<String, Any> = mapOf(
    "id" to stroke.id,
    "rev" to stroke.config.rev,
    "began" to stroke.began.toDouble(),
    "tool" to stroke.config.tool,
    "color" to stroke.config.color,
    "size" to stroke.config.size,
    "shape" to stroke.snapped,
    "points" to points.toList(),
    "transform" to stroke.transform.toList(),
  )

  /** Lifted strokes JS has not taken over yet (it lets go of them with [release]). */
  private val unacked = java.util.concurrent.ConcurrentHashMap<Int, Map<String, Any>>()

  /**
   * The strokes the canvas does not have yet: lifted ones whose event may still
   * be on its way, and the one under the pen. The canvas takes them when it
   * goes away (a theme switch remounts it), as it does with its own.
   */
  fun unfinishedStrokes(): List<Map<String, Any>> {
    val out = ArrayList<Map<String, Any>>(unacked.values.sortedBy { it["id"] as Int })
    live?.let { stroke ->
      if (stroke.points.size >= 3) {
        out.add(strokePayload(stroke, stroke.points.toArray()))
      }
    }
    return out
  }

  // ----------------------------------------------------------------- lasso

  /**
   * The lasso loop under the pen or finger, drawn here like ink: the canvas
   * (React Native, the gesture library, Skia) takes no part until it closes.
   */
  private class LassoLoop(val id: Int, val transform: DoubleArray, val rev: Double, val began: Long) {
    /** [x, y, ...] in document units, for the selection. */
    val points = DoubleList(256)
    /** Match the editor's even-odd hit test, including self-intersections. */
    val path = Path().apply { fillType = Path.FillType.EVEN_ODD }
    val bounds = RectF()
    /** Samples added since the last published frame. */
    val pendingBounds = RectF()
    var pending = false
    var startX = 0f
    var startY = 0f
    var shownX = 0f
    var shownY = 0f
    var lastX = 0f
    var lastY = 0f
  }

  private var lassoLoop: LassoLoop? = null
  private var lassoFramePosted = false
  private val lassoFrame = Choreographer.FrameCallback {
    lassoFramePosted = false
    lassoLoop?.takeIf { it.pending }?.let { renderLasso(it) }
  }

  private fun cancelLassoFrame() {
    if (lassoFramePosted) {
      Choreographer.getInstance().removeFrameCallback(lassoFrame)
      lassoFramePosted = false
    }
  }
  /** What is on screen of a loop, being drawn or waiting for the canvas to show the selection. Never changed. */
  @Volatile private var lassoShown: Path? = null
  private var lassoShownId = 0
  private var lassoShownBounds = RectF()

  private val lassoFill = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.FILL
    color = Color.argb(20, 30, 136, 229)
  }
  private val lassoLine = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    color = Color.rgb(30, 136, 229)
    strokeWidth = LASSO_LINE_DP * density
    pathEffect = DashPathEffect(floatArrayOf(LASSO_DASH_DP * density, LASSO_DASH_DP * density), 0f)
  }

  private fun beginLasso(from: android.view.View, event: MotionEvent, index: Int, isPen: Boolean) {
    hoverEnd()
    toLocal(from, 0f, 0f)
    val loop = LassoLoop(nextId++, transform, config.rev, event.eventTime)
    lassoLoop = loop
    val x = event.getX(index) + offsetX
    val y = event.getY(index) + offsetY
    val d = toDoc(loop.transform, x, y)
    loop.points.add(d[0], d[1])
    loop.path.moveTo(x, y)
    loop.bounds.set(x, y, x, y)
    loop.startX = x
    loop.startY = y
    loop.shownX = x
    loop.shownY = y
    loop.pendingBounds.set(x, y, x, y)
    loop.pending = true
    loop.lastX = x
    loop.lastY = y
    renderLasso(loop)
    onInkBegin(mapOf("stylus" to isPen))
  }

  /** A point of the loop, kept once it is a few dp from the last one. */
  private fun lassoSample(loop: LassoLoop, x: Float, y: Float, isFinal: Boolean = false) {
    val distance = hypot(x - loop.lastX, y - loop.lastY)
    if (distance < (if (isFinal) 0.01f else LASSO_STEP_DP * density)) {
      return
    }
    loop.lastX = x
    loop.lastY = y
    val d = toDoc(loop.transform, x, y)
    loop.points.add(d[0], d[1])
    loop.path.lineTo(x, y)
    loop.bounds.union(x, y)
    if (loop.pending) {
      loop.pendingBounds.union(x, y)
    } else {
      loop.pendingBounds.set(x, y, x, y)
      loop.pending = true
    }
  }

  private fun renderLasso(loop: LassoLoop) {
    val shown = Path(loop.path).apply { close() }
    val pad = LASSO_LINE_DP * density + DIRTY_PAD
    val bounds = RectF(loop.bounds).apply { inset(-pad, -pad) }
    // Only the new segments and the old/new closing edges can change the
    // fill. Include the start and the previous endpoint to cover both edges.
    val dirty = RectF(loop.pendingBounds).apply {
      union(loop.startX, loop.startY)
      union(loop.shownX, loop.shownY)
      inset(-pad, -pad)
    }
    loop.shownX = loop.lastX
    loop.shownY = loop.lastY
    loop.pending = false
    if (lassoShownId != loop.id) {
      dirty.union(lassoShownBounds)
    }
    lassoShown = shown
    lassoShownId = loop.id
    lassoShownBounds = bounds
    show(dirty)
  }

  /** The loop closed: JS selects what it encloses, and calls [clearLasso] when the selection is on screen. */
  private fun finishLasso(loop: LassoLoop) {
    cancelLassoFrame()
    lassoLoop = null
    if (loop.pending) renderLasso(loop)
    onLasso(mapOf("id" to loop.id, "rev" to loop.rev, "began" to loop.began.toDouble(), "points" to loop.points.toArray().toList(), "transform" to loop.transform.toList()))
    // Should the canvas never answer (it went away), the loop goes anyway.
    val id = loop.id
    postDelayed({ clearShownLasso(id) }, LASSO_TIMEOUT_MS)
  }

  /** The canvas shows the selection of loop [id]: the loop goes once that frame is surely on screen. */
  fun clearLasso(id: Int) {
    afterFrames(RELEASE_FRAMES) { clearShownLasso(id) }
  }

  private fun clearShownLasso(id: Int) {
    if (lassoShownId != id || lassoShown == null || lassoLoop?.id == id) {
      return
    }
    lassoShown = null
    show(RectF(lassoShownBounds))
  }

  // ----------------------------------------------------------------- hover

  private var hoverDirty: RectF? = null

  fun hoverEnabled(): Boolean = config.enabled && !config.lasso && renderer != null && live == null && lassoLoop == null

  /** The pen hovers at (x, y) of [from]'s coordinates: a faint dot where the nib will land. */
  fun hover(from: android.view.View, x: Float, y: Float) {
    if (!hoverEnabled()) {
      return
    }
    val local = toLocal(from, x, y)
    val cfg = config
    val r = (max(1.5, cfg.size / 2 * transform[2]) * density).toFloat()
    val dirty = RectF(local[0] - r - DIRTY_PAD, local[1] - r - DIRTY_PAD, local[0] + r + DIRTY_PAD, local[1] + r + DIRTY_PAD)
    hoverDirty?.let { dirty.union(it) }
    hoverDirty = RectF(local[0] - r - DIRTY_PAD, local[1] - r - DIRTY_PAD, local[0] + r + DIRTY_PAD, local[1] + r + DIRTY_PAD)
    hoverDot = floatArrayOf(local[0], local[1], r)
    show(dirty)
  }

  fun hoverEnd(redraw: Boolean = true) {
    val dirty = hoverDirty ?: return
    hoverDirty = null
    hoverDot = null
    if (redraw) {
      show(dirty)
    }
  }

  companion object {
    /** The view on screen, if any (one drawing editor at a time). */
    var current: WeakReference<InkLiveView>? = null

    /** Views attached to a window, oldest first (main thread only). */
    private val attached = ArrayList<WeakReference<InkLiveView>>()

    fun supported(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

    private const val SPEED_WINDOW_MS = 8
    private const val SHAPE_HOLD_MS = 700L
    private const val SHAPE_STILL_DP = 6.0
    /** Short: what the prediction drew past the last sample goes when the pen lifts. */
    private const val MAX_PREDICTION_DP = 12.0
    private const val RELEASE_FRAMES = 4
    private const val DIRTY_PAD = 3f
    private const val HELD_TIMEOUT_MS = 10_000L
    /** The lasso as the canvas drew it: a 1.5 dp line dashed every 6 dp, a point kept every 3 dp. */
    private const val LASSO_LINE_DP = 1.5f
    private const val LASSO_DASH_DP = 6f
    private const val LASSO_STEP_DP = 3f
    private const val LASSO_TIMEOUT_MS = 3_000L

    /** SMART_INVERT_MATRIX of ink.ts; Android takes the offsets in 0..255. */
    private val INVERT_FILTER = ColorMatrixColorFilter(ColorMatrix(floatArrayOf(
      0.574f, -1.43f, -0.144f, 0f, 255f,
      -0.426f, -0.43f, -0.144f, 0f, 255f,
      -0.426f, -1.43f, 0.856f, 0f, 255f,
      0f, 0f, 0f, 1f, 0f,
    )))

    /**
     * Pencil graphite: the tile of grain.ts (grainAlpha), in document units, so
     * it stays put under the moving pen and matches the canvas's pencil exactly
     * when the pen lifts. (An approximation of the canvas's noise made the
     * grain jump at every lift.)
     */
    private val grainShader: Shader by lazy {
      val alpha = grainAlpha()
      val pixels = IntArray(alpha.size) { Color.argb(alpha[it].toInt() and 0xFF, 255, 255, 255) }
      // Mipmapped like the canvas's, so the fine grain does not shimmer or alias
      // differently in the two layers when zoomed out.
      val bitmap = Bitmap.createBitmap(pixels, GRAIN_SIZE, GRAIN_SIZE, Bitmap.Config.ARGB_8888).extractAlpha().apply { setHasMipMap(true) }
      BitmapShader(bitmap, Shader.TileMode.REPEAT, Shader.TileMode.REPEAT).apply {
        setLocalMatrix(Matrix().apply { setScale(1f / GRAIN_PER_UNIT, 1f / GRAIN_PER_UNIT) })
      }
    }

    private fun parseColor(value: String): Int = try {
      Color.parseColor(value)
    } catch (_: IllegalArgumentException) {
      Color.BLACK
    }
  }
}
