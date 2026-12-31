package expo.modules.inkinput

import org.junit.Assert.assertArrayEquals
import org.junit.Test

class SampleTimesTest {
  @Test
  fun samplesOfOneMillisecondAreTakenOnce() {
    assertArrayEquals(intArrayOf(0, 3), laterSamples(Long.MIN_VALUE, longArrayOf(10, 10, 10, 12)))
    assertArrayEquals(intArrayOf(), laterSamples(12, longArrayOf(12, 12)))
  }

  @Test
  fun aSampleFromThePastIsLeftOut() {
    assertArrayEquals(intArrayOf(1, 3), laterSamples(12, longArrayOf(11, 14, 13, 18)))
  }
}
