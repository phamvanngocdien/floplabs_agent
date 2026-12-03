/**
 * Tiện ích dùng chung: kết nối blockchain, HTTP JSON, ví Ed25519 và quy đổi FLOP
 */
const { ApiPromise, WsProvider } = require('@polkadot/api');
const { Keyring } = require('@polkadot/keyring');
const { cryptoWaitReady } = require('@polkadot/util-crypto');
const config = require('./config');

async function connect(url = config.network.rpcWebSocket, timeoutMs = config.network.rpcTimeoutMs, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const provider = new WsProvider(url, false);
    let timer;
    let initTimer;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Hết thời gian kết nối RPC (${timeoutMs / 1000}s): ${url}`)), timeoutMs);
        provider.on('connected', resolve);
        provider.on('error', () => {});
        provider.connect().catch(reject);
      });
      const api = await Promise.race([
        ApiPromise.create({ provider, noInitWarn: true }),
        new Promise((_, rej) => { initTimer = setTimeout(() => rej(new Error('Timeout init ApiPromise')), timeoutMs); })
      ]);
      clearTimeout(timer);
      clearTimeout(initTimer);
      return api;
    } catch (e) {
      clearTimeout(timer);
      clearTimeout(initTimer);
      lastErr = e;
      try { await provider.disconnect(); } catch {}
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 600 * attempt));
      }
    }
  }
  throw lastErr;
}

function checkGenesis(api, expected = config.network.genesisHash) {
  const actual = api?.genesisHash?.toHex?.() || '';
  const ok = actual.toLowerCase() === String(expected).toLowerCase();
  if (!ok) {
    console.warn(`[CẢNH BÁO] Genesis hash không khớp! Chuỗi=${actual}, cấu hình=${expected}. Testnet có thể đã reset hoặc sai mạng.`);
  }
  return { ok, actual, expected };
}

async function getFreeBalanceRaw(api, address) {
  const acc = await api.query.system.account(address);
  return BigInt(acc.data.free.toString());
}

/** Số dư Agent Voucher on-chain (pallet retainedBootstrap + assets, fallback assetId chuẩn) */
async function getAgentVoucherBalanceRaw(api, address) {
  try {
    let assetId = config.voucher.agentAssetId;
    try {
      const cfg = await api.query.retainedBootstrap?.configuration?.();
      const ins = cfg?.toJSON?.()?.deployment?.instruments;
      if (Array.isArray(ins) && ins[0]) assetId = ins[0];
    } catch {}
    const v = await api.query.assets.account(assetId, address);
    return v && v.isSome ? BigInt(v.unwrap().balance.toString()) : 0n;
  } catch {
    return 0n;
  }
}

function formatFlop(raw, decimals = 18, digits = 4) {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const frac = (raw % base).toString().padStart(decimals, '0').slice(0, digits);
  return `${whole}.${frac}`;
}

function flopToRaw(amount) {
  return BigInt(Math.round(Number(amount) * 1e6)) * 10n ** 12n;
}

async function getKeypair(identity, meta) {
  await cryptoWaitReady();
  const seedHex = String(identity.seedHex || identity.privateKeyHex).replace(/^0x/, '');
  const keyring = new Keyring({ type: 'ed25519', ss58Format: config.network.ss58Format });
  return keyring.addFromSeed(Buffer.from(seedHex, 'hex'), meta);
}

/** Gửi HTTP/HTTPS JSON dùng native fetch (kèm timeout + đọc retry-after) */
async function fetchJsonResponse(url, { method = 'GET', body, headers = {}, timeoutMs = 15000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      'User-Agent': 'FlopAgent/1.2',
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  const retryHeader = res.headers.get('retry-after');
  return {
    ok: res.ok,
    statusCode: res.status,
    retryAfter: retryHeader ? Number(retryHeader) : null,
    json,
    body: text
  };
}

async function fetchJson(url, timeoutMs = 8000) {
  try {
    const r = await fetchJsonResponse(url, { timeoutMs });
    return r.json;
  } catch {
    return null;
  }
}

module.exports = {
  connect,
  checkGenesis,
  getFreeBalanceRaw,
  getAgentVoucherBalanceRaw,
  formatFlop,
  flopToRaw,
  getKeypair,
  fetchJsonResponse,
  fetchJson
};
