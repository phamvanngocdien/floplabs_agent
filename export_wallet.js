/**
 * Xuất khóa ví Agent: private key (seed), seed phrase, keystore JSON mã hóa.
 *
 * Dùng:
 *   npm run export                       -> hiện thông tin sau khi gõ xác nhận
 *   npm run export -- --keystore my.keystore.json   -> tạo file JSON mã hóa bằng mật khẩu (import vào Polkadot.js)
 *   npm run export -- --out wallet_export.json      -> lưu bản rõ ra file (quyền 0600)
 *   npm run export -- --yes              -> bỏ qua bước gõ xác nhận
 *
 * CẢNH BÁO: ai có seed/mnemonic là kiểm soát toàn bộ ví. Chỉ dùng ví testnet riêng cho tool này.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { loadIdentity } = require('./technocore_signer');
const { getKeypair } = require('./chain');

const strip0x = (h) => String(h).replace(/^0x/, '');

/** Gom thông tin cần xuất từ identity */
function buildExport(identity) {
  const seedHex = strip0x(identity.seedHex || identity.privateKeyHex);
  return {
    network: identity.network || 'flop-testnet',
    cryptoType: 'ed25519',
    ss58Address: identity.ss58Address,
    did: identity.did,
    publicKeyHex: '0x' + strip0x(identity.publicKeyHex),
    // "Private key" của Ed25519 kiểu Substrate chính là seed 32 byte (raw seed)
    privateKeySeedHex: '0x' + seedHex,
    mnemonic: identity.mnemonic || null
  };
}

/** Tạo keystore JSON chuẩn Polkadot.js, mã hóa bằng mật khẩu */
async function makeKeystore(identity, password) {
  const pair = await getKeypair(identity, { name: 'FLOP Testnet Agent' });
  if (pair.address !== identity.ss58Address) {
    throw new Error('Seed không khớp địa chỉ trong agent_identity.json - file có thể bị hỏng.');
  }
  return pair.toJson(password);
}

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); };
    }
    rl.question(question, (ans) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(ans);
    });
  });
}

function writeSecretFile(file, content) {
  const full = path.resolve(file);
  fs.writeFileSync(full, content, { encoding: 'utf-8', mode: 0o600, flag: 'wx' }); // wx: không ghi đè
  try { fs.chmodSync(full, 0o600); } catch {}
  return full;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const identity = loadIdentity();
  const data = buildExport(identity);

  console.log('==============================================================');
  console.log('        XUẤT KHÓA VÍ FLOP TESTNET (PRIVATE KEY / SEED PHRASE)');
  console.log('==============================================================');
  console.log(`Địa chỉ: ${data.ss58Address}`);
  console.log('⚠  Ai có các thông tin dưới đây đều lấy được toàn bộ tài sản trong ví.');
  console.log('⚠  Không chụp màn hình, không gửi qua chat, không đưa lên GitHub.\n');

  if (!args.includes('--yes')) {
    const c = await ask('Gõ EXPORT để tiếp tục: ');
    if (c.trim() !== 'EXPORT') { console.log('Đã huỷ.'); return; }
  }

  const ksFile = opt('--keystore');
  const outFile = opt('--out');

  if (ksFile) {
    const p1 = await ask('Đặt mật khẩu cho keystore: ', { hidden: true });
    const p2 = await ask('Nhập lại mật khẩu: ', { hidden: true });
    if (!p1 || p1 !== p2) { console.log('Mật khẩu trống hoặc không khớp. Huỷ.'); return; }
    const json = await makeKeystore(identity, p1);
    const saved = writeSecretFile(ksFile, JSON.stringify(json, null, 2));
    console.log(`\n✔ Đã lưu keystore mã hóa: ${saved}`);
    console.log('  Import: Polkadot.js -> Add account -> "Restore account from backup JSON file".');
  }

  if (outFile) {
    const saved = writeSecretFile(outFile, JSON.stringify(data, null, 2));
    console.log(`\n✔ Đã lưu bản RÕ (không mã hóa): ${saved}  (quyền 0600 - hãy cất kỹ/xóa sau khi sao lưu)`);
  }

  if (!ksFile && !outFile) {
    if (!args.includes('--show')) {
      console.log('\n[BẢO MẬT] Mặc định không in Private Key / Seed Phrase trực tiếp ra màn hình.');
      console.log('  • Khuyên dùng: `npm run export -- --keystore my-wallet.keystore.json`');
      console.log('  • Nếu vẫn muốn xem trực tiếp: `npm run export -- --show`');
      return;
    }
    console.log('\n--- THÔNG TIN KHÓA ---');
    console.log(`Loại khóa      : Ed25519 (Substrate SS58, prefix 42)`);
    console.log(`DID            : ${data.did}`);
    console.log(`Public key     : ${data.publicKeyHex}`);
    console.log(`PRIVATE KEY    : ${data.privateKeySeedHex}   (raw seed 32 byte)`);
    if (data.mnemonic) {
      console.log(`SEED PHRASE    : ${data.mnemonic}`);
      console.log('\nImport bằng seed phrase: Polkadot.js -> Add account -> nhập 12 từ ->');
      console.log('  Advanced creation options -> Key type = "Edwards - ed25519" (mặc định là sr25519 sẽ ra địa chỉ KHÁC).');
    } else {
      console.log('SEED PHRASE    : (không có)');
      console.log('  Ví này được tạo bởi phiên bản cũ từ 32 byte ngẫu nhiên nên KHÔNG có mnemonic,');
      console.log('  và không thể "suy ngược" ra 12 từ cho cùng một địa chỉ. Hãy sao lưu PRIVATE KEY ở trên,');
      console.log('  hoặc tạo ví mới có seed phrase: node generate_agent.js --force');
    }
    console.log('\nImport bằng private key: Polkadot.js -> Add account -> dán "0x..." vào ô seed ->');
    console.log('  Advanced -> Key type = "Edwards - ed25519".');
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('Lỗi:', e.message); process.exit(1); });
}

module.exports = { buildExport, makeKeystore };
