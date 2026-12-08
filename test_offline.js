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
const { buildClaim, decideRetry, summarizeLimits, getActiveCooldown, nextClaimNonce, nonceFloorFrom, appendHistory, compactHistory } = require('./faucet_claim');
const { signTechnocoreSay, validateIdentity } = require('./technocore_signer');
const { mapGatewayErrorStatus, promptFor, cleanReply, parseMinimumEscrow, summarizeFlopscan, scoreMiner } = require('./run_inference');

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

  // 9. validateIdentity: hợp lệ thì pass, sửa ss58Address thì ném lỗi
  assert.strictEqual(validateIdentity(id), true);
  assert.throws(() => validateIdentity({ ...id, ss58Address: '5FakeAddress1111111111111111111111111111111111111' }), /không khớp/);

  // 10. decideRetry & cooldownUntil
  assert.strictEqual(decideRetry({ success: false, statusCode: 503 }, 1, 3, 8000).retry, true);
  assert.strictEqual(decideRetry({ success: false, statusCode: 429, retryAfter: 30 }, 1, 3, 8000).waitMs, 30000);
  const long429 = decideRetry({ success: false, statusCode: 429, retryAfter: 3600 }, 1, 3, 8000);
  assert.strictEqual(long429.retry, false);
  assert(Boolean(long429.cooldownUntil));

  const coolFile = path.join(os.tmpdir(), `flop-cool-${Date.now()}.json`);
  fs.writeFileSync(coolFile, JSON.stringify([{ cooldownUntil: new Date(Date.now() + 60000).toISOString() }]));
  assert(Boolean(getActiveCooldown(coolFile)));
  fs.unlinkSync(coolFile);

  // 11. summarizeLimits với cấu trúc pools mới
  const lim = summarizeLimits({
    faucet: {
      status: 'open', pendingGrants: 10, dailyCap: { remainingFlop: '50000000' },
      agent: { grantFlop: 1, refillFlop: 10, minimumRefillSpendFlop: '0.5', pools: { ordinaryStarter: { limitFlop: '4900000' }, refill: { limitFlop: '50000000' } } }
    }
  });
  assert.strictEqual(lim.refillFlop, 10);
  assert.strictEqual(lim.pools.refill.limitFlop, '50000000');

  // 12. mapGatewayErrorStatus
  assert.strictEqual(mapGatewayErrorStatus(401), 'unauthorized');
  assert.strictEqual(mapGatewayErrorStatus(402), 'insufficient_funds');
  assert.strictEqual(mapGatewayErrorStatus(404), 'model_not_found');
  assert.strictEqual(mapGatewayErrorStatus(429), 'rate_limited');
  assert.strictEqual(mapGatewayErrorStatus(503), 'gateway_unavailable');

  // 13. nextClaimNonce, nonceFloorFrom, CAP_REASONS & patient/keepNonce
  const floor = nonceFloorFrom('sign a nonce greater than 1796114309026000000');
  assert.strictEqual(floor, 1796114309026000000n);
  assert(BigInt(nextClaimNonce(1000, floor)) > floor);
  assert.strictEqual(decideRetry({ success: false, statusCode: 429, reasonCode: 'agent_spend_missing' }, 1, 3).retry, false);
  assert.strictEqual(decideRetry({ success: false, statusCode: 403 }, 1, 3).retry, false);
  assert.strictEqual(decideRetry({ success: false, statusCode: 429, retryAfter: 300 }, 1, 3, 60000, { patient: true }).retry, true);
  assert.strictEqual(decideRetry({ success: false, statusCode: 503 }, 1, 3, 30000).bumpNonce, true);
  assert.strictEqual(decideRetry({ success: false, statusCode: 503, reasonCode: 'faucet_busy' }, 1, 3, 30000).bumpNonce, true);

  // 14. Tối ưu kiếm Voucher: promptFor (/no_think), cleanReply, parseMinimumEscrow, scoreMiner
  assert.strictEqual(promptFor('qwen/qwen3-14b', 'Hello'), 'Hello /no_think');
  assert.strictEqual(promptFor('qwen/qwen3-14b', 'Hello /no_think'), 'Hello /no_think');
  assert.strictEqual(promptFor('llama-3.1-8b', 'Hello'), 'Hello');
  assert.strictEqual(cleanReply('<think>internal reasoning</think>Final answer'), 'Final answer');
  assert.strictEqual(parseMinimumEscrow('Miner requires 1.5 FLOP for 1 turn'), 1.5);
  assert.strictEqual(parseMinimumEscrow('Need escrow of at least 0.9000 FLOP'), 0.9);
  assert.strictEqual(parseMinimumEscrow('Other error'), null);
  const now = Date.now();
  const fsHealthy = summarizeFlopscan({
    isActive: true,
    blacklisted: false,
    calibration: { leaseState: 'active' },
    recentChannels: [
      { status: 'settled', updatedAt: new Date(now - 5 * 60000).toISOString() },
      { status: 'settled', updatedAt: new Date(now - 10 * 60000).toISOString() }
    ]
  }, now);
  const fsBad = summarizeFlopscan({
    isActive: true,
    blacklisted: false,
    calibration: { leaseState: 'active' },
    recentChannels: [
      { status: 'refunded', updatedAt: new Date(now - 5 * 60000).toISOString() },
      { status: 'open', updatedAt: new Date(now - 45 * 60000).toISOString() }
    ]
  }, now);
  assert(scoreMiner(fsHealthy) > scoreMiner(fsBad));

  // 15. Lịch sử faucet chỉ giữ lại lần thành công và bị limit 24h (bỏ qua 503/403 tạm thời)
  const histFile = path.join(path.dirname(tmp), 'claim_history_test.json');
  const futureCooldown = new Date(Date.now() + 23 * 3600 * 1000).toISOString();
  appendHistory({ ss58: id.ss58Address, agentApi: 'failed:503', statusCode: 503, reasonCode: 'low_balance', reason: 'Faucet đang low_balance' }, histFile, 10);
  appendHistory({ ss58: id.ss58Address, agentApi: 'failed:403', statusCode: 403, reason: 'Cloudflare' }, histFile, 10);
  appendHistory({ ss58: id.ss58Address, agentApi: 'paid_or_accepted', reason: 'Cấp thành công' }, histFile, 10);
  appendHistory({ ss58: id.ss58Address, agentApi: 'failed:429', statusCode: 429, reasonCode: 'ip_cooldown', cooldownUntil: futureCooldown, reason: 'Cooldown 24h' }, histFile, 10);
  const hSaved = JSON.parse(fs.readFileSync(histFile, 'utf8'));
  assert.strictEqual(hSaved.length, 2);
  assert.strictEqual(hSaved[0].agentApi, 'paid_or_accepted');
  assert.strictEqual(hSaved[1].statusCode, 429);
  const compacted = compactHistory([
    { timestamp: '2026-12-06T01:00:00Z', ss58: 'a', agentApi: 'failed:503', statusCode: 503, reason: 'busy' },
    { timestamp: '2026-12-06T01:01:00Z', ss58: 'a', agentApi: 'failed:429', statusCode: 429, cooldownUntil: futureCooldown, reason: 'limit 1', firstTimestamp: '2026-12-06T00:00:00Z', repeatCount: 12 },
    { timestamp: '2026-12-06T09:02:00Z', ss58: 'a', agentApi: 'failed:429', statusCode: 429, cooldownUntil: futureCooldown, reason: 'limit 2' }
  ]);
  assert.strictEqual(compacted.length, 1);
  assert.strictEqual(compacted[0].reason, 'limit 2');
  assert.strictEqual(compacted[0].repeatCount, undefined);
  assert.strictEqual(compacted[0].firstTimestamp, undefined);
  fs.unlinkSync(histFile);

  console.log('TẤT CẢ KIỂM THỬ OFFLINE ĐỀU ĐẠT');
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e); process.exit(1); });
