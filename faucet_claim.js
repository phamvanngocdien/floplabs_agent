/**
 * Faucet FLOP Testnet: POST /v1/testnet/agent-claims.
 * Hỗ trợ summarizeLimits (cấu trúc pools mới), decideRetry, cooldownUntil và tùy chọn FLOP_USE_TECHNOCORE=1.
 */
const fs = require('fs');
const path = require('path');
const { ed25519PairFromSeed, ed25519Sign } = require('@polkadot/util-crypto');
const { u8aWrapBytes, u8aToHex } = require('@polkadot/util');
const config = require('./config');
const { fetchJsonResponse } = require('./chain');
const { loadIdentity, signTechnocoreSay, getSeedBuffer } = require('./technocore_signer');

const HISTORY_FILE = path.join(__dirname, 'claim_history.json');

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

function buildClaim(identity, { wrap = false } = {}) {
  const nonce = String(Date.now());
  const genesis = identity.genesisHash || config.network.genesisHash;
  const message = `flop-faucet-agent/v1|${genesis}|${identity.ss58Address}|${nonce}`;
  const pair = ed25519PairFromSeed(getSeedBuffer(identity));
  const bytes = wrap ? u8aWrapBytes(message) : message;
  const signature = u8aToHex(ed25519Sign(bytes, pair));
  return { message, body: { address: identity.ss58Address, nonce, signature } };
}

function explain(statusCode, json, body) {
  const code = json?.error || json?.code || '';
  if (statusCode === 200 || statusCode === 201) return 'Faucet đã nhận yêu cầu / đã chuyển token.';
  if (statusCode === 429) return 'Bị giới hạn (ip_cooldown hoặc đã nhận trong 24h). Thử lại sau, KHÔNG chạy từ VPS/IP dùng chung.';
  if (statusCode === 503) return 'Faucet đang low_balance/không sẵn sàng - chờ đội FLOP nạp lại rồi thử lại.';
  if (statusCode === 401) return `Chữ ký bị từ chối (${code || 'claim_signature_invalid'}).`;
  if (statusCode === 404) return 'Route không tồn tại (faucet đổi API?). Kiểm tra docs.flop.network.';
  return `HTTP ${statusCode}: ${String(body).slice(0, 200)}`;
}

function decideRetry(apiRes, attempt = 1, maxAttempts = 3, defaultDelayMs = 8000) {
  if (apiRes.success) return { retry: false, waitMs: 0, cooldownUntil: null };
  const code = apiRes.statusCode;
  if (code === 503 || !code) {
    return { retry: attempt < maxAttempts, waitMs: defaultDelayMs, cooldownUntil: null, reason: 'service_or_network' };
  }
  if (code === 429) {
    const ra = Number(apiRes.retryAfter || 0);
    if (ra > 60) {
      return {
        retry: false,
        waitMs: 0,
        cooldownUntil: new Date(Date.now() + ra * 1000).toISOString(),
        reason: 'long_cooldown'
      };
    }
    return {
      retry: attempt < maxAttempts,
      waitMs: ra > 0 ? ra * 1000 : defaultDelayMs,
      cooldownUntil: null,
      reason: 'short_rate_limit'
    };
  }
  return { retry: false, waitMs: 0, cooldownUntil: null };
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

async function claimViaDirectAgentApi(identity) {
  console.log(`\n[FAUCET] POST ${config.faucet.base}${config.faucet.agentClaimPath}`);
  try {
    let { body } = buildClaim(identity);
    let res = await fetchJsonResponse(config.faucet.base + config.faucet.agentClaimPath, { method: 'POST', body });
    if (res.statusCode === 401) {
      ({ body } = buildClaim(identity, { wrap: true }));
      res = await fetchJsonResponse(config.faucet.base + config.faucet.agentClaimPath, { method: 'POST', body });
    }
    const msg = explain(res.statusCode, res.json, res.body);
    console.log(`-> ${msg}${res.retryAfter ? ` (Retry-After: ${res.retryAfter}s)` : ''}`);
    return {
      success: res.statusCode === 200 || res.statusCode === 201,
      statusCode: res.statusCode,
      retryAfter: res.retryAfter || null,
      message: msg,
      body: res.body
    };
  } catch (err) {
    console.log(`-> Lỗi gọi faucet: ${err.message}`);
    return { success: false, message: err.message };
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

function appendHistory(entry, historyPath = HISTORY_FILE) {
  let history = [];
  try { history = JSON.parse(fs.readFileSync(historyPath, 'utf8')); } catch {}
  history.push({ timestamp: new Date().toISOString(), ...entry });
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2), 'utf8');
}

async function claimAll(identity = loadIdentity(), { force = false, useTechnocore = config.faucet.useTechnocore } = {}) {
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

  const api = await claimViaDirectAgentApi(identity);
  const tc = (!api.success && useTechnocore)
    ? await claimViaTechnocoreFaucetRoom(identity)
    : { skipped: true };

  const cooldownUntil = api.statusCode === 429 && api.retryAfter > 60
    ? new Date(Date.now() + api.retryAfter * 1000).toISOString()
    : null;

  appendHistory({
    ss58: identity.ss58Address,
    did: identity.did,
    agentApi: api.success ? 'paid_or_accepted' : `failed:${api.statusCode ?? 'net'}`,
    statusCode: api.statusCode ?? null,
    retryAfter: api.retryAfter ?? null,
    cooldownUntil,
    reason: api.message,
    technocore: tc.skipped ? 'skipped' : (tc.success ? 'recorded' : 'failed')
  });
  return { api, tc };
}

async function claimWithRetry(identity = loadIdentity(), { maxAttempts = 3, delayMs = 8000, force = false } = {}) {
  let res;
  for (let i = 1; i <= maxAttempts; i++) {
    res = await claimAll(identity, { force: force || i > 1, useTechnocore: false });
    if (res.api.skippedCooldown || res.api.success) return res;
    const decision = decideRetry(res.api, i, maxAttempts, delayMs);
    if (!decision.retry) {
      if (decision.cooldownUntil) {
        console.log(`[FAUCET] Cooldown dài tới ${new Date(decision.cooldownUntil).toLocaleTimeString('vi-VN')}. Dừng retry.`);
      }
      if (!res.api.success && config.faucet.useTechnocore) {
        await claimViaTechnocoreFaucetRoom(identity);
      }
      return res;
    }
    console.log(`[RETRY ${i}/${maxAttempts - 1}] Faucet đang bận, chờ ${Math.round(decision.waitMs / 1000)}s...`);
    await new Promise((r) => setTimeout(r, decision.waitMs));
  }
  return res;
}

if (require.main === module) {
  const id = loadIdentity();
  const useRetry = process.argv.includes('--retry');
  const force = process.argv.includes('--force');
  console.log(`Địa chỉ: ${id.ss58Address}\nDID: ${id.did}`);
  (useRetry ? claimWithRetry(id, { force }) : claimAll(id, { force })).then(() => process.exit(0));
}

module.exports = {
  claimViaTechnocoreFaucetRoom,
  claimViaDirectAgentApi,
  claimAll,
  claimWithRetry,
  buildClaim,
  summarizeLimits,
  decideRetry,
  getActiveCooldown,
  getFaucetLimits
};
