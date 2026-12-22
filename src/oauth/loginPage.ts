import type { Response } from 'express';

import type { ProviderFactory } from '../providers/types.js';

export interface SignInPageOptions {
  /** Sealed authorization request, carried through the picker and posted back with the form. */
  request: string;
  /** Where the browser goes after a successful sign-in. Shown to the user. */
  redirectUri: string;
  clientName?: string;
  /** Every source on offer, for the picker. */
  sources: readonly ProviderFactory[];
  /** The chosen source: shows its sign-in form. Undefined shows the source picker. */
  source?: ProviderFactory;
  username?: string;
  error?: string;
}

/** Sends the source picker or sign-in form with headers that stop framing, caching and leaks. */
export function sendSignInPage(res: Response, status: number, options: SignInPageOptions): void {
  const redirect = new URL(options.redirectUri);
  setPageHeaders(res, formActionSource(redirect));
  res.status(status).type('html').send(renderSignInPage(options));
}

/** Sends a plain message page (expired link, rate limited...). */
export function sendMessagePage(res: Response, status: number, title: string, message: string) {
  setPageHeaders(res);
  res
    .status(status)
    .type('html')
    .send(page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`));
}

/**
 * The CSP source that lets the sign-in form redirect to `redirect`. CSP has no syntax for IPv6
 * hosts, so browsers ignore `http://[::1]:1234` and Chrome then blocks the redirect. Allow the
 * scheme instead: the redirect itself only ever goes to the URI sealed in the request.
 */
function formActionSource(redirect: URL): string {
  return redirect.hostname.startsWith('[') ? redirect.protocol : redirect.origin;
}

function setPageHeaders(res: Response, redirectSource?: string): void {
  // form-action must allow the redirect target too: browsers apply it to the redirect after POST.
  const formAction = redirectSource === undefined ? "'self'" : `'self' ${redirectSource}`;
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; ` +
      "frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

export function renderSignInPage(options: SignInPageOptions): string {
  const redirect = new URL(options.redirectUri);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname);
  const destination = loopback
    ? `<p class="warn">You're signing in to an app on <strong>this computer</strong> ` +
      `(${escapeHtml(redirect.host)}), such as Claude Code. Only continue if you started this ` +
      `from that app just now.</p>`
    : `<p>After you sign in, you'll go back to <strong>${escapeHtml(redirect.hostname)}</strong>` +
      `${options.clientName === undefined ? '' : ` (${escapeHtml(options.clientName)})`}.</p>`;
  const error =
    options.error === undefined
      ? ''
      : `<p class="error" role="alert">${escapeHtml(options.error)}</p>`;
  const request = `<input type="hidden" name="request" value="${escapeHtml(options.request)}">`;

  const { source } = options;
  if (source === undefined) {
    // Labels and values come from the registry, never from the request.
    const choices = options.sources
      .map(
        (factory, index) =>
          `<label class="choice"><input type="radio" name="source" ` +
          `value="${escapeHtml(factory.source)}"${index === 0 ? ' checked' : ''}> ` +
          `${escapeHtml(factory.displayName)}</label>`,
      )
      .join('\n  ');
    return page(
      'Connect your energy data',
      `<h1>Connect your energy data</h1>
<p>Give read-only access to your smart meter data. Choose where your data comes from.</p>
${destination}
${error}
<form method="get" action="login">
  ${request}
  ${choices}
  <button type="submit">Continue</button>
</form>`,
    );
  }

  const form = source.loginForm;
  return page(
    `Sign in to ${source.displayName}`,
    `<h1>Sign in to ${escapeHtml(source.displayName)}</h1>
<p>Give read-only access to your smart meter data. ${escapeHtml(form.intro)}</p>
${destination}
${error}
<form method="post" action="login" autocomplete="on">
  ${request}
  <input type="hidden" name="source" value="${escapeHtml(source.source)}">
  <label for="username">${escapeHtml(form.usernameLabel)}</label>
  <input id="username" name="username" type="${form.usernameType}" autocomplete="username" required
    maxlength="320" value="${escapeHtml(options.username ?? '')}">
  <label for="password">${escapeHtml(form.passwordLabel)}</label>
  <input id="password" name="password" type="password" autocomplete="current-password"
    required maxlength="256">
  <button type="submit">Sign in</button>
</form>
<p class="small">Your password is checked with ${escapeHtml(source.displayName)}, then kept only
inside encrypted tokens held by the app you're connecting. This server doesn't store it.</p>`,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; --bg: #f5f5f7; --card: #fff; --fg: #1d1d1f; --muted: #6e6e73;
    --accent: #0071e3; --border: #d2d2d7; --error: #c9252d; --warn-bg: #fff4ce; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #000; --card: #1c1c1e; --fg: #f5f5f7; --muted: #98989d; --accent: #2997ff;
      --border: #38383a; --error: #ff6961; --warn-bg: #3a3000; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px;
    background: var(--bg); color: var(--fg);
    font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  main { width: 100%; max-width: 420px; background: var(--card); border-radius: 16px;
    padding: 28px; box-shadow: 0 2px 16px rgb(0 0 0 / 8%); }
  h1 { font-size: 1.4rem; margin: 0 0 12px; }
  p { margin: 0 0 14px; }
  a { color: var(--accent); }
  label { display: block; font-weight: 600; margin: 14px 0 6px; font-size: 0.95rem; }
  input { width: 100%; padding: 11px 12px; font: inherit; color: inherit; background: transparent;
    border: 1px solid var(--border); border-radius: 10px; }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  button { width: 100%; margin-top: 20px; padding: 12px; font: inherit; font-weight: 600;
    color: #fff; background: var(--accent); border: 0; border-radius: 10px; cursor: pointer; }
  .error { color: var(--error); font-weight: 600; }
  .choice { display: flex; gap: 10px; align-items: center; font-weight: 400; margin: 10px 0;
    padding: 12px; border: 1px solid var(--border); border-radius: 10px; }
  .choice input { width: auto; }
  .warn { background: var(--warn-bg); padding: 10px 12px; border-radius: 10px; }
  .small { color: var(--muted); font-size: 0.85rem; margin: 18px 0 0; }
</style>
</head>
<body><main>
${body}
</main></body>
</html>
`;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
