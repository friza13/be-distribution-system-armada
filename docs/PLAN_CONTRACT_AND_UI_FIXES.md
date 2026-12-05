# Plan: Perbaikan Kontrak API & Test Backend

## Tujuan
Menyelaraskan DTO, endpoint, dan otorisasi backend NestJS dengan kebutuhan aktual Mobile FE (`armadamobile`) dan Admin Web (`armadaadmin`), serta memperbaiki race condition nomor telepon pada E2E test.

## Perubahan yang Direncanakan
1. **Delivery & Stop DTOs (`src/modules/deliveries/`):**
   - `CreateDeliveryDto`: tambah field opsional `customerName` dan `notes`; `CreateDeliveryStopDto`: tambah `contactPerson` dan `contactPhone`.
   - `AssignDeliveryDto`: tambah field opsional `notes`.
   - `FailStopDto`: tambah field opsional `notes` dan simpan ke `DeliveryEvent.metadataJson`.
   - `DeliveriesController` & `DeliveriesService`: tambah `POST /v1/deliveries/:id/fail` (`ADMIN | SUPER_ADMIN | OWNER`) untuk override gagal pengiriman.
2. **Emergency Status (`src/modules/emergencies/`):**
   - `UpdateEmergencyStatusDto`: tambah field opsional `note`.
   - `EmergenciesController` & `EmergenciesService`: izinkan `DRIVER` membatalkan/menyelesaikan SOS miliknya sendiri (`RESOLVED` / `FALSE_ALARM`) dengan validasi kepemilikan `emergency.driverId === actorDriverId`.
3. **User Management (`src/modules/users/`):**
   - Tambah `GET /v1/users`, `POST /v1/users` (mendukung `role`, `initialStatus`, `phone` opsional, dan auto-create profil `Driver` jika `role === 'DRIVER'`), serta `POST /v1/users/:id/revoke-sessions`.
4. **Vehicle Management (`src/modules/fleet/`):**
   - Tambah `GET /v1/vehicles`, `POST /v1/vehicles`, `PATCH /v1/vehicles/:id`, `DELETE /v1/vehicles/:id`, dan `POST /v1/vehicles/:id/assign` dengan pemetaan alias `VehicleType` (`MOTOR`, `PICKUP`, `BOX_CDE`, `WINGBOX_CDD`) dan `VehicleStatus` (`AVAILABLE`, `IN_USE`, `DECOMMISSIONED`).
5. **E2E Test Fix (`test/deliveries/ws-delivery-realtime.e2e-spec.ts`):**
   - Gunakan generator nomor telepon unik agar tidak terjadi tabrakan `Unique constraint failed on phone`.

## Verifikasi
- `npm run build`
- `npm test`
- `JWT_SECRET_OR_KEY="test_secret_with_minimum_32_characters_length_here" npm run test:e2e`
