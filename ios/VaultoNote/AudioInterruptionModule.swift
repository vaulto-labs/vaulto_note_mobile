import AVFoundation
import Foundation
import React
import UIKit

/**
 * Tells JS when the system takes the microphone away (a phone call, Siri, an
 * alarm) and when it gives it back. iOS stops the recorder without a word and
 * may stop the app itself during the call, so the part recorded so far has to
 * be closed at once (AudioService): an unclosed .m4a does not open again.
 */
@objc(AudioInterruption)
class AudioInterruptionModule: RCTEventEmitter {

  private static let event = "audioInterruption"
  /** Long enough to close a file; the system allows about 30 s. */
  private static let closingTime: TimeInterval = 15

  private var observing = false

  override static func requiresMainQueueSetup() -> Bool {
    return false
  }

  override func supportedEvents() -> [String]! {
    return [Self.event]
  }

  override func startObserving() {
    guard !observing else { return }
    observing = true
    NotificationCenter.default.addObserver(
      self, selector: #selector(interrupted(_:)),
      name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance())
  }

  override func stopObserving() {
    observing = false
    NotificationCenter.default.removeObserver(self)
  }

  @objc private func interrupted(_ notification: Notification) {
    guard observing, let info = notification.userInfo,
      let raw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
      let type = AVAudioSession.InterruptionType(rawValue: raw)
    else { return }
    let at = Date().timeIntervalSince1970 * 1000
    if type == .began {
      stayAwakeToClose()
      sendEvent(withName: Self.event, body: ["began": true, "at": at])
      return
    }
    let options = AVAudioSession.InterruptionOptions(rawValue: info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
    sendEvent(withName: Self.event, body: ["began": false, "at": at, "shouldResume": options.contains(.shouldResume)])
  }

  private func stayAwakeToClose() {
    DispatchQueue.main.async {
      var task = UIBackgroundTaskIdentifier.invalid
      let end = {
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
      }
      task = UIApplication.shared.beginBackgroundTask(withName: "Close recording", expirationHandler: end)
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.closingTime, execute: end)
    }
  }
}
