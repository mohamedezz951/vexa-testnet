// Vercel Serverless Function — Testnet only
// Route: POST /api/pi/a2u   body: { accessToken, uid }
//
// Sends a small App-to-User (A2U) Test-Pi reward to the signed-in Pioneer and
// completes it. This is the app wallet paying the user, the opposite direction
// from /api/pi/approve + /api/pi/complete (which take a User-to-App payment).
//
// Env:
//   PI_API_KEY      Server API key of the Testnet app (same value the other
//                   /api/pi routes use).
//   PI_WALLET_SEED  Private seed of the app wallet (starts with S). Server-side
//                   only. Never sent to the browser.
//
// Pi docs: A2U is Testnet-only. The flow is POST /v2/payments, then submit the
// blockchain transaction from the app wallet, then POST /payments/{id}/complete.
// pi-backend (the official Node SDK) does those three steps.

import * as piBackend from 'pi-backend';
import { createHash } from 'node:crypto';

// pi-backend is CommonJS with a default export; resolve the class across both
// module shapes so this file works whether Vercel keeps it ESM or bundles it.
const PiNetwork = (piBackend.default && piBackend.default.default) || piBackend.default || piBackend;

const AMOUNT = 0.01;
const MEMO = 'Vexa lesson reward';

// One reward per Pi account, per running instance of this function. This is a
// small in-memory guard, not a database: it stops a double tap and a quick
// repeat, and it resets when Vercel starts a fresh instance. A real payout
// service would keep the uid/paymentId ledger in a database.
const paid = new Set();
const inFlight = new Set();

function clean(v) {
  // Env values have picked up invisible characters before (a U+200F at the
  // start of PI_SECRET_KEY broke fetch headers), so strip anything non-ASCII.
  return String(v || '').replace(/[^\x20-\x7E]/g, '').trim();
}

function cleanSeed(v) {
  // Same invisible-character strip, plus the wrapping quotes a pasted value
  // often carries. A wallet seed never contains a quote, so this only removes
  // paste debris; a value that is genuinely wrong still fails to derive.
  let s = clean(v);
  s = s.replace(/^["'`]+/, '').replace(/["'`]+$/, '').trim();
  return s;
}

// The app wallet address behind PI_WALLET_SEED, derived once per running
// instance and cached against a hash of the seed. Only the public address is
// ever kept or returned: never the seed, its length or any part of it.
let walletCache = null;
function walletAddress(seed) {
  const key = createHash('sha256').update(seed).digest('hex');
  if (walletCache && walletCache.key === key) return walletCache.address;
  try {
    const address = new PiNetwork('', seed).myKeypair.publicKey();
    walletCache = { key: key, address: address };
    return address;
  } catch (e) {
    return null;
  }
}

async function verifyToken(apiKey, token) {
  const attempts = [
    { Authorization: 'Key ' + apiKey, 'X-Access-Token': token },
    { Authorization: 'Bearer ' + token, 'X-Api-Key': apiKey }
  ];
  let last = { status: 0, message: '' };
  for (const headers of attempts) {
    try {
      const r = await fetch('https://api.minepi.com/v2/me', { headers });
      const text = await r.text();
      let data = null;
      try { data = JSON.parse(text); } catch (e) {}
      if (r.ok && data && data.uid) {
        return { ok: true, uid: String(data.uid), username: data.username || '' };
      }
      last = { status: r.status, message: (data && (data.message || data.error)) || String(text).slice(0, 200) };
      if (r.status !== 401 && r.status !== 403) break;
    } catch (e) {
      last = { status: 0, message: String((e && e.message) || e).slice(0, 200) };
    }
  }
  return { ok: false, status: last.status, message: last.message };
}

export default async function handler(req, res) {
  if (req.method === 'GET') {
    // Readiness probe: says whether the reward can actually pay, and which
    // wallet it would pay from, without spending anything. The address is the
    // app wallet's public key, already visible on-chain; the seed stays here.
    const probeKey = clean(process.env.PI_API_KEY);
    const probeSeed = cleanSeed(process.env.PI_WALLET_SEED);
    const info = { endpoint: 'a2u', network: 'testnet', amount: AMOUNT, ready: false, wallet: null };
    if (probeSeed) {
      info.wallet = walletAddress(probeSeed);
      if (!info.wallet) {
        // Say which kind of mistake it is, without echoing the value, any part
        // of it or its length.
        info.wallet_error = 'PI_WALLET_SEED is not a valid wallet seed';
        if (/\s/.test(probeSeed)) info.wallet_hint = 'the value contains spaces, so it looks like a word list rather than the wallet key';
        else if (/^G/.test(probeSeed)) info.wallet_hint = 'the value starts with G, which is a wallet address; the seed is the matching S... key';
      }
    }
    info.ready = !!(probeKey && info.wallet);
    return res.status(200).json(info);
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const apiKey = clean(process.env.PI_API_KEY);
  if (!apiKey) {
    return res.status(503).json({ error: 'not_configured', message: 'PI_API_KEY is not set on this deployment' });
  }
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body || '{}'); } catch (e) { body = {}; }
  }
  body = body || {};

  const token = body.accessToken;
  if (!token || typeof token !== 'string') {
    return res.status(401).json({ error: 'missing_access_token', message: 'A Pi access token is required.' });
  }

  // Never pay on the word of the client: ask Pi who this token belongs to.
  const who = await verifyToken(apiKey, token);
  if (!who.ok) {
    return res.status(401).json({ error: 'pi_rejected', status: who.status, message: who.message });
  }
  const uid = who.uid;

  if (body.uid && String(body.uid) !== uid) {
    return res.status(403).json({ error: 'uid_mismatch', message: 'The token does not belong to that uid.' });
  }

  // Only a verified user gets to hear about server configuration.
  const walletSeed = cleanSeed(process.env.PI_WALLET_SEED);
  if (!walletSeed) {
    return res.status(503).json({
      error: 'not_configured',
      message: 'PI_WALLET_SEED is not set on this deployment, so the app wallet cannot pay.'
    });
  }

  if (paid.has(uid)) {
    return res.status(409).json({
      error: 'already_paid',
      message: 'This Pi account already received its test reward on this deployment.'
    });
  }
  if (inFlight.has(uid)) {
    return res.status(409).json({
      error: 'in_progress',
      message: 'A reward for this Pi account is already being sent.'
    });
  }

  inFlight.add(uid);
  let paymentId = '';
  try {
    const pi = new PiNetwork(apiKey, walletSeed);
    paymentId = await pi.createPayment({
      amount: AMOUNT,
      memo: MEMO,
      metadata: { kind: 'lesson_reward', app: 'vexa', network: 'testnet' },
      uid: uid
    });

    const txid = await pi.submitPayment(paymentId);

    // pi-backend's completePayment swallows API errors, so confirm the payment
    // is actually completed instead of trusting the call.
    let completed = null;
    try { completed = await pi.completePayment(paymentId, txid); } catch (e) {}
    if (!completed) {
      try {
        const after = await pi.getPayment(paymentId);
        completed = after && after.status === 'completed' ? after : null;
      } catch (e) {}
    }
    if (!completed) {
      return res.status(502).json({
        error: 'complete_failed',
        paymentId: paymentId,
        txid: txid,
        message: 'The transaction was submitted but Pi did not confirm the payment as completed.'
      });
    }

    paid.add(uid);
    return res.status(200).json({
      paid: true,
      amount: AMOUNT,
      memo: MEMO,
      network: 'testnet',
      uid: uid,
      username: who.username,
      paymentId: paymentId,
      txid: txid,
      status: (completed && completed.status) || 'completed'
    });
  } catch (err) {
    const raw = String((err && (err.message || err)) || 'unknown');
    // A bad seed fails at construction; that is a configuration problem, not a
    // payment problem, and it must not look like the user did something wrong.
    const config = /seed|checksum|Keypair|private/i.test(raw);
    return res.status(config ? 503 : 502).json({
      error: config ? 'wallet_config_error' : 'a2u_failed',
      paymentId: paymentId || undefined,
      message: raw.slice(0, 300)
    });
  } finally {
    inFlight.delete(uid);
  }
}
