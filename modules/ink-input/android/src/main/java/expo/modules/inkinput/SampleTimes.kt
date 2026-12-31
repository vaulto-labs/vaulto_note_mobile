package expo.modules.inkinput

/** Indices of the samples later than [after] and than every one before them, in order. */
internal fun laterSamples(after: Long, times: LongArray): IntArray {
  var last = after
  val kept = ArrayList<Int>(times.size)
  times.forEachIndexed { index, time ->
    if (time > last) {
      kept.add(index)
      last = time
    }
  }
  return kept.toIntArray()
}
