# FCM Token Lifecycle, Multicast Responses & Debugging Notes

Notes from investigating Firebase Cloud Messaging (FCM) multicast logs, token scoping, cleanup, and logout behavior in this project.

---

## 1. Interpreting the Vercel `sendEachForMulticast` Log

When logging `response` from `adminMessaging.sendEachForMulticast(...)` in `app/api/notifications/send/route.ts`:

```js
{
  responses: [
    { success: false, error: [Error] },
    {
      success: true,
      messageId: 'projects/web-push-f72d9/messages/196dcb83-d1da-4ec7-ab50-97406c93df7b'
    }
  ],
  successCount: 1,
  failureCount: 1
}
```

- **Meaning:** The notification was sent to **2 device tokens** for the targeted user(s): 1 succeeded and 1 failed.
- **Why `error` shows as `[Error]`:** Node.js / Vercel's `console.log` truncates nested objects past depth 2, hiding `error.code` and `error.message`.
- **How to inspect the actual error:** Log `res.error?.code` and `res.error?.message` inside the `!res.success` branch in `app/api/notifications/send/route.ts`:

```ts
response.responses.forEach((res, idx) => {
  if (!res.success) {
    const errCode = res.error?.code;
    console.error(`FCM send failed for token[${idx}]:`, {
      code: errCode,
      message: res.error?.message,
    });
    if (
      errCode === "messaging/registration-token-not-registered" ||
      errCode === "messaging/invalid-registration-token"
    ) {
      deadTokens.push(tokens[idx]);
    }
  }
});
```

---

## 2. Why Dead-Token Cleanup Is Required

In `app/api/notifications/send/route.ts`, tokens that fail with `messaging/registration-token-not-registered` or `messaging/invalid-registration-token` are deleted from `deviceTokens`.

- **Expired/invalid tokens never deliver again:** Once FCM rejects a token with those codes, no future notification can be delivered to that token. The browser/device must re-subscribe and register a fresh token.
- **Why cleanup matters beyond DB bloat:**
  - **500-token batch limit:** `adminMessaging.sendEachForMulticast` accepts at most **500 tokens per call**, and `app/api/notifications/send/route.ts` passes `tokens` directly without chunking. Accumulating >500 total tokens (active + dead) for targeted user(s) would cause the entire `sendEachForMulticast` call to fail, breaking delivery to valid devices too.
  - **Accurate metrics & less wasted work:** Prevents dead tokens from inflating `failedDevices` (`response.failureCount`) and being retried on every send.
- **Why only those two error codes are deleted:** They indicate a permanently dead token. Transient errors (network timeouts, rate limits, temporary FCM outages) are left alone so valid devices are not accidentally removed.

---

## 3. What `messageId` Signifies

Example:

```text
projects/web-push-f72d9/messages/196dcb83-d1da-4ec7-ab50-97406c93df7b
```

- **`projects/web-push-f72d9`:** Your Firebase project ID.
- **`messages/<uuid>`:** The unique identifier FCM assigned to that specific message send for that specific device token.
- **What it guarantees:** FCM accepted the payload and queued it for delivery. It does **not** guarantee the browser/device has already displayed it (for example, if the device is currently offline).

---

## 4. How Long FCM Holds Undelivered Messages (TTL)

- **Default:** If no TTL is set, FCM stores/retries undelivered messages for up to **4 weeks (28 days / `2419200` seconds)**.
- **Where to configure it:** Configured **per message** in `app/api/notifications/send/route.ts` using `webpush.headers.TTL` (in seconds, as a string):

```ts
webpush: {
  headers: {
    TTL: "86400", // 24 hours; "0" = deliver immediately or drop; max "2419200" (28 days)
    Urgency: "high",
  },
}
```

*(For native mobile later: Android uses `android.ttl` in milliseconds, and iOS uses `apns.headers["apns-expiration"]` as a Unix epoch timestamp in seconds.)*

---

## 5. How Tokens Are Scoped Per Device and Per User

1. **Per device (Client / FCM):**
   - `components/PushManager.tsx` calls `getToken(messaging, { vapidKey, serviceWorkerRegistration })`, which generates a token tied to that **browser profile + site origin + service worker push subscription**.
   - Different browsers/devices get different tokens.
   - `localStorage` caches the token under `fcmToken_${username}`.

2. **Per user (PostgreSQL):**
   - In `lib/schema.ts`, `deviceTokens` has `userId` (many-to-one with `users.id`) and `token` with `.unique()`.
   - In `app/api/notifications/register-token/route.ts`, `.onConflictDoUpdate({ target: deviceTokens.token, set: { userId: user.id, ... } })` enforces single-user ownership per token:
     - **Same user, multiple devices:** Each device has a distinct token, so each gets its own row under that `userId`.
     - **Different user, same browser:** Reassigns `userId` on the existing token row to the newly logged-in user instead of throwing a unique-constraint error or keeping the previous user subscribed on that browser.

---

## 6. Logout Token Cleanup

When logging out via `components/LogoutButton.tsx`:

1. Reads `fcmToken_${sessionData?.user?.name}` from `localStorage`.
2. Calls `POST /api/notifications/unregister-token` (`app/api/notifications/unregister-token/route.ts`), which deletes that token row from `deviceTokens`.
3. Calls `deleteToken(messaging)` to revoke the token on Google FCM servers.
4. Removes the `localStorage` key and calls `signOut({ callbackUrl: "/login" })`.

**Caveats:**
- Only the **current device's** token is deleted; other logged-in devices for that user remain registered.
- Relies on `localStorage` having `fcmToken_${sessionData?.user?.name}` matching the `username` key saved in `components/PushManager.tsx`.
- `await navigator.serviceWorker.ready` will hang if no service worker is registered in that browser session.

---

## 7. `onConflictDoUpdate` & Duplicate Notifications

- **Account switching:** Without `onConflictDoUpdate`, switching accounts in the same browser without revoking the token would hit a unique-constraint failure on `deviceTokens.token` (or, without `.unique()`, allow User A to still receive notifications on User B's browser).
- **Multiple notifications on one device:**
  - If two **active** tokens exist for the same browser/user (e.g. multiple service worker scopes or multiple browser profiles), `sendEachForMulticast` sends to both and the device receives multiple notifications.
  - If an old token was revoked via `deleteToken()` + `getToken()`, only the new token delivers and the old one is cleaned up on the next send.

---

## 8. Testing Multiple / Stale Tokens Across Account Switches

Depending on what you want to test:

1. **Test stale/dead token cleanup (no schema change):**
   - Temporarily comment out the `fetch("/api/notifications/unregister-token", ...)` call in `components/LogoutButton.tsx`, while keeping `deleteToken(messaging)`. User A's revoked token stays in `deviceTokens`, User B gets a new token, and sending to User A triggers the dead-token cleanup.
2. **Allow the same browser token for multiple users (requires schema change):**
   - Remove `.unique()` on `deviceTokens.token` in `lib/schema.ts` and replace it with a composite unique index on `(userId, token)` (then push the schema).
   - Update `.onConflictDoUpdate` in `app/api/notifications/register-token/route.ts` to target `[deviceTokens.userId, deviceTokens.token]`.
   - Skip both `/api/notifications/unregister-token` and `deleteToken(messaging)` in `components/LogoutButton.tsx`.
3. **Test multiple active tokens with no code changes:**
   - Use two separate browser profiles (e.g., Chrome Profile 1 and Chrome Profile 2, or Chrome + Edge).
