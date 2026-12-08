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
const { claimWithRetry, getFaucetLimits, checkAndAutoClaim, shouldPersistClaimHistory } = require('./faucet_claim');
const { runRealInferenceSession, fetchReadyMiners, loadGatewayKey, rankBestMiners, pickStrictAutoFarmMiner, estimateForceOpenFeeFlop, estimateSessionFeeBreakdown, MAX_SAFE_FEE_FLOP } = require('./run_inference');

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

let autoFarmTimer = null;
let autoFarmBusy = false;
const autoFarmState = {
  enabled: false,
  intervalMinutes: 3,
  lastCheckAt: null,
  lastAction: 'idle',
  lastMessage: 'Đang tắt'
};

async function runWithConsoleCapture(fn) {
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
  try {
    return await fn();
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

let autoFaucetCooldownTimer = null;

function scheduleAutoFaucetNext(delayMs) {
  if (autoFaucetTimer) { clearInterval(autoFaucetTimer); autoFaucetTimer = null; }
  if (autoFaucetCooldownTimer) { clearTimeout(autoFaucetCooldownTimer); autoFaucetCooldownTimer = null; }
  if (!autoFaucetState.enabled) return;
  if (delayMs && delayMs > autoFaucetState.intervalMinutes * 60 * 1000) {
    autoFaucetCooldownTimer = setTimeout(() => {
      autoFaucetCooldownTimer = null;
      if (autoFaucetState.enabled) {
        autoFaucetTimer = setInterval(runAutoFaucetTick, autoFaucetState.intervalMinutes * 60 * 1000);
        runAutoFaucetTick();
      }
    }, Math.min(delayMs + 2000, 24 * 60 * 60 * 1000));
  } else {
    autoFaucetTimer = setInterval(runAutoFaucetTick, autoFaucetState.intervalMinutes * 60 * 1000);
  }
}

async function runAutoFaucetTick() {
  if (!autoFaucetState.enabled || autoFaucetBusy || activeJob.running) return;
  autoFaucetBusy = true;
  try {
    const id = ensureIdentity();
    appendJobLog('[Auto-Faucet] Đang kiểm tra điều kiện claim Faucet...', true);
    const out = await runWithConsoleCapture(() => checkAndAutoClaim(id, {
      getApi: getSharedApi,
      shouldStop: () => !autoFaucetState.enabled
    }));
    autoFaucetState.lastCheckAt = new Date().toISOString();
    autoFaucetState.lastAction = out.action;
    autoFaucetState.lastMessage = out.message;
    appendJobLog(`[Auto-Faucet] ${out.action}: ${out.message}`, true);

    const cooldownUntil = out.cooldownUntil || out.result?.api?.cooldownUntil || null;
    if (cooldownUntil) {
      const remMs = new Date(cooldownUntil).getTime() - Date.now();
      if (remMs > 0) {
        scheduleAutoFaucetNext(remMs);
        appendJobLog(`[Auto-Faucet] Đã hẹn tự thử lại sau ${Math.ceil(remMs / 60000)} phút (đúng lúc hết limit 24h).`, true);
      }
    }
  } catch (e) {
    autoFaucetState.lastCheckAt = new Date().toISOString();
    autoFaucetState.lastAction = 'error';
    autoFaucetState.lastMessage = e.message;
    appendJobLog(`[Auto-Faucet] Lỗi: ${e.message}`, true);
  } finally {
    autoFaucetBusy = false;
  }
}

function setAutoFaucet(enabled, intervalMinutes = 3) {
  const mins = Math.min(60, Math.max(2, Math.floor(Number(intervalMinutes) || 3)));
  autoFaucetState.enabled = Boolean(enabled);
  autoFaucetState.intervalMinutes = mins;
  if (autoFaucetTimer) { clearInterval(autoFaucetTimer); autoFaucetTimer = null; }
  if (autoFaucetCooldownTimer) { clearTimeout(autoFaucetCooldownTimer); autoFaucetCooldownTimer = null; }
  if (autoFaucetState.enabled) {
    autoFaucetState.lastMessage = `Đang theo dõi Faucet (mỗi ${mins} phút)...`;
    appendJobLog(`[Auto-Faucet] Đã BẬT (chu kỳ ${mins} phút).`);
    autoFaucetTimer = setInterval(runAutoFaucetTick, mins * 60 * 1000);
    runAutoFaucetTick();
  } else {
    autoFaucetState.lastAction = 'idle';
    autoFaucetState.lastMessage = 'Đang tắt';
    appendJobLog('[Auto-Faucet] Đã TẮT.');
  }
  return { ok: true, autoFaucet: autoFaucetState };
}

async function runAutoFarmTick() {
  if (!autoFarmState.enabled || autoFarmBusy || activeJob.running) return;
  autoFarmBusy = true;
  try {
    const id = ensureIdentity();
    const api = await getSharedApi();

    // 1. Kiểm tra channel đang mở/chờ trên FlopScan: tự thu hồi nếu hết hạn, tạm dừng nếu còn đang chờ
    const exp = await fetchJson(`${config.network.chainExplorer}/api/compute-channels?agent=${id.ss58Address}&limit=50`, 8000);
    const pending = Array.isArray(exp?.data)
      ? exp.data.filter((c) => ['open', 'pendingack', 'settling'].includes(String(c.status || '').toLowerCase()))
      : [];
    if (pending.length) {
      const pair = await getKeypair(id);
      const curBlock = (await api.rpc.chain.getHeader()).number.toNumber();
      let stillLocked = false;
      for (const ch of pending) {
        const r = await recoverChannelOnChain(api, pair, curBlock, ch.channelId).catch(() => null);
        if (r?.status === 'recovered') {
          cachedExplorerChannels = null;
          appendJobLog(`[Auto-Farm] Đã thu hồi ${r.escrowStr} FLOP từ channel kẹt (${r.method}).`);
        } else if (r?.status === 'waiting') {
          stillLocked = true;
        }
      }
      if (stillLocked) {
        autoFarmState.lastCheckAt = new Date().toISOString();
        autoFarmState.lastAction = 'waiting_pending_channel';
        autoFarmState.lastMessage = 'Đang có channel chưa hết hạn — tạm dừng mở thêm để tránh LOCKED FLOP.';
        appendJobLog(`[Auto-Farm] ${autoFarmState.lastMessage}`);
        return;
      }
    }

    // 2. Đo phí gas thực tế (siết chặt <= MAX_SAFE_FEE_FLOP = 0.1 FLOP)
    const rawMiners = await fetchReadyMiners();
    if (!rawMiners.length) {
      autoFarmState.lastCheckAt = new Date().toISOString();
      autoFarmState.lastAction = 'no_miners';
      autoFarmState.lastMessage = 'Không có miner sẵn sàng từ indexer.';
      appendJobLog(`[Auto-Farm] ${autoFarmState.lastMessage}`);
      return;
    }

    // 3. Siết chặt chọn Miner: phải settled >= 2 lần/2h, lastPaid <= 30p, stuck30m=0, strikes=0 & /health sống
    const picked = await pickStrictAutoFarmMiner(rawMiners);
    if (!picked) {
      autoFarmState.lastCheckAt = new Date().toISOString();
      autoFarmState.lastAction = 'no_strict_miner';
      autoFarmState.lastMessage = 'Chưa có miner đạt chuẩn an toàn (settled>=2/2h, gần nhất<=30p, không kẹt, HTTP sống).';
      appendJobLog(`[Auto-Farm] ${autoFarmState.lastMessage}`);
      return;
    }

    const { miner: target, stats } = picked;
    const minNeed = Number(target.minEscrowFlop || 5);
    const estFee = await estimateForceOpenFeeFlop(api, id.ss58Address, minNeed);
    if (estFee === null || estFee > MAX_SAFE_FEE_FLOP) {
      autoFarmState.lastCheckAt = new Date().toISOString();
      autoFarmState.lastAction = 'gas_fee_too_high';
      autoFarmState.lastMessage = estFee === null
        ? 'Không đo được phí gas — tạm hoãn để an toàn.'
        : `Phí gas đang cao (${estFee.toFixed(4)} > ${MAX_SAFE_FEE_FLOP} FLOP) — tạm hoãn.`;
      appendJobLog(`[Auto-Farm] ${autoFarmState.lastMessage}`);
      return;
    }

    // 4. Kiểm tra số dư đủ escrow + 1.5x phí + 0.25 FLOP dự phòng settle
    const freeFlop = Number(formatFlop(await getFreeBalanceRaw(api, id.ss58Address), 18, 4));
    const needTotal = minNeed + estFee * 1.5 + 0.25;
    if (freeFlop < needTotal) {
      autoFarmState.lastCheckAt = new Date().toISOString();
      autoFarmState.lastAction = 'insufficient_balance';
      autoFarmState.lastMessage = `Số dư ${freeFlop.toFixed(2)} FLOP < cần ${needTotal.toFixed(2)} FLOP (escrow ${minNeed} + dự phòng phí).`;
      appendJobLog(`[Auto-Farm] ${autoFarmState.lastMessage}`);
      return;
    }

    // 5. Đạt mọi điều kiện -> chạy 1 phiên Inference & Settle
    autoFarmState.lastCheckAt = new Date().toISOString();
    autoFarmState.lastAction = 'auto_farming';
    autoFarmState.lastMessage = `Đạt chuẩn! Mở phiên với miner ${target.miner.slice(0, 10)}... (paid2h=${stats.paid2h}, gas=${estFee.toFixed(4)})`;
    appendJobLog(`[Auto-Farm] ${autoFarmState.lastMessage}`);
    startJob('Auto-Farm Inference (An toàn)', () => runRealInferenceSession({
      minerObj: target,
      escrowFlop: minNeed,
      maxFeeFlop: MAX_SAFE_FEE_FLOP,
      prompt: 'Explain Proof-of-Useful-Inference in one short sentence.'
    }));
  } catch (e) {
    autoFarmState.lastCheckAt = new Date().toISOString();
    autoFarmState.lastAction = 'error';
    autoFarmState.lastMessage = e.message;
    appendJobLog(`[Auto-Farm] Lỗi: ${e.message}`);
  } finally {
    autoFarmBusy = false;
  }
}

function setAutoFarm(enabled, intervalMinutes = 3) {
  const mins = Math.min(60, Math.max(2, Math.floor(Number(intervalMinutes) || 3)));
  autoFarmState.enabled = Boolean(enabled);
  autoFarmState.intervalMinutes = mins;
  if (autoFarmTimer) { clearInterval(autoFarmTimer); autoFarmTimer = null; }
  if (autoFarmState.enabled) {
    autoFarmState.lastMessage = `Đang theo dõi (mỗi ${mins} phút, gas <= ${MAX_SAFE_FEE_FLOP} FLOP)...`;
    appendJobLog(`[Auto-Farm] Đã BẬT (chu kỳ ${mins} phút, gas <= ${MAX_SAFE_FEE_FLOP} FLOP, siết lọc miner).`);
    autoFarmTimer = setInterval(runAutoFarmTick, mins * 60 * 1000);
    runAutoFarmTick();
  } else {
    autoFarmState.lastAction = 'idle';
    autoFarmState.lastMessage = 'Đang tắt';
    appendJobLog('[Auto-Farm] Đã TẮT.');
  }
  return { ok: true, autoFarm: autoFarmState };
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

function appendJobLog(line, echoTerminal = false) {
  const ts = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  const formatted = `[${ts}] ${line}`;
  activeJob.logs.push(formatted);
  if (activeJob.logs.length > 150) activeJob.logs.shift();
  if (echoTerminal) process.stdout.write(formatted + '\n');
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
    else reasonText = raw || 'Không xác định';
  }
  if (entry.cooldownUntil) {
    const cuMs = new Date(entry.cooldownUntil).getTime();
    const remMs = cuMs - Date.now();
    if (remMs > 0) {
      const mins = Math.ceil(remMs / 60000);
      const hrs = Math.floor(mins / 60);
      const remM = mins % 60;
      const remStr = hrs > 0 ? `${hrs} giờ ${remM} phút` : `${mins} phút`;
      reasonText = `Limit 24h: còn ${remStr} (đến ${new Date(cuMs).toLocaleString('vi-VN')})`;
    } else {
      reasonText = `Đã hết limit 24h (lúc ${new Date(cuMs).toLocaleString('vi-VN')})`;
    }
  } else if (entry.retryAfter) {
    reasonText += ` · Chờ ${Math.ceil(entry.retryAfter / 60)} phút`;
  }
  return {
    timestamp: entry.timestamp,
    firstTimestamp: entry.firstTimestamp || null,
    repeatCount: entry.repeatCount || 1,
    cooldownUntil: entry.cooldownUntil || null,
    success,
    statusLabel: success ? 'Faucet thành công' : 'Limit 24h',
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
      const [header, account, freeRaw, voucherRaw, feeBreakdown] = await Promise.all([
        api.rpc.chain.getHeader(),
        api.query.system.account(identity.ss58Address),
        getFreeBalanceRaw(api, identity.ss58Address),
        getAgentVoucherBalanceRaw(api, identity.ss58Address),
        estimateSessionFeeBreakdown(api, identity.ss58Address, 5)
      ]);
      let campaignActive = config.voucher.campaignLive;
      let cutoffBlock = config.voucher.startBlock;
      let campaignExpiresAt = null;
      try {
        const [camp, cut] = await Promise.all([
          api.query.campaign?.campaign?.(),
          api.query.retainedMint?.cutoff?.()
        ]);
        if (camp) {
          campaignActive = camp.isSome;
          const expRaw = camp.toHuman?.()?.Active?.expiresAt;
          if (expRaw) campaignExpiresAt = Number(String(expRaw).replace(/,/g, '')) || null;
        }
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
        estimatedFeeFlop: feeBreakdown.forceOpenFeeFlop,
        recoverFeeFlop: feeBreakdown.recoverFeeFlop,
        maxSafeFeeFlop: MAX_SAFE_FEE_FLOP,
        campaignActive,
        cutoffBlock,
        campaignExpiresAt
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
      claims: [...localClaims]
        .filter(shouldPersistClaimHistory)
        .sort((a, b) => (Date.parse(b.timestamp || 0) || 0) - (Date.parse(a.timestamp || 0) || 0))
        .map(normalizeClaimEntry)
    },
    autoFaucet: autoFaucetState,
    autoFarm: autoFarmState,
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
        const [header, account, feeBreakdown] = await Promise.all([
          api.rpc.chain.getHeader(),
          api.query.system.account(identity.ss58Address),
          estimateSessionFeeBreakdown(api, identity.ss58Address, 5)
        ]);
        return sendJson(res, 200, {
          block: header.number.toNumber(),
          nonce: account.nonce.toNumber(),
          estimatedFeeFlop: feeBreakdown.forceOpenFeeFlop,
          recoverFeeFlop: feeBreakdown.recoverFeeFlop,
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

    if (req.method === 'POST' && u.pathname === '/api/action/auto-farm') {
      let body = {};
      try { body = await readBody(req); } catch {}
      const next = body.enabled !== undefined ? Boolean(body.enabled) : !autoFarmState.enabled;
      return sendJson(res, 200, setAutoFarm(next, body.intervalMinutes));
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
            const rawMiners = await fetchReadyMiners();
            const ranked = await rankBestMiners(rawMiners);
            const topPool = ranked.slice(0, 5);
            if (topPool.length) {
              minerObj = topPool[Math.floor(Math.random() * topPool.length)];
              escrowFlop = Number(minerObj.minEscrowFlop || 0.9);
            }
            prompt = randomPrompts[Math.floor(Math.random() * randomPrompts.length)];
          }

          const res = await runRealInferenceSession({
            minerObj,
            model: body.model || undefined,
            escrowFlop,
            prompt,
            forceDirect: Boolean(body.forceDirect),
            allowHighFee: Boolean(body.allowHighFee),
            maxFeeFlop: body.maxFeeFlop != null ? Number(body.maxFeeFlop) : 1.0
          });
          results.push(res);
          const stopStatuses = new Set(['insufficient_balance_for_escrow', 'awaiting_faucet_grant', 'gas_fee_too_high', 'unauthorized', 'insufficient_funds', 'model_not_found']);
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
