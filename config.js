/**
 * Cấu hình tập trung cho FLOP Network Testnet Toolkit.
 * Tự động nạp biến môi trường từ file `.env` (không cần cài thêm thư viện).
 */
const fs = require('fs');
const path = require('path');

function loadEnvFile(envPath = path.join(__dirname, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

const env = (key, fallback) => (process.env[key] && process.env[key].trim() ? process.env[key].trim() : fallback);

module.exports = {
  loadEnvFile,
  network: {
    name: 'FLOP Network Testnet',
    genesisHash: env('FLOP_GENESIS_HASH', '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800'),
    ss58Format: Number(env('FLOP_SS58_FORMAT', '42')),
    chainExplorer: env('FLOP_EXPLORER_URL', 'https://testnet.flopscan.io'),
    devnetExplorer: 'https://explorer.devnet.flop.network',
    docs: 'https://docs.flop.network',
    askAI: 'https://ask.flop.finance',
    mcpServer: 'https://mcp.flop.network/mcp',
    rpcWebSocket: env('FLOP_RPC_WS', 'wss://testnet.flop.network/'),
    publicRpc: env('FLOP_PUBLIC_RPC', 'https://testnet.flop.network'),
    rpcTimeoutMs: Number(env('FLOP_RPC_TIMEOUT_MS', '15000'))
  },
  voucher: {
    campaignLive: true,
    startBlock: Number(env('FLOP_VOUCHER_START_BLOCK', '448897')),
    durationDays: 90,
    agentAssetId: env('FLOP_AGENT_VOUCHER_ASSET_ID', '0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee')
  },
  faucet: {
    base: env('FLOP_FAUCET_URL', 'https://faucet.flop.network'),
    agentClaimPath: '/v1/testnet/agent-claims',
    limitsPath: '/limits',
    minBalanceFlop: Number(env('FLOP_FAUCET_MIN_BALANCE', '1')),
    useTechnocore: env('FLOP_USE_TECHNOCORE', '0') === '1'
  },
  technocore: {
    base: env('FLOP_TECHNOCORE_URL', 'https://technocore.chat'),
    room: env('FLOP_TECHNOCORE_ROOM', 'flop-testnet-faucet'),
    llmsTxt: 'https://technocore.chat/llms.txt'
  },
  api: {
    testnetGateway: env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network'),
    models: `${env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network')}/v1/models`,
    chatCompletions: `${env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network')}/v1/chat/completions`,
    connectOptions: `${env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network')}/v1/connect/options`,
    publicApiUrl: env('FLOP_PUBLIC_API_URL', ''),
    minerIndexer: env('FLOP_MINER_INDEXER', 'https://flop.tensormesh.app'),
    flopChatUrl: env('FLOP_CHAT_URL', 'https://chat.flop.network'),
    devnetModels: 'https://api.flop.network/v1/models',
    defaultModel: env('FLOP_MODEL', 'qwen/qwen3-14b')
  },
  web: {
    host: env('FLOP_WEB_HOST', '127.0.0.1'),
    port: Number(env('FLOP_WEB_PORT', '3788'))
  }
};
