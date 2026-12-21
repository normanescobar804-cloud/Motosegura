# Moto Mando — Firestore Security Specification

## 1. Data Invariants
1. **PII Isolation**: User email, phone number, and personal notification preferences live strictly in `users/{userId}` and are readable/writable only by the owner (`request.auth.uid == userId`) or a verified Admin. Operational fleet cards in `riders/{riderId}` contain zero PII.
2. **No Self-Assigned Admin Escalation**: A user creating their `riders/{riderId}` profile may only set `role == 'rider'` unless `isAdmin()` is true. Non-admins cannot mutate `role`, `uid`, or `createdAt`.
3. **Delivery Relational & Terminal Integrity**:
   - Every delivery has an immutable `createdByUid` matching `request.auth.uid` on creation.
   - Once a delivery reaches `'delivered'` or `'cancelled'`, non-admins cannot modify it.
   - Riders can only claim `'pending'` deliveries or update status/order/timestamps on deliveries assigned to their own `request.auth.uid`.
4. **Immutable Financial Ledger & Backend Settlement**:
   - Wallet balances (`wallets/{walletId}`) can only be initialized at zero by owners (including `totalFeesDeducted == 0` and `pendingFees == 0`); any financial balance, `totalEarned`, `totalFeesDeducted`, `pendingFees`, `totalTopups`, `freeTrips*`, `xpPoints`, or `claimedRewardIds` mutation is denied to non-admins and executed exclusively via atomic backend transactions.
   - `transactions/{transactionId}`, `financialLedger/{entryId}`, and `paymentWebhookEvents/{eventId}` are append-only for admins/backend (`allow update, delete: if false` for everyone, including admins).
   - `topups/{topupId}` requests start strictly as `pending` without wallet credit, cannot be self-approved (`existing().uid != request.auth.uid`), cannot mutate `amount` on review, and cannot transition out of `approved`/`rejected`.
   - `deliveries/{deliveryId}` settlement (`status == 'delivered'`, `platformFee`, `commissionPaid`, `commissionPending`, `riderEarnings`, `usedFreeTrip`, `feeRatePct`, `settlementId`) and fare updates are locked against direct non-admin tampering.
   - Platform commission defaults to **3%** calculated strictly on the backend. When a driver's wallet lacks sufficient balance, the available amount is deducted (never negative), the unpaid remainder is recorded in `pendingFees`, and future approved topups automatically settle `pendingFees` with an immutable `commission_debt_payment` ledger entry.
5. **Temporal Integrity**: All `createdAt` and `updatedAt` timestamps must match `request.time`.
6. **Immutable Telemetry History (`riderLocationHistory/{pointId}`)**: GPS breadcrumbs are append-only (`allow update, delete: if false`), validate `riderDayKey == riderUid + '_' + dateKey`, require `createdAt == request.time`, and restrict writes/reads to the owning rider (`request.auth.uid`) or a verified Admin.

## 2. Dirty Dozen Adversarial Payloads (Must Return PERMISSION_DENIED)
1. **Unauthenticated read on `/riders/r1`**: `auth = null` -> DENIED.
2. **Email Spoofing**: `auth = { uid: 'u1', token: { email: 'admin@motomandados.app', email_verified: false } }` reading `/users/other` -> DENIED.
3. **Self-Assigned Admin Role on `/riders/u1` create**: `{ uid: 'u1', role: 'admin', ... }` -> DENIED.
4. **Privilege Escalation Update on `/riders/u1`**: modifying `role: 'admin'` via `update` -> DENIED.
5. **Cross-User PII Read on `/users/u2`**: `u1` reading `/users/u2` -> DENIED.
6. **Direct Wallet Balance Tampering on `/wallets/u1`**: `u1` updating `balance`, `totalEarned`, `totalFeesDeducted`, `pendingFees`, `freeTripsBalance`, or `claimedRewardIds` -> DENIED.
7. **ID Poisoning**: creating `/deliveries/bad!id$` or 200-char ID -> DENIED (`isValidId`).
8. **Forged `createdAt` Timestamp**: creating `/deliveries/d1` with `createdAt: Timestamp(2020-01-01)` -> DENIED (`request.time`).
9. **Topup Self-Approval on `/topups/t1`**: admin/user with `uid == t1.uid` approving own topup -> DENIED.
10. **Historical Ledger Tampering on `/transactions/tx1` or `/financialLedger/led1`**: even admin attempting `update` or `delete` -> DENIED (`allow update, delete: if false`).
11. **Non-Admin Tariff Tampering**: rider writing `/settings/tariffs` -> DENIED.
12. **Client-Side Delivery Settlement Forgery**: rider modifying `platformFee`, `riderEarnings`, or setting `status: 'delivered'` directly -> DENIED.
13. **Cross-Rider Telemetry Forgery or History Tampering on `/riderLocationHistory/{pointId}`**: rider `u1` writing with `riderUid: 'u2'`, mismatched `riderDayKey`, or attempting `update`/`delete` -> DENIED.

