import AudioToolbox
import Foundation

/**
 * Joins the parts of one long recording into a single .m4a.
 *
 * The parts come from the same recorder settings, so the encoded packets are
 * copied as they are: fast, lossless, and it works with the screen off. Parts
 * recorded with other settings are decoded and encoded again instead.
 *
 * No React in here: the file is also compiled on its own to be tested.
 */
struct AudioPartsJoiner {
  struct Result {
    let url: URL
    /** Indices of the parts that are missing or do not open. */
    let skipped: [Int]
    let reencoded: Bool
  }

  enum Failure: LocalizedError {
    case noInput
    case nothingPlayable
    case noSpace
    case system(String, OSStatus)

    var errorDescription: String? {
      switch self {
      case .noInput: return "No input files"
      case .nothingPlayable: return "No part of the recording can be opened"
      case .noSpace: return "Not enough free space to join the recording"
      case .system(let step, let status): return "Could not join the recording: \(step) (\(status))"
      }
    }
  }

  /** Room left for the file's index and for everything else on the phone. */
  private static let spareBytes: Int64 = 5 * 1024 * 1024
  private static let packetsPerRead: UInt32 = 512

  let directory: URL
  /** Free bytes on the volume; replaced in tests. */
  var freeBytes: (URL) -> Int64? = { url in
    (try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
      .volumeAvailableCapacityForImportantUsage
  }

  func join(_ inputs: [URL]) throws -> Result {
    guard !inputs.isEmpty else { throw Failure.noInput }
    var parts: [Part] = []
    var skipped: [Int] = []
    for (index, url) in inputs.enumerated() {
      // One missing or damaged part must not take the others with it.
      if let part = Part(url) { parts.append(part) } else { skipped.append(index) }
    }
    guard !parts.isEmpty else { throw Failure.nothingPlayable }
    let needed = parts.reduce(Self.spareBytes) { $0 + $1.bytes }
    if let available = freeBytes(directory), available < needed { throw Failure.noSpace }

    let name = "\(Int(Date().timeIntervalSince1970 * 1000))_\(UUID().uuidString.prefix(8))"
    // Under a name nothing looks for, until it is complete.
    let temporary = directory.appendingPathComponent(".join_\(name).tmp")
    let output = directory.appendingPathComponent("meeting_\(name).m4a")
    defer { try? FileManager.default.removeItem(at: temporary) }

    let first = parts[0]
    let same = parts.allSatisfy { $0.canFollow(first) }
    if same {
      try Self.copy(parts, to: temporary)
    } else {
      try Self.encode(parts, to: temporary)
    }
    try FileManager.default.moveItem(at: temporary, to: output)
    return Result(url: output, skipped: skipped, reencoded: !same)
  }

  // MARK: - Parts

  private final class Part {
    let url: URL
    let file: AudioFileID
    let bytes: Int64
    let format: AudioStreamBasicDescription
    let cookie: Data
    let packets: UInt64
    let maxPacketSize: UInt32
    let table: AudioFilePacketTableInfo

    init?(_ url: URL) {
      let attributes = try? FileManager.default.attributesOfItem(atPath: url.path)
      let bytes = (attributes?[.size] as? NSNumber)?.int64Value ?? 0
      var opened: AudioFileID?
      guard bytes > 0, AudioFileOpenURL(url as CFURL, .readPermission, 0, &opened) == noErr, let file = opened
      else { return nil }
      var format = AudioStreamBasicDescription()
      var packets: UInt64 = 0
      var maxPacketSize: UInt32 = 0
      guard Part.read(file, kAudioFilePropertyDataFormat, &format),
        Part.read(file, kAudioFilePropertyAudioDataPacketCount, &packets), packets > 0,
        Part.read(file, kAudioFilePropertyPacketSizeUpperBound, &maxPacketSize), maxPacketSize > 0
      else {
        AudioFileClose(file)
        return nil
      }
      var table = AudioFilePacketTableInfo()
      if !Part.read(file, kAudioFilePropertyPacketTableInfo, &table) {
        table.mNumberValidFrames = Int64(packets) * Int64(format.mFramesPerPacket)
      }
      self.url = url
      self.file = file
      self.bytes = bytes
      self.format = format
      self.packets = packets
      self.maxPacketSize = maxPacketSize
      self.table = table
      var size: UInt32 = 0
      var cookie = Data()
      if AudioFileGetPropertyInfo(file, kAudioFilePropertyMagicCookieData, &size, nil) == noErr, size > 0 {
        cookie = Data(count: Int(size))
        let status = cookie.withUnsafeMutableBytes {
          AudioFileGetProperty(file, kAudioFilePropertyMagicCookieData, &size, $0.baseAddress!)
        }
        cookie = status == noErr ? cookie.prefix(Int(size)) : Data()
      }
      self.cookie = cookie
    }

    deinit { AudioFileClose(file) }

    private static func read<T>(_ file: AudioFileID, _ property: AudioFilePropertyID, _ value: inout T) -> Bool {
      var size = UInt32(MemoryLayout<T>.size)
      return AudioFileGetProperty(file, property, &size, &value) == noErr
    }

    /** Its packets decode with the first part's setup. */
    func canFollow(_ first: Part) -> Bool {
      format.mFormatID == kAudioFormatMPEG4AAC && first.format.mFormatID == kAudioFormatMPEG4AAC
        && format.mSampleRate == first.format.mSampleRate
        && format.mChannelsPerFrame == first.format.mChannelsPerFrame
        && format.mFramesPerPacket == first.format.mFramesPerPacket && format.mFramesPerPacket > 0
        && Part.decoderSetup(cookie) == Part.decoderSetup(first.cookie)
    }

    /** The AudioSpecificConfig out of the cookie, which also carries the (varying) bit rate. */
    private static func decoderSetup(_ cookie: Data) -> Data {
      let bytes = [UInt8](cookie)
      let mark: [UInt8] = [0x05, 0x80, 0x80, 0x80]
      for i in 0..<max(0, bytes.count - 5) where Array(bytes[i..<(i + 4)]) == mark {
        let end = i + 5 + Int(bytes[i + 4])
        if end <= bytes.count { return Data(bytes[(i + 5)..<end]) }
      }
      return cookie
    }
  }

  private static func check(_ status: OSStatus, _ step: String) throws {
    guard status != noErr else { return }
    throw isOutOfSpace(status) ? Failure.noSpace : Failure.system(step, status)
  }

  private static func isOutOfSpace(_ status: OSStatus) -> Bool {
    // dskFulErr, ENOSPC, and ENOSPC as a POSIX OSStatus.
    status == -34 || status == ENOSPC || status == 100_000 + ENOSPC
  }

  // MARK: - Writing

  private static func copy(_ parts: [Part], to url: URL) throws {
    let first = parts[0]
    var format = first.format
    var created: AudioFileID?
    try check(AudioFileCreateWithURL(url as CFURL, kAudioFileM4AType, &format, .eraseFile, &created), "create")
    guard let out = created else { throw Failure.system("create", -1) }
    var closed = false
    defer { if !closed { AudioFileClose(out) } }
    if !first.cookie.isEmpty {
      let status = first.cookie.withUnsafeBytes {
        AudioFileSetProperty(out, kAudioFilePropertyMagicCookieData, UInt32($0.count), $0.baseAddress!)
      }
      try check(status, "format")
    }

    let frames = Int64(first.format.mFramesPerPacket)
    let capacity = Int(parts.map(\.maxPacketSize).max()!) * Int(packetsPerRead)
    let buffer = UnsafeMutableRawPointer.allocate(byteCount: capacity, alignment: 16)
    defer { buffer.deallocate() }
    var descriptions = [AudioStreamPacketDescription](repeating: .init(), count: Int(packetsPerRead))
    var written: Int64 = 0
    var remainder: Int32 = 0
    for part in parts {
      // The encoder's lead-in stays with the first part, where the file can say
      // it is not to be played. At a joint one packet of it is enough for the
      // decoder: about 25 ms of quiet, less than the recorder takes to go on.
      let lead = written == 0 ? 0 : max(0, Int64(part.table.mPrimingFrames) / frames - 1)
      var next = lead
      while next < Int64(part.packets) {
        var size = UInt32(capacity)
        var count = min(packetsPerRead, UInt32(Int64(part.packets) - next))
        let status = AudioFileReadPacketData(part.file, false, &size, &descriptions, next, &count, buffer)
        // A part cut short gives what it has.
        guard count > 0, status == noErr || status == kAudioFileEndOfFileError else { break }
        var wrote = count
        try check(AudioFileWritePackets(out, false, size, descriptions, written, &wrote, buffer), "write")
        written += Int64(wrote)
        next += Int64(count)
      }
      remainder = next >= Int64(part.packets) ? part.table.mRemainderFrames : 0
    }
    guard written > 0 else { throw Failure.nothingPlayable }
    var table = AudioFilePacketTableInfo(
      mNumberValidFrames: written * frames - Int64(first.table.mPrimingFrames) - Int64(remainder),
      mPrimingFrames: first.table.mPrimingFrames, mRemainderFrames: remainder)
    if table.mNumberValidFrames > 0 {
      // Without it the file still plays, a few milliseconds longer.
      _ = AudioFileSetProperty(out, kAudioFilePropertyPacketTableInfo, UInt32(MemoryLayout.size(ofValue: table)), &table)
    }
    // The index is written on close: until then nothing is saved.
    closed = true
    try check(AudioFileClose(out), "finish")
  }

  /** Decodes and encodes again, with the recorder's settings. */
  private static func encode(_ parts: [Part], to url: URL) throws {
    var pcm = AudioStreamBasicDescription(
      mSampleRate: 44100, mFormatID: kAudioFormatLinearPCM,
      mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
      mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2, mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
    let pcmSize = UInt32(MemoryLayout.size(ofValue: pcm))
    var aac = AudioStreamBasicDescription()
    aac.mSampleRate = 44100
    aac.mFormatID = kAudioFormatMPEG4AAC
    aac.mChannelsPerFrame = 1
    var created: ExtAudioFileRef?
    try check(ExtAudioFileCreateWithURL(
      url as CFURL, kAudioFileM4AType, &aac, nil, AudioFileFlags.eraseFile.rawValue, &created), "create")
    guard let out = created else { throw Failure.system("create", -1) }
    var closed = false
    defer { if !closed { ExtAudioFileDispose(out) } }
    #if os(iOS)
    // The hardware encoder may be refused in the background.
    var software = kAppleSoftwareAudioCodecManufacturer
    _ = ExtAudioFileSetProperty(out, kExtAudioFileProperty_CodecManufacturer, 4, &software)
    #endif
    try check(ExtAudioFileSetProperty(out, kExtAudioFileProperty_ClientDataFormat, pcmSize, &pcm), "format")

    let frames: UInt32 = 16384
    var samples = [Int16](repeating: 0, count: Int(frames))
    var written: Int64 = 0
    for part in parts {
      var opened: ExtAudioFileRef?
      guard ExtAudioFileOpenURL(part.url as CFURL, &opened) == noErr, let input = opened else { continue }
      defer { ExtAudioFileDispose(input) }
      guard ExtAudioFileSetProperty(input, kExtAudioFileProperty_ClientDataFormat, pcmSize, &pcm) == noErr else { continue }
      while true {
        var count = frames
        let status = samples.withUnsafeMutableBytes { raw -> (OSStatus, OSStatus) in
          var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
            mNumberChannels: 1, mDataByteSize: frames * 2, mData: raw.baseAddress))
          let read = ExtAudioFileRead(input, &count, &list)
          guard read == noErr, count > 0 else { return (read, noErr) }
          list.mBuffers.mDataByteSize = count * 2
          return (read, ExtAudioFileWrite(out, count, &list))
        }
        try check(status.1, "write")
        // A part cut short gives what it has.
        if status.0 != noErr || count == 0 { break }
        written += Int64(count)
      }
    }
    guard written > 0 else { throw Failure.nothingPlayable }
    closed = true
    try check(ExtAudioFileDispose(out), "finish")
  }
}
