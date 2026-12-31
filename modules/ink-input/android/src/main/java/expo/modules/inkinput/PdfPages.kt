package expo.modules.inkinput

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.File
import java.io.FileOutputStream

/**
 * Renders the pages of a PDF to JPEG files in the cache, for placing them on a
 * drawing to write over. Uses the platform's PdfRenderer (no library).
 */
object PdfPages {
  /**
   * Up to `maxPages` pages, each `width` pixels wide, as
   * [{ uri, width, height }]; `total` pages in the file is reported too.
   */
  fun render(context: Context, source: String, width: Int, maxPages: Int, quality: Int): Map<String, Any> {
    val uri = Uri.parse(if (source.startsWith("/")) "file://$source" else source)
    val descriptor: ParcelFileDescriptor = context.contentResolver.openFileDescriptor(uri, "r")
      ?: throw IllegalArgumentException("Cannot open the PDF")
    val dir = File(context.cacheDir, "pdf-pages").apply { mkdirs() }
    descriptor.use { fd ->
      PdfRenderer(fd).use { renderer ->
        val pages = ArrayList<Map<String, Any>>()
        val files = ArrayList<File>()
        val count = minOf(renderer.pageCount, maxPages)
        try {
          for (index in 0 until count) {
            renderer.openPage(index).use { page ->
              val (pageWidth, pageHeight) = PdfPageSize.fit(page.width, page.height, width)
              val bitmap = Bitmap.createBitmap(pageWidth, pageHeight, Bitmap.Config.ARGB_8888)
              try {
                // Pages are transparent where nothing is printed: paper is white.
                bitmap.eraseColor(Color.WHITE)
                page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                val file = File.createTempFile("page-", ".jpg", dir)
                files.add(file)
                FileOutputStream(file).use { out ->
                  check(bitmap.compress(Bitmap.CompressFormat.JPEG, quality, out))
                }
                pages.add(mapOf("uri" to Uri.fromFile(file).toString(), "width" to pageWidth, "height" to pageHeight))
              } finally {
                bitmap.recycle()
              }
            }
          }
        } catch (error: Throwable) {
          files.forEach { it.delete() }
          throw error
        }
        return mapOf("pages" to pages, "total" to renderer.pageCount)
      }
    }
  }
}
