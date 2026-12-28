# version_nov26 — move login/signup from phone OTP to email

**Date:** 26 Nov 2026
**Branch:** `cloud-sync`
**Why:** SMS to Indian numbers never arrives. Twilio accepts the message and the
carrier silently filters it, because A2P SMS to +91 needs TRAI/DLT registration
(Entity ID, Sender ID, template). That takes days and costs money per message.
Email costs nothing and works immediately.

## What changes, in one line

Email becomes the credential that proves who you are. The mobile number stays —
it is still collected, stored, synced and shown — but it is **information
only**, no longer verified and no longer how you sign in.

## Ground rules for this change

1. **Nothing about phone verification gets deleted.** Every OTP-by-SMS block is
   kept in place, commented out, under a `PHONE-VERIFY (kept for future)`
   marker so it can be switched back on when DLT registration completes.
2. The PIN stays a 6-digit PIN. It is still the Supabase account password.
3. Offline-first is unchanged. SQLite stays the source of truth.
4. The 6-digit code screen is reused as-is — Supabase can send a 6-digit token
   by email, so the flow the user sees barely changes.

---

## Decisions taken (and why)

| Question | Decision | Reason |
|---|---|---|
| Email link or 6-digit code? | **6-digit code** | A confirmation link needs deep-linking back into the app on Android. A token reuses the existing `verify.tsx` screen untouched. |
| Is email verified at signup? | **Yes — "Confirm email" ON** | The user asked for verification to happen through email. Without it, email is just another unverified text box. |
| Is phone still unique? | **No** | It stops being an identity, so a uniqueness rule on it would only cause failures. |
| Is phone still required? | **Optional at signup, editable later** | It is now ordinary profile data. |
| Can phone be edited in Profile? | **Yes — new** | It was read-only *because* it was the credential. That reason is gone. |
| Does email become read-only in Profile? | **Yes** | It is the credential now. Changing it needs a confirmation mail, which is out of scope here. |

### Assumption flagged for confirmation

Existing accounts signed up by phone have **no email address**, so they cannot
sign in after this change. There is exactly one such account in the project (the
unconfirmed test signup). The plan is to **delete it** and start clean. If real
accounts existed, this would instead need a one-time "add your email" screen —
say so and it becomes step 0.

---

## Part A — Supabase dashboard settings (manual, do first)

These are not code. Nothing below works until they are done.

- [ ] **A1. Authentication → Sign In / Providers → Email: ON.**
  Already on (`"email": true` in `/auth/v1/settings`).
- [ ] **A2. "Confirm email": ON.**
  Already on (`"mailer_autoconfirm": false` means confirmation is required).
- [ ] **A3. Authentication → Email Templates → "Confirm signup": send a code,
      not a link.** Replace the `{{ .ConfirmationURL }}` body with one that
      includes `{{ .Token }}`. Suggested body:
  ```html
  <h2>Confirm your GharSaathi+ register</h2>
  <p>Your 6-digit code is:</p>
  <p style="font-size:28px;letter-spacing:6px;"><b>{{ .Token }}</b></p>
  <p>It expires in 1 hour. If you did not ask for this, ignore this mail.</p>
  ```
  Without this the mail contains only a link and the code screen has nothing
  to accept.
- [ ] **A4. Authentication → Email Templates → "Magic Link": same treatment.**
  The forgotten-PIN flow sends a code through this template.
- [ ] **A5. Authentication → Emails → SMTP Settings: configure custom SMTP.**
  **This is the one that will bite.** Supabase's built-in mailer is limited to
  a handful of messages per hour and, on some plans, only delivers to project
  members. Use Resend / SendGrid / Brevo / Gmail SMTP. Without it, testing
  stalls after two or three signups with no obvious error.
- [ ] **A6. Authentication → Providers → Phone: may be turned OFF.**
  Nothing calls it after this change. Leave the Twilio credentials saved so
  re-enabling later is one toggle. Turning it off also stops accidental SMS
  spend.
- [ ] **A7. Authentication → Users: delete the unconfirmed phone-only test
      user.** Deleting the auth user cascades to `public.profiles`
      (`0001_initial_schema.sql:21`), so no orphan row is left.
- [ ] **A8. Check "Minimum password length" is 6** (Authentication → Policies).
  The PIN is exactly 6 digits; anything higher rejects every signup with
  `weak_password`.

---

## Part B — Supabase SQL changes

New migration file: **`supabase/migrations/0003_email_auth_phone_optional.sql`**

- [ ] **B1. `profiles.phone` must become nullable.**
  It is `text not null` today (`0001_initial_schema.sql:23`). An email signup
  has no phone, so the `handle_new_user` trigger would fail its NOT NULL and
  **the signup would break at the database**, not in the app.
  ```sql
  alter table public.profiles alter column phone drop not null;
  ```
- [ ] **B2. Rewrite `handle_new_user()`** to take the email and tolerate a
  missing phone. Today it reads `new.phone` and metadata only, and defaults
  phone to `''`. It must now also populate `email_id` from `new.email`, and
  store `null` rather than `''` when there is no phone.
- [ ] **B3. No change to `employees` / `attendance` / `settings`.** Phone was
  never part of their identity. RLS is untouched — `owner_id = auth.uid()`
  does not care how the user authenticated.
- [ ] **B4. Re-run `supabase/verify_all.sql`.** Check 2 and 5 should still read
  OK; the `profiles` policy count stays 3.

Migration is written to be **safe to re-run**, matching `0001`/`0002`.

---

## Part C — local SQLite migration (v5)

New file: **`src/db/migrations/v5.ts`**, `SCHEMA_VERSION` 4 → 5.

- [ ] **C1. `users.phone` is `TEXT NOT NULL UNIQUE`** (`schema.ts:35`). Both
  halves have to go:
  - `NOT NULL` blocks an email-only account outright.
  - `UNIQUE` is meaningless once phone is not an identity.
  SQLite cannot `ALTER COLUMN`, so this is a **table rebuild** — create the new
  `users`, copy rows, drop, rename. Must set `disableForeignKeys: true`, like
  `v2` did, or `DROP TABLE users` fires `attendance`'s cascade and deletes the
  register.
- [ ] **C2. Add `users.email_id` as the stored credential copy.** The column
  already exists, so no DDL — but it must now always be filled.
- [ ] **C3. `findUserByPhone` keeps working** for the pre-cloud adoption path;
  it just stops being used for sign-in.
- [ ] **C4. Run `npm run test:migration`** — it exercises the v1→vN chain
  against real data and is the only thing that proves the rebuild preserves
  rows.

---

## Part D — app code, file by file

### `src/services/supabase.ts`
- [ ] **D1.** Keep `toE164` / `toLocalPhone`. They stop being used for auth but
  are still needed if phone verification returns, and `toLocalPhone` still
  normalises a stored number. Mark them.
- [ ] **D2.** `createClient(URL || 'http://localhost', ANON_KEY, …)` — add a
  placeholder for the key. An empty key **throws at module load**, which takes
  down every screen rather than degrading to offline. Found while running the
  app; unrelated to this change but in the same file.

### `src/utils/validators.ts`
- [ ] **D3.** Add `emailRequired` (shape check, required).
- [ ] **D4.** `loginSchema`: `phone` → `email`.
- [ ] **D5.** `signupSchema`: add `email` (required), keep `phone` but make it
  **optional**.
- [ ] **D6.** `phoneOnlySchema` → `emailOnlySchema` for forgot-PIN step one.
- [ ] **D7.** `profileSchema`: `phone` becomes optional and editable; `email`
  becomes required and read-only.
- [ ] **D8.** `otpSchema` message: "from the SMS" → "from the email".

### `src/store/authStore.ts`
- [ ] **D9.** `signIn(email, pin)` → `signInWithPassword({ email, password })`.
- [ ] **D10.** `signUp(name, email, phone, pin)` → `signUp({ email, password,
      options: { data: { name, phone } } })`. Phone travels as metadata so the
      trigger can store it.
- [ ] **D11.** `verifyOtp(email, code)` → `verifyOtp({ email, token, type:
      'signup' })`. **Note the type changes from `'sms'` to `'signup'`.**
- [ ] **D12.** `requestOtp(email, purpose)` → `resend({ type: 'signup', email })`
      for signup; `signInWithOtp({ email, shouldCreateUser: false })` for reset.
- [ ] **D13.** `authMessage`: "That mobile number or PIN is not correct" →
      email wording; add `email_not_confirmed`; keep the OTP mapping (it is
      accurate — Supabase genuinely cannot tell a wrong code from an expired
      one, verified directly against the API).
- [ ] **D14.** `updateProfile` now accepts `phone`.
- [ ] **D15.** `syncProfileToLocal`: read email from `authUser.email`; phone
      from metadata; tolerate a null phone.

### Screens
- [ ] **D16.** `app/(auth)/login.tsx` — mobile field → email field.
- [ ] **D17.** `app/(auth)/signup.tsx` — add email (required), keep mobile as
      optional "for your records".
- [ ] **D18.** `app/(auth)/forgot-pin.tsx` — ask for email.
- [ ] **D19.** `app/(auth)/verify.tsx` — copy: "code from the SMS" → "code sent
      to your email"; route param `phone` → `email`.
- [ ] **D20.** `app/(tabs)/profile.tsx` (or wherever Profile lives) — phone
      editable, email read-only.
- [ ] **D21.** Any `CountryCodePrefix` / `+91` adornment on the login and
      signup screens is now wrong on the email field — remove from those two,
      keep on the phone input.

### `src/components`
- [ ] **D22.** Check `CodeField` copy and any "we texted you" strings.

---

## Part E — what stays, commented

Per the brief, every phone-verification path is preserved in place rather than
removed. Each block is wrapped as:

```ts
// ---- PHONE-VERIFY (kept for future) ----------------------------------
// Re-enable when TRAI/DLT registration completes and SMS is delivering.
// See version_nov26.md Part A6.
// const { data, error } = await supabase.auth.signUp({ phone: toE164(phone), ... });
// ----------------------------------------------------------------------
```

Kept commented: the `signUp`-by-phone call, the `verifyOtp` `type: 'sms'` call,
the `resend({ type: 'sms' })` call, the phone-based `signInWithPassword`, and
the phone variants of the login / forgot-PIN schemas.

`toE164`, `toLocalPhone` and `PHONE_RE` stay **live code** — they are still used
for storing and validating the number as information.

---

## Part F — test plan

- [ ] F1. `npx tsc --noEmit` clean.
- [ ] F2. `npm run check` (import/export/SQL scans) clean.
- [ ] F3. `npm run test:migration` — v5 rebuild preserves rows.
- [ ] F4. `npm run test:sync` — 28 checks still pass.
- [ ] F5. `supabase/verify_all.sql` — all OK.
- [ ] F6. Sign up with a real email on the web build; confirm the code arrives.
- [ ] F7. Confirm the code, land on Home.
- [ ] F8. Confirm `profiles` has the row with `email_id` set and `phone` null.
- [ ] F9. Add a Saathi, mark a day, confirm both reach Supabase.
- [ ] F10. Sign out, sign back in with email + PIN.
- [ ] F11. Forgot PIN → code by email → set new PIN → sign in with it.
- [ ] F12. Add a phone number in Profile, confirm it syncs and is **not**
      required to be unique.
- [ ] F13. Offline: airplane mode, mark a day, reconnect, confirm it pushes.

---

## Execution order

Database before code, or the app will be writing to columns that reject it.

1. **A1–A8** — dashboard settings *(manual, user)*
2. **B** — `0003` migration, run in SQL editor *(user runs; I write it)*
3. **C** — local `v5` migration + `SCHEMA_VERSION` bump
4. **D3–D8** — validators
5. **D9–D15** — authStore
6. **D16–D22** — screens
7. **D1–D2** — supabase.ts housekeeping
8. **F** — the test plan

Steps 3–7 are mine and are what I start on now. Steps 1–2 need the dashboard
and are called out at the end so nothing silently waits on them.

## Progress

| Step | Status |
|---|---|
| Plan written | done |
| B — `0003_email_auth_phone_optional.sql` written + tested in PGlite | done |
| C — local `v5` migration + `SCHEMA_VERSION` 4→5 | done |
| C — v5 coverage added to `test:migration` (14 new checks) | done |
| D3–D8 — validators | done |
| D9–D15 — authStore | done |
| D16–D22 — screens (login, signup, forgot-pin, verify, profile) | done |
| New `EmailField` component | done |
| F1 `tsc --noEmit` | pass |
| F2 `npm run check` | pass |
| F3 `npm run test:migration` | pass |
| F4 `npm run test:sync` | pass |
| F5 `verify_all.sql` against 0003 (PGlite) | pass, 29/29 |
| Boot test — login + signup render, validation fires | pass |
| **A — dashboard settings** | **blocked on user** |
| **B — run `0003` in the SQL editor** | **blocked on user** |
| F6–F13 — live signup, sync, reset, offline | blocked on A |

## Things found along the way

* **`upsertUserFromProfile` keyed the pre-cloud row on `phone = ?`.** With a
  nullable phone that matches nothing in SQL, so the `DELETE` meant to retire
  the pre-cloud row would have deleted nothing and left **two** account rows in
  a table designed for one. Now falls back to `id <> ?`. Fixed in
  `src/db/queries/users.ts`.
* **`verifyOtp` needs two different token types.** Supabase issues a `signup`
  token when confirming a new account and an `email` token for the OTP sign-in
  the reset flow uses; they are not interchangeable, and presenting the wrong
  one fails exactly like a wrong code. `purpose` is now threaded through from
  the verify screen.
* **`scripts/sync-test/run.cjs` hardcoded `user_version === 4`.** It failed on
  v5 for the one reason that is not a bug. Now reads `SCHEMA_VERSION`.
* **`now()` is the transaction timestamp** (from the earlier verifier work) —
  unrelated to this change but it is why `0001_verify.sql` step 5 was fixed.

## Still open

* **`src/services/supabase.ts:26` still throws on an empty anon key.** Noted as
  D2 and not yet done — it is a one-line fallback, but it changes behaviour for
  a build with no env vars, so it is listed separately rather than folded in
  silently.
* **`profiles.phone` holds two formats.** A phone-era row stores E.164
  (`+919000000001`, from `auth.users.phone`); a Phase 7 row stores the 10 digits
  the user typed. `toLocalPhone` normalises on read, so nothing is broken, but
  the column is not uniform. Worth a one-time normalise if it ever matters.

---

## Round two — 1 Dec 2026

Three items off the first run on a real device/browser.

### 1. Button wording

`Create your register` / `Create register` → **Sign Up**; `LogIn` / `Sign in` →
**Log In**. Changed in `app/(auth)/login.tsx`, `signup.tsx` and the
`Back to Log In` link on `forgot-pin.tsx`, so the two words appear the same way
on every screen.

### 2. "The new PIN is not stored in the Profile table" — by design

It is not missing; it is never written there, locally or in `profiles`.

The PIN **is** the Supabase account password. `signUp` sends it as `password`
and `updatePin` sends it to `auth.updateUser({ password })`; Supabase stores
only a bcrypt hash, in `auth.users.encrypted_password`. That is the one place
a sign-in can be checked against, so a second copy on `profiles` would buy
nothing and cost two things:

* **It would be a readable credential.** The RLS policy on `profiles` lets a
  row's owner select it, so the PIN would travel down to every device holding
  the session and sit in local SQLite in the clear.
* **It would drift.** A PIN reset goes through auth. A copy on `profiles` that
  a sync cycle missed would then disagree with the one that actually
  authenticates — and the wrong one is the one the user would be reading.

So: no `pin` column is being added. `auth.users` is the record. The note is
written into `app/profile.tsx` beside the Change PIN row so the next reader
does not go looking for the column again.

Two things did change: the Change PIN row said *"We text a code to your
number"*, left over from the SMS era — it emails now — and the Profile screen
offers no way to see the PIN, which is correct and intentional.

### 3. Confirmation mail has no code, and the link fails

Two separate faults that look like one.

**3a. The mail carries no 6-digit code — dashboard, not code.** This is
item **A3** above, still unchecked. The default "Confirm signup" template body
is `{{ .ConfirmationURL }}` only, so the verify screen has nothing to accept.
Supabase → Authentication → Email Templates → **Confirm signup**, replace the
body with:

```html
<h2>Confirm your GharSaathi+ register</h2>
<p>Your 6-digit code is:</p>
<p style="font-size:28px;letter-spacing:6px;"><b>{{ .Token }}</b></p>
<p>It expires in 1 hour. If you did not ask for this, ignore this mail.</p>
```

Then do the same to **Magic Link** (A4) — that is the template the forgotten-PIN
flow sends through. No migration can set these; they live only in the
dashboard. While in there, confirm **A8** (minimum password length 6) and
**A5** (custom SMTP), or testing stalls after two or three signups.

**3b. `NoModificationAllowedError: … createSyncAccessHandle` on startup —
fixed in code.** This is the web build only. expo-sqlite keeps the database in
OPFS and reaches it through a `FileSystemSyncAccessHandle`, which is
**exclusive per file**: a second opener is refused outright rather than queued.
Two things open a second one — a second tab on the app (clicking the link in
the mail opens exactly that, which is why 3a and 3b arrived together), and a
Fast Refresh that reloads `src/db/client.ts` while the old connection still
holds the handle. Native builds have no equivalent and never see it.

Three changes in `src/db/client.ts`:

* **A rejected `dbPromise` is no longer cached.** This was the real damage: one
  transient lock was stored forever, so every later caller got the same stale
  failure and the splash screen's *"the login screen will retry the database"*
  was simply untrue. The app was dead until a reload.
* **The open retries** four times with a rising delay. A Fast Refresh
  collision clears in milliseconds; a second tab never will.
* **`pagehide` closes the connection**, so a reload is not fighting its own
  previous handle.

When it is genuinely a second tab, the splash now says so — *"Hajari is already
open in another tab or window"* — instead of "Could not start the app. Please
close and open it again", which sent the user round the loop that caused it.

Once A3 is done the mail carries a code instead of a link, and the second tab
stops being opened in the first place.

### 4. Nested `<button>` on web — one bug, four places

`In HTML, <button> cannot be a descendant of <button>. This will cause a
hydration error.` — and, from the same cause, the `employees.tsx:257` crash.

react-native-web renders a `Pressable` carrying `accessibilityRole="button"` as
a real `<button>`. A `<button>` inside a `<button>` is invalid HTML; React
reports it and the subtree fails to hydrate, which is why the All Saathi screen
came down rather than merely logging a warning. Native builds are unaffected —
there is no DOM — so this only ever shows up on `npm run web`.

Four nesting sites, three different shapes, each needing a different answer:

* **`src/components/DateField.tsx`** — the clear (×) icon was a `Pressable`
  *inside* the field `Pressable`. Clear and open-the-calendar are different
  actions, so it became a **sibling**: the box is a `View` holding the field and
  the clear icon side by side.
* **`src/components/DateField.tsx`** again — the modal scrim wrapped the sheet,
  so every day cell and both footer buttons were buttons inside the scrim
  button. The scrim is now an **absolute-fill sibling painted behind** the
  sheet, the shape `BurgerMenu` already used. The sheet's `onPress={() => {}}`
  went with it: it existed only to stop taps reaching an ancestor that is no
  longer an ancestor.
* **`app/admin/employees.tsx`** — the eye icon was a `Pressable` calling the
  same `onView` as the row around it. It was pure duplication, so it simply
  **stopped being interactive**. Nothing is lost: the whole row still opens the
  detail screen, and the row's own accessibility label already names the Saathi.
* **`app/attendance/list.tsx`** — eye *and* delete inside the row button. Delete
  is a real second action, so this one had to be restructured like DateField:
  the row is a `View`, a `Pressable` covers the three data cells, and the action
  cell sits beside it.

In both restructured cases the press tint used to come from the wrapper's own
`pressed` render prop, which would now only cover part of the row. It is
tracked in component state via `onPressIn`/`onPressOut` instead, so the
highlight still runs edge to edge. Column widths and gaps are untouched, so the
header rows still line up with the bodies.

**Still latent:** `OptionSheet` has the same wrapping-scrim shape, and only
escapes because its option rows use `accessibilityRole="radio"` — which
react-native-web renders as a `div`, not interactive content, so HTML stays
valid. Change those to `"button"` and it breaks exactly like DateField did.
Worth moving to the sibling scrim next time that file is open.
