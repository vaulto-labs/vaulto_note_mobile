package expo.modules.inkinput

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PdfPageSizeTest {
  @Test fun normalPageKeepsTargetWidth() {
    assertEquals(Pair(1400, 1981), PdfPageSize.fit(595, 842, 1400))
    assertEquals(Pair(1400, 788), PdfPageSize.fit(16, 9, 1400))
  }

  @Test fun extremePagesStayWithinBitmapBudget() {
    for ((width, height) in listOf(Pair(1, 1000), Pair(1000, 1), Pair(1, Int.MAX_VALUE), Pair(1000, 3000))) {
      val (w, h) = PdfPageSize.fit(width, height, 1400)
      assertTrue(w in 1..4096 && h in 1..4096)
      assertTrue(w * h <= 4_000_000)
    }
  }

  @Test(expected = IllegalArgumentException::class)
  fun rejectsInvalidPageSize() {
    PdfPageSize.fit(0, 100, 1400)
  }
}
