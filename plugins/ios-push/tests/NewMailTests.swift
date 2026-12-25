import Foundation

var failures = 0

func check(_ condition: Bool, _ name: String) {
  if condition {
    print("ok - \(name)")
  } else {
    failures += 1
    print("not ok - \(name)")
  }
}

func date(_ iso: String) -> Date {
  ISO8601DateFormatter().date(from: iso)!
}

let now = date("2026-11-24T12:00:00Z")

let mailboxAnswer: [[Any]] = [
  ["Mailbox/get", ["list": [
    ["id": "m-archive", "role": "archive", "unreadEmails": 9],
    ["id": "m-inbox", "role": "inbox", "unreadEmails": 3],
  ]], "0"],
]

let newestAnswer: [[Any]] = [
  ["Email/query", ["ids": ["e3", "e2", "e1"]], "0"],
  ["Email/get", ["list": [
    ["id": "e1", "threadId": "t1", "from": [["name": "", "email": "old@example.org"]], "subject": "Last week", "preview": "Old", "receivedAt": "2026-11-17T09:00:00Z"],
    ["id": "e3", "threadId": "t3", "from": [["name": "Ada Lovelace", "email": "ada@example.org"]], "subject": "Lunch?", "preview": "Are you free at one", "receivedAt": "2026-11-24T11:59:30Z"],
    ["id": "e2", "threadId": "t2", "from": [["email": "bob@example.org"]], "subject": "", "preview": "Draft notes", "receivedAt": "2026-11-24T11:58:00Z"],
  ]], "1"],
]

let inbox = Jmap.inbox(in: mailboxAnswer)
check(inbox?.id == "m-inbox" && inbox?.unread == 3, "finds the inbox and its unread count")
check(Jmap.inbox(in: [["Mailbox/get", ["list": [["id": "x", "role": "sent"]]], "0"]]) == nil, "no inbox, nothing to look in")

let newest = Jmap.emails(in: newestAnswer, order: Jmap.queryIds(in: newestAnswer))
check(newest.map(\.id) == ["e3", "e2", "e1"], "keeps the query's newest-first order")
check(newest.first?.sender == "Ada Lovelace" && newest.first?.subject == "Lunch?" && newest.first?.preview == "Are you free at one", "reads sender, subject and preview")
check(newest[1].sender == "bob@example.org", "falls back to the address without a name")
check(newest.first?.receivedAt == date("2026-11-24T11:59:30Z"), "reads when the message arrived")

let firstTime = NewMail.fresh(newest, notified: nil, now: now)
check(firstTime.map(\.id) == ["e3", "e2"], "a first push shows the mail that just came, not last week's unread")

let afterFirst = NewMail.noting(firstTime, in: nil)
check(afterFirst.ids == ["e3", "e2"] && afterFirst.newest == date("2026-11-24T11:59:30Z"), "remembers what it showed")
check(NewMail.fresh(newest, notified: afterFirst, now: now).isEmpty, "a push with nothing new shows no message again")

let laterAnswer: [[Any]] = [
  ["Email/query", ["ids": ["e4", "e3", "e2"]], "0"],
  ["Email/get", ["list": [
    ["id": "e4", "threadId": "t4", "from": [["name": "Cleo", "email": "cleo@example.org"]], "subject": "Invoice", "preview": "Attached", "receivedAt": "2026-11-24T15:00:00Z"],
    ["id": "e3", "threadId": "t3", "from": [["name": "Ada Lovelace", "email": "ada@example.org"]], "subject": "Lunch?", "preview": "Are you free at one", "receivedAt": "2026-11-24T11:59:30Z"],
    ["id": "e2", "threadId": "t2", "from": [["email": "bob@example.org"]], "subject": "", "preview": "Draft notes", "receivedAt": "2026-11-24T11:58:00Z"],
  ]], "1"],
]
let later = Jmap.emails(in: laterAnswer, order: Jmap.queryIds(in: laterAnswer))
check(NewMail.fresh(later, notified: afterFirst, now: date("2026-11-24T15:00:05Z")).map(\.id) == ["e4"], "hours later, only the new message")

let olderThanMark = [PushedEmail(id: "e9", threadId: "t9", sender: "Dan", subject: "Hi", preview: "", receivedAt: date("2026-11-24T11:57:00Z"))]
check(NewMail.fresh(olderThanMark, notified: afterFirst, now: now).map(\.id) == ["e9"], "mail that arrived a moment before the last one shown still counts")

let byIds: [[Any]] = [
  ["Email/get", ["list": [
    ["id": "e4", "threadId": "t4", "from": [["name": "Cleo", "email": "cleo@example.org"]], "subject": "Invoice", "preview": "Attached", "receivedAt": "2026-11-24T15:00:00Z"],
    ["id": "e4", "threadId": "t4", "from": [["name": "Other", "email": "x@example.org"]], "subject": "Dup", "preview": "", "receivedAt": "2026-11-24T15:00:00Z"],
  ]], "0"],
]
check(Jmap.emails(in: byIds, order: ["e5", "e4"]).map(\.sender) == ["Cleo"], "an id listed twice is shown once, missing ids are skipped")

var ring = NotifiedMail(ids: [], newest: nil)
for i in 0..<250 {
  ring = NewMail.noting([PushedEmail(id: "x\(i)", threadId: "", sender: "", subject: "", preview: "", receivedAt: nil)], in: ring)
}
check(ring.ids.count == NewMail.ringLimit && ring.ids.first == "x249", "remembers a bounded number of messages")

check(NewMail.mayCarryMail(["kind": "jmap-email-push", "emailIds": ["e1"]]), "an EmailPush is mail")
check(NewMail.mayCarryMail(["kind": "jmap-state-change", "changed": ["a": ["EmailDelivery": "s1"]]]), "an EmailDelivery change is mail")
check(NewMail.mayCarryMail(["kind": "jmap-state-change", "changed": [:] as [String: Any]]), "a change naming no type may be mail")
check(!NewMail.mayCarryMail(["kind": "jmap-state-change", "changed": ["a": ["ContactCard": "s1", "CalendarEvent": "s2"]]]), "a contacts and calendar change is not mail")
check(!NewMail.mayCarryMail(["kind": "jmap-state-change", "changed": ["a": ["Email": "s1"]]]), "an Email change without EmailDelivery is not new mail")
check(NewMail.mayCarryMail(["kind": "jmap-state-change", "changed": ["a": ["Email": "s1", "EmailDelivery": "s2"]]]), "an Email change with EmailDelivery is mail")
check(NewMail.mayCarryMail(["kind": "jmap-state-change", "changed": ["a": ["Email": "s1"], "b": ["Mailbox": "s2"]]]), "another account's mailbox change may be mail")

let suite = "bulwark.newmail.tests.\(UUID().uuidString)"
let defaults = UserDefaults(suiteName: suite)!
check(NewMail.read("acc/1", defaults: defaults) == nil, "nothing remembered for a new account")
NewMail.write(afterFirst, for: "acc/1", defaults: defaults)
check(NewMail.read("acc/1", defaults: defaults) == afterFirst, "what was shown survives the next push")
check(NewMail.read("acc-2", defaults: defaults) == nil, "each account remembers its own")
let firstPush = NewMail.claim(newest, key: "creds-a/acc", lookUp: true, now: now, defaults: defaults)
let secondPush = NewMail.claim(newest, key: "creds-a/acc", lookUp: true, now: now, defaults: defaults)
check(firstPush.map(\.id) == ["e3", "e2"] && secondPush.isEmpty, "a second push for the same mail shows it no more")
check(NewMail.claim(newest, key: "creds-b/acc", lookUp: true, now: now, defaults: defaults).map(\.id) == ["e3", "e2"], "another login with the same account id keeps its own record")
let byIdPush = NewMail.claim(later, key: "creds-c/acc", lookUp: false, now: now, defaults: defaults)
check(byIdPush.map(\.id) == ["e4", "e3", "e2"] && NewMail.claim(later, key: "creds-c/acc", lookUp: true, now: date("2026-11-24T15:00:05Z"), defaults: defaults).isEmpty, "mail shown from a push with ids is not shown again by a push without")
let again = NewMail.claimed(later, key: "creds-c/acc", lookUp: false, now: now, defaults: defaults)
check(again.shown.isEmpty && again.repeated?.id == "e4", "a second push with the same ids is a repeat of the newest one")
let muchLater = NewMail.claimed(later, key: "creds-c/acc", lookUp: true, now: now.addingTimeInterval(600), defaults: defaults)
check(muchLater.shown.isEmpty && muchLater.repeated == nil, "ten minutes later the push is for something else")
let nothing = NewMail.claimed([], key: "creds-c/acc", lookUp: true, now: now, defaults: defaults)
check(nothing.shown.isEmpty && nothing.repeated == nil, "a push that finds no unread mail repeats nothing")
let oldUnread = PushedEmail(id: "e0", threadId: "t0", sender: "Old", subject: "Last week", preview: "Still unread", receivedAt: date("2026-11-17T09:00:00Z"))
let freshOne = [PushedEmail(id: "e10", threadId: "t10", sender: "Cleo", subject: "Hello", preview: "Ping", receivedAt: date("2026-11-24T12:00:00Z"))]
let firstWithOld = NewMail.claimed(freshOne, key: "creds-d/acc", lookUp: false, now: now, defaults: defaults)
check(firstWithOld.shown.map(\.id) == ["e10"] && firstWithOld.repeated == nil, "first push with id claims the new message")
let repeatWithOld = NewMail.claimed([freshOne[0], oldUnread], key: "creds-d/acc", lookUp: true, now: now.addingTimeInterval(2), defaults: defaults)
check(repeatWithOld.shown.isEmpty && repeatWithOld.repeated?.id == "e10", "a repeated lookup push still matches the new message when older unread mail sits in the inbox")
let onlyOldLeft = NewMail.claimed([oldUnread], key: "creds-d/acc", lookUp: true, now: now.addingTimeInterval(3), defaults: defaults)
check(onlyOldLeft.shown.isEmpty && onlyOldLeft.repeated == nil, "an older unnotified unread message is never treated as a repeat")
defaults.removePersistentDomain(forName: suite)

check(VerificationCode.forNotification(subject: "Lunch?", preview: "Are you free at one", receivedAt: now, now: now) == nil, "regular mail returns no verification code without crashing")
check(VerificationCode.forNotification(subject: "Your login code is 123456", preview: "Ignore if not you", receivedAt: now, now: now) == "123456", "extracts a numeric verification code")
check(VerificationCode.forNotification(subject: "Sign-in", preview: "Use code 123\u{00ad}\u{200b}\u{200f}\u{2060}\u{feff}\u{034f}456 to continue", receivedAt: now, now: now) == "123456", "strips invisible characters before extracting a verification code")
check(VerificationCode.forNotification(subject: "Your OTP", preview: "Code: 482-917", receivedAt: now, now: now) == "482917", "extracts grouped verification digits")
check(VerificationCode.forNotification(subject: "認証番号のお知らせ", preview: "認証番号: 654321", receivedAt: now, now: now) == "654321", "extracts CJK verification codes")
check(VerificationCode.forNotification(subject: "Security", preview: "Your one-time passcode is AB12-CD34", receivedAt: now, now: now) == "AB12-CD34", "extracts alphanumeric one-time passcodes")
check(VerificationCode.forNotification(subject: "Verification", preview: "code739201 from https://example.org user@example.org", receivedAt: now, now: now) == "739201", "extracts glued verification digits and strips links and addresses")
check(VerificationCode.forNotification(subject: "Your code", preview: "Your code is\n2026\n", receivedAt: now, now: now) == "2026", "accepts a linked year on its own line")
check(["Here is the code for your account\n482913\nIt expires soon", "Your code, requested at 12:30\n482913\nIt expires soon"].allSatisfy {
  VerificationCode.forNotification(subject: "Sign-in", preview: $0, receivedAt: now, now: now) == "482913"
}, "finds a code on its own line whatever the line above ends with")
check(VerificationCode.forNotification(subject: "Receipt", preview: "Order 998877 total $1234 save 20% #12345 12.3456 100px 2026-11-24T12:00:00Z abcd1234 PROMO99 2026...", receivedAt: now, now: now) == nil, "rejects non-code numbers, prices, promos, timestamps, and hex")
let htmlEmail: [String: Any] = [
  "htmlBody": [["partId": "p1", "type": "text/html; charset=utf-8"]],
  "textBody": [["partId": "p2", "type": "text/plain"]],
  "bodyValues": [
    "p1": ["value": "<!doctype html><!-- hidden --><style>body{color:red}</style><div><p>Your login code is&nbsp;<b>&#x39;&#56;7654</b><br/>expires soon</p><table><tr><td>ignored</td></tr></table></div>"],
    "p2": ["value": "Open in browser"],
  ],
]
let extractedBody = VerificationCode.extractBodyText(from: htmlEmail)
check(extractedBody.contains("987654"), "strips html and decodes entities when extracting body text")
check(VerificationCode.forNotificationWithBody(subject: "Sign in", preview: "Confirm your sign in", bodyText: extractedBody, receivedAt: now, now: now) == "987654", "falls back to extracted html body text for verification codes")

let refreshRequest = Jmap.refreshTokenRequest(
  url: URL(string: "https://webmail.example.org/api/auth/pair/token")!,
  refreshToken: "ab+cd/ef==&g%h i-j_k.l~m",
  clientId: "client+id&1=2"
)
let refreshBody = refreshRequest.httpBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""
check(refreshRequest.httpMethod == "POST", "refresh request uses POST")
check(refreshRequest.value(forHTTPHeaderField: "Content-Type") == "application/x-www-form-urlencoded", "refresh request sets form content type")
check(refreshRequest.value(forHTTPHeaderField: "Accept") == "application/json", "refresh request accepts JSON")
check(
  refreshBody == "grant_type=refresh_token&refresh_token=ab%2Bcd%2Fef%3D%3D%26g%25h%20i-j_k.l~m&client_id=client%2Bid%261%3D2",
  "refresh body form-encodes base64 and reserved characters"
)

check(PushedBody.key(accountId: "c", emailId: "e1") == "bulwark_pushed_body__0", "the saved message sits where the app looks for it")
check(PushedBody.key(accountId: "jmap-primary", emailId: "email-040") == "bulwark_pushed_body__3", "a long id lands in the same slot as in the app")
check(PushedBody.envelope(owner: "creds", accountId: "c", email: ["id": "e1", "subject": "Hi"]) != nil, "an ordinary message is saved")
check(PushedBody.envelope(owner: "creds", accountId: "c", email: ["id": "e1", "subject": String(repeating: "x", count: PushedBody.maxBytes)]) == nil, "an oversized message is left for the app to download")

if failures > 0 {
  print("\(failures) failed")
  exit(1)
}
print("all passed")
