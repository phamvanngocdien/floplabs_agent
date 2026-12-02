/**
 * FLOP Network Testnet - Kiểm tra trạng thái On-Chain thật & Miner/Gateway/Faucet
 */
const { connect, getFreeBalanceRaw, getAgentVoucherBalanceRaw, formatFlop, fetchJson } = require('./chain');
const config = require('./config');
const { loadIdentity } = require('./technocore_signer');

async function checkOnChainStatus() {
  console.log('==============================================================');
  console.log('   FLOP NETWORK TESTNET - KIỂM TRA TRẠNG THÁI ON-CHAIN THẬT   ');
  console.log('==============================================================\n');

  const identity = loadIdentity();
  console.log('[1] DANH TÍNH MẬT MÃ CỦA BẠN:');
  console.log(`- DID Agent: ${identity.did}`);
  console.log(`- Địa chỉ ví On-Chain (SS58): ${identity.ss58Address}`);
  console.log(`- Explorer: ${config.network.chainExplorer}/account/${identity.ss58Address}`);

  console.log(`\n[2] KẾT NỐI BLOCKCHAIN (${config.network.rpcWebSocket})...`);
  let api;
  try {
    api = await connect();
    const header = await api.rpc.chain.getHeader();
    const account = await api.query.system.account(identity.ss58Address);
    const freeRaw = await getFreeBalanceRaw(api, identity.ss58Address);
    const voucherRaw = await getAgentVoucherBalanceRaw(api, identity.ss58Address);

    console.log('- Trạng thái kết nối: [LIVE]');
    console.log(`- Runtime Spec Version: ${api.runtimeVersion.specVersion.toNumber()}`);
    console.log(`- Block hiện tại: #${header.number.toNumber()}`);
    console.log(`- Genesis Hash: ${api.genesisHash.toHex()}`);
    console.log(`- Nonce ví: ${account.nonce.toString()}`);
    console.log(`- Số dư FLOP: ${formatFlop(freeRaw)} FLOP`);
    console.log(`- Agent Voucher: ${formatFlop(voucherRaw)} VOUCHER`);

    if (api.query.campaign?.campaign) {
      const camp = await api.query.campaign.campaign();
      console.log(`- Voucher Campaign: ${camp.isSome ? 'Active' : 'Chưa khởi tạo'}`);
    }
    if (api.query.retainedMint?.cutoff) {
      const cutoff = await api.query.retainedMint.cutoff();
      console.log(`- RetainedMint Cutoff: Block #${cutoff.toHuman()}`);
    }
  } catch (err) {
    console.log(`- Lỗi RPC: ${err.message}`);
  } finally {
    if (api) { try { await api.disconnect(); } catch {} }
  }

  console.log('\n[3] MINER INDEXER & TESTNET GATEWAY:');
  const [minersJson, modelsJson, gwIndex, limitsJson] = await Promise.all([
    fetchJson(`${config.api.minerIndexer}/api/miners`, 12000),
    fetchJson(config.api.models),
    fetchJson(`${config.api.testnetGateway}/v1`),
    fetchJson(`${config.faucet.base}${config.faucet.limitsPath}`)
  ]);

  if (minersJson && Array.isArray(minersJson.data)) {
    console.log(`- Miner Indexer (${config.api.minerIndexer}): ${minersJson.readyCount ?? minersJson.data.length} miner sẵn sàng`);
    minersJson.data.slice(0, 5).forEach((m) => {
      console.log(`  • ${m.model} | minEscrow=${m.minEscrowFlop ?? '?'} FLOP | ${m.miner.slice(0, 12)}... (${m.endpoint})`);
    });
  } else {
    console.log('  (Không tải được danh sách miner từ indexer)');
  }
  if (modelsJson && Array.isArray(modelsJson.data)) {
    console.log(`- Testnet Gateway (${config.api.testnetGateway}): ${modelsJson.data.length} model`);
  }
  console.log(`- Wallet enrollment (/v1.wallet_enrollment): ${gwIndex?.wallet_enrollment || 'chưa bật'}`);

  console.log('\n[4] TÌNH TRẠNG FAUCET & AIRDROP:');
  if (limitsJson?.faucet) {
    const f = limitsJson.faucet;
    console.log(`  • Faucet: ${f.status} | Pending grants: ${f.pendingGrants ?? '?'} | Định mức: ${f.agent?.grantFlop ?? '?'} FLOP/24h (rolloverRequiresSpend=${f.agent?.rolloverRequiresSpend})`);
    if (f.agent?.rewardGuidance) console.log(`  • Quy tắc: ${f.agent.rewardGuidance}`);
  }
  console.log('\n==============================================================\n');
}

if (require.main === module) checkOnChainStatus().then(() => process.exit(0));
module.exports = { checkOnChainStatus, fetchJson };
