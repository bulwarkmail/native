import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  INVALID_PROTECTION_RULE,
  dataProtectionRulesOf,
  evaluateProtection,
  parseRules,
  type ProtectionRule,
} from '../data-protection';
import { labelsPolicyOf } from '../classification-labels';
import { checkOutboxPolicy, checkProtection } from '../outgoing/data-protection';
import { usePolicyStore } from '../../stores/policy-store';
import { useSettingsStore } from '../../stores/settings-store';
import { resolvePolicy, sanitizePolicy } from '../org-policy';
import type { QueuedSend } from '../send-queue';

const EMPTY_POLICY = sanitizePolicy({})!;

const t = (_k: string, fallback: string) => fallback;

const baseRule: ProtectionRule = {
  id: 'ext-card',
  message: 'Do not send card numbers externally.',
  action: 'block',
  detector: 'payment-card',
  externalOnly: true,
  exceptDomains: [],
};

function setEffectiveOrg(organisation: Record<string, unknown> | undefined) {
  usePolicyStore.setState({
    accountId: 'acc-1',
    effective: {
      ...EMPTY_POLICY,
      organisation,
    },
  });
}

describe('data-protection', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      identities: [{ id: 'id-1', name: 'Alice', email: 'alice@internal.test' }] as any,
    });
    setEffectiveOrg(undefined);
    vi.clearAllMocks();
  });

  it('validates rules and fails closed when dataProtection is malformed', () => {
    expect(parseRules([baseRule])).toEqual([baseRule]);
    expect(parseRules([{ ...baseRule, detector: 'phrase' }])).toBeUndefined();
    expect(parseRules([{ ...baseRule, id: 'bad id' }])).toBeUndefined();
    expect(parseRules([{ ...baseRule, action: 'warn' }])).toBeUndefined();

    expect(dataProtectionRulesOf({})).toEqual([]);
    expect(dataProtectionRulesOf({ dataProtection: { rules: 'not-an-array' } })).toEqual([INVALID_PROTECTION_RULE]);
    expect(dataProtectionRulesOf({ dataProtection: null })).toEqual([INVALID_PROTECTION_RULE]);
  });

  it('detects Luhn payment cards while ignoring IBANs containing 16 digits', () => {
    const iban = 'DE89 3704 0044 0532 0130 00';
    const validCard = '4111 1111 1111 1111';
    const ext = [{ domain: 'outside.test', external: true }];

    expect(evaluateProtection([baseRule], { text: `IBAN ${iban}`, recipients: ext, files: [] })).toEqual([]);
    expect(evaluateProtection([baseRule], { text: `Card ${validCard}`, recipients: ext, files: [] })).toEqual([baseRule]);
    expect(evaluateProtection([baseRule], { text: 'Card 4111 1111 1111 1112', recipients: ext, files: [] })).toEqual([]);
  });

  it('evaluates iban, phrase, attachment, label, externalOnly, and exceptDomains rules', () => {
    const rules: ProtectionRule[] = [
      { id: 'iban', message: 'IBAN detected', action: 'confirm', detector: 'iban', externalOnly: true, exceptDomains: ['partner.test'] },
      { id: 'phrase', message: 'Secret phrase', action: 'block', detector: 'phrase', phrase: 'Project Apollo', label: 'confidential', externalOnly: false, exceptDomains: [] },
      { id: 'zip', message: 'Large archive', action: 'inform', detector: 'attachment', extension: 'zip', minimumBytes: 1024, externalOnly: true, exceptDomains: [] },
    ];

    expect(evaluateProtection(rules, {
      text: 'DE89 3704 0044 0532 0130 00',
      recipients: [{ domain: 'partner.test', external: true }],
      files: [],
    })).toEqual([]);

    expect(evaluateProtection(rules, {
      text: 'DE89 3704 0044 0532 0130 00 and project apollo',
      label: 'public',
      recipients: [{ domain: 'internal.test', external: false }],
      files: [{ name: 'notes.zip', size: 2048 }],
    })).toEqual([]);

    expect(evaluateProtection(rules, {
      text: 'DE89 3704 0044 0532 0130 00 and project apollo',
      label: 'confidential',
      recipients: [{ domain: 'other.test', external: true }],
      files: [{ name: 'notes.zip', size: 2048 }],
    }).map((r) => r.id)).toEqual(['iban', 'phrase', 'zip']);
  });

  it('replaces dataProtection as a whole section when resolving scopes', () => {
    const resolved = resolvePolicy({
      ...EMPTY_POLICY,
      organisation: { dataProtection: { rules: [baseRule] } },
      scopes: [
        {
          id: 'ops',
          match: { domains: ['ops.test'], groups: [] },
          policy: { organisation: { dataProtection: { rules: [] } } },
        },
      ],
    }, { email: 'alice@ops.test', groups: [] });
    expect(dataProtectionRulesOf(resolved.organisation)).toEqual([]);
  });

  it('preserves requireEncryption on classification labels', () => {
    const policy = labelsPolicyOf({
      labels: {
        list: [
          { id: 'secret', name: 'Secret', requireEncryption: true },
          { id: 'normal', name: 'Normal', requireEncryption: false },
        ],
      },
    });
    expect(policy.list[0].requireEncryption).toBe(true);
    expect('requireEncryption' in policy.list[1]).toBe(false);
  });

  it('enforces block, confirm, and inform feedback with per-attempt acknowledgement', async () => {
    setEffectiveOrg({
      dataProtection: {
        rules: [
          { id: 'c', message: 'Confirm me', action: 'confirm', detector: 'phrase', phrase: 'draft', externalOnly: false, exceptDomains: [] },
          { id: 'i', message: 'FYI', action: 'inform', detector: 'phrase', phrase: 'draft', externalOnly: false, exceptDomains: [] },
        ],
      },
    });
    const block = vi.fn();
    const inform = vi.fn();
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const seen = new Set<string>();
    const msg = { senderEmail: 'alice@internal.test', recipients: ['bob@internal.test'], subject: 'Hi', text: 'draft', files: [] };

    expect(await checkProtection(msg, { block, inform, confirm }, seen)).toBe(false);
    expect(inform).not.toHaveBeenCalled();

    expect(await checkProtection(msg, { block, inform, confirm }, seen)).toBe(true);
    expect(inform).toHaveBeenCalledWith('FYI');

    expect(await checkProtection(msg, { block, inform, confirm }, seen)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(inform).toHaveBeenCalledTimes(1);
  });

  it('blocks queued outbox sends that violate requireEncryption or a DLP block rule', () => {
    const send: QueuedSend = {
      id: 'q1',
      createdAt: 1,
      status: 'queued',
      attempts: 0,
      maybeSent: false,
      payload: {
        fromEmail: 'alice@internal.test',
        identity: { id: 'id-1', name: 'Alice', email: 'alice@internal.test' } as any,
        sentMailboxId: 'sent',
        labelId: 'secret',
        outgoing: {
          from: [{ name: 'Alice', email: 'alice@internal.test' }],
          to: [{ name: 'Bob', email: 'bob@outside.test' }],
          subject: 'Invoice',
          textBody: 'Here is card 4111 1111 1111 1111',
          attachments: [],
        },
      },
    };

    setEffectiveOrg({
      labels: { list: [{ id: 'secret', name: 'Secret', requireEncryption: true }] },
    });
    expect(checkOutboxPolicy(send, t)).toContain('requires encryption');

    setEffectiveOrg({
      labels: { list: [{ id: 'secret', name: 'Secret' }] },
      dataProtection: { rules: [baseRule] },
    });
    expect(checkOutboxPolicy(send, t)).toBe(baseRule.message);

    setEffectiveOrg({
      labels: { list: [{ id: 'secret', name: 'Secret' }] },
      dataProtection: { rules: [{ ...baseRule, action: 'confirm' }] },
    });
    expect(checkOutboxPolicy(send, t)).toBeNull();
  });
});
