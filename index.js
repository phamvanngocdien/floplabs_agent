/**
 * Điểm khởi chạy trung tâm: npm start (Menu tương tác) hoặc chạy trực tiếp qua cờ (--all, --faucet, --inference, --status)
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, spawnSync } = require('child_process');
const config = require('./config');
const { generateAgentIdentity } = require('./generate_agent');
const { loadIdentity } = require('./technocore_signer');
const { claimWithRetry } = require('./faucet_claim');
const { runRealInferenceSession, loadGatewayKey, fetchReadyMiners } = require('./run_inference');
const { checkOnChainStatus, fetchJson } = require('./check_status');
const { runLiveAgent } = require('./agent_live_runner');
const ui = require('./terminal_ui');

function openFile(p) {
  const cmd = process.platform === 'win32' ? `start "" "${p}"`
    : process.platform === 'darwin' ? `open "${p}"` : `xdg-open "${p}"`;
  exec(cmd, () => { });
}

function ensureIdentity() {
  const hasEnv = Boolean((process.env.FLOP_WALLET_SEED || '').trim() || (process.env.FLOP_WALLET_MNEMONIC || '').trim());
  const identityPath = path.join(__dirname, 'agent_identity.json');
  if (!hasEnv && !fs.existsSync(identityPath)) {
    console.log('[TỰ ĐỘNG] Chưa có ví trong .env hoặc agent_identity.json. Đang tạo ví mới...');
    generateAgentIdentity();
    console.log('>> Hãy chạy `npm run export -- --keystore my.keystore.json` để sao lưu.\n');
  }
  return loadIdentity();
}

function getLastInferenceStatus() {
  try {
    const h = JSON.parse(fs.readFileSync(path.join(__dirname, 'inference_history.json'), 'utf8'));
    if (Array.isArray(h) && h.length) {
      const last = h[h.length - 1];
      return `${last.status || '?'} (${last.onChainBalance ?? '?'} FLOP)`;
    }
  } catch { }
  return 'Chưa có lịch sử';
}

async function runAllFlow() {
  ensureIdentity();
  return runLiveAgent();
}

async function runInteractiveInference() {
  ui.printHeader('CHẠY INFERENCE · DIRECT MINER / TESTNET GATEWAY');
  const cred = loadGatewayKey();
  console.log('Đang tải danh sách miner sẵn sàng từ https://flop.tensormesh.app/api/miners ...');
  const miners = await fetchReadyMiners();

  let pickedMiner = null;
  let escrowFlop;
  if (miners.length) {
    console.log(`\nTìm thấy ${miners.length} miner sẵn sàng (hiển thị 10 miner đầu):`);
    const top = miners.slice(0, 10);
    top.forEach((m, i) => {
      console.log(`  ${ui.c.cyan}[${i + 1}]${ui.c.reset} ${m.model} ${ui.c.gray}| min=${m.minEscrowFlop ?? '?'} FLOP | ${m.miner.slice(0, 12)}...${ui.c.reset}`);
    });
    const pick = await ui.askLine('\nChọn số miner [Enter = tự chọn miner rẻ nhất]: ');
    const idx = Number(pick) - 1;
    pickedMiner = (Number.isInteger(idx) && idx >= 0 && idx < top.length) ? top[idx] : top[0];
    const minE = Number(pickedMiner.minEscrowFlop || 0.9);
    const eAns = await ui.askLine(`Số FLOP escrow [Enter = ${minE} FLOP]: `);
    if (eAns && Number(eAns) > 0) escrowFlop = Number(eAns);
  } else if (!cred && !process.env.FLOP_MINER_URL) {
    console.log(`${ui.c.yellow}[!] Không tải được miner từ indexer và chưa có FLOP_API_KEY.${ui.c.reset}`);
  }

  const prompt = await ui.askLine('Nhập prompt [Enter = dùng prompt mặc định]: ');
  await runRealInferenceSession({
    minerObj: pickedMiner,
    escrowFlop,
    prompt: prompt || undefined
  });
}

function launchFlopChatWeb() {
  ui.printHeader('FLOP CHAT CHÍNH THỨC (https://chat.flop.network)');
  console.log(`Đang mở ${config.api.flopChatUrl} trên trình duyệt (tạo passkey wallet & chat kiếm Agent Voucher)...`);
  openFile(config.api.flopChatUrl);
}

function runNodeScript(scriptName, args = []) {
  const res = spawnSync(process.execPath, [path.join(__dirname, scriptName), ...args], {
    cwd: __dirname,
    stdio: 'inherit'
  });
  return res.status ?? 0;
}

function runCliCredential() {
  ui.printHeader('LẤY / KIỂM TRA GATEWAY CREDENTIAL (FLOP CLI)');
  const cliBin = path.join(__dirname, 'node_modules', '@flop-labs', 'cli', 'dist', 'cli.js');
  if (!fs.existsSync(cliBin)) {
    console.log('Chưa cài @flop-labs/cli. Hãy chạy `npm install`.');
    return;
  }
  spawnSync(process.execPath, [cliBin, '--network', 'testnet', 'agent', 'credential'], {
    cwd: __dirname,
    stdio: 'inherit'
  });
}

async function interactiveMenuLoop() {
  const menuItems = [
    { key: '1', label: 'Chạy toàn bộ từ đầu đến cuối', desc: 'RPC → Faucet → Inference → Mở Dashboard', value: 'all' },
    { key: '2', label: 'Nhận Faucet Testnet', desc: 'Gửi claim + Technocore (tự đọc Retry-After)', value: 'faucet' },
    { key: '3', label: 'Chạy Inference (Mua Compute)', desc: 'Chọn miner trực tiếp (kiếm Agent Voucher) / API key', value: 'inference' },
    { key: '4', label: 'Kiểm tra trạng thái On-Chain', desc: 'Block, số dư, 8 model, giới hạn Faucet', value: 'status' },
    { key: '5', label: 'Lấy Gateway Credential', desc: 'Chạy `flop --network testnet agent credential`', value: 'credential' },
    { key: '6', label: 'Mở Web Control Center', desc: 'Điều khiển mọi thứ trên trình duyệt (127.0.0.1:3788)', value: 'dashboard' },
    { key: '7', label: 'Xuất / Sao lưu ví', desc: 'Xuất keystore hoặc private key an toàn', value: 'export' },
    { key: '8', label: 'Chạy kiểm thử Offline', desc: 'Xác thực chữ ký & khôi phục ví', value: 'test' },
    { key: '9', label: 'Mở FLOP Chat (chat.flop.network)', desc: 'Passkey wallet trên web, chat kiếm Agent Voucher', value: 'flopchat' },
    { key: '0', label: 'Thoát', desc: 'Đóng chương trình', value: 'exit' }
  ];

  while (true) {
    const identity = ensureIdentity();
    const cred = loadGatewayKey();
    const statusRows = [
      ['Ví Agent (SS58):', identity.ss58Address],
      ['DID Technocore:', identity.did],
      ['Gateway API Key:', cred ? `Có (${cred.source})` : 'Chưa có (chờ wallet_enrollment / FLOP_API_KEY)'],
      ['Lần chạy gần nhất:', getLastInferenceStatus()]
    ];

    const choice = await ui.selectMenu('Chọn chức năng điều khiển Agent Testnet', menuItems, statusRows);
    if (!choice || choice === 'exit') {
      console.log(`${ui.c.gray}Đã thoát FLOP Agent Toolkit.${ui.c.reset}`);
      break;
    }

    if (choice === 'all') {
      await runAllFlow(true);
    } else if (choice === 'faucet') {
      ui.printHeader('FAUCET FLOP TESTNET (AUTO-RETRY)');
      await claimWithRetry(identity);
    } else if (choice === 'inference') {
      await runInteractiveInference();
    } else if (choice === 'status') {
      await checkOnChainStatus();
    } else if (choice === 'credential') {
      runCliCredential();
    } else if (choice === 'dashboard') {
      runNodeScript('web_server.js');
    } else if (choice === 'export') {
      runNodeScript('export_wallet.js');
    } else if (choice === 'test') {
      runNodeScript('test_offline.js');
    } else if (choice === 'flopchat') {
      launchFlopChatWeb();
    }

    const next = await ui.askLine(`\n${ui.c.cyan}Nhấn Enter để quay lại menu (hoặc gõ Q để thoát): ${ui.c.reset}`);
    if (next.toLowerCase() === 'q') break;
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--all')) {
    await runAllFlow(true);
    return;
  }
  if (args.has('--faucet')) {
    await claimWithRetry(ensureIdentity());
    return;
  }
  if (args.has('--inference')) {
    ensureIdentity();
    await runRealInferenceSession();
    return;
  }
  if (args.has('--status')) {
    ensureIdentity();
    await checkOnChainStatus();
    return;
  }
  await interactiveMenuLoop();
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => {
    console.error('[LỖI]', err.message);
    process.exit(1);
  });
}
module.exports = { main, runAllFlow };
