import Foundation

struct NotifiedMail: Equatable {
  var ids: [String]
  var newest: Date?
}

enum NewMail {
  static let mailTypes: Set<String> = ["EmailDelivery", "Email", "Mailbox"]
  static let queryLimit = 5
  static let ringLimit = 200
  static let firstWindow: TimeInterval = 60 * 60
  static let arrivalSlack: TimeInterval = 10 * 60
  static let keyPrefix = "bulwark.notifiedMail."
  static let shownAtPrefix = "bulwark.notifiedMailAt."
  static let repeatWindow: TimeInterval = 2 * 60

  static func mayCarryMail(_ push: [String: Any]) -> Bool {
    guard push["kind"] as? String == "jmap-state-change",
          let changed = push["changed"] as? [String: Any] else { return true }
    var namesTypes = false
    for entry in changed.values {
      guard let map = entry as? [String: Any] else { return true }
      let types = Set(map.keys)
      if !types.isEmpty { namesTypes = true }
      if types.contains("Email") && !types.contains("EmailDelivery") { continue }
      if !types.isDisjoint(with: mailTypes) { return true }
    }
    return !namesTypes
  }

  static func fresh(_ emails: [PushedEmail], notified: NotifiedMail?, now: Date) -> [PushedEmail] {
    let shown = Set(notified?.ids ?? [])
    let since = notified?.newest.map { $0.addingTimeInterval(-arrivalSlack) } ?? now.addingTimeInterval(-firstWindow)
    return emails.filter { email in
      guard !shown.contains(email.id) else { return false }
      guard let at = email.receivedAt else { return true }
      return at >= since
    }
  }

  static func noting(_ emails: [PushedEmail], in notified: NotifiedMail?) -> NotifiedMail {
    let added = emails.map(\.id)
    let kept = (notified?.ids ?? []).filter { !added.contains($0) }
    let dates = emails.compactMap(\.receivedAt) + [notified?.newest].compactMap { $0 }
    return NotifiedMail(ids: Array((added + kept).prefix(ringLimit)), newest: dates.max())
  }

  static let lock = NSLock()

  static func claim(_ emails: [PushedEmail], key: String, lookUp: Bool, now: Date, defaults: UserDefaults = .standard) -> [PushedEmail] {
    claimed(emails, key: key, lookUp: lookUp, now: now, defaults: defaults).shown
  }

  /// What a push shows, and whether an earlier push already did (#261).
  struct Claim {
    var shown: [PushedEmail]
    /// The message an earlier push showed, when this one brings nothing new:
    /// iOS shows every push, so this one shows it again, silently, in place
    /// of the notification that is there.
    var repeated: PushedEmail?
  }

  static func claimed(_ emails: [PushedEmail], key: String, lookUp: Bool, now: Date, defaults: UserDefaults = .standard) -> Claim {
    lock.lock()
    defer { lock.unlock() }
    let notified = read(key, defaults: defaults)
    // Only right after the push that showed it: later, a push that finds
    // nothing new in the Inbox can be for mail filed into another folder.
    let shownAt = defaults.double(forKey: shownAtPrefix + key)
    let known = Set(notified?.ids ?? [])
    let withinRepeat = abs(now.timeIntervalSince1970 - shownAt) < repeatWindow
    if !lookUp, let first = emails.first, emails.allSatisfy({ known.contains($0.id) }), withinRepeat {
      return Claim(shown: [], repeated: first)
    }
    let shown = lookUp ? fresh(emails, notified: notified, now: now) : emails
    if shown.isEmpty, lookUp, let first = emails.first, known.contains(first.id), withinRepeat {
      return Claim(shown: [], repeated: first)
    }
    if !shown.isEmpty {
      write(noting(shown, in: notified), for: key, defaults: defaults)
      defaults.set(now.timeIntervalSince1970, forKey: shownAtPrefix + key)
    }
    return Claim(shown: shown, repeated: nil)
  }

  static func read(_ accountId: String, defaults: UserDefaults = .standard) -> NotifiedMail? {
    guard let stored = defaults.dictionary(forKey: keyPrefix + accountId),
          let ids = stored["ids"] as? [String] else { return nil }
    let newest = (stored["newest"] as? NSNumber).map { Date(timeIntervalSince1970: $0.doubleValue) }
    return NotifiedMail(ids: ids, newest: newest)
  }

  static func write(_ notified: NotifiedMail, for accountId: String, defaults: UserDefaults = .standard) {
    var stored: [String: Any] = ["ids": notified.ids]
    if let newest = notified.newest { stored["newest"] = newest.timeIntervalSince1970 }
    defaults.set(stored, forKey: keyPrefix + accountId)
  }
}
