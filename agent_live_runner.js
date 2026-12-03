/**
 * FLOP Testnet - Live runner (đọc ví -> RPC -> miner indexer -> faucet -> inference)
 */
const config = require('./config');
const { connect, checkGenesis, getFreeBalanceRaw, getAgentVoucherBalanceRaw, formatFlop } = require('./chain');
const { loadIdentity } = require('./technocore_signer');
const { claimWithRetry } = require('./faucet_claim');
const { runRealInferenceSession, fetchReadyMiners } = require('./run_inference');
const ui = require('./terminal_ui');

async function runLiveAgent() {
  ui.printHeader('FLOP NETWORK TESTNET · AGENT RUNNER');
  const total = 4;
  const identity = loadIdentity();
  ui.printStep(1, total, `Ví Agent: ${identity.ss58Address}`, 'done');

  let liveBlock = 0, specVersion = 0, nonce = 0, balanceStr = '0.0000', voucherStr = '0.0000', balanceRaw = 0n, voucherRaw = 0n;
  ui.printStep(2, total, `Kết nối RPC ${config.network.rpcWebSocket}...`, 'in_progress');
  let api;
  try {
    api = await connect();
    checkGenesis(api);
    liveBlock = (await api.rpc.chain.getHeader()).number.toNumber();
    specVersion = api.runtimeVersion.specVersion.toNumber();
    const acc = await api.query.system.account(identity.ss58Address);
    nonce = acc.nonce.toNumber();
    balanceRaw = await getFreeBalanceRaw(api, identity.ss58Address);
    voucherRaw = await getAgentVoucherBalanceRaw(api, identity.ss58Address);
    balanceStr = formatFlop(balanceRaw);
    voucherStr = formatFlop(voucherRaw);
    ui.printStep(2, total, `Block #${liveBlock} (spec ${specVersion}) | ${balanceStr} FLOP | ${voucherStr} Voucher`, 'done');
  } catch (err) {
    ui.printStep(2, total, `Lỗi RPC: ${err.message}`, 'failed');
  } finally {
    if (api) { try { await api.disconnect(); } catch {} }
  }

  const miners = await fetchReadyMiners();
  const modelCount = miners.length;

  let apiRes = { success: false, message: `Bỏ qua (ví >= ${config.faucet.minBalanceFlop} FLOP)` };
  let tc = { success: false };
  if (Number(balanceStr) < config.faucet.minBalanceFlop) {
    ui.printStep(3, total, 'Gửi yêu cầu faucet (auto-retry)...', 'in_progress');
    ({ api: apiRes, tc } = await claimWithRetry(identity));
    ui.printStep(3, total, apiRes.success ? 'Faucet: đã gửi/được cấp token' : `Faucet: ${apiRes.message}`, apiRes.success ? 'done' : 'failed');
  } else {
    ui.printStep(3, total, `Faucet: ví đã có ${balanceStr} FLOP (>= ${config.faucet.minBalanceFlop} FLOP)`, 'done');
    apiRes = { success: true, message: `Đủ số dư (${balanceStr} FLOP)` };
  }

  ui.printStep(4, total, `Kiểm tra ${modelCount} miner sẵn sàng & chạy inference...`, 'in_progress');
  const inf = await runRealInferenceSession();
  const infOk = inf.status === 'settled' || inf.status === 'gateway_completed' || inf.status === 'settlement_posted';
  ui.printStep(4, total, `Inference: ${inf.status}`, inf.status === 'error' ? 'failed' : (infOk ? 'done' : 'in_progress'));

  const finalVoucher = typeof inf.voucherAfter === 'number' ? inf.voucherAfter : Number(voucherStr);
  ui.printSummaryBox({
    ss58: identity.ss58Address,
    liveBlock,
    balance: typeof inf.onChainBalance === 'number' && infOk ? Number(inf.onChainBalance) : Number(balanceStr),
    voucher: finalVoucher,
    faucetStatus: apiRes.success ? apiRes.message.slice(0, 36) : (apiRes.message || '').slice(0, 36),
    inferenceStatus: inf.status
  });
  console.log(`🔗 ${config.network.chainExplorer}/account/${identity.ss58Address}\n`);
  return {
    liveBlock,
    specVersion,
    nonce,
    balanceRaw,
    balanceFlop: Number(balanceStr),
    voucherFlop: finalVoucher,
    modelCount,
    faucet: apiRes,
    technocore: tc,
    inference: inf
  };
}

if (require.main === module) {
  runLiveAgent().then(() => process.exit(0)).catch((err) => {
    console.error('[LỖI]', err.message);
    process.exit(1);
  });
}
module.exports = { runLiveAgent };
