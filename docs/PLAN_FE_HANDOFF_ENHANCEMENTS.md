# Plan: Backend Enhancements from Mobile FE Handoff (`BACKEND_HANDOFF.md`)

## Scope
Implement all 5 backend enhancements requested in `BACKEND_HANDOFF.md` without breaking existing E2E tests, Admin Web (`armadaadmin`), or Prisma schema compatibility:

1. **Nested `pod` on `stops[]` in `GET /v1/deliveries` and `GET /v1/deliveries/:id` + URLs in `PodService`:**
   - Include `proofOfDelivery: true` inside `stops` in `DeliveriesService.getDeliveries()` and `getDeliveryById()`.
   - Map each stop to include `pod` (`podId`, `receiverName`, `photoFileId`, `signatureFileId`, `photoUrl`, `signatureUrl`, `notes`, `submittedAt`, `completedAt`) when `proofOfDelivery` exists, or `null` otherwise.
   - Include `photoUrl` (`/v1/files/${p.photoFileId}/download`) and `signatureUrl` (`/v1/files/${p.signatureFileId}/download`) in `PodService.getPodForDelivery()`.

2. **Delivery Metadata (`customerName`, `clientName`, `notes`, `totalItems`, `totalWeightKg`) & Driver Vehicle Info in `GET /v1/users/me`, `POST /v1/auth/login`, and `GET /v1/fleet/locations`:**
   - In `DeliveriesService.getDeliveries()` and `getDeliveryById()`:
     - Compute `totalItems` (sum of `item.quantity`) and `totalWeightKg` (sum of `Number(item.weightKg || 0) * (item.quantity || 1)`).
     - Fetch `DELIVERY_CREATED` `AuditLog` entries (`afterJson`) in batch for `getDeliveries()` (and single lookup for `getDeliveryById()`) to populate `customerName`, `clientName` (fallback to `stops[0]?.destinationName`), and `notes`.
     - Also attach `organizationId` from creator user on `createDelivery()` when available so organization-scoped owners see created deliveries.
   - In `UsersService.getUserById()` (`GET /v1/users/me`) and `AuthService.login()` / `refresh()`:
     - Include active vehicle assignment / `activeVehicleId` lookup so `user.driver` includes `plateNumber` and `vehicle` (`{ id, plateNumber, vehicleType, capacityWeightKg }`).
     - Return full `driver` object (with `plateNumber` and `vehicle`) inside `POST /v1/auth/login` `data.user` as expected by `UserModel.fromJson`.
   - In `FleetService.getAllActiveDriverLocations()` (`GET /v1/fleet/locations`):
     - Include `vehicleCapacityKg` and `capacityWeightKg` from `activeAssignment?.vehicle?.capacityWeightKg` (or `null`).

3. **Synchronize `driver.operationalStatus` with Delivery Lifecycle:**
   - In `DeliveriesService.startDelivery()`: update `driver.operationalStatus` to `'ON_DELIVERY'` (unless currently `'EMERGENCY'`).
   - In `DeliveryStopsService.departToStop()`: ensure `driver.operationalStatus` is `'ON_DELIVERY'` (unless `'EMERGENCY'`).
   - In `DeliveriesService.completeDelivery()`, `completeDeliveryIfEligible()`, `cancelDelivery()`, and `failDelivery()`: if the delivery has a `driverId`, check if the driver has any other `'EN_ROUTE'` delivery; if none and driver is currently `'ON_DELIVERY'`, revert `driver.operationalStatus` to `'AVAILABLE'`.

4. **Clean `200 { success: true, data: null }` on `GET /v1/me/emergencies/active` when no active SOS exists:**
   - Update `EmergenciesService.getActiveEmergency(driverId)` to return `null` instead of throwing `NotFoundException`.

5. **Tests & Verification:**
   - Add unit and E2E tests covering all 4 code changes above.
   - Run `npm run build`, `npm test`, and `JWT_SECRET_OR_KEY=test_secret_with_minimum_32_characters_length_here npm run test:e2e`.
