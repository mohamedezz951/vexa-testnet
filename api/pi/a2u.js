// Vercel Serverless Function — Testnet only
// Route: POST /api/pi/a2u   body: { accessToken, uid }
//
// Sends a small App-to-User (A2U) Test-Pi reward to the signed-in Pioneer and
// completes it: the app wallet paying the user. It is the only payment path in
// the app; there is no User-to-App payment any more.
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
import { head as blobHeadRaw, put as blobPutRaw, del as blobDelRaw, list as blobListRaw } from '@vercel/blob';

// pi-backend is CommonJS with a default export; resolve the class across both
// module shapes so this file works whether Vercel keeps it ESM or bundles it.
const PiNetwork = (piBackend.default && piBackend.default.default) || piBackend.default || piBackend;

const AMOUNT = 0.01;
const MEMO = 'Vexa sign-in reward';

/* The wallets that were already paid before there was a durable ledger. Read
   from the Pi Testnet chain on 21 December 2026: the app wallet
   GAW5BHMXHNMRWATGKHNZPS3VICZD2UI6IXQAS4AEBG57LBKJ333VQA7V had sent exactly
   seven 0.01 Test-Pi rewards, to these seven wallets (five on 13 December, two
   on 20 December). They are paid for good: their keys are refused before any
   store is consulted, so a redeploy, a cold start or a missing Blob store can
   never pay one of them twice. */
const BACKFILL_WALLETS = [
  'GCSRZYIWJJ7S45GFOYZWRVN3SNREJRMCTZOLBXMRZO6WS4EQE3NEXWWR',
  'GBVNLTQPNOX2ASGQHNJBJPRYGPOWNY65ZSPBO2UNAJU22MFAHUO3P72B',
  'GD5Z6Y2QC5YAQTOTMLHPR6OT3HPHX443YJGRZYWUE65UTMTY4ULDX6AQ',
  'GBXDBPEG6Z5XLX7ZQBUQGXKYY4GOSEQQVLIE4F7E26AJBM7YHTU5DKRE',
  'GARGR3ZIEP7WUKK36DY74NDRL6A2WIQPG2EULULS7ZDUJJB7V2LIJF3O',
  'GCR6XB7JBBFTP2BQB7IQFZ3V55ERCKS5ZX6YETAF2EHNE7HYXZVHMCU2',
  'GAYTYVRMTKRBHMTH5BMI2MO6YNBXUXK2NDDND6FAQVWU6LR2WL2NZEL6'
];

/* The counter's cap. It is a number to show, never a rule that stops a
   payment: the gift keeps going to every new wallet however far past it the
   count runs, and the line says "completed" from the cap upward. */
function maxRewards() {
  const raw = Number.parseInt(clean(process.env.PI_REWARD_MAX) || '', 10);
  return Number.isFinite(raw) && raw > 0 && raw <= 50 ? raw : 5;
}

// One reward per Pi account, per running instance of this function. This is a
// small in-memory guard, not a database: it stops a double tap and a quick
// repeat, and it resets when Vercel starts a fresh instance. A real payout
// service would keep the uid/paymentId ledger in a database.
const paid = new Set();
const inFlight = new Set();
/* The wallets paid by this instance, counted once each: the primary key only,
   so a wallet and its uid alias cannot be counted twice. */
const paidWallets = new Set();

function clean(v) {
  // Env values have picked up invisible characters before (a U+200F at the
  // start of PI_SECRET_KEY broke fetch headers), so strip anything non-ASCII.
  return String(v || '').replace(/[^\x20-\x7E]/g, '').trim();
}

function cleanSeed(v) {
  // Same invisible-character strip, plus the wrapping quotes a pasted value
  // often carries. A wallet seed never contains a quote, so this only removes
  // paste debris.
  let s = clean(v);
  s = s.replace(/^["'`]+/, '').replace(/["'`]+$/, '').trim();
  return s;
}

// A pasted value arrives with formatting noise: line breaks instead of spaces,
// stray quotes, sometimes lowercased. These are the shapes worth trying, in
// order. Note that a real wallet seed is ONE token of 56 characters starting
// with S, not a word list, so the uppercase and space-joined variants only help
// a single-token value that was mangled; a word list still fails to derive.
function seedCandidates(raw) {
  const base = cleanSeed(raw);
  const collapsed = base.replace(/\s+/g, ' ');
  const joined = base.replace(/\s+/g, '');
  const out = [];
  [base, collapsed, joined].forEach(function (c) {
    if (!c) return;
    if (out.indexOf(c) < 0) out.push(c);
    const upper = c.toUpperCase();
    if (upper !== c && out.indexOf(upper) < 0) out.push(upper);
  });
  return out;
}

// The app wallet behind PI_WALLET_SEED: which candidate actually derives, and
// the public address it belongs to. Cached against a hash of the raw value, so
// the probe stays cheap and the seed is never stored or returned. Only the
// public address ever leaves this function.
let walletCache = null;
function resolveWallet(raw) {
  const key = createHash('sha256').update(String(raw || '')).digest('hex');
  if (walletCache && walletCache.key === key) return walletCache;
  let found = { key: key, seed: null, address: null };
  for (const candidate of seedCandidates(raw)) {
    try {
      const address = new PiNetwork('', candidate).myKeypair.publicKey();
      found = { key: key, seed: candidate, address: address };
      break;
    } catch (e) {}
  }
  walletCache = found;
  return found;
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
        return {
          ok: true,
          uid: String(data.uid),
          username: data.username || '',
          wallet: typeof data.wallet_address === 'string' ? data.wallet_address.trim() : ''
        };
      }
      last = { status: r.status, message: (data && (data.message || data.error)) || String(text).slice(0, 200) };
      if (r.status !== 401 && r.status !== 403) break;
    } catch (e) {
      last = { status: 0, message: String((e && e.message) || e).slice(0, 200) };
    }
  }
  return { ok: false, status: last.status, message: last.message };
}

// ---- one send at a time, and the payment id kept before it is submitted ----
// Pi's A2U flow is three calls: create the payment, submit the blockchain
// transaction, complete it. Two sends at once would race the app wallet, and
// losing the payment id between create and submit leaves a payment that can
// never be completed. So sends are serialised, and every payment id is
// recorded before its transaction is submitted. That record lives in memory
// only, like the paid list, and resets when the instance restarts.
let sendQueue = Promise.resolve();
function serialised(fn) {
  const run = sendQueue.then(fn, fn);
  sendQueue = run.then(function () {}, function () {});
  return run;
}

const ledger = new Map(); // paymentId -> { uid, txid, status, at }

function recordPayment(uid, paymentId, status, txid) {
  if (!paymentId) return;
  const prev = ledger.get(paymentId) || {};
  ledger.set(paymentId, {
    paymentId: paymentId,
    uid: uid,
    txid: txid || prev.txid || '',
    status: status,
    at: Date.now()
  });
}

// What the ledger already knows about this account: a finished reward, or a
// payment id that exists but whose transaction Pi has not confirmed completed.
function ledgerState(uid) {
  let completed = null;
  let pending = null;
  for (const entry of ledger.values()) {
    if (entry.uid !== uid) continue;
    if (entry.status === 'completed') completed = entry;
    else if (entry.status === 'created' || entry.status === 'submitted' || entry.status === 'unconfirmed') pending = entry;
  }
  return { completed: completed, pending: pending };
}

/* ---------- durable ledger: Vercel Blob when the project has a store ----------
   The lists above cannot keep the "one reward per account" promise: a cold
   start forgets them, so the same account could be paid twice. When the
   project has a Blob store (BLOB_READ_WRITE_TOKEN), the claim is decided by the
   store instead: a paid marker per account, and a short-lived pending marker so
   two taps in flight cannot both pay. The marker holds a hash of the account,
   the payment id and the txid, never the uid itself and never a wallet address.
   Without the token the function falls back to memory, and the readiness probe
   says which one is in force. */
const BLOB_PAID_PREFIX = 'vexa-rewards/paid/';
const BLOB_PENDING_PREFIX = 'vexa-rewards/pending/';
/* The uid key written alongside a wallet-keyed marker, so the same account is
   recognised whether Pi hands back a wallet address or not. Never counted. */
const BLOB_ALIAS_PREFIX = 'vexa-rewards/uid/';
const BLOB_PENDING_TTL_MS = 10 * 60 * 1000;
let blobAccess = null;

function ledgerToken() {
  /* A Vercel Blob store connected to the project sets BLOB_READ_WRITE_TOKEN.
     The Dalil testnet app keeps its store token in PI_REWARDS_READ_WRITE_TOKEN,
     so the same token can be copied here and both apps share one store, each
     under its own prefix. Either name turns the durable ledger on. */
  return clean(process.env.PI_REWARDS_READ_WRITE_TOKEN) || clean(process.env.BLOB_READ_WRITE_TOKEN);
}

/* A store connected to this project in the Vercel dashboard may be wired up
   either way: with a long-lived read-write token in BLOB_READ_WRITE_TOKEN (or
   the same value under PI_REWARDS_READ_WRITE_TOKEN, which is how the Dalil app
   keeps it), or with Vercel's OpenID Connect connection, which sets
   BLOB_STORE_ID and rotates VERCEL_OIDC_TOKEN itself. Either one turns the
   durable ledger on; the token is only passed to the SDK when it exists, so the
   OIDC route is used otherwise. */
function ledgerStoreId() {
  return clean(process.env.BLOB_STORE_ID);
}

function ledgerMode() {
  return (ledgerToken() || ledgerStoreId()) ? 'blob' : 'memory';
}

/* Pass a token only when there is one: an explicit empty token would stop the
   SDK from falling back to OIDC. */
function blobAuth(extra) {
  const out = Object.assign({}, extra || {});
  const token = ledgerToken();
  if (token) out.token = token;
  return out;
}

/* One reward per account is the rule. On testnet the owner needs to run the
   loop again and again while testing, so PI_REWARD_REPEAT_MINUTES opens a
   window: the ledger key gains the current window number, and the same account
   can claim once per window instead of once ever. Unset, the key has no window
   and the rule is one reward per account for good. Testnet only: the mainnet
   app has no reward endpoint at all. */
function repeatMinutes() {
  const raw = Number.parseInt(clean(process.env.PI_REWARD_REPEAT_MINUTES) || '', 10);
  return Number.isFinite(raw) && raw > 0 && raw <= 1440 ? raw : 0;
}

function accountKey(uid) {
  const window = repeatMinutes();
  const stamp = window ? ':' + Math.floor(Date.now() / (window * 60000)) : '';
  return createHash('sha256').update('uid:' + String(uid) + stamp).digest('hex').slice(0, 40);
}

/* The reward is one per wallet, which is what the chain shows and what the
   count is about. Pi's /me carries the wallet address when the Pioneer granted
   the wallet_address scope; when it does not, the account key stands in. */
function walletKey(address) {
  const window = repeatMinutes();
  const stamp = window ? ':' + Math.floor(Date.now() / (window * 60000)) : '';
  return createHash('sha256').update('w:' + String(address).toLowerCase() + stamp).digest('hex').slice(0, 40);
}

const BACKFILL_KEYS = new Set(BACKFILL_WALLETS.map(function (address) { return walletKey(address); }));

function isBlobNotFound(err) {
  if (!err) return false;
  return /NotFound/i.test(String(err.name || '')) ||
    /not_?found/i.test(String(err.code || '')) ||
    /does not exist|not found/i.test(String(err.message || ''));
}

async function blobHead(pathname) {
  try {
    return await blobHeadRaw(pathname, blobAuth());
  } catch (err) {
    if (isBlobNotFound(err)) return null;
    throw err;
  }
}

async function blobWrite(pathname, data, allowOverwrite) {
  const modes = blobAccess ? [blobAccess] : ['public', 'private'];
  let lastError = null;
  for (const access of modes) {
    try {
      const out = await blobPutRaw(pathname, JSON.stringify(data), blobAuth({
        access: access,
        allowOverwrite: Boolean(allowOverwrite),
        addRandomSuffix: false,
        contentType: 'application/json'
      }));
      blobAccess = access;
      return out;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('blob write failed');
}

async function blobRemove(pathname) {
  try {
    await blobDelRaw(pathname, blobAuth());
  } catch (err) {
    /* A cleanup failure must never change the payment result. */
  }
}

/* One claim per account, decided by the store rather than by this instance.
   Returns paid / pending / claimed (this request owns the slot). */
async function claimInBlob(key) {
  const paidPath = BLOB_PAID_PREFIX + key + '.json';
  const pendingPath = BLOB_PENDING_PREFIX + key + '.json';

  if (await blobHead(paidPath)) return { state: 'paid', key: key, paidPath: paidPath, pendingPath: pendingPath };

  const pending = await blobHead(pendingPath);
  if (pending) {
    const at = pending.uploadedAt instanceof Date ? pending.uploadedAt.getTime() : Date.parse(pending.uploadedAt || '');
    const age = Date.now() - at;
    if (Number.isFinite(age) && age < BLOB_PENDING_TTL_MS) {
      return { state: 'pending', key: key, paidPath: paidPath, pendingPath: pendingPath };
    }
    await blobWrite(pendingPath, { state: 'pending', at: new Date().toISOString(), takeover: true }, true);
    return { state: 'claimed', key: key, paidPath: paidPath, pendingPath: pendingPath };
  }

  try {
    await blobWrite(pendingPath, { state: 'pending', at: new Date().toISOString() }, false);
    return { state: 'claimed', key: key, paidPath: paidPath, pendingPath: pendingPath };
  } catch (err) {
    // Lost the race: someone else claimed between the two reads.
    if (await blobHead(paidPath)) return { state: 'paid', key: key, paidPath: paidPath, pendingPath: pendingPath };
    return { state: 'pending', key: key, paidPath: paidPath, pendingPath: pendingPath };
  }
}

async function markPaidInBlob(claim, body, state) {
  await blobWrite(claim.paidPath, {
    state: state || 'paid',
    at: new Date().toISOString(),
    paymentId: (body && body.paymentId) || '',
    txid: (body && body.txid) || '',
    amount: AMOUNT,
    network: 'testnet'
  }, true);
  await blobRemove(claim.pendingPath);
}

/* How many wallets have received the reward: the seven that were paid before
   the ledger existed, plus every paid marker in the store. Never clamped, so a
   count past the cap reads as it is (7 of 5, 15 of 5). */
async function paidWalletCount() {
  if (ledgerMode() === 'blob') {
    const listed = await blobListRaw(blobAuth({ prefix: BLOB_PAID_PREFIX, limit: 1000 }));
    const extra = (listed.blobs || []).filter(function (b) {
      const key = String(b.pathname || '').slice(BLOB_PAID_PREFIX.length).replace(/\.json$/, '');
      return !BACKFILL_KEYS.has(key);
    }).length;
    return BACKFILL_KEYS.size + extra;
  }
  const memory = Array.from(paidWallets).filter(function (k) { return !BACKFILL_KEYS.has(k); });
  return BACKFILL_KEYS.size + memory.length;
}

/* One line per attempt, so a claim that never pays can be found without
   reading the chain. The account is a short hash, not the uid. */
function logClaim(fields) {
  try {
    console.log(JSON.stringify(Object.assign({
      evt: 'reward_claim',
      at: new Date().toISOString(),
      ledger: ledgerMode()
    }, fields)));
  } catch (err) {
    /* Logging must never change the outcome. */
  }
}

async function sendReward(apiKey, walletSeed, uid, username, claimId) {
  const pi = new PiNetwork(apiKey, walletSeed);
  let paymentId = '';
  let txid = '';
  let step = 'create';
  try {
    // Paid to the uid the token belongs to. Pi resolves the recipient wallet
    // itself and returns it as to_address on the payment; the app never sends
    // or stores a wallet address of its own.
    paymentId = await pi.createPayment({
      amount: AMOUNT,
      memo: MEMO,
      metadata: { kind: 'signin_reward', app: 'vexa', network: 'testnet' },
      uid: uid
    });
    recordPayment(claimId, paymentId, 'created');

    step = 'submit';
    txid = await pi.submitPayment(paymentId);
    recordPayment(claimId, paymentId, 'submitted', txid);

    step = 'complete';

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
      return {
        status: 502,
        body: {
          error: 'complete_failed',
          paymentId: paymentId,
          txid: txid,
          message: 'The transaction was submitted but Pi did not confirm the payment as completed.'
        }
      };
    }

    recordPayment(claimId, paymentId, 'completed', txid);
    paid.add(claimId);
    return {
      status: 200,
      body: {
        paid: true,
        amount: AMOUNT,
        memo: MEMO,
        network: 'testnet',
        uid: uid,
        username: username,
        paymentId: paymentId,
        txid: txid,
        // Pi's own record of who received it, for the receipt
        to_address: (completed && completed.to_address) || '',
        status: (completed && completed.status) || 'completed'
      }
    };
  } catch (err) {
    const raw = String((err && (err.message || err)) || 'unknown');
    // Name the step and repeat Pi's own answer, so a failure says which call
    // was rejected and why instead of just "401". No key or seed goes in here.
    const piResponse = err && err.response;
    const piStatus = piResponse && piResponse.status;
    let piMessage = '';
    if (piResponse && piResponse.data) {
      const data = piResponse.data;
      piMessage = String(typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 300);
    }
    // A payment that was created keeps its id in the ledger, even when a later
    // step failed: the transaction may already be on the chain, so the safe
    // answer to a retry is the stored id, not a second payment.
    recordPayment(claimId, paymentId, paymentId ? 'unconfirmed' : 'failed', txid);
    // A bad seed fails at construction; that is a configuration problem, not a
    // payment problem, and it must not look like the user did something wrong.
    const config = /seed|checksum|Keypair|private/i.test(raw);
    return {
      status: config ? 503 : 502,
      body: {
        error: config ? 'wallet_config_error' : 'a2u_failed',
        step: step,
        pi_status: piStatus || undefined,
        pi_message: piMessage || undefined,
        paymentId: paymentId || undefined,
        txid: txid || undefined,
        message: raw.slice(0, 300)
      }
    };
  }
}

export default async function handler(req, res) {
  if (req.method === 'GET') {
    // Readiness probe: whether the reward can actually pay, from which wallet,
    // and what shape the stored seed has. Never the seed, any part of it, or
    // any of its words.
    const probeKey = clean(process.env.PI_API_KEY);
    const rawSeed = cleanSeed(process.env.PI_WALLET_SEED);
    const info = {
      endpoint: 'a2u',
      network: 'testnet',
      amount: AMOUNT,
      ready: false,
      wallet: null,
      words: rawSeed ? rawSeed.split(/\s+/).filter(Boolean).length : 0
    };
    if (rawSeed) {
      const wallet = resolveWallet(rawSeed);
      info.wallet = wallet.address;
      if (!wallet.address) {
        info.wallet_error = 'PI_WALLET_SEED does not derive a wallet';
        if (info.words > 1) {
          info.wallet_hint = 'the value is a word list; PI_WALLET_SEED needs the wallet key (one token starting with S)';
        } else if (/^G/.test(rawSeed)) {
          info.wallet_hint = 'the value starts with G, which is a wallet address; the seed is the matching S... key';
        } else {
          info.wallet_hint = 'the value is one token but not a valid wallet key';
        }
      }
    }
    info.ledger = ledgerMode();
    info.durable = info.ledger === 'blob';
    info.store = ledgerToken() ? 'token' : (ledgerStoreId() ? 'oidc' : 'none');
    info.repeat_window_minutes = repeatMinutes();
    info.maxRewards = maxRewards();
    try {
      info.paid = await paidWalletCount();
    } catch (err) {
      info.paid = null;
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
  // The access token is the only user information the client sends.
  const who = await verifyToken(apiKey, token);
  if (!who.ok) {
    return res.status(401).json({ error: 'pi_rejected', status: who.status, message: who.message });
  }
  const uid = who.uid;

  // An older build of the app also sent a uid. The token decides who is paid;
  // a uid that disagrees with it is refused, never trusted.
  if (body.uid && String(body.uid) !== uid) {
    return res.status(403).json({ error: 'uid_mismatch', message: 'The token does not belong to that uid.' });
  }

  // Only a verified user gets to hear about server configuration.
  const wallet = resolveWallet(process.env.PI_WALLET_SEED);
  if (!wallet.seed) {
    return res.status(503).json({
      error: 'not_configured',
      message: 'The app wallet seed is missing or does not derive a wallet, so the app cannot pay.'
    });
  }

  const mode = ledgerMode();
  const uidKey = accountKey(uid);
  const pioneerWallet = who.wallet || '';
  /* One reward per wallet: the wallet is what the chain counts and what the
     counter shows. The uid key is kept beside it so the same account is still
     recognised when Pi does not hand back an address. */
  const claimId = pioneerWallet ? walletKey(pioneerWallet) : uidKey;
  const user = claimId.slice(0, 12);
  let claim = null;

  /* The wallets paid before the durable ledger existed are refused first, so
     nothing about them depends on a store being present. */
  if (BACKFILL_KEYS.has(claimId) || (claimId !== uidKey && BACKFILL_KEYS.has(uidKey))) {
    logClaim({ user: user, outcome: 'already_paid', backfill: true });
    return res.status(409).json({
      error: 'already_paid',
      message: 'This Pi account already received its test reward.'
    });
  }

  if (mode === 'blob') {
    try {
      claim = await claimInBlob(claimId);
      if (claim.state !== 'paid' && await blobHead(BLOB_ALIAS_PREFIX + uidKey + '.json')) {
        /* This account was paid earlier, recorded under its uid as well. It is
           found whether or not Pi hands back an address this time. */
        claim = { state: 'paid' };
      }
    } catch (err) {
      logClaim({ user: user, outcome: 'ledger_error', detail: String((err && err.message) || err).slice(0, 160) });
      return res.status(503).json({
        error: 'ledger_unavailable',
        message: 'The reward ledger is not reachable right now, so no reward was sent. Try again in a moment.'
      });
    }
    if (claim.state === 'paid') {
      logClaim({ user: user, outcome: 'already_paid' });
      return res.status(409).json({
        error: 'already_paid',
        message: 'This Pi account already received its test reward.'
      });
    }
    if (claim.state === 'pending') {
      logClaim({ user: user, outcome: 'in_progress' });
      return res.status(409).json({
        error: 'in_progress',
        message: 'A reward for this Pi account is already being sent.'
      });
    }
  } else {
    const state = ledgerState(claimId);
    if (paid.has(claimId) || paid.has(uidKey) || state.completed) {
      logClaim({ user: user, outcome: 'already_paid', memory_only: true });
      return res.status(409).json({
        error: 'already_paid',
        message: 'This Pi account already received its test reward on this deployment.'
      });
    }
    if (inFlight.has(claimId) || inFlight.has(uidKey) || state.pending) {
      logClaim({ user: user, outcome: 'in_progress', memory_only: true });
      return res.status(409).json({
        error: 'in_progress',
        paymentId: (state.pending && state.pending.paymentId) || undefined,
        message: 'A reward for this Pi account is already being sent.'
      });
    }
  }

  inFlight.add(claimId);
  inFlight.add(uidKey);
  try {
    const out = await serialised(function () {
      return sendReward(apiKey, wallet.seed, uid, who.username, claimId);
    });
    const body = out.body || {};
    if (claim) {
      // A payment id that exists must never be forgotten: a retry has to answer
      // with that id instead of paying a second time.
      const paidNow = out.status === 200 && body.paid;
      if (paidNow || body.paymentId) {
        await markPaidInBlob(claim, body, paidNow ? 'paid' : 'unconfirmed').catch(function () {});
        if (claimId !== uidKey) {
          /* The same account, found next time by its uid alone. Not counted. */
          await blobWrite(BLOB_ALIAS_PREFIX + uidKey + '.json', { primary: claimId, at: new Date().toISOString() }, true).catch(function () {});
        }
      } else {
        await blobRemove(claim.pendingPath).catch(function () {});
      }
    }
    logClaim({
      user: user,
      outcome: (out.status === 200 && body.paid) ? 'paid' : 'failed',
      status: out.status,
      step: body.step,
      paymentId: body.paymentId || undefined,
      txid: body.txid || undefined,
      error: body.error || undefined
    });
    if (out.status === 200 && body.paid) {
      paid.add(uidKey);
      paidWallets.add(claimId);
    }
    return res.status(out.status).json(body);
  } finally {
    inFlight.delete(claimId);
    inFlight.delete(uidKey);
  }
}
