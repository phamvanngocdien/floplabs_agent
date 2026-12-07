/**
 * Inference (mua compute) trên FLOP Testnet - SDK 0.14.0 (spec 1014042).
 * Hỗ trợ 3 luồng thật:
 *  1. Testnet Gateway OpenAI API (nếu có FLOP_API_KEY hoặc CLI key cache).
 *  2. Direct Compute Channel qua Miner Indexer (https://flop.tensormesh.app) + `sdk.runDirectSession`
 *     thanh toán trực tiếp bằng FLOP trong ví -> nhận Agent Voucher on-chain.
 *  3. Custom miner URL qua biến môi trường `FLOP_MINER_URL`.
 * Script KHÔNG bao giờ ghi kết quả giả - chỉ ghi trạng thái thật.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const sdk = require('@flop-labs/sdk');
const config = require('./config');
const {
  connect, checkGenesis, getFreeBalanceRaw, getAgentVoucherBalanceRaw,
  formatFlop, flopToRaw, getKeypair, fetchJsonResponse
} = require('./chain');
const { loadIdentity } = require('./technocore_signer');

const HISTORY = path.join(__dirname, 'inference_history.json');
const INTENT = path.join(__dirname, 'purchase_intent.json');
const CLI_KEY_CACHE = path.join(os.homedir(), '.flop', 'testnet-wallet-agent-key.json');

function saveHistory(rec) {
  let h = [];
  try { h = JSON.parse(fs.readFileSync(HISTORY, 'utf8')); } catch {}
  h.push(rec);
  fs.writeFileSync(HISTORY, JSON.stringify(h, null, 2), 'utf8');
}

function loadGatewayKey() {
  if (process.env.FLOP_API_KEY && process.env.FLOP_API_KEY.trim()) {
    return { key: process.env.FLOP_API_KEY.trim(), source: 'env:FLOP_API_KEY' };
  }
  try {
    if (fs.existsSync(CLI_KEY_CACHE)) {
      const c = JSON.parse(fs.readFileSync(CLI_KEY_CACHE, 'utf8'));
      if (c && typeof c.key === 'string' && c.key.startsWith('flop_')) {
        return { key: c.key, model: c.model, source: 'cli-cache' };
      }
    }
  } catch {}
  return null;
}

async function discoverMinersFromGitHub(timeoutMs = 3500) {
  try {
    const r = await fetch('https://api.github.com/repos/flop-labs/network/issues/1884/comments?per_page=50', {
      headers: { 'User-Agent': 'FlopAgentToolkit' },
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) return [];
    const comments = await r.json();
    const urls = new Set();
    const skip = new Set(['github.com', 'api.github.com', 'testnet.flopscan.io', 'docs.flop.network', 'faucet.flop.network', 'gateway.testnet.flop.network']);
    for (const cm of comments) {
      for (const m of String(cm.body || '').match(/https:\/\/[^\s<>)"'`]+/g) || []) {
        try {
          const u = new URL(m.replace(/[.,;)]+$/, ''));
          if (u.protocol === 'https:' && !skip.has(u.hostname.toLowerCase())) {
            urls.add(u.origin);
          }
        } catch {}
      }
    }
    const probed = await Promise.all([...urls].slice(0, 15).map(async (endpoint) => {
      try {
        const res = await fetch(`${endpoint}/session/info-proof`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!res.ok) return null;
        const j = await res.json();
        if (j?.ready && j?.account_id && j?.model_identity?.requested_slug) {
          return { miner: j.account_id, endpoint, model: j.model_identity.requested_slug, minEscrowFlop: '0.9' };
        }
      } catch {}
      return null;
    }));
    return probed.filter(Boolean);
  } catch {
    return [];
  }
}

async function fetchReadyMiners(indexerUrl = config.api.minerIndexer) {
  try {
    const res = await fetch(`${indexerUrl}/api/miners`, { signal: AbortSignal.timeout(15000) });
    if (res.ok) {
      const j = await res.json();
      const list = Array.isArray(j.data) ? j.data.filter((m) => m.ready !== false && m.miner && m.endpoint && m.model) : [];
      if (list.length) {
        list.sort((a, b) => Number(a.minEscrowFlop || 999) - Number(b.minEscrowFlop || 999));
        return list;
      }
    }
  } catch {}
  return discoverMinersFromGitHub();
}

function promptFor(model, prompt) {
  const base = String(prompt || 'Explain Proof-of-Useful-Inference in one short sentence.');
  if (/qwen3/i.test(String(model || '')) && !base.includes('/no_think')) {
    return `${base} /no_think`;
  }
  return base;
}

function cleanReply(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function parseMinimumEscrow(errText) {
  const s = String(errText || '');
  const m1 = s.match(/(\d+(?:\.\d{1,18})?)\s*FLOP\s+for\s+1\s+turn/i);
  if (m1) return Number(m1[1]);
  const m2 = s.match(/escrow\s+of\s+at\s+least\s+(\d+(?:\.\d{1,18})?)\s*FLOP/i);
  if (m2) return Number(m2[1]);
  return null;
}

function summarizeFlopscan(record, nowMs = Date.now()) {
  if (!record || typeof record !== 'object') return null;
  const twoHoursAgo = nowMs - 2 * 60 * 60 * 1000;
  const thirtyMinAgo = nowMs - 30 * 60 * 1000;
  const channels = Array.isArray(record.work?.recentSessions)
    ? record.work.recentSessions
    : (Array.isArray(record.recentChannels) ? record.recentChannels : []);
  let paid2h = 0;
  let refunded2h = 0;
  let inFlight = Number(record.work?.inFlight || 0);
  let stuck30m = 0;
  let latestPaidMs = Number(record.lastJob?.kind === 'paid' ? record.lastJob?.at : 0) || 0;

  for (const ch of channels) {
    const rawT = ch.updatedAt || ch.at || ch.openedAt || ch.createdAt || 0;
    const t = typeof rawT === 'number' ? rawT : (Date.parse(rawT) || 0);
    const st = String(ch.status || ch.kind || '').toLowerCase();
    if (st === 'settled' || st === 'paid') {
      if (t >= twoHoursAgo) paid2h++;
      if (t > latestPaidMs) latestPaidMs = t;
    } else if (st === 'refunded' || st === 'timeout' || st === 'timedout') {
      if (t >= twoHoursAgo) refunded2h++;
    } else if (st === 'open' || st === 'pendingack' || st === 'settling') {
      if (!record.work?.inFlight) inFlight++;
      if (t > 0 && t <= thirtyMinAgo) stuck30m++;
    }
  }

  return {
    active: record.isActive !== false,
    blacklisted: Boolean(record.blacklisted),
    available: !record.availability || record.availability === 'available',
    strikes: Number(record.strikes || 0),
    lease: record.calibration?.leaseState || 'active',
    paid2h,
    refunded2h,
    inFlight,
    stuck30m,
    settledTotal: Number(record.work?.settled || 0),
    lastPaidMin: latestPaidMs > 0 ? Math.round((nowMs - latestPaidMs) / 60000) : Infinity
  };
}

function scoreMiner(fsStats) {
  if (!fsStats) return 0;
  let score = 4 * Math.min(fsStats.paid2h || 0, 5);
  if (fsStats.lastPaidMin <= 15) score += 10;
  else if (fsStats.lastPaidMin <= 60) score += 5;
  const done = (fsStats.paid2h || 0) + (fsStats.refunded2h || 0);
  if (done > 0 && fsStats.refunded2h > 0) {
    score -= Math.round((30 * fsStats.refunded2h) / done);
  }
  score -= 2 * (fsStats.inFlight || 0);
  score -= 5 * (fsStats.stuck30m || 0);
  if (fsStats.strikes > 0) score -= 10 * fsStats.strikes;
  if (!fsStats.available) score -= 20;
  return score;
}

async function probeMinerEndpoint(endpoint) {
  try {
    const clean = String(endpoint || '').replace(/\/+$/, '');
    if (!clean) return false;
    const res = await fetch(`${clean}/health`, { signal: AbortSignal.timeout(3000) });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function rankBestMiners(miners, explorerUrl = config.network.chainExplorer, { attachStats = false, probeLimit = 16 } = {}) {
  if (!Array.isArray(miners) || !miners.length) return [];
  const head = miners.slice(0, probeLimit);
  const statsMap = new Map();

  for (let i = 0; i < head.length; i += 6) {
    await Promise.allSettled(head.slice(i, i + 6).map(async (m) => {
      try {
        const res = await fetch(`${explorerUrl}/api/miners/${m.miner}`, { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const j = await res.json();
          const stats = summarizeFlopscan(j?.data || j);
          if (stats) statsMap.set(m.miner, stats);
        }
      } catch {}
    }));
  }

  const healthy = miners.filter((m) => {
    const st = statsMap.get(m.miner);
    if (!st) return true;
    if (!st.active || st.blacklisted || !st.available || st.lease !== 'active') return false;
    if (st.refunded2h > 0 && st.refunded2h >= st.paid2h) return false;
    return true;
  });

  const pool = (healthy.length ? healthy : miners.slice()).map((m) => (
    attachStats ? { ...m, _stats: statsMap.get(m.miner) || null } : m
  ));
  pool.sort((a, b) => {
    const stA = statsMap.get(a.miner);
    const stB = statsMap.get(b.miner);
    // Ưu tiên miner đã kiểm tra sức khỏe trên FlopScan lên trước miner chưa kiểm tra
    if (Boolean(stA) !== Boolean(stB)) return stB ? 1 : -1;
    const escA = Number(a.minEscrowFlop || 1);
    const escB = Number(b.minEscrowFlop || 1);
    if (escA !== escB) return escA - escB;
    return scoreMiner(stB) - scoreMiner(stA);
  });
  return pool;
}

async function pickStrictAutoFarmMiner(miners, explorerUrl = config.network.chainExplorer) {
  const ranked = await rankBestMiners(miners, explorerUrl, { attachStats: true, probeLimit: 24 });
  for (const m of ranked) {
    const st = m._stats;
    if (!st) continue;
    if (!st.active || st.blacklisted || !st.available || st.lease !== 'active' || st.strikes > 0) continue;
    if (st.paid2h < 2 || st.lastPaidMin > 45 || st.stuck30m > 3) continue;
    if (st.refunded2h > 0 && st.paid2h < st.refunded2h * 3) continue;
    const alive = await probeMinerEndpoint(m.endpoint);
    if (alive) return { miner: m, stats: st };
  }
  return null;
}

function mapGatewayErrorStatus(statusCode) {
  if (statusCode === 401) return 'unauthorized';
  if (statusCode === 402) return 'insufficient_funds';
  if (statusCode === 404) return 'model_not_found';
  if (statusCode === 429) return 'rate_limited';
  if (statusCode >= 500) return 'gateway_unavailable';
  return 'gateway_error';
}

async function fetchGatewayModels(baseUrl = config.api.testnetGateway) {
  try {
    const clean = String(baseUrl).replace(/\/+$/, '');
    const res = await fetchJsonResponse(`${clean}/v1/models`, { timeoutMs: 8000 });
    return Array.isArray(res.json?.data) ? res.json.data : [];
  } catch {
    return [];
  }
}

async function callOpenAiEndpoint(url, apiKey, model, prompt) {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const res = await fetchJsonResponse(url, {
    method: 'POST',
    body: { model, messages: [{ role: 'user', content: prompt }], max_tokens: 64 },
    headers,
    timeoutMs: 30000
  });
  return { statusCode: res.statusCode, json: res.json, raw: res.body };
}

const MAX_SAFE_FEE_FLOP = 0.1;

async function estimateForceOpenFeeFlop(api, senderSs58, escrowFlop = 5) {
  try {
    const z = '0x' + '0'.repeat(64);
    const tx = api.tx.computeChannel.forceOpen(
      senderSs58, z, z, z, 'BF16', z,
      { maxTurns: 1, maxDuration: 1200, reattestEvery: 1 },
      flopToRaw(escrowFlop),
      Date.now()
    );
    const info = await tx.paymentInfo(senderSs58);
    return Number(formatFlop(BigInt(info.partialFee.toString()), 18, 6));
  } catch {
    return null;
  }
}

async function estimateSessionFeeBreakdown(api, senderSs58, escrowFlop = 5) {
  try {
    const z = '0x' + '0'.repeat(64);
    const sig = '0x' + '0'.repeat(128);
    const foTx = api.tx.computeChannel.forceOpen(
      senderSs58, z, z, z, 'BF16', z,
      { maxTurns: 1, maxDuration: 1200, reattestEvery: 1 },
      flopToRaw(escrowFlop),
      Date.now()
    );
    const stTx = api.tx.computeChannel.settle(z, z, 1000, z, sig, null, []);
    const [foInfo, stInfo] = await Promise.all([
      foTx.paymentInfo(senderSs58),
      stTx.paymentInfo(senderSs58).catch(() => null)
    ]);
    const forceOpenFeeFlop = Number(formatFlop(BigInt(foInfo.partialFee.toString()), 18, 6));
    const settleFeeFlop = stInfo ? Number(formatFlop(BigInt(stInfo.partialFee.toString()), 18, 6)) : null;
    const totalNetworkFeeFlop = settleFeeFlop != null
      ? Number((forceOpenFeeFlop + settleFeeFlop).toFixed(6))
      : forceOpenFeeFlop;
    return { forceOpenFeeFlop, settleFeeFlop, totalNetworkFeeFlop };
  } catch {
    return { forceOpenFeeFlop: null, settleFeeFlop: null, totalNetworkFeeFlop: null };
  }
}

async function runRealInferenceSession(options = {}) {
  const identity = loadIdentity();
  const minerUrl = options.minerUrl || process.env.FLOP_MINER_URL;
  const gatewayCred = loadGatewayKey();
  const rec = {
    timestamp: new Date().toISOString(),
    agent_did: identity.did,
    ss58: identity.ss58Address
  };

  let api;
  try {
    api = await connect();
    checkGenesis(api);
    rec.liveBlock = (await api.rpc.chain.getHeader()).number.toNumber();
    rec.specVersion = api.runtimeVersion.specVersion.toNumber();
    const raw = await getFreeBalanceRaw(api, identity.ss58Address);
    rec.onChainBalance = Number(formatFlop(raw, 18, 6));
    console.log(`-> Block #${rec.liveBlock} (spec ${rec.specVersion}) | Số dư: ${formatFlop(raw)} FLOP`);

    // Luồng 1: Testnet Gateway OpenAI API (khi có FLOP_API_KEY)
    if (gatewayCred && !options.forceDirect) {
      const model = options.model || process.env.FLOP_MODEL || gatewayCred.model || config.api.defaultModel;
      const prompt = options.prompt || 'Explain Proof-of-Useful-Inference in one short sentence.';
      console.log(`-> Gọi Testnet Gateway (${model}) bằng ${gatewayCred.source}...`);
      const gw = await callOpenAiEndpoint(config.api.chatCompletions, gatewayCred.key, model, prompt);
      if (gw.statusCode === 200 && gw.json?.choices?.[0]) {
        rec.status = 'gateway_completed';
        rec.model = model;
        rec.usage = gw.json.usage || null;
        rec.replyPreview = String(gw.json.choices[0].message?.content || '').slice(0, 120);
        console.log(`-> Gateway OK (${model}): ${rec.replyPreview}`);
        return rec;
      }
      rec.gatewayStatus = gw.statusCode;
      rec.gatewayError = gw.json?.error || gw.raw?.slice(0, 160);
      rec.status = mapGatewayErrorStatus(gw.statusCode);
      console.log(`-> Gateway trả về HTTP ${gw.statusCode} (${rec.status}): ${rec.gatewayError}`);
      return rec;
    }

    if (raw === 0n) {
      rec.status = 'awaiting_faucet_grant';
      return rec;
    }

    const pair = await getKeypair(identity);

    // Luồng 2: Direct Session qua Miner Indexer (https://flop.tensormesh.app)
    if (!minerUrl) {
      let target = options.minerObj || null;
      if (!target) {
        const rawMiners = await fetchReadyMiners();
        if (!rawMiners.length) {
          rec.status = 'no_ready_miners_found';
          console.log('-> Không tìm thấy miner sẵn sàng từ indexer.');
          return rec;
        }
        const miners = await rankBestMiners(rawMiners);
        if (options.model) {
          target = miners.find((m) => m.model === options.model) || miners[0];
        } else {
          target = miners[0];
        }
      }

      const minEscrow = Number(target.minEscrowFlop || 0.9);
      const escrowFlop = Math.max(Number(options.escrowFlop || minEscrow), minEscrow);
      const estFee = await estimateForceOpenFeeFlop(api, identity.ss58Address, escrowFlop);
      const maxSafeFee = Number(options.maxFeeFlop || MAX_SAFE_FEE_FLOP);
      if (estFee !== null && estFee > maxSafeFee && !options.allowHighFee) {
        rec.status = 'gas_fee_too_high';
        rec.estimatedFeeFlop = estFee;
        console.log(`-> Tạm dừng: phí gas mạng đang tăng đột biến (${estFee.toFixed(4)} FLOP > ${maxSafeFee} FLOP) — giữ FLOP trong ví, không gửi giao dịch.`);
        return rec;
      }
      const feeBuffer = estFee !== null ? estFee * 1.35 + 0.1 : 0.25;
      if (rec.onChainBalance < escrowFlop + feeBuffer) {
        rec.status = 'insufficient_balance_for_escrow';
        rec.estimatedFeeFlop = estFee;
        console.log(`-> Số dư (${rec.onChainBalance} FLOP) chưa đủ cho escrow ${escrowFlop} FLOP + phí dự phòng (${feeBuffer.toFixed(3)} FLOP).`);
        return rec;
      }

      const prompt = promptFor(target.model, options.prompt);
      console.log(`-> Mở phiên Direct Session tới miner ${target.miner.slice(0, 12)}... (${target.model}, escrow ${escrowFlop} FLOP)...`);
      const res = await sdk.runDirectSession({
        api,
        signer: pair,
        miner: target.miner,
        endpoint: target.endpoint,
        model: target.model,
        chat: {
          version: 'flop.chat-turn.v2',
          model: target.model,
          messages: [
            { role: 'system', content: 'You are a helpful, concise assistant.' },
            { role: 'user', content: prompt }
          ]
        },
        maxTokens: options.maxTokens || 256,
        maxDurationSeconds: 1200,
        maxFlop: flopToRaw(escrowFlop),
        via: 'force',
        indexerUrl: config.api.minerIndexer,
        onPrepared: async (intent) => {
          console.log(`   [1/3] Đã chuẩn bị channel ${String(intent.channelId).slice(0, 14)}..., đang mở trên chuỗi & gửi prompt...`);
        },
        onVerified: async (receipt) => {
          console.log(`   [2/3] Miner đã trả lời & xác thực biên lai (G_n=${receipt.gN?.toString?.() ?? '?'}), đang settle on-chain...`);
        }
      });

      const s = res.settlement || {};
      const afterVoucher = await getAgentVoucherBalanceRaw(api, identity.ss58Address);
      rec.status = 'settled';
      rec.channelId = typeof res.channelId === 'string' ? res.channelId : String(res.channelId);
      rec.miner = res.miner;
      rec.model = target.model;
      rec.escrowFlop = escrowFlop;
      rec.settleTx = res.settleTx || s.txHash || null;
      rec.gn = (s.aggregateGn ?? res.receipts?.[0]?.gN)?.toString?.() ?? null;
      rec.voucherAfter = Number(formatFlop(afterVoucher, 18, 6));
      rec.replyPreview = cleanReply(res.reply).slice(0, 140);
      console.log(`   [3/3] SETTLED! Tx: ${rec.settleTx || 'N/A'} | Voucher hiện có: ${formatFlop(afterVoucher)}`);
      if (rec.replyPreview) console.log(`-> AI trả lời: ${rec.replyPreview}`);
      return rec;
    }

    // Luồng 3: Direct miner URL thủ công (FLOP_MINER_URL)
    const client = sdk.FlopClient.fromApi(api, pair);
    let intent;
    if (fs.existsSync(INTENT)) {
      intent = JSON.parse(fs.readFileSync(INTENT, 'utf8'));
      console.log('-> Dùng lại purchase_intent.json đang dở.');
    } else {
      intent = await client.prepareInferenceSession({
        minerUrl,
        escrowFlop: options.escrowFlop || 0.01,
        maxTurns: 1
      });
      fs.writeFileSync(INTENT, JSON.stringify(intent), { mode: 0o600, flag: 'wx' });
    }
    const result = await client.buyInferenceSession({
      intent,
      prompt: options.prompt || 'Explain Proof-of-Useful-Inference in one sentence.'
    });
    fs.unlinkSync(INTENT);
    rec.status = result.status;
    rec.channelId = result.channelId;
    rec.turnsVerified = result.turnsVerified;
    console.log(`-> ${result.status} | channel ${result.channelId}`);
    return rec;
  } catch (err) {
    rec.status = 'error';
    rec.error = err.message;
    const minReq = parseMinimumEscrow(err.message);
    if (minReq !== null) {
      rec.minRequiredEscrow = minReq;
      console.log(`-> Lỗi: ${err.message} (Miner yêu cầu tối thiểu ${minReq} FLOP)`);
    } else {
      console.log(`-> Lỗi: ${err.message}`);
    }
    return rec;
  } finally {
    saveHistory(rec);
    if (api) { try { await api.disconnect(); } catch {} }
  }
}

if (require.main === module) runRealInferenceSession().then(() => process.exit(0));
module.exports = {
  runRealInferenceSession,
  loadGatewayKey,
  fetchReadyMiners,
  fetchGatewayModels,
  mapGatewayErrorStatus,
  promptFor,
  cleanReply,
  parseMinimumEscrow,
  summarizeFlopscan,
  scoreMiner,
  rankBestMiners,
  probeMinerEndpoint,
  pickStrictAutoFarmMiner,
  estimateForceOpenFeeFlop,
  estimateSessionFeeBreakdown,
  MAX_SAFE_FEE_FLOP
};
