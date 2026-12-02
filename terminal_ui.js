/**
 * Terminal UI Helpers - Giao diện Console & Menu tương tác (Zero dependencies)
 */
const readline = require('readline');

const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  brightCyan: '\x1b[96m',
  green: '\x1b[32m',
  brightGreen: '\x1b[92m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  bgCyan: '\x1b[46m',
  black: '\x1b[30m'
};

function stripAnsi(str) {
  return String(str).replace(/\x1b\[[0-9;]*m/g, '');
}

function padVisible(str, width) {
  const s = String(str);
  const len = stripAnsi(s).length;
  return len >= width ? s : s + ' '.repeat(width - len);
}

function truncateVisible(str, maxWidth) {
  const plain = stripAnsi(String(str));
  if (plain.length <= maxWidth) return plain;
  return plain.slice(0, Math.max(0, maxWidth - 1)) + '…';
}

function printHeader(title = 'FLOP NETWORK TESTNET · AGENT TOOLKIT', subtitle = '') {
  const inner = 64;
  const top = `${c.cyan}╔${'═'.repeat(inner)}╗${c.reset}`;
  const bot = `${c.cyan}╚${'═'.repeat(inner)}╝${c.reset}`;
  const titleLine = `${c.cyan}║${c.reset}  ${c.bold}${c.brightCyan}${padVisible(title, inner - 2)}${c.reset}${c.cyan}║${c.reset}`;
  console.log(`\n${top}`);
  console.log(titleLine);
  if (subtitle) {
    console.log(`${c.cyan}║${c.reset}  ${c.gray}${padVisible(truncateVisible(subtitle, inner - 3), inner - 2)}${c.reset}${c.cyan}║${c.reset}`);
  }
  console.log(`${bot}\n`);
}

function printBox(title, rows, borderColor = c.cyan) {
  const inner = 64;
  const head = ` ${title} `;
  const leftDash = 2;
  const rightDash = Math.max(2, inner - leftDash - stripAnsi(head).length);
  console.log(`${borderColor}┌${'─'.repeat(leftDash)}${c.bold}${head}${c.reset}${borderColor}${'─'.repeat(rightDash)}┐${c.reset}`);
  for (const [label, value] of rows) {
    const labelPart = `${c.gray}${padVisible(label, 21)}${c.reset}`;
    const valPart = truncateVisible(value, inner - 24);
    const content = ` ${labelPart} ${valPart}`;
    console.log(`${borderColor}│${c.reset}${padVisible(content, inner)}${borderColor}│${c.reset}`);
  }
  console.log(`${borderColor}└${'─'.repeat(inner)}┘${c.reset}`);
}

function printStep(stepNum, totalSteps, title, status = 'done') {
  let icon = `${c.brightGreen}[✓]${c.reset}`;
  if (status === 'in_progress') icon = `${c.yellow}[⏳]${c.reset}`;
  else if (status === 'failed') icon = `${c.red}[✗]${c.reset}`;
  else if (status === 'pending') icon = `${c.gray}[•]${c.reset}`;
  console.log(`${icon} ${c.bold}Bước ${stepNum}/${totalSteps}:${c.reset} ${title}`);
}

function printSummaryBox(stats) {
  const balText = typeof stats.balance === 'number' ? `${stats.balance.toFixed(4)} FLOP` : '0.0000 FLOP';
  const vText = typeof stats.voucher === 'number' ? `${stats.voucher.toFixed(4)} VOUCHER` : '0.0000 VOUCHER';
  printBox('TRẠNG THÁI ON-CHAIN THỰC TẾ', [
    ['Địa chỉ ví SS58:', stats.ss58 || 'Chưa có'],
    ['Block mạng Testnet:', stats.liveBlock ? `#${stats.liveBlock}` : 'Chưa kết nối'],
    ['Số dư On-Chain:', balText],
    ['Agent Voucher:', vText],
    ['Trạng thái Faucet:', stats.faucetStatus || 'N/A'],
    ['Giao dịch Inference:', stats.inferenceStatus || 'N/A']
  ]);
  console.log('');
}

function askLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

/**
 * Menu tương tác hỗ trợ phím mũi tên ↑/↓ + Enter và phím tắt số (1-9, 0/q).
 * Tự động fallback sang readline nếu terminal không hỗ trợ raw mode.
 */
async function selectMenu(title, items, statusRows = []) {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    printHeader('FLOP NETWORK TESTNET · AGENT TOOLKIT', title);
    if (statusRows.length) {
      printBox('THÔNG TIN AGENT HIỆN TẠI', statusRows);
      console.log('');
    }
    items.forEach((it) => {
      const tag = it.key === '0' ? `${c.gray}[0]${c.reset}` : `${c.brightCyan}[${it.key}]${c.reset}`;
      console.log(`  ${tag} ${c.bold}${it.label}${c.reset}${it.desc ? ` ${c.gray}- ${it.desc}${c.reset}` : ''}`);
    });
    const ans = await askLine(`\n${c.cyan}Chọn chức năng (nhập số): ${c.reset}`);
    const found = items.find((i) => i.key.toLowerCase() === ans.toLowerCase());
    return found ? found.value : null;
  }

  let selected = 0;
  let renderedLines = 0;

  const render = () => {
    if (renderedLines > 0) {
      process.stdout.write(`\x1b[${renderedLines}A\x1b[J`);
    }
    const lines = [];
    const inner = 64;
    lines.push(`${c.cyan}╔${'═'.repeat(inner)}╗${c.reset}`);
    lines.push(`${c.cyan}║${c.reset}  ${c.bold}${c.brightCyan}${padVisible('FLOP NETWORK TESTNET · AGENT TOOLKIT', inner - 2)}${c.reset}${c.cyan}║${c.reset}`);
    lines.push(`${c.cyan}║${c.reset}  ${c.gray}${padVisible(truncateVisible(title, inner - 3), inner - 2)}${c.reset}${c.cyan}║${c.reset}`);
    lines.push(`${c.cyan}╚${'═'.repeat(inner)}╝${c.reset}`);

    if (statusRows.length) {
      const head = ' THÔNG TIN AGENT ';
      lines.push(`${c.blue}┌──${c.bold}${head}${c.reset}${c.blue}${'─'.repeat(inner - 2 - head.length)}┐${c.reset}`);
      for (const [label, val] of statusRows) {
        const content = ` ${c.gray}${padVisible(label, 19)}${c.reset} ${truncateVisible(val, inner - 22)}`;
        lines.push(`${c.blue}│${c.reset}${padVisible(content, inner)}${c.blue}│${c.reset}`);
      }
      lines.push(`${c.blue}└${'─'.repeat(inner)}┘${c.reset}`);
    }

    lines.push('');
    lines.push(`  ${c.dim}Dùng phím ↑/↓ + Enter, hoặc bấm phím số tương ứng:${c.reset}`);
    lines.push('');

    items.forEach((it, idx) => {
      const active = idx === selected;
      const pointer = active ? `${c.brightCyan}❯${c.reset}` : ' ';
      const keyBadge = active
        ? `${c.bgCyan}${c.black}${c.bold} ${it.key} ${c.reset}`
        : `${c.cyan}[${it.key}]${c.reset}`;
      const label = active ? `${c.bold}${c.brightCyan}${it.label}${c.reset}` : `${c.white}${it.label}${c.reset}`;
      const desc = it.desc ? ` ${c.gray}· ${it.desc}${c.reset}` : '';
      lines.push(`  ${pointer} ${keyBadge} ${label}${desc}`);
    });
    lines.push('');

    process.stdout.write(lines.join('\n'));
    renderedLines = lines.length - 1;
  };

  return new Promise((resolve) => {
    const stdin = process.stdin;
    readline.emitKeypressEvents(stdin);
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener('keypress', onKey);
      try { stdin.setRawMode(Boolean(wasRaw)); } catch { }
      stdin.pause();
    };

    const onKey = (str, key) => {
      if (key && key.ctrl && key.name === 'c') {
        cleanup();
        process.stdout.write('\n');
        resolve('exit');
        return;
      }
      if (key && key.name === 'up') {
        selected = (selected - 1 + items.length) % items.length;
        render();
        return;
      }
      if (key && key.name === 'down') {
        selected = (selected + 1) % items.length;
        render();
        return;
      }
      if (key && (key.name === 'return' || key.name === 'enter')) {
        cleanup();
        process.stdout.write('\n');
        resolve(items[selected].value);
        return;
      }
      if (str) {
        const lower = str.toLowerCase();
        const match = items.find((i) => i.key.toLowerCase() === lower || (lower === 'q' && i.value === 'exit'));
        if (match) {
          cleanup();
          process.stdout.write('\n');
          resolve(match.value);
        }
      }
    };

    stdin.on('keypress', onKey);
    render();
  });
}

module.exports = {
  colors: c,
  c,
  stripAnsi,
  padVisible,
  printHeader,
  printBox,
  printStep,
  printSummaryBox,
  askLine,
  selectMenu
};
