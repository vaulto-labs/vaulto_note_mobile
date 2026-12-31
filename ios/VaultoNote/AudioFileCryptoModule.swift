import Foundation

/**
 * The iOS side of AudioFileCryptoModule.java: same calls, results and error
 * codes. The JS side checks it against its own code once per launch
 * (src/crypto/nativeAudioFile.ts) and reads files itself if they disagree.
 */
@objc(VaultoAudioFileCrypto)
class AudioFileCryptoModule: NSObject {

  /** One at a time: a file is in memory while it is worked on, and two may not write one target. */
  private let queue = DispatchQueue(label: "com.vaultonotemobile.audiofilecrypto", qos: .userInitiated)

  @objc
  static func requiresMainQueueSetup() -> Bool {
    return false
  }

  private func run(_ resolve: @escaping RCTPromiseResolveBlock, _ reject: @escaping RCTPromiseRejectBlock,
                   _ work: @escaping () throws -> AudioFileGcm.Result) {
    queue.async {
      autoreleasepool {
        do {
          let result = try work()
          resolve(["sha256": result.sha256, "size": result.size, "head": result.head])
        } catch AudioFileGcm.Failure.unsupported(let message) {
          reject("UNSUPPORTED", message, nil)
        } catch AudioFileGcm.Failure.badTag {
          reject("BAD_TAG", "Invalid ciphertext", nil)
        } catch AudioFileGcm.Failure.notEncrypted {
          reject("NOT_E2EE", "Audio is not end-to-end encrypted", nil)
        } catch AudioFileGcm.Failure.failed(let message) {
          reject("FAILED", message, nil)
        } catch {
          reject("FAILED", error.localizedDescription, error)
        }
      }
    }
  }

  private static func file(_ uri: String) -> URL {
    if uri.hasPrefix("file://"), let url = URL(string: uri) { return url }
    return URL(fileURLWithPath: uri)
  }

  private static func optionalKey(_ hex: String) throws -> Data? {
    hex.isEmpty ? nil : try AudioFileGcm.key(hex: hex)
  }

  @objc(encryptFile:dst:keyHex:prefix:resolver:rejecter:)
  func encryptFile(_ src: String, dst: String, keyHex: String, prefix: String,
                   resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    run(resolve, reject) {
      try AudioFileGcm.encryptFile(Self.file(src), Self.file(dst), key: AudioFileGcm.key(hex: keyHex), prefix: prefix)
    }
  }

  @objc(decryptFile:dst:keyHex:resolver:rejecter:)
  func decryptFile(_ src: String, dst: String, keyHex: String,
                   resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    run(resolve, reject) {
      try AudioFileGcm.decryptFile(Self.file(src), Self.file(dst), key: AudioFileGcm.key(hex: keyHex))
    }
  }

  @objc(toUpload:dst:localKeyHex:masterKeyHex:resolver:rejecter:)
  func toUpload(_ src: String, dst: String, localKeyHex: String, masterKeyHex: String,
                resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    run(resolve, reject) {
      try AudioFileGcm.toUpload(Self.file(src), Self.file(dst), localKey: AudioFileGcm.key(hex: localKeyHex),
                                masterKey: Self.optionalKey(masterKeyHex))
    }
  }

  @objc(fromDownload:dst:masterKeyHex:localKeyHex:prefix:resolver:rejecter:)
  func fromDownload(_ src: String, dst: String, masterKeyHex: String, localKeyHex: String, prefix: String,
                    resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    run(resolve, reject) {
      try AudioFileGcm.fromDownload(Self.file(src), Self.file(dst), masterKey: Self.optionalKey(masterKeyHex),
                                    localKey: AudioFileGcm.key(hex: localKeyHex), prefix: prefix)
    }
  }

  @objc(reencryptFile:dst:oldKeyHex:newKeyHex:prefix:resolver:rejecter:)
  func reencryptFile(_ src: String, dst: String, oldKeyHex: String, newKeyHex: String, prefix: String,
                     resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    run(resolve, reject) {
      try AudioFileGcm.reencryptFile(Self.file(src), Self.file(dst), oldKey: AudioFileGcm.key(hex: oldKeyHex),
                                     newKey: AudioFileGcm.key(hex: newKeyHex), prefix: prefix)
    }
  }
}
