/**
 * Technocore & FLOP Signer Module
 * Hỗ trợ đọc danh tính ví từ biến môi trường (.env: FLOP_WALLET_SEED / FLOP_WALLET_MNEMONIC)
 * hoặc fallback sang file agent_identity.json, kèm kiểm tra toàn vẹn validateIdentity().
 */
const fs = require('fs');
const path = require('path');
const {
  ed25519PairFromSeed, ed25519Sign, encodeAddress, mnemonicToMiniSecret
} = require('@polkadot/util-crypto');
const config = require('./config');
const { didFromPublicKey } = require('./generate_agent');

function sweepText(text) {
  return text.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029]/g, ' ').trim();
}

function validateIdentity(identity) {
  if (!identity || typeof identity !== 'object') {
    throw new Error('Dữ liệu danh tính ví không hợp lệ.');
  }
  const seedHex = String(identity.seedHex || identity.privateKeyHex || '').replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(seedHex)) {
    throw new Error('seedHex không hợp lệ (cần đúng 64 ký tự hex / 32 byte).');
  }
  if (!identity.ss58Address || typeof identity.ss58Address !== 'string') {
    throw new Error('Thiếu địa chỉ ss58Address trong danh tính ví.');
  }
  const pair = ed25519PairFromSeed(Buffer.from(seedHex, 'hex'));
  const derivedSs58 = encodeAddress(pair.publicKey, config.network.ss58Format);
  if (derivedSs58 !== identity.ss58Address) {
    throw new Error(`Seed không khớp ss58Address (suy ra ${derivedSs58}, nhưng file ghi ${identity.ss58Address}).`);
  }
  return true;
}

function identityFromSeed(seedBuffer, mnemonic = null) {
  const pair = ed25519PairFromSeed(seedBuffer);
  return {
    did: didFromPublicKey(pair.publicKey),
    ss58Address: encodeAddress(pair.publicKey, config.network.ss58Format),
    ss58Format: config.network.ss58Format,
    genesisHash: config.network.genesisHash,
    publicKeyHex: Buffer.from(pair.publicKey).toString('hex'),
    seedHex: seedBuffer.toString('hex'),
    ...(mnemonic ? { mnemonic } : {}),
    network: 'flop-testnet',
    source: mnemonic ? 'env:FLOP_WALLET_MNEMONIC' : 'env:FLOP_WALLET_SEED'
  };
}

function loadIdentity() {
  const envSeed = (process.env.FLOP_WALLET_SEED || '').trim().replace(/^0x/i, '');
  if (envSeed) {
    if (!/^[0-9a-fA-F]{64}$/.test(envSeed)) {
      throw new Error('FLOP_WALLET_SEED trong .env không hợp lệ (cần đúng 64 ký tự hex / 32 byte).');
    }
    const id = identityFromSeed(Buffer.from(envSeed, 'hex'));
    validateIdentity(id);
    return id;
  }

  const envMnemonic = (process.env.FLOP_WALLET_MNEMONIC || '').trim();
  if (envMnemonic) {
    const id = identityFromSeed(Buffer.from(mnemonicToMiniSecret(envMnemonic)), envMnemonic);
    validateIdentity(id);
    return id;
  }

  const filePath = path.join(__dirname, 'agent_identity.json');
  if (!fs.existsSync(filePath)) {
    throw new Error('Chưa có FLOP_WALLET_SEED trong .env và chưa tìm thấy agent_identity.json! Hãy chạy `node generate_agent.js` hoặc điền .env.');
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  validateIdentity(parsed);
  return parsed;
}

function signTechnocoreSay(room, text, identity = null) {
  if (!identity) identity = loadIdentity();

  const nonce = Date.now();
  const cleanedText = sweepText(text);
  const canonicalPayload = `${room}|${nonce}|${cleanedText}`;

  const seedBuffer = Buffer.from(String(identity.seedHex || identity.privateKeyHex).replace(/^0x/, ''), 'hex');
  const pair = ed25519PairFromSeed(seedBuffer);

  const signatureBytes = ed25519Sign(canonicalPayload, pair);
  const sigBase64Url = Buffer.from(signatureBytes).toString('base64url');

  return {
    did: identity.did,
    room,
    nonce,
    text: cleanedText,
    signature: sigBase64Url,
    canonicalPayload,
    signedUrl: `${config.technocore.base}/r/${encodeURIComponent(room)}/say-signed/${encodeURIComponent(identity.did)}/${encodeURIComponent(sigBase64Url)}/${nonce}/${encodeURIComponent(cleanedText)}`
  };
}

module.exports = {
  getSeedBuffer: (id) => Buffer.from(String(id.seedHex || id.privateKeyHex).replace(/^0x/, ''), 'hex'),
  sweepText,
  validateIdentity,
  loadIdentity,
  signTechnocoreSay
};
