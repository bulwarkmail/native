import React from 'react';
import { Alert, BackHandler } from 'react-native';
import { useAuthStore } from '../stores/auth-store';
import { useAccountStore } from '../stores/account-store';
import { useLocaleStore, type TranslateFn } from '../stores/locale-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { QrScanModal } from '../components/QrScanModal';
import { toUnicodeDomain } from '../lib/idn';
import { PasteSignInLinkModal } from '../components/PasteSignInLinkModal';
import {
  insecurePairingLinkError,
  parseQrLoginPayload,
  signInLinkHost,
  type QrLoginPayload,
} from '../lib/oauth';
import { usePendingSignInLinkStore } from '../navigation/pending-sign-in-link';
import {
  discoverServerForEmail,
  emailDomain,
  isEmailAddress,
  normalizeServerUrl,
  unsupportedProvider,
} from '../lib/server-discovery';
import { describeLoginError, type LoginErrorCopy } from '../lib/login-errors';
import { describeHandoffRedeemError } from './login/handoff-errors';
import {
  clearClientCert,
  clientCertAliasFor,
  clientCertLabel,
  getClientCert,
  isClientCertSupported,
  pickClientCert,
  type ClientCert,
} from '../lib/client-cert';
import { mayReplaceClientCert } from '../lib/replace-client-cert';
import LoginShell from './login/LoginShell';
import ChooseStep from './login/ChooseStep';
import EmailStep from './login/EmailStep';
import ServerStep from './login/ServerStep';
import ConfirmStep from './login/ConfirmStep';
import PasswordStep from './login/PasswordStep';
import SigningInStep, { type SigningInPhase } from './login/SigningInStep';
import { loginBackAction } from './login/login-back';
import { reauthStart, type LoginStepName } from './login/reauth-start';
import { isSignInCancelled } from '../lib/sign-in-abort';
import { distinctServerUrls } from '../lib/account-labels';

interface LoginScreenProps {
  onLogin?: () => void;
  isAddMode?: boolean;
  onCancel?: () => void;
}

type StepName = LoginStepName;

const RECENT_EMAILS_KEY = 'login:recentEmails:v1';

// The question asked before running a sign-in link from outside the app:
// which webmail it talks to, and whether it adds an account (and switches to
// it) or signs in.
function signInLinkConfirmation(
  payload: QrLoginPayload,
  isAddMode: boolean,
  t: TranslateFn,
): { title: string; message: string } {
  const host = signInLinkHost(payload.webmailUrl);
  if (payload.kind === 'connect') {
    return {
      title: t('login.mobile.link_confirm_connect_title', 'Open the sign-in page of {host}?', { host }),
      message: isAddMode
        ? t('login.mobile.link_confirm_connect_add', 'A link asks to add an account by signing in on this page. Only continue if you use {host} for your mail.', { host })
        : t('login.mobile.link_confirm_connect', 'A link asks to sign in on this page. Only continue if you use {host} for your mail.', { host }),
    };
  }
  return {
    title: t('login.mobile.link_confirm_title', 'Sign in with a link?'),
    message: isAddMode
      ? t('login.mobile.link_confirm_pair_add', 'This link adds an account from {host} and switches the app to it. Only continue if you just showed a sign-in code on your computer.', { host })
      : t('login.mobile.link_confirm_pair', 'This link signs in to an account from {host}. Only continue if you just showed a sign-in code on your computer.', { host }),
  };
}

/** What a second factor is asked for: an address at a server. */
function totpAccount(server: string, address: string): string {
  return `${address.trim()} ${server}`;
}

/**
 * Sign-in, one question per screen, cheapest question first.
 *
 * The routes that need no server address — a paired QR code, or an email we
 * can discover a server from — come first; the manual server + password form
 * is the fallback rather than the greeting. Every step drives one of the
 * existing auth-store actions, so the credential handling below is unchanged
 * from the single-form version this replaced.
 */
export default function LoginScreen({ onLogin, isAddMode = false, onCancel }: LoginScreenProps) {
  const login = useAuthStore((state) => state.login);
  const loginWithToken = useAuthStore((state) => state.loginWithToken);
  const loginViaWebmail = useAuthStore((state) => state.loginViaWebmail);
  const loginViaPairing = useAuthStore((state) => state.loginViaPairing);
  const clearError = useAuthStore((state) => state.clearError);
  const storeError = useAuthStore((state) => state.error);

  const t = useLocaleStore((state) => state.t);
  const accounts = useAccountStore((state) => state.accounts);
  const activeAccountId = useAccountStore((state) => state.activeAccountId);

  // Signing in to an account again (its stored sign-in was refused) starts
  // on its form, filled in. Read once: the store clears it on success.
  const [reauth] = React.useState(() => useAuthStore.getState().reauth);
  const start = React.useMemo(() => reauthStart(reauth), [reauth]);
  // Closed without signing in: the request is answered (the account row
  // still offers it again).
  React.useEffect(() => () => {
    if (reauth && useAuthStore.getState().reauth === reauth) useAuthStore.getState().clearReauth();
  }, [reauth]);
  const [step, setStep] = React.useState<StepName>(start.step);
  const [history, setHistory] = React.useState<StepName[]>([]);
  const [email, setEmail] = React.useState(start.email);
  // An OAuth client id the user entered for the browser sign-in (#195).
  const [clientId, setClientId] = React.useState('');
  const [serverInput, setServerInput] = React.useState(start.serverUrl);
  const [serverUrl, setServerUrl] = React.useState(start.serverUrl);
  // A server that DNS named outside the email domain. The warning belongs to
  // the server: editing the address afterwards must not hide it.
  const [warning, setWarning] = React.useState<{ email: string; url: string } | null>(null);
  const warningDomain = warning?.url === serverUrl ? emailDomain(warning.email) : null;

  // The browser sign-in opens at the webmail an OAuth account signed in
  // through, not at its JMAP host, until another server is picked.
  const handoffUrl = !warningDomain && start.webmailUrl && serverUrl === start.serverUrl ? start.webmailUrl : serverUrl;
  // Drives the confirm step's heading: we only claim to have "found" a server
  // when discovery actually found one.
  const [serverDiscovered, setServerDiscovered] = React.useState(false);
  const [password, setPassword] = React.useState('');
  // Second factor. Shown only after the server asked for it (402), so the
  // common no-2FA sign-in stays a two-field form, and only for the account it
  // was asked for: another address or server may not have one.
  const [totp, setTotp] = React.useState('');
  const [totpAskedFor, setTotpAskedFor] = React.useState<string | null>(null);
  const totpRequired = totpAskedFor === totpAccount(serverUrl, email);
  const askForTotp = React.useCallback((server: string, address: string) => {
    setTotp('');
    setTotpAskedFor(totpAccount(server, address));
  }, []);
  // Access-token (Bearer) sign-in in place of username and password, for
  // providers that hand out API tokens (Fastmail accepts nothing else).
  const [tokenMode, setTokenMode] = React.useState(start.tokenMode);
  const [accessToken, setAccessToken] = React.useState('');
  const [failedDomain, setFailedDomain] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<LoginErrorCopy | null>(() => (reauth ? {
    title: t('login.mobile.reauth_title', 'Sign in again'),
    detail: t(
      'login.mobile.reauth_detail',
      'The server no longer accepts the saved sign-in for {account}. Sign in again to keep using this account.',
      { account: reauth.username },
    ),
  } : null));
  const [searching, setSearching] = React.useState(false);
  const [busy, setBusy] = React.useState<SigningInPhase | null>(null);
  const [scannerVisible, setScannerVisible] = React.useState(false);
  const [pasteVisible, setPasteVisible] = React.useState(false);
  // The webmail a sign-in code is being redeemed at, for the waiting screen
  // (in add mode the server fields still name the signed-in account's host).
  const [pairingWebmailUrl, setPairingWebmailUrl] = React.useState<string | null>(null);

  // One controller per sign-in or server search (U-133). Cancel and Back
  // abort it; a flow whose controller is no longer the current one drops
  // whatever its awaits bring back, so a late answer neither signs in nor
  // shows an error over the form the user went back to.
  const attemptRef = React.useRef<AbortController | null>(null);
  const beginAttempt = React.useCallback((): AbortController => {
    attemptRef.current?.abort();
    const controller = new AbortController();
    attemptRef.current = controller;
    return controller;
  }, []);
  const isLive = (attempt: AbortController) => attemptRef.current === attempt && !attempt.signal.aborted;
  const endAttempt = React.useCallback((attempt: AbortController): boolean => {
    if (attemptRef.current !== attempt) return false;
    attemptRef.current = null;
    return true;
  }, []);
  const cancelSignIn = React.useCallback(() => {
    attemptRef.current?.abort();
    attemptRef.current = null;
    setBusy(null);
    setSearching(false);
    setPairingWebmailUrl(null);
    setNotice(null);
  }, []);
  React.useEffect(() => () => attemptRef.current?.abort(), []);

  // Addresses typed before on this device (last 5) plus the registry's, so a
  // returning user taps instead of retyping. Never contains passwords.
  const [recentEmails, setRecentEmails] = React.useState<string[]>([]);

  // TLS client certificate (#3). Every request to the server it was picked
  // for presents it from discovery on (lib/client-cert secureFetch), so a
  // server behind a proxy that demands one has to get it before the first
  // sign-in - the settings screen that also offers it is only reachable
  // afterwards. The device keeps one, as in the settings.
  const certSupported = isClientCertSupported();
  const [cert, setCert] = React.useState<ClientCert | null>(null);
  const certLabel = cert && clientCertAliasFor(cert, normalizeServerUrl(serverInput)) ? clientCertLabel(cert) : null;
  const [certBusy, setCertBusy] = React.useState(false);
  React.useEffect(() => {
    if (!certSupported) return;
    void getClientCert().then(setCert).catch(() => undefined);
  }, [certSupported]);
  React.useEffect(() => {
    void AsyncStorage.getItem(RECENT_EMAILS_KEY).then((raw) => {
      try {
        const list = raw ? (JSON.parse(raw) as unknown) : [];
        if (Array.isArray(list)) setRecentEmails(list.filter((v): v is string => typeof v === 'string'));
      } catch {
        // ignore corrupt entry
      }
    }).catch(() => undefined);
  }, []);
  const emailSuggestions = React.useMemo(() => {
    const out: string[] = [];
    for (const v of [...recentEmails, ...accounts.map((a) => a.email || a.username)]) {
      if (v && v.includes('@') && !out.includes(v)) out.push(v);
    }
    return out;
  }, [recentEmails, accounts]);
  const rememberEmail = React.useCallback((address: string) => {
    const next = [address, ...recentEmails.filter((v) => v !== address)].slice(0, 5);
    setRecentEmails(next);
    void AsyncStorage.setItem(RECENT_EMAILS_KEY, JSON.stringify(next)).catch(() => undefined);
  }, [recentEmails]);

  // Servers we already hold credentials for. Discovery trusts these without a
  // probe, which makes "second account on the same host" instant.
  const knownServerUrls = React.useMemo(() => accounts.map((a) => a.serverUrl), [accounts]);

  const pickCert = React.useCallback(async () => {
    if (certBusy) return;
    // Only this server gets the certificate, so it has to be named first.
    const server = normalizeServerUrl(serverInput);
    if (!server) {
      setNotice({ title: t('login.mobile.server_subtitle', 'Enter the address you use to reach your webmail.') });
      return;
    }
    if (!(await mayReplaceClientCert(cert, server, t))) return;
    setCertBusy(true);
    setNotice(null);
    try {
      const picked = await pickClientCert(server);
      if (picked) setCert(picked);
    } catch (err) {
      setNotice({
        title: t('login.mobile.server_cert_failed', 'Could not pick a certificate'),
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCertBusy(false);
    }
  }, [cert, certBusy, serverInput, t]);
  const clearCert = React.useCallback(async () => {
    if (certBusy) return;
    setCertBusy(true);
    try {
      await clearClientCert();
      setCert(null);
    } finally {
      setCertBusy(false);
    }
  }, [certBusy]);
  // Every server an account is on, the active one's first: two servers on
  // one host (another port) are both offered.
  const addServerUrls = React.useMemo(
    () => distinctServerUrls(accounts, activeAccountId),
    [accounts, activeAccountId],
  );
  const knownServerUrl = addServerUrls[0] ?? null;

  const goTo = React.useCallback(
    (next: StepName) => {
      clearError();
      setNotice(null);
      setHistory((prev) => [...prev, step]);
      setStep(next);
    },
    [clearError, step],
  );

  const goBack = React.useCallback(() => {
    if (history.length === 0) return;
    clearError();
    setNotice(null);
    setStep(history[history.length - 1]);
    setHistory((prev) => prev.slice(0, -1));
  }, [clearError, history]);

  // Android hardware back mirrors the on-screen back: one step at a time, and
  // out of the flow entirely from the first step.
  React.useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      const action = loginBackAction({
        busy: !!busy,
        searching,
        scannerVisible,
        pasteVisible,
        historyLength: history.length,
        canLeave: isAddMode && !!onCancel,
      });
      switch (action) {
        case 'cancel':
          cancelSignIn();
          return true;
        case 'close-scanner':
          setScannerVisible(false);
          return true;
        case 'close-paste':
          setPasteVisible(false);
          return true;
        case 'step-back':
          goBack();
          return true;
        case 'leave':
          onCancel?.();
          return true;
        default:
          return false;
      }
    });
    return () => subscription.remove();
  }, [busy, searching, scannerVisible, pasteVisible, history.length, goBack, isAddMode, onCancel, cancelSignIn]);

  // ── flows ──────────────────────────────────────────────

  const finishIfSignedIn = React.useCallback(
    (wasAuthenticated: boolean) => {
      const isAuthenticated = useAuthStore.getState().isAuthenticated;
      // In add mode the store was already authenticated before we started, so
      // the before/after comparison can't be the only signal.
      if ((isAuthenticated && !wasAuthenticated) || (isAddMode && isAuthenticated)) {
        onLogin?.();
        return true;
      }
      return false;
    },
    [isAddMode, onLogin],
  );

  // The webmail hands back the password even when the account needs a second
  // factor (a hand-off, or a sign-in code on a server without app passwords);
  // finish the sign-in here with a code instead of failing (the user already
  // proved the password once). Returns whether it took over.
  const continueWithSecondFactor = React.useCallback(
    (err: unknown, target: string): boolean => {
      const pending = useAuthStore.getState().pendingTotpLogin;
      if (!(err instanceof Error && err.name === 'TotpRequiredError' && pending)) return false;
      setEmail(pending.username);
      setPassword(pending.password);
      setServerUrl(pending.serverUrl);
      askForTotp(pending.serverUrl, pending.username);
      setTokenMode(false);
      setBusy(null);
      setNotice(describeLoginError(err, { serverUrl: target, t }));
      setHistory((prev) => [...prev, step]);
      setStep('password');
      return true;
    },
    [askForTotp, step, t],
  );

  const runHandoff = React.useCallback(
    async (target: string) => {
      setNotice(null);
      const attempt = beginAttempt();
      setBusy('browser');
      const wasAuthenticated = useAuthStore.getState().isAuthenticated;
      try {
        // The typed address lets the sign-in find an identity provider the
        // server only accepts tokens from (#195).
        const address = isEmailAddress(email.trim()) ? email.trim() : undefined;
        const signedIn = await loginViaWebmail(target, {
          addAccount: isAddMode,
          signal: attempt.signal,
          address,
          clientId: clientId.trim() || undefined,
        });
        if (!isLive(attempt)) return;
        // False when the user closed the browser: that's a cancellation, not a
        // failure, so leave them where they were.
        if (signedIn) finishIfSignedIn(wasAuthenticated);
      } catch (err) {
        if (!isLive(attempt) || isSignInCancelled(err)) return;
        if (continueWithSecondFactor(err, target)) return;
        // A refused sign-in code is spent: say so; Continue starts over.
        setNotice(describeHandoffRedeemError(err, t) ?? describeLoginError(err, { serverUrl: target, t }));
      } finally {
        if (endAttempt(attempt)) setBusy(null);
      }
    },
    [beginAttempt, clientId, continueWithSecondFactor, email, endAttempt, finishIfSignedIn, isAddMode, loginViaWebmail, t],
  );

  const handleEmailContinue = React.useCallback(async () => {
    const value = email.trim();
    if (!isEmailAddress(value)) {
      setNotice({
        title: t('login.mobile.notice_full_email', 'Enter a full email address'),
        detail: t('login.mobile.notice_full_email_detail', 'Like ada@example.com. If you sign in with a username instead, use “I know my server address”.'),
      });
      return;
    }

    // Gmail, Outlook.com and iCloud offer no JMAP: say so instead of a
    // lookup that can only fail (webmail login-server-field).
    const provider = unsupportedProvider(emailDomain(value));
    if (provider) {
      setNotice({
        title: t('uxs_login.provider_unsupported', "{provider} doesn't offer JMAP, the way Bulwark talks to mail servers, so Bulwark can't connect to it directly yet.", { provider }),
        tone: 'info',
      });
      return;
    }

    setNotice(null);
    const attempt = beginAttempt();
    setSearching(true);
    rememberEmail(value);
    try {
      const found = await discoverServerForEmail(value, { knownServerUrls, signal: attempt.signal });
      if (!isLive(attempt)) return;
      if (found) {
        setServerUrl(found.url);
        setServerInput(found.url);
        setServerDiscovered(!found.needsConfirmation);
        // Only a new server replaces the warning: until then the old one stays filled in.
        setWarning(found.needsConfirmation ? { email: value, url: found.url } : null);
        goTo('confirm');
      } else {
        setFailedDomain(emailDomain(value));
        setServerInput('');
        goTo('server');
      }
    } finally {
      if (endAttempt(attempt)) setSearching(false);
    }
  }, [beginAttempt, email, endAttempt, goTo, knownServerUrls, rememberEmail, t]);

  const handleServerContinue = React.useCallback(() => {
    const normalized = normalizeServerUrl(serverInput);
    if (!normalized) {
      setNotice({
        title: t('login.mobile.notice_bad_server', "That doesn't look like a server address"),
        detail: t('login.mobile.notice_bad_server_detail', 'Try the address you use for webmail, like mail.example.com.'),
      });
      return;
    }
    if (normalized !== warning?.url) setWarning(null);
    setServerUrl(normalized);
    setServerDiscovered(false);
    goTo('confirm');
  }, [goTo, serverInput, t, warning]);

  const handlePasswordSubmit = React.useCallback(async () => {
    const target = serverUrl || normalizeServerUrl(serverInput);
    if (!target) {
      setNotice({ title: t('login.mobile.notice_need_server', 'We need a server address first') });
      return;
    }

    if (tokenMode) {
      if (!accessToken.trim()) {
        setNotice({ title: t('login.token_placeholder', 'Paste your API token') });
        return;
      }
      setNotice(null);
      const attempt = beginAttempt();
      setBusy('connecting');
      const wasAuthenticated = useAuthStore.getState().isAuthenticated;
      try {
        await loginWithToken(target, accessToken, { addAccount: isAddMode, signal: attempt.signal });
        if (!isLive(attempt)) return;
        finishIfSignedIn(wasAuthenticated);
      } catch (err) {
        if (!isLive(attempt) || isSignInCancelled(err)) return;
        setNotice(describeLoginError(err, { serverUrl: target, t }));
      } finally {
        if (endAttempt(attempt)) setBusy(null);
      }
      return;
    }

    if (!email.trim() || !password) {
      setNotice({ title: t('login.mobile.notice_need_credentials', 'Enter your email and password') });
      return;
    }

    if (totpRequired && !/^\d{6,8}$/.test(totp.trim())) {
      setNotice({ title: t('login.mobile.notice_need_code', 'Enter the 6-digit code from your authenticator app') });
      return;
    }

    setNotice(null);
    const attempt = beginAttempt();
    setBusy('connecting');
    const wasAuthenticated = useAuthStore.getState().isAuthenticated;
    try {
      await login(target, email.trim(), password, {
        addAccount: isAddMode,
        totp: totpRequired ? totp.trim() : undefined,
        signal: attempt.signal,
      });
      if (!isLive(attempt)) return;
      finishIfSignedIn(wasAuthenticated);
    } catch (err) {
      if (!isLive(attempt) || isSignInCancelled(err)) return;
      if (err instanceof Error && err.name === 'TotpRequiredError') {
        if (!totpRequired) askForTotp(serverUrl, email);
        setNotice(describeLoginError(err, { serverUrl: target, t }));
        return;
      }
      setNotice(describeLoginError(err, { serverUrl: target, t }));
    } finally {
      if (endAttempt(attempt)) setBusy(null);
    }
  }, [accessToken, askForTotp, beginAttempt, email, endAttempt, finishIfSignedIn, isAddMode, login, loginWithToken, password, serverInput, serverUrl, tokenMode, totp, totpRequired, t]);

  // A sign-in code, however it arrived: scanned, pasted, or a tapped
  // `bulwarkmail://` link.
  const handleSignInLink = React.useCallback(
    async (payload: QrLoginPayload) => {
      setScannerVisible(false);
      setPasteVisible(false);

      if (payload.kind === 'connect') {
        // Server-bootstrap code: it carries the address, the user still
        // authenticates in the webmail.
        setWarning(null);
        setServerDiscovered(false);
        setServerUrl(payload.webmailUrl);
        setServerInput(payload.webmailUrl);
        await runHandoff(payload.webmailUrl);
        return;
      }

      // Cross-device pairing code: redeem it, no browser needed.
      setNotice(null);
      const attempt = beginAttempt();
      setPairingWebmailUrl(payload.webmailUrl);
      setBusy('pairing');
      const wasAuthenticated = useAuthStore.getState().isAuthenticated;
      try {
        await loginViaPairing(payload.webmailUrl, payload.code, { addAccount: isAddMode, signal: attempt.signal });
        if (!isLive(attempt)) return;
        finishIfSignedIn(wasAuthenticated);
      } catch (err) {
        if (!isLive(attempt) || isSignInCancelled(err)) return;
        if (continueWithSecondFactor(err, payload.webmailUrl)) return;
        // The error names its own host: the webmail for a failed redeem, the
        // mail server when connecting afterwards failed.
        setNotice(describeLoginError(err, { serverUrl: payload.webmailUrl, t }));
      } finally {
        if (endAttempt(attempt)) {
          setBusy(null);
          setPairingWebmailUrl(null);
        }
      }
    },
    [beginAttempt, continueWithSecondFactor, endAttempt, finishIfSignedIn, isAddMode, loginViaPairing, runHandoff, t],
  );

  const handleScanned = React.useCallback(
    (data: string) => {
      setScannerVisible(false);
      const payload = parseQrLoginPayload(data);
      if (!payload) {
        // A pairing code for a plain-http webmail: say why it won't be used.
        const insecure = insecurePairingLinkError(data);
        if (insecure) {
          setNotice(describeLoginError(insecure, { t }));
          return;
        }
        setNotice({
          title: t('login.mobile.notice_bad_qr', "That code isn't a Bulwark sign-in code"),
          detail: t('login.mobile.notice_bad_qr_detail', 'Open Bulwark on the web, then Settings → Security → Link Mobile App to show one.'),
        });
        return;
      }
      void handleSignInLink(payload);
    },
    [handleSignInLink, t],
  );

  // A sign-in link from outside the app (a tapped link, or one another app
  // fired) is parked by App until a login screen is free to take it; taking
  // clears it, so one link runs once. Whoever sent it chose the webmail and
  // the code, so the user confirms first: nothing is redeemed or opened
  // before Continue, and Cancel (or dismissing the dialog) forgets the link.
  // Scanned and pasted links skip this: they call handleSignInLink directly.
  const signInLinkPending = usePendingSignInLinkStore((s) => s.pending !== null);
  // The dialog answers after later renders; run the current callbacks.
  const latestRef = React.useRef({ handleSignInLink, onCancel });
  React.useEffect(() => {
    latestRef.current = { handleSignInLink, onCancel };
  }, [handleSignInLink, onCancel]);
  const mountedRef = React.useRef(false);
  const confirmingLinkIdRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Gone while the dialog is up: forget its link, so a late Continue runs
      // nothing and later links are not dropped as "dialog open". Checked a
      // tick later, as a StrictMode rehearsal remounts straight away.
      setTimeout(() => {
        const id = confirmingLinkIdRef.current;
        if (!mountedRef.current && id !== null) usePendingSignInLinkStore.getState().discard(id);
      }, 0);
    };
  }, []);
  React.useEffect(() => {
    if (!signInLinkPending || busy || searching) return;
    const taken = usePendingSignInLinkStore.getState().take();
    if (!taken) return;
    if (!taken.needsConfirmation) {
      void handleSignInLink(taken.payload);
      return;
    }
    // Add account opened for this link closes again on Cancel; one the user
    // was already working through stays where it was.
    const leaveOnCancel = isAddMode && history.length === 0;
    confirmingLinkIdRef.current = taken.id;
    let answered = false;
    const answer = (proceed: boolean) => {
      if (answered) return;
      answered = true;
      confirmingLinkIdRef.current = null;
      const store = usePendingSignInLinkStore.getState();
      if (!mountedRef.current) {
        store.discard(taken.id);
        return;
      }
      if (proceed) {
        // Only the link this dialog named, and only if it is still waiting.
        const payload = store.confirm(taken.id);
        if (payload) void latestRef.current.handleSignInLink(payload);
        return;
      }
      if (store.discard(taken.id) && leaveOnCancel) latestRef.current.onCancel?.();
    };
    const { title, message } = signInLinkConfirmation(taken.payload, isAddMode, t);
    Alert.alert(
      title,
      message,
      [
        { text: t('common.cancel', 'Cancel'), style: 'cancel', onPress: () => answer(false) },
        { text: t('login.mobile.continue', 'Continue'), onPress: () => answer(true) },
      ],
      // Android back or a tap outside the dialog counts as Cancel.
      { cancelable: true, onDismiss: () => answer(false) },
    );
  }, [busy, handleSignInLink, history.length, isAddMode, searching, signInLinkPending, t]);

  // A tapped link that is refused outright (a pairing code for a plain-http
  // webmail) ran nothing; say why, as for a scanned one.
  const signInLinkRefused = usePendingSignInLinkStore((s) => s.refusal !== null);
  React.useEffect(() => {
    if (!signInLinkRefused || busy || searching) return;
    const refusal = usePendingSignInLinkStore.getState().takeRefusal();
    if (refusal) setNotice(describeLoginError(refusal, { t }));
  }, [busy, searching, signInLinkRefused, t]);

  // ── render ─────────────────────────────────────────────

  if (busy) {
    const pairing = busy === 'pairing';
    return (
      <SigningInStep
        phase={busy}
        serverUrl={pairing ? pairingWebmailUrl : serverUrl || knownServerUrl}
        email={pairing || tokenMode ? null : email.trim() || null}
        onCancel={cancelSignIn}
        sheet={isAddMode}
      />
    );
  }

  const modals = (
    <>
      <QrScanModal
        visible={scannerVisible}
        onClose={() => setScannerVisible(false)}
        onScanned={handleScanned}
      />
      <PasteSignInLinkModal
        visible={pasteVisible}
        onClose={() => setPasteVisible(false)}
        onSubmit={(payload) => void handleSignInLink(payload)}
      />
    </>
  );

  const canGoBack = history.length > 0;
  const shellProps = {
    // Back during the server search stops it as well (U-133).
    onBack: canGoBack ? () => {
      if (searching) cancelSignIn();
      goBack();
    } : undefined,
    onClose: isAddMode && onCancel ? onCancel : undefined,
  };

  if (step === 'choose') {
    // A leftover store error ("Session expired") is the reason some people
    // land back here, so it belongs on this screen.
    // The store keeps the raw English message; show the translated copy.
    const chooseNotice = notice ?? (storeError ? describeLoginError(storeError, { t }) : null);
    return (
      <>
        <LoginShell {...shellProps} centered showFooter>
          <ChooseStep
            isAddMode={isAddMode}
            accounts={accounts}
            knownServerUrls={isAddMode ? addServerUrls : []}
            notice={chooseNotice}
            onScan={() => setScannerVisible(true)}
            onPaste={() => setPasteVisible(true)}
            onUseEmail={() => goTo('email')}
            onUseKnownServer={(url) => {
              setWarning(null);
              setServerUrl(url);
              setServerInput(url);
              setServerDiscovered(false);
              goTo('confirm');
            }}
            onManualSetup={() => {
              setFailedDomain(null);
              goTo('server');
            }}
          />
        </LoginShell>
        {modals}
      </>
    );
  }

  return (
    <>
      <LoginShell {...shellProps}>
        {step === 'email' ? (
          <EmailStep
            isAddMode={isAddMode}
            value={email}
            onChange={(value) => {
              setNotice(null);
              setEmail(value);
            }}
            onSubmit={() => void handleEmailContinue()}
            onKnowServer={() => {
              setFailedDomain(null);
              goTo('server');
            }}
            isSearching={searching}
            notice={notice}
            suggestions={emailSuggestions}
          />
        ) : null}

        {step === 'server' ? (
          <ServerStep
            value={serverInput}
            onChange={(value) => {
              setNotice(null);
              setServerInput(value);
            }}
            onSubmit={handleServerContinue}
            onScan={() => setScannerVisible(true)}
            onPaste={() => setPasteVisible(true)}
            failedDomain={failedDomain}
            notice={notice}
            clientCert={certSupported ? {
              alias: certLabel,
              busy: certBusy,
              onPick: () => { void pickCert(); },
              onClear: () => { void clearCert(); },
            } : undefined}
          />
        ) : null}

        {step === 'confirm' ? (
          <ConfirmStep
            serverUrl={handoffUrl}
            discovered={serverDiscovered}
            warningDomain={warningDomain ? toUnicodeDomain(warningDomain) : undefined}
            onContinue={() => void runHandoff(handoffUrl)}
            onChangeServer={() => {
              setFailedDomain(null);
              goTo('server');
            }}
            onUsePassword={() => goTo('password')}
            clientId={clientId}
            onChangeClientId={setClientId}
            notice={notice}
          />
        ) : null}

        {step === 'password' ? (
          <PasswordStep
            serverUrl={serverUrl}
            warningDomain={warningDomain ? toUnicodeDomain(warningDomain) : undefined}
            email={email}
            password={password}
            onChangeEmail={(value) => {
              setNotice(null);
              setEmail(value);
            }}
            onChangePassword={(value) => {
              setNotice(null);
              setPassword(value);
            }}
            totp={totp}
            totpRequired={totpRequired}
            onChangeTotp={(value) => {
              setNotice(null);
              setTotp(value.replace(/\s+/g, ''));
            }}
            onSubmit={() => void handlePasswordSubmit()}
            notice={notice}
            tokenMode={tokenMode}
            token={accessToken}
            onChangeToken={(value) => {
              setNotice(null);
              setAccessToken(value);
            }}
            onToggleTokenMode={() => {
              setNotice(null);
              clearError();
              setTokenMode((v) => !v);
            }}
          />
        ) : null}
      </LoginShell>

      {modals}
    </>
  );
}
