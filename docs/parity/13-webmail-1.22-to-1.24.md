# Webmail 1.22.0 to 1.24.0, with 1.21 patch releases

## Summary

File 12 reached 1.21.1 and 61 later commits. This draft repeats the 1.21.1 section so the requested baseline is explicit. I checked the eight release sections through 1.24.0 against native origin/main aea653ba and reviewed the 2,498 subjects in `git log 1.21.1..HEAD --no-merges --oneline` at webmail 1b24cc1b3. The last three commits follow 1.24.0. I checked selected diffs and source paths, without running a device, live server or a test for every change. Paths in WEB and CHANGELOG.md are relative to webmail. RN paths start at the native root.

The 619 release bullets, excluding sponsorship, map to 286 phone findings and 227 exclusions. There are **77 already in app and 209 to build** among the 286. The build list has 8 P1, 71 P2 and 130 P3. Ten additional checks from the commit log bring the phone list to **296 findings, 82 already in app and 214 to build** (8 P1, 73 P2, 133 P3). The Stalwart notes below describe separate upstream changes and overlap with these findings. They do not add to the count.

Milestone 3A progress: all 8 P1 items below are implemented and unit-tested on `rework/native-app` (`4f6c3ead`, `92a7c070`, `2512c4f2`, `6c3c53e1`, `9eb56788`, `85cd0fb2`, `58ed46cc`, `b0ec64bc`, `d11ae751`). Remaining open build items are P2 and P3.

Wave 1 P2 progress: 20 P2 items checked off (110 checked, 186 remaining: 0 P1, 53 P2, 133 P3) across `26a0c288`, `53ac3cef`, `df1c0873`, `03c17c2e`, `1e7b9cfa`, `b15176d5`, `eba8e6ce`, and verified `src/lib/idn.ts`.

| Release | Already in app | P1 bullets | P2 bullets | P3 bullets | Does not apply on a phone | All bullets |
|---|---:|---:|---:|---:|---:|---:|
| 1.24.0 | 1 | 3 | 23 | 16 | 58 | 101 |
| 1.23.0 | 27 | 3 | 40 | 54 | 55 | 179 |
| 1.22.2 | 11 | 0 | 4 | 13 | 10 | 38 |
| 1.22.1 | 2 | 1 | 13 | 5 | 15 | 36 |
| 1.22.0 | 6 | 3 | 12 | 26 | 17 | 64 |
| 1.21.3 | 21 | 1 | 17 | 35 | 18 | 92 |
| 1.21.2 | 11 | 4 | 10 | 6 | 42 | 73 |
| 1.21.1 | 19 | 0 | 0 | 5 | 12 | 36 |
| Total | 98 | 15 | 119 | 160 | 227 | 619 |

I grouped related entries across releases. Each release bullet appears once, with its source line and the status of its group. The WEB text follows the release notes, with credits shortened and broken punctuation repaired. The web code reference identifies the implementation or the nearest place to start tracing it. A checked row means I found a native counterpart for the phone behaviour. Check those on a device before closing. An unchecked row includes partial implementations and cases where the source does not establish parity. P1 means a trust, account-boundary, delivery or data-loss risk to verify first. P2 concerns workflow or correctness. P3 covers convenience, smaller differences and presentation.

Start with these eight risks. A counterpart in a web advisory alone does not establish a native vulnerability.

- Saving Sieve text and preserving the server's managed rules are separate checks. The native quick-rule entry starts with a sender. Also test editing an existing rule and switching vacation on and off.
- Check spam verdicts and sender authentication independently. The native fix for #196 changes which spam header wins. It does not establish whether the sender could have supplied the winning header.
- Compare the organizer against the stored meeting before cancellation. Verify which login owns a pending edit, receipt or delayed action after switching accounts.
- Delete a selection spanning Inbox, Trash and another folder, including one message with several memberships. Check each resulting mailbox ID. Exercise data-protection rules on quick reply and scheduled send as well as Compose.

The six December phone choices are covered under Compose, Calendar, Contacts and Files. The companion token-and-component-audit.md gives the side-by-side interaction details. Send and Upload are already in the respective headers. The largest layout changes are the folded reply pane and a continuous day list under the week strip.

## Findings

### Security, account boundaries and sign-in

- [x] **Sieve string and comment handling** (implemented in `4f6c3ead`)
  - What WEB does (lib/sieve/strings.ts:83)
    - A crafted mail subject could become live Sieve code after **Create rule**, discarding or redirecting all incoming mail. A filter rule made from a received message could change other parts of the user's server-side filter script the next time the filters were saved. Values are now written on one line, and the script's marked sections are only read where they stand as comments of the script itself. Affects 1.22.0 to 1.23.0 (GHSA-r8v3-4qf2-r9vw) (CHANGELOG.md:56, 1.24.0)
  - What RN does (src/lib/sieve/scan.ts, src/lib/sieve/generator.ts, src/lib/sieve/parser.ts) Sieve string values are sanitized to single lines, and marked sections are scanned strictly as top-level script comments. Unit-tested in `src/lib/__tests__/sieve-safety.test.ts`.

- [x] **Trusted spam and AI headers** (implemented in `2512c4f2`)
  - What WEB does (lib/email-headers.ts:367)
    - Spam and AI verdict headers count only when they stand above the receiving server's own Received line. A sender could put a green AI verdict on their own mail with an `X-Spam-LLM` or `X-Spam-AI` header (#2144) (CHANGELOG.md:57, 1.24.0)
    - The AI verdict from Stalwart's `X-Spam-AI` header shows (#2106) (CHANGELOG.md:346, 1.23.0)
  - What RN does (src/lib/trusted-authserv.ts, src/lib/email-headers.ts, src/components/email/MessageHeader.tsx) Spam and AI headers only count above the receiving server's Received line, `trustedAuthservIds` is parsed from `/api/config`, `X-Spam-AI` is parsed with verdict tone, and empty explanation lines are omitted.

- [x] **Trusted authentication results** (implemented in `6c3c53e1`, `9eb56788`)
  - What WEB does (lib/email-headers.ts:174)
    - The result of a trusted server that writes it above its own Received line, such as GMX, is shown (#1841) (CHANGELOG.md:688, 1.22.0)
    - The sender check, sender logos, invitation trust and booking cards use the Authentication-Results header only when the receiving Stalwart wrote it. Headers other servers wrote, often the sender's own, give no verdict: no warning and no pass. To use the results of another server, such as a filtering gateway in front of Stalwart, Gmail or an IMAP server behind legacy-proxy, list it under "Trusted mail servers" in Admin > Server > Sender check, or in `TRUSTED_AUTHSERV_IDS`. Its results count only when they are the newest in the message (#1740) (CHANGELOG.md:753, 1.21.3)
    - The sender logo and a trusted invitation show only for messages whose authentication results were written when they arrived. The message list shows an outside sender's logo once you have opened one of the sender's messages in the same account and it passed the sender check. Mail imported from a file is marked `$imported` and never shows a brand logo, a booking card or a verified invitation (GHSA-prh8-7whf-3x6r) (CHANGELOG.md:914, 1.21.2)
  - What RN does (src/lib/email-headers.ts, src/lib/structured-mail/trust.ts, src/lib/avatar-bimi.ts, src/lib/calendar-invitation.ts) Mail lists fetch `Received` alongside `Authentication-Results`, receipt-hop and `$imported` checks apply across sender warnings, BIMI logos, invitations, and structured cards, forged headers never fall back to internal trust, and verified sender logos are scoped to the active login and cleared on logout.

- [x] **Booking card origin and external links** (to build, P2)
  - What WEB does (lib/structured-mail/trust.ts:46)
    - A card names the domain that passed the mail server's sender check ("from shop.example") and marks buttons that lead to another site "Other site". It leaves out text that names another site or holds characters a card doesn't use, and shows only in the opened message and the conversation view. Checking a large mail for a forwarded booking no longer freezes the tab (GHSA-2c3h-qq57-gjfh) (CHANGELOG.md:915, 1.21.2)
  - What RN does (src/lib/structured-mail/trust.ts:128) There is aligned sender checking. The new origin labelling, other-site marker and forwarded-content bounds need a complete equivalent.
  - Fix hint. Show the verified domain, distinguish outbound hosts and bound parsing on forwarded cards.

- [x] **Cancellation organizer check** (implemented in `85cd0fb2`)
  - What WEB does (components/email/calendar-invitation-banner.tsx:211)
    - The offer to remove a cancelled meeting appears only when the organizer sent the cancellation (CHANGELOG.md:916, 1.21.2)
  - What RN does (src/lib/calendar-invitation.ts, src/lib/calendar-cancellation.ts, src/components/email/CalendarInvitationBanner.tsx) Cancellation removal checks both `trustLevel === 'trusted'` and that the sender matches the stored meeting organizer, re-checked before removing, and displays a notice when unverified or not from the organizer.

- [x] **App lock and suspended sessions** (to build, P2)
  - What WEB does (lib/app-lock/controller.ts:104)
    - What app lock keeps while the app is locked is sealed with a post-quantum hybrid key (ML-KEM-768 with X25519), also when the app locks offline. When part of the app can't load, items are locked with the older encryption and the app says so once they open again (CHANGELOG.md:232, 1.23.0)
    - While the app lock is on, a push notification says only "New mail (account)", with no sender, subject or buttons, unless an unlocked Bulwark tab is open in this browser; where the service worker has no Web Locks it always does. Mail notifications and calendar reminders already on screen close when the app locks and when everyone signs out (GHSA-77fg-h3vg-rfr8) (CHANGELOG.md:923, 1.21.2)
  - What RN does (src/lib/screen-privacy.ts:1) The screen privacy switch has no user authentication or locked notification state (#203).
  - Fix hint. Use a platform credential gate and generic notifications while locked. The browser vault format itself is web-specific.

- [x] **Login ownership of edits and automatic actions** (implemented in `58ed46cc`)
  - What WEB does (lib/store-epoch.ts:10)
    - Every action on a message, contact, event or task goes to the login and account it was read from, or doesn't happen: Pro tabs, message windows, search preview, read receipts and unsubscribe mails, invitations, Archive, tags, drag and drop, dropped message files, contact groups and repeating events. An action on an account that isn't connected says "This account isn't connected" instead of going to another account, and a message whose From account is signed out stays in the composer (GHSA-4cgp-4pcq-4m7f) (CHANGELOG.md:911, 1.21.2)
    - Switching accounts closes an open event or task editor and drops what was typed in it. Invitations and bookings in another account's mail are answered after switching to that account, and read receipts set to "Always send" go out automatically for the active account only (CHANGELOG.md:946, 1.21.2)
  - What RN does (src/lib/store-epoch.ts, src/stores/auth-store.ts) `bumpStoreEpoch()` advances on login switches, and open editors and automatic mail actions (`ContactFormScreen`, `EventModal`, `TasksSheet`, `ReadReceiptBanner`, `UnsubscribeBanner`, `CalendarInvitationBanner`) guard saves/actions and auto-close when `isSameLoginEpoch` becomes false.

- [x] **Backend change at the same host** (already in app)
  - What WEB does
    - A second mail server on the same host is a new owner on this device: what the device kept for the first one (offline mail, outbox, local drafts) is removed at the first sign-in to the second. The same happens when a server moves from http to https, to another port or to another path (CHANGELOG.md:913, 1.21.2)
  - What RN does (src/stores/auth-store.ts:243) The app reconciles session fingerprints. src/lib/server-change.ts:60–88 clears old bodies and queued operations. Test a new backend at the same host. Spot-check on device.

- [x] **Wipe a single login** (to build, P2)
  - What WEB does (lib/sign-out-cleanup.ts:82)
    - Wiping one login from the device takes all of its notification state and keeps the app lock and do not disturb of the logins that stay. When everyone signs out, rescued drafts, the notification list and old file lists go too, and a calendar reminder's notification opens only a page of this site (GHSA-77fg-h3vg-rfr8) (CHANGELOG.md:924, 1.21.2)
  - What RN does (src/stores/auth-store.ts:166) Full logout clears feature data. Single-login cleanup must also cover queued actions, shared push state and badges.
  - Fix hint. Audit removal by registry ID and cancel only that login's notifications, tracking and offline operations.

- [x] **OAuth issuer binding** (to build, P2)
  - What WEB does (lib/oauth/discovery.ts:23)
    - A refresh token is renewed and revoked only at the server that issued it, and a sign-in to a server the user typed is renewed there and nowhere else. Turning off custom servers (`allowCustomJmapEndpoint`), or removing a server from the server list, signs its users out at their next renewal (GHSA-xfhq-ghjr-5mvf) (CHANGELOG.md:907, 1.21.2)
    - Single sign-on completes only with the provider it was sent to: the issuer a provider names in its answer is checked against the issuer its metadata names, and a callback that repeats its code, state or issuer is refused. The desktop app shows the password page in the system browser for a typed server whose metadata names another issuer (GHSA-xfhq-ghjr-5mvf) (CHANGELOG.md:908, 1.21.2)
  - What RN does (src/lib/oauth-native.ts:295) Native retains a token endpoint but rediscovers revocation metadata at :366. State and origin checks alone cannot prove issuer continuity.
  - Fix hint. Bind issuer, discovery and exchange to the initiating login. Verify refresh and revocation targets after rediscovery.

- [x] **Session length** (already in app)
  - What WEB does
    - The maximum session length is enforced by the server too. Past it, every route that uses the stored sign-in refuses it (mail, files, push, settings sync, the account archive, plugin approval requests), renewing a provider token is refused, and office editors opened in that session stop working, also in a browser left open or closed without signing out. Sessions from before the update count from when the server first enforced the limits (GHSA-c4wh-3943-pqfr) (CHANGELOG.md:906, 1.21.2)
  - What RN does (src/lib/session-limits.ts:43) The device already computes idle and maximum deadlines. Check an expired session after backgrounding. Spot-check on device.

- [x] **Rejected credentials** (already in app)
  - What WEB does
    - Safari signs out too after the mail server refuses the password, and the app waits before asking again when the mail server answers 429 (#1966) (CHANGELOG.md:325, 1.23.0)
    - After the mail server refuses the password, for example after a password change, an open tab stops sending requests for a minute, so the server doesn't ban the browser's address (#1966) (CHANGELOG.md:484, 1.22.2)
  - What RN does (src/stores/auth-store.ts:1417) A credential refusal takes the authentication failure path, distinct from a network retry. Revoke a password on an active device. Spot-check on device.

- [x] **Returning to SSO** (already in app)
  - What WEB does
    - With only SSO on the login page, "Sign in again" on an account that signed in with a password opens the password form with its name filled in and the cursor in the password field, where password sign-in is still allowed (#2019) (CHANGELOG.md:326, 1.23.0)
    - "Sign in again" on the login page starts SSO when only SSO is allowed (#1934) (CHANGELOG.md:483, 1.22.2)
  - What RN does (src/stores/auth-store.ts:827) The sign-in path probes webmail and reuses the saved web origin (ee2b219f). Try an OAuth-only account. Spot-check on device.

- [x] **Concurrent token renewal and retry** (already in app)
  - What WEB does
    - An OAuth sign-in survives a reload while its token renewal is rate limited, "Remember me" follows the account signed in through the identity provider, and switching to an account that can't connect stays on the current one (CHANGELOG.md:328, 1.23.0)
    - An extra account whose session can't be restored stays in the account list with "Sign in again" and keeps its offline mail. A mail server outage no longer signs it out (#1444) (CHANGELOG.md:684, 1.22.0)
    - An access token that ran out, for example while the app was in the background, is renewed before the next request or upload goes out. A burst of refused requests could get the address banned at the mail server (#1720) (CHANGELOG.md:818, 1.21.3)
  - What RN does (src/api/jmap-client.ts:618) The client adopts refreshed credentials and retries transient discovery through src/lib/session-recovery.ts:65. Check a sleeping secondary login under throttling. Spot-check on device.

- [x] **iOS push previews after renewal** (already in app)
  - What WEB does
    - Paired iPhones keep showing the sender and preview in notifications after their access token renews (#2002) (CHANGELOG.md:329, 1.23.0)
  - What RN does (plugins/ios-push/Jmap.swift:52) iOS reads sender, subject and preview after renewal. The native refresh encoding fix merged in 87a52c41. Check a paired iPhone after token rotation. Spot-check on device.

- [x] **Server request limits** (already in app)
  - What WEB does
    - Requests to the mail server keep to its limit of parallel requests, and what you wait for goes ahead of background work and downloads. A request the server refused for that limit is sent again instead of being lost (CHANGELOG.md:332, 1.23.0)
  - What RN does (src/api/jmap-client.ts:193) Request slots survive reload. Secondary login calls have limits too (src/api/unified-inbox.ts:158). Check a four-slot server. Spot-check on device.

- [x] **Connection recovery** (already in app)
  - What WEB does
    - A request that never reached the server says the server isn't answering, in your language, and a lost connection shows within 30 seconds (CHANGELOG.md:333, 1.23.0)
  - What RN does (src/lib/session-recovery.ts:24) Discovery errors can enter reconnect and retry. Check wording after a captive portal and a refused network connection. Spot-check on device.

- [x] **Cold-start privacy** (already in app)
  - What WEB does
    - With "No third-party traffic" on, a cold start waits for the full policy before turning Web Push on or off (#2128) (CHANGELOG.md:402, 1.23.0)
  - What RN does (src/stores/policy-store.ts:407) Pending config blocks third-party traffic. src/components/SenderAvatar.tsx:68,108 consults it. Check a cold login while retrieval is delayed. Spot-check on device.

- [x] **Cached policy during token throttling** (already in app)
  - What WEB does
    - The policy stops checking app tokens after 20 refused ones per 15 minutes across all clients, and never checks a value that can't be a token. Past the limit, a token the webmail has seen work in the last hour still gets the full policy; any other token gets "try again later" (503), so the app keeps the policy it has instead of falling back to the public one (GHSA-gccm-j6rm-xjmf) (CHANGELOG.md:927, 1.21.2)
  - What RN does (src/stores/policy-store.ts:339) Policy caching retains the restricted push answer on incomplete policy. Check a transient token-check refusal. Spot-check on device.

- [x] **Masked addresses** (already in app)
  - What WEB does
    - Settings > Security lists your masked addresses on servers that offer them, such as Stalwart Enterprise and Inbuxa. You can create one, copy it, give it a description, turn it off so new mail to it is rejected, or delete it for good (#1534) (CHANGELOG.md:1031, 1.21.1)
    - Masked addresses are hidden on Stalwart Community instead of saying "not allowed" (#1624), and a masked address can be created without a description (#1641) (CHANGELOG.md:975, 1.21.2)
  - What RN does (src/api/masked-email.ts:38) The masked address API recognises enterprise-only failures. Check list and hide behaviour on both editions. Spot-check on device.

- [x] **Account encryption settings** (already in app)
  - What WEB does
    - The account security settings also work on Inbuxa servers (#1522) (CHANGELOG.md:1032, 1.21.1)
    - Encryption at rest turns on as Enabled, without the AES-128 and AES-256 choice that Stalwart 1.0.3 no longer has (CHANGELOG.md:257, 1.23.0)
    - Adding a public key and turning on encryption at rest work on Stalwart 1.0.2 and later, and the key in use is named in your language (#1708) (CHANGELOG.md:822, 1.21.3)
  - What RN does (src/api/account-security.ts:419) Native supports Enabled and the alternate cipher dialect and remembers enablement. Check both server shapes and key labels. Spot-check on device.

- [ ] **Masked address domain** (to build, P3)
  - What WEB does (components/settings/masked-addresses-section.tsx:24)
    - A new masked address can be created on a domain you choose (#1703) (CHANGELOG.md:657, 1.22.0)
  - What RN does (src/api/masked-email.ts:38) Masked addresses exist without a selectable creation domain.
  - Fix hint. Offer permitted domains and preserve the default when only one is usable.

- [x] **App passwords on a restricted grant** (to build, P2)
  - What WEB does (stores/account-security-store.ts:218)
    - App passwords can be created on Stalwart 1.2 when the sign-in token holds less than the account (#1853) (CHANGELOG.md:686, 1.22.0)
  - What RN does (src/api/account-security.ts:651) Creation issues one request with buildCreateBody (:246) and throws on the first refusal.
  - Fix hint. Port the bounded retry that disables only explicitly refused permissions from stores/account-security-store.ts:218–268.

- [ ] **Mail setup username** (to build, P3)
  - What WEB does (components/settings/mail-apps-setup.tsx:60)
    - The username for setting up mail apps shows the account address instead of %EMAILADDRESS% (#1633) (CHANGELOG.md:976, 1.21.2)
  - What RN does (src/components/settings/AccountSecuritySettings.tsx:691) The security UI and JMAP account identifiers serve different purposes.
  - Fix hint. Show the login address in client setup, preserving the opaque account ID only for API calls.

- [ ] **Password reset link** (to build, P3)
  - What WEB does (lib/admin/types.ts:389)
    - With "Forgot password URL" in Admin > Branding, or `LOGIN_FORGOT_PASSWORD_URL`, the login page shows a "Forgot your password?" link under the password field (#1763) (CHANGELOG.md:809, 1.21.3)
  - What RN does (src/screens/LoginScreen.tsx:558) No operator-provided password reset link in native sign-in.
  - Fix hint. Read a validated recovery URL from webmail configuration and open it externally.

- [ ] **Two-step sign-in errors** (to build, P3)
  - What WEB does (lib/oauth/answer-summary.ts:9)
    - When the mail server refuses a sign-in before checking the two-step code, the login page says so instead of calling the code wrong (#1750) (CHANGELOG.md:819, 1.21.3)
  - What RN does (src/lib/totp-login.ts:1) The two-step path needs separate feedback for refusal before the code check.
  - Fix hint. Keep the server's first-stage error separate from an invalid-code response.

- [ ] **Returning accounts** (to build, P3)
  - What WEB does (lib/signed-out-choices.ts:26)
    - Saved accounts on the sign-in page show as rows, and its warnings are plain text instead of yellow (CHANGELOG.md:264, 1.23.0)
  - What RN does (src/screens/LoginScreen.tsx:624) Native uses its own login prompts and refusal treatment.
  - Fix hint. Use simple saved-account rows and inline warnings while retaining accessibility labels.

### Mail lists, folders, search and conversations

- [ ] **Sidebar rows and counts** (to build, P3)
  - What WEB does (components/layout/sidebar.tsx:1244)
    - The mail sidebar has a new look: folders are rounded rows with the open one tinted, unread counts are small badges, and section headings are quieter with their buttons showing on hover (CHANGELOG.md:71, 1.24.0)
  - What RN does (src/components/SidebarDrawer.tsx:164) The drawer has counts and row state but its grouping and row treatment differ.
  - Fix hint. Use rounded active rows, compact unread counts and the straight section separators from 1a4371f65. Keep touch actions reachable.

- [x] **Unified mailbox default** (implemented in `1e7b9cfa`)
  - What WEB does (stores/settings-state.ts:823)
    - Unified Inbox and the other unified views hold the accounts of every signed-in login by default, not only the active one's (#2179) (CHANGELOG.md:73, 1.24.0)
  - What RN does (src/stores/settings-store.ts:516) Cross-login unified views default to false.
  - Fix hint. Default to true and respect explicit false as in stores/settings-migrations.ts:220–222.

- [ ] **Folder total default** (to build, P3)
  - What WEB does (stores/settings-state.ts:847)
    - For new users the folder list shows only unread counts; "Show total message count" in Settings > Appearance adds the totals (CHANGELOG.md:263, 1.23.0)
  - What RN does (src/stores/settings-store.ts:512) Folder totals default to true.
  - Fix hint. Default to unread only for new installs. Retain the existing explicit preference.

- [ ] **All accounts in the account picker** (to build, P3)
  - What WEB does (components/layout/account-switcher.tsx:96)
    - With the unified mailbox spanning accounts and more than one account signed in, "All accounts" heads the account menu. It lists the folders of every account as one in the sidebar, in place of the account's own, and picking an account goes back to its folders (CHANGELOG.md:273, 1.23.0)
  - What RN does (src/screens/UnifiedInboxScreen.tsx:116) Unified views exist outside the account picker.
  - Fix hint. Offer All accounts in the picker when spanning logins and return to the last individual view predictably.

- [ ] **Shared inbox exclusions** (to build, P3)
  - What WEB does (stores/settings-state.ts:854)
    - Under "Include group inboxes" in the unified mailbox settings, single shared mailboxes can be left out of the unified mailbox. They stay in the sidebar (#962) (CHANGELOG.md:650, 1.22.0)
  - What RN does (src/api/unified-inbox.ts:743) Groups are included as a set.
  - Fix hint. Persist per-login exclusions and apply them to all unified role queries and counts.

- [ ] **Team assignment, notes and filters** (deferred epic, P2: requires Team Mailboxes backend policy UI, hidden backing folder, multi-assignee lane, @mention push routing; tracked as product call for next release)
  - What WEB does (lib/team-mailboxes/policy.ts:14)
    - Assign opens as a popover at its button and assigns on the click, and the team filters show in the unified mailbox too (CHANGELOG.md:75, 1.24.0)
    - Members of a shared group mailbox can write notes for the team beside a message, mention each other with @, assign messages and mark them done, with Open, Assigned to me, Mentions me and With notes filters. A message can be assigned to several people; who has it shows under the subject with Assign and Done, a note line sits above the reply box, and mentioning someone in a note assigns the message to them. A mention reaches the member as a notification, also as a push. Admins turn it on under Admin > Team mailboxes, for everyone or per domain or group. Notes are kept in a "Team notes" folder of the group mailbox that Bulwark doesn't list. The Team inbox plugin steps back once it is on (CHANGELOG.md:642, 1.22.0)
  - What RN does (src/screens/EmailThreadScreen.tsx:1539) Shared mail works without the team note lane, assignment state or team filters.
  - Fix hint. Gate on policy, hide the backing folder, add private notes, assignment, Done and four filters including unified. Handle multiple assignees and route mentions only to their recipient.

- [ ] **Overflow and selection in tabs** (to build, P3)
  - What WEB does (components/email/message-list-tabs.tsx:28)
    - The tab row has scroll buttons when the tabs don't fit, and keeps the picked tab in view (CHANGELOG.md:88, 1.24.0)
    - Category tab unread counts update after deleting, archiving, marking read and Undo (#1891) (CHANGELOG.md:579, 1.22.1)
  - What RN does (src/screens/EmailListScreen.tsx:1700) The native list has selection controls and filters but no corresponding category tab strip.
  - Fix hint. Add a scrollable active category strip and refresh counts on every mutation if categories are enabled.

- [ ] **Shared mailbox picture** (to build, P3)
  - What WEB does (lib/shared-account-picture.ts:15)
    - A shared account can have its own icon or picture: right-click it in the sidebar and choose "Change icon or image…". It is saved as a contact in a shared address book, so everyone who has that book sees it; without a writable shared book it goes to your own and only you see it (CHANGELOG.md:94, 1.24.0)
  - What RN does (src/components/SidebarDrawer.tsx:443) Account order exists without shared picture editing.
  - Fix hint. Read a shared icon contact, choose a writable book and explain when the choice is private.

- [ ] **Shared mailbox ordering** (to build, P3)
  - What WEB does (lib/shared-mail-order.ts:9)
    - Shared accounts can be put in any order by dragging them in the Shared section, or with Move up and Move down in an account's menu. The order is saved per login and syncs with your other settings. Until you change it, they stay alphabetical (CHANGELOG.md:955, 1.21.2)
  - What RN does (src/components/SidebarDrawer.tsx:85) Move up/down and ordering exist with a local key, absent from the shared settings names.
  - Fix hint. Sync per-login order with stable IDs. Retain menu reordering on touch.

- [ ] **Favourite folders and aliases** (to build, P3)
  - What WEB does (lib/favorite-folders.ts:10)
    - "Add to Favourites" in a folder's menu pins the folder under Favourites at the top of the folder list, without moving it (#1965) (CHANGELOG.md:463, 1.22.2)
    - "Rename favourite…" gives a favourite its own name while the folder keeps its own, and the Scheduled view can be a favourite (#2027) (CHANGELOG.md:280, 1.23.0)
  - What RN does (src/components/SidebarDrawer.tsx:724) Folder rename changes the mailbox. Favourites with independent names are missing.
  - Fix hint. Persist a favourite ID and optional alias per account and expose Pin, Rename favourite and Remove.

- [ ] **Named searches** (to build, P3)
  - What WEB does (stores/settings-state.ts:133)
    - "Save search" in advanced search keeps a search under Saved searches, where it can be renamed, updated and deleted. Saved searches sync per account (#1827) (CHANGELOG.md:464, 1.22.2)
  - What RN does (src/stores/search-history-store.ts:1) History is transient recall, without named sidebar searches.
  - Fix hint. Store query, filter and scope together, allow reopening, editing and removal.

- [ ] **Date grouping** (to build, P3)
  - What WEB does (components/email/list-date-group-header.tsx:7)
    - "Group by date" in Settings > Message list, or in the ⋮ menu above the list, splits the list into Today, Yesterday, a weekday for the rest of the week, Last week, Last month and Older. Clicking a header folds its group, and j and k skip a folded group. Pinned threads sit under their own header above the dates. It is off by default and applies while the list is sorted by date (CHANGELOG.md:952, 1.21.2)
  - What RN does (src/screens/EmailListScreen.tsx:698) Thread grouping lacks date dividers.
  - Fix hint. Add the date-grouping preference and insert local-day boundaries after sorting and threading.

- [ ] **Distinct account colours** (to build, P3)
  - What WEB does (lib/cvd-palette.ts:13)
    - Each account gets a colour no other account has, and none gets red. With colour-blind-safe colours on, the account dots use that palette (#1968) (CHANGELOG.md:468, 1.22.2)
  - What RN does (src/lib/avatar-utils.ts:3) Account colours use an address-based palette that can collide.
  - Fix hint. Allocate unused non-red swatches first and handle the colour-blind palette.

- [ ] **Conversation layout on phones** (to build, P3)
  - What WEB does (components/mail/mail-phone-conversation.tsx:72)
    - On a phone the messages of a conversation show as rows instead of cards, the reply buttons stay on one row, and search is one row instead of a title over a second search bar (CHANGELOG.md:249, 1.23.0)
  - What RN does (src/components/email/ThreadMessageCard.tsx:96) Each message still has a card and three labelled inline actions. Search and reader layout differ.
  - Fix hint. Use continuous rows, keep replies on a single accessible row and collapse the search title into the search bar.

- [x] **Delete mixed search results** (implemented in `b0ec64bc`)
  - What WEB does (lib/delete-messages.ts:26)
    - Delete destroys only the messages that are themselves in Trash or Junk and moves the rest to Trash with Undo. A message that is also kept in another folder is taken out of Trash instead of destroyed. The question before deleting a conversation row asks about that conversation and says how many messages "Delete forever" takes (CHANGELOG.md:250, 1.23.0)
    - Deleting from a search across all folders no longer depends on the folder browsed before the search (#2175) (CHANGELOG.md:146, 1.24.0)
  - What RN does (src/lib/delete-messages.ts, src/stores/email-store.ts, src/api/unified-inbox.ts, src/screens/EmailListScreen.tsx, src/screens/EmailThreadScreen.tsx, src/screens/UnifiedInboxScreen.tsx) Deletes partition by each message's own mailbox membership (`forever`, `leave` only when viewing that Trash/Junk folder and another folder holds a copy, or `trash`), cross-folder search ignores the previously browsed folder, and confirmation prompts show the exact irreversible destroy count.

- [x] **Accurate destructive action counts** (to build, P2)
  - What WEB does (lib/empty-folder-text.ts:8)
    - The delete question and its toast count what is deleted, and a delete across two accounts whose second part fails keeps Undo for the first (#2174, #2173) (CHANGELOG.md:147, 1.24.0)
    - The Empty Trash question counts the messages of the account on screen (#2214) (CHANGELOG.md:148, 1.24.0)
  - What RN does (src/components/SidebarDrawer.tsx:676) Empty folder warns generically. List confirmation uses selected IDs and separate cross-account calls.
  - Fix hint. Use current owner totals and actual outcomes. Keep Undo for successful groups if a later group fails.

- [x] **Conversation actions and scope** (to build, P2)
  - What WEB does (components/mail/use-reader-conversation.ts:18)
    - Report spam in the reader toolbar of an open conversation moves the whole conversation (#2178) (CHANGELOG.md:145, 1.24.0)
    - Archive, spam, pin, tag, move, delete and the cursor keys act on every message a conversation row holds, in folders and in search results. Drafts stay out of these actions, Sent copies stay in Sent on Archive, and the app says why when nothing is left to act on (CHANGELOG.md:251, 1.23.0)
    - "Move conversation to…" in the reader's More menu moves the whole conversation (CHANGELOG.md:279, 1.23.0)
    - "Delete conversation" in the reader's More menu deletes every message of the conversation (#1885) (CHANGELOG.md:559, 1.22.1)
  - What RN does (src/screens/EmailThreadScreen.tsx:639) Reader delete, archive, spam and move target the active item (:667,680,733). Row selection expands loaded members only (src/lib/thread-utils.ts:154).
  - Fix hint. Resolve full thread IDs under the correct account. Keep drafts and sent copies out where required, expose conversation Move and Delete, and explain empty targets.

- [x] **Complete thread selection** (to build, P2)
  - What WEB does (components/email/use-selection-batch-actions.ts:55)
    - Unstarring a conversation row takes the star off every message in it (#1985) (CHANGELOG.md:339, 1.23.0)
    - Tagging a conversation from its row tags every message in it (#460) (CHANGELOG.md:775, 1.21.3)
    - Marking a conversation read or unread from its row marks every message in it (#1683) (CHANGELOG.md:828, 1.21.3)
  - What RN does (src/screens/EmailListScreen.tsx:1092) Bulk read and star use the expanded loaded set (:1110–1139). Unloaded members and mixed star state can diverge.
  - Fix hint. Resolve every member, remove stars consistently and apply tag/read changes across pages.

- [ ] **Single-message actions in a conversation** (to build, P3)
  - What WEB does (components/email/conversation-message-menu.tsx:42)
    - Deleting a single message from its menu in a conversation keeps the rest of the conversation open (#2124) (CHANGELOG.md:340, 1.23.0)
    - Each message of a conversation has View source in its menu (#1842) (CHANGELOG.md:690, 1.22.0)
    - A single message of a conversation can be exported as .eml from its menu and dragged out as a file (#2199) (CHANGELOG.md:96, 1.24.0)
  - What RN does (src/components/email/ThreadMessageCard.tsx:99) Each card offers replies. The screen owns source and EML export (src/screens/EmailThreadScreen.tsx:1127–1141).
  - Fix hint. Pass the individual member into a menu for export, source and delete. Leave siblings visible after deletion.

- [ ] **Copy between mailboxes** (to build, P2)
  - What WEB does (components/email/move-to-dialog.tsx:41)
    - "Copy to" in the message menu copies a message to another folder or a shared mailbox (#1888) (CHANGELOG.md:558, 1.22.1)
    - In the unified inbox, Move to moves another account's message within that account and lists that account's folders under its address. Messages of several accounts can't be moved together with Move to; to move a message into another account, drag it onto that account's folder in the sidebar (CHANGELOG.md:945, 1.21.2)
  - What RN does (src/screens/UnifiedInboxScreen.tsx:450) Unified actions have scoped targets but the full within-owner Move and Copy picker is absent.
  - Fix hint. Open destinations for each source and offer Copy without removing source membership.

- [ ] **Cross-account batches** (to build, P2)
  - What WEB does (stores/email/source-batches.ts:13)
    - Moving a large selection to another account no longer loses its last messages as not sent (CHANGELOG.md:360, 1.23.0)
  - What RN does (src/stores/email-store.ts:2089) A cross-account path moves selected targets. Large copies need explicit completeness checks.
  - Fix hint. Page copies under set/get limits, verify every created ID and delete only confirmed sources.

- [x] **Unified Trash deletion** (already in app)
  - What WEB does
    - Mail selected in the unified Trash is deleted for good instead of moved to the Trash again (#1738). Empty Trash keeps going past a message the server refuses, keeps the messages it didn't delete, and updates the counts (#1773) (CHANGELOG.md:836, 1.21.3)
  - What RN does (src/screens/UnifiedInboxScreen.tsx:452) The trash role and per-item Trash check drive permanent deletion. Verify one unified Trash selection. Spot-check on device.

- [x] **Shared Trash** (already in app)
  - What WEB does
    - "Empty trash (all accounts)" also empties the Trash of shared accounts you may delete from, and names the shared accounts it empties and the ones it keeps (#1738) (CHANGELOG.md:784, 1.21.3)
  - What RN does (src/api/unified-inbox.ts:743) The empty-role query can include shared IDs with group inclusion. Check a shared Trash with write permission. Spot-check on device.

- [ ] **Counts for unified folders** (to build, P3)
  - What WEB does (lib/folder-counts.ts:10)
    - All Trash and All Junk show no count when no account's Trash or Junk shows one (#1691) (CHANGELOG.md:785, 1.21.3)
  - What RN does (src/components/SidebarDrawer.tsx:123) Counts are hidden by zero/total preference. Unified role visibility should reflect participating folders.
  - Fix hint. Suppress aggregate counts when none of the underlying roles would show one.

- [x] **Empty a custom folder** (to build, P2)
  - What WEB does (components/mail/use-folder-actions.ts:38)
    - A folder you created has "Empty folder…" in its menu. It moves every message in it to the Trash, or deletes them for good if you chose permanent deletion (#1785) (CHANGELOG.md:783, 1.21.3)
  - What RN does (src/components/SidebarDrawer.tsx:670) Empty uses permanent deletion wording and API.
  - Fix hint. Add a separate user-folder operation that moves to Trash. Keep destructive emptying limited to Trash and Junk.

- [ ] **Unsubscribed folders** (to build, P3)
  - What WEB does (stores/settings-state.ts:848)
    - "Hide unsubscribed folders" in Settings > Folders & tags takes folders you unsubscribed from, here or in another app such as Thunderbird, out of the sidebar. Each folder can be shown or hidden there, and "Hide from sidebar" is in the folder menu (#1398) (CHANGELOG.md:651, 1.22.0)
  - What RN does (src/components/SidebarDrawer.tsx:164) The tree has no hide-unsubscribed preference.
  - Fix hint. Filter unsubscribed rows while keeping ancestors of visible children.

- [ ] **Folder list batching** (to build, P3)
  - What WEB does (components/layout/sidebar.tsx:1244)
    - A folder list with hundreds of folders renders in batches (#1941) (CHANGELOG.md:492, 1.22.2)
  - What RN does (src/components/SidebarDrawer.tsx:226) The folder tree renders row controls per node.
  - Fix hint. Virtualise expanded rows and keep scroll position through count refreshes.

- [ ] **Account-scoped refreshes** (to build, P2)
  - What WEB does (stores/email/folder-list.ts:29)
    - A folder list whose last state belongs to another account is loaded anew instead of caught up (#2172) (CHANGELOG.md:155, 1.24.0)
    - Switching accounts no longer leaves the previous account's list, counts, search, folders, sender addresses or reminders on the new one, also when their answers arrive late (CHANGELOG.md:353, 1.23.0)
    - The Unified Inbox no longer shows another login's mail after a quick account switch (#1964) (CHANGELOG.md:486, 1.22.2)
  - What RN does (src/stores/email-store.ts:638) Scoped row IDs exist. Refreshes, quick account swaps and folder state reuse also need login and server guards.
  - Fix hint. Key pending queries, folder state, counts and search by login plus account. Discard out-of-order results.

- [ ] **Counts after batch changes** (to build, P2)
  - What WEB does (stores/email/counters.ts:26)
    - Folder, tag and unread counts stay right when a batch moves, deletes, reports as spam or marks read several messages of one conversation (CHANGELOG.md:354, 1.23.0)
    - A move, delete, submission or dismissal the server refused, wholly or in part, shows as an error with the server's reason, instead of as done (CHANGELOG.md:355, 1.23.0)
    - Marking many messages as read updates the open message, keeps its error message after you move on, and stays with the account it started in (#1656, #1689). Undoing a tag change brings the folders' unread counts back (#1700) (CHANGELOG.md:833, 1.21.3)
  - What RN does (src/screens/EmailListScreen.tsx:1110) Bulk operations surface failures, but successful subsets, current detail and count reconciliation need one result path.
  - Fix hint. Apply returned successes only, refresh affected owners and keep a per-item retry list.

- [x] **Reader actions after leaving a filter** (already in app)
  - What WEB does
    - A tag set from the reader sticks on a message that isn't in the loaded list (#2092) (CHANGELOG.md:344, 1.23.0)
    - Delete works on the open message after the Unread filter dropped it from the list (#1958) (CHANGELOG.md:487, 1.22.2)
  - What RN does (src/screens/EmailThreadScreen.tsx:588) Keyword and delete actions receive the open email, including when filtered out of the list. Test a newly read item in Unread. Spot-check on device.

- [x] **Refill short lists** (to build, P2)
  - What WEB does (components/email/email-list.tsx:221)
    - The message list loads the next page when deleting or moving messages one at a time leaves it empty (#2036) (CHANGELOG.md:336, 1.23.0)
    - The open folder loads again after a rate-limit pause, and a list that fails to load offers Retry (#2104) (CHANGELOG.md:337, 1.23.0)
  - What RN does (src/screens/EmailListScreen.tsx:2098) Pagination follows list scrolling, while session retry alone cannot refill a short page after removals.
  - Fix hint. Request the next page when the viewport underfills. Retry a throttled active folder and show recovery on failure.

- [x] **Reader paging** (already in app)
  - What WEB does
    - Next and Previous in the reader step through the rows the list shows, as j and k do (#1904) (CHANGELOG.md:343, 1.23.0)
  - What RN does (src/lib/viewer-pages.ts:30) The pager follows one page per thread or explicit list IDs. Check Next and Previous on collapsed conversations. Spot-check on device.

- [x] **Read state on reply** (to build, P2)
  - What WEB does (lib/replied-thread.ts:22)
    - Replying marks the conversation's earlier unread messages read too (#2005) (CHANGELOG.md:341, 1.23.0)
    - A message you reply to or forward is marked as read, also when messages are never marked as read on opening. Turn this off with "Mark as read after replying or forwarding" in Settings > Reading (#1756) (CHANGELOG.md:760, 1.21.3)
  - What RN does (src/screens/ComposeScreen.tsx:3024) The reply path sets answered or forwarded. Opening a conversation handles read state independently.
  - Fix hint. Mark the source and earlier unread members seen after a successful reply even under manual read.

- [ ] **Draft markers** (to build, P3)
  - What WEB does (lib/reply-drafts.ts:11)
    - A conversation where you started a reply shows Draft in the list (#1798) (CHANGELOG.md:773, 1.21.3)
    - A conversation whose draft is in Trash loses its draft marker, and the draft is no longer offered on its message (#1950) (CHANGELOG.md:488, 1.22.2)
  - What RN does (src/lib/reply-draft-resume.ts:1) Reply restoration exists. Row markers need a live draft outside Trash.
  - Fix hint. Join by account and thread, remove the badge immediately after trash or send and resume only a live draft.

- [x] **Resume a reply** (already in app)
  - What WEB does
    - A reply draft shows on its message, and Reply opens it (#1937) (CHANGELOG.md:493, 1.22.2)
  - What RN does (src/screens/EmailThreadScreen.tsx:747) Reply resolves resumable draft IDs. Reopen a reply after navigating away. Spot-check on device.

- [ ] **Open only the selected message** (to build, P3)
  - What WEB does (stores/settings-state.ts:909)
    - "Show the whole conversation" in Settings > Reading, turned off, opens only the message you click, without the rest of its conversation (CHANGELOG.md:277, 1.23.0)
  - What RN does (src/screens/EmailThreadScreen.tsx:1483) Threading and reading a whole conversation aren't independent.
  - Fix hint. Add a separate reading preference to open a single member without changing list grouping.

- [ ] **Reply and forward history** (to build, P3)
  - What WEB does (components/email/own-response-banner.tsx:13)
    - A message you answered says so above it: "You replied to this message on <date>" or "You forwarded this message on <date>" (#2081) (CHANGELOG.md:278, 1.23.0)
  - What RN does (src/components/email/MessageHeader.tsx:183) Header dates are message dates.
  - Fix hint. Resolve sent replies and forwards and show the latest response date above the source.

- [ ] **Multiple undo actions** (to build, P3)
  - What WEB does (lib/undo-deck.ts:7)
    - Undo toasts gather into one deck. Hover it, tap it on a phone, or reach it with Alt+Shift+N and Shift+Tab, and it fans out so any of the last 10 actions can be undone on its own; Ctrl+Z still undoes the newest first (#1865) (CHANGELOG.md:275, 1.23.0)
  - What RN does (src/components/UndoSnackbar.tsx:163) Undo is presented as an individual bar.
  - Fix hint. Keep independently timed undo entries and expand the stack on tap.

- [ ] **Toasts during quick reply** (to build, P3)
  - What WEB does (lib/toast-placement.ts:19)
    - Toasts stay where they are unless the quick reply box is in use, the same notice twice in a row shows once, and a toast you click keeps its countdown (#1976, #1977) (CHANGELOG.md:349, 1.23.0)
  - What RN does (src/stores/toast-store.ts:1) Native toast state is separate from quick-reply focus.
  - Fix hint. Deduplicate equal notices and lift only when the reply input is active.

- [x] **Departing row motion** (already in app)
  - What WEB does
    - Mail and files that you delete, archive, move or restore fade out where they were while the rows below close up, and come back on Undo. Reduce motion turns this off (#1734) (CHANGELOG.md:771, 1.21.3)
  - What RN does (src/lib/departures.ts:1) Departing rows have a shared animation model. Check mail and Files with reduced motion. Spot-check on device.

- [x] **Touch swipe and scroll locking** (already in app)
  - What WEB does
    - Message rows can be swiped on a touch screen at any width, such as a tablet in landscape (#1831) (CHANGELOG.md:648, 1.22.0)
    - Swiping a mail row holds the list still on touch screens (#1747) (CHANGELOG.md:835, 1.21.3)
  - What RN does (src/screens/EmailListScreen.tsx:465) Swipe interactions use a locked scrolling list (src/components/SwipeLockedFlatList.tsx:1). Check a wide touch device. Spot-check on device.

- [x] **Refresh in place** (already in app)
  - What WEB does
    - Refresh updates the list in place instead of blanking it (#1716), and switching folders shows placeholder rows instead of a spinner (CHANGELOG.md:829, 1.21.3)
  - What RN does (src/stores/email-store.ts:1371) The list keeps existing rows through refresh and filter transitions. Check focus and position during pull to refresh. Spot-check on device.

- [x] **Trash and Junk search** (already in app)
  - What WEB does
    - `in:trash` and `in:junk` in global search show only mail from that folder, and skip accounts without one (#1855) (CHANGELOG.md:693, 1.22.0)
  - What RN does (src/lib/global-search/filters.ts:62) Explicit Trash and Junk override the usual exclusions. Check both operators. Spot-check on device.

- [ ] **Untagged filter** (to build, P3)
  - What WEB does (lib/global-search/query-parser.ts:12)
    - "No tags" in the search filters, or `is:untagged` in global search, finds mail without tags (CHANGELOG.md:776, 1.21.3)
  - What RN does (src/lib/global-search/query-parser.ts:50) Folder operators exist without is:untagged.
  - Fix hint. Add a no-tags operator and advanced filter that exclude user tags without treating system flags as tags.

- [ ] **Row tag and attachment visibility** (to build, P3)
  - What WEB does (stores/settings-state.ts:699)
    - "Show tags in the list" in Settings > Message list hides the tag badges in the list (#1657) (CHANGELOG.md:777, 1.21.3)
    - Compact and extra compact rows show only the paperclip for attachments, so they stay on one line (#1706) (CHANGELOG.md:778, 1.21.3)
  - What RN does (src/screens/EmailListScreen.tsx:379) Tags and attachment chips have different display conditions.
  - Fix hint. Add a tag visibility preference. In compact modes keep the paperclip and code chip but skip attachment loading.

- [ ] **Unread view limit** (to build, P3)
  - What WEB does (components/settings/message-list-settings.tsx:21)
    - "Unread messages shown" in Settings > Message list sets how many messages, from 5 to 50, the Unread first inbox shows above the rest, and Newer unread and Older unread page through them (#1705) (CHANGELOG.md:779, 1.21.3)
  - What RN does (src/stores/settings-store.ts:512) No per-user cap for the unread view.
  - Fix hint. Limit only unread queries and keep the total separate.

- [ ] **Find messages from a sender** (to build, P3)
  - What WEB does (components/email/email-context-menu.tsx:180)
    - "Find emails from" is in the message list menu in every layout (#1645) (CHANGELOG.md:781, 1.21.3)
  - What RN does (src/screens/EmailListScreen.tsx:1257) Find mail accepts an address-sheet search. Row actions lack the same entry.
  - Fix hint. Reuse the sender-search route from the row menu.

- [ ] **Sort tags** (to build, P3)
  - What WEB does (components/settings/keyword-settings.tsx:35)
    - "Sort A–Z" in Settings > Tags puts the tags in alphabetical order once (#1075) (CHANGELOG.md:786, 1.21.3)
  - What RN does (src/components/settings/KeywordSettings.tsx:143) Manual tag order has no one-shot alphabetical sort.
  - Fix hint. Sort once by locale and preserve nested subtrees.

- [ ] **Custom tag colours** (to build, P3)
  - What WEB does (lib/tag-hex-color.ts:14)
    - Settings > Tags has a Custom color row under the swatches, so your own tags and a group account's shared tags can take any colour, from a colour code such as #1a73e8 or from the colour dialog (CHANGELOG.md:954, 1.21.2)
  - What RN does (src/stores/keywords-store.ts:11) Keyword colours are palette keys only.
  - Fix hint. Validate custom hex, keep it in persistence and derive accessible foregrounds.

- [x] **Own-tag policy** (implemented in `1e7b9cfa`)
  - What WEB does (components/email/tag-picker.tsx:42)
    - The tag picker offers no New tag while own tags are turned off (#2140) (CHANGELOG.md:399, 1.23.0)
  - What RN does (src/screens/EmailThreadScreen.tsx:1165) New Tag is gated by account ownership.
  - Fix hint. Also honour the own-tags policy in every picker.

- [ ] **Scheduled in shared mailboxes** (to build, P3)
  - What WEB does (components/layout/sidebar.tsx:1244)
    - Scheduled is listed once (#495) (CHANGELOG.md:837, 1.21.3)
  - What RN does (src/components/SidebarDrawer.tsx:226) Scheduled rows and system folders use separate sources.
  - Fix hint. Deduplicate by role and account when the server also returns Scheduled.

- [x] **Refused folder operations** (already in app)
  - What WEB does
    - A folder the server refuses to delete stays in place and the failure is shown, instead of the folder disappearing with "Folder deleted" (#1634) (CHANGELOG.md:978, 1.21.2)
    - A rename the server refuses keeps the old name and shows the server's reason instead of reporting success, a failed role change shows the server's folders again, and a refused new folder shows the server's own words (#1601, #1615) (CHANGELOG.md:1050, 1.21.1)
  - What RN does (src/components/SidebarDrawer.tsx:724) Folder operations route failures through drawer actions. Try denied rename and delete and verify the row stays. Spot-check on device.

- [x] **Non-Latin tags** (already in app)
  - What WEB does
    - Tags named in Cyrillic or other non-Latin letters can be saved, changing only a tag's colour or the case of its name keeps the tag on its mail, and a tag made in a group account's tag picker joins the group's shared tags (#1613) (CHANGELOG.md:1054, 1.21.1)
  - What RN does (src/lib/new-tag.ts:1) The tag helper handles identifiers separately from labels. Save two non-Latin tags and check distinct IDs. Spot-check on device.

- [x] **Long Undo labels** (already in app)
  - What WEB does
    - The Undo send toast stays readable when its button labels are long, as in Russian (#1599), and the focus outline goes round the whole To field instead of over the address being typed (CHANGELOG.md:1052, 1.21.1)
  - What RN does (src/components/UndoSnackbar.tsx:163) The native undo layout already handles extended action labels. Check long Russian actions. Spot-check on device.

- [x] **Variable row height** (already in app)
  - What WEB does
    - Rows in the message list keep their measured height, so the row below no longer covers their chips (CHANGELOG.md:1062, 1.21.1)
  - What RN does (src/screens/EmailListScreen.tsx:268) Native FlatList uses dynamic row measurements. Check a long attachment row after its content resolves. Spot-check on device.

- [x] **Avatar consistency** (already in app)
  - What WEB does
    - A person gets the same initials and colour in every avatar, and Han-character names show the given name, so 王阳明 shows 阳明 (#1581) (CHANGELOG.md:1063, 1.21.1)
  - What RN does (src/lib/avatar-utils.ts:1) Shared initials and colour helpers are in place. Check Han names, account colours and address-only senders. Spot-check on device.

- [ ] **Unified settings with one login** (to build, P3)
  - What WEB does (components/settings/folder-settings.tsx:161)
    - The unified view settings show for a single account when the admin allows one of the views (#1594). The settings page no longer scrolls the window past the app, and Mountain View's settings search leaves out rows that layout doesn't show (CHANGELOG.md:1065, 1.21.1)
  - What RN does (src/screens/UnifiedInboxScreen.tsx:116) Native settings and views depend on sign-in state.
  - Fix hint. Offer unified settings for one signed-in login if policy allows more.

### Reader and attachments

- [ ] **Attachment actions** (to build, P3)
  - What WEB does (stores/settings-state.ts:911)
    - "Attachment buttons" in Settings > Reading > Attachments chooses which of Download, Save to Files, Rename and Copy as file an attachment above the message shows. A click on the tile still opens the file (#2170) (CHANGELOG.md:97, 1.24.0)
  - What RN does (src/components/email/AttachmentChips.tsx:183) Native has a default tap action and long-press options.
  - Fix hint. Allow choosing the visible buttons independently of tap behaviour.

- [ ] **Download feedback and cancellation** (to build, P3)
  - What WEB does (lib/download-blob.ts:19)
    - A download that takes longer than a second shows a toast with the file name, the percentage and Cancel (#2160) (CHANGELOG.md:98, 1.24.0)
  - What RN does (src/components/email/AttachmentChips.tsx:128) Downloads run under a busy key without percentage and cancellation.
  - Fix hint. Surface streamed byte progress and Cancel after one second.

- [ ] **Remote images through a proxy** (deferred epic, P2: requires authenticated webmail proxy session endpoint and operator config contract beyond mobile JMAP client; direct blocking/allow policy remains enforced)
  - What WEB does (lib/remote-content-proxy.ts:18)
    - With `REMOTE_CONTENT_PROXY_URL` and `REMOTE_CONTENT_PROXY_KEY` (or `REMOTE_CONTENT_PROXY_KEY_FILE`) set, "Remote pictures through this server" asks your own remote content proxy for each picture instead of fetching it itself, so pictures share that proxy's cache and way out with the other mail clients behind it. The session check, the size cap and the picture check apply as before (#1021) (CHANGELOG.md:93, 1.24.0)
    - With "Remote pictures through this server" on, pictures in quoted text, in the composer and in order cards load through the server too (#1872) (CHANGELOG.md:574, 1.22.1)
    - With "Remote pictures through this server" in Admin > Features and settings, the server fetches the remote pictures of a mail and passes them on, so senders see the server instead of the reader's IP address (#1021) (CHANGELOG.md:645, 1.22.0)
  - What RN does (src/components/EmailBodyView.tsx:607) Native blocks or allows remote images and doesn't use the webmail authenticated image route.
  - Fix hint. Respect the operator's proxy mode for reader, replies and drafts without falling back to a direct sender request. Upstream proxy credentials stay on the server.

- [x] **Links to message parts** (to build, P2)
  - What WEB does (lib/cid-part-link.ts:30)
    - A link to a part of a message in conversation view goes through the attachment check, as it does in the reader (GHSA-xvjh-v9c6-qcvc) (CHANGELOG.md:241, 1.23.0)
  - What RN does (src/components/email/AttachmentChips.tsx:162) Attachment actions have a preview source. Inline part navigation must use the same validation.
  - Fix hint. Resolve the part under its owner, then apply type, size and download checks before opening.

- [ ] **Reader notices** (to build, P3)
  - What WEB does (components/email/reader-banners.tsx:27)
    - Notices in the reader, such as blocked pictures or a sent read receipt, and a plugin's info bar show as one row with a plain icon (CHANGELOG.md:252, 1.23.0)
  - What RN does (src/components/email/MessageContent.tsx:96) Native banners are separate components.
  - Fix hint. Use compact inline notice rows for blocked pictures, receipts and other reader notices.

- [ ] **Retain the reader while loading** (to build, P3)
  - What WEB does (components/mail/stable-email-viewer.tsx:60)
    - The open message stays on screen while the next one loads, instead of a placeholder (CHANGELOG.md:254, 1.23.0)
    - The reader tells a message that failed to load from one the server no longer has, and offers Retry or says you are offline. "Download all" shows as busy only on the message it was started on (CHANGELOG.md:357, 1.23.0)
  - What RN does (src/screens/EmailThreadScreen.tsx:1486) Pending thread cards use placeholders.
  - Fix hint. Keep the prior body only while loading within the same login. Distinguish gone, offline and failed and isolate per-message download state.

- [ ] **Out-of-flow body height** (to build, P3)
  - What WEB does (lib/email-frame-height.ts:16)
    - The mail frame is sized to content that is positioned outside the text flow (#2197) (CHANGELOG.md:156, 1.24.0)
  - What RN does (src/components/EmailBodyView.tsx:282) Height is measured after layout.
  - Fix hint. Include positioned descendants that overflow normal flow and remeasure on image settle.

- [x] **Dark-mode images and text** (implemented in `26a0c288`, #189)
  - What WEB does (lib/email-dark-mode-engine.js:354)
    - Dark mode leaves transparent photos and illustrations in mail as they are, and the text keeps its colour when you come back from the calendar (#2213) (CHANGELOG.md:157, 1.24.0)
    - Mail text stays light in dark mode with Reduce motion on (#1832) (CHANGELOG.md:689, 1.22.0)
  - What RN does (src/lib/email-dark-mode.ts:660) The factory is behind web lib/email-dark-mode-engine.js:353–418,667–687. Motion-specific text failures remain reported (#189).
  - Fix hint. Regenerate the embedded engine and test transparent images, background return and both motion switches.

- [x] **Dark reader background and remote policy** (already in app)
  - What WEB does
    - Dark mode no longer flashes a white page before it applies, and no longer asks a sender's server for a second copy of a picture (CHANGELOG.md:359, 1.23.0)
    - A mail with its own dark background keeps one colour across the page with a narrow reading width (CHANGELOG.md:490, 1.22.2)
    - Dark mode puts HTML mail on the theme's own colours instead of a fixed near-black. Bright brand colours are dimmed in their hue, text is adjusted until it is readable, and dark logos are turned light where possible. A sender's dark card or table-built signature keeps its look (#1725) (CHANGELOG.md:769, 1.21.3)
  - What RN does (src/components/EmailBodyView.tsx:737) The reader passes canvas and remote permission to the embedded factory. Check first paint, uniform dark mail and request count. Spot-check on device.

- [ ] **Copy original message colours** (to build, P3)
  - What WEB does (components/email/email-body-frame.tsx:74)
    - Text copied from a message in dark mode is pasted in the message's own colours (#1948) (CHANGELOG.md:489, 1.22.2)
  - What RN does (src/lib/email-dark-mode.ts:1073) Native injects the factory but lacks the browser's original-colour clipboard path.
  - Fix hint. Preserve sender styling on rich copy without leaking injected recolouring.

- [x] **Animated image playback** (already in app)
  - What WEB does
    - The Play button on animated images works in Safari, and a paused animated image shows its still frame (#1926, #1927) (CHANGELOG.md:491, 1.22.2)
  - What RN does (src/lib/mail-motion.ts:93) The motion script installs a play/pause control. Test a GIF in iOS WebView. Spot-check on device.

- [ ] **Reading position** (to build, P3)
  - What WEB does (components/mail/mail-reader.tsx:33)
    - The reading place is kept also where the phone reader scrolls with the page (CHANGELOG.md:158, 1.24.0)
  - What RN does (src/screens/EmailThreadScreen.tsx:1518) Opening brings a chosen card into view.
  - Fix hint. Retain the member and scroll offset through a body remeasure, back navigation and rotation.

- [ ] **Quoted text before a signature** (to build, P3)
  - What WEB does (lib/quote-collapse.ts:63)
    - "Always collapse quoted text" in Settings > Reading hides quoted text behind ••• also when a reply or signature follows it (CHANGELOG.md:276, 1.23.0)
    - A folded quote in the reader hides its "On … wrote:" line too (#2030) (CHANGELOG.md:348, 1.23.0)
    - A quote followed by more reply text or a signature can be folded with ••• too (#1765) (CHANGELOG.md:782, 1.21.3)
  - What RN does (src/lib/quote-collapse.ts:176) Detection still requires only quotes afterwards, and some attribution lines stay outside (:234).
  - Fix hint. Fold the attribution with the quote, keep trailing user text and add Always collapse.

- [x] **Quote disclosure** (already in app)
  - What WEB does
    - The quoted text toggle works in Safari (#1892) (CHANGELOG.md:575, 1.22.1)
  - What RN does (src/lib/quote-collapse.ts:118) The WebView has an injected disclosure for quote runs. Check a tap in iOS. Spot-check on device.

- [ ] **Address names and details** (to build, P3)
  - What WEB does (components/email/reader-sender-header.tsx:101)
    - Message headers show the name saved in your contacts for an address that comes without one (#2016) (CHANGELOG.md:281, 1.23.0)
    - On a phone the sender header has the name with a short date, the address under it, To and CC with two recipients and a count of the rest, and the unsubscribe offer as a quiet line. The details open from the chevron (#2017) (CHANGELOG.md:282, 1.23.0)
  - What RN does (src/components/email/MessageHeader.tsx:183) Header details include dates. The phone arrangement and contact-name priority differ.
  - Fix hint. Prefer the saved name, put the short date opposite it, address below and recipient detail on demand.

- [x] **HTML preview text** (already in app)
  - What WEB does
    - The message list shows readable text for HTML mail previews, also in folded messages of a conversation (#1991) (CHANGELOG.md:334, 1.23.0)
    - A message's style block no longer shows as text when its remote pictures are blocked (CHANGELOG.md:692, 1.22.0)
  - What RN does (src/lib/preview-text.ts:1) Native cleans preview text separately from the rendered body. Check HTML, style blocks and collapsed messages. Spot-check on device.

- [x] **Inline image request limits** (to build, P2)
  - What WEB does (components/email/email-body-frame.tsx:74)
    - Every inline image shows in a message with more of them than the server takes requests at once (#2071) (CHANGELOG.md:345, 1.23.0)
  - What RN does (src/components/EmailBodyView.tsx:689) Inline parts are prepared before rendering.
  - Fix hint. Bound CID fetch concurrency and retry refused parts without losing later images.

- [ ] **Registrable logo domain** (to build, P3)
  - What WEB does (lib/root-domain.ts:376)
    - Sender logos and icons are found for domains under multi-level public suffixes such as fr.eu.org (#2151) (CHANGELOG.md:347, 1.23.0)
  - What RN does (src/lib/avatar-bimi.ts:67) Domain checks and logo lookup exist.
  - Fix hint. Use a public suffix list for registrable-domain fallback and retain alignment checks.

- [x] **Quota capabilities** (implemented in `03c17c2e`)
  - What WEB does (lib/jmap/core/quota.ts:33)
    - The storage ring shows on servers that list only the quota types asked for, such as Stalwart 1.2.3 (#1999) (CHANGELOG.md:350, 1.23.0)
  - What RN does (src/api/quota.ts:70) Quota/get requests CORE and QUOTA only.
  - Fix hint. Include mail in using for Stalwart's mail quota and check the storage ring on 1.2.3.

- [x] **Conversation attachments** (already in app)
  - What WEB does
    - Conversation view shows a winmail.dat or an attached message as the reader does, no longer clips a mail sized to the full height, and hides broken pictures (CHANGELOG.md:356, 1.23.0)
    - An attachment can be saved to Files from the conversation view too (#1852) (CHANGELOG.md:649, 1.22.0)
  - What RN does (src/components/email/ThreadMessageCard.tsx:96) Cards embed MessageContent. src/components/email/AttachmentChips.tsx:146 can save a shared blob to Files. Verify winmail.dat and attached messages in an expanded card. Spot-check on device.

- [ ] **Long filenames** (to build, P3)
  - What WEB does (components/email/attachment-chips.tsx:19)
    - Long attachment names keep their end visible in the reader and use the whole tile until it is hovered (CHANGELOG.md:691, 1.22.0)
  - What RN does (src/components/email/AttachmentChips.tsx:274) The attachment area has its own row controls.
  - Fix hint. Preserve filename endings and extensions under truncation and use the available width.

- [ ] **Received importance** (to build, P3)
  - What WEB does (components/email/importance-chip.tsx:13)
    - Received mail marked as important shows "High importance" in the list and the reader, and mail marked as unimportant shows "Low importance" (#1809) (CHANGELOG.md:772, 1.21.3)
  - What RN does (src/lib/message-priority.ts:44) Priority is parsed for drafts.
  - Fix hint. Fetch importance alongside list fields and add accessible high and low indicators to list and reader.

- [x] **Delivery time** (already in app)
  - What WEB does
    - The reader and the conversation show when a message arrived, as the list does (#1699) (CHANGELOG.md:830, 1.21.3)
  - What RN does (src/components/email/MessageHeader.tsx:183) The detail row uses receivedAt (:322–327). Verify a delayed delivery. Spot-check on device.

- [x] **Address sheet dismissal** (already in app)
  - What WEB does
    - The address menu closes on a click outside it or when another message opens (#1646) (CHANGELOG.md:831, 1.21.3)
  - What RN does (src/components/email/AddressActionSheet.tsx:34) Addresses use a native action sheet. Check outside dismissal and changing the message. Spot-check on device.

- [x] **Table layout in thread bodies** (already in app)
  - What WEB does
    - The conversation view no longer pads every table cell, so table-built signatures and newsletters keep their spacing (#1722) (CHANGELOG.md:834, 1.21.3)
  - What RN does (src/components/email/ThreadMessageCard.tsx:96) The full reader renders expanded card content. Verify table signatures keep sender cell spacing. Spot-check on device.

- [x] **Share files on iOS** (already in app)
  - What WEB does
    - A file iOS can't preview, such as the ZIP from Download all, goes to the share sheet, where Save to Files works (#1742) (CHANGELOG.md:849, 1.21.3)
  - What RN does (src/lib/email-export.ts:390) The platform share sheet handles exported files on iOS. Check Download all ZIP. Spot-check on device.

- [x] **Cached blocked images** (already in app)
  - What WEB does
    - The blocked-content banner shows on messages whose body was already loaded, not only after opening them in a new window (#1639) (CHANGELOG.md:973, 1.21.2)
  - What RN does (src/components/EmailBodyView.tsx:607) The blocked decision derives from current HTML and policy. Reopen a cached blocked message. Spot-check on device.

- [x] **Duplicate inline images** (already in app)
  - What WEB does
    - Images a sender attaches a second time, as Exchange Online does, no longer show as attachments next to the picture they repeat, and the plain-text view lists the inline images it leaves out (#1614) (CHANGELOG.md:1060, 1.21.1)
  - What RN does (src/lib/email-inline-parts.ts:18) Inline part identities are deduplicated. Check Exchange duplicate blobs and attachment count. Spot-check on device.

- [x] **Internal logos** (already in app)
  - What WEB does
    - The BIMI logo shows on mail between the organisation's own domains on the same server, and the verified check mark sits right after the sender's name (CHANGELOG.md:1061, 1.21.1)
  - What RN does (src/lib/avatar-bimi.ts:41) Internal-domain BIMI support exists. Verify no-auth internal mail separately from external mail. Spot-check on device.

- [ ] **Unsubscribe method** (to build, P3)
  - What WEB does (components/email/unsubscribe-banner.tsx:28)
    - Where a newsletter offers unsubscribing by mail and by a one-click link, Unsubscribe uses the mail with its confirmation, since opening the one-click link in a tab often fails (#2211) (CHANGELOG.md:153, 1.24.0)
  - What RN does (src/lib/unsubscribe.ts:53) The parser prefers HTTP whenever present.
  - Fix hint. Prefer the confirmed mail action when a mailto and one-click link coexist.

### Compose, identities and sending

- [ ] **Composer action layout** (to build, P3)
  - What WEB does (components/email/composer-send-buttons.tsx:8)
    - The composer has Discard and Send in its top row and Attach, Templates, Options and Tags in a row under the subject, named where the words fit. The formatting toolbar folds away behind "Formatting"; with a mouse, a small bar over selected text offers bold, italic, underline, the lists and a link. Opened once, the toolbar stays open on that device, and Alt+F10 opens it from the text. On a phone the toolbar keeps to one row and the To row is one line high while its addresses fit (CHANGELOG.md:247, 1.23.0)
  - What RN does (src/screens/ComposeScreen.tsx:3363) Send is already at the top. Attach and scheduling also use the header, while the scrolling formatting strip stays below the body (:3523).
  - Fix hint. Fold tools under the subject and keep touch text selection native. Web components/email/rich-text-editor.tsx:151 reserves selection formatting for a mouse.

- [x] **Reply and forward pane** (implemented in `53ac3cef`)
  - What WEB does (components/mail/reply-dock.tsx:30)
    - With "Replies under the message" on, a reply or forward takes the reading pane under the toolbar and subject, and the message folds to one line with who wrote it, its first words and when. That line opens the message again and folds the reply to a bar at the foot of the pane. Before, the two shared the pane behind a divider (CHANGELOG.md:248, 1.23.0)
  - What RN does (src/screens/EmailThreadScreen.tsx:1539) Quick reply sits below the open message.
  - Fix hint. Port components/mail/reply-dock.tsx with a one-line expandable source, full reply/forward tools and draft continuity.

- [x] **Quick reply default** (already in app)
  - What WEB does
    - "Replies under the message" in Settings > Composing > Replying is on by default. Turned off, a reply or forward takes the whole reading pane like a new message, as it did before 1.21. Admins can preset or lock it (#1606) (CHANGELOG.md:1034, 1.21.1)
  - What RN does (src/stores/settings-store.ts:603) Quick reply is on by default. Check initial behaviour on a fresh install. Spot-check on device.

- [x] **Phone compose entry** (already in app)
  - What WEB does
    - Compose heads the navigation rail on every page, except under Mountain View, which keeps its own. On a phone and in Pro panes it floats over the message list, so the phone's tab bar has room for every app. The "Compose button" setting in Settings > Appearance is gone (CHANGELOG.md:246, 1.23.0)
  - What RN does (src/components/ComposeFab.tsx:31) A floating Compose action already serves the phone, including unified views. Check that the tab bar stays clear. Spot-check on device.

- [x] **Identity editor** (already in app)
  - What WEB does
    - "Addresses and signatures" in Settings > Account lists the addresses you send from, and each is edited in one place: its name, signature, "Use for new mail", reply-to address, "Always Bcc", whether it is the default, and delete. The "Edit addresses…" dialog and the signature editors in Settings > Composing are gone (CHANGELOG.md:256, 1.23.0)
  - What RN does (src/components/settings/IdentitySettings.tsx:266) The identity list opens name, address and signature editing together. Check the same identity after changing its address. Spot-check on device.

- [ ] **Insert signature** (to build, P3)
  - What WEB does (components/email/composer-toolbar-menu.tsx:29)
    - "Signature" in the composer's tools puts your signature into a message that has none, for example with automatic signatures off or after you deleted it (CHANGELOG.md:285, 1.23.0)
  - What RN does (src/screens/ComposeScreen.tsx:1437) Automatic insertion exists but no equivalent manual insert tool.
  - Fix hint. Expose Signature on demand and avoid inserting a duplicate.

- [ ] **Provider typo suggestions** (to build, P3)
  - What WEB does (components/email/recipient-chip-input.tsx:131)
    - A recipient at a misspelt provider domain, such as gmial.com, gets "Did you mean …?" with the right address (CHANGELOG.md:286, 1.23.0)
  - What RN does (src/lib/recipient-suggestions.ts:1) Address suggestions have no provider typo correction.
  - Fix hint. Suggest common provider corrections and change only after confirmation.

- [ ] **Shared template sender** (to build, P2)
  - What WEB does (components/email/compose-template.ts:17)
    - A template in a shared mailbox can send from each member's own address, from the mailbox, or from a fixed address (#2069) (CHANGELOG.md:288, 1.23.0)
  - What RN does (src/lib/compose-template.ts:1) Content insertion lacks a shared-template sender mode.
  - Fix hint. Carry member, shared and fixed sender modes and revalidate the identity at send.

- [ ] **Collect recipients** (to build, P3)
  - What WEB does (stores/settings-state.ts:525)
    - "Collect addresses you write to" in Settings keeps people you send mail to, who are in none of your address books, in a "Collected Addresses" book on the server and suggests them. It is off until turned on (#2084) (CHANGELOG.md:289, 1.23.0)
  - What RN does (src/stores/contacts-store.ts:990) Sent suggestions exist without opt-in collection into a book.
  - Fix hint. Implement collection on successful send, deduplicate and sync collectRecipientAddresses.

- [x] **Send warnings and policy** (implemented in `d11ae751`)
  - What WEB does (components/email/send-warnings-dialog.tsx:37)
    - The composer flags external recipients and a missing classification label, checks the message against the organisation's data protection rules before sending, and asks for encryption when the picked label requires it (CHANGELOG.md:290, 1.23.0)
  - What RN does (src/lib/data-protection.ts, src/lib/outgoing/data-protection.ts, src/screens/ComposeScreen.tsx, src/components/email/QuickReplyBox.tsx, src/stores/outbox-store.ts) `requireEncryption` labels block plain sends and redirect quick replies to the composer, and org DLP rules (`payment-card`, `iban`, `phrase`, `attachment`, `any`; failing closed when malformed) enforce `block`, `confirm`, and `inform` across Compose, Quick Reply, and queued Outbox sends.

- [ ] **Organisation name fields** (to build, P3)
  - What WEB does (lib/org-signature.ts:29)
    - The organisation signature can ask users for a title before and after their name, and `{full_name}` puts both around the name (#1982) (CHANGELOG.md:314, 1.23.0)
  - What RN does (src/lib/org-signature.ts:390) Organisation signature substitution exists without all the newer personal title fields.
  - Fix hint. Support the policy's before/after-name titles and keep missing values empty.

- [x] **From sub-address policy** (implemented in `1e7b9cfa`)
  - What WEB does (lib/sub-addressing.ts:12)
    - The +tag on the From address in the composer can be turned off in the admin dashboard or with `SUB_ADDRESSING_ENABLED=false` (#2058) (CHANGELOG.md:124, 1.24.0)
  - What RN does (src/screens/ComposeScreen.tsx:3413) Sub-address controls exist without the new server switch.
  - Fix hint. Consume the effective switch, suppress the picker and reject prohibited new tags.

- [ ] **Archive after replying** (to build, P3)
  - What WEB does (lib/archive-after-reply.ts:27)
    - "Archive after replying" in Settings > Composing archives a message in the Inbox once your reply or forward is sent. It is off by default (#1514) (CHANGELOG.md:643, 1.22.0)
    - File in folder in the composer of a reply or forward moves the reply and the message it answers to the folder you pick once it is sent (CHANGELOG.md:787, 1.21.3)
  - What RN does (src/screens/ComposeScreen.tsx:3024) The post-send path marks the original. It doesn't offer the new archive or joint filing preference.
  - Fix hint. After successful delivery and Undo expiry, optionally archive or file the source and sent copy in the chosen account.

- [x] **Sending account warning** (to build, P2)
  - What WEB does (components/email/email-composer.tsx:119)
    - The composer shows the account a message is sent from, and asks before a reply goes out from another account than the one the message came to (#1666) (CHANGELOG.md:646, 1.22.0)
  - What RN does (src/screens/ComposeScreen.tsx:1019) Identity selection follows the source, with separate account routing.
  - Fix hint. Show the explicit sending login and confirm a reply that crosses login boundaries.

- [ ] **Format painter** (to build, P3)
  - What WEB does (components/email/use-format-painter.ts:31)
    - The format painter in the toolbar copies the formatting at the selection (bold, italic, underline, strikethrough, colour, background colour and font size) and applies it to the next selection. A double click keeps it on for every selection after that, until Escape (#1592) (CHANGELOG.md:652, 1.22.0)
  - What RN does (src/screens/ComposeScreen.tsx:3523) The editor has individual format buttons.
  - Fix hint. Add a selection-based format painter with clear and cancel.

- [ ] **Light composer** (to build, P3)
  - What WEB does (components/email/email-composer.tsx:614)
    - With "Always show emails in light mode" on, the composer is a light page in dark mode too (#1521) (CHANGELOG.md:653, 1.22.0)
  - What RN does (src/stores/settings-store.ts:442) Always light is available in reading settings.
  - Fix hint. Carry the light canvas and matching controls into rich composition and reopened drafts.

- [ ] **Link encoding and validation** (to build, P3)
  - What WEB does (components/email/link-dialog.tsx:12)
    - The link dialog accepts addresses with spaces and sends them as %20 (#1856) (CHANGELOG.md:654, 1.22.0)
    - A Windows path in the link dialog says it can't be a link instead of inserting a link without an address (#1989) (CHANGELOG.md:362, 1.23.0)
  - What RN does (src/lib/compose-link.ts:10) All spaces fail. The generic scheme test also accepts a drive prefix.
  - Fix hint. Reject filesystem paths and encode spaces in otherwise valid URLs.

- [ ] **Reply-only identities and signatures** (to build, P3)
  - What WEB does (lib/reply-only-identities.ts:11)
    - An address with "Offer for new mail" off is used only to reply to mail sent to it and stays out of From for new messages (#1673) (CHANGELOG.md:655, 1.22.0)
    - An address can use the signature of another address instead of its own (#1190) (CHANGELOG.md:656, 1.22.0)
  - What RN does (src/lib/signature-utils.ts:74) Aliases inherit signature content by fallback, without a configurable signature source or reply-only identity.
  - Fix hint. Store per-identity offer and signature choices, prevent cycles and retain reply matching.

- [ ] **Forwarded header marker** (to build, P3)
  - What WEB does (lib/quote-header.ts:41)
    - The header of a forwarded message is marked in the sent mail, so a signature added by the mail server or another client can tell where the forwarded part starts (#1921) (CHANGELOG.md:469, 1.22.2)
  - What RN does (src/lib/quote-header.ts:1) Forward output has a header without the shared semantic boundary.
  - Fix hint. Mark it in outgoing HTML so signature and quoted-content tools can separate it.

- [ ] **Quote visibility in replies** (to build, P3)
  - What WEB does (components/email/reply-quote-collapse.ts:9)
    - "Quoted text in replies" in Settings > Composing opens replies with the quoted text expanded (#1800) (CHANGELOG.md:788, 1.21.3)
  - What RN does (src/screens/ComposeScreen.tsx:618) Reply text is seeded from the source.
  - Fix hint. Add the initial quoted-text state and expose an explicit reveal/remove action.

- [ ] **Pasted tables** (to build, P3)
  - What WEB does (components/email/table-paste.ts:50)
    - A table pasted from Excel keeps its row height (#2008) (CHANGELOG.md:363, 1.23.0)
    - Tables pasted from Excel and WPS keep their cell colours, fonts and column widths, also in the sent mail, and stay readable in the dark composer. The table menu has a Cell background colour, and Toggle header row works on pasted tables (#1580) (CHANGELOG.md:791, 1.21.3)
  - What RN does (src/lib/editor-html.ts:1) The WebView editor sanitises pasted HTML.
  - Fix hint. Retain safe spreadsheet dimensions, row heights, cell fills and font properties through send and reopen.

- [ ] **Image size and signature editing** (to build, P3)
  - What WEB does (components/email/resizable-image.tsx:169)
    - A resized image keeps its size when its draft or signature is opened again, and inserting an image or link into a signature no longer saves the address before the image is in it (#2033, #2034) (CHANGELOG.md:364, 1.23.0)
    - A click on the signature puts the cursor at the end of your text, so the next key no longer replaces the signature (CHANGELOG.md:365, 1.23.0)
  - What RN does (src/screens/ComposeScreen.tsx:1437) Signatures are embedded as a marked region.
  - Fix hint. Preserve resized image dimensions across sanitisation and keep caret placement outside the protected signature.

- [x] **Message-scoped quick reply** (already in app)
  - What WEB does
    - A quick reply that failed or was undone after you moved on to another message is kept as a draft reply (CHANGELOG.md:366, 1.23.0)
  - What RN does (src/lib/quick-reply-drafts.ts:30) Drafts and busy state are keyed by message. Undo a reply after opening another message and check both drafts. Spot-check on device.

- [x] **Late editor writes** (to build, P2)
  - What WEB does (components/email/rich-text-editor.tsx:203)
    - Keys typed in the composer stay when its own text arrives late (#2169) (CHANGELOG.md:367, 1.23.0)
    - Closing or discarding the composer while Send waits sends nothing, and edits made while Send waits go out with the message (CHANGELOG.md:369, 1.23.0)
  - What RN does (src/screens/ComposeScreen.tsx:2870) The editor flushes before send and waits for a draft save (:2908). In-flight close or edits need a consistent revision check.
  - Fix hint. Cancel pending submission on discard and reject a stale snapshot after every asynchronous wait.

- [x] **Uncertain send outcome** (already in app)
  - What WEB does
    - A send whose connection broke after the message left is reported as unconfirmed instead of failed, and a send that never reached the server waits in the outbox as not sent. A retry that finds the device offline no longer queues a second copy (CHANGELOG.md:368, 1.23.0)
  - What RN does (src/api/queued-send.ts:132) Maybe-sent reconciliation probes a prior attempt before resending. Test disconnect before submission and after server acceptance. Spot-check on device.

- [x] **Mark the original after a deferred reply** (to build, P2)
  - What WEB does (lib/draft-source.ts:31)
    - Sending a reply from a draft or a delayed message marks the original as answered (#985) (CHANGELOG.md:150, 1.24.0)
  - What RN does (src/screens/ComposeScreen.tsx:2936) The source keyword depends on replyTo.originalEmailId. Draft and delayed paths must recover that identity later.
  - Fix hint. Persist and restore the original account and ID and apply answered once delivery succeeds.

- [x] **Draft metadata** (already in app)
  - What WEB does
    - Drafts keep tag and classification changes, a sender changed before closing, and attachments that finish uploading after the last save (CHANGELOG.md:371, 1.23.0)
  - What RN does (src/screens/ComposeScreen.tsx:1328) Draft state includes tags and label selection. Check sender, tags and classification immediately before closing. Spot-check on device.

- [x] **Signature above the quote** (already in app)
  - What WEB does
    - The signature stays above the quote when a reply switches between rich text and plain text, and the text signature is used when the HTML one is blank (CHANGELOG.md:372, 1.23.0)
  - What RN does (src/screens/ComposeScreen.tsx:1397) Signature insertion has rich and plain above-quote branches. Toggle modes twice. Spot-check on device.

- [x] **Server signature size limit** (implemented in `b15176d5`)
  - What WEB does (lib/jmap/signature-error.ts:4)
    - A signature can be as long as the mail server allows, instead of 2047 bytes. When the server refuses one, the field says so (#2032) (CHANGELOG.md:373, 1.23.0)
  - What RN does (src/components/settings/IdentitySettings.tsx:186) The client still enforces a 2,047-byte cap (:49), even on servers allowing larger signatures.
  - Fix hint. Remove the fixed limit and preserve edits when displaying server validation beside the field.

- [x] **Explicit sender selection** (already in app)
  - What WEB does
    - The address picked in the From list is used from the first click (#1942) (CHANGELOG.md:485, 1.22.2)
  - What RN does (src/screens/ComposeScreen.tsx:1155) Explicit identity choice takes precedence over automatic fallback. Test the first tap while identities load. Spot-check on device.

- [ ] **Shared Sent suggestions** (to build, P2)
  - What WEB does (lib/shared-sent-folders.ts:14)
    - When you send from a shared mailbox's address, "Suggest recipients from shared mailboxes" also suggests people that mailbox has written to (#1887) (CHANGELOG.md:560, 1.22.1)
    - "Search the server" in recipient suggestions searches the Sent folder of the account you write from (#1728) (CHANGELOG.md:823, 1.21.3)
  - What RN does (src/stores/contacts-store.ts:990) Sent lookup uses a mailbox ID. No sharedSentRecipientSuggestions key.
  - Fix hint. Scope lookup to the sending login and opt-in shared Sent folder. Drop late responses after identity changes.

- [ ] **Delivery notification default** (to build, P3)
  - What WEB does (stores/settings-state.ts:742)
    - "Request delivery notifications by default" turns on delivery notifications for every message you write, where the mail server offers them (#1883) (CHANGELOG.md:561, 1.22.1)
  - What RN does (src/screens/ComposeScreen.tsx:675) Delivery notification starts false despite per-message DSN support.
  - Fix hint. Add requestDsnDefault and apply only on supporting accounts.

- [x] **Delivery notification on immediate send** (already in app)
  - What WEB does
    - Send now keeps the delivery notification you asked for (#1987) (CHANGELOG.md:361, 1.23.0)
  - What RN does (src/api/queued-send.ts:180) DSN is retained with capability checks on submission. Check Send now with Undo enabled. Spot-check on device.

- [ ] **Held mail and rescheduling** (to build, P2)
  - What WEB does (lib/held-send.ts:10)
    - A held send on a server that files sent mail only once it goes out, such as the Gmail backend of legacy-proxy, no longer warns about a leftover draft (#1906) (CHANGELOG.md:576, 1.22.1)
    - Rescheduling a scheduled send keeps the day you picked, and a server that allows a shorter delay than it advertises gets its limit offered for the rest of the session (#1897) (CHANGELOG.md:577, 1.22.1)
  - What RN does (src/api/email.ts:2546) The app reconciles interrupted reschedules. Proxy-held drafts and chosen local dates still need backend-specific handling.
  - Fix hint. Avoid treating a pending Sent copy as an orphan, preserve the chosen day and handle an immediately accepted submission.

- [ ] **Threading from a mailto link** (to build, P3)
  - What WEB does (components/mail/mailto-draft.ts:12)
    - A mailto: link with In-Reply-To and References keeps the reply in its thread (#1732) (CHANGELOG.md:792, 1.21.3)
  - What RN does (src/lib/mailto.ts:1) Mailto parsing lacks thread references.
  - Fix hint. Preserve validated In-Reply-To and References in the new composer.

- [ ] **Attachment reminder vocabulary** (to build, P3)
  - What WEB does (stores/settings-state.ts:871)
    - The attachment reminder knows more German phrasings (#1672) (CHANGELOG.md:793, 1.21.3)
  - What RN does (src/stores/settings-store.ts:453) The native reminder has its own multilingual list.
  - Fix hint. Merge the newer German phrases into untouched defaults only.

- [ ] **Upload throttling** (to build, P3)
  - What WEB does (lib/jmap/core/upload-errors.ts:44)
    - An upload the server refused because of too many uploads says so and when to try again (#1782) (CHANGELOG.md:794, 1.21.3)
  - What RN does (src/api/blob.ts:77) Upload progress and cancellation exist.
  - Fix hint. Map upload concurrency refusals to a retry delay and a clear message.

- [x] **Template variables** (already in app)
  - What WEB does
    - + Variable in the template dialog shows its list (#1642), and the attachment reminder ignores the signature (#1812) (CHANGELOG.md:824, 1.21.3)
  - What RN does (src/lib/template-utils.ts:14) Placeholder definitions are available to template editing. Open the variable menu over the keyboard. Spot-check on device.

- [x] **Forward shared attachments** (already in app)
  - What WEB does
    - Forwarding from a shared mailbox keeps the attachments and inline images (#1794) (CHANGELOG.md:825, 1.21.3)
  - What RN does (src/screens/ComposeScreen.tsx:947) Foreign blobs are re-uploaded into the sending account. Check inline images and ordinary attachments together. Spot-check on device.

- [ ] **Signed and encrypted send options** (to build, P2)
  - What WEB does (components/email/prepare-composer-delivery.ts:207)
    - Signed and encrypted mail keeps Reply-To, the read receipt request, priority, delivery notifications and required TLS (#1805). A scheduled message with a certificate or signature file attached is no longer taken for S/MIME, so Cancel and edit brings it back as a draft (#1804) (CHANGELOG.md:826, 1.21.3)
  - What RN does (src/screens/ComposeScreen.tsx:2997) Submission options survive normal send. Secure MIME must retain envelope and message-level headers independently.
  - Fix hint. Round-trip Reply-To, receipt, priority and threading headers through signing and encryption.

- [ ] **Rename before sending** (to build, P3)
  - What WEB does (components/email/rename-attachment-dialog.tsx:28)
    - An attachment can be renamed in the composer before it is sent, and in the reader before you download it or save it to Files. The extension stays as it is (CHANGELOG.md:953, 1.21.2)
  - What RN does (src/components/email/RenameAttachmentPrompt.tsx:1) Saving under another name is supported separately from composer attachment edits.
  - Fix hint. Add a rename action before sending and persist the filename on draft reopen.

- [x] **Valid message IDs** (implemented in `03c17c2e`)
  - What WEB does (lib/email-threading.ts:28)
    - A reply leaves out message ids with control characters or spaces when it threads to the original (CHANGELOG.md:982, 1.21.2)
  - What RN does (src/lib/email-threading.ts:29) The helper trims brackets and filters empty IDs without validating internal controls or spaces.
  - Fix hint. Filter both parent and ancestor IDs against the wire grammar before constructing reply headers.

- [x] **Compose tags** (already in app)
  - What WEB does
    - A Tags menu next to Options tags the message you write. Replies and forwards start with the original's tags, a group account offers the group's shared tags, drafts keep them and the sent copy carries them (#1610) (CHANGELOG.md:1033, 1.21.1)
  - What RN does (src/screens/ComposeScreen.tsx:683) The composer seeds tags from the draft or original keywords. Verify preservation on reply and forward. Spot-check on device.

- [x] **Template defaults** (already in app)
  - What WEB does
    - A placeholder can carry a default, such as `{{checkin_time:15:00}}`. The fill dialog starts the field with it, selected, so typing replaces it and Tab keeps it (#1609) (CHANGELOG.md:1035, 1.21.1)
  - What RN does (src/lib/template-utils.ts:83) Template expansion supports variable defaults. Check a value containing a colon. Spot-check on device.

- [x] **Hide list attachments** (already in app)
  - What WEB does
    - "Show attachments in the list" under Settings > Message list turns off the attachment chips under each row. The paperclip and the verification code chip stay (#1604) (CHANGELOG.md:1036, 1.21.1)
  - What RN does (src/screens/EmailListScreen.tsx:398) Code chips are separate from the list attachment preference. Toggle the latter. Spot-check on device.

- [x] **Recipient search** (already in app)
  - What WEB does
    - Recipient suggestions from an older lookup no longer replace newer ones or reopen the list after you picked an address (#1596) (CHANGELOG.md:1051, 1.21.1)
  - What RN does (src/screens/ComposeScreen.tsx:3263) Suggestions use a picker and store search. Test slow then fast input and verify the last query wins. Spot-check on device.

### Filters and automatic replies

- [ ] **Sentence rules and action-first editor** (to build, P3)
  - What WEB does (components/settings/filter-settings.tsx:101)
    - Each rule reads as one sentence with its own switch, such as "From lufthansa.com or bahn.de → Move to folder Travel". A new rule starts from what should happen ("Move mail into a folder", "Tag mail about a topic", "Forward mail to another address" and more) and then asks which mail, with rarely used settings under "More options". Rules made in another app are marked as such, and filters kept as a script show read-only with "Show script". The "Expanded view" setting and the rule templates are gone (CHANGELOG.md:258, 1.23.0)
    - The rule dialog reads as one sentence ("If all of these conditions apply"), with numbered conditions and a checklist of actions that each carry their own folder, tags or address. While you type, it counts and lists the mail the rule already matches. On save, Apply to runs the rule on the Inbox or the message's folder, or on all received mail. It never forwards or rejects old mail, asks before a rule that discards moves mail to Trash, and leaves out Sent, Drafts, Trash and Spam. Run rules in the folder menu works the same way (#1737) (CHANGELOG.md:766, 1.21.3)
  - What RN does (src/components/settings/FilterSettings.tsx:167) The native rules editor has preview and capability checks but lacks the full outcome-first flow.
  - Fix hint. Render each rule as a sentence with a switch, start from the desired action and expose preview and Apply.

- [x] **Envelope recipient** (already in app)
  - What WEB does
    - Rules can check Delivered to, the address the mail server delivered the message to. Such rules work on new mail only (#726) (CHANGELOG.md:767, 1.21.3)
  - What RN does (src/lib/sieve/generator.ts:115) Delivered-to conditions generate envelope tests. Try alias delivery and exact address comparison. Spot-check on device.

- [ ] **Add sender to a rule** (to build, P3)
  - What WEB does (components/email/rules-menu.tsx:76)
    - "Add <sender> to a rule" in the message menu adds the sender to a rule that lists senders or matches any of its conditions (#1713) (CHANGELOG.md:768, 1.21.3)
  - What RN does (src/lib/sieve/quick-rules.ts:167) Quick rules create conditions from sender data.
  - Fix hint. Add a picker for compatible existing rules and append a sender without replacing other conditions.

- [x] **Body conditions** (already in app)
  - What WEB does
    - Body conditions do what they say: "does not contain" no longer acts on mail that contains the text, and "starts with", "ends with" and "matches" no longer act as "contains". Rules saved before are written correctly the next time any rule is saved (#1735) (CHANGELOG.md:840, 1.21.3)
  - What RN does (src/lib/sieve/generator.ts:94) Body tests implement negative, prefix, suffix and pattern comparisons. Check generated script after editing a legacy rule. Spot-check on device.

- [ ] **Header tests on existing mail** (to build, P3)
  - What WEB does (lib/sieve/generator.ts:36)
    - Rules on List-Unsubscribe and other headers that aren't text can be applied to existing messages (#1710) (CHANGELOG.md:841, 1.21.3)
  - What RN does (src/lib/sieve/retroactive.ts:66) Custom headers pass syntax checks. Fetch type must also match non-text headers.
  - Fix hint. Read and unfold raw List-Unsubscribe and similar headers when applying to existing mail.

- [ ] **Spam and retroactive moves** (to build, P2)
  - What WEB does (lib/spam-applicable.ts:6)
    - A folder rule made from a message also catches mail the spam filter flagged but the server still delivers to the Inbox (#2076) (CHANGELOG.md:152, 1.24.0)
    - Mail a rule moves out of Spam when it runs on existing messages is counted (#1900) (CHANGELOG.md:580, 1.22.1)
  - What RN does (src/lib/sieve/retroactive-run.ts:75) An existing-message move writes mailboxIds alone.
  - Fix hint. Account for spam guard exceptions and update junk keywords and training on moves out of Spam.

- [x] **Managed filters** (implemented in `92a7c070`)
  - What WEB does (lib/sieve/server-rules.ts:24)
    - Rules a mail host manages outside Bulwark keep running next to your filters, and the filters page lists them read-only as "Server rules" (#1276) (CHANGELOG.md:658, 1.22.0)
    - On Stalwart 1.2, which keeps the auto-reply in a script named "managed", filters and the auto-reply work together. A reply set before the update moves over with the next save (#1849) (CHANGELOG.md:687, 1.22.0)
    - Stalwart's own rules run for every sender while an auto-reply for some senders doesn't answer (#1862) (CHANGELOG.md:588, 1.22.1)
  - What RN does (src/lib/sieve/server-rules.ts, src/lib/sieve/generator.ts, src/lib/sieve/parser.ts, src/stores/filter-store.ts, src/screens/settings/FilterSettings.tsx) Recognizes Stalwart's `managed` script and legacy vacation scripts, preserves host-managed rules on save, includes them outside restricted vacation audiences, and lists them read-only as "Server rules".

- [x] **Vacation state** (to build, P2)
  - What WEB does (lib/sieve/stalwart-vacation.ts:33)
    - Out of office shows as on only within its period and as the server runs it, turning it off from the sidebar ends its forwarding too, and its recipients survive a save that is still under way (#2219) (CHANGELOG.md:144, 1.24.0)
  - What RN does (src/lib/vacation-status.ts:14) Date-aware status exists and src/stores/filter-store.ts:417 checks the active script. Save races and linked forwarding span two stores.
  - Fix hint. Use effective status consistently, disable linked forwarding together and merge edits made during an in-flight save.

- [x] **Orphaned rules** (to build, P2)
  - What WEB does (lib/sieve/plugin-sections.ts:98)
    - Settings > Filters lists filter rules left by a plugin that isn't installed, as "Rules from" and its id, and lets you remove them (CHANGELOG.md:89, 1.24.0)
  - What RN does (src/lib/sieve/parser.ts:42) The app recognises external sections but lacks ownership controls for orphaned plugin rules.
  - Fix hint. Preserve foreign sections verbatim and provide explicit removal for an orphan. Don't discard them on edit.

### Calendar, scheduling and tasks

- [ ] **Short event form** (to build, P3)
  - What WEB does (components/calendar/event-modal.tsx:86)
    - The event editor opens on a short form with example text in its fields. Show as, status, visibility, colour and files sit under "More options", which opens by itself for an event that uses one of them. "Find a time" under the people opens everyone's free time there, in place of Suggest times and "Availability…" (CHANGELOG.md:259, 1.23.0)
  - What RN does (src/components/calendar/EventModal.tsx:933) Availability exists in the full editor.
  - Fix hint. Open a short form and put advanced fields and the people/free-time view under More options.

- [x] **Week strip and continuous agenda** (implemented in `df1c0873`)
  - What WEB does (components/calendar/phone-week-strip.tsx:68)
    - On a phone the calendar opens on a week strip over one continuous list of days, with a line for now. The views are in the menu under the title, the header is one row, a swipe pages through the weeks, and each phone keeps the view last picked on it (CHANGELOG.md:260, 1.23.0)
  - What RN does (src/screens/CalendarScreen.tsx:189) Separate week and agenda views remain. Agenda skips tasks (:372).
  - Fix hint. Couple the title view menu and seven-day strip to one scrolling list, including task days. See components/calendar/phone-week-strip.tsx:68.

- [ ] **Team calendars** (to build, P3)
  - What WEB does (lib/team-availability.ts:16)
    - Team week and Team month show the people or contact group you add as rows and mark for each day who is away, partly busy or tentative, with a count of the people away (#1878) (CHANGELOG.md:100, 1.24.0)
  - What RN does (src/api/calendar-availability.ts:119) Individual availability is available but there is no team grid.
  - Fix hint. Add week/month member rows, group expansion, tentative and partial states and away totals.

- [x] **Event visibility** (to build, P2)
  - What WEB does (components/calendar/event-privacy-icon.tsx:9)
    - Private and hidden events carry a mark in the agenda and on event cards (#2195) (CHANGELOG.md:101, 1.24.0)
    - An event's status can be set to confirmed, tentative or cancelled in the event editor (#1909) (CHANGELOG.md:563, 1.22.1)
    - New all-day events start as free and timed ones as busy, also from the quick editor (#1684) (CHANGELOG.md:761, 1.21.3)
    - The event editor sets Show as (Busy or Free) and Visibility (Public, Private or Hidden), which decides what people you share the calendar with see (#1712) (CHANGELOG.md:796, 1.21.3)
  - What RN does (src/components/calendar/EventModal.tsx:421) Event saves cover time, reminders and location but omit explicit busy, visibility and status choices.
  - Fix hint. Expose free/busy, privacy and confirmed/tentative/cancelled. Default all-day to free and timed to busy. Mark private and hidden events on every view.

- [ ] **Task date from selected day** (to build, P3)
  - What WEB does (components/calendar/empty-space-context-menu.tsx:29)
    - "New task" from a right-click on a day fills in that day as the due date (#2190) (CHANGELOG.md:102, 1.24.0)
  - What RN does (src/lib/task-editor.ts:79) The task editor uses existing due values.
  - Fix hint. Allow a day action to seed the new task due date.

- [ ] **Past-event warning** (to build, P3)
  - What WEB does (components/calendar/event-modal.tsx:86)
    - The event editor says "This event is in the past: attendees will not be notified." where that is the case (#2073) (CHANGELOG.md:103, 1.24.0)
  - What RN does (src/components/calendar/EventModal.tsx:458) Scheduling decisions exist without the past-event warning.
  - Fix hint. Tell the organizer when attendees won't be notified before save.

- [x] **Writable shared defaults** (to build, P2)
  - What WEB does (stores/collection-defaults.ts:10)
    - A shared address book or calendar you can write to can be the default for new contacts and events (#2109) (CHANGELOG.md:104, 1.24.0)
    - A calendar someone shared with you can be shared on when you hold the share right (#1939) (CHANGELOG.md:472, 1.22.2)
  - What RN does (src/components/calendar/CalendarSidebarDrawer.tsx:343) isOwn gates Set default and Share. src/components/settings/ContactsSettings.tsx:312 also excludes shared books.
  - Fix hint. Use write and share rights independently and preserve the owner with each default.

- [ ] **Shared calendar loading** (to build, P2)
  - What WEB does (components/calendar/use-calendar-loading.ts:18)
    - The calendars and events of shared accounts load a few at a time instead of one after the other (#2203) (CHANGELOG.md:136, 1.24.0)
    - Changes in the calendars of shared accounts reach the open calendar (#2209) (CHANGELOG.md:162, 1.24.0)
    - Saving or deleting an event reloads only the changed account's events (#1857) (CHANGELOG.md:497, 1.22.2)
    - Creating or deleting an event reloads only that account's events (#1857) (CHANGELOG.md:584, 1.22.1)
  - What RN does (src/stores/calendar-store.ts:85) Shared IDs are scoped but refresh and mutation throughput need per-account scheduling.
  - Fix hint. Refresh the changed owner only, consume live changes for shared IDs and bound parallel reads.

- [ ] **Delegated organizer** (deferred epic, P2: requires ParticipantIdentity delegation UI and acting-on-behalf scheduling flow)
  - What WEB does (lib/calendar-delegate.ts:84)
    - A meeting made in someone else's shared calendar is organised by that calendar's owner, so invitations go out (#2158) (CHANGELOG.md:161, 1.24.0)
    - An event in someone else's calendar can be organised on behalf of its owner (#1761) (CHANGELOG.md:798, 1.21.3)
    - Invitations in a shared calendar show and are answered as its owner (#1760) (CHANGELOG.md:844, 1.21.3)
  - What RN does (src/components/calendar/EventModal.tsx:445) New organizers default to currentUserEmails[0].
  - Fix hint. Read the calendar owner's ParticipantIdentity with scheduling rights, distinguish acting on behalf and use that identity for invitations and RSVP.

- [x] **UTC subscriptions** (to build, P2)
  - What WEB does (lib/ics-utc-times.ts:119)
    - Subscribed ICS calendars read event times with a `Z` as UTC (bulwarkmail/desktop#14) (CHANGELOG.md:163, 1.24.0)
  - What RN does (src/lib/calendar-feed-diff.ts:20) Feed comparison carries timeZone. UTC import must be correct before comparison.
  - Fix hint. Normalise Z times as UTC before constructing local dates and compare mirrored events after refresh.

- [ ] **Event categories** (to build, P3)
  - What WEB does (lib/calendar-categories.ts:11)
    - Events show and edit their categories (#1820) (CHANGELOG.md:292, 1.23.0)
  - What RN does (src/components/calendar/EventModal.tsx:421) No event category editor in the save payload.
  - Fix hint. Round-trip event keywords and show categories on details.

- [x] **Map provider** (to build, P2)
  - What WEB does (components/calendar/event-detail-popover.tsx:13)
    - "Map service for addresses" in the calendar settings picks the service an event's address opens in (#1972) (CHANGELOG.md:293, 1.23.0)
    - With third-party traffic turned off by the admin, an address in the full event view no longer links to Google Maps (CHANGELOG.md:387, 1.23.0)
  - What RN does (src/components/calendar/EventDetailSheet.tsx:247) Map URLs follow the platform.
  - Fix hint. Add a map service preference and make external map actions unavailable under third-party restrictions. Keep copy available.

- [ ] **Occupied time slots** (to build, P3)
  - What WEB does (components/calendar/time-grid-body.tsx:132)
    - A free strip beside events keeps an occupied slot clickable for a new event (#2011) (CHANGELOG.md:295, 1.23.0)
    - Clicking the lower half of an hour starts the new event at half past (#1874) (CHANGELOG.md:586, 1.22.1)
  - What RN does (src/components/calendar/WeekView.tsx:295) Native grid interactions differ from slot precision in the web view.
  - Fix hint. Reserve a hit strip next to an occupied slot and translate the lower half-hour correctly.

- [ ] **Room booking** (deferred epic, P2: requires resource principal finder UI and free/busy scheduling flow)
  - What WEB does (components/calendar/resource-finder.tsx:19)
    - "Rooms and resources" in the event editor finds rooms and equipment and invites them (CHANGELOG.md:296, 1.23.0)
  - What RN does (src/components/calendar/EventModal.tsx:920) The attendee editor focuses on people.
  - Fix hint. Query room and equipment principals, show availability and send resource invitations with the right role.

- [ ] **Booking pages and meeting polls** (deferred epic, P2: full standalone scheduling app with public guest links and admin policy gates; out of scope for mobile rework)
  - What WEB does (components/calendar/booking-pages.tsx:23)
    - "Booking pages" publish times others can book, with the requests to review in the calendar, and "Meeting polls" let guests vote on times and open the chosen one as an event. Guest pages are in the guest's language and are not part of Lite (CHANGELOG.md:297, 1.23.0)
    - Meeting polls and booking pages have switches under Admin > Settings > Scheduling, which win over `MEETING_POLLS_ENABLED` and `BOOKING_PAGES_ENABLED`. While they are off, the calendar shows admins "Turn on meeting polls" and "Turn on booking pages" (CHANGELOG.md:123, 1.24.0)
  - What RN does (src/screens/CalendarScreen.tsx:120) No booking or meeting-poll entry points.
  - Fix hint. Respect effective scheduling gates. Add creation, requests, voting links and finalisation with the webmail scheduling contract, including non-persistent SSO sessions (59623917c).

- [ ] **Date display settings** (to build, P3)
  - What WEB does (components/calendar/event-date-field.tsx:29)
    - The event editor follows the date format and first day of the week from the settings (#1824) (CHANGELOG.md:378, 1.23.0)
    - The 12- or 24-hour setting applies to the event and task editors, contact events, missed reminders, search previews, the outbox, mail transfers and settings lists, and contact birthdays and anniversaries follow the date order setting. Time fields read times typed as 1430 or 2:30 pm, also in full-width or Arabic-Indic digits (#1616) (CHANGELOG.md:1053, 1.21.1)
  - What RN does (src/components/calendar/WeekView.tsx:295) Time-format support exists but date order, week origin and editor fields use separate formatting paths.
  - Fix hint. Apply preferred numeric order, first weekday and 12/24 hour choice across event, task and contact editors.

- [x] **Shared and explicit colours** (to build, P2)
  - What WEB does (lib/calendar-event-color.ts:13)
    - An event saved in a shared calendar keeps that calendar's colour, and saving an all-day event leaves the week view's hours where they were (#1970) (CHANGELOG.md:379, 1.23.0)
    - An event's own colour shows in a shared calendar that has a local colour (#2072) (CHANGELOG.md:380, 1.23.0)
  - What RN does (src/lib/calendar-utils.ts:681) A local shared colour wins ahead of an explicit event colour.
  - Fix hint. Prefer the event's own colour, retain the calendar's override after save and avoid resetting the week viewport.

- [ ] **Group invitation answers** (to build, P2)
  - What WEB does (lib/calendar-reply-state.ts:18)
    - An accepted invitation shows as answered when one of your group addresses is invited first (#1793) (CHANGELOG.md:381, 1.23.0)
    - Accepting an invitation takes one click when the calendar hasn't loaded its dates yet (#1893), and an invitation that writes your address as MAILTO: shows as accepted (#1907) (CHANGELOG.md:585, 1.22.1)
    - Answering an invitation that names one of your own addresses as organizer no longer sends it on to its guests (#1797) (CHANGELOG.md:699, 1.22.0)
  - What RN does (src/lib/calendar-invitation.ts:74) The reply helper understands organizer addresses. Group identity and unloaded calendar state require explicit handling.
  - Fix hint. Resolve aliases and groups before RSVP, queue one answer while loading and suppress self-organizer replies.

- [ ] **Recurrence boundaries** (to build, P2)
  - What WEB does (lib/recurrence-expansion.ts:34)
    - A weekly series that repeats every few weeks keeps its earlier weekdays in the right week (#2103) (CHANGELOG.md:382, 1.23.0)
    - Saving a series from one occurrence no longer says it is no longer available, and dragging an occurrence with "This and all following" starts the rest of the series at the new time (CHANGELOG.md:700, 1.22.0)
    - An occurrence moved to another day shows at its new time (#1746) (CHANGELOG.md:845, 1.21.3)
  - What RN does (src/lib/recurrence-expansion.ts:1) Native expands occurrences and stores overrides.
  - Fix hint. Check every-N-week anchors, resolve the master on series save and include moved exceptions whose original dates lie outside the window.

- [ ] **Saved event reconciliation** (to build, P3)
  - What WEB does (components/calendar/use-calendar-save.ts:27)
    - The saved event shows after the event editor closes (#2141) (CHANGELOG.md:383, 1.23.0)
  - What RN does (src/stores/calendar-store.ts:1587) Cross-owner saves trigger reloads.
  - Fix hint. Reconcile the saved event before closing and focus its new date.

- [x] **Export participant roles and links** (implemented in `eba8e6ce`)
  - What WEB does (lib/calendar-ics-export.ts:123)
    - Exported events keep their attendees' roles and a valid link (#1986) (CHANGELOG.md:384, 1.23.0)
  - What RN does (src/lib/calendar-ics-export.ts:191) ATTENDEE writes CN, PARTSTAT and RSVP without ROLE. URL is emitted directly (:168).
  - Fix hint. Emit attendee roles and a validated, escaped link.

- [ ] **DST boundaries** (to build, P2)
  - What WEB does (lib/calendar-zoned-time.ts:4)
    - Event ends and "1 day before" alerts stay right across clock changes, and every week of a series of multi-day timed events ends on time (CHANGELOG.md:385, 1.23.0)
  - What RN does (src/lib/event-editor-times.ts:84) Event wall-time conversion exists. Elapsed duration and a day-before alert differ across DST.
  - Fix hint. Use calendar arithmetic for relative days and keep event zones during expansion and alert scheduling.

- [ ] **Calendar links and invitations** (to build, P3)
  - What WEB does (components/calendar/use-calendar-links.ts:24)
    - A webcal link offers your calendar accounts, a cancelled event no longer offers a reply, and the week starts on its first day again after the editor beside it closes (CHANGELOG.md:386, 1.23.0)
  - What RN does (src/screens/CalendarScreen.tsx:1410) The import selector restricts destinations to own calendars.
  - Fix hint. Route webcal by account, omit responses for cancellations and preserve the first day when the editor closes.

- [ ] **Month labels and grid layout** (to build, P3)
  - What WEB does (components/calendar/calendar-month-view.tsx:27)
    - The week view shows the whole week in a 1280 px window, and month view names the month next to its first day (CHANGELOG.md:388, 1.23.0)
    - Events on earlier days stay in the top row of the month view next to a new event (#1759). The calendar stays on the same days when you go back to its Pro tab (#1762), the view picked in one tab stays with other tabs open (#1727), and hidden calendars and the view are kept when an expired session signs back in (#1790) (CHANGELOG.md:846, 1.21.3)
  - What RN does (src/components/calendar/MonthView.tsx:1) The native month grid has its own placement and heading rules.
  - Fix hint. Keep early days in the first week and name the visible month when scrolling. The desktop width issue is separate.

- [x] **Attendee list** (already in app)
  - What WEB does
    - The +N button in the event popover shows every participant (#1940) (CHANGELOG.md:471, 1.22.2)
  - What RN does (src/components/calendar/EventDetailSheet.tsx:215) Details render separately from the compact card. Check the full participant list with many attendees. Spot-check on device.

- [ ] **Event attachments** (deferred epic, P2: requires attachment link upload/management UI in EventModal)
  - What WEB does (components/calendar/event-attachments.tsx:29)
    - Events show their attached files, and files can be added and removed in the event editor (#1597) (CHANGELOG.md:659, 1.22.0)
  - What RN does (src/components/calendar/EventModal.tsx:433) Location and video links exist without editable file attachments.
  - Fix hint. Read attachment links, upload against the correct account and preserve other link types on removal.

- [ ] **Forward invitations** (to build, P3)
  - What WEB does (lib/calendar-forward.ts:22)
    - "Forward…" sends a meeting invitation on to someone else. The organizer sees that the reply comes from someone who wasn't invited and can add them to the meeting (#1797) (CHANGELOG.md:660, 1.22.0)
  - What RN does (src/components/calendar/EventDetailSheet.tsx:215) The detail view opens meetings without a forward-invitation action.
  - Fix hint. Forward an invitation with organizer and UID intact and explain the recipient status.

- [ ] **Pending invitations** (to build, P3)
  - What WEB does (lib/calendar-pending-invitations.ts:10)
    - The sidebar lists the invitations you haven't answered yet (#1669) (CHANGELOG.md:661, 1.22.0)
  - What RN does (src/components/calendar/CalendarSidebarDrawer.tsx:148) Calendar groups have no unanswered invitation queue.
  - Fix hint. List outstanding invites and open the correct owner on tap.

- [ ] **Default event duration** (to build, P3)
  - What WEB does (stores/settings-state.ts:759)
    - "Default event length" in Settings > Calendar sets how long a new event is (#1318) (CHANGELOG.md:662, 1.22.0)
  - What RN does (src/lib/calendar-new-event.ts:77) New event timing has no configurable duration.
  - Fix hint. Read a validated default length at each new-event entry.

- [ ] **Calendar subscriptions and visibility** (to build, P3)
  - What WEB does (stores/settings-state.ts:780)
    - "Hide shared calendars you haven't subscribed to" keeps calendars others share with you out of Calendar until you subscribe to them in the settings (#1731) (CHANGELOG.md:564, 1.22.1)
    - Hidden calendars stay hidden after signing out and in other browsers (#1845) (CHANGELOG.md:697, 1.22.0)
  - What RN does (src/components/calendar/CalendarSidebarDrawer.tsx:148) Shared calendar listing and visibility are local.
  - Fix hint. Offer hide-unsubscribed separately from manual hiding and sync hidden IDs per owner.

- [ ] **Feed refresh outside Calendar** (to build, P2)
  - What WEB does (lib/calendar-subscription-sync.ts:8)
    - Calendar subscriptions refresh on schedule on every page, not only while the calendar is open (#716) (CHANGELOG.md:698, 1.22.0)
  - What RN does (src/screens/CalendarScreen.tsx:432) Feed sync starts from calendar mount and foreground.
  - Fix hint. Move due checks to authenticated app lifecycle and coalesce concurrent refreshes.

- [ ] **Named colours and notices** (to build, P3)
  - What WEB does (lib/calendar-event-color.ts:6)
    - Event colours that other calendar apps write as colour names show, calendar notices show their whole text in the bell list and toasts (#1834), "Tomorrow" follows the display time zone (#1851), and a week that fits the pane has no empty scrollbar under it (CHANGELOG.md:701, 1.22.0)
  - What RN does (src/lib/calendar-utils.ts:649) Saved calendar colour is returned directly.
  - Fix hint. Normalise named CSS colours and retain the original value when untouched.

- [ ] **Changing a meeting with guests** (to build, P2)
  - What WEB does (components/calendar/use-calendar-event-actions.ts:28)
    - Dragging or resizing an event with attendees asks first. The organizer moves it and notifies the attendees; an attendee moves only their own copy (#1752) (CHANGELOG.md:799, 1.21.3)
  - What RN does (src/components/calendar/EventModal.tsx:437) The save path decides whether to send scheduling messages.
  - Fix hint. Require confirmation before attendee-visible time changes from gestures. Suppress attendee-only edits when not organizer.

- [ ] **Event location on tiles** (to build, P3)
  - What WEB does (components/calendar/event-card.tsx:81)
    - Month, week and day tiles show the event's location (#1686). The event popover shows the whole description, and the description field in the editor is taller (#1777) (CHANGELOG.md:801, 1.21.3)
  - What RN does (src/components/calendar/EventBlock.tsx:45) Timed tile layout prioritises title and time.
  - Fix hint. Show location when space permits on day, week and month.

- [ ] **Copy read-only events** (to build, P3)
  - What WEB does (components/calendar/copy-to-calendar-dialog.tsx:21)
    - "Copy to calendar…" copies an event from a subscribed or read-only calendar into one of your own (#1513) (CHANGELOG.md:802, 1.21.3)
  - What RN does (src/components/calendar/EventDetailSheet.tsx:215) Read-only event details lack Copy to calendar.
  - Fix hint. Create an independent event with a new UID in a writable destination.

- [x] **Meeting reply presentation** (implemented in `eba8e6ce`)
  - What WEB does (components/email/calendar-invitation-banner.tsx:59)
    - A meeting reply shows as a reply, without the sender warning, the answer buttons or the update number (#1688), and the invitation banner is reset when you open another message (#1811) (CHANGELOG.md:832, 1.21.3)
  - What RN does (src/components/email/CalendarInvitationBanner.tsx:1) Invitation parsing and organizer checks exist.
  - Fix hint. Distinguish iTIP REPLY from an invitation before showing warnings, response buttons or scheduling actions.

- [x] **Event location** (already in app)
  - What WEB does
    - An event's location reaches the guests' calendars (#1674) (CHANGELOG.md:842, 1.21.3)
  - What RN does (src/components/calendar/EventModal.tsx:433) Save uses buildLocations. Verify a plain location on a guest copy including the Stalwart 1.1.1 fix. Spot-check on device.

- [ ] **Duplicate group calendars** (to build, P3)
  - What WEB does (lib/calendar-visibility.ts:22)
    - A group's calendar is listed once when two signed-in logins are members of the group (#1676) (CHANGELOG.md:843, 1.21.3)
  - What RN does (src/stores/calendar-store.ts:85) IDs are account-scoped within a login.
  - Fix hint. Deduplicate the same group calendar reached by two logins without conflating different owners.

- [x] **CalDAV task recognition and recurrence** (already in app)
  - What WEB does
    - Task-only lists show below the calendars in the month, week and day views, with the same tick as in Tasks, and their tasks show on the grid (#1589) (CHANGELOG.md:1038, 1.21.1)
    - Task lists made in other CalDAV apps such as iOS, Thunderbird or DAVx5, and empty ones, are recognised as task lists (#1605) (CHANGELOG.md:1039, 1.21.1)
    - Repeating tasks, such as ones made in CalDAV apps or on Stalwart, show and print on every day they are due in the month, week and day views. Checking one off completes only that occurrence, and opening one edits the series (#1621) (CHANGELOG.md:957, 1.21.2)
  - What RN does (src/lib/calendar-component-detection.ts:28) Task-like objects include CalDAV shapes. src/lib/calendar-tasks.ts:63 expands due occurrences. Check task-only lists and moved dates. Spot-check on device.

- [ ] **New calendar owner** (to build, P3)
  - What WEB does (components/calendar/create-calendar-modal.tsx:19)
    - A calendar made while managing a shared or group account in the settings is created in that account and listed under it, the settings group shared calendars by account, and a new calendar is offered only where the account allows one (#1617) (CHANGELOG.md:1055, 1.21.1)
  - What RN does (src/stores/calendar-store.ts:1518) Existing collection actions use the account ID.
  - Fix hint. Carry the selected shared owner through calendar creation and refresh that account.

- [ ] **Empty task calendars** (to build, P3)
  - What WEB does (lib/calendar-component-detection.ts:30)
    - A new calendar made for tasks is offered as a task list while it is still empty (#1595), and the calendar of an account added second shows without a reload (#1618) (CHANGELOG.md:1056, 1.21.1)
  - What RN does (src/lib/calendar-component-detection.ts:49) Content scanning deliberately excludes empty calendars.
  - Fix hint. Remember explicit task-list creation until the first task exists.

- [x] **Internal invitations** (already in app)
  - What WEB does
    - Invitations between two of the organisation's own domains on the same server no longer warn about missing authentication. The domains are the ones the External sender chip counts as internal (#1593) (CHANGELOG.md:1058, 1.21.1)
  - What RN does (src/lib/calendar-invitation.ts:546) Local mail without authentication results accepts the configured internal domains. Check known and external domains separately. Spot-check on device.

- [x] **Pending task classification** (already in app)
  - What WEB does
    - Tasks without progress show under Pending (#2193) (CHANGELOG.md:164, 1.24.0)
  - What RN does (src/components/calendar/TasksSheet.tsx:71) A task without progress is neither completed nor cancelled. Check Pending on a server-created task. Spot-check on device.

- [ ] **Live task selection** (to build, P2)
  - What WEB does (components/calendar/task-list-view.tsx:58)
    - The open task panel follows a change made to the task in the list (#2189) (CHANGELOG.md:165, 1.24.0)
    - Date-only due dates show on their own day, and the task list opens and deletes the next open occurrence of a repeating task (#2138, #2135) (CHANGELOG.md:391, 1.23.0)
  - What RN does (src/components/calendar/TasksSheet.tsx:190) List filters and editor selection need one source of truth. Date-only handling exists in src/lib/calendar-utils.ts:75.
  - Fix hint. Resolve the active task by owner, series and occurrence after updates, including deletion and date-only due days.

- [ ] **Repeating task scope** (to build, P2)
  - What WEB does (lib/recurrence-scope-edit.ts:379)
    - Editing or deleting a repeating task asks whether it applies to "This task only", "This and following tasks" or "All tasks", as events do (#1978) (CHANGELOG.md:298, 1.23.0)
    - Setting a repeating task's due date from its menu asks which occurrences to change (CHANGELOG.md:392, 1.23.0)
    - Ticking off a repeating task completes the right occurrence when the series changed on another device (#1949) (CHANGELOG.md:498, 1.22.2)
    - Ticking off a repeating task completes one occurrence and keeps the series' dates, and the task list stays fast with long-running repeating tasks (#1889) (CHANGELOG.md:587, 1.22.1)
    - A task with a due date can repeat daily, weekly, monthly, yearly or by a custom rule (#1647) (CHANGELOG.md:804, 1.21.3)
  - What RN does (src/stores/calendar-store.ts:1640) Per-occurrence completion exists. The standalone editor (src/lib/task-editor.ts:58) lacks a full rule and scope workflow.
  - Fix hint. Reuse the occurrence patch logic for list ticks, due changes, edit and delete. Support this, following and all plus custom recurrence anchored to due.

- [ ] **Task links and subtasks** (to build, P3)
  - What WEB does (lib/task-links.ts:25)
    - The task editor lists a task's links, and a task a plugin made from a message opens that message (CHANGELOG.md:299, 1.23.0)
    - Subtasks show under their parent task, and "Add subtask…" adds a new one (#1048) (CHANGELOG.md:663, 1.22.0)
  - What RN does (src/components/calendar/TasksSheet.tsx:190) Flat task rows lack nested tasks and source links.
  - Fix hint. Read relatedTo and links, create children with parent IDs and route message links under their account.

- [x] **Timed task persistence** (already in app)
  - What WEB does
    - Timed tasks keep their time zone, so they no longer move by an hour on iPhones that sync over ActiveSync (#1974) (CHANGELOG.md:389, 1.23.0)
  - What RN does (src/lib/task-editor.ts:106) Existing timed tasks keep their own valid zone. Check iPhone edits and a new floating task across DST. Spot-check on device.

- [ ] **Due-relative reminders** (to build, P2)
  - What WEB does (components/calendar/task-modal.tsx:96)
    - A task reminder counts from the due date, so it fires on phones and moves with the task (#1828). A repeating task with a start date repeats from its start, as on phones and in CalDAV clients, and ticking it off moves it to its next start (#1850) (CHANGELOG.md:702, 1.22.0)
  - What RN does (src/lib/task-editor.ts:114) Due date and zone are saved without a due-relative reminder editor.
  - Fix hint. Anchor alerts to due and move them when due changes.

- [ ] **Standalone Tasks view** (to build, P3)
  - What WEB does (stores/settings-state.ts:349)
    - "Tasks as their own app" in Settings > Calendar gives tasks an icon in the app bar, with All, Pending, Overdue, Completed and the task lists in its sidebar. It is off by default (#1698) (CHANGELOG.md:803, 1.21.3)
  - What RN does (src/screens/CalendarScreen.tsx:534) Tasks are a sheet inside Calendar.
  - Fix hint. Add showTasksApp and a routable tab when enabled.

### Contacts and Files

- [ ] **Contact selection and creation** (to build, P3)
  - What WEB does (components/contacts/contact-selection-view.tsx:60)
    - Contacts are selected with one checkbox per row, or a long press on a phone. The detail pane then shows who is selected, with Send email and every other action for all of them. A new contact opens on name, email and phone, with the other fields one click away and "Save to" beside Save (CHANGELOG.md:261, 1.23.0)
  - What RN does (src/screens/ContactsScreen.tsx:467) Long-press, count and actions exist. Checkboxes appear only in selection mode (src/components/contacts/ContactListRow.tsx:72). New contact starts with a long form (src/screens/ContactFormScreen.tsx:805).
  - Fix hint. Port the named selection summary and short name, email and phone form with Save to by Save. Reveal existing or requested fields as in components/contacts/contact-form.tsx:616.

- [ ] **Files actions and selection** (to build, P3)
  - What WEB does (components/files/file-details-panel.tsx:86)
    - Upload sits in the Files header with New beside it, and the details pane shows what is selected and what can be done with it in words, instead of a row of icons in the header. Empty trash shows only while the trash holds something (CHANGELOG.md:262, 1.23.0)
  - What RN does (src/screens/FilesScreen.tsx:1006) New and Upload are already in the header (:1093). Selection swaps to icon actions.
  - Fix hint. Label selection actions and reflect the selected files, folders and totals in details as in components/files/file-details-panel.tsx:86.

- [ ] **Recent shared mail** (to build, P3)
  - What WEB does (components/contacts/contact-activity.tsx:92)
    - Recent emails on a contact's card include mail in the shared mailboxes your unified mailbox includes, marked with their account (#1996) (CHANGELOG.md:300, 1.23.0)
  - What RN does (src/screens/ContactDetailScreen.tsx:365) The contact menu has actions without the unified recent-mail history.
  - Fix hint. Search permitted shared sources and deduplicate by account and message.

- [ ] **Directory departments** (to build, P3)
  - What WEB does (components/contacts/directory-browser.tsx:24)
    - Departments can be browsed and shared work profiles searched in Contacts (CHANGELOG.md:301, 1.23.0)
    - The directory can show only people or only groups (#1600) (CHANGELOG.md:666, 1.22.0)
  - What RN does (src/lib/contact-directory.ts:28) The directory normalises principals without a department browser or full profile filtering.
  - Fix hint. Add people/group filters, department hierarchy and searchable work fields under policy.

- [x] **Address-only group members** (to build, P2)
  - What WEB does (components/contacts/contact-group-detail.tsx:32)
    - A contact group shows and mails members stored as addresses only, and lists every member when its cards carry an account or login prefix, as in the Pro interface and the desktop app (#1971) (CHANGELOG.md:393, 1.23.0)
    - A contact's page lists its groups, and a group opens from there (#1881) (CHANGELOG.md:565, 1.22.1)
  - What RN does (src/screens/GroupDetailScreen.tsx:52) Members are resolved from stored contacts. A contact can be added to groups but lacks complete reverse memberships.
  - Fix hint. Retain address-only members, list all members and link each contact to its groups.

- [ ] **Contact search** (to build, P3)
  - What WEB does (components/contacts/contact-list.tsx:160)
    - Search finds contacts by department, job title and address (#2070) (CHANGELOG.md:394, 1.23.0)
  - What RN does (src/lib/contact-list-filters.ts:84) Advanced filters match title and address. The main query is separate (src/stores/contacts-store.ts:1331).
  - Fix hint. Search job, unit and postal fields in free text as well.

- [x] **Separate trusted senders** (implemented in `eba8e6ce`)
  - What WEB does (components/contacts/contact-duplicates-view.tsx:19)
    - Trusted Senders cards stay out of All, Uncategorized and the duplicates (#2108) (CHANGELOG.md:395, 1.23.0)
    - Blank categories written by iOS are hidden (#1826) (CHANGELOG.md:703, 1.22.0)
  - What RN does (src/stores/contacts-store.ts:1120) Trusted addresses have a dedicated collection. General lists and duplicate detection need consistent exclusion.
  - Fix hint. Exclude that book by identity, ignore whitespace-only categories and preserve trust lookup.

- [x] **Cross-account category rename** (to build, P2)
  - What WEB does (components/contacts/use-contacts-categories.ts:15)
    - Renaming a category changes it on every card the signed-in accounts reach and says which ones kept the old name (CHANGELOG.md:396, 1.23.0)
    - Deleting a contact removes it from other cards' related contacts, and a related contact that no longer exists can be removed (#1707). A birthday stored as a timestamp shows on its own day west of UTC (#1726) (CHANGELOG.md:847, 1.21.3)
  - What RN does (src/stores/contacts-store.ts:1331) Contact operations span cards and books.
  - Fix hint. Update related references on delete, propagate category renames across writable owners and report partial failures.

- [ ] **Company suggestions** (to build, P3)
  - What WEB does (components/contacts/organization-input.tsx:14)
    - The contact form suggests organisation names you already use (#1697), and a phone number can have a custom type (#1807) (CHANGELOG.md:805, 1.21.3)
  - What RN does (src/screens/ContactFormScreen.tsx:1091) Organisation is a free-text input.
  - Fix hint. Offer existing organisation names from the active book without overwriting typed text.

- [x] **Edits while saving** (implemented in `eba8e6ce`)
  - What WEB does (components/contacts/contact-form.tsx:290)
    - The contact editor is locked while a save is pending, so changes made in the meantime are no longer lost when it closes (#1636) (CHANGELOG.md:977, 1.21.2)
  - What RN does (src/screens/ContactFormScreen.tsx:654) The save control is disabled during submission. Fields remain individually editable.
  - Fix hint. Freeze all inputs while saving or retain a later revision for another save.

- [x] **Related contacts** (already in app)
  - What WEB does
    - Related contacts show by name instead of an id and open from the contact (#1578) (CHANGELOG.md:1059, 1.21.1)
  - What RN does (src/screens/ContactDetailScreen.tsx:703) Related names link to contact detail. Test a known UID and an unresolved one. Spot-check on device.

- [x] **Live file changes** (to build, P2)
  - What WEB does (stores/file-store.ts:296)
    - Files changed elsewhere show as soon as the server reports them (#2087) (CHANGELOG.md:397, 1.23.0)
  - What RN does (src/screens/FilesScreen.tsx:340) Folder reads fetch account nodes. The stream requests FileNode (src/api/push-stream.ts:53).
  - Fix hint. Subscribe the visible Files view to matching changes and refresh without losing selection.

- [ ] **Recent file names** (to build, P3)
  - What WEB does (stores/file-store.ts:136)
    - A renamed file shows under its new name in Recent (CHANGELOG.md:398, 1.23.0)
  - What RN does (src/screens/FilesScreen.tsx:727) Rename updates the node. Recent records store a separate name (src/lib/files-places.ts:97).
  - Fix hint. Update recent entries by stable ID and refresh renamed paths.

- [ ] **Download a folder** (to build, P3)
  - What WEB does (components/files/use-files-actions.ts:16)
    - "Download to a folder…" saves a folder from Files into a folder on your computer, without a zip. Zipping a folder is faster, as photos, videos and archives are stored as they are (#1810) (CHANGELOG.md:664, 1.22.0)
  - What RN does (src/screens/FilesScreen.tsx:566) Folder traversal builds a download set.
  - Fix hint. Support direct tree export to a chosen directory where the provider allows it and keep archive export available.

- [ ] **Sharing inventory** (to build, P3)
  - What WEB does (components/settings/share-collection-dialog.tsx:29)
    - "What you share" lists every folder, calendar and file you share with who has it, and you can stop sharing one from there (#1171) (CHANGELOG.md:665, 1.22.0)
  - What RN does (src/components/settings/DelegateSettings.tsx:1) Delegation and sharing controls are distributed across resources.
  - Fix hint. Collect outgoing shares with grantees, rights and links to each editor.

### Settings, connectivity and translations

- [ ] **Plain settings rows** (to build, P3)
  - What WEB does (components/settings/settings-section.tsx:62)
    - Lists, settings, the admin console and the setup wizard use plain rows and lines where they had boxes, cards and pills, and say things once: an empty folder, no search results, the message details. Each app, folder and action has one icon wherever it shows; contacts are two people and a contact group three (CHANGELOG.md:265, 1.23.0)
  - What RN does (src/screens/SettingsScreen.tsx:314) Native section wrappers and controls have independent styling.
  - Fix hint. Use a single row system with hairline separators and shared tap heights.

- [ ] **Onyx** (to build, P3)
  - What WEB does (lib/theme-onyx.ts:12)
    - Onyx is a new built-in theme in neutral black and graphite, with unread mail raised above read mail (CHANGELOG.md:302, 1.23.0)
  - What RN does (src/theme/builtin-themes.ts:36) The six built-ins omit Onyx.
  - Fix hint. Port both palettes and raised unread, read and field surfaces from lib/theme-onyx.ts:12–102.

- [ ] **Theme ownership** (to build, P3)
  - What WEB does (stores/theme-store.ts:119)
    - The theme you pick stays with your account, so the next person to sign in on the browser gets their own, and a theme's dark-mode rules apply from the first paint after a reload (CHANGELOG.md:403, 1.23.0)
    - The admin's default theme applies to new users also when it arrives after sign-in, and the login fields read left to right in right-to-left languages (#689) (CHANGELOG.md:848, 1.21.3)
  - What RN does (src/theme/colors.ts:47) activeThemeId is read from device-wide state.
  - Fix hint. Resolve defaults and overrides per login, including a late policy, and reset on sign-out.

- [ ] **Density choices** (to build, P3)
  - What WEB does (lib/density.ts:25)
    - "Regular without avatars" is a new list density in Settings > Appearance (#1840) (CHANGELOG.md:647, 1.22.0)
    - The mail list keeps working when synced settings carry a list density this version doesn't know (CHANGELOG.md:705, 1.22.0)
  - What RN does (src/theme/dynamic.ts:12) Four density variants are supported. The validator rejects regular-no-avatars.
  - Fix hint. Add the fifth mode, keep regular spacing and omit only the avatar. See lib/density.ts:25–60.

- [ ] **Language coverage** (to build, P3)
  - What WEB does (stores/locale-store.ts:9)
    - Slovenian (#2039) (CHANGELOG.md:318, 1.23.0)
    - Swedish (#1875) (CHANGELOG.md:673, 1.22.0)
  - What RN does (src/i18n/index.ts:92) The locale registry omits Slovenian and Swedish.
  - Fix hint. Add sl and sv catalogs with native-only strings and plural rules.

- [ ] **Translation completeness** (to build, P3)
  - What WEB does (stores/locale-store.ts:9)
    - The Simplified Chinese strings still in English are translated (#2088) (CHANGELOG.md:414, 1.23.0)
    - The web app sign-in and the folder name prompts use the formal address (CHANGELOG.md:416, 1.23.0)
    - The web app sign-in and the folder name prompts use the formal address (CHANGELOG.md:503, 1.22.2)
    - Portuguese is consistent Brazilian Portuguese (#1739) (CHANGELOG.md:853, 1.21.3)
  - What RN does (src/i18n/index.ts:128) Browser and native-only strings have independent translation coverage.
  - Fix hint. Merge Simplified Chinese, formal German and Brazilian Portuguese strings and check native fallbacks.

- [ ] **Accessible expansion** (to build, P3)
  - What WEB does (components/calendar/calendar-sidebar-panel.tsx:556)
    - Contacts and Calendar sidebar sections and row menus say whether they are open (#2049) (CHANGELOG.md:413, 1.23.0)
  - What RN does (src/components/calendar/CalendarSidebarDrawer.tsx:245) Native drawer controls have separate accessibility semantics.
  - Fix hint. Announce expanded and selected state for every collapsible section and action menu with VoiceOver and TalkBack.

- [ ] **Policy-aware notification settings** (to build, P3)
  - What WEB does (components/settings/notification-settings.tsx:85)
    - With Calendar or Contacts turned off by the admin, Settings > Notifications no longer shows calendar notifications and the reader no longer offers the contact card (#1984) (CHANGELOG.md:400, 1.23.0)
  - What RN does (src/components/settings/NotificationSettings.tsx:22) Settings visibility is independent of tab registration.
  - Fix hint. Hide calendar and contact notification rows under the corresponding feature gates.

- [x] **Reading width** (already in app)
  - What WEB does
    - The reading width syncs with the mobile app (CHANGELOG.md:404, 1.23.0)
    - "Centered" is a new reading width, and "About 80 characters" now holds about 80 characters a line (#1879) (CHANGELOG.md:467, 1.22.2)
    - With Reading width set to about 80 characters, the open message sits in a centred card as wide as the text, also in Mountain View conversations (#1690) (CHANGELOG.md:770, 1.21.3)
    - With Reading width set to about 80 characters, the message sits in the middle of the reading pane instead of at its start edge (#1640) (CHANGELOG.md:974, 1.21.2)
  - What RN does (src/stores/settings-store.ts:446) Reading width is stored and synced. Verify Centered and about 80 characters on a tablet and the narrow phone fallback. Spot-check on device.

- [x] **Private metadata sync** (already in app)
  - What WEB does
    - On Stalwart, the settings the mobile app shares sync through the account's metadata (#1967) (CHANGELOG.md:476, 1.22.2)
    - With settings sync on, settings sync with the Bulwark mobile app through the account's private Inbox metadata, on servers that offer it. A setting changed in the app shows up in the webmail and the other way round. Admin defaults and locked settings still apply, and when the account replaces settings you picked in this browser, a toast offers to keep this browser's (CHANGELOG.md:806, 1.21.3)
  - What RN does (src/stores/settings-sync-store.ts:215) Shared settings sync through private Inbox metadata on supporting accounts. Check Lite and full webmail edits. Spot-check on device.

- [ ] **Calendar view sync** (to build, P3)
  - What WEB does (stores/settings-sync.ts:399)
    - The calendar view syncs to your other devices with the settings (#1953) (CHANGELOG.md:496, 1.22.2)
  - What RN does (src/stores/settings-store.ts:862) Calendar default view is device-local.
  - Fix hint. Keep phone-specific choices local and map interoperable view preferences explicitly when browser sync is desired.

- [x] **Dismiss read notifications** (already in app)
  - What WEB does
    - A notification closes when its message is read in the app (#1930) (CHANGELOG.md:495, 1.22.2)
  - What RN does (src/lib/push-background-task.ts:644) The runtime tracks posted notifications and calls dismissNotificationAsync at :832. Check dismissal after reading in another client and locally. Spot-check on device.

- [ ] **Background badge** (to build, P3)
  - What WEB does (lib/app-badge-worker.ts:38)
    - The installed app's badge updates on a push while the app is closed (#1516) (CHANGELOG.md:807, 1.21.3)
  - What RN does (src/components/AppIconBadge.tsx:23) Foreground counts exist. A killed app depends on platform notification delivery.
  - Fix hint. Refresh badge totals on each background path including grouped catch-up.

- [x] **Draft notifications** (implemented in `b15176d5`)
  - What WEB does (lib/push-events.ts:19)
    - Saving a draft no longer sends a "New mail" push notification on Stalwart 1.0.3 and later, and a push that names no new mail stays silent when its preview fails (#1650) (CHANGELOG.md:817, 1.21.3)
  - What RN does (src/lib/push-background-task.ts:587) The task excludes $seen, $junk and already reported IDs but leaves $draft eligible. Older servers can still push draft changes.
  - Fix hint. Exclude drafts by keyword and role in JS, Kotlin and Swift before notification or badge changes.

- [x] **Stream reconnection** (already in app)
  - What WEB does
    - Push keeps working in Firefox, and a stream that fails to open is tried again instead of leaving the app polling (#2003) (CHANGELOG.md:351, 1.23.0)
  - What RN does (src/api/push-stream.ts:230) Stream recovery can fall back to polling and catch up on reconnect (:323,461,565). Test a failed initial connection and catch-up. Spot-check on device.

- [ ] **Notification and link context** (to build, P2)
  - What WEB does (components/mail/use-mail-deep-links.ts:56)
    - A message opened from a link or a notification keeps the folder that was open when its own folder can't be loaded. Before, the list of the folder that was open showed under the other folder's name (CHANGELOG.md:352, 1.23.0)
    - With several accounts signed in, a link or bookmark to a message has to name its account (links copied from Bulwark do); an older link opens nothing and says so. With one account signed in, old links open as before, also in the Pro interface (CHANGELOG.md:912, 1.21.2)
  - What RN does (src/screens/UnifiedInboxScreen.tsx:346) Navigation carries shared account IDs. Restoring the previous folder and owner on deep-link return is separate.
  - Fix hint. Save the previous navigation state, bind the target login before reading and restore on back.

- [x] **Identity reloads** (already in app)
  - What WEB does
    - Switching accounts while the sender addresses reload in the background no longer gives the new account the old one's addresses (CHANGELOG.md:405, 1.23.0)
    - A newly added account no longer takes another account's default sender (#1644), and a new message starts from the primary identity when "Reply from the address it was sent to" is on (#1711) (CHANGELOG.md:821, 1.21.3)
  - What RN does (src/stores/settings-store.ts:1145) Identity responses are guarded against account mismatch. Switch accounts during reload. Spot-check on device.

- [ ] **Attachment storage budgets** (to build, P3)
  - What WEB does (components/settings/about-data-settings.tsx:165)
    - Settings > Offline has "Total size of kept attachments" for each account. The browser offers 1 GB and 2 GB, the desktop app also 5, 10 and 25 GB and No limit. The default stays 2 GB, and an admin's cap still applies (#1629) (CHANGELOG.md:956, 1.21.2)
  - What RN does (src/stores/offline-cache-store.ts:1) Offline mail has device budgets rather than a separate attachment budget per account.
  - Fix hint. Add account-scoped attachment limits and skip downloads that would immediately be evicted.

- [x] **Default tags** (already in app)
  - What WEB does
    - Admins can pick the tags new users start with in the Defaults section of Admin > User policy, for everyone or per scope, or with `defaults.emailKeywords` in policy.json. An empty list gives new users no tags. Without a default, new users still get the seven colour tags, and accounts that already have tags keep them (#1612) (CHANGELOG.md:960, 1.21.2)
  - What RN does (src/stores/keywords-store.ts:120) New tag sets can use the organisation default. Verify a fresh login and an explicitly customised list. Spot-check on device.

- [x] **Recipient visibility** (already in app)
  - What WEB does
    - The Recipient directory section in Admin > User policy can keep the accounts people see to the domains of their own addresses (Own domains only) and hide account names such as noreply (Hidden accounts). It covers the contacts directory, recipient suggestions, sharing, delegation, free/busy and plugin lookups. Stalwart itself still lists every account to a client that asks (#1635) (CHANGELOG.md:962, 1.21.2)
  - What RN does (src/lib/directory-scope.ts:1) Directory visibility has a policy-aware scope. Check a restricted group and the personal book. Spot-check on device.

- [x] **Policy list defaults** (implemented in `1e7b9cfa`)
  - What WEB does (stores/settings-policy.ts:102)
    - List settings in the policy defaults, such as the attachment reminder's keywords, apply to users who never changed them (#1672) (CHANGELOG.md:704, 1.22.0)
  - What RN does (src/stores/policy-store.ts:173) The app sanitises the effective policy independently of browser settings.
  - Fix hint. Accept only known list-valued defaults and validate their members before use.

- [x] **Invalid domain labels** (verified in `src/lib/idn.ts:58-61`, `src/lib/__tests__/idn.test.ts:40`)
  - What WEB does (lib/idn.ts:25)
    - A domain with an `xn--` label that isn't valid Punycode is refused on every Node version (#2085) (CHANGELOG.md:415, 1.23.0)
  - What RN does (src/lib/idn.ts:1) The native IDN helper and server validation use different engines.
  - Fix hint. Require valid round trips of xn-- labels before displaying or accepting addresses.

- [ ] **App name in permission prompts** (to build, P3)
  - What WEB does (lib/product-name.ts:4)
    - The push notification prompts name the app in their title (#1577) (CHANGELOG.md:1064, 1.21.1)
  - What RN does (src/components/PushOnboardingPrompt.tsx:140) The app has its own permission prompt.
  - Fix hint. Include the configured app name in the localized title.

- [x] **Startup requests** (to build, P3)
  - What WEB does (components/mail/use-mail-data-sync.ts:56)
    - The first requests to the mail server are sent together and none twice, and calendars, contacts, files and other parts that the mail view doesn't need load when they are first used (CHANGELOG.md:133, 1.24.0)
    - Going back to a folder that hasn't changed asks the server nothing, an opened message's body is kept for the next time, and sending or switching to an account already loaded makes fewer requests (CHANGELOG.md:135, 1.24.0)
  - What RN does (src/stores/email-store.ts:904) Request sharing and detail caches exist. The web change also avoids unchanged-folder reads and eagerly loading unrelated data.
  - Fix hint. Key cache reuse by owner and state and defer inactive views on cold start.

### Other entry points and account settings

- [ ] **Cold links to mail** (to build, P2)
  - What WEB does (components/mail/use-mail-link-on-load.ts:30)
    - A reloaded message link opens in the message's own folder and account, without showing your own Inbox first, and the reading pane holds the message's place instead of staying blank (CHANGELOG.md:142, 1.24.0)
  - What RN does (src/screens/EmailListScreen.tsx:1513) Pending folder and message routes can race a default Inbox load.
  - Fix hint. Resolve the message owner and folder before publishing an intermediate list for notification opens.

- [ ] **Reserve loading space** (to build, P3)
  - What WEB does (components/email/reader-banners.tsx:27)
    - Team mailbox filters, Assign and Done, the note field, the reply box, sender pictures, attachment rows in the list and shared account pictures keep their place while a message loads (CHANGELOG.md:143, 1.24.0)
  - What RN does (src/components/email/ThreadMessageCard.tsx:118) Card placeholders exist without reserved room for team notes or shared pictures.
  - Fix hint. Reserve dimensions for the enabled optional controls and avatars as their data arrives.

- [x] **Reply to self in shared mail** (implemented in `eba8e6ce`)
  - What WEB does (lib/reply-recipients.ts:41)
    - A reply to a message you sent yourself from a shared mailbox takes its sender and recipients from that mailbox (#2194) (CHANGELOG.md:151, 1.24.0)
  - What RN does (src/lib/reply-recipients.ts:86) Self-sent logic returns the original To addresses when ownEmails contains the sender.
  - Fix hint. Include the correct shared mailbox identity for both recipient and From selection.

- [x] **Clear search** (already in app)
  - What WEB does
    - Leaving a search with Escape or an emptied search box shows the folder again, Escape closes the filter panel first, and the search text comes back in the box (CHANGELOG.md:358, 1.23.0)
  - What RN does (src/screens/EmailListScreen.tsx:1234) Empty input resets the query. Back clears filters at :1322. Check both ways of leaving search. Spot-check on device.

- [ ] **Save a received message as a template** (to build, P3)
  - What WEB does (components/email/use-save-as-template.ts:15)
    - "Save as template…" in a message's menus saves the message as a template (#1908) (CHANGELOG.md:465, 1.22.2)
  - What RN does (src/screens/ComposeScreen.tsx:2565) Composer Save as template exists without the message menu shortcut.
  - Fix hint. Pass the selected member's safe body and subject into template creation.

- [ ] **Notification history** (to build, P3)
  - What WEB does (stores/notification-center-store.ts:10)
    - Entries in the bell open what they are about and can be dismissed (#1929) (CHANGELOG.md:470, 1.22.2)
  - What RN does (src/lib/calendar-event-notifications.ts:1) Calendar notifications exist without the unified actionable bell history.
  - Fix hint. Combine supported notifications with scoped open and dismiss actions.

- [ ] **Inline app links** (to build, P3)
  - What WEB does (lib/sidebar-app-links.ts:39)
    - A link in a mail to an inline app the admin set opens in the app's pane (#1923) (CHANGELOG.md:473, 1.22.2)
    - An app's icon shows "!" when the app is signed out and "?" when its count can't be trusted (#1924) (CHANGELOG.md:474, 1.22.2)
  - What RN does (src/lib/sidebar-apps.ts:22) Mobile sidebar entries launch externally.
  - Fix hint. Route matching links to configured destinations and surface unavailable or signed-out state where mobile supports it.

- [x] **Checked mail links** (already in app)
  - What WEB does
    - Links in mail go through the same checks in Safari as in other browsers: the link warning, the check of links to attached parts and plugins that check links. A link that was stopped opens a tab that says so (GHSA-6rf3-m93r-mrwg) (CHANGELOG.md:552, 1.22.1)
  - What RN does (src/lib/webview-navigation.ts:1) WebView navigation goes through a shared scheme and link handler. Check links after entity decoding in iOS. Spot-check on device.

- [ ] **Create event from mail** (to build, P3)
  - What WEB does (lib/event-from-mail.ts:13)
    - "Create event…" in the message menu opens a new calendar event with the message's subject and a link back to the mail (#1579) (CHANGELOG.md:644, 1.22.0)
  - What RN does (src/screens/EmailThreadScreen.tsx:1127) The menu has source and export actions but no general calendar conversion.
  - Fix hint. Prefill an event from the current mail and link back under the owning account.

- [x] **Android status bar mark** (already in app)
  - What WEB does
    - Push notifications show a cut-out mark in the Android status bar instead of a solid blob. Admins can set their own with "Notification badge" in Admin > Branding, or `NOTIFICATION_BADGE_URL` (#915) (CHANGELOG.md:667, 1.22.0)
  - What RN does (android/app/src/main/java/com/anonymous/bulwarkmobile/BulwarkFcmModule.kt:223) Android uses a dedicated notification drawable. Check its monochrome silhouette on a light and dark status bar. Spot-check on device.

- [ ] **Aurora selected rows** (to build, P3)
  - What WEB does (lib/builtin-themes.ts:643)
    - A selected unread row keeps its colour under Aurora Glass, and read and unread rows are easier to tell apart there (#1574) (CHANGELOG.md:695, 1.22.0)
  - What RN does (src/theme/builtin-themes.ts:561) Aurora has colour overrides without the selected-row skin.
  - Fix hint. Give current and checked state precedence over unread tint in both schemes.

- [ ] **Login branding** (to build, P3)
  - What WEB does (lib/theme-loader.ts:310)
    - The admin's default or forced theme shows on the sign-in page of a new browser (#1846) (CHANGELOG.md:696, 1.22.0)
  - What RN does (src/theme/colors.ts:47) Sign-in follows device appearance rather than an operator's forced skin.
  - Fix hint. Resolve a known operator theme before the login form becomes interactive.

- [ ] **Edit as new** (to build, P3)
  - What WEB does (components/mail/use-compose-entries.ts:23)
    - Edit as new opens a sent message in the composer as a new message, with its sender, recipients, subject, text and attachments (#1781) (CHANGELOG.md:774, 1.21.3)
  - What RN does (src/screens/ComposeScreen.tsx:683) Source and draft modes retain context. Edit as new needs a clean identity and threading state.
  - Fix hint. Clone permitted content and attachments into a new message without submission or source IDs.

- [x] **Busy times** (already in app)
  - What WEB does
    - Availability… in the event editor shows the attendees' busy times side by side, and the event can be dragged and resized on that grid. Attendees can be marked required or optional, and optional attendees' busy times don't count (#1751, #1753) (CHANGELOG.md:797, 1.21.3)
  - What RN does (src/components/calendar/EventModal.tsx:933) ParticipantAvailability queries busy periods. Check concurrent attendees and a denied calendar. Spot-check on device.

- [ ] **WKD key discovery** (to build, P3)
  - What WEB does (app/api/wkd-lookup/route.ts:25)
    - Keys published through WKD are looked up at the address the standard gives, so keys from providers such as proton.me are found (#1774) (CHANGELOG.md:827, 1.21.3)
  - What RN does (src/components/settings/EncryptionSettings.tsx:1) Local key management has no WKD lookup.
  - Fix hint. Use the standard discovery address and respect third-party restrictions and explicit trust.

- [x] **Redact authentication errors** (implemented in `03c17c2e`)
  - What WEB does (lib/oauth/answer-summary.ts:9)
    - Token answers, request bodies and stored sign-in records no longer reach the server log (CHANGELOG.md:909, 1.21.2)
  - What RN does (src/lib/oauth-native.ts:282) Token exchange can append provider error detail.
  - Fix hint. Use safe status and error codes in diagnostics and keep response bodies out of logs.

- [x] **Sender logo access** (already in app)
  - What WEB does
    - Sender logos and icons are served only to users signed in to this webmail, from its own pages; the mobile app gets brand logos through a small shared allowance. Logos are checked and drawn in a separate process with a deadline, and a logo whose styling holds anything but plain colours, strokes, fonts and transforms shows the site icon or initials instead. A crafted logo or mark certificate no longer stalls the server (GHSA-4p5p-7m2r-9jf2) (CHANGELOG.md:917, 1.21.2)
  - What RN does (src/components/SenderAvatar.tsx:168) Native fetches BIMI with an image URI. Web lib/sender-icon-access.ts:131–147 retains sessionless native image access with limits. Check a valid domain and a missing logo. Spot-check on device.

- [x] **Paired refresh replay** (already in app)
  - What WEB does
    - A paired phone that lost a token renewal gets the new tokens once more for two minutes (#1960) (CHANGELOG.md:330, 1.23.0)
  - What RN does (src/lib/oauth.ts:935) The app retains rotated tokens and handles transient retry. The two-minute replay is a webmail service change. Check one interrupted paired refresh. Spot-check on device.

- [x] **Extra-only server eligibility** (already in app)
  - What WEB does
    - The phone app no longer gets a server kept for extra accounts, in the sign-in hand-off or by pairing, since the webmail can't see what else the phone is signed in to. A phone that renews its sign-in to such a server through the webmail is signed out of that account at the next renewal (GHSA-qxv2-q3jg-79ww) (CHANGELOG.md:240, 1.23.0)
  - What RN does (src/stores/auth-store.ts:1527) Refused renewal follows the authentication failure path. Eligibility is enforced by webmail. Test the denial on the extra-only account without losing other accounts. Spot-check on device.

- [ ] **Session limit and return to SSO** (to build, P3)
  - What WEB does (lib/session-policy/limits.ts:36)
    - After a sign-out at the session's maximum hours, SSO signs straight back in, and an embedding page learns why the session ended (#2015) (CHANGELOG.md:327, 1.23.0)
  - What RN does (src/lib/session-limits.ts:59) Native distinguishes the maximum from idle expiry.
  - Fix hint. On sign-in after the maximum deadline, start a fresh provider session and clear obsolete prompts.

- [x] **Event detail menu** (already in app)
  - What WEB does
    - The event popup stays open while its More menu is open (#1598) (CHANGELOG.md:1057, 1.21.1)
  - What RN does (src/components/calendar/EventDetailSheet.tsx:215) The event detail is a modal sheet. Open and dismiss its secondary actions and verify details remain. Spot-check on device.

- [ ] **Task time zones** (to build, P3)
  - What WEB does (components/calendar/task-modal.tsx:247)
    - Timed tasks show and edit in their own time zone (#2120) (CHANGELOG.md:390, 1.23.0)
  - What RN does (src/lib/task-editor.ts:65) The stored task zone survives saving, but the editor uses calendar-zone display time.
  - Fix hint. Use and label the task's own zone throughout display and editing.

- [x] **Notification prompt policy** (implemented in `1e7b9cfa`)
  - What WEB does (lib/device-policy.ts:39)
    - "No notification prompt" under Organisation > Devices stops Bulwark from offering to turn on browser notifications. Users can still turn them on in Settings > Notifications (#1902) (CHANGELOG.md:567, 1.22.1)
  - What RN does (src/components/PushOnboardingPrompt.tsx:68) The prompt checks delivery, dismissal and local settings without the organisation suppression flag.
  - Fix hint. Consult the effective no-prompt rule before scheduling or showing the prompt. Leave manual setup available.

- [ ] **Per-domain button colours** (to build, P3)
  - What WEB does (lib/admin/domain-branding.ts:111)
    - "Button colours" on the Branding page set the button and highlight colours per domain, for light and dark mode (#1901) (CHANGELOG.md:566, 1.22.1)
  - What RN does (src/theme/colors.ts:23) The active palette uses built-ins only.
  - Fix hint. Support validated operator button and highlight colours where the server exposes branding and preserve accessible foregrounds.

- [ ] **Default sidebar apps** (to build, P3)
  - What WEB does (lib/sidebar-apps.ts:19)
    - Default sidebar apps can be set per domain or group in Admin > Features and settings. A scope's list replaces Everyone's (#1806) (CHANGELOG.md:808, 1.21.3)
  - What RN does (src/lib/sidebar-apps.ts:14) Mobile reads the user's list.
  - Fix hint. Apply the applicable domain or group defaults before explicit user changes, then filter for mobile.

- [ ] **All-day range selection** (to build, P3)
  - What WEB does (components/calendar/calendar-week-view.tsx:215)
    - Dragging across days in the week view's all-day row creates a multi-day event (#2038) (CHANGELOG.md:294, 1.23.0)
  - What RN does (src/components/calendar/WeekView.tsx:295) Timed selection has no equivalent all-day range gesture.
  - Fix hint. Offer a touch range selection or equivalent accessible start and end controls.

- [ ] **Print previewed files** (to build, P3)
  - What WEB does (lib/print-file.ts:71)
    - The file and attachment preview prints images, text, Markdown, HTML attachments and attached messages, not only PDFs (CHANGELOG.md:795, 1.21.3)
  - What RN does (src/components/email/AttachmentPreviewModal.tsx:1) The preview has handoff actions without an integrated print command.
  - Fix hint. Use native printing where supported and retain the original attachment when handing off.

- [ ] **Dialog placement** (to build, P3)
  - What WEB does (components/email/link-dialog.tsx:12)
    - Inserting a link or a picture, Move to, renaming an attachment, Send later, a quick rule, the template picker, Copy to calendar, the question which events of a series to change and the address book picker open as popovers at the button that asked, instead of dialogs in the middle of the screen (CHANGELOG.md:72, 1.24.0)
  - What RN does (src/screens/ComposeScreen.tsx:3646) The link dialog is a separate native modal, like several pickers.
  - Fix hint. Use an anchored surface where the phone has room and a bottom sheet for constrained layouts, preserving keyboard focus.

- [ ] **Stalwart minimum version** (to build, P3)
  - What WEB does (lib/oauth/stalwart-floor.ts:12)
    - Bulwark needs Stalwart 1.0.3 or newer, and Stalwart 0.16 is no longer supported. Stay on Bulwark 1.22.2 until the mail server runs 1.0.3 or later. On an older server every sign-in path says "Bulwark needs Stalwart 1.0.3 or later. Update Stalwart, or use Bulwark 1.22 until then.": the password and two-step sign-in, OAuth and SSO, Lite, the desktop sign-in, pairing a phone and restoring accounts from a backup (CHANGELOG.md:223, 1.23.0)
  - What RN does (src/api/jmap-client.ts:1113) Native retains compatibility paths for older JMAP servers. Web now states a 1.0.3 server floor.
  - Fix hint. Explain unsupported webmail-backed sign-in when detected. Keep direct JMAP capability checks independent of the webmail support floor.

## Additional checks from the commit log

These ten rows track changes or distinct details that would get lost in the release summaries. A commit can also refine a finding above. Test, formatting, dependency, generated translation and release commits have no independent phone action.

Three commits follow the release tag. The SSO and nonpersistent-login fix 59623917c belongs with booking and polls (lib/calendar/scheduling-request.ts:19, src/screens/CalendarScreen.tsx:120, to build P2). Use the active authenticated session without requiring Remember me. The straight separator fix 1a4371f65 belongs with the drawer (components/layout/sidebar/section-header.tsx:116, src/components/SidebarDrawer.tsx:164, to build P3). Keep the line outside the rounded hit target. The snapshot update 1b24cc1b3 does not apply on a phone because it changes only web tests.

Mobile service changes already counted above include cb8bf6b02 (extra-only pairing), 737d489eb (iOS token encoding), 96e83936e (retry after lost renewal), 52a6e2a19 (retained policy) and 2c3b633f0 (limited sessionless native logo access). Test a lost token response, an extra-only server and a temporarily rejected policy request on a paired device.

- [x] **Refused push unsubscribe** (implemented in `b15176d5`)
  - WEB e88b013d2, lib/jmap/core/push-subscriptions.ts:172. RN src/lib/push-notifications.ts:2069. Web checks notDestroyed. The native API checks too (src/api/push.ts:153–156), but account teardown swallows the error before marking the account opted out at :2101.
  - Fix hint. Report server refusal on explicit disable, keep a retry record, and keep sign-out cleanup best effort.

- [ ] **Imported HEIC and BMP logos** (to build, P3)
  - WEB 323e36386, lib/vcard/parse.ts:423. RN src/lib/vcard.ts:964. Web shares PHOTO and LOGO formats. Native PHOTO at :754 accepts both formats, LOGO can silently label them PNG.
  - Fix hint. Use one format list for both branches and preserve the original bytes.

- [ ] **Export names and combining marks** (to build, P3)
  - WEB 3c5286b6f,7b24d3bf4, lib/export-filename.ts:10. RN src/lib/calendar-ics-export.ts:206. Web applies a 100-unit limit to common stems, including events (lib/calendar-ics-export.ts:210). Native slices event names at 60 and email stems at 200 (src/lib/download-filename.ts:179). Contact sharing builds its own path (src/screens/ContactDetailScreen.tsx:287).
  - Fix hint. Use one safe stem helper for contacts and events. Preserve the extension and test combining marks and reserved names.

- [x] **Signature ownership on reopened drafts** (to build, P2)
  - WEB 0a86f20b4,e6cf78abb,7048c80dd,df0da2802, lib/draft-composer-data.ts:76. RN src/lib/signature-utils.ts:273. Web stores X-Bulwark-Signature end or none (lib/compose/draft-signature.ts:11–20, lib/jmap/submission.ts:183). Native replaces embedded markers or inserts above the quote at :282–303. I found no reader for that draft header.
  - Fix hint. Round-trip presence, removal and placement when a draft moves between clients. Check an existing draft before inserting the signature and test #191 separately.

- [x] **Settings import whitelist** (already in app)
  - WEB 0134073ea, stores/settings-blob.ts:360. RN src/stores/settings-store.ts:819. Web admits only known settings. Native iterates PERSIST_KEYS and validates each value. Try an unknown field and an invalid enum. Spot-check on device.

- [x] **Refused shared file listings** (already in app)
  - WEB 7676e5352, lib/jmap/partial-accounts.ts:29. RN src/api/files.ts:366. Web treats denied shared collections separately. Native keeps the primary drive and skips the inaccessible shared drive. Compare primary refusal and shared refusal. Transient errors are swallowed more broadly on native. Spot-check on device.

- [x] **Move destination owner** (already in app)
  - WEB e2019b994, components/email/move-to-dialog.tsx:76. RN src/components/MoveSheet.tsx:195. Web identifies another account above its folders. The native move tree includes named account nodes. Check two identically named folders in different accounts. Spot-check on device.

- [ ] **Attachment words in signatures** (to build, P3)
  - WEB 18514ac66, components/email/email-composer.tsx:3224. RN src/screens/ComposeScreen.tsx:2662. Web strips signatures. Native quick reply checks typed text (src/lib/compose-send-checks.ts:28). The full composer calls extractUserAuthoredText, which strips quotes and forward text but leaves signatures (src/lib/compose-html.ts:260–287).
  - Fix hint. Strip the embedded or known plain signature before keyword matching. Reuse the authored-text treatment in src/lib/placeholder-check.ts:171. Check a keyword only in a signature.

- [x] **Contacts and groups** (already in app)
  - WEB 4fe20c50c, components/icons/index.ts:291. RN src/components/icons/index.ts:416. Web and native distinguish users and users-group. Check the tab, contact picker and group actions. Spot-check on device.

- [x] **Floating Compose** (already in app)
  - WEB 64aa14fc1, components/mail/floating-compose-button.tsx:25. RN src/components/ComposeFab.tsx:31. The phone action is already separate from the desktop rail. Check safe areas, scroll and selection. Spot-check on device.

## Stalwart after 1.1.0 through 1.3.0

The previous native catch-up notes (project_native_catch_up_prompt.md:3,15–17) stop at Stalwart 1.1.0 and native 0.1.95. I used the upstream release notes linked below and webmail history. The VM notes describe earlier test environments. I did not upgrade or access a server. Webmail now requires Stalwart 1.0.3 or later (9a9adcdb0, 1927eb07b). That floor does not imply that every 1.x server advertises the same capabilities. Direct native JMAP also supports other products. Test capability and account rights before exposing each feature.

### [1.1.1](https://github.com/stalwartlabs/stalwart/releases/tag/v1.1.1)

- **Already in app, spot-check on device**. Folder baselines and invitation locations have client paths (src/stores/email-store.ts:638, src/components/calendar/EventModal.tsx:433). Check first sync of a new account, principal name/address search and location with null optional fields. Stalwart fixes the first Mailbox/changes result, draft-only duplicate detection, custom sub-address masked domains, principal matching and LOCATION export. No new request shape.
- **To build, P2**. Web lib/recurrence-expansion.ts:34 and lib/calendar-forward.ts:68 cover local display and forwarding. Check src/lib/recurrence-expansion.ts:1 with DTSTART outside RRULE, COUNT and multiple rules. Match the first rule and include the start. Use src/components/calendar/EventDetailSheet.tsx:215 to forward an authenticated local invitation without rewriting its organizer. The server creates a needs-action copy. Retest DATE versus timed export after the server fix.

### [1.2.0](https://github.com/stalwartlabs/stalwart/releases/tag/v1.2.0)

- **To build, P1**. The server compiles x:MailRule and vacation into a read-only script called managed. Web lib/sieve/server-rules.ts:24, lib/sieve/stalwart-vacation.ts:33 and 6a701d7f9 protect externally owned rules. Native src/stores/filter-store.ts:113 and src/lib/sieve/generator.ts:373 recognise vacation. Exclude both names as edit targets, preserve includes and foreign sections, check activation errors and avoid duplicate vacation delivery. Keep server junk lists and native trusted-image senders separate.
- **Already in app, spot-check on device**. Principal/getAvailability returns unavailable periods outside working hours. src/api/calendar-availability.ts:87–89,119 reads busyStatus. Compare one room and one user with the new shareFreeBusy setting enabled and disabled. **To build, P2** for per-account x:CalendarSettings, rooms and resource selection (components/calendar/resource-finder.tsx:19, src/components/calendar/EventModal.tsx:920). Show permission denial separately from free time. Send valid IANA zones and retest recurring exceptions.
- **To build, P3**. The RFC 9007 MDN capability adds MDN/send and MDN/parse. Native src/api/email.ts:2771 sends a MIME receipt. Keep that fallback, capability-gate any direct MDN method and avoid sending twice. Retest concurrent Identity/set and EmailSubmission/set with state changes.
- **Already in app, spot-check on device**. Native src/api/push-stream.ts:323,461,565 catches up after reconnection. Sessions end on password or permission changes and EventSource stops on revocation. Check grant refusal versus offline retry. **To build, P2** for older-server draft filtering at src/lib/push-background-task.ts:587. Stalwart now suppresses pushes on saves, copies and imports and removes subscriptions after HTTP 404/410. Distinguish intentional revocation from endpoint expiry before registering again (src/lib/push-notifications.ts:2111).
- **Does not apply on a phone**. Installing Exchange services, migrating server roles and maintaining the mail transport are operator tasks. EWS edits can still change shared JMAP data. Verify the same contact, category and managed rule after another client saves it.

### [1.2.1](https://github.com/stalwartlabs/stalwart/releases/tag/v1.2.1)

- **Already in app, spot-check on device**. src/api/email.ts:1277–1310 uses escaped member pointers. Verify a move plus keyword update never mixes whole and member writes to the same map. Test invalidPatch, repeated get IDs, duplicate sibling folder names and denied shareWith writes (src/api/mailbox-sharing.ts:40–49). The server now enforces mayShare for member patches.
- **To build, P2** where validation is generic. Pass through invalidSieve, unsupported extension and activation errors from the server at the editor (src/components/settings/FilterSettings.tsx:167). Keep the previous active script until the new one succeeds. Duplicate get IDs and UTC invitation labels are corrected upstream.

### [1.2.2](https://github.com/stalwartlabs/stalwart/releases/tag/v1.2.2)

- **To build, P2**. The default signature allowance grows from 2 KB to 100 KB and maxSignatureSize is configurable. Web bb476d3ef and lib/jmap/signature-error.ts:4 defer to the server. Native src/components/settings/IdentitySettings.tsx:49–50,186 caps at 2,047 bytes. Remove that local limit, preserve the edit on refusal and show the server limit when known. This is separate from the open #191 insertion report.
- **Already in app, spot-check on device**. Sharing already reads nullable shareWith (src/api/mailbox-sharing.ts:24–32). Check a timed send partly delivered before Undo in src/api/email.ts:2546. A cannotUnsend result must not produce a success notice or duplicate send. Test group push revocation and changed defaults on both calendar and address book.
- **To build, P3**. Treat optional mailing-list principals as read-only groups without enumerating members (src/lib/contact-directory.ts:28). Check CalDAV calendar color and sortOrder after a change from Apple Calendar. Server QR spam scanning, HTTP range/cache support, alias vacation senders and backup configuration need no native control.

### [1.2.3](https://github.com/stalwartlabs/stalwart/releases/tag/v1.2.3)

- **To build, P2**. Web lib/jmap/core/quota.ts:33 and lib/jmap/mailboxes.ts:142 include Mail alongside Quota. Native src/api/quota.ts:70–71 sends Core and Quota. Include Mail or an empty result can hide the storage indicator. Test an account with both mail and file limits.
- **To build, P2** for recovery beyond mail. src/api/archived-items.ts:105,130 lists emails and restores selected archived records. Stalwart now archives calendar events, contacts, files and Sieve scripts under separate retention settings. Gate by capability and permission, add type filters and names and test restoration into another account. This is an upstream opportunity beyond the mail UI.
- **Already in app, spot-check on device**. src/screens/ComposeScreen.tsx:3413 has +tag controls. Stalwart accepts owned sub-addresses with mustMatchSender. Respect webmail policy separately. Check mayCreate flags, trimmed names, permission revocation and deletion across shared folders. Every mailbox must grant mayRemoveItems. This strengthens the mixed-folder delete finding above.

### [1.2.4](https://github.com/stalwartlabs/stalwart/releases/tag/v1.2.4)

- **To build, P2**. Native src/api/blob.ts:71–85 builds account upload URLs. A non-owned account can return 403 with a hint to upload to the caller's own account, an unknown account 404. Upload under the owner of the authenticated session and reference or copy the blob into the target as allowed. Preserve the final account and never retry a permission failure as an arbitrary different user. Test a shared attachment and shared Files separately.
- **To build, P3**. Expose ShareNotification.name in sharing notices where available. Invalidate cached invitation identities after an address change (src/lib/identity-cache.ts:59, src/components/calendar/EventModal.tsx:445). Stalwart removes stale participant identities.
- **Does not apply on a phone**. Server branding of hosted consent, RSVP and invitation templates, operator alerts and messaging gateways are server configuration. The app still has separate sign-in palette and policy work.

### [1.3.0](https://github.com/stalwartlabs/stalwart/releases/tag/v1.3.0)

- **To build, P2**. Booking pages use x:BookingProfile, x:BookingPage, x:Booking and computed x:BookingSlot. Polls use x:Poll and x:PollResponse. Include team and resource schedules, approval, finalisation and provider-generated meetings. Keep guest and host links distinct. Web components/calendar/booking-pages.tsx:23 and components/calendar/meeting-polls.tsx:18 use separate gates (lib/admin/types.ts:533–534, lib/calendar/scheduling-request.ts:19). Native src/screens/CalendarScreen.tsx:120 has neither flow. Check the web route and direct JMAP capability independently. Allow the SSO and nonpersistent session case added after the release.
- **To build, P2**. ParticipantIdentity/get and changes now honour accountId. Web lib/jmap/calendars.ts:129–136 uses it. Native src/components/calendar/EventModal.tsx:445 and src/lib/calendar-invitation.ts:33 need an owner-scoped identity lookup when replying for another calendar. Preserve sentBy, styled descriptions and the plain fallback. Keep the fragment on new /rsvp#i=… links. Old /calendar/rsvp links no longer resolve and must not be reconstructed from unrelated event data.
- **Already in app, spot-check on device**. src/api/submissions.ts:148–154 and src/api/jmap-result.ts:172–177 expect smtpReply as a string. Check a failed recipient. Push, EventSource and WebSocket updates now respect permissions by data type. A group or permission change can close the socket. Check native stream recovery and remove inaccessible accounts from the cached view.
- **Does not apply on a phone**. Updating default roles on upgraded servers and installing Stalwart WebUI 2.3.0 are administrator tasks. Missing permissions can explain unavailable booking features. Public page branding, challenge handling, Exchange changes and IMAP shared special-use flags are server-side.

## Does not apply on a phone

These 227 entries are grouped by the reason there is no native phone change to make. Each reason applies to every item in its group.

### Web plugins and extension directory (84)

These run in Bulwark's browser plugin host, marketplace, admin registry or isolated frames. The native app does not load that SDK, including its phone panels and touch hooks. Mail, filters and account data that survive outside the plugin are reviewed separately.

- **Plugins**: The new versions of the official plugins need Bulwark 1.24. Update Bulwark first, then the plugins (CHANGELOG.md:52, 1.24.0)
- **Plugins**: A pattern in a plugin's settings runs in linear time, so no value can stall the server or the browser. Patterns with backreferences or lookaround are refused at install (CHANGELOG.md:59, 1.24.0)
- **Plugins**: A plugin can copy to the clipboard or open a calendar event only right after the user acted on that plugin (CHANGELOG.md:60, 1.24.0)
- **Plugins**: Plugin notices above a message carry the plugin's name, and those that state a verdict carry a plugin mark, so they can't pass for the reader's own security notices (CHANGELOG.md:61, 1.24.0)
- **Plugins**: Sign-out forgets the sender pictures, notices and detail rows plugins gave for that account, and a device wipe leaves no plugin data behind (CHANGELOG.md:62, 1.24.0)
- **Plugins**: A user's `secret` plugin settings stay in the browser they were typed in and are no longer synced (CHANGELOG.md:63, 1.24.0)
- **Plugins**: Links in a plugin's detail rows and settings help go through the link checks also on a middle click and from the browser's menu (CHANGELOG.md:64, 1.24.0)
- **Plugins**: Withdrawing an approval request takes only the caller's part of a request several users made (CHANGELOG.md:65, 1.24.0)
- **Plugins**: One failed read of the plugin registry no longer removes the admin's plugins from every browser (CHANGELOG.md:66, 1.24.0)
- **Plugins**: Plugin buttons that don't fit the top bar, the reader toolbar, the selection bar or the composer go into that bar's own menu, as a section named after the plugin at its end. The separate puzzle button for plugin actions is gone (CHANGELOG.md:76, 1.24.0)
- **Plugins**: Plugin buttons, sidebar sections and list badges show with the page on the next load, before the plugins have started, and a plugin's frames keep their place while they load, so the page no longer jumps when plugins come up (CHANGELOG.md:77, 1.24.0)
- **Plugins**: Each plugin has its own page in Settings > Add-ons: its settings drawn like the rest of Settings, its connected accounts with Disconnect, and Details with its version, permissions, Reset settings and Remove. Lists of domains or addresses are entered as tags, and a value that doesn't fit says what to change (CHANGELOG.md:78, 1.24.0)
- **Plugins**: On a phone, plugin panels open over the whole screen with a back arrow and the plugin's name, plugin dialogs fill the screen with their buttons at the bottom, and short questions are sheets from the bottom. Panels next to a message open from its More panel, composer panels from Options, and the side panel and rail entries from the phone header's ⋮ (CHANGELOG.md:79, 1.24.0)
- **Plugins**: On a touch screen, selecting text in a message shows a Selection actions button for the plugins' entries (CHANGELOG.md:80, 1.24.0)
- **Plugins**: Plugin pages that don't fit the phone's tab bar go into a More entry there (CHANGELOG.md:81, 1.24.0)
- **Plugins**: A plugin's part that can't be shown leaves one grey line, "<Plugin> could not be shown", with Retry, instead of an empty space (CHANGELOG.md:82, 1.24.0)
- **Plugins**: A plugin update keeps the plugin on and asks only for the permissions it adds (CHANGELOG.md:83, 1.24.0)
- **Plugins**: Turning a plugin off keeps what users stored in it and the accounts they connected; turning it on again brings it back as they left it (CHANGELOG.md:84, 1.24.0)
- **Plugins**: Disconnect in Settings > Add-ons lets the plugin revoke its access on the service first (CHANGELOG.md:85, 1.24.0)
- **Plugins**: List filters of plugins look like the team mailbox filters, and scroll sideways on a phone (CHANGELOG.md:86, 1.24.0)
- **Plugins**: Sender pictures from plugins such as Gravatar show in every avatar, and from the first render of the next page load (CHANGELOG.md:87, 1.24.0)
- **Plugins**: Kit 4 gives plugins menus, date and time fields, tag fields, colour swatches, a chat box, Markdown, skeletons and error states, all with 44 px touch targets, following the list density and text size (CHANGELOG.md:105, 1.24.0)
- **Host-drawn surfaces**: `onReaderNotices` and `api.ui.setReaderNotices` (notices above a message), `api.ui.setSidebarSection` (a sidebar section as rows, with calendar colour dots, group headings and header buttons), `onEmailDetailRows` (rows in the message details), `api.ui.setKeywordBadges` (list badges per keyword), and `setActions` on `calendar-event-actions` and `calendar-event-detail` (event buttons, with `hasMeetingLink` and `notMeetingLink`). No new permission (CHANGELOG.md:109, 1.24.0)
- **API**: `api.translate` (`text`, `languages`, `detect`) behind the new `translate` permission, with typed errors such as `not_configured`; message views carry `language` and `detectedLanguage` (CHANGELOG.md:110, 1.24.0)
- **API**: `api.storage.onChange`, `api.config.onChange`, `api.ui.setOfferedSlots`, `api.ui.setActionState`, `api.email.getHeaders`, `api.ui.openEvent`, `api.ui.copyText`, and `items`, `detail`, `checkbox` and `link` on `confirm` and `alert`, `validate` on `prompt` (CHANGELOG.md:111, 1.24.0)
- **Hooks**: `onUninstall`, `onDisconnect` and `onMailAccountsChange`; `composerId` in `onComposeSend` and `onBeforeDraftAutoSave`; shortcuts and command palette entries get the view, the composer and the open message (CHANGELOG.md:112, 1.24.0)
- **Hooks**: `onBeforeEmailDelete` is called once per Delete with all its messages, and the user sees a line when a plugin stops the action (#2177) (CHANGELOG.md:113, 1.24.0)
- **Actions**: `primary` marks the main action, which folds last; `static` lets the host draw an action before the plugin starts; `disabled` on composer actions (CHANGELOG.md:114, 1.24.0)
- **Frames**: `placeholderHeight` reserves a frame's height the first time; the panel slots and `app-page` get `deviceType` and `hostShowsTitle`; every `shouldShow` gets `deviceType` (CHANGELOG.md:115, 1.24.0)
- **Phones**: `openPanel` opens a full-screen view on a phone instead of answering `null`. There it, `togglePanel` and `openDialog` without `anchor` need a user action on the plugin in the last 5 seconds, and reject with `user_action_required` otherwise (CHANGELOG.md:116, 1.24.0)
- **Settings**: `settingsSchema` takes `secret` and `list` fields and `{ value, label }` options; every field takes `placeholder`, `unit`, `step`, `group`, `visibleWhen`, `help`, `pattern`, `error` and `required` (CHANGELOG.md:117, 1.24.0)
- **Folders**: A managed plugin can give its custom mail folder labels in the user's language (#2207) (CHANGELOG.md:118, 1.24.0)
- **Deprecated**: the frame slots `toolbar-actions`, `context-menu-email`, `composer-toolbar`, `attachment-actions` and `composer-attachment-source`, the kit's `Card`, the pill look of `Badge` and `InfoBar`'s `eyebrow`, and `/api/translate` through `apiPostPaths`. All still work. The plugin guide on the website lists what replaces each (CHANGELOG.md:119, 1.24.0)
- **Plugins**: The plugin's page in the admin console draws its settings in groups, with fields that show only when needed and a check on each value; Save names a required field left empty, and saved secrets are masked (#2052) (CHANGELOG.md:126, 1.24.0)
- **Plugins**: Removing a plugin deletes the accounts all users connected for it, on the server at once. Turning it off keeps them (CHANGELOG.md:127, 1.24.0)
- **Plugins**: A user who removes their own plugin before an admin decided on it withdraws the approval request (CHANGELOG.md:128, 1.24.0)
- **Plugins**: A device wipe removes every plugin from that browser. Plugins you installed come back at the next sign-in (CHANGELOG.md:129, 1.24.0)
- **Plugins**: A plugin's translated name shows in its dialogs, frames and notices (#2157) (CHANGELOG.md:170, 1.24.0)
- **Plugins**: A plugin that sends raw mail from another account's message reaches the right account (bulwarkmail/plugins#67) (CHANGELOG.md:171, 1.24.0)
- **Extension directory**: Bulwark checks the extension directory's hybrid signatures (ML-DSA-65 with Ed25519) and refuses an answer that drops back to Ed25519 alone. For a self-hosted directory that signs with Ed25519 only, the Marketplace page warns and offers "Require post-quantum signatures", which refuses that directory's extensions. It is off by default and turns on by itself on 1 January 2030; `EXTENSION_DIRECTORY_REQUIRE_POST_QUANTUM` sets it too. Add the directory's post-quantum root key to `EXTENSION_DIRECTORY_ROOT_KEYS` as `mldsa65-ed25519:<key>`. The Marketplace page also shows a directory that doesn't sign at all and a signing setting it can't read (CHANGELOG.md:229, 1.23.0)
- **Plugins**: The server signs each plugin bundle with ML-DSA-65 and Ed25519 when it is installed or updated, and the signature covers the plugin's id, version, tier and permissions. Browsers take what a plugin may do only from that signature, and a server with a signing key no longer loads an unsigned bundle. Plugins installed before are signed once at the first start of this version (CHANGELOG.md:230, 1.23.0)
- **Plugins**: The Plugins page in the admin shows when plugins are signed with Ed25519 alone, for example on a read-only config without a post-quantum key, and lists refused plugins with what they were signed as and "Sign as installed". Users see in Settings why a plugin doesn't run. With several instances, write one key file with `scripts/plugin-signing-pq-key.mjs` and point `PLUGIN_SIGNING_PQ_KEY_FILE` at it on every instance (CHANGELOG.md:231, 1.23.0)
- **Plugins**: With several logins in one browser, a plugin's requests through the plugin proxy and its saved credentials belong to the login on screen. They went to the first signed-in login, so a credential connected from the second login was stored for the first, and a plugin could name the login itself (GHSA-r95c-92m9-gxcj) (CHANGELOG.md:238, 1.23.0)
- **Plugins**: Plugins can search mail with totals, read state, tags and a count mode (`api.email.query`), read the message list on screen (`api.email.getListView`), take back a task they deleted (`tasks.undoDelete`), open a task from any page, and check for an open admin session and open their own admin page (`api.admin.hasSession`, `api.admin.openConfigPage`) (CHANGELOG.md:319, 1.23.0)
- **Plugins**: A plugin that added an address to the account on the mail server can reload the sender addresses (`api.identities.refresh()`, with `identity:read`), so the composer offers the new address right away. A plugin's entry in Settings shows its name in the app's language when the plugin's `locales` translate it (CHANGELOG.md:320, 1.23.0)
- **Plugins**: Plugins can add results to the Files search bar (#2059) (CHANGELOG.md:321, 1.23.0)
- **Plugins**: Plugins hear that a message opened when the next one opens after a move, archive or delete (#1975) (CHANGELOG.md:408, 1.23.0)
- **Plugins**: Plugins start after the app is reopened, also when the first request answers 401 (#2113) (CHANGELOG.md:409, 1.23.0)
- **Plugins**: WKD key lookups go through the server, so key servers without CORS headers work (#2110) (CHANGELOG.md:410, 1.23.0)
- **Plugins**: A plugin's dialog takes typing right after it opens (#2105) (CHANGELOG.md:411, 1.23.0)
- **Plugins**: Plugin pages show in the rail from the first paint, the phone tab bar scrolls to the current one, and a message opens from a plugin page with several logins signed in (#2053, #2057, #2054) (CHANGELOG.md:412, 1.23.0)
- **Plugins**: Plugins can add buttons to the composer's formatting toolbar (#1936) (CHANGELOG.md:477, 1.22.2)
- **Plugins**: A plugin page's navigation entry can carry a count, and a plugin's dialog can open beside the calling frame or below a spot in it (#1931, #1922) (CHANGELOG.md:478, 1.22.2)
- **Plugins**: Plugin actions in the menu of a message inside a conversation run (#1954) (CHANGELOG.md:501, 1.22.2)
- **Plugins**: With `PLUGIN_FRAME_SUBDOMAIN` set to one DNS label, privileged plugins load from `<label>.<webmail host>` instead of the webmail's own origin. That host serves only the privileged plugin frame, which runs only bundles the server signed for it. Point the name at the webmail and add it to its certificate before turning it on. Nothing changes while it is unset (GHSA-cfcp-6c77-mh65) (CHANGELOG.md:553, 1.22.1)
- **Plugins**: The plugin side panel in Mail can be dragged wider or narrower (#1911) (CHANGELOG.md:570, 1.22.1)
- **Mail**: Sends are no longer held until reload after the plugin list failed to load once (#1895) (CHANGELOG.md:578, 1.22.1)
- **Plugins**: A file a plugin opens shows over the plugin's own dialog (#1886) (CHANGELOG.md:591, 1.22.1)
- **Plugins**: A credential with `appPassword` lets the server make an app password on the mail server when the user connects the plugin. It is limited to the permissions the manifest lists, the connect dialog shows what it can do, and the plugin never sees it (#1525) (CHANGELOG.md:674, 1.22.0)
- **Plugins**: `api.http.eventSource` subscribes to Server-Sent Events from one of the plugin's allowed origins and reconnects by itself. It needs `http:fetch` (#1825) (CHANGELOG.md:675, 1.22.0)
- **Plugins**: `api.search.showMessages` shows up to 200 messages the plugin found as the mail list, under a chip with the plugin's label (#954) (CHANGELOG.md:676, 1.22.0)
- **Plugins**: The `onSenderResolve` hook shows another sender than From in the list and the reader (#633) (CHANGELOG.md:677, 1.22.0)
- **Plugins**: Inline sidebar apps stay loaded when you move between pages, and the unread count an app reports with a `bulwark:app-badge` message shows on its rail icon (#1546) (CHANGELOG.md:678, 1.22.0)
- **Plugins**: With settings sync on, whether a plugin is on, its settings and what it stores with `{ sync: true }` are the same in every browser of the account (#1327) (CHANGELOG.md:679, 1.22.0)
- **Plugins**: Plugins can archive and move mail of shared and team accounts (bulwarkmail/plugins#39) (CHANGELOG.md:680, 1.22.0)
- **Plugins**: Row badges stay with their own message when messages of different accounts share an id (#1838) (CHANGELOG.md:707, 1.22.0)
- **Plugins**: `ui.showNotice` shows one of the plugin's frames as a notice in the toasts' stack, with the plugin's name and a close button. It needs the new `ui:notices` permission (#1815) (CHANGELOG.md:810, 1.21.3)
- **Plugins**: A search with plugin results reads as two sections with their own headings. A click on a heading gives that section the whole height, and the edge between them drags both ways (#1775, #1776) (CHANGELOG.md:811, 1.21.3)
- **Plugins**: The plugins' side panel opens beside a plugin page too (#1648) (CHANGELOG.md:812, 1.21.3)
- **Plugins**: Plugins can pick the From identity of replies and quick replies (#1694), read the size of the Unread section, and use the archive-restore icon (#1741) (CHANGELOG.md:813, 1.21.3)
- **Plugins**: The Translate plugin reaches the translation service again (#1786) (CHANGELOG.md:850, 1.21.3)
- **Plugins**: A marketplace install asks before it grants anything the listing didn't show: optional permissions, the hosts a plugin may contact, the app's routes it may post to, sites it may embed, servers its credentials go to, the privileged tier and a theme's skin. An update asks about what it adds, a rollback about what it brings back (and says when the directory had withdrawn that version), and both ask before they change which stored secret a plugin sends where. Uploading a ZIP asks nothing (GHSA-hj38-fjgj-f7hm) (CHANGELOG.md:919, 1.21.2)
- **Plugins**: A plugin that checks the links you open needs the new `links:check` permission, shown to the user and marked as needing care. `onToastShow` and `onToastDismiss` need `ui:notifications`. External Link Warning 2.0.0 keeps working when an admin installed it; installed by a user, it stops checking links until a release that declares `links:check`. A plugin's remote avatars load only from hosts it declared, and only when it may reach the network (GHSA-8w24-2h45-hr5f) (CHANGELOG.md:920, 1.21.2)
- **Plugins**: Stored plugin settings that aren't known to be plain stay sealed, a credential can use only a header from the list of credential headers, and a plugin installed under an id that held another plugin's settings starts without them. Settings kept from a removal before 1.15.0 no longer come back, and a setting of a kind other than text, secret, yes/no, number or choice reads as empty (GHSA-hj38-fjgj-f7hm, GHSA-8w24-2h45-hr5f) (CHANGELOG.md:921, 1.21.2)
- **Plugins**: Plugin approval requests from users who sign in with an access token and a user name without a domain are filed under their full address (CHANGELOG.md:932, 1.21.2)
- **Plugins**: A plugin's dropdown list shows only while you are in its frame and the page was touched lately, starts with a row naming the plugin, and never covers the app's dialogs and menus, the rows that name a plugin, the subject, sender line, message details, warnings, notices and cards, the reader toolbar, other plugins' banners in the reader, or the top bars (GHSA-qg6w-wcr7-wf79) (CHANGELOG.md:933, 1.21.2)
- **Plugins**: A plugin's top banner stops at 120 px and its banners in the reader and above the message list at 400 px; taller content scrolls inside its frame. All top banners together take at most 30 % of the window; the first always shows, and the rest wait behind "More banners". Beside every top banner the app shows the plugin's name with a menu to turn it off (the name only for a plugin the admin turned on for everyone) (GHSA-qg6w-wcr7-wf79) (CHANGELOG.md:934, 1.21.2)
- **Plugins**: Every toast a plugin shows says "From the plugin <name>", its errors and warnings stay in the bell under that name, and a file a plugin opens in the preview says "Opened by the plugin <name>" (CHANGELOG.md:935, 1.21.2)
- **Plugins**: Plugin dialogs cut long titles, messages and fields to a size they can draw, the plugin sign-in return page shows only a known error code, a calendar plugin can set the meeting link only to an http or https link, and the remove dialog says that the plugin's settings and stored keys are deleted (CHANGELOG.md:936, 1.21.2)
- **Plugins**: `search.clear()` ends a search the plugin started, and top-bar actions can show as pressed toggles (#1619) (CHANGELOG.md:963, 1.21.2)
- **Plugins**: `tasks.list` takes `calendarIds` to read only the calendars a plugin names instead of every calendar of every account (#1625) (CHANGELOG.md:964, 1.21.2)
- **Plugins**: `tasks.create` and `tasks.update` write a task's keywords, so a plugin can mark the tasks it makes (#1585) (CHANGELOG.md:1042, 1.21.1)
- **Plugins**: In the desktop app, a plugin's own sign-in opens in an app window instead of the system browser, so it finishes inside the app, also under a base path (#1587) (CHANGELOG.md:1043, 1.21.1)
- **Plugins**: An inline slot's frame no longer shows scrollbars at fractional display scaling such as 125 % (#1602) (CHANGELOG.md:1068, 1.21.1)

### Administration and setup (40)

Only operators have these dashboard, impersonation, licence activation, branding editor and installation controls. The app consumes the resulting policy where supported.

- **Mail**: A mail with a Bulwark licence file attached offers "Activate licence" above the message to an admin, and "Replace licence" where one is installed. Everyone else is pointed to the admin sign-in (CHANGELOG.md:95, 1.24.0)
- **Admin**: The navigation rail is whole again in the admin dashboard, and going back to mail no longer shows a black screen (CHANGELOG.md:167, 1.24.0)
- **Admin**: Saving admin changes on Windows retries while another process holds the file, and the policy simulator no longer stretches the page (CHANGELOG.md:168, 1.24.0)
- **Admin**: "Auto-configure OAuth" in Admin > Authentication says so when it meets a Stalwart older than 1.0.3, instead of failing (CHANGELOG.md:224, 1.23.0)
- **Licence**: The Licence page reads post-quantum licence files (BWL2) next to the older ones, and keeps an installed post-quantum licence when a sync offers one signed with Ed25519 only (CHANGELOG.md:234, 1.23.0)
- **Admin**: The overview page is gone. The admin sidebar shows each page's state, such as "Up to date", plugins waiting for approval or the days left on a licence, and /admin and old links to the overview open the page that needs attention, which says why under its title. The storage line moved to Monitoring (CHANGELOG.md:266, 1.23.0)
- **Admin**: "Auto-configure OAuth" gives the webmail's sign-ins mail, contacts, calendars, files, security and settings. "Allow full access" adds everything the account can do, which Stalwart superusers need to open the admin dashboard through SSO. Signing out keeps the consent given at the identity provider (#1611) (CHANGELOG.md:267, 1.23.0)
- **Setup**: The setup wizard has three steps: Mail server, Sign-in and Admin password. The session secret, settings sync, usage stats, logging, branding and the config lock sit under "More settings" on the last step, with their defaults spelled out. The connection test says why it failed and what to fix, the single sign-on step lists the redirect URIs to register with a Copy button, a token that doesn't match says to copy it again, and finishing signs the admin in (CHANGELOG.md:268, 1.23.0)
- **Admin**: "Sign in with SSO" on the admin sign-in page signs in through the identity provider with a mail account that may open the dashboard. "Admin password sign-in" in Admin > Authentication, or `ADMIN_PASSWORD_LOGIN=false`, turns the shared admin password off and ends the sessions it opened. It can be turned off only from a session a mail account opened, and `ADMIN_PASSWORD_LOGIN=true` in the environment always brings it back (CHANGELOG.md:304, 1.23.0)
- **Admin**: Members of the groups listed under "Admin groups" in Admin > Authentication, or in `ADMIN_GROUPS`, open the dashboard as Stalwart admins do. The groups come from the provider's `groups` claim (another one with `ADMIN_GROUPS_CLAIM`), whose scope has to be in `OAUTH_EXTRA_SCOPES`. The page shows which groups the provider reports for your own account (CHANGELOG.md:305, 1.23.0)
- **Admin**: The audit log names the mail account that opened each admin session and what let it in, and writes actions and their details in words (CHANGELOG.md:306, 1.23.0)
- **Admin**: The audit log can be searched and filtered by admin, action and outcome, and the filtered entries downloaded as CSV or JSON. Each download is logged (CHANGELOG.md:307, 1.23.0)
- **Admin**: "Administrator sessions" lists the open dashboard sessions and signs out the ones you select. Mail and identity provider sessions stay open (CHANGELOG.md:308, 1.23.0)
- **Admin**: Accounts and groups can get delegated access to the audit log and the dashboard sessions, with custom roles, access hours, a delegated access report to export and "Review delegated access" before grants are removed. "Your permissions across this installation" shows what the signed-in admin may do (CHANGELOG.md:309, 1.23.0)
- **Admin**: Under "Features and settings" the saved and the proposed policy can be compared for a user, domain or group, "Policy history" loads an earlier version into the editor, and "Estimate affected accounts" says how many accounts of a sample list a change reaches (CHANGELOG.md:310, 1.23.0)
- **Admin**: "Discovery cases" keeps cases with custodians and drafts of preservation requests, and "Retention preview" shows retention conflicts on metadata you supply, without changing any mail (CHANGELOG.md:311, 1.23.0)
- **Admin**: The Licence page installs a support licence from a licence file or an activation code and shows who it is for, until when, and how many active users this server counts. With a licence installed, the server checks in with the licence server once a day to pick up a renewed licence and report the active users and the version; `BULWARK_LICENSE_SYNC=off` stops that, and `LICENSE_DATA_DIR` sets where the licence is kept (`./data/license` by default). Every feature works without a licence (CHANGELOG.md:312, 1.23.0)
- **Admin**: "Fonts" in Admin > Branding lists font files on your site that themes can name by family, also with `THEME_FONTS` (#1277) (CHANGELOG.md:313, 1.23.0)
- **Admin**: The admin console's navigation and frame are in the admin's language (#1957) (CHANGELOG.md:315, 1.23.0)
- **Admin**: The admin stays on the page they were on after changing the admin password (CHANGELOG.md:407, 1.23.0)
- **Admin**: The admin password form opens from the sidebar (#1963) (CHANGELOG.md:499, 1.22.2)
- **Admin**: "No install prompt" also holds back the install prompt on the login page (#1959) (CHANGELOG.md:500, 1.22.2)
- **Admin**: A JMAP server can have an "Internal URL" in Admin > Server > JMAP servers. Bulwark's server uses it for its own requests to the mail server, while browsers keep the public one (#1294) (CHANGELOG.md:668, 1.22.0)
- **Admin**: A JMAP server marked "Only as an extra account" isn't offered on the sign-in page. Users add it next to their main account, for example a legacy-proxy for their external mailboxes. With `LOGIN_GRANT_SECRET` set in Bulwark and in the legacy-proxy, the proxy takes new addresses only from signed-in Bulwark users (#1687) (CHANGELOG.md:669, 1.22.0)
- **Admin**: The proofreading notice can be worded per language in Admin > Proofreading (#1836) (CHANGELOG.md:670, 1.22.0)
- **Admin**: Addresses and networks in `LOGIN_RATE_LIMIT_ALLOWLIST` skip the cap on failed sign-ins, for offices and proxies where many users share one address (#1295) (CHANGELOG.md:671, 1.22.0)
- **Admin**: Signing out of the webmail ends the admin session that was opened through it (#1718) (CHANGELOG.md:755, 1.21.3)
- **Admin**: Only superusers of the main mail server (JMAP server URL) can open the admin dashboard as Stalwart admins. For another server on the sign-in list, turn on "This server's superusers may open the admin dashboard" in its entry, or set `"adminAccess": true` in `JMAP_SERVERS`. Until then, its admins sign in with the admin password (GHSA-w9cm-24r9-3mq6) (CHANGELOG.md:902, 1.21.2)
- **Admin**: The admin status check (the shield in the app) no longer sends a sign-in the mail server already refused, and counts its refusals with every other request. When several requests carry a sign-in the mail server no longer accepts, the webmail sends it once instead of once per request, so a page full of requests with a stale session can't get the webmail's address banned at the mail server (GHSA-gccm-j6rm-xjmf) (CHANGELOG.md:926, 1.21.2)
- **Admin**: Refused admin sign-ins no longer fill the audit log: an anonymous "Sign in as Stalwart admin" writes nothing, "too many attempts" is logged once per client, and signing out of the dashboard is logged only when a session was signed out. The Audit page also shows entries from the rotated log files (CHANGELOG.md:928, 1.21.2)
- **Admin**: The dashboard can no longer remove the session secret the setup wizard stored (CHANGELOG.md:930, 1.21.2)
- **Impersonation**: "Return to my account" keeps a sign-in without "Remember me" a sign-in that ends with the browser, and a failed hand-off deletes the app password it may have created and no longer logs text from the mail server's answer (CHANGELOG.md:931, 1.21.2)
- **Impersonation**: Support staff who signed in with "Remember me" before this release come back from their next impersonation with a sign-in that ends with the browser, once (CHANGELOG.md:947, 1.21.2)
- **Admin**: "Additional admin accounts" under Admin > Authentication > Admin access names mail accounts, each on one of the configured mail servers, that get into the admin dashboard like a Stalwart superuser. They get the admin shield and, with Stalwart admin accounts set to Automatic, sign in without the admin password. They need no admin role in Stalwart (CHANGELOG.md:961, 1.21.2)
- **Admin**: Auto-configure OAuth pre-fills the issuer URL from the Stalwart server's discovery document, registers Bulwark's login page as where SSO sign-out returns to, and says afterwards that everyone has to sign in again. When the admin sign-in needs an app password, it says to create one in Stalwart under /account > Credentials (#1611) (CHANGELOG.md:968, 1.21.2)
- **Setup**: `setup.sh` writes `.env.local` so the app reads every value as typed: a client secret with `$` or `#`, a company name with `#` and a theme colour no longer come out cut or changed. A second run reads the file it wrote instead of stopping right after the start, keeps the branding values, and leaves no `docker-compose.yml.bak` behind. A value with a single quote, a line break or a trailing backslash is refused with a message (CHANGELOG.md:979, 1.21.2)
- **Admin**: The server log warns once a minute when no sender logo can be drawn because the drawing process doesn't start, and the admin shield shows at once after an admin signs in again, even if the mail server refused that sign-in shortly before (CHANGELOG.md:981, 1.21.2)
- **Admin**: After impersonating a user, "Return to my account" in the notice at the top ends that session and signs you back in to your own account. Plugins with the `auth:impersonation-return` permission can draw that notice themselves and call `api.user.returnToOwnAccount` (#1538) (CHANGELOG.md:1041, 1.21.1)
- **Admin**: Auto-configure OAuth works on Stalwart 1.0.3 and later before any OAuth client exists. When the webmail session can't manage clients, it asks once for a Stalwart admin sign-in with a password, app password or API key, which goes only to the configured Stalwart server and isn't stored (#1611) (CHANGELOG.md:1047, 1.21.1)
- **Admin**: Admin pages keep their scroll position after saving or uploading (CHANGELOG.md:1066, 1.21.1)

### Web builds and services (19)

Packaging, image versions, deployment, server memory or rate limits and provider configuration run on the site. No code in the mobile binary performs these jobs.

- **Translation**: The webmail no longer sends message text to the public MyMemory service. Plugins translate only through your own LibreTranslate (`LIBRETRANSLATE_URL`); without it, translation is off and the Translate plugin tells users to ask their administrator. Installs that relied on the old default need to set up LibreTranslate to keep translating. `TRANSLATION_PROVIDER=mymemory` now turns translation off (CHANGELOG.md:51, 1.24.0)
- **Docker**: The images are built on Node.js 26.15.1, which fixes a memory corruption in `JSON.parse` (CVE-2026-143945) (CHANGELOG.md:58, 1.24.0)
- **Dependencies**: vite and semver are updated for their security advisories (CHANGELOG.md:67, 1.24.0)
- **Translation**: `TRANSLATION_PROVIDER` takes `libretranslate` (the default) or `off`. Each user can translate 30 times a minute and 300 times an hour (CHANGELOG.md:125, 1.24.0)
- **Server**: Chromium reuses the CORS preflight for JMAP calls (#2166) (CHANGELOG.md:137, 1.24.0)
- **Docker**: The image has a `/app/data/license` folder, and the repository's `docker-compose.yml` mounts it as the volume `bulwark-license`. If your compose file mounts the data folders one by one and you install a licence, add a volume for this one too, or the licence is gone when the container is recreated (CHANGELOG.md:269, 1.23.0)
- **Server**: The login page loads when the telemetry folder isn't writable, for example on a volume owned by another user (CHANGELOG.md:331, 1.23.0)
- **Calendar**: With `ICAL_ALLOWED_LOCAL_ORIGINS`, iCal subscriptions can fetch from the listed local addresses, such as a calendar server on the home network, and from no other local address (#1912) (CHANGELOG.md:554, 1.22.1)
- **Server**: Next.js is updated to 16.4.6, which fixes seven moderate advisories, among them GHSA-pc58-hwjq-p385 (#1835) (CHANGELOG.md:638, 1.22.0)
- **Server**: The request bodies the server holds in memory at once are capped by `REQUEST_BODY_BUDGET_MB` (128 by default, 0 for no cap). Past the cap a request is answered 503 before its body is read, so connections that start a large upload and never finish it can no longer use up the server's memory. Bodies up to 64 KB don't count (#1717) (CHANGELOG.md:754, 1.21.3)
- **Docker**: The image runs on Node 26, and the Lite image on nginx 1.31 (CHANGELOG.md:762, 1.21.3)
- **Docker**: The image build gives Next a 4 GB heap, so it builds on machines with 8 GB of memory (#1510) (CHANGELOG.md:852, 1.21.3)
- **Several instances**: Bulwark refuses a shared store address (`REDIS_URL` or `REDIS_URL_FILE`) without a password and doesn't start serving until it has one: every page answers 503 with the reason and the setting to change. Set a password on the store, or `SHARED_STORE_ALLOW_NO_PASSWORD=true` if only your replicas can reach it (GHSA-wv93-3w8m-44vc) (CHANGELOG.md:898, 1.21.2)
- **Kubernetes**: The manifests stop the store without `VALKEY_PASSWORD` and the webmail without `SESSION_SECRET`, with a message in the pod log. Only the Bulwark pods may connect to the store (a NetworkPolicy), and no pod mounts a service account token (GHSA-wv93-3w8m-44vc) (CHANGELOG.md:899, 1.21.2)
- **Docker**: The repository's `docker-compose.yml` publishes port 3000 on 127.0.0.1 only, for a reverse proxy on the same machine; point nginx at `proxy_pass http://127.0.0.1:3000`. Write `"3000:3000"` to reach it from other machines (CHANGELOG.md:900, 1.21.2)
- **Server**: Without a shared store, rate limits are no longer forgotten when many new clients show up at once, and new devices are counted per account for the hourly limit on device registrations (CHANGELOG.md:929, 1.21.2)
- **Builds**: Image and release builds take `@sentry/cli` from the lockfile and run its step in a build stage of its own, and use base images pinned by digest. Every workflow action is pinned to a commit, release jobs start from a read-only token and build without a restored cache, Lite source maps upload from a job pull requests never start, and CI checks the `kind` download against its published checksum (CHANGELOG.md:937, 1.21.2)
- **Install from source**: On Linux s390x, ppc64le or riscv64, run `npm ci` as `SENTRYCLI_SKIP_DOWNLOAD=1 npm ci`: the source map tool has no binary there. The Dockerfiles and setup.sh set it already (CHANGELOG.md:948, 1.21.2)
- **Kubernetes**: The example generates the store password as hex, so it always fits in `REDIS_URL`; the store gets its password from a file instead of its command line (CHANGELOG.md:980, 1.21.2)

### Server sessions and proxy endpoints (12)

These changes concern enforcement by the web backend, access-token settings storage, discovery configuration or authenticated browser proxies. Mobile uses JMAP and platform sessions. Pairing, policy caching, token rotation and the metadata contract have separate phone rows.

- **Sign-in**: A server kept for extra accounts is refused on every route that signs the browser in while no other server is signed in: the password and TOTP login, single sign-on, the sign-in of the installed web app and the desktop app, and the session context. An extra account that is already signed in keeps renewing (GHSA-qxv2-q3jg-79ww) (CHANGELOG.md:239, 1.23.0)
- **Sign-in**: With `OAUTH_ONLY` on (and no password link kept on the login page), the server refuses every sign-in with a password, not just the form: the password and TOTP login and an app password sent for the session context are refused too, so the identity provider is the only way in (GHSA-pgpj-r2xr-985r) (CHANGELOG.md:550, 1.22.1)
- **Settings sync**: A stored password or app password counts for settings sync only while the mail server still accepts it. Revoking an app password at the mail server ends the settings access it signed in to within 15 minutes, without rotating `SESSION_SECRET` (GHSA-pgpj-r2xr-985r) (CHANGELOG.md:551, 1.22.1)
- **Settings sync**: Settings sync works for users who sign in with an alias (#1643) (CHANGELOG.md:820, 1.21.3)
- **Single sign-on**: With more than one sign-in server (several providers in the server list, a list beside a configured server at another address, custom servers allowed, or the desktop app), each provider's metadata must name, as its issuer, exactly the address it was discovered at. When the provider isn't the mail server, or the webmail reaches the mail server by an internal address, set the issuer URL: `oauth.issuerUrl` on the server's `jmapServers` entry, or `OAUTH_ISSUER_URL` (admin setting `oauthIssuerUrl`) for the configured server. Until then SSO through that server stops and the login page says the provider isn't set up correctly. An install with one sign-in server keeps working and logs once which issuer it found (CHANGELOG.md:901, 1.21.2)
- **Settings sync**: Synced settings of users who sign in with an access token and a user name without a domain are kept under their full address, so two such users with the same name on one server no longer share them. An older copy kept under the short name is no longer read; an admin can delete it from the settings directory (`SETTINGS_DATA_DIR`, by default `data/settings`), where it is the file `<sha256 of "name:server URL">.enc` (GHSA-4w85-7mp8-f37h) (CHANGELOG.md:910, 1.21.2)
- **Attachments**: Preview, "Open in new tab" and WebDAV image thumbnails work only for types on a fixed list of images, audio, video, PDF and plain text; other files download. Every download is saved as a plain file and keeps its extension or gets the one of its type, and text attachments open with the right characters (GHSA-gv97-42f5-436q) (CHANGELOG.md:918, 1.21.2)
- **Sign-in**: The sign-in and session routes take only JSON bodies (`Content-Type: application/json`) and answer 415 otherwise. The app's own pages already send JSON; a script of your own that posts to these routes needs the header (CHANGELOG.md:941, 1.21.2)
- **Sign-in**: On instances with several sign-in servers or typed servers, a user whose sign-in stamp can't be read (a sign-in from before 1.19.0 not renewed since, or one sealed with an earlier session secret) and who signed in to a listed or typed server is signed out once at the next renewal. Users of the configured server keep renewing there. Without `SESSION_SECRET`, a sign-in to a typed server keeps no refresh token and lasts until its access token expires (CHANGELOG.md:942, 1.21.2)
- **Office**: Office editors that were open during the update keep saving until their access expires, six hours at most (CHANGELOG.md:943, 1.21.2)
- **Sign-in**: With the Remember me box shown, admins can let a sign-in made with it unticked last until the browser closes instead of ending at the next reload, with "Keep unticked sign-ins until the browser closes" or `BROWSER_SESSION_SIGN_IN`. It needs `SESSION_SECRET` (#1559) (CHANGELOG.md:1040, 1.21.1)
- **Sign-in**: Stalwart scopes listed under Extra scopes reach providers such as Pocket ID that grant them per resource, so Account security shows app passwords and API keys again after a single sign-on (#1583) (CHANGELOG.md:1048, 1.21.1)

### Desktop shells and optional web layouts (30)

Electron window controls, desktop tabs and the named web layouts have no corresponding navigation or window model in the native phone client. Cross-layout message actions are covered above.

- **Mountain View**: The top bar no longer shows your own address in the unified mailbox and in shared mailboxes (#2182) (CHANGELOG.md:159, 1.24.0)
- **Pro**: Closing the active tab goes to the tab used last (#2159) (CHANGELOG.md:160, 1.24.0)
- **Desktop app**: On macOS the window buttons have their own strip and no longer lie over the app rail and the folder column (bulwarkmail/desktop#19) (CHANGELOG.md:166, 1.24.0)
- **Pop-out windows**: A sign-in handed to a pop-out or another window is sealed with the same hybrid key, and with P-256 only when the post-quantum code can't load (CHANGELOG.md:233, 1.23.0)
- **Mountain View**: "Print all" beside the subject prints the whole conversation, folded messages included (#2029) (CHANGELOG.md:283, 1.23.0)
- **Mountain View**: The top bar names the active account when more than one is signed in (CHANGELOG.md:284, 1.23.0)
- **Compose**: An attachment dragged from another Bulwark window is attached to the message (#2089) (CHANGELOG.md:287, 1.23.0)
- **Navigation rail**: Entries that don't fit the rail's height go into a More entry at its end, with their counts. More shows a dot while one of them has something new (#1932) (CHANGELOG.md:291, 1.23.0)
- **Desktop app**: Settings says when an update wasn't installed because its signature couldn't be verified, and the running version keeps working (CHANGELOG.md:316, 1.23.0)
- **Compose**: A reply from a Pro tab or a pop-out marks the message as answered once, after Undo is over, and archives the original as the mail page does (CHANGELOG.md:370, 1.23.0)
- **Mountain View**: Quick actions sit in the middle of the row at every density, and compact rows show a verification code before the subject (#2018, #2031) (CHANGELOG.md:374, 1.23.0)
- **Mountain View**: A conversation opened again shows its newest message instead of a placeholder (#2010) (CHANGELOG.md:375, 1.23.0)
- **Search on top**: The sidebar can be resized (#2007) (CHANGELOG.md:376, 1.23.0)
- **Pro**: The Pro interface no longer reloads every calendar while push is down (#2004) (CHANGELOG.md:377, 1.23.0)
- **Pro**: With several logins, opening a folder from the sidebar leaves the Scheduled view (#1944) (CHANGELOG.md:494, 1.22.2)
- **Desktop**: Plugin pages and a plugin's top banner leave room for the window controls (#1938, bulwarkmail/plugins#55) (CHANGELOG.md:502, 1.22.2)
- **Search on top**: j and k step by conversation (#1904), and Edit and Send now in Drafts are readable (#1903) (CHANGELOG.md:582, 1.22.1)
- **Pro**: A personal message opens in the tab it already has, and messages dragged onto Pro tabs keep their account (#1876, #1877) (CHANGELOG.md:583, 1.22.1)
- **Mountain View**: The cursor moves to a ticked row at once instead of after the message loads (#1847) (CHANGELOG.md:694, 1.22.0)
- **Compose**: On a computer, Compose floats over the bottom corner of the message list and folds to a round button while the list scrolls. Settings > Appearance > Compose button puts it back at the top of the folder sidebar, or at the top of the navigation rail, where it opens the composer from the other apps too. Phones, Pro and Mountain View keep their own buttons (CHANGELOG.md:759, 1.21.3)
- **Compose**: On wide screens, Contacts, Cc and Bcc sit next to the To field (#1758) (CHANGELOG.md:790, 1.21.3)
- **Calendar**: The event editor can be expanded into a large dialog (#1757), warns when the event overlaps another one (#1685) and can give a single event its own colour (#1668) (CHANGELOG.md:800, 1.21.3)
- **Mountain View**: The cursor moves to the row ticked last and stands out from ticked rows in the light theme, an open message's subject has no scroll bar, an agenda event's card opens where it was clicked, an unfolded conversation message shows the same recipients line and details as the open one, and the total message count setting is hidden, as it did nothing there (#1701, #1702, #1704, #1715, #1744, #1692) (CHANGELOG.md:838, 1.21.3)
- **Desktop**: "Always write messages in a new window" under Settings > App windows opens new messages, replies, forwards and drafts in a window of their own. Admins can preset or force it with the ComposeInNewWindow policy (CHANGELOG.md:958, 1.21.2)
- **Desktop**: "Open again after a restart" under Settings > Desktop app opens Bulwark again when you sign back in after a restart or sign-out, on the same folder, message or page (CHANGELOG.md:959, 1.21.2)
- **Desktop**: "Use my organisation's Bulwark instead" restarts the app on the step for the organisation's web address instead of the email address form (bulwarkmail/desktop#5) (CHANGELOG.md:970, 1.21.2)
- **Desktop**: On macOS, the folder sidebar's top row starts right after the traffic lights instead of leaving a wide gap and cutting the account name short (CHANGELOG.md:971, 1.21.2)
- **Desktop**: PDFs print from the file preview (CHANGELOG.md:972, 1.21.2)
- **Pro**: Move, Delete, delete with mark as read, Undo and the archive key work on a message opened from a folder tab (#1575, #1584) (CHANGELOG.md:1049, 1.21.1)
- **Desktop**: Questions in the Windows app's windows are no longer blank white cards (#1588), and the logo in the rail stays clear of the macOS window buttons (CHANGELOG.md:1067, 1.21.1)

### Pointer and browser keyboard controls (15)

The changes target browser shortcuts, focus-ring settings, drag targets, pointer hover or Tab order. The phone interaction uses system focus, taps and long press.

- **Mail**: The hover buttons of a message row no longer cover its date and the other details on the row (#2181) (CHANGELOG.md:74, 1.24.0)
- **Mail**: `d` deletes the open or selected message, and Space pages through the reading pane (#2154) (CHANGELOG.md:99, 1.24.0)
- **Mail**: Large messages and attachments are fetched when you drag them, not on hover (#2165) (CHANGELOG.md:154, 1.24.0)
- **Command palette**: Ctrl+K lists the actions first (in Mail, Compose and Search lead), then the apps, then the folders. Each folder shows the folder or account it sits in and can be found by either (CHANGELOG.md:255, 1.23.0)
- **Mail**: Alt+1 to Alt+9 switch to the accounts in the account list (#2021) (CHANGELOG.md:274, 1.23.0)
- **Mail**: Ctrl/Cmd+A selects all messages only from the message list; in the reading pane and in fields it selects text (#1993) (CHANGELOG.md:335, 1.23.0)
- **Mail**: The Move list closes when the pointer rests on another menu entry while its filter is empty (#2024) (CHANGELOG.md:338, 1.23.0)
- **Mail**: The r shortcut opens an existing reply draft, as the Reply button does, and on an open draft it edits the draft (#2022, #2080) (CHANGELOG.md:342, 1.23.0)
- **Mail**: A closed folder opens when dragged mail rests on it, so a subfolder can take the drop (#1952) (CHANGELOG.md:466, 1.22.2)
- **Compose**: Mod+Shift+V pastes as plain text (#1890) (CHANGELOG.md:562, 1.22.1)
- **Mail**: "Double-click a message" in Settings > Reading can open a message in a new window (#1814) (CHANGELOG.md:780, 1.21.3)
- **Compose**: Tab goes from the recipient fields straight to the text when the subject is already filled (#1801) (CHANGELOG.md:789, 1.21.3)
- **Keyboard**: Shortcuts follow the letter a key types on Colemak, Dvorak and AZERTY, also Option+Shift shortcuts on a Mac (#1714, #1719) (CHANGELOG.md:839, 1.21.3)
- **Accessibility**: The focus outline is off by default, since most people click into fields with the mouse and find a box round each one distracting. An outline you picked yourself stays, and so does the outline of anyone who turned on Always show focus. Windows contrast themes keep the outline unless you chose Off. To turn it on, pick a Focus outline under Settings > Accessibility or in the accessibility panel (Alt+Shift+A) (CHANGELOG.md:1027, 1.21.1)
- **Accessibility**: Focus outline has an Off choice, in the settings, the accessibility panel and the admin defaults (#1603) (CHANGELOG.md:1037, 1.21.1)

### Browser delivery and navigation (19)

These depend on web URL routing, browser caching, redirects, preloading, frame messaging, DOM styles, tab titles, PWA installation or service workers. Native has separate routing, a packaged shell and platform push.

- **Start-up**: Fonts that were never used are no longer preloaded, and styles the first screen doesn't need load after it (CHANGELOG.md:134, 1.24.0)
- **Loading**: A reload draws the navigation rail with its logo, admin entry and storage ring, the folder column with your own folders, and the list and message at their last sizes, so nothing moves when the data arrives (CHANGELOG.md:141, 1.24.0)
- **Mail**: Confirm questions no longer show blank in the first second after the mail view opens (#2176) (CHANGELOG.md:149, 1.24.0)
- **Settings**: The page lists of Settings and the admin dashboard show their scrollbar only on hover (#2200) (CHANGELOG.md:169, 1.24.0)
- **Start-up**: The directory and filter loads at start-up no longer count as user requests (#2180) (CHANGELOG.md:172, 1.24.0)
- **Updating**: Updating is supported from 1.10.0 on. Settings a browser kept from before 1.10.0 start over from the defaults instead of being converted, and sign-ins, pairing proofs and document editor tokens from before 1.10.0 are no longer read, so those users sign in again. Files and tags that older versions stored on the mail server are still converted (CHANGELOG.md:225, 1.23.0)
- **Login page**: Bulwark no longer tells visitors who aren't signed in which version it runs. The login page has no version line or update notice, the update status answers a signed-out visitor with nothing, the connector probe (`/api/connector/capabilities`, Lite's `connector.json`) leaves the version out, and the admin sidebar shows it only after sign-in. `LOGIN_SHOW_VERSION` and the "Show version" setting in Admin > Server are gone; a value still set is ignored (CHANGELOG.md:242, 1.23.0)
- **Mail**: A shared folder has a readable address, such as /mail/folder/inbox?owner=<account> (CHANGELOG.md:253, 1.23.0)
- **Themes**: Folder rows say how deep they sit, so a theme can style them by level (#2050) (CHANGELOG.md:303, 1.23.0)
- **Embedding**: Bulwark in a frame tells the parent page which page it shows and the inbox's unread count, with the `navigation` and `unread` messages (#2035) (CHANGELOG.md:317, 1.23.0)
- **Settings**: Settings > Notifications explains what to do when the browser can't reach its push service (#2082) (CHANGELOG.md:401, 1.23.0)
- **Sign-in**: SSO works from a web app on the iPhone or iPad Home Screen. The browser shows a six-digit code to enter in the app (#1267) (CHANGELOG.md:482, 1.22.2)
- **Mail**: The tab title follows Gmail's format, and Rambox and Ferdium show the unread count (#1864) (CHANGELOG.md:581, 1.22.1)
- **Home screen**: iPhones show the branded icon on the home screen (#1914) (CHANGELOG.md:589, 1.22.1)
- **Sign-in**: Automatic SSO keeps working in a tab that signed in or out before (#1819) (CHANGELOG.md:685, 1.22.0)
- **Offline**: The browser starts offline without a visit to the start page first (#1626) (CHANGELOG.md:706, 1.22.0)
- **Offline**: Offline start works from a page the server redirected to its language, and the release image tags without a language suffix no longer pick up the build that puts the language in URLs (#1626) (CHANGELOG.md:851, 1.21.3)
- **Themes**: Theme, skin and print styles are checked as the browser reads them. `image()` and `src()` are removed, an unquoted address is taken out, and a sheet with an unterminated string, comment or block, or a print style with an escaped `<`, is refused whole. Installing a skin says what it does first (GHSA-8w24-2h45-hr5f) (CHANGELOG.md:922, 1.21.2)
- **Offline**: The Docker image leaves the language out of URLs, as documented, and the app's pages are kept for an offline start also when the server adds the language to the URL. Offline start works again in the browser and in the desktop app's Instance mode (#1626) (CHANGELOG.md:969, 1.21.2)

### Lite hosting (8)

The change is to the static Lite bundle, its frame or its Stalwart-hosted web routes. Native does not serve this bundle. Lite-compatible metadata sync is included in the phone findings.

- **Lite**: Message links in Lite for Stalwart open the message instead of the inbox (#2111) (CHANGELOG.md:406, 1.23.0)
- **Lite**: Lite shows the sidebar apps the operator set (#1947) (CHANGELOG.md:475, 1.22.2)
- **Lite**: On Stalwart, a `login_hint` link keeps its address on the way to the login page and starts the provider sign-in for it (#1860) (CHANGELOG.md:568, 1.22.1)
- **Lite**: On Stalwart, Lite starts inside another site's frame when the server sends a `frame-ancestors` policy that allows it (#1861) (CHANGELOG.md:569, 1.22.1)
- **Lite**: A view named without a locale opens on Stalwart (#1859) (CHANGELOG.md:590, 1.22.1)
- **Lite**: A Lite deployment can add its own themes as files: `themes.json` next to `policy.json`, and `themes/<id>/theme.css` for each theme (#1582) (CHANGELOG.md:672, 1.22.0)
- **Lite**: Lite served by Stalwart runs only the bundle's own scripts, and the static pages refuse to run inside another site's frame. Sign-in tokens are kept sealed in browser storage; where the key database is blocked or doesn't answer, a sign-in lasts as long as the page. A sign-in whose session lacks accounts or its API and download URLs is refused, the SSO return page leaves the history, a password sign-in is named as such in the account settings, and an export lists only the connector targets it can open (GHSA-94gv-pmv6-3wxm) (CHANGELOG.md:925, 1.21.2)
- **Lite**: A tab still open from the previous version signs that account out once, at its next token renewal after the update, and the account's other tabs then ask for a sign-in at their next reload. Sign in again once (CHANGELOG.md:944, 1.21.2)
