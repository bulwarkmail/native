import Foundation
import os
import UserNotifications

let pushLog = os.Logger(subsystem: "tests", category: "push")
let env = ProcessInfo.processInfo.environment
let accountId = "acc-\(UUID().uuidString)"

enum SharedKeychain {
  static let group: String? = "tests"
  static func keyPart(_ id: String) -> String { id }
  static func keys(withPrefix prefix: String) -> [String] { [] }
  static func readJSON(_ key: String) -> [String: Any]? {
    switch key {
    case "bulwark_push_settings":
      return ["badge": true, "activeAccountId": accountId]
    case "bulwark_push_account__\(accountId)":
      return ["credentialsKey": "creds", "apiUrl": env["API_URL"] ?? ""]
    case "creds":
      return ["username": "alice", "password": "secret"]
    default:
      return nil
    }
  }
  @discardableResult static func update(_ key: String, json: [String: Any]) -> Bool { true }
  @discardableResult static func put(_ key: String, data: Data) -> Bool { true }
  static func remove(_ key: String) {}
}

let content = UNMutableNotificationContent()
content.title = "New email"
content.userInfo = ["body": ["kind": "jmap-email-push", "accountId": accountId, "emailIds": ["e1", "e2"]] as [String: Any]]
let request = UNNotificationRequest(identifier: "push", content: content, trigger: nil)
let service = NotificationService()
let started = Date()
let delivered = DispatchSemaphore(value: 0)
var result: [String: Any] = [:]

service.didReceive(request) { shown in
  let body = shown.userInfo["body"] as? [String: Any]
  result = [
    "title": shown.title,
    "subtitle": shown.subtitle,
    "body": shown.body,
    "badge": shown.badge ?? -1,
    "category": shown.categoryIdentifier,
    "emailId": body?["emailId"] ?? "",
    "code": body?["verificationCode"] ?? "",
    "seconds": Date().timeIntervalSince(started),
  ]
  delivered.signal()
}

if let expireAfter = env["EXPIRE_AFTER"].flatMap(Double.init) {
  Thread.sleep(forTimeInterval: expireAfter)
  service.serviceExtensionTimeWillExpire()
}
guard delivered.wait(timeout: .now() + 25) == .success else {
  print("nothing delivered")
  exit(1)
}
print(String(data: try! JSONSerialization.data(withJSONObject: result), encoding: .utf8)!)
