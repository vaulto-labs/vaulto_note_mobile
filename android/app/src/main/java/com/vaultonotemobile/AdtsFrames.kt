package com.vaultonotemobile

import java.io.DataInputStream
import java.io.EOFException
import java.io.InputStream
import kotlin.math.ceil

/** The recorder writes one AAC-LC access unit per ADTS frame, at 44.1 kHz mono. */
internal object AdtsFrames {
    const val SAMPLE_RATE = 44100
    const val SAMPLES_PER_FRAME = 1024

    fun presentationTimeUs(frame: Long): Long = frame * SAMPLES_PER_FRAME * 1_000_000L / SAMPLE_RATE

    fun framesPerPart(segmentMs: Double): Long {
        require(segmentMs.isFinite() && segmentMs > 0) { "Invalid segment duration" }
        return ceil(segmentMs * SAMPLE_RATE / (SAMPLES_PER_FRAME * 1000)).toLong().coerceAtLeast(1)
    }

    /**
     * The recording is flushed to storage every second. A power cut can leave the
     * file at its full length with zeros (or old blocks) in the part not flushed
     * yet: damage this close to the end drops that tail, not the whole recording.
     */
    const val MAX_UNSYNCED_TAIL_BYTES = 64 * 1024

    /** Whether everything from here to the end is an unflushed tail. */
    private fun isUnsyncedTail(input: InputStream): Boolean {
        val buffer = ByteArray(8192)
        var rest = 0L
        var zeros = true
        while (true) {
            val size = input.read(buffer)
            if (size < 0) return true
            rest += size
            if (zeros) for (i in 0 until size) if (buffer[i] != 0.toByte()) { zeros = false; break }
            if (!zeros && rest > MAX_UNSYNCED_TAIL_BYTES) return false
        }
    }

    /** The byte array is reused and is valid only during the callback. The caller owns input. */
    fun read(source: InputStream, onFrame: (ByteArray, Int, Long) -> Unit) {
        val input = DataInputStream(source.buffered())
        val header = ByteArray(7)
        val payload = ByteArray(8191)
        val crc = ByteArray(2)
        var frames = 0L
        fun byte(index: Int) = header[index].toInt() and 0xff
        while (true) {
            val first = input.read()
            if (first < 0) break
            header[0] = first.toByte()
            try {
                input.readFully(header, 1, 6)
            } catch (_: EOFException) {
                break
            }
            val profile = (byte(2) shr 6) and 3
            val frequencyIndex = (byte(2) shr 2) and 15
            val channels = ((byte(2) and 1) shl 2) or (byte(3) shr 6)
            val headerSize = if ((byte(1) and 1) == 1) 7 else 9
            val frameSize = ((byte(3) and 3) shl 11) or (byte(4) shl 3) or (byte(5) shr 5)
            val problem = when {
                byte(0) != 0xff || (byte(1) and 0xf6) != 0xf0 -> "Invalid ADTS sync or layer"
                profile != 1 || frequencyIndex != 4 || channels != 1 || (byte(6) and 3) != 0 ->
                    "Expected single-block AAC-LC 44.1 kHz mono"
                frameSize <= headerSize -> "Invalid ADTS frame length"
                else -> null
            }
            if (problem != null) {
                require(frames > 0 && isUnsyncedTail(input)) { problem }
                break
            }
            try {
                if (headerSize == 9) input.readFully(crc)
                input.readFully(payload, 0, frameSize - headerSize)
            } catch (_: EOFException) {
                break
            }
            onFrame(payload, frameSize - headerSize, frames++)
        }
        require(frames > 0) { "No complete AAC frames" }
    }
}
