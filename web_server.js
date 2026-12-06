/**
 * FLOP Network Testnet - Local Web Control Center Server (127.0.0.1 only)
 * Tối ưu kết nối RPC dùng chung, đồng bộ trực tiếp FlopScan (channels/vouchers) và lịch sử đầy đủ.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec, spawnSync } = require('child_process');
const config = require('./config');
const {
  connect, getFreeBalanceRaw, getAgentVoucherBalanceRaw,
  formatFlop, fetchJson, getKeypair
} = require('./chain');
const { loadIdentity } = require('./technocore_signer');
const { generateAgentIdentity } = require('./generate_agent');
const { claimWithRetry, getFaucetLimits, checkAndAutoClaim } = require('./faucet_claim');
const { runRealInferenceSession, fetchReadyMiners, loadGatewayKey, estimateForceOpenFeeFlop, MAX_SAFE_FEE_FLOP } = require('./run_inference');

const HOST = config.web.host;
const PORT = config.web.port;

const EXPLORER_CACHE_FILE = path.join(__dirname, 'explorer_cache.json');
let sharedApi = null;
let sharedApiPromise = null;
let cachedExplorerChannels = null;
let cachedExplorerVouchers = null;

try {
  if (fs.existsSync(EXPLORER_CACHE_FILE)) {
    const c = JSON.parse(fs.readFileSync(EXPLORER_CACHE_FILE, 'utf8'));
    if (Array.isArray(c.channels)) cachedExplorerChannels = c.channels;
    if (c.vouchers && Array.isArray(c.vouchers.streams)) cachedExplorerVouchers = c.vouchers;
  }
} catch {}

function saveExplorerCache() {
  try {
    fs.writeFileSync(EXPLORER_CACHE_FILE, JSON.stringify({
      updatedAt: new Date().toISOString(),
      channels: cachedExplorerChannels,
      vouchers: cachedExplorerVouchers
    }, null, 2), 'utf8');
  } catch {}
}

async function getSharedApi() {
  if (sharedApi && sharedApi.isConnected) return sharedApi;
  if (!sharedApiPromise) {
    sharedApiPromise = connect(config.network.rpcWebSocket, 15000)
      .then((api) => {
        sharedApi = api;
        api.on('disconnected', () => { if (sharedApi === api) sharedApi = null; });
        api.on('error', () => {});
        sharedApiPromise = null;
        return api;
      })
      .catch((err) => {
        sharedApiPromise = null;
        throw err;
      });
  }
  return sharedApiPromise;
}

let activeJob = {
  id: 0,
  type: null,
  running: false,
  stopRequested: false,
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  logs: [],
  result: null,
  error: null
};

let autoFaucetTimer = null;
let autoFaucetBusy = false;
const autoFaucetState = {
  enabled: false,
  intervalMinutes: 3,
  lastCheckAt: null,
  lastAction: 'idle',
  lastMessage: 'Đang tắt'
};

async function runAutoFaucetTick() {
  if (!autoFaucetState.enabled || autoFaucetBusy || activeJob.running) return;
  autoFaucetBusy = true;
  try {
    const id = ensureIdentity();
    const out = await checkAndAutoClaim(id, { getApi: getSharedApi });
    autoFaucetState.lastCheckAt = new Date().toISOString();
    autoFaucetState.lastAction = out.action;
    autoFaucetState.lastMessage = out.message;
  } catch (e) {
    autoFaucetState.lastCheckAt = new Date().toISOString();
    autoFaucetState.lastAction = 'error';
    autoFaucetState.lastMessage = e.message;
  } finally {
    autoFaucetBusy = false;
  }
}

function setAutoFaucet(enabled, intervalMinutes = 3) {
  const mins = Math.min(60, Math.max(2, Math.floor(Number(intervalMinutes) || 3)));
  autoFaucetState.enabled = Boolean(enabled);
  autoFaucetState.intervalMinutes = mins;
  if (autoFaucetTimer) { clearInterval(autoFaucetTimer); autoFaucetTimer = null; }
  if (autoFaucetState.enabled) {
    autoFaucetState.lastMessage = `Đang theo dõi Faucet (mỗi ${mins} phút)...`;
    autoFaucetTimer = setInterval(runAutoFaucetTick, mins * 60 * 1000);
    runAutoFaucetTick();
  } else {
    autoFaucetState.lastAction = 'idle';
    autoFaucetState.lastMessage = 'Đang tắt';
  }
  return { ok: true, autoFaucet: autoFaucetState };
}

async function recoverChannelOnChain(api, pair, curBlock, chId) {
  const onChain = await api.query.computeChannel.channels(chId);
  if (onChain.isNone) return { status: 'missing' };
  const ch = onChain.unwrap();
  const stateStr = ch.state?.toString?.() || '';
  const openedAt = Number(ch.openedAt?.toString?.() || 0);
  const maxDur = Number(ch.sla?.maxDuration?.toString?.() || 1200);
  const ackDeadline = Number(ch.ackDeadline?.toString?.() || 0);
  const challengeEnd = Number(ch.challengeEnd?.toString?.() || 0);
  const escrowStr = formatFlop(BigInt(ch.escrow.toString()), 18, 4);

  const submit = (method) => new Promise((resolve, reject) => {
    api.tx.computeChannel[method](chId).signAndSend(pair, ({ status, dispatchError }) => {
      if (dispatchError) {
        const msg = dispatchError.isModule
          ? api.registry.findMetaError(dispatchError.asModule).name
          : dispatchError.toString();
        reject(new Error(msg));
      } else if (status.isInBlock || status.isFinalized) {
        resolve(status.isInBlock ? status.asInBlock.toHex() : status.asFinalized.toHex());
      }
    }).catch(reject);
  });

  if (stateStr === 'Settling') {
    if (!challengeEnd || curBlock < challengeEnd) {
      return { status: 'waiting', stateStr, remaining: Math.max(0, challengeEnd - curBlock), escrowStr };
    }
    const bh = await submit('finalize');
    return { status: 'recovered', method: 'finalize', blockHash: bh, escrowStr };
  }

  if (stateStr === 'PendingAck') {
    const deadline = ackDeadline || (openedAt + maxDur);
    if (curBlock <= deadline) {
      return { status: 'waiting', stateStr, remaining: deadline - curBlock, escrowStr };
    }
    const bh = await submit('expireForceOpen');
    return { status: 'recovered', method: 'expireForceOpen', blockHash: bh, escrowStr };
  }

  if (stateStr !== 'Open') {
    return { status: 'skipped', stateStr, escrowStr };
  }
  if (curBlock <= openedAt + maxDur) {
    return { status: 'waiting', stateStr, remaining: openedAt + maxDur - curBlock, escrowStr };
  }
  try {
    const bh = await submit('timeout');
    return { status: 'recovered', method: 'timeout', blockHash: bh, escrowStr };
  } catch (e1) {
    const bh2 = await submit('expireForceOpen');
    return { status: 'recovered', method: 'expireForceOpen', blockHash: bh2, escrowStr, note: e1.message };
  }
}

function ensureIdentity() {
  const hasEnv = Boolean((process.env.FLOP_WALLET_SEED || '').trim() || (process.env.FLOP_WALLET_MNEMONIC || '').trim());
  const p = path.join(__dirname, 'agent_identity.json');
  if (!hasEnv && !fs.existsSync(p)) generateAgentIdentity({ quiet: true });
  return loadIdentity();
}

function readJsonArray(filename) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, filename), 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function appendJobLog(line) {
  const ts = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  activeJob.logs.push(`[${ts}] ${line}`);
  if (activeJob.logs.length > 150) activeJob.logs.shift();
}

function startJob(type, fn) {
  if (activeJob.running) {
    return { ok: false, error: `Đang chạy tác vụ "${activeJob.type}". Vui lòng đợi hoàn tất.` };
  }
  activeJob = {
    id: activeJob.id + 1,
    type,
    running: true,
    stopRequested: false,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    logs: [],
    result: null,
    error: null
  };
  appendJobLog(`Bắt đầu: ${type}`);

  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => {
    const msg = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    appendJobLog(msg);
    origLog.apply(console, args);
  };
  console.error = (...args) => {
    const msg = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    appendJobLog(`ERR: ${msg}`);
    origErr.apply(console, args);
  };

  Promise.resolve()
    .then(fn)
    .then((res) => {
      activeJob.result = res ?? null;
      activeJob.status = 'done';
      appendJobLog(`Hoàn tất: ${type}`);
    })
    .catch((err) => {
      activeJob.error = err.message || String(err);
      activeJob.status = 'error';
      appendJobLog(`Lỗi: ${activeJob.error}`);
    })
    .finally(() => {
      console.log = origLog;
      console.error = origErr;
      activeJob.running = false;
      activeJob.finishedAt = new Date().toISOString();
    });

  return { ok: true, jobId: activeJob.id };
}

function normalizeClaimEntry(entry) {
  const raw = String(entry.agentApi || '');
  const success = raw === 'paid_or_accepted' || raw === 'success';
  let reasonText = entry.reason || '';
  if (!reasonText) {
    if (success) reasonText = 'Đã gửi yêu cầu / cấp token thành công';
    else if (raw.includes('429')) reasonText = 'Bị giới hạn cooldown 24h hoặc limit IP (HTTP 429)';
    else if (raw.includes('503')) reasonText = 'Faucet tạm hết pool / low_balance (HTTP 503)';
    else if (raw.includes('401')) reasonText = 'Lỗi chữ ký xác thực ví (HTTP 401)';
    else if (raw.includes('404')) reasonText = 'Route API không tồn tại (HTTP 404)';
    else if (raw.includes('net')) reasonText = 'Lỗi kết nối mạng tới Faucet';
    else reasonText = raw || 'Không xác định';
  }
  if (entry.retryAfter) reasonText += ` · Chờ ${Math.ceil(entry.retryAfter / 60)} phút`;
  return {
    timestamp: entry.timestamp,
    firstTimestamp: entry.firstTimestamp || null,
    repeatCount: entry.repeatCount || 1,
    success,
    statusLabel: success ? 'Faucet thành công' : 'Faucet thất bại',
    reasonText,
    technocore: entry.technocore === 'recorded' ? 'Đã ghi nhận' : (entry.technocore || '-')
  };
}

function formatEvidenceLabel(ev) {
  if (ev === 'WITNESS_ONLY') return 'Witness only, not verified';
  if (ev === 'VERIFIED') return 'Verified';
  if (ev === 'NONE' || !ev) return 'Chưa có proof';
  return ev;
}

function mergeInferences(explorerChannels, localHistory) {
  const localByChannel = new Map();
  for (const item of localHistory) {
    if (item.channelId) localByChannel.set(String(item.channelId).toLowerCase(), item);
  }

  if (Array.isArray(explorerChannels) && explorerChannels.length) {
    const merged = explorerChannels.map((ch) => {
      const local = localByChannel.get(String(ch.channelId || '').toLowerCase()) || {};
      const minerPaidFlop = ch.minerPaid ? Number(formatFlop(BigInt(ch.minerPaid), 18, 4)) : 0;
      const escrowFlop = ch.escrow ? Number(formatFlop(BigInt(ch.escrow), 18, 4)) : (local.escrowFlop || 0);
      return {
        timestamp: new Date(ch.updatedAt || ch.openedAt || Date.now()).toISOString(),
        channelId: ch.channelId,
        miner: ch.miner,
        model: local.model || 'Direct Channel',
        escrowFlop,
        minerPaidFlop,
        gn: ch.aggregateGn || local.gn || null,
        status: ch.status || 'unknown',
        paymentStatus: ch.paymentStatus || (ch.status === 'settled' ? 'PAID' : 'LOCKED'),
        evidenceLabel: formatEvidenceLabel(ch.evidenceStatus),
        finalized: ch.observationHead === 'finalized',
        settleTx: ch.settlement?.extrinsicHash || local.settleTx || null,
        replyPreview: local.replyPreview || ''
      };
    });
    merged.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    return merged;
  }

  return [...localHistory].reverse()
    .filter((x) => x.status === 'settled' || x.status === 'open' || x.channelId)
    .map((x) => ({
      timestamp: x.timestamp,
      channelId: x.channelId || null,
      miner: x.miner || '',
      model: x.model || '-',
      escrowFlop: x.escrowFlop || 0,
      minerPaidFlop: x.status === 'settled' ? Number(((x.minerPaidFlop ?? x.escrowFlop ?? 0) * (x.minerPaidFlop ? 1 : 0.85)).toFixed(4)) : 0,
      gn: x.gn || null,
      status: x.status || 'unknown',
      paymentStatus: x.status === 'settled' ? 'PAID' : 'LOCKED',
      evidenceLabel: x.status === 'settled' ? 'Witness only, not verified' : 'Chưa có proof',
      finalized: x.status === 'settled',
      settleTx: x.settleTx || null,
      replyPreview: x.replyPreview || x.error || ''
    }));
}

async function getFullState() {
  const identity = ensureIdentity();
  const gatewayCred = loadGatewayKey();
  const explorerBase = config.network.chainExplorer;

  const chainPromise = (async () => {
    try {
      const api = await getSharedApi();
      const [header, account, freeRaw, voucherRaw, estimatedFeeFlop] = await Promise.all([
        api.rpc.chain.getHeader(),
        api.query.system.account(identity.ss58Address),
        getFreeBalanceRaw(api, identity.ss58Address),
        getAgentVoucherBalanceRaw(api, identity.ss58Address),
        estimateForceOpenFeeFlop(api, identity.ss58Address, 5)
      ]);
      let campaignActive = config.voucher.campaignLive;
      let cutoffBlock = config.voucher.startBlock;
      try {
        const [camp, cut] = await Promise.all([
          api.query.campaign?.campaign?.(),
          api.query.retainedMint?.cutoff?.()
        ]);
        if (camp) campaignActive = camp.isSome;
        if (cut) cutoffBlock = Number(String(cut.toHuman()).replace(/,/g, '')) || cutoffBlock;
      } catch {}
      return {
        connected: true,
        block: header.number.toNumber(),
        specVersion: api.runtimeVersion.specVersion.toNumber(),
        genesisHash: api.genesisHash.toHex(),
        nonce: account.nonce.toNumber(),
        balanceFlop: Number(formatFlop(freeRaw, 18, 4)),
        voucherFlop: Number(formatFlop(voucherRaw, 18, 4)),
        estimatedFeeFlop,
        maxSafeFeeFlop: MAX_SAFE_FEE_FLOP,
        campaignActive,
        cutoffBlock
      };
    } catch (err) {
      sharedApi = null;
      return { connected: false, error: err.message };
    }
  })();

  const [chainState, miners, gatewayModels, gwIndex, limitsRes, expChannelsRes, expVouchersRes] = await Promise.all([
    chainPromise,
    fetchReadyMiners(),
    fetchJson(config.api.models, 8000),
    fetchJson(`${config.api.testnetGateway}/v1`, 6000),
    getFaucetLimits(),
    fetchJson(`${explorerBase}/api/compute-channels?agent=${identity.ss58Address}&limit=200`, 15000),
    fetchJson(`${explorerBase}/api/accounts/${identity.ss58Address}/vouchers`, 15000)
  ]);

  const localInferences = readJsonArray('inference_history.json');
  const localClaims = readJsonArray('claim_history.json');

  let cacheUpdated = false;
  if (Array.isArray(expChannelsRes?.data)) { cachedExplorerChannels = expChannelsRes.data; cacheUpdated = true; }
  if (Array.isArray(expVouchersRes?.streams)) { cachedExplorerVouchers = expVouchersRes; cacheUpdated = true; }
  if (cacheUpdated) saveExplorerCache();

  const explorerChannels = cachedExplorerChannels;
  const effectiveVouchers = cachedExplorerVouchers;
  const mergedInferences = mergeInferences(explorerChannels, localInferences);

  const settledList = mergedInferences.filter((x) => x.status === 'settled');
  const openList = mergedInferences.filter((x) => x.status === 'open');
  const inferenceSpentFlop = settledList.reduce((sum, x) => sum + Number(x.minerPaidFlop || 0), 0);

  const agentStream = Array.isArray(effectiveVouchers?.streams)
    ? effectiveVouchers.streams.find((s) => s.source === 'Agent') || effectiveVouchers.streams[0]
    : null;

  const voucherSummary = {
    totalMinted: agentStream?.totalUnits
      ? Number(formatFlop(BigInt(agentStream.totalUnits), 18, 4))
      : (chainState.voucherFlop ?? 0),
    mints: agentStream?.mints ?? settledList.length,
    firstBlock: agentStream?.firstBlock || null,
    lastBlock: agentStream?.lastBlock || null,
    inferenceSpentFlop: Number(inferenceSpentFlop.toFixed(4)),
    settledChannels: settledList.length,
    openChannels: openList.length,
    totalChannels: mergedInferences.length,
    paidCount: settledList.filter((x) => x.paymentStatus === 'PAID').length,
    witnessOnlyCount: settledList.filter((x) => x.evidenceLabel === 'Witness only, not verified').length
  };

  const faucetSum = limitsRes?.summary || null;
  return {
    updatedAt: new Date().toISOString(),
    identity: {
      did: identity.did,
      ss58Address: identity.ss58Address,
      network: identity.network || 'flop-testnet',
      explorerUrl: `${explorerBase}/account/${identity.ss58Address}`
    },
    chain: chainState,
    voucherSummary,
    faucet: faucetSum ? {
      status: faucetSum.status,
      pendingGrants: faucetSum.pendingGrants,
      grantFlop: faucetSum.grantFlop,
      refillFlop: faucetSum.refillFlop,
      minimumRefillSpendFlop: faucetSum.minimumRefillSpendFlop,
      remainingDailyFlop: faucetSum.dailyRemainingFlop,
      rolloverRequiresSpend: faucetSum.rolloverRequiresSpend,
      rewardGuidance: faucetSum.rewardGuidance,
      pools: faucetSum.pools
    } : null,
    miners: {
      readyCount: miners.length,
      list: miners.slice(0, 30)
    },
    gateway: {
      url: config.api.testnetGateway,
      hasApiKey: Boolean(gatewayCred),
      keySource: gatewayCred?.source || null,
      walletEnrollment: gwIndex?.wallet_enrollment || null,
      models: Array.isArray(gatewayModels?.data) ? gatewayModels.data.map((m) => ({
        id: m.id,
        name: m.name || m.id,
        miners: m['x-flop']?.price_sources?.length ?? 0
      })) : []
    },
    history: {
      inferences: mergedInferences,
      claims: [...localClaims].reverse().map(normalizeClaimEntry)
    },
    autoFaucet: autoFaucetState,
    job: activeJob
  };
}

function sendJson(res, code, data) {
  const buf = Buffer.from(JSON.stringify(data));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store'
  });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) reject(new Error('Payload too large'));
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function isLoopbackRequest(req) {
  const host = String(req.headers.host || '');
  const origin = String(req.headers.origin || '');
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return false;
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host);
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function createWebServer() {
  return http.createServer(async (req, res) => {
    if (!isLoopbackRequest(req)) return sendJson(res, 403, { error: 'Forbidden host/origin' });
    if (req.method === 'POST' && req.headers['x-flop-local'] !== '1') {
      return sendJson(res, 403, { error: 'Missing X-Flop-Local header' });
    }
    const u = new URL(req.url, `http://${HOST}:${PORT}`);

    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/dashboard.html')) {
      const html = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (req.method === 'GET' && u.pathname === '/api/state') {
      try {
        return sendJson(res, 200, await getFullState());
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
    }

    if (req.method === 'GET' && u.pathname === '/api/gas') {
      try {
        const identity = ensureIdentity();
        const api = await getSharedApi();
        const [header, account, estimatedFeeFlop] = await Promise.all([
          api.rpc.chain.getHeader(),
          api.query.system.account(identity.ss58Address),
          estimateForceOpenFeeFlop(api, identity.ss58Address, 5)
        ]);
        return sendJson(res, 200, {
          block: header.number.toNumber(),
          nonce: account.nonce.toNumber(),
          estimatedFeeFlop,
          maxSafeFeeFlop: MAX_SAFE_FEE_FLOP,
          updatedAt: new Date().toISOString()
        });
      } catch (e) {
        sharedApi = null;
        return sendJson(res, 500, { error: e.message });
      }
    }

    if (req.method === 'GET' && u.pathname === '/api/job') {
      return sendJson(res, 200, activeJob);
    }

    if (req.method === 'POST' && u.pathname === '/api/action/stop') {
      if (activeJob.running) {
        activeJob.stopRequested = true;
        appendJobLog('Đã nhận lệnh dừng: sẽ dừng sau khi phiên hiện tại hoàn tất.');
      }
      return sendJson(res, 200, { ok: true, stopRequested: activeJob.stopRequested });
    }

    if (req.method === 'POST' && u.pathname === '/api/action/recover') {
      let body = {};
      try { body = await readBody(req); } catch {}
      const id = ensureIdentity();
      return sendJson(res, 200, startJob('Thu hồi FLOP từ Channel kẹt', async () => {
        const api = await getSharedApi();
        const pair = await getKeypair(id);
        const curBlock = (await api.rpc.chain.getHeader()).number.toNumber();
        let targets = body.channelId ? [String(body.channelId)] : [];
        if (!targets.length) {
          const exp = await fetchJson(`${config.network.chainExplorer}/api/compute-channels?agent=${id.ss58Address}&limit=200`, 12000);
          const list = Array.isArray(exp?.data) ? exp.data : (cachedExplorerChannels || []);
          targets = list
            .filter((c) => ['open', 'pendingack', 'settling'].includes(String(c.status || '').toLowerCase()))
            .map((c) => c.channelId);
        }
        if (!targets.length) {
          console.log('Không có channel nào đang ở trạng thái open/pendingAck/settling.');
          return { recovered: 0 };
        }
        let recovered = 0;
        for (const chId of targets) {
          const r = await recoverChannelOnChain(api, pair, curBlock, chId);
          if (r.status === 'missing') {
            console.log(`Channel ${chId.slice(0, 14)}... không còn tồn tại trên chuỗi.`);
          } else if (r.status === 'skipped') {
            console.log(`Channel ${chId.slice(0, 14)}... trạng thái ${r.stateStr}, bỏ qua.`);
          } else if (r.status === 'waiting') {
            console.log(`Channel ${chId.slice(0, 14)}... (${r.stateStr}) chưa hết hạn (còn ${r.remaining} blocks).`);
          } else if (r.status === 'recovered') {
            console.log(`✔ Thu hồi thành công ${r.escrowStr} FLOP qua ${r.method}() tại block ${r.blockHash}`);
            recovered++;
          }
        }
        // Xóa cache cũ để lần làm mới tiếp theo lấy trạng thái mới từ FlopScan
        cachedExplorerChannels = null;
        return { recovered };
      }));
    }

    if (req.method === 'POST' && u.pathname === '/api/action/faucet') {
      let body = {};
      try { body = await readBody(req); } catch {}
      const next = body.enabled !== undefined ? Boolean(body.enabled) : !autoFaucetState.enabled;
      return sendJson(res, 200, setAutoFaucet(next, body.intervalMinutes));
    }

    if (req.method === 'POST' && u.pathname === '/api/action/inference') {
      let body;
      try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: e.message }); }
      if (body.apiKey && typeof body.apiKey === 'string') process.env.FLOP_API_KEY = body.apiKey.trim();
      const count = Math.min(5, Math.max(1, Math.floor(Number(body.count) || 1)));
      const autoRandom = Boolean(body.autoRandom);
      const firstMinerObj = body.miner && body.endpoint && body.model
        ? { miner: body.miner, endpoint: body.endpoint, model: body.model, minEscrowFlop: body.minEscrowFlop || '0.9' }
        : null;

      const randomPrompts = [
        'Explain Proof-of-Useful-Inference in one short sentence.',
        'Summarize why decentralized AI compute matters in one sentence.',
        'Explain HTLC atomic swaps in 2 short sentences.',
        'What is Substrate finality? Answer in under 20 words.',
        'Compare Layer 1 vs Layer 2 scaling in 2 concise bullet points.',
        'Give 2 quick benefits of on-chain compute channels.'
      ];

      const label = count > 1 ? `Chạy Batch ${count} phiên Inference` : 'Chạy Inference On-Chain';
      return sendJson(res, 200, startJob(label, async () => {
        const results = [];
        for (let i = 1; i <= count; i++) {
          if (activeJob.stopRequested) {
            console.log(`Đã dừng theo yêu cầu người dùng trước phiên ${i}/${count}.`);
            break;
          }
          if (count > 1) console.log(`\n=== [PHIÊN ${i}/${count}] ===`);
          let minerObj = i === 1 ? firstMinerObj : null;
          let escrowFlop = i === 1 && body.escrowFlop ? Number(body.escrowFlop) : undefined;
          let prompt = i === 1 && body.prompt ? body.prompt : undefined;

          if (autoRandom || i > 1) {
            const miners = await fetchReadyMiners();
            if (miners.length) {
              minerObj = miners[Math.floor(Math.random() * miners.length)];
              escrowFlop = Number(minerObj.minEscrowFlop || 0.9);
            }
            prompt = randomPrompts[Math.floor(Math.random() * randomPrompts.length)];
          }

          const res = await runRealInferenceSession({
            minerObj,
            model: body.model || undefined,
            escrowFlop,
            prompt,
            forceDirect: Boolean(body.forceDirect)
          });
          results.push(res);
          const stopStatuses = new Set(['insufficient_balance_for_escrow', 'awaiting_faucet_grant', 'unauthorized', 'insufficient_funds', 'model_not_found']);
          if (stopStatuses.has(res.status)) {
            console.log(`Dừng batch sớm do trạng thái: ${res.status}.`);
            break;
          }
        }
        return count === 1 ? results[0] : results;
      }));
    }

    if (req.method === 'POST' && u.pathname === '/api/action/run-all') {
      const id = ensureIdentity();
      return sendJson(res, 200, startJob('Chạy Toàn Bộ (Auto)', async () => {
        const api = await getSharedApi();
        const raw = await getFreeBalanceRaw(api, id.ss58Address);
        let faucet = null;
        if (Number(formatFlop(raw, 18, 4)) < config.faucet.minBalanceFlop) {
          faucet = await claimWithRetry(id);
        }
        const inference = await runRealInferenceSession();
        return { faucet, inference };
      }));
    }

    if (req.method === 'POST' && u.pathname === '/api/action/test-offline') {
      return sendJson(res, 200, startJob('Kiểm thử Offline', async () => {
        const r = spawnSync(process.execPath, [path.join(__dirname, 'test_offline.js')], { cwd: __dirname, encoding: 'utf8' });
        console.log((r.stdout || r.stderr || '').trim());
        if (r.status !== 0) throw new Error(`Exit code ${r.status}`);
        return { passed: true };
      }));
    }

    if (req.method === 'POST' && u.pathname === '/api/action/credential') {
      return sendJson(res, 200, startJob('Kiểm tra Gateway Credential', async () => {
        const cliBin = path.join(__dirname, 'node_modules', '@flop-labs', 'cli', 'dist', 'cli.js');
        const r = spawnSync(process.execPath, [cliBin, '--network', 'testnet', 'agent', 'credential', '--json'], { cwd: __dirname, encoding: 'utf8' });
        console.log((r.stdout || r.stderr || '').trim());
        return { exitCode: r.status };
      }));
    }

    return sendJson(res, 404, { error: 'Not found' });
  });
}

if (require.main === module) {
  const server = createWebServer();
  server.listen(PORT, HOST, () => {
    const url = `http://${HOST}:${PORT}/`;
    console.log(`\nFLOP Web Control Center đang chạy tại: ${url}`);
    console.log('Giữ cửa sổ này mở khi thao tác trên trình duyệt. Nhấn Ctrl+C để dừng.\n');
    if (!process.argv.includes('--no-open')) openBrowser(url);
  });
}

module.exports = { createWebServer, getFullState };
