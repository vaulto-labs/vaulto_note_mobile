import Foundation
import UIKit

/**
 * Joins the parts of a long (meeting) recording into one .m4a: the iOS side of
 * AudioConcatModule.kt, with the same name and contract. The result is a
 * `meeting_*.m4a` in the cache, swept like Android's (AudioService).
 */
@objc(AudioConcat)
class AudioConcatModule: NSObject {

  private let queue = DispatchQueue(label: "com.vaultonote.audioconcat", qos: .userInitiated)

  @objc
  static func requiresMainQueueSetup() -> Bool {
    return false
  }

  @objc(concatM4a:resolver:rejecter:)
  func concatM4a(
    _ inputUris: [String],
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    // The recording may have just ended with the screen off: the system would
    // stop the app before an hour of audio is copied.
    let background = UIApplication.shared.beginBackgroundTask(withName: "Join recording")
    queue.async {
      defer { UIApplication.shared.endBackgroundTask(background) }
      do {
        guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
          throw AudioPartsJoiner.Failure.system("no cache folder", -1)
        }
        let result = try AudioPartsJoiner(directory: caches).join(inputUris.map(Self.url(from:)))
        if !result.skipped.isEmpty {
          NSLog("[AudioConcat] Left out %d of %d parts that do not open", result.skipped.count, inputUris.count)
        }
        resolve(result.url.absoluteString)
      } catch {
        reject("AUDIO_CONCAT_FAILED", error.localizedDescription, error)
      }
    }
  }

  private static func url(from uri: String) -> URL {
    if uri.hasPrefix("file://"), let url = URL(string: uri) {
      return url
    }
    return URL(fileURLWithPath: uri)
  }
}
