// ─────────────────────────────────────────────────────────────────────────────
// AI webview identity + auth plumbing
//
// Why this file no longer pretends to be stock Google Chrome
// ─────────────────────────────────────────────────────────
// accounts.google.com ("Gaia") does not just read the User-Agent — it checks
// that the client is SELF-CONSISTENT. A client that claims to be Chrome (a
// stock Chrome UA plus a "Google Chrome" client-hint brand) but does not behave
// like Chrome is rejected with:
//
//   "Couldn't sign you in — This browser or app may not be secure."
//
// while the very same Electron build naming itself honestly is admitted and
// reaches the password step. That mismatch is what broke Google sign-in for
// ChatGPT and Gemini here: the previous version laundered UA, sec-ch-ua,
// navigator.userAgentData, plugins, WebGL strings and window.chrome to Chrome
// shapes, none of which fully agreed with each other or with Chromium's real
// JS surface. Claude kept working because its flow is third-party OAuth
// (claude.ai -> accounts.google.com/o/oauth2/...), which is gated differently
// from Gaia account sign-in.
//
// So, one identity, declared once:
//   1. Session-level UA: normal Chromium UA that keeps the Electron product
//      token. Set once per partition — never per host, never mid-flow.
//   2. Headers are left exactly as Chromium sends them (UA, sec-ch-ua, CH),
//      so network and JS describe the same client.
//   3. Auth popups open from webviews share the session, so the resulting
//      cookies land in the right persistent partition.
//   4. After auth the panel returns to the service page, never to a reloaded
//      login page — reloading those starts the OAuth transaction again.
// ─────────────────────────────────────────────────────────────────────────────

import { app, BrowserWindow, session } from 'electron';
import { appendFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';

// ── Client identity ──────────────────────────────────────────────────────────

const CHROME_VERSION = process.versions.chrome;
const ELECTRON_VERSION = process.versions.electron;

// Must describe the machine we actually run on: Chromium derives
// sec-ch-ua-platform/-platform-version from the real OS, so a hardcoded
// platform in the UA would desync the two on macOS and Linux.
const PLATFORM_TOKEN =
  process.platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : process.platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64';

/**
 * Chromium-shaped UA that still identifies the client as Electron.
 *
 * Google's own guidance says a browser must not present another browser's
 * User-Agent string, and Gaia enforces it in practice: a stock-Chrome UA that
 * fails Chrome's JS checks lands on /signin/rejected, while a request carrying
 * any extra product token (`Electron/…`, `MyApp/…`) is allowed through. The
 * Chrome/ token stays for the AI sites and their CDNs, which look for it;
 * the Electron/ token is what keeps us in the admitted identity.
 */
const APP_UA =
  `Mozilla/5.0 (${PLATFORM_TOKEN}) AppleWebKit/537.36 ` +
  `(KHTML, like Gecko) Chrome/${CHROME_VERSION} Electron/${ELECTRON_VERSION} ` +
  `Safari/537.36`;

// Persistent partitions so cookies survive across restarts
export const AI_PARTITIONS = ['persist:chatgpt', 'persist:claude', 'persist:gemini'];

// Auth providers that must open in a real popup rather than as a top-level
// embedded webview. Google rejects embedded-browser sign-in ("This browser or
// app may not be secure") but accepts a normal window.open popup — which is
// exactly how Claude's working Google flow behaves.
const AUTH_HOSTS = ['accounts.google.com'];

// Hosts that mean "auth finished and the redirect is back at the AI service"
const AI_SERVICE_HOSTS = ['gemini.google.com', 'chatgpt.com', 'chat.openai.com', 'claude.ai'];

// The signed-in app entry point for each persistent partition.
const AI_SERVICE_HOMES: Record<string, string> = {
  'persist:chatgpt': 'https://chatgpt.com/',
  'persist:claude': 'https://claude.ai/',
  'persist:gemini': 'https://gemini.google.com/',
};

// Pages that are part of the sign-in hand-off rather than the signed-in app.
// Most of them start a fresh login transaction as soon as they load, so after
// auth they must be navigated AWAY from, never reloaded.
const AUTH_PAGE_HOSTS = [
  'accounts.google.com',
  'auth.openai.com',
  'auth0.openai.com',
  'login.live.com',
  'login.microsoftonline.com',
  'appleid.apple.com',
];

function matchesHost(url: string, hosts: string[]): boolean {
  try {
    const hostname = new URL(url).hostname;
    return hosts.some((host) => hostname === host || hostname.endsWith('.' + host));
  } catch {
    return false;
  }
}

const isAuthUrl = (url: string): boolean => matchesHost(url, AUTH_HOSTS);
const isAIServiceUrl = (url: string): boolean => matchesHost(url, AI_SERVICE_HOSTS);

/**
 * True for a page we should replace with the service home after auth rather
 * than reload: provider hosts and same-origin login routes such as
 * chatgpt.com/auth/login. Reloading those restarts the OAuth transaction and,
 * for ChatGPT's auth.openai.com page, reopens the login popup in a loop.
 */
function isAuthPageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    if (matchesHost(url, AUTH_PAGE_HOSTS)) return true;
    return /^\/(?:auth|login|log-in|signin|sign-in|oauth|logout)(?:\/|$)/i.test(parsed.pathname);
  } catch {
    // about:blank / no committed URL — nothing worth preserving.
    return true;
  }
}

type AuthPopupState = {
  /** True between window.open() and did-create-window. */
  awaiting: boolean;
  /** URL the last window.open() was asked to load. */
  requestedUrl: string | null;
  popup: BrowserWindow | null;
};

const authPopupStates = new WeakMap<Electron.WebContents, AuthPopupState>();
const monitoredAuthPopups = new WeakSet<Electron.WebContents>();

// ── Auth popup diagnostics ───────────────────────────────────────────────────
// Appended to <userData>/ai-auth-debug.log so blank-popup failures can be
// diagnosed from the outside without DevTools.
let authLogPath: string | null = null;

function logAuth(...parts: unknown[]): void {
  try {
    if (!authLogPath) authLogPath = join(app.getPath('userData'), 'ai-auth-debug.log');
    appendFileSync(authLogPath, `[${new Date().toISOString()}] ${parts.map((p) => String(p)).join(' ')}\n`, 'utf-8');
  } catch { /* logging must never break auth */ }
}

function getContentsUrl(contents: Electron.WebContents): string {
  try {
    return contents.getURL();
  } catch {
    return '';
  }
}

// ── 1. Session setup ─────────────────────────────────────────────────────────

export function setupAISessions(): void {
  for (const partition of AI_PARTITIONS) {
    const ses = session.fromPartition(partition);

    // Set once, session-wide: this drives the User-Agent header AND
    // navigator.userAgent in every renderer, webview and popup in the
    // partition. No per-request rewriting — Google treats a client whose
    // headers disagree with its JS as a tampered browser.
    ses.setUserAgent(APP_UA);

    // Strip X-Frame-Options so AI pages can embed their own auth iframes
    ses.webRequest.onHeadersReceived((details, callback) => {
      const headers = { ...details.responseHeaders };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'x-frame-options') delete headers[key];
      }
      callback({ responseHeaders: headers });
    });
  }

  // ── All web-contents: webviews + popups opened from them ────────────────
  app.on('web-contents-created', (_, contents) => {
    if (contents.getType() === 'webview') {
      contents.setUserAgent(APP_UA);

      const authState: AuthPopupState = { awaiting: false, requestedUrl: null, popup: null };
      authPopupStates.set(contents, authState);

      // In-page navigation to Google sign-in lands the provider page inside
      // the embedded webview, which Google rejects. Instead, re-open the same
      // URL as a genuine window.open popup *from the page itself* so
      // window.opener, the referrer and the user gesture are preserved — the
      // same shape as Claude's working Google popup.
      const openAuthInPopup = (event: Electron.Event, url: string): void => {
        if (!isAuthUrl(url)) return;
        event.preventDefault();
        logAuth(
          'intercept auth navigation | panel:', JSON.stringify(getContentsUrl(contents)),
          '| target:', JSON.stringify(url),
        );

        if (authState.popup && !authState.popup.isDestroyed()) {
          authState.popup.focus();
          return;
        }
        if (authState.awaiting) return;

        authState.awaiting = true;
        // Safety reset in case the popup is silently denied and
        // did-create-window never fires.
        setTimeout(() => { authState.awaiting = false; }, 10_000);

        // '_blank' always creates a fresh window. A stable name would make a
        // second click re-navigate an existing popup, which restarts the
        // provider's transaction while the first one is still in flight.
        const script =
          `(function () { try { return !!window.open(${JSON.stringify(url)}, ` +
          `'_blank', 'width=520,height=720'); } catch (e) { return false; } })()`;

        contents
          .executeJavaScript(script, true)
          .then((opened: boolean) => {
            if (!opened) {
              authState.awaiting = false;
              // Popup blocked for some reason — fall back to in-webview
              // navigation so the user is not left with a dead button.
              try {
                if (!contents.isDestroyed()) void contents.loadURL(url);
              } catch { /* webview may be gone */ }
            }
          })
          .catch(() => {
            authState.awaiting = false;
          });
      };

      contents.on('will-navigate', openAuthInPopup);
      contents.on('will-redirect', (event, url) => openAuthInPopup(event, url));
    }

    // Auth popups (window.open from a webview) must inherit the same session
    // and the same preload so the client identity carries over. The popup
    // keeps its real window.opener relationship, which OAuth flows rely on.
    contents.setWindowOpenHandler((details) => {
      const partition = getPartitionForContents(contents);
      if (!partition) return { action: 'allow' };

      // Remember what the page asked to open so the popup can be recovered
      // if it stays blank, and so auth attempts can be traced in the log.
      const authState = authPopupStates.get(contents);
      if (authState) authState.requestedUrl = details.url;
      logAuth(
        'window.open:', JSON.stringify(details.url),
        '| partition:', partition,
        '| features:', JSON.stringify(details.features),
      );

      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 720,
          autoHideMenuBar: true,
          webPreferences: {
            partition,
            nodeIntegration: false,
            contextIsolation: false, // needed so the preload runs in page context
            preload: getPreloadFilePath(),
          },
        },
      };
    });

    contents.on('did-create-window', (window) => {
      window.webContents.setUserAgent(APP_UA);

      const authState = authPopupStates.get(contents);
      if (!authState) return;

      monitorAuthPopup(contents, window, authState, authState.awaiting);
    });

    // Fallback association: some webview-created windows do not emit
    // did-create-window on the guest contents. Associate them via the opener
    // so the panel still learns about completed auth.
    if (contents.getType() === 'window') {
      setTimeout(() => {
        try {
          const opener = (contents as unknown as { opener?: Electron.WebContents }).opener;
          if (!opener) return;
          const authState = authPopupStates.get(opener);
          const popupWindow = BrowserWindow.fromWebContents(contents);
          if (authState && popupWindow) {
            monitorAuthPopup(opener, popupWindow, authState, authState.awaiting);
          }
        } catch { /* no opener — not an AI popup */ }
      }, 150);
    }
  });
}

/**
 * Watch an auth popup belonging to an AI webview. Once the popup has reached
 * the AI service the sign-in is done, so the panel is put back on the signed-in
 * app (or reloaded if it never left it). Popups that are closed before that do
 * not touch the panel — reloading an interrupted auth page starts the whole
 * login flow again. Intercepted popups are also closed automatically.
 */
function monitorAuthPopup(
  webviewContents: Electron.WebContents,
  popupWindow: BrowserWindow,
  state: AuthPopupState,
  wasIntercepted: boolean,
): void {
  if (monitoredAuthPopups.has(popupWindow.webContents)) return;
  monitoredAuthPopups.add(popupWindow.webContents);

  const requestedUrl = state.requestedUrl;
  state.requestedUrl = null;
  state.awaiting = false;
  if (wasIntercepted) state.popup = popupWindow;

  logAuth(
    'popup created | initial:', JSON.stringify(getContentsUrl(popupWindow.webContents)),
    '| requested:', JSON.stringify(requestedUrl),
    '| panel:', JSON.stringify(getContentsUrl(webviewContents)),
    '| intercepted:', wasIntercepted,
  );

  // Never navigate the popup ourselves. A second navigation of an OAuth
  // authorize URL mints a second transaction and overwrites the provider's
  // single-use state cookie, so the callback the provider is still holding no
  // longer matches — which is exactly how auth.openai.com answers
  // `invalid_state`. A freshly created popup reports an empty URL until its
  // first navigation commits, so "blank" is normal, not a failure. If the
  // popup really stays empty, the site's own script owns that decision; we
  // only record it.
  if (requestedUrl) {
    setTimeout(() => {
      try {
        if (popupWindow.isDestroyed()) return;
        const current = popupWindow.webContents.getURL();
        if (!current || current === 'about:blank') {
          logAuth('popup still blank — leaving it to the site:', requestedUrl);
        }
      } catch { /* ignore */ }
    }, 1500);
  }

  let refreshed = false;
  const refreshPanel = (reason: string): void => {
    if (refreshed) return;
    refreshed = true;
    try {
      if (webviewContents.isDestroyed()) return;
      const current = getContentsUrl(webviewContents);
      const home = AI_SERVICE_HOMES[getPartitionForContents(webviewContents) ?? ''] ?? null;
      logAuth('refresh webview:', reason, '| current:', JSON.stringify(current));

      if (current && !isAuthPageUrl(current)) {
        webviewContents.reload();
      } else if (home) {
        // The panel is still sitting on a provider/login page. Reloading it
        // would immediately start another login transaction — that is exactly
        // the open-close-open loop. Send it to the signed-in app instead.
        logAuth('loading service home instead of reloading auth page:', home);
        void webviewContents.loadURL(home).catch(() => { /* webview may be gone */ });
      } else {
        webviewContents.reload();
      }
    } catch { /* webview may be gone */ }
  };

  // Clean-up close for intercepted popups. It must never fire mid-redirect:
  // the popup usually lands on the AI service, starts one more navigation and
  // only then receives the response that completes the sign-in handoff.
  // Closing during that chain cancels it. So close only once the popup has
  // been quiet on an AI service page for a while, and re-arm on each new one.
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  const armClose = (): void => {
    if (!wasIntercepted) return;
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      try {
        if (!popupWindow.isDestroyed()) popupWindow.close();
      } catch { /* already gone */ }
    }, 4000);
  };

  let reachedService = false;

  popupWindow.webContents.on('did-start-navigation', (_event, url, _inPlace, isMainFrame) => {
    if (!isMainFrame) return;
    logAuth('popup nav start:', url);
    if (isAIServiceUrl(url)) {
      armClose();
    } else if (closeTimer) {
      // The popup left the service again (e.g. another auth hop) — never cut
      // that navigation off with a timer armed for the previous page.
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  });

  popupWindow.webContents.on('did-navigate', (_event, url) => {
    logAuth('popup navigated:', url);
    if (!isAIServiceUrl(url)) return;
    reachedService = true;

    // Auth finished. Intercepted popups are closed quietly below and refresh
    // the panel on close; site-created popups stay open, so refresh right away
    // once cookies have settled.
    if (!wasIntercepted) {
      setTimeout(() => refreshPanel('popup reached ' + url), 800);
    } else {
      armClose();
    }
  });

  // Some AI services write their session cookies from page JS after the
  // navigation commits. Give the completed page time to do that before the
  // popup is closed; closing too early leaves the shared session signed out.
  popupWindow.webContents.on('did-stop-loading', () => {
    const url = getContentsUrl(popupWindow.webContents);
    if (isAIServiceUrl(url)) {
      logAuth('popup loaded:', url);
      armClose();
    }
  });

  popupWindow.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) logAuth('popup FAILED:', code, description, url);
  });

  popupWindow.webContents.on('console-message', (_event, level, message) => {
    logAuth('popup console[' + level + ']:', message.slice(0, 300));
  });

  popupWindow.webContents.on('render-process-gone', (_event, gone) => {
    logAuth('popup renderer gone:', gone.reason);
  });

  popupWindow.on('closed', () => {
    if (closeTimer) clearTimeout(closeTimer);
    if (state.popup === popupWindow) state.popup = null;

    const panelUrl = getContentsUrl(webviewContents);
    const panelStuckOnAuthPage = wasIntercepted && isAuthPageUrl(panelUrl);
    if (!reachedService && !panelStuckOnAuthPage) {
      // Cancelled before the redirect back to the service. Leave the panel
      // alone: reloading it can restart the login flow. The one exception is
      // an intercepted popup whose opener is itself an auth page — send that
      // back to the service instead of leaving it parked on the login flow.
      logAuth('popup closed before reaching service — panel left untouched');
      return;
    }
    // Small delay: the network service commits the fresh session cookies
    // asynchronously, and reloading before they land leaves the panel signed
    // out even though the popup finished signing in.
    setTimeout(() => refreshPanel('popup closed after auth'), 800);
  });
}

/** Try to determine which AI partition a web-contents belongs to. */
function getPartitionForContents(contents: Electron.WebContents): string | null {
  // Walk up: if this contents IS a webview, check its session
  // If it's a window opened FROM a webview, check the opener
  for (const partition of AI_PARTITIONS) {
    const ses = session.fromPartition(partition);
    if (contents.session === ses) {
      return partition;
    }
  }

  // Check if the opener is in an AI session
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const opener = (contents as unknown as { opener?: Electron.WebContents }).opener;
    if (opener) {
      for (const partition of AI_PARTITIONS) {
        if (opener.session === session.fromPartition(partition)) {
          return partition;
        }
      }
    }
  } catch { /* no opener */ }

  // Fallback: check by URL
  try {
    const url = contents.getURL();
    if (url.includes('chatgpt.com') || url.includes('openai.com')) return 'persist:chatgpt';
    if (url.includes('gemini.google.com') || url.includes('accounts.google.com')) return 'persist:gemini';
    if (url.includes('claude.ai') || url.includes('anthropic.com')) return 'persist:claude';
  } catch { /* no URL yet */ }

  return null;
}


// ── 2. Webview preload ───────────────────────────────────────────────────────

function getPreloadContent(): string {
  // Only one guarantee: page JS sees the same User-Agent the network sends.
  // Everything else the preload used to patch (userAgentData brands, plugins,
  // WebGL vendor strings, window.chrome shims, permissions) is gone on purpose.
  // Those patches turned a consistent Electron client into a Chrome client that
  // was missing Chrome's internals — the exact shape accounts.google.com
  // rejects — and each one was an inconsistency of its own.
  return `// Auto-generated AI webview preload — do not edit manually
(function () {
  var UA = '${APP_UA}';
  var pin = function (prop, value) {
    try {
      Object.defineProperty(navigator, prop, {
        get: function () { return value; },
        configurable: true,
      });
    } catch (_) { /* ignore */ }
  };
  pin('userAgent', UA);
  pin('appVersion', UA.replace('Mozilla/', ''));
})();
`;
}

let preloadFileURL: string | null = null;
let preloadFilePath: string | null = null;

/** Get the raw file path (not URL) of the preload script. */
function getPreloadFilePath(): string {
  if (preloadFilePath) return preloadFilePath;
  preloadFilePath = join(app.getPath('userData'), 'ai-webview-preload.js');
  return preloadFilePath;
}

/** Write the webview preload to disk and return its file:// URL. */
export function writeWebviewPreload(): string {
  if (preloadFileURL) return preloadFileURL;

  const filePath = getPreloadFilePath();
  writeFileSync(filePath, getPreloadContent(), 'utf-8');
  preloadFileURL = pathToFileURL(filePath).href;
  return preloadFileURL;
}
