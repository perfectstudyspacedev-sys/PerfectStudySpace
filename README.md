# Perfect Study Space

Multi-branch reading hall / study desk rental management app for **owner and staff only** (no student login).

Built with the same stack and black-and-yellow UI theme as [Cue Court Coffee](../CUE-COURT-COFFEE).

## Tech Stack

- **Frontend:** React 19 + Vite 6
- **Backend:** self-hosted Supabase stack (Postgres, PostgREST, Kong, one Deno edge
  function `supabase/functions/api`) on our own server, `https://api.perfectstudyspace.in`
- **Auth:** Custom JWT staff login (owner / admin / staff roles)
- **ID photos:** stored in the database (`id_proofs`, migration 056), never deleted

## Features

- **3-branch management** with owner branch switcher; staff locked to one branch
- **Interactive seat map** — free (yellow) / occupied / reserved (permanent members)
- **Walk-in** hourly bookings with auto desk assignment
- **Membership** — temporary (floating) or permanent (fixed cabin), multi-month discounts, locker add-on
- **Spreadsheet-style student table** — S.No, Name, Cabin, Due Date, Month, Hours, Timings, Locker, Locker Due, Course, Contact — sortable, filterable, overdue highlighting, CSV export
- **Enquiries pipeline** — new/contacted/converted/dropped funnel, duplicate detection & merge, notes, activity timeline, follow-up tasks, bulk actions, saved filter chips, CSV export, WhatsApp/email quick actions
- **Food billing** with separate revenue tracking
- **Revenue & reporting** — category breakdown (desk / membership / food / locker), payment mode charts, transactions list
- **Daily reports** & actionable items export
- **In-app messaging** & expiry/payment alerts
- **Staff management** (owner only)

## Setup

### Local development

```bash
npm install
npm run dev
```

The frontend reads `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` and (optional)
`VITE_SIGNUP_SITE_URL` from a `.env` file you create (never commit it). For a safe local
backend with dummy data, run `npm run test:scale` (needs Docker; see
`tests/scale/README.md`); it leaves a local stack on `http://127.0.0.1:8010`.

### Deploy

- **Website** (staff site and `join.perfectstudyspace.in`): a push to `main`;
  Cloudflare Pages builds it.
- **Backend** (`supabase/functions/`, `supabase/migrations/`): `git pull`, then
  `VPS_HOST=deploy@84.247.184.195 bash deploy/vps-deploy.sh`. A push does not change
  the server.

Details, rules and server operations: `CLAUDE.md`.

## Project Structure

```
src/
  pages/          Dashboard, Walk-in, Membership, Students, Food, Revenue, Reports, Messages
  components/     Shell layout with nav + branch switcher
  context/        AuthContext (JWT session)
  lib/            api.js, utils.js
  styles/         theme.css (CCC black & gold design tokens)
supabase/
  migrations/     Postgres schema
  functions/api/  Monolithic Edge Function (action dispatch)
```

## Role Access

| Feature           | Owner | Staff |
|-------------------|-------|-------|
| All branches      | ✅    | ❌ (own branch only) |
| Seat map / bookings | ✅  | ✅    |
| Students / food   | ✅    | ✅    |
| Revenue           | ✅ (all branches) | ✅ (own branch) |
| Branch/desk config | ✅   | ❌    |
| Staff management  | ✅    | ❌    |

Revenue is enforced at the Edge Function level — not just hidden in the UI.

## Reference

Architecture and UI patterns adapted from:
`D:\CUE-COURT-COFFEE\CCC-Final-Changes-6\cue-court-coffee_retest1`
