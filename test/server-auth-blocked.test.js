import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Drive one request through the proxy with the fleet forced into the given
// per-account states. The upstream must never be reached: no account is
// selectable, so the proxy answers by itself.
async function runWithStates(states, config = {}) {
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager(
    states.map((_, i) => ({
      name: `acct${i}`, type: 'oauth',
      accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000,
    })),
    0.98,
  );
  states.forEach((s, i) => {
    if (s.status) am.accounts[i].status = s.status;
    if (s.disabled) am.accounts[i].disabled = true;
  });

  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    ...config,
  });
  const proxyPort = await listen(proxy);

  try {
    const startedAt = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body, upstreamHits, elapsedMs: Date.now() - startedAt };
  } finally {
    proxy.close();
    upstream.close();
  }
}

// `error` is reserved for a genuine auth rejection on refresh, so an all-errored
// fleet cannot recover by waiting. Reporting 429 "retry in Ns" sends Claude Code
// into a retry loop that can never succeed; the cause and the fix must be stated.
test('every account errored on auth reports 401, not a misleading 429', async () => {
  const { status, body, upstreamHits } = await runWithStates([
    { status: 'error' },
    { status: 'error' },
  ]);
  assert.equal(status, 401);
  assert.equal(body.error.type, 'authentication_error');
  assert.match(body.error.message, /need re-authentication/);
  assert.match(body.error.message, /acct0, acct1/);
  assert.match(body.error.message, /teamclaude login/);
  assert.equal(upstreamHits, 0);
});

// The whole point of the branch ordering: holdSeconds must not park a request
// that no amount of waiting can serve.
test('an auth-blocked fleet answers immediately even with holdSeconds set', async () => {
  const { status, elapsedMs } = await runWithStates(
    [{ status: 'error' }],
    { holdSeconds: 120 },
  );
  assert.equal(status, 401);
  assert.ok(elapsedMs < 5000, `expected an immediate answer, waited ${elapsedMs}ms`);
});

// Quota exhaustion DOES recover by waiting, so it must keep its 429 — but the
// dead account is named, or the operator waits for a recovery that needs a
// re-login to happen at all.
test('a mixed fleet keeps its 429 and names the accounts needing re-login', async () => {
  const { status, body } = await runWithStates([
    { status: 'error' },
    { status: 'exhausted' },
  ]);
  assert.equal(status, 429);
  assert.equal(body.error.type, 'rate_limit_error');
  assert.match(body.error.message, /also need re-login: acct0/);
});

// A disabled account is an operator decision, not an auth failure, so it must not
// dilute the all-errored check into a 429.
test('disabled accounts do not mask an otherwise auth-blocked fleet', async () => {
  const { status, body } = await runWithStates([
    { status: 'error' },
    { status: 'active', disabled: true },
  ]);
  assert.equal(status, 401);
  assert.match(body.error.message, /acct0/);
  assert.doesNotMatch(body.error.message, /acct1/);
});

// Guard the `selectable.length > 0` condition: an empty fleet is a configuration
// problem, not a credential one, and must not claim tokens were rejected.
test('an empty fleet still reports 429, not an auth error', async () => {
  const { status, body } = await runWithStates([]);
  assert.equal(status, 429);
  assert.equal(body.error.type, 'rate_limit_error');
});
