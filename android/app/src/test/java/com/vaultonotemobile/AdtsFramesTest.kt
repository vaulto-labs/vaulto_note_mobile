package com.vaultonotemobile

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class AdtsFramesTest {
    private fun frame(payload: ByteArray = byteArrayOf(1, 2, 3), crc: Boolean = false): ByteArray {
        val size = payload.size + if (crc) 9 else 7
        val header = byteArrayOf(
            0xff.toByte(), (if (crc) 0xf0 else 0xf1).toByte(), 0x50, (0x40 or ((size shr 11) and 3)).toByte(),
            (size shr 3).toByte(), ((size and 7) shl 5 or 0x1f).toByte(), 0xfc.toByte()
        )
        return header + (if (crc) byteArrayOf(0, 0) else byteArrayOf()) + payload
    }

    private fun read(bytes: ByteArray): List<Pair<Long, ByteArray>> {
        val frames = mutableListOf<Pair<Long, ByteArray>>()
        AdtsFrames.read(bytes.inputStream()) { data, size, index -> frames.add(index to data.copyOf(size)) }
        return frames
    }

    @Test fun readsCompleteFramesAndStripsCrc() {
        val frames = read(frame() + frame(byteArrayOf(4, 5), crc = true))
        assertEquals(listOf(0L, 1L), frames.map { it.first })
        assertArrayEquals(byteArrayOf(1, 2, 3), frames[0].second)
        assertArrayEquals(byteArrayOf(4, 5), frames[1].second)
    }

    @Test fun tornHeaderAndPayloadKeepOnlyCompleteFrames() {
        val complete = frame()
        val next = frame(byteArrayOf(4, 5, 6), crc = true)
        // Includes every cut in the header, CRC and payload.
        for (cut in 1 until next.size) {
            val frames = read(complete + next.copyOf(cut))
            assertEquals("cut at $cut", 1, frames.size)
            assertArrayEquals(byteArrayOf(1, 2, 3), frames[0].second)
        }
        assertThrows(IllegalArgumentException::class.java) { read(next.copyOf(5)) }
        assertThrows(IllegalArgumentException::class.java) { read(byteArrayOf()) }
    }

    @Test fun rejectsInvalidHeadersInsteadOfPublishingCorruptAudio() {
        val valid = frame()
        for ((index, value) in listOf(0 to 0, 1 to 0xf3, 2 to 0x10, 2 to 0x4c, 3 to 0x00, 6 to 0xfd)) {
            val invalid = valid.copyOf().also { it[index] = value.toByte() }
            assertThrows("byte $index", IllegalArgumentException::class.java) { read(invalid) }
            // Far from the end this is not a cut-off tail: the original is kept whole.
            val rest = ByteArray(AdtsFrames.MAX_UNSYNCED_TAIL_BYTES) { 1 }
            assertThrows("byte $index", IllegalArgumentException::class.java) { read(valid + invalid + rest) }
        }
        val emptyFrame = valid.copyOf().also { it[4] = 0; it[5] = 0xff.toByte() }
        assertThrows(IllegalArgumentException::class.java) { read(emptyFrame) }
    }

    @Test fun powerCutTailKeepsTheFlushedFrames() {
        val flushed = frame() + frame(byteArrayOf(4, 5))
        // Zeros of any length: the file was extended, its last blocks never written.
        for (size in listOf(7, 2936, 200_000)) assertEquals("zeros $size", 2, read(flushed + ByteArray(size)).size)
        assertEquals(2, read(flushed + ByteArray(4096) { 1 }).size)
        // A written block after an unwritten one is still part of the lost tail.
        assertEquals(2, read(flushed + ByteArray(4096) + frame()).size)
        assertThrows(IllegalArgumentException::class.java) { read(ByteArray(4096)) }
    }

    @Test fun partBoundariesAndTimestampsUseWholeAacFrames() {
        val count = AdtsFrames.framesPerPart(270_000.0)
        assertEquals(11628L, count)
        assertEquals(0L, AdtsFrames.presentationTimeUs(0))
        assertEquals(23219L, AdtsFrames.presentationTimeUs(1))
        assertEquals(true, AdtsFrames.presentationTimeUs(count) in 270_000_000L..270_023_220L)
        assertThrows(IllegalArgumentException::class.java) { AdtsFrames.framesPerPart(Double.NaN) }
        assertThrows(IllegalArgumentException::class.java) { AdtsFrames.framesPerPart(0.0) }
    }
}
