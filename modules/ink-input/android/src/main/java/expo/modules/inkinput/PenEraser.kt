package expo.modules.inkinput

import android.view.MotionEvent

/**
 * When a pen erases instead of drawing, whatever tool is picked: its eraser end
 * touches, or a side button is held. InkInputView asks for every sample, so a
 * button pressed in the middle of a stroke turns the rest of it into the eraser,
 * and letting go draws again; the picked tool never changes.
 */
internal object PenEraser {
  /**
   * The pen's barrel buttons. Some pens (and Android's stylus-as-mouse mapping)
   * report the side button as a mouse's secondary button instead.
   */
  const val BUTTONS = MotionEvent.BUTTON_STYLUS_PRIMARY or MotionEvent.BUTTON_STYLUS_SECONDARY or MotionEvent.BUTTON_SECONDARY

  /**
   * Ink this young (ms) when the button shows up is dropped, not kept: the button
   * was held as the pen landed and the device reported it a few samples late.
   */
  const val LATE_PRESS_MS = 150L

  fun erases(toolType: Int, buttonState: Int): Boolean =
    toolType == MotionEvent.TOOL_TYPE_ERASER || buttonState and BUTTONS != 0

  enum class Switch {
    /** The pen still does what it did. */
    NONE,

    /** The stroke so far ends as it is; the pen goes on doing the other thing. */
    KEEP,

    /** The stroke so far is void (a late-reported button); the pen goes on erasing. */
    DROP,
  }

  /** What a sample at [time] does to a stroke that began at [downTime] and [erasing]. */
  fun switchAt(erasing: Boolean, toolType: Int, buttonState: Int, downTime: Long, time: Long): Switch = when {
    erases(toolType, buttonState) == erasing -> Switch.NONE
    // What the eraser took is gone already; only ink can be taken back.
    !erasing && time - downTime < LATE_PRESS_MS -> Switch.DROP
    else -> Switch.KEEP
  }
}
