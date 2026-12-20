import Foundation
import React
import UIKit
import UniformTypeIdentifiers

/// Writes sensitive values (such as sign-in codes) to the local-only iOS
/// pasteboard with a two-minute expiration so they do not sync via Handoff.
@objc(BulwarkIosClipboard)
class BulwarkIosClipboard: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool {
    return false
  }

  @objc func copySensitive(
    _ value: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    let typeIdentifier: String
    if #available(iOS 14.0, *) {
      typeIdentifier = UTType.plainText.identifier
    } else {
      typeIdentifier = "public.utf8-plain-text"
    }
    let item: [String: Any] = [typeIdentifier: value]
    let options: [UIPasteboard.OptionsKey: Any] = [
      .localOnly: true,
      .expirationDate: Date().addingTimeInterval(120),
    ]
    UIPasteboard.general.setItems([item], options: options)
    resolve(nil)
  }
}
