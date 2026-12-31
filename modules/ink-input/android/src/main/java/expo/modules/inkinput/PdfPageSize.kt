package expo.modules.inkinput

import kotlin.math.roundToInt
import kotlin.math.sqrt

/** Bound both dimensions and allocation size, including for very tall PDF pages. */
internal object PdfPageSize {
  private const val MAX_EDGE = 4096
  private const val MAX_PIXELS = 4_000_000

  fun fit(pageWidth: Int, pageHeight: Int, targetWidth: Int): Pair<Int, Int> {
    require(pageWidth > 0 && pageHeight > 0 && targetWidth > 0)
    val width = pageWidth.toDouble()
    val height = pageHeight.toDouble()
    val scale = minOf(
      targetWidth / width,
      MAX_EDGE / maxOf(width, height),
      sqrt(MAX_PIXELS / (width * height))
    )
    var outWidth = maxOf(1, (width * scale).roundToInt())
    var outHeight = maxOf(1, (height * scale).roundToInt())
    // Rounding both edges can take the product slightly over the limit.
    if (outWidth * outHeight > MAX_PIXELS) {
      if (outWidth >= outHeight) outWidth = maxOf(1, MAX_PIXELS / outHeight)
      else outHeight = maxOf(1, MAX_PIXELS / outWidth)
    }
    return Pair(outWidth, outHeight)
  }
}
