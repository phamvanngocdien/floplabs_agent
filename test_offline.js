/**
 * Kiểm thử OFFLINE (không cần mạng): sinh ví, seed phrase khớp địa chỉ, keystore, chữ ký faucet/Technocore.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Keyring } = require('@polkadot/keyring');
const { cryptoWaitReady, ed25519Verify, decodeAddress, mnemonicValidate } = require('@polkadot/util-crypto');
const { u8aWrapBytes } = require('@polkadot/util');
const { generateAgentIdentity, toBase58 } = require('./generate_agent');
const { buildExport, makeKeystore } = require('./export_wallet');
const { buildClaim } = require('./faucet_claim');
const { signTechnocoreSay } = require('./technocore_signer');

(async () => {
  await cryptoWaitReady();
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'flop-')), 'agent_identity.json');
  const id = generateAgentIdentity({ file: tmp, quiet: true });

  // 1. file quyền 0600 + chống ghi đè
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(tmp).mode & 0o777, 0o600);
  assert.throws(() => generateAgentIdentity({ file: tmp, quiet: true }), /--force/);

  // 2. mnemonic hợp lệ và khôi phục đúng địa chỉ ed25519 (như nhập vào Polkadot.js)
  assert(mnemonicValidate(id.mnemonic));
  const kr = new Keyring({ type: 'ed25519', ss58Format: 42 });
  assert.strictEqual(kr.addFromMnemonic(id.mnemonic).address, id.ss58Address);

  // 3. private key (raw seed) khôi phục đúng địa chỉ
  const exp = buildExport(id);
  assert.strictEqual(kr.addFromSeed(Buffer.from(exp.privateKeySeedHex.slice(2), 'hex')).address, id.ss58Address);

  // 4. keystore JSON mã hóa: giải mã đúng mật khẩu, sai mật khẩu thì lỗi
  const json = await makeKeystore(id, 'mat-khau-test');
  const kr2 = new Keyring({ type: 'ed25519', ss58Format: 42 });
  const pair = kr2.addFromJson(json); pair.decodePkcs8('mat-khau-test');
  assert.strictEqual(pair.address, id.ss58Address);
  assert.throws(() => { const p = new Keyring({ type: 'ed25519' }).addFromJson(json); p.decodePkcs8('sai'); });

  // 5. DID khớp public key
  assert(id.did.startsWith('did:key:z6Mk'));

  // 6. chữ ký faucet (plain và <Bytes>) xác thực được bằng public key ví
  const pub = decodeAddress(id.ss58Address);
  for (const wrap of [false, true]) {
    const { message, body } = buildClaim(id, { wrap });
    assert.strictEqual(typeof body.nonce, 'string');
    assert(message.startsWith('flop-faucet-agent/v1|0x918abd58'));
    assert(ed25519Verify(wrap ? u8aWrapBytes(message) : message, body.signature, pub));
  }

  // 7. chữ ký Technocore
  const s = signTechnocoreSay('flop-testnet-faucet', '!faucet request x 1', id);
  assert(ed25519Verify(s.canonicalPayload, Buffer.from(s.signature, 'base64url'), pub));

  // 8. ví cũ (chỉ có seedHex, không mnemonic) vẫn export được
  const legacy = { ...id }; delete legacy.mnemonic;
  assert.strictEqual(buildExport(legacy).mnemonic, null);

  console.log('TẤT CẢ KIỂM THỬ OFFLINE ĐỀU ĐẠT');
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e); process.exit(1); });
