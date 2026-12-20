import Foundation
import LocalAuthentication
import React

@objc(BulwarkAppLock)
class BulwarkAppLock: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool {
    return false
  }

  @objc func constantsToExport() -> [AnyHashable: Any]! {
    return ["initialAppLockEnabled": UserDefaults.standard.bool(forKey: Self.enabledKey)]
  }

  private static let enabledKey = "bulwark_app_lock_enabled"

  @objc func isAvailable(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    let context = LAContext()
    var error: NSError?
    let canAuth = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
    var bioError: NSError?
    let hasBiometric = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &bioError)
    resolve([
      "available": canAuth,
      "hasBiometric": hasBiometric,
      "hasDeviceCredential": canAuth,
    ])
  }

  @objc func authenticate(
    _ title: String,
    subtitle: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    let context = LAContext()
    let reason = subtitle.isEmpty ? title : "\(title) - \(subtitle)"
    var error: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
      reject("NOT_AVAILABLE", error?.localizedDescription ?? "Device authentication is not available.", error)
      return
    }
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, evalError in
      if success {
        resolve(true)
        return
      }
      if let laError = evalError as? LAError {
        switch laError.code {
        case .userCancel, .systemCancel, .appCancel, .userFallback:
          resolve(false)
          return
        default:
          reject("AUTH_ERROR", laError.localizedDescription, laError)
          return
        }
      }
      resolve(false)
    }
  }

  @objc func setAppLockEnabled(
    _ enabled: Bool,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    UserDefaults.standard.set(enabled, forKey: Self.enabledKey)
    resolve(nil)
  }
}
