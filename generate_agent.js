/**
 * Flop Labs Agent - Bộ sinh danh tính
 * Ed25519 -> SS58 (prefix 42) + did:key (z6Mk...)
 * MỚI: sinh kèm seed phrase 12 từ (BIP39). Seed Ed25519 = mnemonicToMiniSecret(mnemonic),
 * nên nhập 12 từ vào Polkadot.js / SubWallet với loại khóa "ed25519" sẽ ra đúng địa chỉ này.
 */
const fs = require('fs');
const path = require('path');
const {
  ed25519PairFromSeed, encodeAddress, mnemonicGenerate, mnemonicToMiniSecret
} = require('@polkadot/util-crypto');
const config = require('./config');

const IDENTITY_FILE = path.join(__dirname, 'agent_identity.json');
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function toBase58(buffer) {
  let digits = [0];
  for (let i = 0; i < buffer.length; i++) {
    for (let j = 0; j < digits.length; j++) digits[j] <<= 8;
    digits[0] += buffer[i];
    let carry = 0;
    for (let j = 0; j < digits.length; j++) {
      digits[j] += carry;
      carry = (digits[j] / 58) | 0;
      digits[j] %= 58;
    }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  for (let i = 0; i < buffer.length && buffer[i] === 0; i++) digits.push(0);
  return digits.reverse().map(d => B58_ALPHABET[d]).join('');
}

function didFromPublicKey(publicKey) {
  const multicodec = Buffer.concat([Buffer.from([0xed, 0x01]), Buffer.from(publicKey)]);
  return 'did:key:z' + toBase58(multicodec);
}

function generateAgentIdentity({ file = IDENTITY_FILE, force = false, quiet = false } = {}) {
  // Chống ghi đè ví cũ (bản gốc ghi đè thẳng => mất khóa)
  if (fs.existsSync(file)) {
    if (!force) throw new Error(`Đã có ${path.basename(file)}. Dùng --force để tạo ví mới (file cũ sẽ được sao lưu).`);
    const backup = file.replace(/\.json$/, `.backup-${Date.now()}.json`);
    fs.copyFileSync(file, backup);
    fs.chmodSync(backup, 0o600);
    if (!quiet) console.log(`Đã sao lưu ví cũ -> ${path.basename(backup)}`);
  }

  const mnemonic = mnemonicGenerate(12);
  const seed = Buffer.from(mnemonicToMiniSecret(mnemonic));
  const pair = ed25519PairFromSeed(seed);

  const identity = {
    did: didFromPublicKey(pair.publicKey),
    ss58Address: encodeAddress(pair.publicKey, config.network.ss58Format),
    ss58Format: config.network.ss58Format,
    genesisHash: config.network.genesisHash,
    publicKeyHex: Buffer.from(pair.publicKey).toString('hex'),
    seedHex: seed.toString('hex'),
    mnemonic,
    cryptoType: 'ed25519',
    created_at: new Date().toISOString(),
    network: 'flop-testnet',
    note: 'TUYỆT ĐỐI không chia sẻ seedHex / mnemonic. Dùng `npm run export` để xuất.'
  };

  fs.writeFileSync(file, JSON.stringify(identity, null, 2), { encoding: 'utf-8', mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}

  if (!quiet) {
    console.log('\n[THÀNH CÔNG] Đã tạo danh tính Agent mới.');
    console.log(`- DID Agent: ${identity.did}`);
    console.log(`- Địa chỉ ví (SS58): ${identity.ss58Address}`);
    console.log('- Seed phrase đã lưu trong agent_identity.json. Chạy `npm run export` để xem/sao lưu.');
  }
  return identity;
}

if (require.main === module) {
  try { generateAgentIdentity({ force: process.argv.includes('--force') }); }
  catch (e) { console.error(e.message); process.exit(1); }
}

module.exports = { generateAgentIdentity, toBase58, didFromPublicKey };
