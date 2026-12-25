import React from 'react';
import { StyleSheet, View, Platform, TextInput } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { useColors } from '../theme/colors';
import type { ThemePalette } from '../theme/tokens';
import { perfEndAfterPaint } from '../lib/perf-marks';
import { buildEditorHtml, isEditorNavigationAllowed, MIN_EDITOR_HEIGHT } from '../lib/editor-html';
import { WEBVIEW_ORIGIN_WHITELIST } from '../lib/webview-navigation';
import { focusEditorWithKeyboard } from '../lib/editor-keyboard-handoff';

export type RichTextCommand =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strikeThrough'
  | 'insertUnorderedList'
  | 'insertOrderedList'
  | 'formatBlock:H1'
  | 'formatBlock:H2'
  | 'formatBlock:BLOCKQUOTE'
  | 'formatBlock:P'
  | 'justifyLeft'
  | 'justifyCenter'
  | 'justifyRight'
  | 'removeFormat'
  | 'undo'
  | 'redo'
  // Text colour: a CSS colour after the colon, e.g. 'foreColor:#d97706'.
  | `foreColor:${string}`
  // Background colour, the same way; 'hiliteColor:transparent' removes it.
  | `hiliteColor:${string}`;

export interface RichTextSelectionState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikeThrough: boolean;
  ul: boolean;
  ol: boolean;
  blockquote: boolean;
  h1: boolean;
  h2: boolean;
  alignLeft: boolean;
  alignCenter: boolean;
  alignRight: boolean;
  link: boolean;
}

const EMPTY_STATE: RichTextSelectionState = {
  bold: false, italic: false, underline: false, strikeThrough: false,
  ul: false, ol: false, blockquote: false, h1: false, h2: false,
  alignLeft: false, alignCenter: false, alignRight: false, link: false,
};

export interface RichTextEditorHandle {
  exec(command: RichTextCommand): void;
  insertLink(url: string, label?: string): void;
  unsetLink(): void;
  /** `alt` null or left out: no alt attribute (not described yet). */
  insertImage(src: string, cid?: string, alt?: string | null): void;
  /** Describe the inline image with this cid; "" marks it decorative. */
  setImageAlt(cid: string, alt: string): void;
  /** Insert an HTML fragment at the caret (template bodies, tables). */
  insertHtml(html: string): void;
  /**
   * Replace the "@..." being typed with a mention link to `href` reading
   * "@label" (needs `mentions`).
   */
  insertMention(label: string, href: string): void;
  setHtml(html: string): void;
  /**
   * Read the live editor DOM content. Resolves with the current innerHTML or
   * rejects after `timeoutMs` when the page script is dead or the bridge is
   * broken — callers must treat that as "content unknown", never fall back to
   * possibly-stale state (issue #9: doing so silently sent blank replies).
   */
  getHtml(timeoutMs?: number): Promise<string>;
  focus(): void;
  /** Focus with the caret where new text goes (before signature / quote). */
  focusEnd(): void;
  /** Drop the caret, which closes the keyboard. */
  blur(): void;
}

interface Props {
  initialHtml?: string;
  placeholder?: string;
  /** Keep remote images and fonts from loading (read once, on mount). */
  blockRemoteImages?: boolean;
  onChange?: (html: string) => void;
  onSelectionChange?: (state: RichTextSelectionState) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  /**
   * Android: the page undid a caret-reveal pan of `dy` px (dp) inside the
   * WebView. The host should scroll its ScrollView down by `dy` so the caret
   * stays visible (see `pinVisualViewport` in editor-html).
   */
  onViewportShift?: (dy: number) => void;
  /** Start a reply's quoted original hidden behind a toggle (read once, on mount). */
  collapseQuote?: boolean;
  /** The quote toggle's accessible names. */
  quoteToggleLabels?: { show: string; hide: string };
  /** Report "@" mentions being typed (read once, on mount). */
  mentions?: boolean;
  /** What follows the "@" being typed, or null once there is none. */
  onMentionQuery?: (query: string | null) => void;
}

const RichTextEditor = React.forwardRef<RichTextEditorHandle, Props>(function RichTextEditor(
  {
    initialHtml = '', placeholder = '', blockRemoteImages = false, onChange, onSelectionChange, onFocus, onBlur, onViewportShift,
    collapseQuote = false, quoteToggleLabels, mentions = false, onMentionQuery,
  },
  ref,
) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const webViewRef = React.useRef<WebView>(null);
  const [height, setHeight] = React.useState(MIN_EDITOR_HEIGHT);
  const onChangeRef = React.useRef(onChange);
  const onSelectionRef = React.useRef(onSelectionChange);
  const onFocusRef = React.useRef(onFocus);
  const onBlurRef = React.useRef(onBlur);
  const onViewportShiftRef = React.useRef(onViewportShift);
  onViewportShiftRef.current = onViewportShift;
  const onMentionQueryRef = React.useRef(onMentionQuery);
  onMentionQueryRef.current = onMentionQuery;
  onChangeRef.current = onChange;
  onSelectionRef.current = onSelectionChange;
  onFocusRef.current = onFocus;
  onBlurRef.current = onBlur;

  // What the editor holds as far as this side knows: the seed, then the last
  // content the page reported or was given.
  const lastHtmlRef = React.useRef(initialHtml);
  // The system can end the page's web process, usually while other apps are
  // in front. A new WebView then takes the text over.
  const [pageGeneration, setPageGeneration] = React.useState(0);
  // Build the source HTML once per page. Theming changes won't auto-rebuild
  // it, which is fine: themes change rarely and the user can recompose if needed.
  const html = React.useMemo(
    () => buildEditorHtml({
      initialHtml: lastHtmlRef.current, placeholder, c, blockRemoteImages, pinVisualViewport: Platform.OS === 'android',
      collapseQuote, quoteToggleLabels, mentions,
    }),
    // c reference changes per theme switch but we don't want to lose user
    // edits on a theme change. Bake in the initial colors only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pageGeneration],
  );

  // Scripts injected before the page has run its inline script are lost, and
  // the composer talks to the editor as soon as async data arrives (signature
  // after the identities load, hydrated inline images). Queue until the page
  // posts its first message, then replay in order.
  const readyRef = React.useRef(false);
  const queuedRef = React.useRef<string[]>([]);
  // A page that ends its process again and again right after it started is
  // left alone after the third time.
  const lastEndRef = React.useRef({ at: 0, inARow: 0 });
  const onWebProcessEnded = React.useCallback(() => {
    const now = Date.now();
    const inARow = now - lastEndRef.current.at < 10_000 ? lastEndRef.current.inARow + 1 : 1;
    lastEndRef.current = { at: now, inARow };
    readyRef.current = false;
    if (inARow > 3) return;
    setPageGeneration((n) => n + 1);
  }, []);
  // Focusing the editor in the page only moves the caret there. Android
  // takes key focus off the composer's first button (Close: a hardware Space
  // shut the composer) only for a WebView that holds native focus, and opens
  // the keyboard only through the hidden field below (see
  // lib/editor-keyboard-handoff). iOS has keyboardDisplayRequiresUserAction.
  const handoffInputRef = React.useRef<TextInput>(null);
  // A focus asked for before the page was up (a reply opening): its script.
  const pendingFocusRef = React.useRef<string | null>(null);
  const focusWithKeyboard = React.useCallback((script: string) => {
    if (!readyRef.current) {
      pendingFocusRef.current = script;
      return;
    }
    focusEditorWithKeyboard(Platform.OS, script, {
      focusHandoffInput: () => handoffInputRef.current?.focus(),
      focusWebView: () => webViewRef.current?.requestFocus(),
      runInPage: (s) => webViewRef.current?.injectJavaScript(`${s}; true;`),
      schedule: (fn, ms) => { setTimeout(fn, ms); },
    });
  }, []);
  const call = React.useCallback((script: string) => {
    if (!readyRef.current) {
      queuedRef.current.push(script);
      return;
    }
    webViewRef.current?.injectJavaScript(`${script}; true;`);
  }, []);

  // Pending getHtml() readbacks, keyed by request id. Timers reject requests
  // the page never answers (dead script / broken bridge).
  const snapshotSeq = React.useRef(0);
  const pendingSnapshots = React.useRef(
    new Map<number, {
      resolve: (html: string) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }>(),
  );
  React.useEffect(() => {
    const pending = pendingSnapshots.current;
    return () => {
      for (const { timer, reject } of pending.values()) {
        clearTimeout(timer);
        reject(new Error('Editor unmounted'));
      }
      pending.clear();
    };
  }, []);

  React.useImperativeHandle(ref, () => ({
    exec: (command) => {
      const sep = command.indexOf(':');
      const name = sep === -1 ? command : command.slice(0, sep);
      const value = sep === -1 ? undefined : command.slice(sep + 1);
      if (value) call(`window.__rne && window.__rne.exec(${JSON.stringify(name)}, ${JSON.stringify(value)})`);
      else call(`window.__rne && window.__rne.exec(${JSON.stringify(name)})`);
    },
    insertLink: (url, label) => {
      call(`window.__rne && window.__rne.insertLink(${JSON.stringify(url)}, ${JSON.stringify(label ?? '')})`);
    },
    unsetLink: () => {
      call(`window.__rne && window.__rne.unsetLink()`);
    },
    insertImage: (src, cid, alt) => {
      call(`window.__rne && window.__rne.insertImage(${JSON.stringify(src)}, ${JSON.stringify(cid ?? '')}, ${JSON.stringify(alt ?? null)})`);
    },
    setImageAlt: (cid, alt) => {
      call(`window.__rne && window.__rne.setImageAlt(${JSON.stringify(cid)}, ${JSON.stringify(alt)})`);
    },
    insertHtml: (html) => {
      call(`window.__rne && window.__rne.insertHtml(${JSON.stringify(html)})`);
    },
    insertMention: (label, href) => {
      call(`window.__rne && window.__rne.insertMention(${JSON.stringify(label)}, ${JSON.stringify(href)})`);
    },
    setHtml: (next) => {
      lastHtmlRef.current = next;
      call(`window.__rne && window.__rne.setHtml(${JSON.stringify(next)})`);
    },
    getHtml: (timeoutMs = 2000) =>
      new Promise<string>((resolve, reject) => {
        const id = ++snapshotSeq.current;
        const timer = setTimeout(() => {
          pendingSnapshots.current.delete(id);
          reject(new Error('Editor did not answer'));
        }, timeoutMs);
        pendingSnapshots.current.set(id, { resolve, reject, timer });
        call(`window.__rne && window.__rne.getHtml(${id})`);
      }),
    focusEnd: () => {
      focusWithKeyboard(`window.__rne && window.__rne.focusEnd()`);
    },
    focus: () => {
      focusWithKeyboard(`window.__rne && window.__rne.focus()`);
    },
    blur: () => {
      call(`document.activeElement && document.activeElement.blur()`);
    },
  }), [call, focusWithKeyboard]);

  const onMessage = (event: WebViewMessageEvent) => {
    let data: { type: string; payload: unknown };
    try {
      data = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    if (!readyRef.current) {
      readyRef.current = true;
      perfEndAfterPaint('compose-open');
      const queued = queuedRef.current;
      queuedRef.current = [];
      for (const script of queued) webViewRef.current?.injectJavaScript(`${script}; true;`);
      // A focus asked for before the page was up (a reply opening) runs
      // after the content it lands in, with the keyboard.
      const pendingFocus = pendingFocusRef.current;
      pendingFocusRef.current = null;
      if (pendingFocus) focusWithKeyboard(pendingFocus);
    }
    switch (data.type) {
      case 'change':
        lastHtmlRef.current = typeof data.payload === 'string' ? data.payload : '';
        onChangeRef.current?.(lastHtmlRef.current);
        break;
      case 'height': {
        const h = typeof data.payload === 'number' ? data.payload : Number(data.payload);
        if (!Number.isNaN(h) && h > 0) setHeight(Math.max(MIN_EDITOR_HEIGHT, h));
        break;
      }
      case 'htmlSnapshot': {
        const p = data.payload as { id?: number; html?: string } | null;
        if (typeof p?.html === 'string') lastHtmlRef.current = p.html;
        const entry = typeof p?.id === 'number' ? pendingSnapshots.current.get(p.id) : undefined;
        if (entry) {
          pendingSnapshots.current.delete(p!.id!);
          clearTimeout(entry.timer);
          entry.resolve(typeof p?.html === 'string' ? p.html : '');
        }
        break;
      }
      case 'selection':
        onSelectionRef.current?.((data.payload as RichTextSelectionState) ?? EMPTY_STATE);
        break;
      case 'focus':
        onFocusRef.current?.();
        break;
      case 'blur':
        onBlurRef.current?.();
        break;
      case 'mention':
        onMentionQueryRef.current?.(typeof data.payload === 'string' ? data.payload : null);
        break;
      case 'viewportShift': {
        const dy = typeof data.payload === 'number' ? data.payload : Number(data.payload);
        if (Number.isFinite(dy) && dy !== 0) onViewportShiftRef.current?.(dy);
        break;
      }
    }
  };

  return (
    <View style={[styles.container, { height }]}>
      <WebView
        key={pageGeneration}
        ref={webViewRef}
        originWhitelist={WEBVIEW_ORIGIN_WHITELIST}
        source={{ html }}
        onMessage={onMessage}
        javaScriptEnabled
        domStorageEnabled={false}
        scrollEnabled={false}
        showsVerticalScrollIndicator={false}
        showsHorizontalScrollIndicator={false}
        keyboardDisplayRequiresUserAction={false}
        hideKeyboardAccessoryView
        setSupportMultipleWindows={false}
        thirdPartyCookiesEnabled={false}
        sharedCookiesEnabled={false}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        allowsBackForwardNavigationGestures={false}
        incognito
        cacheEnabled={false}
        mixedContentMode="never"
        androidLayerType={Platform.OS === 'android' ? 'hardware' : undefined}
        style={styles.webview}
        containerStyle={styles.webviewContainer}
        onContentProcessDidTerminate={onWebProcessEnded}
        onRenderProcessGone={onWebProcessEnded}
        onShouldStartLoadWithRequest={(request) => isEditorNavigationAllowed(request.url)}
      />
      {Platform.OS === 'android' ? (
        // Opens the keyboard for the editor (focusEditorWithKeyboard); never
        // typed in, and hidden from screen readers.
        <TextInput
          ref={handoffInputRef}
          style={styles.handoffInput}
          caretHidden
          contextMenuHidden
          autoCorrect={false}
          importantForAccessibility="no-hide-descendants"
          accessibilityElementsHidden
          pointerEvents="none"
        />
      ) : null}
    </View>
  );
});

export default RichTextEditor;

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
    container: {
      width: '100%',
      backgroundColor: c.background,
    },
    webview: {
      backgroundColor: 'transparent',
      flex: 1,
    },
    webviewContainer: {
      backgroundColor: 'transparent',
    },
    // Laid out (a view of no size can't take focus) but out of sight.
    handoffInput: {
      position: 'absolute',
      left: 0,
      top: 0,
      width: 1,
      height: 1,
      opacity: 0,
      padding: 0,
    },
  });
}
