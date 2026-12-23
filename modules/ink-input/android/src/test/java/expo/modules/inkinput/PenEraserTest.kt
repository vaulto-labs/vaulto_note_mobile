package expo.modules.inkinput

import android.view.MotionEvent
import expo.modules.inkinput.PenEraser.Switch
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PenEraserTest {
  private val pen = MotionEvent.TOOL_TYPE_STYLUS
  private val eraserEnd = MotionEvent.TOOL_TYPE_ERASER

  @Test
  fun sideButtonsAndEraserEndErase() {
    assertFalse(PenEraser.erases(pen, 0))
    assertTrue(PenEraser.erases(pen, MotionEvent.BUTTON_STYLUS_PRIMARY))
    assertTrue(PenEraser.erases(pen, MotionEvent.BUTTON_STYLUS_SECONDARY))
    assertTrue(PenEraser.erases(pen, MotionEvent.BUTTON_SECONDARY))
    assertTrue(PenEraser.erases(eraserEnd, 0))
    assertFalse(PenEraser.erases(pen, MotionEvent.BUTTON_PRIMARY))
  }

  @Test
  fun buttonMidStrokeSwitchesTheRest() {
    val down = 1_000L
    assertEquals(Switch.NONE, PenEraser.switchAt(false, pen, 0, down, down + 500))
    // Reported a few samples after landing: the dot of ink is void.
    assertEquals(Switch.DROP, PenEraser.switchAt(false, pen, MotionEvent.BUTTON_STYLUS_PRIMARY, down, down + 40))
    assertEquals(Switch.KEEP, PenEraser.switchAt(false, pen, MotionEvent.BUTTON_STYLUS_PRIMARY, down, down + 400))
    // Letting go draws again; what was erased stays erased.
    assertEquals(Switch.KEEP, PenEraser.switchAt(true, pen, 0, down, down + 40))
    assertEquals(Switch.NONE, PenEraser.switchAt(true, pen, MotionEvent.BUTTON_STYLUS_PRIMARY, down, down + 400))
    assertEquals(Switch.NONE, PenEraser.switchAt(true, eraserEnd, 0, down, down + 400))
  }
}
