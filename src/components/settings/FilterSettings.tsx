import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, Pressable, ActivityIndicator, Alert } from 'react-native';
import {
  Plus, Code, AlertTriangle, RotateCcw, Lock,
  Palmtree, ChevronRight,
  Trash2, FilterCog,
  ArrowUp, ArrowDown,
} from '../icons';
import { SettingsSection, ToggleSwitch } from './settings-section';
import Button from '../Button';
import { spacing, radius, typography, type ThemePalette } from '../../theme/tokens';
import { useColors } from '../../theme/colors';
import { useSettingsStore } from '../../stores/settings-store';
import { useFilterStore } from '../../stores/filter-store';
import { useAccountStore } from '../../stores/account-store';
import { useVacationStore } from '../../stores/vacation-store';
import { useEmailStore } from '../../stores/email-store';
import { useManagedAccountStore } from '../../stores/managed-account-store';
import { getMailboxes } from '../../api/email';
import type { Mailbox } from '../../api/types';
import { ownMailboxes } from '../../lib/mailbox-tree';
import { useLocaleStore } from '../../stores/locale-store';
import { RuleEditorSheet } from '../filters/RuleEditorSheet';
import { SieveEditorSheet } from '../filters/SieveEditorSheet';
import type { FilterRule } from '../../lib/sieve/types';
import { formatConditionValue, summarizeRule } from '../../lib/sieve/condition-value';
import { periodStatus, supportsPeriods } from '../../lib/sieve/period';
import { supportsRegex } from '../../lib/sieve/regex';
import { previewRule } from '../../lib/sieve/rule-preview';
import { applyRuleToScope, type ApplyScope } from '../../lib/sieve/rule-scope';
import { ownMailTarget } from '../../api/email-fields';
import { servedLoginOf } from '../../lib/draft-login';
import { stayInLogin } from '../../lib/login-guard';
import { jmapClient } from '../../api/jmap-client';
import { localizeMailboxName } from '../../lib/mailbox-label';
import { toast } from '../../stores/toast-store';
import { forwardsOfEditedRule, rulesForwardLimit } from '../../lib/sieve/forward-limit';
import { deleteFilterRuleWithUndo } from '../../lib/settings-undo';
import Badge from '../Badge';

type Translate = (key: string, fallback?: string) => string;

function isReadonlyRule(r: FilterRule): boolean {
  return r.origin === 'external' || r.origin === 'opaque';
}

/** Whether a rule with a period is waiting for it, in it, or past it. */
function PeriodBadge({ rule, t }: { rule: FilterRule; t: Translate }) {
  const status = periodStatus(rule);
  if (!status) return null;
  const label = status === 'scheduled'
    ? t('settings.filters.period_status_scheduled', 'scheduled')
    : status === 'active'
      ? t('settings.filters.period_status_active', 'active')
      : t('settings.filters.period_status_expired', 'expired');
  return <Badge>{label}</Badge>;
}

// Expanded "IF ... / THEN ..." view (webmail VisualRuleSummary, 1.4.6): every
// condition and action as a chip, with the match-type hint after the IF row.
function VisualRuleSummary({ rule, t, c }: { rule: FilterRule; t: Translate; c: ThemePalette }) {
  const styles = useMemo(() => makeSummaryStyles(c), [c]);
  const joiner = rule.matchType === 'all' ? t('settings.filters.and', 'and') : t('settings.filters.or', 'or');
  const matchLabel = rule.matchType === 'all'
    ? t('settings.filters.match_all_conditions', 'all match')
    : t('settings.filters.match_any_condition', 'any matches');
  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        <Text style={[styles.keyword, { color: c.primary }]}>{t('settings.filters.if', 'If')}</Text>
        {rule.conditions.map((cond, i) => {
          const field = t(`settings.filters.condition_fields.${cond.field}`, cond.field);
          const comparator = t(`settings.filters.comparators.${cond.comparator}`, cond.comparator);
          const value = formatConditionValue(cond, t);
          return (
            <React.Fragment key={i}>
              {i > 0 && <Text style={styles.joiner}>{joiner}</Text>}
              <View style={styles.chip}>
                <Text style={styles.chipText}>
                  <Text style={[styles.chipKey, { color: c.primary }]}>{field}</Text>
                  <Text style={styles.chipMuted}>{` ${comparator}`}</Text>
                  {value ? <Text style={styles.chipValue}>{` ${value}`}</Text> : null}
                </Text>
              </View>
            </React.Fragment>
          );
        })}
        <Text style={styles.joiner}>({matchLabel})</Text>
      </View>
      <View style={styles.row}>
        <Text style={[styles.keyword, { color: c.success }]}>{t('settings.filters.then', 'Then')}</Text>
        {rule.actions.map((a, i) => {
          const action = t(`settings.filters.action_types.${a.type}`, a.type);
          return (
            <React.Fragment key={i}>
              {i > 0 && <ChevronRight size={12} color={c.mutedForeground} />}
              <View style={styles.chip}>
                <Text style={styles.chipText}>
                  <Text style={[styles.chipKey, { color: c.success }]}>{action}</Text>
                  {a.value ? <Text style={styles.chipMuted}>{` "${a.value}"`}</Text> : null}
                </Text>
              </View>
            </React.Fragment>
          );
        })}
      </View>
    </View>
  );
}

function makeSummaryStyles(c: ThemePalette) {
  return StyleSheet.create({
    wrap: { gap: 4, marginTop: 6 },
    row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 },
    keyword: { fontSize: 10, fontWeight: '600', letterSpacing: 0.8, textTransform: 'uppercase' },
    joiner: { fontSize: 10, fontStyle: 'italic', color: c.mutedForeground },
    chip: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.xs, backgroundColor: c.muted },
    chipText: { ...typography.caption, color: c.text },
    chipKey: { fontWeight: '500' },
    chipMuted: { color: c.mutedForeground },
    chipValue: { color: c.text },
  });
}

interface FilterSettingsProps {
  /** Opens the Vacation Responder tab; makes the "active" banner actionable. */
  onOpenVacation?: () => void;
}

export function FilterSettings({ onOpenVacation }: FilterSettingsProps = {}) {
  const c = useColors();
  const styles = useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);

  const hydrated = useSettingsStore((s) => s.hydrated);
  const hydrate = useSettingsStore((s) => s.hydrate);
  const expandedView = useSettingsStore((s) => s.filtersExpandedView);
  const updateSetting = useSettingsStore((s) => s.updateSetting);

  // Scoped to a shared/group account when Settings is managing one.
  const managedAccountId = useManagedAccountStore((s) => s.managedAccountId);

  // Rules run in the account whose filters they are, so only that account's
  // folders are valid "file into" targets: the user's own, or the managed
  // account's. Those are fetched here and presented as own folders, since the
  // rule editor's folder tree leaves shared folders out (webmail does the same).
  const allMailboxes = useEmailStore((s) => s.mailboxes);
  const [scopedMailboxes, setScopedMailboxes] = useState<Mailbox[]>([]);
  useEffect(() => {
    if (!managedAccountId) {
      setScopedMailboxes([]);
      return;
    }
    let cancelled = false;
    getMailboxes(managedAccountId)
      .then((list) => {
        if (!cancelled) setScopedMailboxes(list.map((m) => ({ ...m, isShared: false })));
      })
      .catch(() => {
        if (!cancelled) setScopedMailboxes([]);
      });
    return () => { cancelled = true; };
  }, [managedAccountId]);
  const mailboxes = useMemo(
    () => (managedAccountId ? scopedMailboxes : ownMailboxes(allMailboxes)),
    [managedAccountId, scopedMailboxes, allMailboxes],
  );
  // The responder the vacation store holds must be the user's own: the
  // "active" banner is only about the own account's auto-reply.
  const vacationEnabled = useVacationStore((s) => s.accountId === null && s.isEnabled);

  const {
    rules, isLoading, isSaving, error, isSupported, isOpaque, rawScript, vacationSettings, includeVacation,
    serverRules, pluginSections, vacationForward, sieveCapabilities,
    selectAccount, saveFilters, addRule, updateRule, removePluginSection, reorderRules, toggleRule,
    setOpaqueScript, resetToVisualBuilder, validateScript,
  } = useFilterStore();
  const periodsSupported = useFilterStore((s) => supportsPeriods(s.sieveCapabilities?.sieveExtensions));
  const regexSupported = useFilterStore((s) => supportsRegex(s.sieveCapabilities?.sieveExtensions));

  const [editingRule, setEditingRule] = useState<FilterRule | undefined>();
  const [showRuleModal, setShowRuleModal] = useState(false);
  const [showSieveEditor, setShowSieveEditor] = useState(false);
  const [showResetConfirm, setShowResetConfirm] = useState(false);

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  // Always name the account (null = own) so leaving a shared account never
  // keeps showing, or saving into, its script.
  useEffect(() => {
    void selectAccount(managedAccountId);
  }, [managedAccountId, selectAccount]);

  const showVacationBanner =
    !managedAccountId && ((vacationEnabled || vacationSettings?.isEnabled || includeVacation) ?? false);

  // Editable (Bulwark-managed) rules, in order, for reorder math.
  const editableIds = useMemo(
    () => rules.filter((r) => !isReadonlyRule(r)).map((r) => r.id),
    [rules],
  );

  const persist = useCallback(async (rollback: () => void): Promise<boolean> => {
    const account = useFilterStore.getState().selectedAccountId;
    try {
      await saveFilters();
      return true;
    } catch {
      // Another account's filters may show by now.
      if (useFilterStore.getState().selectedAccountId === account) rollback();
      Alert.alert(t('settings.filters.save_failed', 'Failed to save filters'));
      return false;
    }
  }, [saveFilters, t]);

  const inboxOffer = useMemo(() => {
    if (managedAccountId) return null;
    const inbox = allMailboxes.find((m) => m.role === 'inbox' && !m.isShared);
    if (!inbox) return null;
    return { inbox, target: ownMailTarget(jmapClient, ownMailboxes(allMailboxes)), folder: localizeMailboxName(inbox.role, inbox.name, t) };
  }, [managedAccountId, allMailboxes, t]);
  const forwardsAroundEdited = useMemo(
    () => forwardsOfEditedRule(rules, vacationForward, editingRule?.id),
    [rules, vacationForward, editingRule?.id],
  );

  const handleToggle = useCallback((ruleId: string) => {
    toggleRule(ruleId);
    void persist(() => toggleRule(ruleId));
  }, [toggleRule, persist]);

  // A rule can be put back as it was, so it goes at once with an Undo
  // (webmail R3).
  const handleDelete = useCallback((rule: FilterRule) => {
    void deleteFilterRuleWithUndo(rule.id, t);
  }, [t]);

  // A message can collect only so many forwards on this server; the rules
  // run behind the out of office forwarding (#1155, #1208).
  const forwardLimit = useMemo(
    () => rulesForwardLimit(rules, vacationForward, sieveCapabilities?.maxNumberRedirects),
    [rules, vacationForward, sieveCapabilities],
  );

  const handleSaveRule = useCallback((rule: FilterRule, options?: { applyTo: ApplyScope }) => {
    // Existing mail is only sorted in the login the rule was saved in.
    const stay = stayInLogin(jmapClient, servedLoginOf(jmapClient) ?? useAccountStore.getState().activeAccountId);
    const previous = editingRule && useFilterStore.getState().rules.find((r) => r.id === rule.id);
    if (editingRule) updateRule(rule.id, rule);
    else addRule(rule);
    setShowRuleModal(false);
    setEditingRule(undefined);
    // Only this rule goes back: the others may have changed since.
    void persist(() => useFilterStore.setState((s) => ({
      rules: previous
        ? s.rules.map((r) => (r.id === rule.id ? previous : r))
        : s.rules.filter((r) => r.id !== rule.id),
    }))).then(async (saved) => {
      const scope = options?.applyTo ?? 'new';
      if (!saved || scope === 'new' || !inboxOffer) return;
      const progress = toast.info(t('settings.filters.editor.applying', undefined, { name: rule.name }));
      try {
        const count = await applyRuleToScope(inboxOffer.target, rule, scope, inboxOffer.inbox.id, stay);
        toast.dismiss(progress);
        toast.success(t('notifications.rule_applied', '{count, plural, =0 {No messages needed changes} one {Rule applied to # message} other {Rule applied to # messages}}', { count }), rule.name);
        void useEmailStore.getState().refreshEmails();
      } catch (err) {
        toast.dismiss(progress);
        toast.error(t('notifications.rule_apply_failed', 'Could not apply the rule to existing messages'), err instanceof Error ? err.message : undefined);
      }
    });
  }, [editingRule, updateRule, addRule, persist, inboxOffer, t]);

  const handleSaveSieve = useCallback(async (content: string) => {
    const previous = useFilterStore.getState();
    setOpaqueScript(content);
    const saved = await persist(() => useFilterStore.setState({
      isOpaque: previous.isOpaque,
      rules: previous.rules,
      rawScript: previous.rawScript,
    }));
    // The editor stays open with what was typed when the save fails.
    if (saved) setShowSieveEditor(false);
  }, [setOpaqueScript, persist]);

  const handleResetToVisual = useCallback(() => {
    if (!showResetConfirm) {
      setShowResetConfirm(true);
      return;
    }
    const previous = useFilterStore.getState();
    resetToVisualBuilder();
    setShowResetConfirm(false);
    void persist(() => useFilterStore.setState({
      isOpaque: previous.isOpaque,
      rules: previous.rules,
      rawScript: previous.rawScript,
      externalRequires: previous.externalRequires,
    }));
  }, [showResetConfirm, resetToVisualBuilder, persist]);

  const moveRule = useCallback((ruleId: string, dir: -1 | 1) => {
    const idx = editableIds.indexOf(ruleId);
    const target = idx + dir;
    if (idx === -1 || target < 0 || target >= editableIds.length) return;
    const previousOrder = [...editableIds];
    const next = [...editableIds];
    [next[idx], next[target]] = [next[target], next[idx]];
    reorderRules(next);
    void persist(() => reorderRules(previousOrder));
  }, [editableIds, reorderRules, persist]);

  const handleValidate = useCallback(
    (content: string) => validateScript(content),
    [validateScript],
  );

  // ── Status screens ──────────────────────────────────────
  if (!isSupported && !isLoading) {
    return (
      <SettingsSection title={t('settings.filters.title', 'Email Filters')} description={t('settings.filters.description', 'Create rules to automatically sort, label, and manage incoming emails')}>
        <Text style={styles.statusText}>{t('settings.filters.not_supported', 'Your mail server does not support email filters.')}</Text>
      </SettingsSection>
    );
  }

  if (isLoading) {
    return (
      <SettingsSection title={t('settings.filters.title', 'Email Filters')} description={t('settings.filters.description', 'Create rules to automatically sort, label, and manage incoming emails')}>
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={c.mutedForeground} />
          <Text style={styles.statusText}>{t('settings.filters.loading', 'Loading filters...')}</Text>
        </View>
      </SettingsSection>
    );
  }

  if (error) {
    return (
      <SettingsSection title={t('settings.filters.title', 'Email Filters')} description={t('settings.filters.description', 'Create rules to automatically sort, label, and manage incoming emails')}>
        <Text style={[styles.statusText, { color: c.error }]}>{t('settings.filters.fetch_error', 'Failed to load filters')}</Text>
      </SettingsSection>
    );
  }

  return (
    <View style={{ gap: spacing.xl }}>
      <SettingsSection title={t('settings.filters.title', 'Email Filters')} description={t('settings.filters.description', 'Create rules to automatically sort, label, and manage incoming emails')}>
        {isOpaque && (
          <View style={styles.opaqueBanner}>
            <AlertTriangle size={16} color={c.warning} />
            <View style={{ flex: 1 }}>
              <Text style={styles.opaqueText}>
                {t('settings.filters.opaque_warning', 'This script was edited outside the visual builder. Only raw Sieve editing is available.')}
              </Text>
              <View style={styles.opaqueActions}>
                <Pressable onPress={() => setShowSieveEditor(true)}>
                  <Text style={styles.linkPrimary}>{t('settings.filters.open_sieve_editor', 'Open raw Sieve editor')}</Text>
                </Pressable>
                {showResetConfirm ? (
                  <View style={styles.resetConfirmRow}>
                    <Pressable onPress={handleResetToVisual}>
                      <Text style={styles.linkDanger}>{t('settings.filters.confirm_reset', 'Reset')}</Text>
                    </Pressable>
                    <Pressable onPress={() => setShowResetConfirm(false)}>
                      <Text style={styles.linkMuted}>{t('settings.filters.cancel', 'Cancel')}</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable onPress={handleResetToVisual} style={styles.resetLink}>
                    <RotateCcw size={12} color={c.error} />
                    <Text style={styles.linkDanger}>{t('settings.filters.reset_to_visual', 'Reset to visual builder')}</Text>
                  </Pressable>
                )}
              </View>
            </View>
          </View>
        )}

        {!isOpaque && showVacationBanner && (
          <Pressable
            onPress={onOpenVacation}
            disabled={!onOpenVacation}
            accessibilityRole={onOpenVacation ? 'button' : undefined}
            style={({ pressed }) => [styles.vacationBanner, pressed && onOpenVacation && { opacity: 0.8 }]}
          >
            <View style={styles.vacationIcon}>
              <Palmtree size={16} color={c.success} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.vacationTitle}>{t('settings.filters.vacation_active', 'Out of office is on')}</Text>
              <Text style={styles.vacationDesc}>{t('settings.filters.vacation_active_description', 'Auto-reply is enabled for incoming messages')}</Text>
            </View>
            {onOpenVacation && (
              <View style={styles.vacationConfigure}>
                <Text style={styles.vacationConfigureText}>{t('settings.filters.vacation_configure', 'Configure')}</Text>
                <ChevronRight size={14} color={c.success} />
              </View>
            )}
          </Pressable>
        )}

        {!isOpaque && !!serverRules.trim() && (
          <View style={styles.ruleRow}>
            <Lock size={16} color={c.mutedForeground} style={{ marginTop: 2 }} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <View style={styles.ruleNameRow}>
                <Text style={styles.ruleName} numberOfLines={1}>
                  {t('settings.filters.server_rules', 'Server rules')}
                </Text>
                <Badge>{t('settings.filters.origin_external', 'External')}</Badge>
              </View>
            </View>
          </View>
        )}

        {!isOpaque && rules.length === 0 && !showVacationBanner && !serverRules.trim() && (
          <View style={styles.emptyState}>
            <FilterCog size={40} color={c.mutedForeground} style={{ opacity: 0.4 }} />
            <Text style={styles.emptyText}>{t('settings.filters.no_rules', 'No filter rules')}</Text>
          </View>
        )}

        {!isOpaque && forwardLimit.ignored && (
          <Text style={styles.forwardWarning}>
            {t('settings.filters.forward_unavailable', 'This server does not allow forwarding. Forward actions in filter rules have no effect.')}
          </Text>
        )}

        {!isOpaque && forwardLimit.tooMany && (
          <Text style={styles.forwardWarning}>
            {t('settings.filters.forward_limit', 'Forward limit per message on this server: {count}. Extra forwards are skipped.', { count: sieveCapabilities?.maxNumberRedirects ?? 0 })}
          </Text>
        )}

        {!isOpaque && rules.length > 0 && (
          <View style={{ gap: spacing.sm }}>
            {rules.map((rule) => {
              const readonly = isReadonlyRule(rule);
              const editIdx = editableIds.indexOf(rule.id);

              if (readonly) {
                // The parser names known tools (product names) and falls back
                // to "External", which is shown in the app language.
                const label = rule.originLabel && rule.originLabel !== 'External'
                  ? rule.originLabel
                  : t('settings.filters.origin_external', 'External');
                const hasStructured = rule.origin === 'external' && rule.conditions.length > 0 && rule.actions.length > 0;
                return (
                  <View key={rule.id} style={styles.ruleRow}>
                    <Lock size={16} color={c.mutedForeground} style={{ marginTop: 2 }} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <View style={styles.ruleNameRow}>
                        <Text style={styles.ruleName} numberOfLines={1}>{rule.name}</Text>
                        <Badge>{label}</Badge>
                      </View>
                      {hasStructured ? (
                        expandedView ? (
                          <VisualRuleSummary rule={rule} t={t} c={c} />
                        ) : (
                          <Text style={styles.ruleSummary} numberOfLines={2}>
                            {summarizeRule(rule, t)}
                          </Text>
                        )
                      ) : rule.rawBlock ? (
                        <Text style={styles.rawBlock} numberOfLines={expandedView ? undefined : 4}>
                          {rule.rawBlock.trim()}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                );
              }

              return (
                <View key={rule.id} style={[styles.ruleRow, !rule.enabled && styles.ruleDisabled]}>
                  <View style={{ paddingTop: 2 }}>
                    <ToggleSwitch checked={rule.enabled} onChange={() => handleToggle(rule.id)} accessibilityLabel={rule.name} />
                  </View>

                  <Pressable
                    style={{ flex: 1, minWidth: 0 }}
                    onPress={() => { setEditingRule(rule); setShowRuleModal(true); }}
                  >
                    <View style={styles.ruleNameRow}>
                      <Text style={styles.ruleName} numberOfLines={1}>{rule.name}</Text>
                      <PeriodBadge rule={rule} t={t} />
                    </View>
                    {expandedView ? (
                      <VisualRuleSummary rule={rule} t={t} c={c} />
                    ) : (
                      <Text style={styles.ruleSummary} numberOfLines={2}>
                        {summarizeRule(rule, t)}
                      </Text>
                    )}
                  </Pressable>

                  <View style={styles.reorderCol}>
                    <Pressable
                      onPress={() => moveRule(rule.id, -1)}
                      disabled={editIdx <= 0}
                      hitSlop={6}
                      style={[styles.reorderBtn, editIdx <= 0 && styles.reorderBtnDisabled]}
                      accessibilityRole="button"
                      accessibilityLabel={t('settings.appearance.message_list_order.move_up', 'Move up')}
                    >
                      <ArrowUp size={16} color={c.mutedForeground} />
                    </Pressable>
                    <Pressable
                      onPress={() => moveRule(rule.id, 1)}
                      disabled={editIdx === editableIds.length - 1}
                      hitSlop={6}
                      style={[styles.reorderBtn, editIdx === editableIds.length - 1 && styles.reorderBtnDisabled]}
                      accessibilityRole="button"
                      accessibilityLabel={t('settings.appearance.message_list_order.move_down', 'Move down')}
                    >
                      <ArrowDown size={16} color={c.mutedForeground} />
                    </Pressable>
                  </View>

                  <Pressable
                    onPress={() => handleDelete(rule)}
                    hitSlop={6}
                    style={styles.deleteBtn}
                    accessibilityRole="button"
                    accessibilityLabel={t('settings.filters.delete_rule', 'Delete Rule')}
                  >
                    <Trash2 size={16} color={c.mutedForeground} />
                  </Pressable>
                </View>
              );
            })}
          </View>
        )}
      </SettingsSection>

      {!isOpaque && pluginSections.length > 0 && (
        <SettingsSection title={t('settings.filters.plugin_sections_title', 'Orphaned plugin rules')}>
          <View style={{ gap: spacing.sm }}>
            {pluginSections.map((section) => (
              <View key={section.id} style={styles.ruleRow}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.ruleName} numberOfLines={1}>
                    {t('settings.filters.plugin_section_label', 'Rules from {id}', { id: section.id })}
                  </Text>
                  <Text style={styles.rawBlock} numberOfLines={6}>{section.text}</Text>
                </View>
                <Pressable
                  onPress={() => {
                    const prev = useFilterStore.getState().pluginSections;
                    removePluginSection(section.id);
                    void persist(() => useFilterStore.setState({ pluginSections: prev }));
                  }}
                  hitSlop={6}
                  style={styles.deleteBtn}
                  accessibilityRole="button"
                  accessibilityLabel={t('common.remove', 'Remove')}
                >
                  <Trash2 size={16} color={c.mutedForeground} />
                </Pressable>
              </View>
            ))}
          </View>
        </SettingsSection>
      )}

      <View style={styles.footer}>
        <View style={styles.footerBtns}>
          {!isOpaque && (
            <Button
              variant="outline"
              size="sm"
              icon={<Plus size={14} color={c.text} />}
              onPress={() => { setEditingRule(undefined); setShowRuleModal(true); }}
            >
              {t('settings.filters.add_rule', 'Add Rule')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            icon={<Code size={14} color={c.text} />}
            onPress={() => setShowSieveEditor(true)}
          >
            {t('settings.filters.raw_editor', 'Raw Sieve Editor')}
          </Button>
        </View>

        <View style={styles.footerRight}>
          {isSaving && <ActivityIndicator size="small" color={c.mutedForeground} />}
          {!isOpaque && rules.length > 0 && (
            <View style={styles.expandedToggle}>
              <Text style={styles.expandedLabel}>{t('settings.filters.expanded_view', 'Expanded view')}</Text>
              <ToggleSwitch
                checked={expandedView}
                onChange={(v) => updateSetting('filtersExpandedView', v)}
                accessibilityLabel={t('settings.filters.expanded_view', 'Expanded view')}
              />
            </View>
          )}
        </View>
      </View>

      <RuleEditorSheet
        visible={showRuleModal}
        rule={editingRule}
        mailboxes={mailboxes}
        maxRedirects={sieveCapabilities?.maxNumberRedirects}
        forwardsBefore={forwardsAroundEdited.before}
        forwardsAfter={forwardsAroundEdited.after}
        periodsSupported={periodsSupported}
        regexSupported={regexSupported}
        previewMatches={inboxOffer
          ? (rule, options) => previewRule(inboxOffer.target, rule, { ...options, folderId: inboxOffer.inbox.id })
          : undefined}
        offerApplyToExisting={!!inboxOffer}
        applyExistingFolder={inboxOffer?.folder}
        onSave={handleSaveRule}
        onDelete={editingRule ? () => {
          const rule = editingRule;
          setShowRuleModal(false);
          setEditingRule(undefined);
          handleDelete(rule);
        } : undefined}
        onClose={() => { setShowRuleModal(false); setEditingRule(undefined); }}
      />

      <SieveEditorSheet
        visible={showSieveEditor}
        content={rawScript}
        onSave={handleSaveSieve}
        onClose={() => setShowSieveEditor(false)}
        onValidate={handleValidate}
      />
    </View>
  );
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    statusText: { ...typography.body, color: c.mutedForeground, paddingVertical: spacing.md },
    loadingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.md },

    opaqueBanner: {
      flexDirection: 'row',
      gap: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.sm,
      borderWidth: 1,
      // Theme warning tokens: the fixed dark-amber values left light-yellow
      // text on a near-white fill in the light theme.
      borderColor: c.warning,
      backgroundColor: c.warningBg,
      alignItems: 'flex-start',
    },
    opaqueText: { ...typography.caption, color: c.text },
    opaqueActions: { flexDirection: 'row', gap: spacing.lg, marginTop: spacing.sm, flexWrap: 'wrap', alignItems: 'center' },
    resetConfirmRow: { flexDirection: 'row', gap: spacing.md, alignItems: 'center' },
    resetLink: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    linkPrimary: { ...typography.caption, color: c.primary, fontWeight: '500' },
    linkDanger: { ...typography.caption, color: c.error, fontWeight: '500' },
    linkMuted: { ...typography.caption, color: c.mutedForeground },

    vacationBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      padding: spacing.md,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.success,
      backgroundColor: c.successBg,
    },
    vacationIcon: {
      width: 32, height: 32, borderRadius: radius.full,
      alignItems: 'center', justifyContent: 'center',
      backgroundColor: 'rgba(34,197,94,0.15)',
    },
    vacationTitle: { ...typography.bodyMedium, color: c.success },
    vacationDesc: { ...typography.caption, color: c.mutedForeground, marginTop: 2 },
    vacationConfigure: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    vacationConfigureText: { ...typography.caption, color: c.success, fontWeight: '500' },

    emptyState: { alignItems: 'center', paddingVertical: spacing.xxl, gap: spacing.md },
    emptyText: { ...typography.body, color: c.mutedForeground },
    forwardWarning: { ...typography.caption, color: c.warning },

    ruleRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.md,
      padding: spacing.md,
      borderRadius: radius.md,
      borderWidth: 1,
      borderColor: c.border,
    },
    ruleDisabled: { opacity: 0.6 },
    ruleNameRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flexWrap: 'wrap' },
    ruleName: { ...typography.bodyMedium, color: c.text, flexShrink: 1 },
    ruleSummary: { ...typography.caption, color: c.mutedForeground, marginTop: 2 },
    rawBlock: {
      ...typography.caption,
      color: c.mutedForeground,
      fontFamily: 'monospace',
      marginTop: spacing.sm,
      padding: spacing.sm,
      backgroundColor: c.muted,
      borderRadius: radius.xs,
    },

    reorderCol: { alignItems: 'center' },
    reorderBtn: { padding: 2 },
    reorderBtnDisabled: { opacity: 0.25 },
    deleteBtn: {
      width: 28, height: 28,
      alignItems: 'center', justifyContent: 'center',
      borderRadius: radius.sm,
    },

    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.md,
      flexWrap: 'wrap',
    },
    footerBtns: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
    footerRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
    expandedToggle: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    expandedLabel: { ...typography.caption, color: c.mutedForeground },
  });
}
