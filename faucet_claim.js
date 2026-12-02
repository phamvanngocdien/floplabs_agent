/**
 * Faucet FLOP Testnet: POST /v1/testnet/agent-claims + Technocore signed lane.
 * Hỗ trợ tự động thử lại có đọc header Retry-After.
 */
const fs = require('fs');
const path = require('path');
const { ed25519PairFromSeed, ed25519Sign } = require('@polkadot/util-crypto');
const { u8aWrapBytes, u8aToHex } = require('@polkadot/util');
const config = require('./config');
const { fetchJsonResponse } = require('./chain');
const { loadIdentity, signTechnocoreSay, getSeedBuffer } = require('./technocore_signer');

async function getFaucetLimits() {
  try {
    const r = await fetchJsonResponse(config.faucet.base + config.faucet.limitsPath);
    return { statusCode: r.statusCode, data: r.json, raw: r.body };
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

function appendHistory(entry) {
  const historyPath = path.join(__dirname, 'claim_history.json');
  let history = [];
  try { history = JSON.parse(fs.readFileSync(historyPath, 'utf8')); } catch {}
  history.push({ timestamp: new Date().toISOString(), ...entry });
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2), 'utf8');
}

async function claimAll(identity = loadIdentity()) {
  const limits = await getFaucetLimits();
  if (limits.data) {
    const d = limits.data;
    console.log(`[LIMITS] status=${d.status ?? d.faucet?.status ?? '?'} agentGrant=${d.agentGrantFlop ?? d.agent?.grantFlop ?? '?'} pending=${d.faucet?.pendingGrants ?? '?'}`);
  }
  const api = await claimViaDirectAgentApi(identity);
  const tc = await claimViaTechnocoreFaucetRoom(identity);
  appendHistory({
    ss58: identity.ss58Address,
    did: identity.did,
    agentApi: api.success ? 'paid_or_accepted' : `failed:${api.statusCode ?? 'net'}`,
    statusCode: api.statusCode ?? null,
    retryAfter: api.retryAfter ?? null,
    reason: api.message,
    technocore: tc.success ? 'recorded' : 'failed'
  });
  return { api, tc };
}

async function claimWithRetry(identity = loadIdentity(), { maxAttempts = 3, delayMs = 8000 } = {}) {
  let res;
  for (let i = 1; i <= maxAttempts; i++) {
    res = await claimAll(identity);
    if (res.api.success) return res;
    const retryable = res.api.statusCode === 429 || res.api.statusCode === 503 || !res.api.statusCode;
    if (!retryable || i === maxAttempts) return res;
    const retrySec = res.api.retryAfter;
    if (retrySec && retrySec > 60) {
      console.log(`[FAUCET] Cooldown còn ~${Math.ceil(retrySec / 60)} phút (Retry-After: ${retrySec}s). Hãy thử lại sau.`);
      return res;
    }
    const waitMs = retrySec && retrySec > 0 ? retrySec * 1000 : delayMs;
    console.log(`[RETRY ${i}/${maxAttempts - 1}] Faucet đang giới hạn/bận, chờ ${Math.round(waitMs / 1000)}s trước khi thử lại...`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return res;
}

if (require.main === module) {
  const id = loadIdentity();
  const useRetry = process.argv.includes('--retry');
  console.log(`Địa chỉ: ${id.ss58Address}\nDID: ${id.did}`);
  (useRetry ? claimWithRetry(id) : claimAll(id)).then(() => process.exit(0));
}

module.exports = { claimViaTechnocoreFaucetRoom, claimViaDirectAgentApi, claimAll, claimWithRetry, buildClaim, getFaucetLimits };
