// A small in-memory Stalwart for EmailSubmission tests. It models what the
// submission cleanup depends on, per version (probed on the 0.16.23 and 1.0
// test servers, older versions from the source):
// - the create answer: `{id}` before 0.16.10, undoStatus "final" on
//   0.16.10-0.16.16 even for a held send, "pending" from 0.16.17 and on 1.0;
// - EmailSubmission/get: undoStatus computed from the queue - pending while
//   held or retrying, final once delivered, canceled - at any age by id;
// - EmailSubmission/query: only records whose sendAt is at most three days
//   back (open-ended into the future), oldest sendAt first, `total` only with
//   calculateTotal, the before/after/undoStatus filters and operators;
// - EmailSubmission/set: 1.0's per-account limit, which counts every record
//   and refuses creates with overQuota; cancel of a held send; destroy, with
//   notFound for a record that is gone;
// - EmailSubmission/changes from "n": the whole log in pages of maxChanges,
//   a record created and destroyed within it left out;
// - the SMTP RCPT stage, which runs while a submission is created, held or
//   not: a refused recipient is recorded in deliveryStatus as
//   `delivered: "no"` with the server's reply, the others as `queued`; with
//   nobody taken nothing is queued, the create answers `final` and sendAt is
//   the time of the create (seen live on 0.16.23 and 1.0). What it refuses
//   can change between two submissions, as a throttle that gets used up;
// - a message scheduled earlier (`seed` with `rcptTo`): get reports its
//   envelope and what the RCPT stage answered back then, in the shapes both
//   versions return live;
// - `#creationId` in EmailSubmission/get `ids`, naming a submission created
//   earlier in the same request, and Stalwart's invalidResultReference when
//   that create failed;
// - a shared account that refuses this login's submission calls with
//   `forbidden` (0.16.23 lists one that only shared an address book);
// - Email/set, Email/import and Email/get, just enough for the send paths.
// It records the one thing the client must never do - destroy a submission
// that get reports as pending with sendAt in the future - in `violations`.

import type { JMAPMethodCall } from '../types';

export type StalwartVersion = '0.16.6' | '0.16.10' | '0.16.23' | '1.0';

export const OVER_QUOTA_DESCRIPTION =
  'There are too many email submissions, please delete some before adding a new one.';

// Stalwart's replies to a recipient it refuses at RCPT (live, 0.16.23 and 1.0).
export const RELAY_DENIED = '550 5.1.2 Relay not allowed.';
export const RATE_LIMITED = '452 4.4.5 Rate limit exceeded, try again later.';

const DAY_MS = 86_400_000;

interface DeliveryStatus {
  delivered: string;
  smtpReply: string;
  displayed: string;
}

interface Submission {
  id: string;
  seq: number;
  emailId: string;
  identityId: string;
  sendAt: number;
  canceled: boolean;
  /** Still in the queue with sendAt passed (a delivery being retried). */
  retrying: boolean;
  /** False when the RCPT stage refused every recipient: nothing was queued. */
  taken: boolean;
  deliveryStatus?: Record<string, DeliveryStatus>;
  envelope?: unknown;
}

interface StoredEmail {
  id: string;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  subject?: string;
  to?: unknown;
  cc?: unknown;
  bcc?: unknown;
  from?: unknown;
}

export interface SeedSubmission {
  sendAt: number;
  status: 'pending' | 'final' | 'canceled';
  /** A pending record whose sendAt has passed (retrying). */
  retrying?: boolean;
  emailId?: string;
  /**
   * The envelope recipients of a message sent by me@example.com, which the
   * RCPT stage answers for as the record is seeded. Without them the record
   * has neither an envelope nor a delivery status.
   */
  rcptTo?: string[];
}

type Response = [string, Record<string, any>, string];

function utcDate(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function createFakeSubmissionServer(options: {
  version: StalwartVersion;
  /** 1.0's `maxSubmissions` per account. */
  limit?: number;
  /** The server's cap on one /changes answer. */
  maxChanges?: number;
  /** Leave `total` out of query answers, as a server may. */
  omitTotal?: boolean;
  /**
   * The SMTP reply the RCPT stage refuses a recipient with; undefined takes
   * it. Until refuseRecipients changes it.
   */
  refuseRecipient?: (email: string) => string | undefined;
  /** Accounts whose EmailSubmission calls this login is refused (`forbidden`). */
  forbiddenAccounts?: string[];
}) {
  const { version } = options;
  let refuseRecipient = options.refuseRecipient;
  const limit = options.limit ?? 500;
  const maxChanges = options.maxChanges ?? 5000;
  const accounts = new Map<string, Map<string, Submission>>();
  const changeLogs = new Map<string, Array<{ id: string; kind: 'created' | 'updated' | 'destroyed' }>>();
  const emails = new Map<string, StoredEmail>();
  const requests: Array<{ calls: JMAPMethodCall[]; using?: string[]; responses: Response[] }> = [];
  const violations: string[] = [];
  let seq = 0;
  let emailSeq = 0;
  /** Makes the next Email/set create fail with this SetError. */
  let emailCreateFailure: { type: string; description?: string } | null = null;
  /** Test hooks around each request: the queue changing between two requests, a lost request. */
  let beforeRequest: ((calls: JMAPMethodCall[]) => void) | null = null;
  let afterRequest: ((calls: JMAPMethodCall[]) => void) | null = null;

  const recordsOf = (accountId: string) => {
    let records = accounts.get(accountId);
    if (!records) {
      records = new Map();
      accounts.set(accountId, records);
    }
    return records;
  };
  const logOf = (accountId: string) => {
    let log = changeLogs.get(accountId);
    if (!log) {
      log = [];
      changeLogs.set(accountId, log);
    }
    return log;
  };

  function status(s: Submission): 'pending' | 'final' | 'canceled' {
    if (s.canceled) return 'canceled';
    if (!s.taken) return 'final';
    if (s.retrying) return 'pending';
    return s.sendAt > Date.now() ? 'pending' : 'final';
  }

  function addSubmission(accountId: string, fields: Omit<Submission, 'id' | 'seq' | 'taken'> & { taken?: boolean }): Submission {
    seq += 1;
    const submission: Submission = { id: `s${seq}`, seq, ...fields, taken: fields.taken ?? true };
    recordsOf(accountId).set(submission.id, submission);
    logOf(accountId).push({ id: submission.id, kind: 'created' });
    return submission;
  }

  function view(s: Submission, properties?: string[]): Record<string, unknown> {
    const full: Record<string, unknown> = {
      id: s.id,
      emailId: s.emailId,
      identityId: s.identityId,
      threadId: `t-${s.emailId}`,
      sendAt: utcDate(s.sendAt),
      undoStatus: status(s),
      envelope: s.envelope ?? null,
      deliveryStatus: s.deliveryStatus ?? null,
    };
    if (!properties) return full;
    return Object.fromEntries(['id', ...properties].map((p) => [p, full[p]]));
  }

  function matches(s: Submission, filter: Record<string, any> | undefined): boolean {
    if (!filter) return true;
    if ('operator' in filter) {
      const results = (filter.conditions as Array<Record<string, any>>).map((c) => matches(s, c));
      if (filter.operator === 'AND') return results.every(Boolean);
      if (filter.operator === 'OR') return results.some(Boolean);
      return !results.some(Boolean);
    }
    return Object.entries(filter).every(([key, value]) => {
      switch (key) {
        case 'before': return s.sendAt < Date.parse(value);
        case 'after': return s.sendAt > Date.parse(value);
        // The stored status: canceled is stored, pending/final are not
        // told apart until get (0.16 matches the stored status).
        case 'undoStatus': return value === 'canceled' ? s.canceled : !s.canceled;
        default: throw new Error(`fake server: unsupported filter ${key}`);
      }
    });
  }

  function createdAnswer(s: Submission): Record<string, unknown> {
    if (version === '0.16.6') return { id: s.id };
    if (version === '0.16.10') return { id: s.id, sendAt: utcDate(s.sendAt), undoStatus: 'final' };
    return { id: s.id, sendAt: utcDate(s.sendAt), undoStatus: s.taken ? 'pending' : 'final' };
  }

  function holdSeconds(create: Record<string, any>): number {
    const hold = create.envelope?.mailFrom?.parameters?.HOLDFOR;
    return hold ? Number(hold) : 0;
  }

  /** The recipients of a create: its envelope's, or else the message's. */
  function recipientsOf(create: Record<string, any>, email: StoredEmail): string[] {
    const envelope = (create.envelope?.rcptTo as Array<{ email: string }> | undefined)?.map((r) => r.email);
    const headers = [email.to, email.cc, email.bcc]
      .flatMap((list) => (Array.isArray(list) ? list as Array<{ email: string }> : []))
      .map((r) => r.email);
    return envelope ?? headers;
  }

  /** The RCPT stage: each recipient taken or refused. */
  function rcptStage(addresses: string[]): Record<string, DeliveryStatus> {
    return Object.fromEntries(addresses.map((address) => {
      const reply = refuseRecipient?.(address);
      return [address, reply
        ? { delivered: 'no', smtpReply: reply, displayed: 'unknown' }
        : { delivered: 'queued', smtpReply: '250 2.1.5 Queued', displayed: 'unknown' }];
    }));
  }

  /** Whether the RCPT stage took anyone, so that something was queued. */
  function tookAnyone(deliveryStatus: Record<string, DeliveryStatus>): boolean {
    const statuses = Object.values(deliveryStatus);
    return statuses.length === 0 || statuses.some((d) => d.delivered !== 'no');
  }

  function submissionSet(
    args: Record<string, any>,
    callId: string,
    createdEmails: Map<string, string>,
    createdSubmissions: Map<string, string>,
  ): Response[] {
    const accountId = args.accountId as string;
    const records = recordsOf(accountId);
    const body: Record<string, any> = { accountId, newState: `s${seq}` };
    const extra: Response[] = [];
    if (args.create) {
      // 1.0 counts once per call, before its creates (set.rs:123-136).
      const used = records.size;
      let accepted = 0;
      for (const [creationId, create] of Object.entries(args.create as Record<string, Record<string, any>>)) {
        if (version === '1.0' && used + accepted >= limit) {
          (body.notCreated ??= {})[creationId] = { type: 'overQuota', description: OVER_QUOTA_DESCRIPTION };
          continue;
        }
        const rawEmailId = String(create.emailId);
        const emailId = rawEmailId.startsWith('#') ? createdEmails.get(rawEmailId.slice(1)) : rawEmailId;
        if (!emailId || !emails.has(emailId)) {
          (body.notCreated ??= {})[creationId] = { type: 'invalidProperties', properties: ['emailId'] };
          continue;
        }
        accepted += 1;
        // Held or not, the RCPT stage runs now. With nobody taken, nothing
        // is queued, and the record's sendAt is the time of the create.
        const deliveryStatus = rcptStage(recipientsOf(create, emails.get(emailId)!));
        const taken = tookAnyone(deliveryStatus);
        const submission = addSubmission(accountId, {
          emailId,
          identityId: String(create.identityId),
          sendAt: Date.now() + (taken ? holdSeconds(create) * 1000 : 0),
          canceled: false,
          retrying: false,
          taken,
          deliveryStatus,
          envelope: create.envelope,
        });
        createdSubmissions.set(creationId, submission.id);
        (body.created ??= {})[creationId] = createdAnswer(submission);
        const update = args.onSuccessUpdateEmail?.[`#${creationId}`];
        if (update) {
          const email = emails.get(emailId)!;
          if (update.mailboxIds) email.mailboxIds = update.mailboxIds;
          if ('keywords/$draft' in update) delete email.keywords.$draft;
          extra.push(['Email/set', { accountId, updated: { [emailId]: null } }, callId]);
        }
        if ((args.onSuccessDestroyEmail as string[] | undefined)?.includes(`#${creationId}`)) {
          emails.delete(emailId);
          extra.push(['Email/set', { accountId, destroyed: [emailId] }, callId]);
        }
      }
    }
    for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, any>>)) {
      const s = records.get(id);
      if (!s) {
        (body.notUpdated ??= {})[id] = { type: 'notFound' };
      } else if (patch.undoStatus === 'canceled' && status(s) === 'pending' && !s.retrying) {
        s.canceled = true;
        logOf(accountId).push({ id, kind: 'updated' });
        (body.updated ??= {})[id] = null;
      } else {
        (body.notUpdated ??= {})[id] = { type: 'cannotUnsend', description: 'The message has already been sent.' };
      }
    }
    for (const id of (args.destroy ?? []) as string[]) {
      const s = records.get(id);
      if (!s) {
        (body.notDestroyed ??= {})[id] = { type: 'notFound' };
        continue;
      }
      if (status(s) === 'pending' && s.sendAt > Date.now()) violations.push(id);
      records.delete(id);
      logOf(accountId).push({ id, kind: 'destroyed' });
      (body.destroyed ??= []).push(id);
    }
    body.newState = `s${seq}`;
    return [['EmailSubmission/set', body, callId], ...extra];
  }

  function submissionChanges(args: Record<string, any>, callId: string): Response {
    const accountId = args.accountId as string;
    const log = logOf(accountId);
    const since = String(args.sinceState);
    if (since !== 'n' && !since.startsWith('r')) {
      return ['error', { type: 'cannotCalculateChanges' }, callId];
    }
    // Net changes over the whole log, one entry per id.
    const created = new Map<string, true>();
    const updated = new Map<string, true>();
    const destroyed = new Map<string, true>();
    for (const { id, kind } of log) {
      if (kind === 'created') created.set(id, true);
      else if (kind === 'updated') {
        if (!created.has(id)) updated.set(id, true);
      } else if (created.has(id)) created.delete(id);
      else {
        updated.delete(id);
        destroyed.set(id, true);
      }
    }
    const all: Array<['created' | 'updated' | 'destroyed', string]> = [
      ...[...created.keys()].map((id) => ['created', id] as ['created', string]),
      ...[...updated.keys()].map((id) => ['updated', id] as ['updated', string]),
      ...[...destroyed.keys()].map((id) => ['destroyed', id] as ['destroyed', string]),
    ];
    const offset = since === 'n' ? 0 : Number(since.slice(1));
    const pageSize = Math.min(maxChanges, (args.maxChanges as number | undefined) ?? maxChanges);
    const page = all.slice(offset, offset + pageSize);
    const hasMoreChanges = offset + pageSize < all.length;
    return ['EmailSubmission/changes', {
      accountId,
      oldState: since,
      newState: hasMoreChanges ? `r${offset + pageSize}` : `s${seq}`,
      hasMoreChanges,
      created: page.filter(([kind]) => kind === 'created').map(([, id]) => id),
      updated: page.filter(([kind]) => kind === 'updated').map(([, id]) => id),
      destroyed: page.filter(([kind]) => kind === 'destroyed').map(([, id]) => id),
    }, callId];
  }

  async function request(calls: JMAPMethodCall[], using?: string[]): Promise<{ methodResponses: Response[] }> {
    beforeRequest?.(calls);
    const responses: Response[] = [];
    requests.push({ calls, using, responses });
    const createdEmails = new Map<string, string>();
    const createdSubmissions = new Map<string, string>();
    for (const [name, rawArgs, callId] of calls) {
      const args = rawArgs as Record<string, any>;
      const accountId = args.accountId as string;
      if (name.startsWith('EmailSubmission/') && options.forbiddenAccounts?.includes(accountId)) {
        responses.push(['error', { type: 'forbidden', description: `You are not an owner of account ${accountId}` }, callId]);
      } else if (name === 'Email/set') {
        const body: Record<string, any> = { accountId };
        for (const [creationId, create] of Object.entries((args.create ?? {}) as Record<string, Record<string, any>>)) {
          if (emailCreateFailure) {
            (body.notCreated ??= {})[creationId] = emailCreateFailure;
            emailCreateFailure = null;
            continue;
          }
          emailSeq += 1;
          const id = `e${emailSeq}`;
          emails.set(id, {
            id,
            mailboxIds: { ...(create.mailboxIds ?? {}) },
            keywords: { ...(create.keywords ?? {}) },
            subject: create.subject,
            to: create.to,
            cc: create.cc,
            bcc: create.bcc,
            from: create.from,
          });
          createdEmails.set(creationId, id);
          (body.created ??= {})[creationId] = { id };
        }
        for (const id of (args.destroy ?? []) as string[]) {
          if (emails.delete(id)) (body.destroyed ??= []).push(id);
          else (body.notDestroyed ??= {})[id] = { type: 'notFound' };
        }
        // Pointer patches of mailboxes and keywords (a message back to Drafts).
        for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
          const email = emails.get(id);
          if (!email) {
            (body.notUpdated ??= {})[id] = { type: 'notFound' };
            continue;
          }
          for (const [path, value] of Object.entries(patch)) {
            const [field, key] = path.split('/');
            const target = field === 'mailboxIds' ? email.mailboxIds : field === 'keywords' ? email.keywords : null;
            if (!target || !key) continue;
            if (value === null) delete target[key];
            else target[key] = true;
          }
          (body.updated ??= {})[id] = null;
        }
        responses.push(['Email/set', body, callId]);
      } else if (name === 'Mailbox/get') {
        responses.push(['Mailbox/get', {
          accountId, state: 'm1', list: [{ id: 'drafts', role: 'drafts' }, { id: 'sent', role: 'sent' }], notFound: [],
        }, callId]);
      } else if (name === 'Email/import') {
        const body: Record<string, any> = { accountId };
        for (const [creationId, item] of Object.entries(args.emails as Record<string, Record<string, any>>)) {
          emailSeq += 1;
          const id = `e${emailSeq}`;
          emails.set(id, { id, mailboxIds: { ...(item.mailboxIds ?? {}) }, keywords: { ...(item.keywords ?? {}) } });
          createdEmails.set(creationId, id);
          (body.created ??= {})[creationId] = { id };
        }
        responses.push(['Email/import', body, callId]);
      } else if (name === 'Email/get') {
        const list = ((args.ids ?? []) as string[]).flatMap((id) => {
          const email = emails.get(id);
          return email ? [email] : [];
        });
        responses.push(['Email/get', { accountId, list, notFound: [] }, callId]);
      } else if (name === 'EmailSubmission/query') {
        const records = [...recordsOf(accountId).values()]
          .filter((s) => s.sendAt >= Date.now() - 3 * DAY_MS)
          .filter((s) => matches(s, args.filter))
          .sort((a, b) => a.sendAt - b.sendAt || a.seq - b.seq);
        const position = (args.position as number | undefined) ?? 0;
        const pageLimit = (args.limit as number | undefined) ?? records.length;
        const body: Record<string, any> = {
          accountId,
          queryState: `s${seq}`,
          canCalculateChanges: true,
          position,
          ids: records.slice(position, position + pageLimit).map((s) => s.id),
        };
        if (args.calculateTotal && !options.omitTotal) body.total = records.length;
        responses.push(['EmailSubmission/query', body, callId]);
      } else if (name === 'EmailSubmission/get') {
        const ref = args['#ids'] as { resultOf: string } | undefined;
        let ids: string[] = [];
        let unresolved: string | undefined;
        if (ref) {
          const [sourceName, source] = responses.find(([, , id]) => id === ref.resultOf) ?? [];
          if (sourceName && sourceName !== 'error') ids = source!.ids as string[];
          else unresolved = `Result reference to ${ref.resultOf} not found.`;
        } else {
          // "#<creation id>" names a submission created earlier in this
          // request; a create that failed leaves the whole get refused.
          for (const id of args.ids as string[]) {
            const created = id.startsWith('#') ? createdSubmissions.get(id.slice(1)) : id;
            if (!created) {
              unresolved = `Id reference "${id.slice(1)}" does not exist or is invalid.`;
              break;
            }
            ids.push(created);
          }
        }
        if (unresolved) {
          responses.push(['error', { type: 'invalidResultReference', description: unresolved }, callId]);
          continue;
        }
        const records = recordsOf(accountId);
        responses.push(['EmailSubmission/get', {
          accountId,
          state: `s${seq}`,
          list: ids.flatMap((id) => {
            const s = records.get(id);
            return s ? [view(s, args.properties as string[] | undefined)] : [];
          }),
          notFound: ids.filter((id) => !records.has(id)),
        }, callId]);
      } else if (name === 'EmailSubmission/set') {
        responses.push(...submissionSet(args, callId, createdEmails, createdSubmissions));
      } else if (name === 'EmailSubmission/changes') {
        responses.push(submissionChanges(args, callId));
      } else {
        throw new Error(`fake server: unexpected ${name}`);
      }
    }
    afterRequest?.(calls);
    return { methodResponses: responses };
  }

  return {
    request,
    requests,
    violations,
    emails,
    /** Records of an account, whatever their age, as get would report them. */
    submissions(accountId = 'acc-1') {
      return [...recordsOf(accountId).values()].map((s) => ({ id: s.id, sendAt: s.sendAt, undoStatus: status(s) }));
    },
    seed(accountId: string, items: SeedSubmission[]): string[] {
      return items.map((item) => {
        const emailId = item.emailId ?? `seed-${seq + 1}`;
        if (!emails.has(emailId)) emails.set(emailId, { id: emailId, mailboxIds: { sent: true }, keywords: {} });
        // Shaped as 0.16.23 and 1.0 return a held send's (live).
        const deliveryStatus = item.rcptTo && rcptStage(item.rcptTo);
        const envelope = item.rcptTo && {
          mailFrom: {
            email: 'me@example.com',
            parameters: { HOLDFOR: String(Math.max(0, Math.round((item.sendAt - Date.now()) / 1000))) },
          },
          rcptTo: item.rcptTo.map((email) => ({ email, parameters: null })),
        };
        return addSubmission(accountId, {
          emailId,
          identityId: 'id-1',
          sendAt: item.sendAt,
          canceled: item.status === 'canceled',
          retrying: item.status === 'pending' && item.sendAt <= Date.now(),
          ...(deliveryStatus ? { deliveryStatus, envelope, taken: tookAnyone(deliveryStatus) } : {}),
        }).id;
      });
    },
    /** What the RCPT stage refuses from now on: a throttle used up meanwhile, say. */
    refuseRecipients(refuse: ((email: string) => string | undefined) | undefined) {
      refuseRecipient = refuse;
    },
    failNextEmailCreate(failure: { type: string; description?: string }) {
      emailCreateFailure = failure;
    },
    /** Runs before every request from now on; throwing from it fails the request in transit. */
    beforeEachRequest(hook: (calls: JMAPMethodCall[]) => void) {
      beforeRequest = hook;
    },
    /** Runs after every request from now on, before the client sees the answer. */
    afterEachRequest(hook: (calls: JMAPMethodCall[]) => void) {
      afterRequest = hook;
    },
    /** A held send goes out now: final, as its HOLDFOR ran out. */
    deliver(accountId: string, id: string) {
      const s = recordsOf(accountId).get(id);
      if (!s) return;
      s.sendAt = Math.min(s.sendAt, Date.now() - 1000);
      s.retrying = false;
    },
    /** Another device cancels a held send. */
    cancel(accountId: string, id: string) {
      const s = recordsOf(accountId).get(id);
      if (!s) return;
      s.canceled = true;
      logOf(accountId).push({ id, kind: 'updated' });
    },
    /** The method names of every request, in order. */
    methods(): string[][] {
      return requests.map(({ calls }) => calls.map(([name]) => name));
    },
  };
}

export type FakeSubmissionServer = ReturnType<typeof createFakeSubmissionServer>;
