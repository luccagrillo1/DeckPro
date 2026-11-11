'use strict';
// Google sign-in for the Speaker Notes Drive picker (Google Picker API).
//
// Desktop-app OAuth: the sign-in page opens in the user's own browser and
// Google sends it back to this server on 127.0.0.1 (loopback redirect, PKCE).
// Scope is drive.file — DeckPro only ever sees the Docs the user picks.
// The refresh token lives in userData/google-auth.json, encrypted with
// Electron's safeStorage (the macOS Keychain) when it's available.
//
// Google Cloud keys come from userData/google-keys.json (Preferences), else a
// google-keys.json shipped next to this file, so a build can carry the
// church's keys and every Mac only has to sign in.

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const https  = require('https');

const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/drive.file'];

module.exports = function googleAuth(app, DATA_DIR) {
  const AUTH_FILE = path.join(DATA_DIR, 'google-auth.json');
  const KEYS_FILE = path.join(DATA_DIR, 'google-keys.json');
  const BUNDLED_KEYS = path.join(__dirname, 'google-keys.json');
  const pending = new Map(); // state → { verifier, redirectUri, at }
  let lastError = '';

  let safeStorage = null;
  try { const e = require('electron'); if (e && e.safeStorage) safeStorage = e.safeStorage; } catch (_) {}
  const canEncrypt = () => { try { return !!(safeStorage && safeStorage.isEncryptionAvailable()); } catch (_) { return false; } };

  const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
  const KEY_FIELDS = ['clientId', 'clientSecret', 'apiKey', 'appId'];
  const clean = k => Object.fromEntries(KEY_FIELDS.map(f => [f, String((k && k[f]) || '').trim()]));

  function keys() {
    const own = clean(readJson(KEYS_FILE));
    if (own.clientId) return { ...own, source: 'mac' };
    const shipped = clean(readJson(BUNDLED_KEYS));
    if (shipped.clientId) return { ...shipped, source: 'app' };
    return { ...own, source: '' };
  }
  const configured = k => !!(k.clientId && k.clientSecret && k.apiKey && k.appId);

  function loadAuth() {
    const raw = readJson(AUTH_FILE);
    if (!raw) return null;
    if (raw.enc) {
      if (!canEncrypt()) return null;
      try { return JSON.parse(safeStorage.decryptString(Buffer.from(raw.enc, 'base64'))); } catch (_) { return null; }
    }
    return raw.plain || null;
  }
  function saveAuth(a) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const body = canEncrypt()
      ? { enc: safeStorage.encryptString(JSON.stringify(a)).toString('base64') }
      : { plain: a }; // dev preview outside Electron only
    fs.writeFileSync(AUTH_FILE, JSON.stringify(body), { mode: 0o600 });
  }
  function clearAuth() { try { fs.unlinkSync(AUTH_FILE); } catch (_) {} }

  function postForm(url, form) {
    const body = new URLSearchParams(form).toString();
    return new Promise((resolve, reject) => {
      const r = https.request(url, { method: 'POST', timeout: 15000, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } }, res => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', d => { buf += d; });
        res.on('end', () => {
          let j = {};
          try { j = JSON.parse(buf || '{}'); } catch (_) {}
          if (res.statusCode >= 400) return reject(Object.assign(new Error(j.error_description || j.error || `Google returned ${res.statusCode}`), { code: j.error }));
          resolve(j);
        });
      });
      r.on('timeout', () => { r.destroy(); reject(new Error('Google sign-in timed out')); });
      r.on('error', reject);
      r.end(body);
    });
  }

  const emailFromIdToken = t => {
    try { return JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString('utf8')).email || ''; } catch (_) { return ''; }
  };

  // A fresh access token, refreshing it when it's within a minute of expiring.
  // null when this Mac isn't signed in (or Google revoked the sign-in).
  async function accessToken() {
    const k = keys();
    const a = loadAuth();
    if (!configured(k) || !a || !a.refreshToken) return null;
    if (a.accessToken && a.expiresAt > Date.now() + 60000) return a.accessToken;
    try {
      const j = await postForm('https://oauth2.googleapis.com/token', {
        client_id: k.clientId, client_secret: k.clientSecret, refresh_token: a.refreshToken, grant_type: 'refresh_token',
      });
      a.accessToken = j.access_token;
      a.expiresAt = Date.now() + (j.expires_in || 3600) * 1000;
      saveAuth(a);
      return a.accessToken;
    } catch (e) {
      if (e.code === 'invalid_grant') { clearAuth(); lastError = 'Google signed DeckPro out. Sign in again.'; }
      throw e;
    }
  }

  const status = () => {
    const k = keys();
    const a = loadAuth();
    return { ok: true, configured: configured(k), keysFrom: k.source, signedIn: !!(a && a.refreshToken), email: (a && a.email) || '', error: lastError };
  };

  app.get('/api/google/status', (req, res) => res.json(status()));

  // Keys entered in Preferences. The secret and API key are never sent back,
  // only whether they're set.
  app.get('/api/google/keys', (req, res) => {
    const k = keys();
    res.json({ ok: true, source: k.source, clientId: k.clientId, appId: k.appId, hasSecret: !!k.clientSecret, hasApiKey: !!k.apiKey });
  });
  app.post('/api/google/keys', (req, res) => {
    const cur = clean(readJson(KEYS_FILE));
    const next = { ...cur };
    for (const f of KEY_FIELDS) if (typeof req.body?.[f] === 'string' && (req.body[f].trim() || f === 'clientId' || f === 'appId')) next[f] = req.body[f].trim();
    if (req.body?.clear) { try { fs.unlinkSync(KEYS_FILE); } catch (_) {} clearAuth(); return res.json(status()); }
    if (next.clientId !== cur.clientId) clearAuth(); // a sign-in belongs to one client
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(KEYS_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
    res.json(status());
  });

  app.post('/api/google/signin', (req, res) => {
    const k = keys();
    if (!configured(k)) return res.json({ ok: false, error: 'Add the Google Cloud keys in Preferences → General → Speaker Notes first.' });
    const verifier = crypto.randomBytes(48).toString('base64url');
    const state = crypto.randomBytes(16).toString('hex');
    const port = req.socket.localPort;
    const redirectUri = `http://127.0.0.1:${port}/api/google/callback`;
    for (const [s, p] of pending) if (Date.now() - p.at > 10 * 60000) pending.delete(s);
    pending.set(state, { verifier, redirectUri, at: Date.now() });
    lastError = '';
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: k.clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '),
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      access_type: 'offline', prompt: 'consent', state,
    });
    res.json({ ok: true, url });
  });

  const page = (title, msg) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:15px -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:90vh;color:#222;background:#fafafa">
<div style="text-align:center;max-width:420px"><h2 style="margin:0 0 8px">${title}</h2><p style="color:#666">${msg}</p></div>`;

  app.get('/api/google/callback', async (req, res) => {
    const { code, state, error } = req.query;
    const p = pending.get(String(state || ''));
    if (!p) return res.status(400).send(page('Sign-in expired', 'Go back to DeckPro and click Sign in with Google again.'));
    pending.delete(String(state));
    if (error || !code) {
      lastError = error === 'access_denied' ? 'Google sign-in was cancelled.' : `Google sign-in failed (${error || 'no code'}).`;
      return res.send(page('Not signed in', `${lastError} You can close this tab.`));
    }
    try {
      const k = keys();
      const j = await postForm('https://oauth2.googleapis.com/token', {
        client_id: k.clientId, client_secret: k.clientSecret, code: String(code), code_verifier: p.verifier,
        redirect_uri: p.redirectUri, grant_type: 'authorization_code',
      });
      if (!j.refresh_token) throw new Error('Google did not hand back a sign-in DeckPro can keep.');
      saveAuth({ refreshToken: j.refresh_token, accessToken: j.access_token, expiresAt: Date.now() + (j.expires_in || 3600) * 1000, email: emailFromIdToken(j.id_token) });
      lastError = '';
      res.send(page('Signed in to DeckPro', 'You can close this tab and go back to DeckPro.'));
    } catch (e) {
      lastError = e.message;
      res.status(500).send(page('Sign-in failed', e.message));
    }
  });

  app.post('/api/google/signout', async (req, res) => {
    const a = loadAuth();
    clearAuth();
    if (a && a.refreshToken) postForm('https://oauth2.googleapis.com/revoke', { token: a.refreshToken }).catch(() => {});
    res.json(status());
  });

  // What the Picker needs in the page: a short-lived token + the public keys.
  app.get('/api/google/picker-token', async (req, res) => {
    try {
      const tok = await accessToken();
      if (!tok) return res.json({ ok: false, signedIn: false });
      const k = keys();
      res.json({ ok: true, accessToken: tok, apiKey: k.apiKey, appId: k.appId });
    } catch (e) { res.json({ ok: false, error: e.message }); }
  });

  return { accessToken, isSignedIn: () => { const a = loadAuth(); return !!(a && a.refreshToken && configured(keys())); } };
};
