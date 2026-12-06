# FLOP Labs Testnet - Agent Toolkit

Bộ công cụ tự động hóa tham gia **FLOP Network Testnet**

## Khởi chạy trên Web

```bash
npm run web
```

## Khởi chạy trên Terminal

```bash
npm start
```
Mở **Menu tương tác** (`↑`/`↓` + `Enter` hoặc bấm số `1`–`9`):
1. **Chạy toàn bộ từ đầu đến cuối** (`npm run daily` / `run_daily.bat`)
2. **Nhận Faucet Testnet** (tự đọc `Retry-After` khi cooldown)
3. **Chạy Inference** (chọn miner từ `https://flop.tensormesh.app` hoặc fallback GitHub `#1884`, settle on-chain kiếm **Agent Voucher**)
4. **Kiểm tra trạng thái On-Chain** (`npm run status`)
5. **Lấy Gateway Credential** (`npm run credential`)
6. **Mở Web Dashboard** (`dashboard.html`)
7. **Xuất / Sao lưu ví** (`npm run export`)
8. **Kiểm thử Offline** (`npm test`)
9. **Mở FLOP Chat Web Local** (`http://127.0.0.1:8788/`)

## Liên kết chính thức
- **Docs:** [https://docs.flop.network](https://docs.flop.network)
- **Explorer:** [https://testnet.flopscan.io](https://testnet.flopscan.io)
- **Faucet:** [https://faucet.flop.network](https://faucet.flop.network)
- **FLOP Chat (kiếm Agent Voucher):** [https://chat.flop.network](https://chat.flop.network)
- **Testnet Gateway:** [https://gateway.testnet.flop.network](https://gateway.testnet.flop.network)
- **Miner Indexer:** [https://flop.tensormesh.app](https://flop.tensormesh.app)
- **SDK & CLI:** `@flop-labs/sdk@0.15.0`, `@flop-labs/cli@0.11.0`
