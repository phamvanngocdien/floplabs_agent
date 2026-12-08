/**
 * Faucet FLOP Testnet: POST /v1/testnet/agent-claims.
 * Tối ưu theo kriptolia/flop-agent (0.1.14):
 * - Nhịp retry 60s (tránh dính 429 edge khi retry 8-15s)
 * - Lưu pendingNonce (faucet_state.json) để lặp lại đúng nonce khi unknown/503/daily_cap/429
 * - Nanosecond nonce + tự nâng khi 409 (nonce_reused)
 * - Phân biệt CAP_REASONS & 403 (dứt khoát không retry), patient mode cho phép chờ 429 <= 15 phút
 */
const fs = require('fs');
const path = require('path');
const { ed25519PairFromSeed, ed25519Sign } = require('@polkadot/util-crypto');
const { u8aWrapBytes, u8aToHex } = require('@polkadot/util');
const config = require('./config');
const { fetchJsonResponse, connect, getFreeBalanceRaw, formatFlop } = require('./chain');
const { loadIdentity, signTechnocoreSay, getSeedBuffer } = require('./technocore_signer');

const HISTORY_FILE = path.join(__dirname, 'claim_history.json');
const STATE_FILE = path.join(__dirname, 'faucet_state.json');
const MAX_HISTORY_ENTRIES = 100;
const CAP_REASONS = new Set(['agent_daily_cap', 'daily_cap', 'agent_spend_missing']);
const CLAIM_SPACING_MS = 30000;
const FAUCET_ATTEMPTS = 4;

function nextClaimNonce(nowMs = Date.now(), floor = 0n) {
  const ns = BigInt(Math.floor(nowMs)) * 1000000n;
  const f = BigInt(floor || 0);
  return (ns > f ? ns : f + 1n).toString();
}

function nonceFloorFrom(text) {
  const m = /greater than (\d{1,22})\b/i.exec(String(text ?? ''));
  return m ? BigInt(m[1]) : null;
}

function readPendingNonce(statePath = STATE_FILE) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return s?.pendingNonce ? String(s.pendingNonce) : null;
  } catch {
    return null;
  }
}

function writePendingNonce(nonce, statePath = STATE_FILE) {
  try {
    if (nonce) fs.writeFileSync(statePath, JSON.stringify({ pendingNonce: String(nonce), updatedAt: new Date().toISOString() }), 'utf8');
    else if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
  } catch {}
}

function summarizeLimits(raw) {
  const f = raw?.faucet || raw || {};
  const agent = f.agent || {};
  const pools = agent.pools || {};
  return {
    status: f.status ?? raw?.status ?? 'unknown',
    pendingGrants: f.pendingGrants ?? null,
    dailyRemainingFlop: f.dailyCap?.remainingFlop ?? null,
    grantFlop: agent.grantFlop ?? f.agentGrantFlop ?? null,
    refillFlop: agent.refillFlop ?? null,
    minimumRefillSpendFlop: agent.minimumRefillSpendFlop ?? null,
    rolloverRequiresSpend: agent.rolloverRequiresSpend ?? true,
    rewardGuidance: agent.rewardGuidance || '',
    pools: {
      ordinaryStarter: pools.ordinaryStarter || null,
      refill: pools.refill || null,
      chatStarter: pools.chatStarter || null
    }
  };
}

async function getFaucetLimits() {
  try {
    const r = await fetchJsonResponse(config.faucet.base + config.faucet.limitsPath);
    return { statusCode: r.statusCode, data: r.json, summary: r.json ? summarizeLimits(r.json) : null, raw: r.body };
  } catch (e) {
    return { error: e.message };
  }
}

function buildClaim(identity, { wrap = false, nonce = nextClaimNonce() } = {}) {
  const nonceStr = String(nonce);
  const genesis = identity.genesisHash || config.network.genesisHash;
  const message = `flop-faucet-agent/v1|${genesis}|${identity.ss58Address}|${nonceStr}`;
  const pair = ed25519PairFromSeed(getSeedBuffer(identity));
  const bytes = wrap ? u8aWrapBytes(message) : message;
  const signature = u8aToHex(ed25519Sign(bytes, pair));
  return { message, body: { address: identity.ss58Address, nonce: nonceStr, signature } };
}

function explain(statusCode, json, body) {
  const code = json?.error || json?.reason || json?.code || '';
  if (statusCode === 200 || statusCode === 201) return 'Faucet đã nhận yêu cầu / đã chuyển token.';
  if (code === 'agent_spend_missing') return 'Ví chưa chi tiêu FLOP lượt trước (rolloverRequiresSpend) — hãy chạy Inference trước khi claim tiếp.';
  if (code === 'agent_daily_cap') return 'Ví đã đạt hạn mức 24h (agent_daily_cap).';
  if (code === 'daily_cap') return 'Pool Faucet trong ngày đã đạt giới hạn (daily_cap).';
  if (code === 'faucet_busy') return 'Faucet đang bận / hàng đợi đầy (faucet_busy).';
  if (statusCode === 403) return 'Bị chặn bởi Cloudflare / edge (HTTP 403). Thử lại sau hoặc đổi mạng.';
  if (statusCode === 409) return 'Nonce đã được dùng (409 nonce_reused).';
  if (statusCode === 429) return 'Bị giới hạn (ip_cooldown hoặc đã nhận trong 24h). Thử lại sau, KHÔNG chạy từ VPS/IP dùng chung.';
  if (statusCode === 503) return 'Faucet đang low_balance/bận - thử lại sau.';
  if (statusCode === 401) return `Chữ ký bị từ chối (${code || 'claim_signature_invalid'}).`;
  if (statusCode === 404) return 'Route không tồn tại (faucet đổi API?). Kiểm tra docs.flop.network.';
  const cleanBody = /<!doctype html|<html/i.test(String(body)) ? '(Cloudflare HTML)' : String(body).slice(0, 180);
  return `HTTP ${statusCode}: ${cleanBody}`;
}

function decideRetry(apiRes, attempt = 1, maxAttempts = FAUCET_ATTEMPTS, defaultDelayMs = CLAIM_SPACING_MS, { patient = false } = {}) {
  if (apiRes.success) return { retry: false, waitMs: 0, cooldownUntil: null, keepNonce: false };
  const code = apiRes.statusCode;
  const reasonCode = String(apiRes.reasonCode || '');

  // Các lỗi dứt khoát không retry dù mã là 429
  if (CAP_REASONS.has(reasonCode) || code === 403 || code === 401 || code === 404) {
    const until = apiRes.nextEligibleAt || apiRes.nextFreeAt || (apiRes.retryAfter > 60 ? new Date(Date.now() + apiRes.retryAfter * 1000).toISOString() : null);
    return {
      retry: false,
      waitMs: 0,
      cooldownUntil: until,
      keepNonce: reasonCode === 'daily_cap', // daily_cap giữ nguyên nonce để thử lại sau
      reason: reasonCode || `http_${code}`
    };
  }

  if (code === 503 || !code || reasonCode === 'faucet_busy' || reasonCode === 'signing_held') {
    const isBusy = code === 503 || reasonCode === 'faucet_busy' || reasonCode === 'signing_held';
    return {
      retry: attempt < maxAttempts && reasonCode !== 'signing_held',
      waitMs: defaultDelayMs,
      cooldownUntil: null,
      bumpNonce: isBusy,
      keepNonce: !isBusy,
      reason: reasonCode || (code === 503 ? 'claim_queue_or_low_balance' : 'service_or_network')
    };
  }

  if (code === 429) {
    const ra = Number(apiRes.retryAfter || 0);
    const maxPause = patient ? 900 : 60;
    if (ra > maxPause) {
      return {
        retry: false,
        waitMs: 0,
        cooldownUntil: new Date(Date.now() + ra * 1000).toISOString(),
        keepNonce: true,
        reason: 'long_cooldown'
      };
    }
    return {
      retry: attempt < maxAttempts,
      waitMs: Math.max(patient ? 300000 : defaultDelayMs, ra > 0 ? ra * 1000 : defaultDelayMs),
      cooldownUntil: null,
      keepNonce: true,
      reason: 'rate_limit_pause'
    };
  }
  return { retry: false, waitMs: 0, cooldownUntil: null, keepNonce: false };
}

function getActiveCooldown(historyPath = HISTORY_FILE) {
  try {
    const arr = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    if (!Array.isArray(arr)) return null;
    for (let i = arr.length - 1; i >= 0; i--) {
      const cu = arr[i]?.cooldownUntil;
      if (cu) {
        const ms = new Date(cu).getTime();
        if (Number.isFinite(ms) && ms > Date.now()) return cu;
        break;
      }
    }
  } catch {}
  return null;
}

async function claimViaDirectAgentApi(identity, { nonce = readPendingNonce() || nextClaimNonce() } = {}) {
  console.log(`\n[FAUCET] POST ${config.faucet.base}${config.faucet.agentClaimPath}`);
  writePendingNonce(nonce);
  try {
    let { body } = buildClaim(identity, { nonce });
    let res = await fetchJsonResponse(config.faucet.base + config.faucet.agentClaimPath, {
      method: 'POST',
      body,
      timeoutMs: 30000
    });
    if (res.statusCode === 401) {
      ({ body } = buildClaim(identity, { wrap: true, nonce: body.nonce }));
      res = await fetchJsonResponse(config.faucet.base + config.faucet.agentClaimPath, {
        method: 'POST',
        body,
        timeoutMs: 30000
      });
    }
    if (res.statusCode === 409) {
      const raised = nextClaimNonce(Date.now(), nonceFloorFrom(res.body) ?? BigInt(body.nonce));
      console.log('-> Nonce cũ bị từ chối (409), tự nâng nonce và gửi lại...');
      writePendingNonce(raised);
      ({ body } = buildClaim(identity, { nonce: raised }));
      res = await fetchJsonResponse(config.faucet.base + config.faucet.agentClaimPath, {
        method: 'POST',
        body,
        timeoutMs: 30000
      });
    }
    const j = res.json || {};
    const reasonCode = j.reason || j.error || j.code || '';
    const ok = res.statusCode === 200 || res.statusCode === 201;
    const msg = explain(res.statusCode, j, res.body);
    if (ok) {
      console.log(`-> *** GRANT LANDED *** +${j.amount ?? '?'} FLOP | Tx: ${j.txHash ?? 'pending'} (${j.tier || 'agent'})`);
    } else {
      console.log(`-> ${msg}${res.retryAfter ? ` (Retry-After: ${res.retryAfter}s)` : ''}`);
    }
    return {
      success: ok,
      statusCode: res.statusCode,
      reasonCode,
      amount: j.amount ?? null,
      txHash: j.txHash ?? null,
      tier: j.tier ?? null,
      nonce: body.nonce,
      retryAfter: res.retryAfter || null,
      nextEligibleAt: j.nextEligibleAt || null,
      nextFreeAt: j.nextFreeAt || null,
      message: ok && j.amount ? `GRANT LANDED +${j.amount} FLOP${j.txHash ? ` (${String(j.txHash).slice(0, 14)}...)` : ''}` : msg,
      body: res.body
    };
  } catch (err) {
    console.log(`-> Lỗi gọi faucet: ${err.message}`);
    return { success: false, nonce, message: err.message };
  }
}

async function claimViaTechnocoreFaucetRoom(identity) {
  const commandText = `!faucet request ${identity.ss58Address} ${Date.now()}`;
  console.log(`\n[TECHNOCORE] Gửi "${commandText}" vào phòng ${config.technocore.room}`);
  try {
    const signed = signTechnocoreSay(config.technocore.room, commandText, identity);
    const res = await fetchJsonResponse(signed.signedUrl);
    console.log(`-> Technocore: HTTP ${res.statusCode}`);
    return { success: res.statusCode === 200, statusCode: res.statusCode, body: res.body };
  } catch (err) {
    console.log(`-> Lỗi Technocore: ${err.message}`);
    return { success: false, error: err.message };
  }
}

function shouldPersistClaimHistory(item) {
  if (!item || typeof item !== 'object') return false;
  const raw = String(item.agentApi || '');
  if (raw === 'paid_or_accepted' || raw === 'success') return true;
  return item.statusCode === 429 && Boolean(item.cooldownUntil);
}

function dayKeyOf(ts) {
  const d = new Date(ts || Date.now());
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-CA');
}

function compactHistory(history, maxEntries = MAX_HISTORY_ENTRIES) {
  if (!Array.isArray(history)) return [];
  const out = [];
  const limitByDay = new Map();
  for (const raw of history) {
    if (!shouldPersistClaimHistory(raw)) continue;
    const isSuccess = raw.agentApi === 'paid_or_accepted' || raw.agentApi === 'success';
    if (isSuccess) {
      out.push({ ...raw });
      continue;
    }
    // Limit 24h: chỉ giữ 1 bản ghi mới nhất cho mỗi ngày (không gộp ×N hay Từ HH:MM)
    const item = { ...raw };
    delete item.firstTimestamp;
    delete item.repeatCount;
    const key = `${item.ss58 || ''}|${dayKeyOf(item.timestamp)}`;
    const prevIdx = limitByDay.get(key);
    if (prevIdx !== undefined) {
      out[prevIdx] = item;
    } else {
      limitByDay.set(key, out.length);
      out.push(item);
    }
  }
  out.sort((a, b) => (Date.parse(a.timestamp || 0) || 0) - (Date.parse(b.timestamp || 0) || 0));
  return out.length > maxEntries ? out.slice(-maxEntries) : out;
}

function appendHistory(entry, historyPath = HISTORY_FILE, maxEntries = MAX_HISTORY_ENTRIES) {
  let history = [];
  try { history = JSON.parse(fs.readFileSync(historyPath, 'utf8')); } catch {}
  const now = new Date().toISOString();
  const nextEntry = { timestamp: now, ...entry };
  const base = Array.isArray(history) ? history : [];
  const compacted = compactHistory(
    shouldPersistClaimHistory(nextEntry) ? [...base, nextEntry] : base,
    maxEntries
  );
  fs.writeFileSync(historyPath, JSON.stringify(compacted, null, 2), 'utf8');
  return compacted;
}

async function claimAll(identity = loadIdentity(), { force = false, useTechnocore = config.faucet.useTechnocore, nonce } = {}) {
  if (!force) {
    const cu = getActiveCooldown();
    if (cu) {
      const mins = Math.max(1, Math.ceil((new Date(cu).getTime() - Date.now()) / 60000));
      const msg = `Đang trong cooldown tới ${new Date(cu).toLocaleTimeString('vi-VN')} (còn ~${mins} phút). Dùng --force để bỏ qua.`;
      console.log(`[FAUCET] ${msg}`);
      return { api: { success: false, statusCode: 429, skippedCooldown: true, cooldownUntil: cu, message: msg }, tc: { skipped: true } };
    }
  }

  const limits = await getFaucetLimits();
  if (limits.summary) {
    const s = limits.summary;
    console.log(`[LIMITS] status=${s.status} starter=${s.grantFlop ?? '?'} refill=${s.refillFlop ?? '?'} (minSpend=${s.minimumRefillSpendFlop ?? '?'}) pending=${s.pendingGrants ?? '?'}`);
  }

  const api = await claimViaDirectAgentApi(identity, { nonce });
  const dec = decideRetry(api, 1, 1);
  if (!dec.keepNonce) writePendingNonce(null);

  const tc = (!api.success && useTechnocore)
    ? await claimViaTechnocoreFaucetRoom(identity)
    : { skipped: true };

  const cooldownUntil = api.nextEligibleAt || api.nextFreeAt || (api.statusCode === 429 && api.retryAfter > 60
    ? new Date(Date.now() + api.retryAfter * 1000).toISOString()
    : null);

  appendHistory({
    ss58: identity.ss58Address,
    did: identity.did,
    agentApi: api.success ? 'paid_or_accepted' : `failed:${api.statusCode ?? 'net'}`,
    statusCode: api.statusCode ?? null,
    reasonCode: api.reasonCode || null,
    amount: api.amount ?? null,
    txHash: api.txHash ?? null,
    retryAfter: api.retryAfter ?? null,
    cooldownUntil,
    reason: api.message,
    technocore: tc.skipped ? 'skipped' : (tc.success ? 'recorded' : 'failed')
  });
  return { api, tc };
}

async function claimWithRetry(identity = loadIdentity(), { maxAttempts = FAUCET_ATTEMPTS, delayMs = CLAIM_SPACING_MS, force = false, patient = false, shouldStop } = {}) {
  let res;
  let nonce = readPendingNonce() || nextClaimNonce();
  for (let i = 1; i <= maxAttempts; i++) {
    if (shouldStop?.()) {
      console.log('[FAUCET] Đã nhận lệnh dừng polling.');
      return res || { api: { success: false, stopped: true, message: 'Đã dừng theo yêu cầu' }, tc: { skipped: true } };
    }
    res = await claimAll(identity, { force: force || i > 1, useTechnocore: false, nonce });
    if (res.api.skippedCooldown || res.api.success) return res;
    const decision = decideRetry(res.api, i, maxAttempts, delayMs, { patient });
    if (!decision.retry) {
      if (!decision.keepNonce) writePendingNonce(null);
      if (decision.cooldownUntil) {
        console.log(`[FAUCET] Cooldown tới ${new Date(decision.cooldownUntil).toLocaleTimeString('vi-VN')}. Dừng retry.`);
      }
      if (!res.api.success && config.faucet.useTechnocore) {
        await claimViaTechnocoreFaucetRoom(identity);
      }
      return res;
    }
    if (decision.bumpNonce) {
      nonce = nextClaimNonce(Date.now(), BigInt(res.api.nonce || nonce) + 1n);
      writePendingNonce(nonce);
    }
    const maxLabel = Number.isFinite(maxAttempts) ? `/${maxAttempts}` : '';
    console.log(`[RETRY ${i}${maxLabel}] Tăng nonce & chờ nhịp an toàn ${Math.round(decision.waitMs / 1000)}s (${decision.reason})...`);
    await new Promise((r) => setTimeout(r, decision.waitMs));
  }
  return res;
}

async function checkAndAutoClaim(identity = loadIdentity(), { getApi, shouldStop, maxAttempts = 120 } = {}) {
  const cu = getActiveCooldown();
  if (cu) {
    const remMs = Math.max(0, new Date(cu).getTime() - Date.now());
    const mins = Math.max(1, Math.ceil(remMs / 60000));
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    const remStr = hrs > 0 ? `${hrs} giờ ${remMins} phút` : `${mins} phút`;
    return {
      action: 'skipped_cooldown',
      cooldownUntil: cu,
      remainingMs: remMs,
      message: `Limit 24h: còn ${remStr} (đến ${new Date(cu).toLocaleString('vi-VN')})`
    };
  }

  const limits = await getFaucetLimits();
  if (!limits.data || limits.error) {
    return { action: 'faucet_unreachable', message: `Không đọc được /limits (${limits.error || limits.statusCode || 'net'})` };
  }
  const s = limits.summary;
  if (s.status !== 'open' || limits.data.signingHeld) {
    return { action: 'faucet_closed', message: `Faucet đang ${s.status}${limits.data.signingHeld ? ' (signingHeld)' : ''}` };
  }

  let balanceFlop = null;
  let api = null;
  try {
    api = getApi ? await getApi() : await connect();
    const raw = await getFreeBalanceRaw(api, identity.ss58Address);
    balanceFlop = Number(formatFlop(raw, 18, 4));
  } finally {
    if (!getApi && api) { try { await api.disconnect(); } catch {} }
  }

  if (balanceFlop >= config.faucet.minBalanceFlop) {
    return { action: 'balance_sufficient', balanceFlop, message: `Số dư đủ (${balanceFlop.toFixed(4)} >= ${config.faucet.minBalanceFlop} FLOP)` };
  }

  const res = await claimWithRetry(identity, {
    maxAttempts,
    delayMs: CLAIM_SPACING_MS,
    patient: false,
    shouldStop
  });
  return {
    action: res.api.success ? 'claimed' : 'claim_failed',
    balanceFlop,
    message: res.api.message || 'Đã thử claim',
    result: res
  };
}

async function watchFaucetLoop(identity = loadIdentity(), { intervalMs = 5 * 60 * 1000 } = {}) {
  console.log(`[AUTO-FAUCET] Bắt đầu theo dõi Faucet cho ví ${identity.ss58Address} (mỗi ${Math.round(intervalMs / 60000)} phút)...`);
  for (;;) {
    try {
      const out = await checkAndAutoClaim(identity);
      console.log(`[${new Date().toLocaleTimeString('vi-VN')}] [AUTO-FAUCET] ${out.action}: ${out.message}`);
    } catch (e) {
      console.log(`[${new Date().toLocaleTimeString('vi-VN')}] [AUTO-FAUCET] Lỗi: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

if (require.main === module) {
  const id = loadIdentity();
  const watch = process.argv.includes('--watch');
  const useRetry = process.argv.includes('--retry');
  const force = process.argv.includes('--force');
  console.log(`Địa chỉ: ${id.ss58Address}\nDID: ${id.did}`);
  if (watch) {
    watchFaucetLoop(id);
  } else {
    (useRetry ? claimWithRetry(id, { force }) : claimAll(id, { force })).then(() => process.exit(0));
  }
}

module.exports = {
  claimViaTechnocoreFaucetRoom,
  claimViaDirectAgentApi,
  claimAll,
  claimWithRetry,
  checkAndAutoClaim,
  watchFaucetLoop,
  buildClaim,
  nextClaimNonce,
  nonceFloorFrom,
  readPendingNonce,
  writePendingNonce,
  summarizeLimits,
  decideRetry,
  getActiveCooldown,
  getFaucetLimits,
  appendHistory,
  compactHistory,
  shouldPersistClaimHistory,
  MAX_HISTORY_ENTRIES
};
