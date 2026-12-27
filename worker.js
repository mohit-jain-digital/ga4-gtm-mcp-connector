/**
 * MNCL Google MCP (Tag Manager + Analytics) - Cloudflare Worker with password sign-in
 *
 * NOTHING TO EDIT IN THIS FILE. Add these three in Cloudflare instead:
 * your Worker > Settings > Variables and Secrets > Add > type "Secret"
 *
 *   SCRIPT_URL      your Apps Script web app URL (ends in /exec, without ?key)
 *   SCRIPT_KEY      the key printed by setup / newKey in Apps Script (only the part after "?key=")
 *   LOGIN_PASSWORD  a password you choose, at least 16 characters
 *
 * Changing LOGIN_PASSWORD or SCRIPT_KEY signs everyone out immediately.
 */
const CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
const CODE_SECONDS = 120;             // time to finish the sign-in
const ACCESS_SECONDS = 3600;          // Claude renews this by itself
const LOGIN_SECONDS = 30 * 24 * 3600; // the password is asked for again after 30 days

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const problem = setupProblem(env);

    if (path === '/') return new Response(problem || 'MNCL Google MCP is running. Password sign-in is on.');
    if (problem) return json({ error: 'server_error', error_description: problem }, 500);

    if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: origin + '/mcp', authorization_servers: [origin], bearer_methods_supported: ['header'] });
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: origin,
        authorization_endpoint: origin + '/authorize',
        token_endpoint: origin + '/token',
        registration_endpoint: origin + '/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none']
      });
    }
    if (path === '/register' && request.method === 'POST') return register(request);
    if (path === '/authorize' && request.method === 'GET') return showLogin(url.searchParams);
    if (path === '/authorize' && request.method === 'POST') return checkLogin(request, env, origin);
    if (path === '/token' && request.method === 'POST') return token(request, env, origin);
    if (path === '/mcp') return mcp(request, env, origin);
    return new Response('Not found', { status: 404 });
  }
};

function setupProblem(env) {
  if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test((env.SCRIPT_URL || '').trim())) return 'Setup: SCRIPT_URL is missing or does not end in /exec.';
  if (!/^[0-9a-f]{64}$/.test((env.SCRIPT_KEY || '').trim())) return 'Setup: SCRIPT_KEY is missing or incomplete. Paste only the part after ?key=';
  if ((env.LOGIN_PASSWORD || '').length < 16) return 'Setup: LOGIN_PASSWORD is missing or shorter than 16 characters.';
  return '';
}

/* ---------------------------------- Sign-in ---------------------------------- */

async function register(request) {
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'invalid_client_metadata' }, 400); }
  const uris = body && body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every(u => CALLBACKS.includes(u))) {
    return json({ error: 'invalid_redirect_uri', error_description: 'Only Claude can connect here.' }, 400);
  }
  return json({
    client_id: 'claude', redirect_uris: uris, token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code']
  }, 201);
}

function requestError(p) {
  if (p.get('client_id') !== 'claude' || !CALLBACKS.includes(p.get('redirect_uri'))) return 'This sign-in did not come from Claude.';
  if (p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256' ||
      !/^[A-Za-z0-9_-]{43}$/.test(p.get('code_challenge') || '')) return 'This sign-in request is incomplete. Start again from Claude.';
  return '';
}

function showLogin(p, message) {
  const bad = requestError(p);
  if (bad) return page('<p>' + esc(bad) + '</p>', 400);
  const hidden = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state']
    .filter(k => p.get(k) !== null)
    .map(k => '<input type="hidden" name="' + k + '" value="' + esc(p.get(k)) + '">').join('');
  return page(
    '<p>Claude is asking for access to MNCL\'s Tag Manager and Analytics. You will be sent back to <b>' + esc(new URL(p.get('redirect_uri')).hostname) + '</b>.</p>' +
    '<p>Continue only if you started this from Claude yourself.</p>' +
    (message ? '<p class="err" role="alert">' + esc(message) + '</p>' : '') +
    '<form method="post" action="/authorize">' + hidden +
    '<p>This is MNCL\'s own page, not a Google sign-in. <b>Do not enter your Google password.</b></p>' +
    '<label for="pw">Connector password</label>' +
    '<input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>' +
    '<button type="submit">Allow access</button></form>', message ? 401 : 200);
}

async function checkLogin(request, env, origin) {
  let p;
  try { p = new URLSearchParams(await request.text()); } catch (e) { return page('<p>Could not read the form.</p>', 400); }
  const bad = requestError(p);
  if (bad) return page('<p>' + esc(bad) + '</p>', 400);
  if (!(await same(p.get('password') || '', env.LOGIN_PASSWORD))) {
    await new Promise(r => setTimeout(r, 1500));
    return showLogin(p, 'Wrong password. Try again.');
  }
  const code = await sign(env, { t: 'code', o: origin, r: p.get('redirect_uri'), c: p.get('code_challenge'), e: now() + CODE_SECONDS });
  const back = new URL(p.get('redirect_uri'));
  back.searchParams.set('code', code);
  if (p.get('state') !== null) back.searchParams.set('state', p.get('state'));
  return new Response(null, { status: 302, headers: { Location: back.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

async function token(request, env, origin) {
  const p = new URLSearchParams(await request.text());
  let loginEnds;
  if (p.get('grant_type') === 'authorization_code') {
    const c = await verify(env, p.get('code'), 'code', origin);
    const challenge = b64(await crypto.subtle.digest('SHA-256', bytes(p.get('code_verifier') || '')));
    if (!c || c.r !== p.get('redirect_uri') || c.c !== challenge) return json({ error: 'invalid_grant' }, 400);
    loginEnds = now() + LOGIN_SECONDS;
  } else if (p.get('grant_type') === 'refresh_token') {
    const r = await verify(env, p.get('refresh_token'), 'refresh', origin);
    if (!r) return json({ error: 'invalid_grant' }, 400);
    loginEnds = r.e; // renewing never extends the 30 days
  } else {
    return json({ error: 'unsupported_grant_type' }, 400);
  }
  const accessEnds = Math.min(now() + ACCESS_SECONDS, loginEnds);
  return json({
    access_token: await sign(env, { t: 'access', o: origin, e: accessEnds }),
    token_type: 'Bearer',
    expires_in: accessEnds - now(),
    refresh_token: await sign(env, { t: 'refresh', o: origin, e: loginEnds })
  });
}

/* ------------------------- Pass requests to Apps Script ------------------------ */

async function mcp(request, env, origin) {
  const auth = /^Bearer (.+)$/i.exec(request.headers.get('Authorization') || '');
  if (!auth || !(await verify(env, auth[1], 'access', origin))) {
    return json({ error: 'invalid_token' }, 401, {
      'WWW-Authenticate': 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"'
    });
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });

  const body = await request.text();
  let msg;
  try { msg = JSON.parse(body); } catch (e) { return fail(null, -32700, 'Could not read the request.', 400); }
  const id = msg && msg.id !== undefined ? msg.id : null;
  if (!Array.isArray(msg) && id === null) return new Response(null, { status: 202 });

  const script = env.SCRIPT_URL.trim();
  let text;
  try {
    let res = await fetch(script + '?key=' + env.SCRIPT_KEY.trim(), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'manual'
    });
    if (res.status >= 300 && res.status < 400) {
      const next = new URL(res.headers.get('Location'), script);
      if (next.protocol !== 'https:' || next.hostname !== 'script.googleusercontent.com') {
        return fail(id, -32000, 'Google asked for a sign-in. In Apps Script, set the deployment access to "Anyone".', 502);
      }
      res = await fetch(next.toString());
    }
    text = await res.text();
  } catch (e) {
    return fail(id, -32000, 'Could not reach the Apps Script.', 502);
  }
  if (!text) return new Response(null, { status: 202 });
  let answer;
  try { answer = JSON.parse(text); } catch (e) {
    return fail(id, -32000, 'The Apps Script returned an error page. Check that it is deployed with access "Anyone" and that setup was run.', 502);
  }
  if (answer.error && answer.error.code === -32001) {
    return fail(id, -32000, 'SCRIPT_KEY in Cloudflare does not match the key in Apps Script.', 502);
  }
  return json(answer);
}

/* ---------------------------------- Helpers ----------------------------------- */

function now() { return Math.floor(Date.now() / 1000); }
function bytes(s) { return new TextEncoder().encode(s); }
function b64(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64(s) { return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)); }

function signingKey(env) {
  return crypto.subtle.importKey('raw', bytes(env.SCRIPT_KEY.trim() + '|' + env.LOGIN_PASSWORD),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function sign(env, data) {
  const part = b64(bytes(JSON.stringify(data)));
  return part + '.' + b64(await crypto.subtle.sign('HMAC', await signingKey(env), bytes(part)));
}

async function verify(env, value, type, origin) {
  try {
    const [part, sig, extra] = String(value || '').split('.');
    if (!sig || extra !== undefined) return null;
    if (!(await crypto.subtle.verify('HMAC', await signingKey(env), unb64(sig), bytes(part)))) return null;
    const d = JSON.parse(new TextDecoder().decode(unb64(part)));
    return d.t === type && d.o === origin && d.e > now() ? d : null;
  } catch (e) { return null; }
}

async function same(a, b) {
  const [x, y] = (await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', bytes(s))))).map(h => new Uint8Array(h));
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function page(inner, status) {
  return new Response('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>MNCL marketing data connector</title><style>body{font:16px/1.5 system-ui,sans-serif;background:#eef5f4;color:#12303a;margin:0;padding:24px}' +
    'main{max-width:400px;margin:8vh auto;background:#fff;padding:28px;border-radius:12px;border-top:5px solid #14806a}h1{font-size:21px;margin:0 0 12px}' +
    'label{display:block;font-weight:600;margin:18px 0 6px}input[type=password]{width:100%;box-sizing:border-box;font-size:16px;padding:11px;border:1px solid #7c959c;border-radius:8px}' +
    'button{width:100%;margin-top:16px;padding:12px;font-size:16px;font-weight:600;color:#fff;background:#0f5f8a;border:0;border-radius:8px;cursor:pointer}' +
    '.err{color:#a31515;font-weight:600}</style></head><body><main><h1>MNCL marketing data connector</h1>' + inner + '</main></body></html>', {
    status: status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai https://claude.com; frame-ancestors 'none'; base-uri 'none'"
    }
  });
}

function json(o, status, headers) {
  return new Response(JSON.stringify(o), {
    status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, headers || {})
  });
}
function fail(id, code, message, status) { return json({ jsonrpc: '2.0', id, error: { code, message } }, status); }
