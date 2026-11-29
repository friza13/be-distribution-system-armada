# RENCANA PENGHAPUSAN FITUR VIDEO CALL & PTT CALL (BACKEND)

## 1. Latar Belakang & Tujuan
Fitur panggilan real-time WebRTC (Video Call dan PTT Walkie-Talkie) dihentikan dan dihapus dari backend atas permintaan operator agar arsitektur sistem menjadi lebih ramping, stabil, dan bersih dari kode/dependensi yang tidak lagi dipakai (*clean architecture, zero dead code*). Fitur komunikasi teks (E2EE Chat) tetap dipertahankan penuh.

---

## 2. Rincian Modul & Berkas yang Akan Dihapus / Diperbarui

### A. Modul Komunikasi (`src/modules/communication/`)
1. **Hapus Berkas Layanan & Controller:**
   - `src/modules/communication/communication.controller.ts` (Endpoint `voice-sessions`, `video-sessions`, `realtime/sessions/:id/respond`, `realtime/sessions/:id/end`)
   - `src/modules/communication/services/call-session.service.ts`
   - `src/modules/communication/services/turn-credential.service.ts`
   - `src/modules/communication/dto/initiate-call.dto.ts`
   - `src/modules/communication/dto/call-response.dto.ts`
   - `src/modules/communication/dto/webrtc-signal-ws.dto.ts`
   - `src/modules/communication/communication.module.ts`
2. **Daftarkan Pencabutan di App & Realtime Module:**
   - Hapus import `CommunicationModule` dari `src/app.module.ts`.
   - Hapus import `CommunicationModule` dari `src/modules/realtime/realtime.module.ts`.

---

### B. Gateway Realtime WebSocket (`src/modules/realtime/`)
1. **`src/modules/realtime/gateways/realtime.gateway.ts`:**
   - Hapus injeksi `CallSessionService`.
   - Hapus event handler WebSocket:
     - `@SubscribeMessage('webrtc.call.respond')`
     - `@SubscribeMessage('webrtc.signal.offer')`
     - `@SubscribeMessage('webrtc.signal.answer')`
     - `@SubscribeMessage('webrtc.signal.ice_candidate')`
     - `@SubscribeMessage('webrtc.call.hangup')`
     - Helper method `assertWebrtcSignalAccess`.
2. **`src/modules/realtime/services/ws-room-authorizer.service.ts`:**
   - Hapus penanganan room `case 'session'` dan method `authorizeRealtimeSessionRoom`.

---

### C. Konfigurasi Lingkungan (`.env` & `.env.example`)
- Hapus variabel:
  - `TURN_SECRET`
  - `TURN_SERVER_URL`
  - `CALL_INVITE_RATE_LIMIT`
- Hapus validasi Joi untuk variabel tersebut di `src/config/env.validation.ts` dan `src/config/configuration.ts`.

---

### D. Penyesuaian Pengujian (Tests)
- Hapus / sesuaikan unit test dan e2e test yang menargetkan endpoint `voice-sessions`, `video-sessions`, dan event `webrtc.*`:
  - `test/communication/webrtc-session.e2e-spec.ts`
  - `test/communication/ws-webrtc-signaling.e2e-spec.ts`
  - `test/realtime/webrtc-replay-defense.e2e-spec.ts`
  - Test case call di `test/communication/comm-security.e2e-spec.ts` dan `test/security/logic-code-fixes.spec.ts`.

---

## 3. Verifikasi Keberhasilan
1. `npm run build` sukses 100% tanpa error kompilasi TypeScript.
2. `npm test` lulus tanpa kegagalan test suite.
3. Reload PM2 `armada-backend` dan pastikan `/v1/health/readiness` tetap HTTP 200 OK.
