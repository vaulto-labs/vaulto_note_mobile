package com.vaultonotemobile

import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.net.Uri
import android.system.Os
import android.system.OsConstants
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import java.io.File
import java.io.FileDescriptor
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * Joins the AAC segments of a long (meeting) recording into one .m4a by copying
 * the encoded samples - no re-encoding, so it is fast and lossless. The
 * segments come from the same recorder settings, so their formats match.
 */
class AudioConcatModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "AudioConcat"

    private data class SyncHandle(val fd: FileDescriptor, val task: ScheduledFuture<*>)
    // All handle operations run on one worker, in bridge call order. The worker
    // retires when idle and is shut down when the module is invalidated.
    private val syncWorker = ScheduledThreadPoolExecutor(1) { runnable ->
        Thread(runnable, "VaultoAdtsSync").apply { isDaemon = true }
    }.apply {
        removeOnCancelPolicy = true
        setContinueExistingPeriodicTasksAfterShutdownPolicy(false)
        setKeepAliveTime(5, TimeUnit.SECONDS)
        allowCoreThreadTimeOut(true)
    }
    private val syncHandles = mutableMapOf<String, SyncHandle>()
    private val syncLifecycle = Any()
    private var syncInvalidated = false

    private fun enqueueSync(action: () -> Unit) {
        synchronized(syncLifecycle) {
            if (!syncInvalidated) syncWorker.execute {
                try { action() } catch (error: Exception) { Log.w("AudioConcat", "ADTS sync failed", error) }
            }
        }
    }

    @ReactMethod
    fun beginAdtsSync(uri: String) {
        enqueueSync {
            val file = recorderAdtsFile(uri)
            val key = file.absolutePath
            if (!syncHandles.containsKey(key)) {
                // No O_CREAT or O_TRUNC: only an already-open recorder file.
                val fd = Os.open(key, OsConstants.O_WRONLY or OsConstants.O_NOFOLLOW or OsConstants.O_CLOEXEC, 0)
                try {
                    Os.fdatasync(fd)
                    syncDirectory(file.parentFile!!)
                    val task = syncWorker.scheduleWithFixedDelay({
                        try { Os.fdatasync(fd) } catch (error: Exception) {
                            Log.w("AudioConcat", "ADTS periodic sync failed", error)
                        }
                    }, 1, 1, TimeUnit.SECONDS)
                    syncHandles[key] = SyncHandle(fd, task)
                } catch (error: Exception) {
                    Os.close(fd)
                    throw error
                }
            }
        }
    }

    @ReactMethod
    fun endAdtsSync(uri: String) {
        enqueueSync {
            // Do not require the file still to exist: stop/cancel may have removed it.
            val parsed = Uri.parse(uri)
            val path = parsed.path?.let { File(it).canonicalPath } ?: return@enqueueSync
            syncHandles.remove(path)?.let { closeSyncHandle(it) }
        }
    }

    private fun closeSyncHandle(handle: SyncHandle) {
        handle.task.cancel(false)
        try { Os.fdatasync(handle.fd) } catch (error: Exception) {
            Log.w("AudioConcat", "ADTS final sync failed", error)
        } finally {
            try { Os.close(handle.fd) } catch (error: Exception) {
                Log.w("AudioConcat", "ADTS close failed", error)
            }
        }
    }

    private fun syncDirectory(directory: File) {
        try {
            val fd = Os.open(directory.absolutePath, OsConstants.O_RDONLY or OsConstants.O_CLOEXEC, 0)
            try { Os.fsync(fd) } finally { Os.close(fd) }
        } catch (error: Exception) {
            Log.w("AudioConcat", "Directory sync failed", error)
        }
    }

    override fun invalidate() {
        synchronized(syncLifecycle) {
            if (!syncInvalidated) {
                syncInvalidated = true
                syncWorker.execute {
                    syncHandles.values.forEach { closeSyncHandle(it) }
                    syncHandles.clear()
                }
                syncWorker.shutdown()
            }
        }
        super.invalidate()
    }

    @ReactMethod
    fun concatM4a(inputUris: ReadableArray, promise: Promise) {
        Thread {
            try {
                val paths = (0 until inputUris.size()).map { toPath(inputUris.getString(it) ?: "") }
                require(paths.isNotEmpty()) { "No input files" }
                promise.resolve("file://" + concat(paths).absolutePath)
            } catch (error: Exception) {
                promise.reject("AUDIO_CONCAT_FAILED", error)
            }
        }.start()
    }

    /** Wrap a recorder's ADTS frames in MP4, including after a process kill. */
    @ReactMethod
    fun remuxAdts(uri: String, promise: Promise) {
        Thread {
            try {
                val source = recorderAdtsFile(uri)
                val output = File(source.parentFile, source.nameWithoutExtension + ".m4a")
                // Keep incomplete files out of the recorder's audio-file scan.
                val temporary = File.createTempFile(".remux_", ".tmp", source.parentFile)
                try {
                    writeAdts(source, temporary)
                    RandomAccessFile(temporary, "rw").use { it.fd.sync() }
                    // Both paths are in the same directory. rename replaces atomically.
                    Os.rename(temporary.absolutePath, output.absolutePath)
                    syncDirectory(output.parentFile!!)
                } finally {
                    temporary.delete()
                }
                promise.resolve(Uri.fromFile(output).toString())
            } catch (error: Exception) {
                promise.reject("AUDIO_REMUX_FAILED", error)
            }
        }.start()
    }

    /** Produce independently playable files for transcription without restarting capture. */
    @ReactMethod
    fun splitAdts(uri: String, segmentMs: Double, promise: Promise) {
        Thread {
            val outputs = mutableListOf<File>()
            var writer: AdtsMuxer? = null
            try {
                val source = recorderAdtsFile(uri)
                val framesPerPart = AdtsFrames.framesPerPart(segmentMs)
                var partFrames = 0L
                source.inputStream().use { input ->
                    AdtsFrames.read(input) { bytes, size, _ ->
                        if (writer == null || partFrames >= framesPerPart) {
                            writer?.finish()
                            writer = null
                            val output = File.createTempFile("meeting_split_", ".m4a", reactContext.cacheDir)
                            outputs.add(output)
                            writer = AdtsMuxer(output)
                            partFrames = 0
                        }
                        writer!!.write(bytes, size, partFrames++)
                    }
                }
                writer?.finish()
                writer = null
                val result = Arguments.createArray()
                for (output in outputs) result.pushString(Uri.fromFile(output).toString())
                promise.resolve(result)
            } catch (error: Exception) {
                runCatching { writer?.close() }
                // The source and any separately remuxed file remain untouched.
                for (output in outputs) output.delete()
                promise.reject("AUDIO_SPLIT_FAILED", error)
            }
        }.start()
    }

    private fun recorderAdtsFile(uri: String): File {
        val parsed = Uri.parse(uri)
        require(parsed.scheme == "file" && parsed.authority.isNullOrEmpty()) { "Expected a local file URI" }
        require(parsed.query == null && parsed.fragment == null) { "Unexpected URI parameters" }
        val requested = File(requireNotNull(parsed.path))
        val cache = reactContext.cacheDir.canonicalFile
        val dir = File(cache, "Audio")
        val source = requested.canonicalFile
        require(requested.isAbsolute && dir.canonicalFile == dir && source.parentFile == dir && source.name == requested.name) {
            "Expected a recorder file in the audio cache"
        }
        require(Regex("recording-[a-zA-Z0-9_-]+\\.aac").matches(source.name) && source.isFile) {
            "Expected a recorder ADTS file"
        }
        return source
    }

    private fun writeAdts(source: File, output: File) {
        val writer = AdtsMuxer(output)
        try {
            source.inputStream().use { input ->
                AdtsFrames.read(input) { bytes, size, frame -> writer.write(bytes, size, frame) }
            }
            writer.finish()
        } finally {
            writer.close()
        }
    }

    private class AdtsMuxer(output: File) {
        private val muxer = MediaMuxer(output.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        private val track: Int
        private val info = MediaCodec.BufferInfo()
        private var closed = false

        init {
            try {
                val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, AdtsFrames.SAMPLE_RATE, 1)
                // MPEG-4 AudioSpecificConfig: AAC-LC, 44.1 kHz, mono.
                format.setByteBuffer("csd-0", ByteBuffer.wrap(byteArrayOf(0x12, 0x08)))
                track = muxer.addTrack(format)
                muxer.start()
            } catch (error: Exception) {
                muxer.release()
                throw error
            }
        }

        fun write(bytes: ByteArray, size: Int, frame: Long) {
            info.set(0, size, AdtsFrames.presentationTimeUs(frame), MediaCodec.BUFFER_FLAG_KEY_FRAME)
            muxer.writeSampleData(track, ByteBuffer.wrap(bytes, 0, size), info)
        }

        fun finish() {
            try {
                muxer.stop()
            } finally {
                close()
            }
        }

        fun close() {
            if (!closed) {
                closed = true
                muxer.release()
            }
        }
    }

    private fun toPath(uri: String): String =
        if (uri.startsWith("file://")) Uri.parse(uri).path ?: uri.removePrefix("file://") else uri

    private fun concat(paths: List<String>): File {
        val output = File.createTempFile("meeting_", ".m4a", reactContext.cacheDir)
        try {
            writeSegments(paths, output)
            return output
        } catch (error: Exception) {
            // A failed mux can leave a plausible-looking but incomplete file.
            output.delete()
            throw error
        }
    }

    private fun writeSegments(paths: List<String>, output: File) {
        val muxer = MediaMuxer(output.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        var muxerTrack = -1
        var offsetUs = 0L
        var firstFormat: MediaFormat? = null
        val buffer = ByteBuffer.allocate(1 shl 20)
        val info = MediaCodec.BufferInfo()
        try {
            for (path in paths) {
                val extractor = MediaExtractor()
                try {
                    extractor.setDataSource(path)
                    val track = (0 until extractor.trackCount).firstOrNull { index ->
                        extractor.getTrackFormat(index).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
                    } ?: throw IllegalArgumentException("No audio track in $path")
                    extractor.selectTrack(track)
                    val format = extractor.getTrackFormat(track)
                    if (muxerTrack < 0) {
                        firstFormat = format
                        muxerTrack = muxer.addTrack(format)
                        muxer.start()
                    } else {
                        require(compatibleAudio(firstFormat!!, format)) { "Incompatible audio in $path" }
                    }
                    var lastSampleUs = 0L
                    var lastDeltaUs = 23_220L // one AAC frame at 44.1 kHz
                    var samples = 0
                    while (true) {
                        val size = extractor.readSampleData(buffer, 0)
                        if (size < 0) break
                        val sampleUs = extractor.sampleTime
                        if (sampleUs > lastSampleUs) lastDeltaUs = sampleUs - lastSampleUs
                        lastSampleUs = sampleUs
                        info.set(0, size, offsetUs + sampleUs, extractor.sampleFlags)
                        muxer.writeSampleData(muxerTrack, buffer, info)
                        samples++
                        extractor.advance()
                    }
                    require(samples > 0) { "No audio samples in $path" }
                    offsetUs += lastSampleUs + lastDeltaUs
                } finally {
                    extractor.release()
                }
            }
            check(muxerTrack >= 0) { "No audio track in the segments" }
            // stop() writes the MP4 index. Failure means the output cannot be
            // trusted, even if every sample was copied successfully.
            muxer.stop()
        } finally {
            muxer.release()
        }
    }

    private fun compatibleAudio(first: MediaFormat, next: MediaFormat): Boolean {
        if (first.getString(MediaFormat.KEY_MIME) != next.getString(MediaFormat.KEY_MIME)) return false
        for (key in listOf(MediaFormat.KEY_SAMPLE_RATE, MediaFormat.KEY_CHANNEL_COUNT)) {
            if (first.containsKey(key) != next.containsKey(key)) return false
            if (first.containsKey(key) && first.getInteger(key) != next.getInteger(key)) return false
        }
        // AAC decoder configuration must match the first segment's track.
        val firstConfig = if (first.containsKey("csd-0")) first.getByteBuffer("csd-0") else null
        val nextConfig = if (next.containsKey("csd-0")) next.getByteBuffer("csd-0") else null
        return if (firstConfig == null || nextConfig == null) firstConfig == nextConfig
        else firstConfig.duplicate() == nextConfig.duplicate()
    }
}
