import CryptoKit
import Foundation

/**
 * Audio files encrypted and decrypted from file to file, in exactly the formats
 * the JS side writes and reads (src/crypto/encryption.ts), as AudioFileGcm.java
 * does on Android:
 *
 * - On the phone: `<prefix><hex nonce>.<hex AES-256-GCM(base64 of the audio) || tag>`.
 * - Synced (E2EE): `VAE1 || nonce || AES-256-GCM(audio) || tag`.
 *
 * In JS the file is a string several times over, so a recording over 12 MB (25
 * minutes) was refused. The encryption is CryptoKit's, which takes a message
 * whole: up to about 2.7 times the file is in memory, the files are mapped.
 *
 * No React here: tests/audioFileGcm.test.cjs runs it on a Mac.
 */
enum AudioFileGcm {
  enum Failure: Error {
    /** A format only the JS side reads. */
    case unsupported(String)
    /** A wrong key or a damaged file. */
    case badTag
    /** An E2EE download without the VAE1 frame: not the person's recording. */
    case notEncrypted
    case failed(String)
  }

  struct Result {
    /** SHA-256 (hex) of the audio's base64 (sync's audio_sha256). */
    let sha256: String
    let size: Int
    /** Base64 of the first 48 bytes. */
    let head: String
  }

  private static let nonceBytes = 12
  private static let tagBytes = 16
  private static let frame = Data("VAE1".utf8)

  // MARK: Operations

  /** Plain audio -> the phone's format. */
  static func encryptFile(_ src: URL, _ dst: URL, key: Data, prefix: String) throws -> Result {
    try writeLocal(open(src), to: dst, key: key, prefix: prefix)
  }

  /** The phone's format -> plain audio. */
  static func decryptFile(_ src: URL, _ dst: URL, key: Data) throws -> Result {
    let (raw, result) = try readLocal(open(src), key: key)
    try atomically(dst) { try $0.write(contentsOf: raw) }
    return result
  }

  /** The phone's format -> upload bytes: VAE1 with the master key, else plain audio. */
  static func toUpload(_ src: URL, _ dst: URL, localKey: Data, masterKey: Data?) throws -> Result {
    let (raw, result) = try readLocal(open(src), key: localKey)
    let sealed = try masterKey.map { try AES.GCM.seal(raw, using: SymmetricKey(data: $0)) }
    try atomically(dst) { file in
      guard let sealed else { return try file.write(contentsOf: raw) }
      try file.write(contentsOf: frame + Data(sealed.nonce))
      try file.write(contentsOf: sealed.ciphertext)
      try file.write(contentsOf: sealed.tag)
    }
    return result
  }

  /** Downloaded bytes -> the phone's format: only VAE1 with the master key, the bytes as they are without it. */
  static func fromDownload(_ src: URL, _ dst: URL, masterKey: Data?, localKey: Data, prefix: String) throws -> Result {
    let bytes = try open(src)
    guard let masterKey else { return try writeLocal(bytes, to: dst, key: localKey, prefix: prefix) }
    guard bytes.count >= frame.count + nonceBytes + tagBytes, bytes.prefix(frame.count) == frame else { throw Failure.notEncrypted }
    return try writeLocal(unseal(bytes.dropFirst(frame.count), key: masterKey), to: dst, key: localKey, prefix: prefix)
  }

  /** The phone's format, from one key to another (in place when `src` is `dst`). */
  static func reencryptFile(_ src: URL, _ dst: URL, oldKey: Data, newKey: Data, prefix: String) throws -> Result {
    let (raw, _) = try readLocal(open(src), key: oldKey)
    return try writeLocal(raw, to: dst, key: newKey, prefix: prefix)
  }

  static func key(hex: String) throws -> Data {
    let digits = Data(hex.utf8)
    guard digits.count == 64, let key = unhex(digits) else { throw Failure.failed("AES-256 key expected") }
    return key
  }

  // MARK: Formats

  private static func open(_ url: URL) throws -> Data {
    try Data(contentsOf: url, options: .alwaysMapped)
  }

  private static func unseal(_ combined: Data, key: Data) throws -> Data {
    let box = try AES.GCM.SealedBox(combined: combined)
    do {
      return try AES.GCM.open(box, using: SymmetricKey(data: key))
    } catch {
      throw Failure.badTag
    }
  }

  private static func result(base64 text: Data, size: Int) -> Result {
    Result(sha256: SHA256.hash(data: text).map { String(format: "%02x", $0) }.joined(), size: size,
           head: String(decoding: text.prefix(64), as: UTF8.self))
  }

  private static func writeLocal(_ raw: Data, to dst: URL, key: Data, prefix: String) throws -> Result {
    guard ["v3m.", "v3d.", "v3."].contains(prefix) else { throw Failure.failed("v3 prefix expected") }
    let text = raw.base64EncodedData()
    let sealed = try AES.GCM.seal(text, using: SymmetricKey(data: key))
    try atomically(dst) { file in
      try file.write(contentsOf: Data(prefix.utf8) + hex(Data(sealed.nonce)) + Data(".".utf8))
      let cipher = sealed.ciphertext
      var at = cipher.startIndex
      while at < cipher.endIndex {
        let end = min(at + 512 * 1024, cipher.endIndex)
        try autoreleasepool { try file.write(contentsOf: hex(cipher[at..<end])) }
        at = end
      }
      try file.write(contentsOf: hex(sealed.tag))
    }
    return result(base64: text, size: raw.count)
  }

  /** Only the usual form: strict hex to the end of the file, canonical base64 inside. The rest is left to the JS side. */
  private static func readLocal(_ file: Data, key: Data) throws -> (Data, Result) {
    guard let prefix = ["v3m.", "v3d.", "v3."].first(where: { file.starts(with: $0.utf8) }) else { throw Failure.unsupported("not v3") }
    let dot = prefix.utf8.count + nonceBytes * 2
    guard file.count >= dot + 1 + tagBytes * 2, file[dot] == UInt8(ascii: ".") else { throw Failure.unsupported("nonce") }
    guard let nonce = unhex(file[prefix.utf8.count..<dot]) else { throw Failure.unsupported("nonce") }
    let text = try openedText(file[(dot + 1)...], nonce: nonce, key: key)
    // Foundation ignores stray bits in the last group; the JS side is asked about such a text.
    guard let raw = Data(base64Encoded: text), raw.suffix(raw.count % 3 == 0 ? 3 : raw.count % 3).base64EncodedData() == text.suffix(4) else {
      throw Failure.unsupported("base64")
    }
    return (raw, result(base64: text, size: raw.count))
  }

  /** On its own, so that the ciphertext is out of memory before the text is decoded. */
  @inline(never)
  private static func openedText(_ digits: Data, nonce: Data, key: Data) throws -> Data {
    guard let combined = unhex(digits, after: nonce) else { throw Failure.unsupported("hex") }
    return try unseal(combined, key: key)
  }

  private static func hex(_ data: Data) -> Data {
    let digits = Array("0123456789abcdef".utf8)
    var out = Data(count: data.count * 2)
    out.withUnsafeMutableBytes { (to: UnsafeMutableRawBufferPointer) in
      data.withUnsafeBytes { (from: UnsafeRawBufferPointer) in
        for i in 0..<from.count {
          to[2 * i] = digits[Int(from[i] >> 4)]
          to[2 * i + 1] = digits[Int(from[i] & 15)]
        }
      }
    }
    return out
  }

  private static let nibbles: [UInt8] = (0..<256).map { byte in
    switch UInt8(byte) {
    case UInt8(ascii: "0")...UInt8(ascii: "9"): return UInt8(byte) - UInt8(ascii: "0")
    case UInt8(ascii: "a")...UInt8(ascii: "f"): return UInt8(byte) - UInt8(ascii: "a") + 10
    case UInt8(ascii: "A")...UInt8(ascii: "F"): return UInt8(byte) - UInt8(ascii: "A") + 10
    default: return 255
    }
  }

  /** `start` followed by the bytes of `digits`; nil when they are not all hex. */
  private static func unhex(_ digits: Data, after start: Data = Data()) -> Data? {
    guard digits.count % 2 == 0 else { return nil }
    let offset = start.count
    var out = Data(count: offset + digits.count / 2)
    out.replaceSubrange(0..<offset, with: start)
    let valid = out.withUnsafeMutableBytes { (to: UnsafeMutableRawBufferPointer) -> Bool in
      digits.withUnsafeBytes { (from: UnsafeRawBufferPointer) -> Bool in
        nibbles.withUnsafeBufferPointer { values in
          for i in 0..<(from.count / 2) {
            let high = values[Int(from[2 * i])], low = values[Int(from[2 * i + 1])]
            if high | low > 15 { return false }
            to[offset + i] = high << 4 | low
          }
          return true
        }
      }
    }
    return valid ? out : nil
  }

  /**
   * Written next to the target, synced and renamed over it: never half a file
   * under its name, and an in-place re-encryption keeps the old file until the
   * new one is whole on disk.
   */
  private static func atomically(_ dst: URL, _ body: (FileHandle) throws -> Void) throws {
    let part = dst.path + ".part"
    var done = false
    defer { if !done { unlink(part) } }
    guard FileManager.default.createFile(atPath: part, contents: nil), let file = FileHandle(forWritingAtPath: part) else {
      throw Failure.failed("Cannot create the file")
    }
    do {
      try body(file)
      try file.synchronize()
      try file.close()
    } catch {
      try? file.close()
      throw error
    }
    guard rename(part, dst.path) == 0 else { throw Failure.failed("Cannot rename to the target file") }
    done = true
    let folder = Darwin.open(dst.deletingLastPathComponent().path, O_RDONLY)
    if folder >= 0 {
      fsync(folder)
      Darwin.close(folder)
    }
  }
}
