// Libraries stored in the repo (supabase/functions/_vendor, see its README): the function
// starts without downloading anything. Same versions as before: supabase-js 2.49.1 and
// jose 5.10.0 (what "jose@5" resolved to, the last 5.x release).
import { createClient } from "../_vendor/supabase-js@2.49.1.mjs";
import { SignJWT, jwtVerify } from "../_vendor/jose@5.10.0.mjs";

// CORS: only our own sites may call this api from a browser. Every response gets
// Access-Control-Allow-Origin set to the caller's Origin when that origin is ours (in
// serveWithCors below), and none otherwise, so the browser blocks other sites. Calls without
// a browser (no Origin header: the server's keep-warm call, tests) are not affected.
const corsHeaders = {
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, idempotency-key",
};
const ALLOWED_ORIGINS = new Set([
  "https://perfect-study-space.pages.dev", // staff site (Cloudflare Pages production)
  "https://join.perfectstudyspace.in", // student sign-up link (same Pages build)
  "https://perfectstudyspace.in", // public website: enquiry form
  "https://www.perfectstudyspace.in",
  "http://localhost:5173", // npm run dev
]);
// Cloudflare Pages preview builds of the staff site: <hash or branch>.perfect-study-space.pages.dev
const PAGES_PREVIEW_ORIGIN = /^https:\/\/[a-z0-9-]+\.perfect-study-space\.pages\.dev$/;

function corsOrigin(origin: string | null): string | null {
  if (!origin) return null;
  return ALLOWED_ORIGINS.has(origin) || PAGES_PREVIEW_ORIGIN.test(origin) ? origin : null;
}

function serveWithCors(handler: (req: Request) => Promise<Response>) {
  return Deno.serve(async (req) => {
    const res = await handler(req);
    const origin = corsOrigin(req.headers.get("origin"));
    if (origin) res.headers.set("Access-Control-Allow-Origin", origin);
    res.headers.append("Vary", "Origin");
    return res;
  });
}

// Temporary dev-mode switch, code-level only (no UI toggle) — flip and redeploy to turn its
// gated behaviors on/off. Currently: lets join_permanent_waitlist succeed even when the
// branch has vacant permanent seats. Matching frontend switch is src/lib/devMode.js.
const DEV_MODE = true;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function err(message: string, status = 400) {
  return json({ error: message }, status);
}

// What a person sees when the database refuses something. Raw Postgres text names tables,
// columns and constraints, so it goes to the server log (with the line that hit it) instead.
// A rule our own SQL raises on purpose (SQLSTATE P0001) is written for people: shown as is.
const DB_FAIL_MESSAGE = "That could not be saved because of a server problem. Please try again, and report it if it keeps happening.";
function dbMessage(e: { code?: string; message: string }, frame = 2): string {
  if (e.code === "P0001") return e.message;
  const where = new Error().stack?.split("\n")[frame]?.trim() ?? "";
  console.error("database error:", e.code ?? "", e.message, where);
  return DB_FAIL_MESSAGE;
}
function dbErr(e: { code?: string; message: string }, status = 400) {
  return err(dbMessage(e, 3), status);
}

// A new or reset staff password. Passwords already set keep working; this applies the next
// time one is chosen. Checked trimmed, the same way login reads it.
const STAFF_PASSWORD_MIN = 8;
function staffPasswordProblem(p: unknown): string | null {
  const pw = typeof p === "string" ? p.trim() : "";
  if (pw.length < STAFF_PASSWORD_MIN) return `The password must be at least ${STAFF_PASSWORD_MIN} characters`;
  if (pw.length > 72) return "The password is too long (72 characters max)";
  return null;
}

// A staff member's session token lasts 7 days, and the frontend keeps it in sessionStorage —
// which survives as long as the browser tab stays open (very common on an always-on
// front-desk computer). That means a staff member can be actively using the app all day
// without ever hitting the `login` action again, so attendance marked ONLY at login was
// silently never recording their presence on later days. This upsert (unique on
// staff_id+attendance_date, ignoreDuplicates) is cheap and idempotent, so it runs on every
// authenticated request rather than caching "already marked" in memory — an in-memory cache
// here would permanently mask a single failed attempt (e.g. a transient DB hiccup) for the
// rest of that day, which is worse than the negligible cost of a few extra no-op upserts.
// Only a SUCCESSFUL upsert is remembered, and only for CACHE_MS, so a failed one is
// still retried on the very next request; within the minute the upsert would be a no-op
// anyway (the row exists, ignoreDuplicates), which is what this saves on busy pages.
const attendanceMarkedAt = new Map<string, number>();
async function markAttendanceIfNeeded(db: ReturnType<typeof adminClient>, staffId: string, role: string, branchId: string | null) {
  if (role === "owner") return;
  const key = `${staffId}:${todayISO()}`;
  const at = attendanceMarkedAt.get(key);
  if (at && Date.now() - at < CACHE_MS) return;
  const { error } = await db.from("staff_attendance").upsert(
    { staff_id: staffId, branch_id: branchId, attendance_date: todayISO() },
    { onConflict: "staff_id,attendance_date", ignoreDuplicates: true },
  );
  if (error) { console.error("Failed to mark staff attendance:", error.message); return; }
  if (attendanceMarkedAt.size > 2000) attendanceMarkedAt.clear();
  attendanceMarkedAt.set(key, Date.now());
}

// ─── Worker cache (60 s) for small, rarely changed tables ───
// branches, fee_config and app_settings are read on almost every page. A worker serves
// many requests (per_worker policy), so each keeps them for CACHE_MS; a write in this
// worker forgets its copy at once, other workers pick the change up within CACHE_MS.
// Errors are never cached.
const CACHE_MS = 60_000;
const memo = new Map<string, { at: number; value: Promise<unknown> }>();
function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as Promise<T>;
  const value = load().catch((e) => { memo.delete(key); throw e; });
  memo.set(key, { at: Date.now(), value });
  return value;
}
function forget(key: string) { memo.delete(key); }

type BranchRow = { id: string; name: string; desk_count: number | null; shift_config: unknown; locker_capacity: number | null; is_active: boolean };
// Every branch (inactive ones too), by name. Callers filter is_active where they did before.
function getAllBranches(db: ReturnType<typeof adminClient>): Promise<BranchRow[]> {
  return cached("branches", async () => {
    const { data, error } = await db.from("branches")
      .select("id, name, desk_count, shift_config, locker_capacity, is_active").order("name").order("id");
    if (error) throw new Error(dbMessage(error));
    return (data ?? []) as BranchRow[];
  });
}
async function activeBranches(db: ReturnType<typeof adminClient>) { return (await getAllBranches(db)).filter((b) => b.is_active); }

// deno-lint-ignore no-explicit-any
function feeConfigRows(db: ReturnType<typeof adminClient>): Promise<any[]> {
  return cached("fee_config", async () => {
    const { data, error } = await db.from("fee_config").select("*").order("config_type").order("sort_order").order("id");
    if (error) throw new Error(dbMessage(error));
    return data ?? [];
  });
}

// The client's address, for the login lockout. nginx (self-hosted) and Supabase's own
// gateway append the real client last to X-Forwarded-For; anything before it can be typed
// by the client, so the last public entry is used. null when none is known (no IP lock).
function clientIp(req: Request): string | null {
  const isPrivate = (ip: string) => /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|fe80:)/i.test(ip);
  const parts = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) if (!isPrivate(parts[i])) return parts[i];
  const real = req.headers.get("x-real-ip")?.trim();
  return real && !isPrivate(real) ? real : null;
}

// A booking insert refused by migration 053's "one open session per student / per desk"
// rules (two check-ins at the same moment). Any other error gets the plain dbMessage text.
function openSessionMessage(e: { code?: string; message: string }): string {
  if (e.code === "23505" && e.message.includes("uq_bookings_one_open_per_student")) return "This student already has an open session. Check them out first.";
  if (e.code === "23505" && e.message.includes("uq_bookings_one_open_per_desk")) return "That desk is already in use by another open session";
  return dbMessage(e);
}

// ─── Students list rows (list_students, list_students_page, export_students) ───
// Built from the students, their active membership and active locker. Kept 15 s per
// branch scope in this worker, so turning pages or typing in a filter does not rebuild
// 20,000 rows each time; every write in this worker forgets them (forgetStudentRows).
// deno-lint-ignore no-explicit-any
const studentRowsCache = new Map<string, { at: number; rows: Promise<any[]> }>();
const STUDENT_ROWS_MS = 15_000;
function forgetStudentRows() { studentRowsCache.clear(); }
// deno-lint-ignore no-explicit-any
function studentRows(db: ReturnType<typeof adminClient>, branchIds: string[]): Promise<any[]> {
  const key = [...branchIds].sort().join(",");
  const hit = studentRowsCache.get(key);
  if (hit && Date.now() - hit.at < STUDENT_ROWS_MS) return hit.rows;
  const rows = buildStudentRows(db, branchIds).catch((e) => { studentRowsCache.delete(key); throw e; });
  studentRowsCache.set(key, { at: Date.now(), rows });
  return rows;
}
// deno-lint-ignore no-explicit-any
async function buildStudentRows(db: ReturnType<typeof adminClient>, branchIds: string[]): Promise<any[]> {
  // All branches together hold well over 1000 students and active memberships.
  const [{ data: students }, { data: memberships }, { data: lockers }] = await Promise.all([
    allRows(() => db.from("students").select("*, branches(name)").in("branch_id", branchIds).order("s_no")),
    allRows(() => db.from("memberships").select("*").in("branch_id", branchIds).eq("is_active", true)),
    allRows(() => db.from("lockers").select("*").in("branch_id", branchIds).eq("is_active", true)),
  ]);

  const memByStudent = new Map(memberships?.map(m => [m.student_id, m]) ?? []);
  const lockerByStudent = new Map(lockers?.map(l => [l.student_id, l]) ?? []);

  const listToday = todayISO();
  const rows = (students ?? []).map((s, i) => {
    const mem = memByStudent.get(s.id);
    const locker = lockerByStudent.get(s.id);
    // Derived live rather than read from s.status — see computeStudentStatus().
    const liveStatus = computeStudentStatus(mem, locker, listToday);
    return {
      sNo: s.s_no ?? i + 1,
      id: s.id,
      name: s.name,
      branches: s.branches,
      cabin: mem?.cabin_no ?? "-",
      // Start of the current (latest-renewed) membership and the real last paid day —
      // unlike dueDate, endDate reflects every month paid (same date the status uses).
      startDate: mem?.start_date ?? "-",
      endDate: mem?.end_date ?? "-",
      dueDate: mem?.due_date ?? "-",
      month: mem?.month ?? "-",
      hours: mem?.hours_per_day ?? "-",
      timings: mem?.timings ?? "-",
      locker: locker?.locker_no ?? "-",
      lockerDue: locker?.locker_due_date ?? "-",
      course: s.course ?? "-",
      contact: s.phone,
      status: liveStatus,
      isOverdue: mem ? mem.due_date < listToday && mem.fee_due > 0 : false,
      lockerOverdue: locker ? locker.locker_due_date && locker.locker_due_date < listToday : false,
      totalVisits: s.total_visits,
      totalHours: s.total_hours_studied,
    };
  });

  return rows;
}

// The Students page's own rules, moved here unchanged so a page of 50 comes back filtered
// and sorted exactly as the whole list used to be in the browser.
const STUDENT_COLUMNS: { key: string; isDate?: boolean }[] = [
  { key: "sNo" }, { key: "name" }, { key: "cabin" }, { key: "startDate", isDate: true }, { key: "endDate", isDate: true },
  { key: "month" }, { key: "hours" }, { key: "locker" }, { key: "lockerDue", isDate: true }, { key: "course" }, { key: "contact" },
];
// Same as the website's formatDate: "DD-MM-YY".
function formatDateDMY(value: string) {
  if (!value) return "—";
  const d = value.length <= 10 ? new Date(value + "T12:00:00") : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return pad(d.getDate()) + "-" + pad(d.getMonth() + 1) + "-" + String(d.getFullYear()).slice(-2);
}
// The text a cell renders; column filters match it, and the ISO value, as on the page.
// deno-lint-ignore no-explicit-any
function studentCellText(row: any, col: { key: string; isDate?: boolean } | undefined) {
  const raw = row[col?.key ?? ""];
  if (raw == null || raw === "-") return "";
  if (col?.isDate) return formatDateDMY(raw) + " " + raw;
  return String(raw);
}
// deno-lint-ignore no-explicit-any
function filterSortStudents(students: any[], p: any) {
  const search = String(p.search ?? ""), statusFilter = p.statusFilter ?? "active", courseFilter = p.courseFilter ?? "";
  const filters: Record<string, string> = p.filters ?? {};
  const sortKey = p.sortKey ?? "sNo", sortDir = p.sortDir ?? "asc";
  const courses = [...new Set(students.map((x) => x.course).filter((c) => c && c !== "-"))].sort();
  let rows = [...students];
  if (search.trim()) {
    const q = search.trim().toLowerCase();
    rows = rows.filter((r) => r.name.toLowerCase().includes(q) || r.contact.includes(q) || r.cabin.toLowerCase().includes(q));
  }
  rows = rows.filter((r) => r.status === statusFilter);
  if (courseFilter) rows = rows.filter((r) => r.course === courseFilter);
  Object.entries(filters).forEach(([key, rawVal]) => {
    const val = String(rawVal ?? "").trim().toLowerCase();
    if (!val) return;
    const col = STUDENT_COLUMNS.find((c) => c.key === key);
    rows = rows.filter((r) => studentCellText(r, col).toLowerCase().includes(val));
  });
  rows.sort((a, b) => {
    const av = a[sortKey];
    const bv = b[sortKey];
    // Placeholder "-" cells always sink to the bottom regardless of direction.
    const aBlank = av == null || av === "-" || av === "";
    const bBlank = bv == null || bv === "-" || bv === "";
    if (aBlank || bBlank) return aBlank && bBlank ? 0 : aBlank ? 1 : -1;
    let cmp;
    if (typeof av === "number" && typeof bv === "number") {
      cmp = av - bv;
    } else {
      // Numeric strings (S.No, locker no, hours) compare as numbers; dates on their ISO value.
      const an = Number(av);
      const bn = Number(bv);
      cmp = !Number.isNaN(an) && !Number.isNaN(bn) && String(av).trim() !== "" && String(bv).trim() !== ""
        ? an - bn
        : String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: "base" });
    }
    return sortDir === "asc" ? cmp : -cmp;
  });
  return { rows, courses, branchCounts: undefined as [string, number][] | undefined };
}
// Combined Hall: search, status ("" = everyone but inactive), grouped by branch name,
// optionally one branch. branchCounts lists every branch with its count before that choice.
// deno-lint-ignore no-explicit-any
function filterCombinedStudents(students: any[], p: any) {
  const search = String(p.search ?? ""), statusFilter = p.statusFilter ?? "", branchName = p.branchName ?? null;
  const q = search.trim().toLowerCase();
  const searched = q
    ? students.filter((x) => x.name.toLowerCase().includes(q) || x.contact.includes(q) || String(x.cabin).toLowerCase().includes(q))
    : students;
  const filtered = statusFilter ? searched.filter((x) => x.status === statusFilter) : searched.filter((x) => x.status !== "inactive");
  // deno-lint-ignore no-explicit-any
  const groups = new Map<string, any[]>();
  for (const row of filtered) {
    const key = row.branches?.name ?? "Unknown Branch";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  const visible = branchName ? sorted.filter(([name]) => name === branchName) : sorted;
  return { rows: visible.flatMap(([, rows]) => rows), courses: [] as string[], branchCounts: sorted.map(([name, rows]) => [name, rows.length] as [string, number]) };
}

// ─── Idempotency (migration 053) ───
// A write that carries an Idempotency-Key header runs once per staff member and key:
// a second arrival with the same key (a double click, a request retried by the router or
// the browser) gets the first one's stored answer instead of running again. While the
// first is still running, the second waits for it (up to IDEMPOTENCY_WAIT_MS). The same
// key with a different request is refused. If the action crashed (500, or an error that
// escaped it), the key is released so a retry can run it again. Reads never use keys.
// Without the table (053 not applied yet) every write simply runs, as before.
const IDEMPOTENCY_WAIT_MS = 25_000;
function isWriteAction(action: string) {
  return !/^(get_|list_|lookup_|search_|poll_|export_)/.test(action) && action !== "whoami" && action !== "batch";
}
async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function withIdempotency(
  req: Request, db: ReturnType<typeof adminClient>, staff: StaffRow, action: string,
  // deno-lint-ignore no-explicit-any
  payload: any, run: () => Promise<Response>,
): Promise<Response> {
  const key = req.headers.get("idempotency-key")?.trim();
  if (!key || !isWriteAction(action)) return run();
  if (key.length < 8 || key.length > 100) return err("Invalid idempotency key");
  const requestHash = await sha256Hex(`${action}\n${JSON.stringify(payload)}`);
  const row = () => db.from("idempotency_keys").select("request_hash, status, response_status, response_body")
    .eq("staff_id", staff.id).eq("key", key).maybeSingle();
  const release = () => db.from("idempotency_keys").delete().eq("staff_id", staff.id).eq("key", key);
  const deadline = Date.now() + IDEMPOTENCY_WAIT_MS;
  for (;;) {
    const claim = await db.from("idempotency_keys").insert({ staff_id: staff.id, key, action, request_hash: requestHash }).select("key");
    if (!claim.error) break; // this request owns the key: run it below
    if (claim.error.code !== "23505") {
      console.error("idempotency unavailable, running without:", claim.error.message);
      return run();
    }
    const { data: seen } = await row();
    if (!seen) continue; // released by a crashed attempt a moment ago: claim it again
    if (seen.request_hash !== requestHash) return err("This request key was already used for a different request", 422);
    if (seen.status === "done") {
      return new Response(seen.response_body ?? "null", {
        status: seen.response_status ?? 200,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Idempotency-Replayed": "true" },
      });
    }
    if (Date.now() > deadline) return err("This request is still being processed. Wait a moment and refresh.", 409);
    await new Promise((r) => setTimeout(r, 250));
  }
  let res: Response;
  try {
    res = await run();
  } catch (e) {
    await release();
    throw e;
  }
  if (res.status >= 500) {
    await release();
    return res;
  }
  const { error: saveErr } = await db.from("idempotency_keys")
    .update({ status: "done", response_status: res.status, response_body: await res.clone().text(), finished_at: new Date().toISOString() })
    .eq("staff_id", staff.id).eq("key", key);
  if (saveErr) console.error("Failed to store an idempotent answer:", saveErr.message);
  return res;
}

// No hardcoded fallback: a guessable default secret would let anyone forge staff JWTs
// (full account takeover). If the real secret isn't configured, fall back to a random
// value generated fresh per cold start — this fails safe (existing sessions/tokens just
// stop validating) instead of failing open with a publicly-known signing key.
const JWT_SECRET = Deno.env.get("STAFF_JWT_SECRET") ?? Deno.env.get("JWT_SECRET") ?? (() => {
  console.error("STAFF_JWT_SECRET is not set — using an ephemeral per-instance secret. Set STAFF_JWT_SECRET in Supabase project secrets.");
  return crypto.randomUUID() + crypto.randomUUID();
})();

async function signToken(payload: Record<string, unknown>) {
  const secret = new TextEncoder().encode(JWT_SECRET);
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("7d")
    .sign(secret);
}

async function verifyToken(token: string) {
  const secret = new TextEncoder().encode(JWT_SECRET);
  const { payload } = await jwtVerify(token, secret);
  return payload as unknown as { sub: string; role: string; username: string };
}

function adminClient() {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
}

type StaffRow = { id: string; username: string; role: string; display_name: string | null; branch_id: string | null; is_active: boolean; homeBranchId: string | null; isOverrideToday: boolean };

async function authStaff(req: Request): Promise<StaffRow | null> {
  const auth = req.headers.get("Authorization");
  if (!auth?.startsWith("Bearer ")) return null;
  try {
    const payload = await verifyToken(auth.slice(7));
    const db = adminClient();
    // Tolerate override_branch_id/override_date not existing yet (migration 029 not applied
    // to this environment) — fall back to a plain lookup instead of failing every request.
    // The staff row and today's attendance row are read at the same time (this runs on
    // every request); the attendance row only matters for non-owners, as before.
    let data: { id: string; username: string; role: string; display_name: string | null; branch_id: string | null; is_active: boolean; override_branch_id?: string | null; override_date?: string | null } | null = null;
    const [withOverride, { data: att }] = await Promise.all([
      db.from("staff")
        .select("id, username, role, display_name, branch_id, is_active, override_branch_id, override_date")
        .eq("id", payload.sub).single(),
      db.from("staff_attendance").select("last_logout_at")
        .eq("staff_id", payload.sub).eq("attendance_date", todayISO()).maybeSingle(),
    ]);
    if (withOverride.error) {
      const plain = await db.from("staff").select("id, username, role, display_name, branch_id, is_active").eq("id", payload.sub).single();
      data = plain.data;
    } else {
      data = withOverride.data;
    }
    if (!data?.is_active) return null;
    // Cuts off an already-open tab/device too, not just fresh logins — once "End Session"
    // has been recorded for today, every subsequent request from this staff member (any
    // token) is treated as unauthorized until tomorrow's attendance row resets it.
    if (data.role !== "owner" && att?.last_logout_at) return null;
    // A same-day branch override (covering an absent colleague) swaps in as the effective
    // branch_id for every requireBranch() check downstream — the staff member's actual
    // `branch_id` column (their permanent home branch) is untouched in the DB.
    const isOverrideToday = !!data.override_branch_id && data.override_date === todayISO();
    return {
      id: data.id, username: data.username, role: data.role, display_name: data.display_name,
      is_active: data.is_active,
      branch_id: isOverrideToday ? data.override_branch_id! : data.branch_id,
      homeBranchId: data.branch_id, isOverrideToday,
    };
  } catch { return null; }
}

function isOwner(staff: StaffRow) { return staff.role === "owner"; }

// Outranks owner: can do everything owner can (every isOwnerOrAdmin(staff) gate below treats
// the two as equivalent), plus edit/delete rows owner cannot touch at all (see the
// *_admin_edit actions). Deliberately excluded from every owner-facing staff listing/count —
// list_staff, get_staff_grid, list_branch_staff, list_staff_attendance all add their own
// .neq("role", "admin") filter so this account never appears as a row owner can see or manage,
// independent of the access gate below (which controls what admin itself can call, not what
// owner can see).
function isAdmin(staff: StaffRow) { return staff.role === "admin"; }

// Wherever the code checks isOwner() to gate an owner-only action, admin should pass too —
// admin outranks owner, not sits beside it. Every `isOwner(staff)` call site that gates a
// capability (30+ of them) was switched to this function so admin inherits all of them at
// once; isOwner itself stays untouched for the couple of spots that need to mean literally
// "the owner role", not "owner-or-admin".
function isOwnerOrAdmin(staff: StaffRow) { return isOwner(staff) || isAdmin(staff); }

function requireBranch(staff: StaffRow, branchId: string) {
  if (isOwnerOrAdmin(staff)) return true;
  return staff.branch_id === branchId;
}

async function getOwnerStaffIds(db: ReturnType<typeof adminClient>): Promise<string[]> {
  const { data } = await db.from("staff").select("id").eq("role", "owner");
  return (data ?? []).map(r => r.id);
}

// admin is invisible to owner everywhere a staff list/grid/picker is built — the Staff tab,
// the branch grid, attendance, task-assignment pickers, all of it. Every query that lists
// staff for owner or staff-member consumption chains a plain .neq("role", "admin") — inline,
// not through a shared wrapper, because the Supabase query builder's generics don't survive
// being passed through an intermediate function without losing every later-chained method's
// return type. Never applied to the admin's own login/session lookup in authStaff, which has
// to find the row to authenticate it in the first place.

// The edge function runs on UTC infrastructure with no "local" timezone, but the app is
// used in India — so "today" must be computed in IST (UTC+5:30), not the server's UTC
// date. Without this shift, the calendar day would flip 5.5 hours early (at UTC midnight,
// i.e. 5:30 AM IST) instead of at actual IST midnight, throwing off attendance, "due
// today" checks, daily reports, and the End Session day-lockout.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function todayISO() { return new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10); }
// Same IST shift as todayISO(), but for an arbitrary timestamp (e.g. a stored paused_at)
// instead of "now" — needed to compare calendar dates rather than raw elapsed hours.
function toISTDateStr(isoTimestamp: string) { return new Date(new Date(isoTimestamp).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10); }

// Start/end instants of an IST calendar date, for filtering UTC-stored timestamptz columns
// (created_at, redeemed_at, …) by an IST day. Returned as a plain "…Z" UTC instant (the IST
// boundary converted to its true UTC moment — e.g. IST midnight is the prior day 18:30 UTC),
// deliberately with no fractional seconds and no "+" offset so the value is byte-for-byte the
// same shape PostgREST already accepted here — safe to embed in .gte()/.lte() and inside an
// .or() filter string alike. Previously these ranges used a literal "…T00:00:00Z", which is
// actually 05:30 IST, so any row between IST midnight and 05:30 was counted on the wrong day.
function istInstant(dateStr: string, istClock: string) {
  return new Date(`${dateStr}T${istClock}+05:30`).toISOString().replace(/\.\d{3}Z$/, "Z");
}
function istDayStart(dateStr: string) { return istInstant(dateStr, "00:00:00"); }
// Inclusive end of the IST day at Postgres's full microsecond precision. A bare "…:59Z"
// left out anything stamped inside the day's final second (23:59:59.4 IST, say) from every
// <= range — dropped from that day's revenue and reports without a trace. No "+" is added,
// so the value stays safe inside .or() filter strings; JS Date parsing truncates it to .999.
function istDayEnd(dateStr: string) { return istInstant(dateStr, "23:59:59").replace(/Z$/, ".999999Z"); }

// Pure UTC calendar arithmetic — "dateStr + T12:00:00" (no timezone designator) is parsed
// as *local* time by the JS Date constructor, and if the runtime's local timezone doesn't
// happen to be UTC, that silently shifts the result by a day. Using Date.UTC directly and
// getUTCDate/etc. sidesteps that ambiguity entirely, so a start date always advances by
// exactly N months (clamped to the last day of the target month on overflow, e.g. Jan 31 +
// 1 month -> Feb 28/29, not a roll into March).
function addMonths(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCMonth(date.getUTCMonth() + months);
  if (date.getUTCDate() !== d) date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}

// Hopes branch lockers aren't numbered 1..capacity — the physical units are labeled
// 1-10, then 25-46, then 63-75 (45 lockers total), so the assignable numbers must
// follow those gaps instead of a plain sequential range.
const HOPES_LOCKER_RANGES: [number, number][] = [[1, 10], [25, 46], [63, 75]];

function lockerNumberSequence(branchName: string | undefined | null, capacity: number): string[] {
  if (branchName === "Hopes") {
    const numbers: string[] = [];
    for (const [start, end] of HOPES_LOCKER_RANGES) {
      for (let i = start; i <= end; i++) numbers.push(String(i));
    }
    return numbers.slice(0, capacity);
  }
  const numbers: string[] = [];
  for (let i = 1; i <= capacity; i++) numbers.push(String(i));
  return numbers;
}

// New registrations may be paid today for a plan that starts later, up to this many days.
const MAX_FUTURE_START_DAYS = 60;

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function daysBetween(fromDateStr: string, toDateStr: string): number {
  return Math.floor((new Date(toDateStr + "T12:00:00").getTime() - new Date(fromDateStr + "T12:00:00").getTime()) / 86_400_000);
}

// The membership's committed length in days, used to derive a fair per-day rate for
// prorated refunds (Delete Membership) and overstay charges (Quit/Delete Membership).
// Primarily start_date→end_date, but floored at months_paid * 30 — Manage Plan lets staff
// hand-edit end_date to any date independent of start_date/monthly_fee/months_paid (e.g.
// shortening a plan), and without this floor a heavily-shortened end_date collapses
// totalDays down to as little as 1, which turns "grossFee ÷ totalDays" into "grossFee ÷ 1"
// and inflates a single overstay/unused day into the value of the entire remaining plan.
function membershipTotalDays(mem: { start_date: string; end_date: string; months_paid: number }): number {
  const dateBased = Math.round(
    (new Date(mem.end_date + "T00:00:00Z").getTime() - new Date(mem.start_date + "T00:00:00Z").getTime()) / 86_400_000,
  );
  return Math.max(1, dateBased, Number(mem.months_paid) * 30);
}

// How many days past end_date a membership is still allowed to check in / renew as a
// continuation rather than being treated as a fresh restart. Shared by the check-in gate
// (blocks check-in once past grace) and renew_membership's startDate calc (below) — both
// must agree on the same window, or a renewal inside grace could compute a start date the
// check-in gate would then treat as still-expired.
const MEMBERSHIP_GRACE_DAYS = 10;

// RSP R2 — which kind of renewal this is, decided only from the current plan's last day:
// "early" up to and including the end date, "grace" within MEMBERSHIP_GRACE_DAYS after it
// (the student can still check in then), "late" after that. Staff never pick the type.
// RSP R5: between an early renewal and its start date the membership hasn't begun yet, so the
// refund / plan / closing maths for it don't apply. Those actions are blocked with a pointer to
// Cancel Early Renewal (which restores the previous membership) instead of new special cases.
function notStartedYetMessage(mem: { start_date: string }, what: string): string | null {
  if (mem.start_date <= todayISO()) return null;
  return `This membership was renewed early and only starts on ${mem.start_date}. Cancel the early renewal first, then ${what}.`;
}

function renewalKind(endDate: string, today: string): "early" | "grace" | "late" {
  if (today <= endDate) return "early";
  return daysBetween(endDate, today) <= MEMBERSHIP_GRACE_DAYS ? "grace" : "late";
}

// Fallback only — used if the app_settings row is ever missing (e.g. a fresh DB before the
// seed insert ran). The row from migration 048 is the actual source of truth once it exists.
const DEFAULT_WELCOME_TEMPLATE = `Hi {name}, welcome to Perfect Study Space.

Please fill in this form to complete your registration:
https://docs.google.com/forms/d/e/1FAIpQLSeolzoVIDAsOq35SZ0MbsJb1qBrBcInBG4VER6As5yc8A0oEA/viewform?usp=header

For any questions, please contact the front desk.`;

// A membership's end date is billing-cycle style: one day short of the same day N months
// out, so the period ends the day before it would "restart" on and grace begins on that
// restart day — e.g. start Aug 20, 1 month ends Sep 19, grace begins Sep 20 (not Sep 20
// itself as the end date). Starting on the 1st is the case that makes this legible — 1
// month from the 1st ends the last day of that same month, not the 1st of the next one.
//
// Starting on the 29th/30th/31st needs special care: addMonths() clamps to the target
// month's last day when that day-of-month doesn't exist there (e.g. Jan 31 + 1 month ->
// Feb 28). That clamped value is already the correct end date — subtracting one more day
// would double-truncate the period by a day it shouldn't lose. Only subtract when
// addMonths preserved the exact day-of-month (i.e. no clamping happened).
function endDateForMonths(startDate: string, months: number): string {
  const startDay = Number(startDate.split("-")[2]);
  const target = addMonths(startDate, months);
  const targetDay = Number(target.split("-")[2]);
  return targetDay === startDay ? addDays(target, -1) : target;
}

// A recurring task's "anchor" is its due_date (or, failing that, the day it was created).
// daily tasks are due every day from the anchor onward; weekly/monthly repeat on the
// anchor's weekday / day-of-month.
function isTaskDueOn(task: { repeat_interval: string; due_date: string | null; created_at: string; status?: string }, dateStr: string): boolean {
  const anchor = task.due_date ?? toISTDateStr(task.created_at);
  if (task.repeat_interval === "none") return anchor === dateStr && task.status !== "done";
  if (anchor > dateStr) return false;
  if (task.repeat_interval === "daily") return true;
  const anchorDate = new Date(anchor + "T12:00:00");
  const target = new Date(dateStr + "T12:00:00");
  if (task.repeat_interval === "weekly") return anchorDate.getDay() === target.getDay();
  if (task.repeat_interval === "monthly") return anchorDate.getDate() === target.getDate();
  return false;
}

function multiMonthDiscount(months: number): number {
  if (months >= 6) return 15;
  if (months >= 3) return 10;
  if (months >= 2) return 5;
  return 0;
}

const OVERTIME_GRACE_MINUTES = 15;

// Overtime is billed in whole-hour blocks after the grace period, flat-rate — not prorated
// per minute against whatever the person's own hourly rate happens to be. Any overshoot past
// grace immediately bills a full hour block; going further into a second block bills another
// full hour, and so on. A walk-in whose *original* booking was exactly 3 hours gets a
// discounted first overtime hour (hour 4, ₹5 instead of ₹10) as a one-off special case — every
// other hour, for anyone (walk-in or member), is a flat ₹10. Once total hours used for this
// visit (booked/allotted hours + overtime hours) reaches 10, the total cost for the visit is
// capped at a flat ₹100 rather than continuing to add up — computed once, at checkout, per
// visit (never re-aggregated across separate days/sessions).
function computeOvertimeCharge(overtimeMinutes: number, bookedHours: number, baseFee: number, isWalkinThreeHour: boolean) {
  const overtimeHours = Math.ceil(Math.max(0, overtimeMinutes - OVERTIME_GRACE_MINUTES) / 60);
  let addOn = 0;
  for (let h = 1; h <= overtimeHours; h++) {
    addOn += isWalkinThreeHour && h === 1 ? 5 : 10;
  }
  const totalHours = bookedHours + overtimeHours;
  const totalCost = totalHours >= 10 ? 100 : baseFee + addOn;
  const overtimeCharge = Math.max(totalCost - baseFee, 0);
  return { overtimeHours, overtimeCharge, totalCost };
}

function dateRange(period: string, dateFrom?: string, dateTo?: string) {
  const today = todayISO(); // IST calendar date
  if (period === "today") return { from: today, to: today };
  if (period === "week") {
    // The last 7 IST days including today (today-6 … today), derived from the IST date
    // itself (not the server's UTC clock) so the window doesn't shift by a day near IST
    // midnight. This was today-7 … today — 8 days — under a "Last 7 days" label.
    return { from: addDays(today, -6), to: today };
  }
  if (period === "month") {
    // First of the current IST month.
    return { from: `${today.slice(0, 7)}-01`, to: today };
  }
  return { from: dateFrom ?? today, to: dateTo ?? today };
}

// Date range for a Revenue/transactions request: explicit dates always win. The Revenue page
// used to send its applied custom dates with no period, and `dateRange(period ?? "today", …)`
// then returned today and ignored them — every custom range silently showed today's figures.
function requestedRange(period: string | undefined, dateFrom?: string, dateTo?: string) {
  if (dateFrom != null || dateTo != null) return dateRange("custom", dateFrom, dateTo);
  return dateRange(period ?? "today");
}

function isISODate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
}

// PostgREST caps every response at the project's max-rows setting (1000 on Supabase by
// default) and truncates silently — no error, just fewer rows. A report that sums rows over
// an open-ended range (a month of transactions across every branch passes 1000 easily)
// would under-report with nothing to show anything was missing, so those queries page
// through with .range() until a page comes back empty. Pages advance by however many rows
// actually arrived, so this stays correct even if max-rows is set below pageSize. The query
// must carry a deterministic .order() (ties broken by id) or pages can overlap or skip rows.
// deno-lint-ignore no-explicit-any
async function fetchAllRows<T = Record<string, any>>(buildQuery: () => any, pageSize = 1000): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await buildQuery().range(rows.length, rows.length + pageSize - 1);
    if (error) throw new Error(dbMessage(error));
    if (!data?.length) return rows;
    rows.push(...data);
  }
}

// fetchAllRows in the { data, error } shape of a plain query, for lists that grow with the
// data (students, memberships, sessions, transactions…): a call site swaps `await q` for
// `await allRows(() => q)` and keeps its own handling (most read `data ?? []`). An
// `.order("id")` is appended as the last sort key so pages never overlap or skip rows; any
// order the query already has stays first, so the list comes back in the same order.
type RowsResult<T> = { data: T[] | null; error: { message: string } | null };
// deno-lint-ignore no-explicit-any
async function allRows<T = any>(buildQuery: () => any): Promise<RowsResult<T>> {
  try {
    return { data: await fetchAllRows<T>(() => buildQuery().order("id")), error: null };
  } catch (e) {
    return { data: null, error: { message: e instanceof Error ? e.message : String(e) } };
  }
}

// .in() over a list that grows with the data (every student id on an all-branches page,
// every open booking…). Each id lands in the request URL — about 39 bytes per UUID once
// encoded — and the gateway refuses a URL over 8 KB ("URI too long", 414), so the ids go in
// chunks of IN_CHUNK (150 ids ≈ 6 KB), each chunk paged like allRows. Chunks run in
// parallel and their rows are concatenated, so use this where rows are grouped or summed
// per id, not where the overall row order matters.
const IN_CHUNK = 150;
// deno-lint-ignore no-explicit-any
async function allRowsIn<T = any>(ids: readonly string[], buildQuery: (chunk: string[]) => any): Promise<RowsResult<T>> {
  const unique = [...new Set(ids)];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK) chunks.push(unique.slice(i, i + IN_CHUNK));
  const results = await Promise.all(chunks.map((chunk) => allRows<T>(() => buildQuery(chunk))));
  const failed = results.find((r) => r.error);
  if (failed) return { data: null, error: failed.error };
  return { data: results.flatMap((r) => r.data ?? []), error: null };
}

// Splits a [from, to] range into day-sized or week-sized buckets for trend charts — a
// "week" period buckets by day, a "month" period buckets by week (otherwise a month view
// would be a cramped 30-bar chart), and "custom" picks whichever keeps the bar count sane.
function buildDateBuckets(from: string, to: string, granularity: "day" | "week") {
  const buckets: { label: string; start: string; end: string }[] = [];
  if (granularity === "day") {
    let d = from;
    while (d <= to) {
      buckets.push({ label: d, start: d, end: d });
      d = addDays(d, 1);
    }
  } else {
    let start = from;
    while (start <= to) {
      const end = addDays(start, 6) > to ? to : addDays(start, 6);
      buckets.push({ label: `${start} – ${end}`, start, end });
      start = addDays(end, 1);
    }
  }
  return buckets;
}

async function getWalkinFee(db: ReturnType<typeof adminClient>, hours: number): Promise<number> {
  const data = (await feeConfigRows(db)).filter((r) => r.config_type === "walkin").sort((a, b) => a.max_hours - b.max_hours);
  if (!data?.length) {
    if (hours <= 3) return 35;
    if (hours <= 6) return 60;
    if (hours <= 8) return 80;
    return 100;
  }
  for (const tier of data) {
    if (hours <= tier.max_hours) return Number(tier.fee);
  }
  return Number(data[data.length - 1].fee);
}

async function getMembershipPackage(db: ReturnType<typeof adminClient>, hoursPerDay: number, category: string) {
  // maybeSingle() semantics kept: exactly one matching row, otherwise the defaults.
  const matches = (await feeConfigRows(db)).filter((r) => r.config_type === "membership" && r.cabin_type === String(category) && Number(r.hours_per_day) === Number(hoursPerDay));
  const data = matches.length === 1 ? matches[0] : null;
  if (data) return Number(data.fee);
  const defaults: Record<string, Record<number, number>> = {
    temporary: { 2: 500, 3: 650, 4: 800, 5: 1000, 6: 1250, 8: 1500 },
    permanent: { 12: 2100, 13: 2200, 14: 2300, 15: 2400, 24: 2500 },
  };
  return defaults[category]?.[hoursPerDay] ?? 0;
}

// A student can bank up multiple pending cashbacks (one per month, granted independently)
// and redeem them all together against a single renewal/closure — this sums every pending
// cashback's value, capped to `base` (scaled down proportionally if the sum exceeds it),
// and returns per-row contributions so callers can stamp each cashback row as consumed.
async function settlePendingCashbacks(db: ReturnType<typeof adminClient>, studentId: string, base: number) {
  const { data: pending } = await db.from("cashbacks").select("*").eq("student_id", studentId).eq("status", "pending");
  const raw = (pending ?? []).map((c: { id: string; cashback_type: string; cashback_value: number }) => ({
    id: c.id,
    amount: c.cashback_type === "percent" ? base * (Number(c.cashback_value) / 100) : Number(c.cashback_value),
  }));
  const totalRaw = raw.reduce((s, c) => s + c.amount, 0);
  const cashbackAmount = Math.min(totalRaw, base);
  const scale = totalRaw > 0 ? cashbackAmount / totalRaw : 0;
  const contribs = raw.map(c => ({ id: c.id, amount: Math.round(c.amount * scale * 100) / 100 }));
  return { cashbackAmount, contribs };
}

async function upsertStudent(db: ReturnType<typeof adminClient>, name: string, phone: string, branchId: string, extra: Record<string, unknown> = {}): Promise<{ id: string; isNew: boolean }> {
  const { data: existing } = await db.from("students").select("id").eq("phone", phone).maybeSingle();
  if (existing) {
    await db.from("students").update({ name, branch_id: branchId, ...extra, updated_at: new Date().toISOString() }).eq("id", existing.id);
    return { id: existing.id, isNew: false };
  }
  const { count } = await db.from("students").select("*", { count: "exact", head: true });
  const { data: s, error } = await db.from("students").insert({
    name, phone, branch_id: branchId, s_no: (count ?? 0) + 1, status: "pending", ...extra,
  }).select("id").single();
  if (error) {
    // Unique-violation on `phone` means a concurrent request just created this student — attach to it instead of failing.
    if (error.code === "23505") {
      const { data: raced } = await db.from("students").select("id").eq("phone", phone).single();
      if (raced) {
        await db.from("students").update({ name, branch_id: branchId, ...extra, updated_at: new Date().toISOString() }).eq("id", raced.id);
        return { id: raced.id, isNew: false };
      }
    }
    throw new Error(dbMessage(error));
  }
  return { id: s!.id, isNew: true };
}


// The single source of truth for what a student's status *is*, given their current
// membership and locker. Deliberately pure and date-driven: the stored students.status
// column only changes when some event calls refreshStudentStatus(), so a membership that
// merely lapses overnight (nobody pays, renews or checks in) would otherwise keep reading
// "Active" forever — which is exactly how 42 lapsed students came to look settled. Anything
// displaying a status derives it through here against today's date rather than trusting
// the stored value, so it can never go stale again.
function computeStudentStatus(
  mem: { fee_due: number; end_date: string } | null | undefined,
  locker: { locker_due_date: string | null; fee_due?: number | null } | null | undefined,
  today: string,
) {
  // Locker money counts the same with or without a membership: rent past its due date, or
  // an unpaid (Pay Later) rent/deposit balance, means the student still owes the branch.
  const lockerOwes = !!locker && (
    (!!locker.locker_due_date && locker.locker_due_date < today) || Number(locker.fee_due ?? 0) > 0
  );
  // No membership: a walk-in (or ex-member) still holding a locker is a current customer,
  // not "inactive" — otherwise they vanish from the default Students list with the locker
  // (and its deposit) forgotten. Only no membership AND no locker is truly inactive.
  if (!mem) return locker ? (lockerOwes ? "pending" : "active") : "inactive";
  // Pending = owes money, or the paid period has run out and needs renewing. Deliberately
  // not due_date: it's set one month after the start however many months were paid, so a
  // student who paid 3 months upfront read as Pending from month 2 with nothing owed.
  if (Number(mem.fee_due) > 0 || mem.end_date < today) return "pending";
  // An otherwise-active membership still reads as Pending while locker money is owed — a
  // student shouldn't look fully settled while they owe locker rent.
  if (lockerOwes) return "pending";
  return "active";
}

async function refreshStudentStatus(db: ReturnType<typeof adminClient>, studentId: string) {
  const today = todayISO();
  const { data: mem } = await db.from("memberships").select("*")
    .eq("student_id", studentId).eq("is_active", true).order("end_date", { ascending: false }).limit(1).maybeSingle();
  const { data: locker } = await db.from("lockers").select("locker_due_date, fee_due")
    .eq("student_id", studentId).eq("is_active", true).maybeSingle();
  const status = computeStudentStatus(mem, locker, today);
  await db.from("students").update({ status, updated_at: new Date().toISOString() }).eq("id", studentId);
}

// A "split" payment isn't a real payment_mode value (the DB enum is only cash/upi/other),
// it's a UI convenience meaning "part cash, part UPI" — so it becomes two real transaction
// rows here (one per mode actually used), while the parent record (membership/locker/etc,
// whose own payment_mode column is the same restricted enum) just stores "other" for it.
function storedPaymentMode(paymentMode?: string | null): string {
  return paymentMode === "split" ? "other" : (paymentMode ?? "cash");
}

// Every write to the revenue ledger (transactions = money in, payouts = money handed back)
// goes through these two. supabase-js reports a failed insert in its return value rather
// than throwing, and the call sites used to ignore it — so a rejected row (a category or
// payment mode the enum doesn't have, a dropped connection) vanished from Revenue with no
// trace while the rest of the action reported success. Failing loudly lets staff see the
// payment wasn't saved instead of the books silently coming up short.
async function recordTransaction(db: ReturnType<typeof adminClient>, row: Record<string, unknown>) {
  const { error } = await db.from("transactions").insert(row);
  if (error) {
    console.error("transactions insert failed:", error.message, JSON.stringify(row));
    throw new Error(`The ₹${row.amount} ${row.category} payment could not be saved to the ledger. Note it down and add it from the student's Payment History.`);
  }
}

// RSP W2 — append-only log of money forgiven (overstay waived, overtime omitted/restored): who,
// how much and why. These two waivers used to leave no record at all.
async function recordWaiver(db: ReturnType<typeof adminClient>, row: Record<string, unknown>) {
  const { error } = await db.from("waivers").insert(row);
  if (error) {
    console.error("waivers insert failed:", error.message, JSON.stringify(row));
    throw new Error(`The waiver could not be logged. Please try again.`);
  }
}

// ─── SSP: self sign-up helpers ───
// Longest period the study-report WhatsApp message may cover (a line per day must fit in a wa.me link).
const STUDY_REPORT_MAX_DAYS = 60;
const SIGNUP_CLAIM_MINUTES = 15;
// Spam ceiling: a branch never legitimately has this many students waiting at the desk at once.
const SIGNUP_PENDING_LIMIT = 50;

// Public forms (migration 057): accepted submissions per sender address in 24 hours. Every
// student on a branch's Wi-Fi shares one address, so the sign-up number leaves room for a
// busy day; past it the page tells them to speak to the desk, who can register them there.
// When the address is not known (no proxy header) there is no cap, as with the login lockout.
const PUBLIC_FORM_DAILY_LIMIT = { enquiry: 5, signup: 20 } as const;
type PublicForm = keyof typeof PUBLIC_FORM_DAILY_LIMIT;
const dayAgo = () => new Date(Date.now() - 24 * 3600_000).toISOString();

// Takes one of the address's slots for today. The row is written first and counted after, so
// many requests sent at the same moment cannot all pass a count taken before any of them was
// written: the last one written always sees all the others. Over the limit, its own row is
// removed again and false comes back. A table error (057 not applied yet, or a blip) lets the
// form work rather than turn people away.
async function takePublicFormSlot(db: ReturnType<typeof adminClient>, form: PublicForm, ip: string | null): Promise<boolean> {
  if (!ip) return true;
  await db.from("public_form_submissions").delete().lt("submitted_at", dayAgo());
  const { data: slot, error } = await db.from("public_form_submissions").insert({ form, ip }).select("id").single();
  if (error || !slot) { console.error("public form limit unavailable:", error?.message); return true; }
  const { count, error: countErr } = await db.from("public_form_submissions")
    .select("*", { count: "exact", head: true }).eq("form", form).eq("ip", ip).gte("submitted_at", dayAgo());
  if (countErr) { console.error("public form limit unavailable:", countErr.message); return true; }
  if ((count ?? 0) <= PUBLIC_FORM_DAILY_LIMIT[form]) return true;
  await db.from("public_form_submissions").delete().eq("id", slot.id);
  return false;
}
const SIGNUP_REFERRALS = ["google_search", "instagram", "word_of_mouth", "flex", "ai_platform"];
// 32 symbols, so a random byte maps onto them without bias; no i/l/o/u to misread.
const CODE_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

function randomCode(length: number, alphabet: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}
const newSignupLinkCode = () => randomCode(12, CODE_ALPHABET);
const newSignupRef = () => randomCode(4, "0123456789ABCDEF");
const isSignupLinkCode = (v: unknown): v is string => typeof v === "string" && /^[0-9a-z]{12}$/.test(v);
const signupClaimCutoff = () => new Date(Date.now() - SIGNUP_CLAIM_MINUTES * 60_000).toISOString();

// A sign-up not handled by the end of the IST day it was sent on is deleted (SSP decision 2).
// Run lazily wherever sign-ups are read or written instead of on a schedule.
async function purgeExpiredSignups(db: ReturnType<typeof adminClient>) {
  await db.from("signup_requests").delete().lt("created_at", istDayStart(todayISO()));
}

// Same checks as New Registration, so staff never have to fix what the student typed.
function validateSignupFields(p: Record<string, unknown>):
  { error: string } | { name: string; phone: string; emergencyContact: string; course: string | null; referralSource: string } {
  const name = String(p.name ?? "").trim().replace(/\s+/g, " ");
  const phone = String(p.phone ?? "").trim();
  const emergencyContact = String(p.emergencyContact ?? "").trim();
  const course = String(p.course ?? "").trim().replace(/\s+/g, " ");
  const referralSource = String(p.referralSource ?? "");
  if (!name) return { error: "Please enter your full name" };
  if (name.length > 80) return { error: "Name is too long (80 characters max)" };
  if (name.split(" ").length < 2) return { error: "Please enter your full name (first and last name)" };
  if (!/^\d{10}$/.test(phone)) return { error: "Phone must be a 10 digit number" };
  if (!/^\d{10}$/.test(emergencyContact)) return { error: "Emergency contact must be a 10 digit phone number" };
  if (phone === emergencyContact) return { error: "Emergency contact must be a different number from your own" };
  if (course.length > 80) return { error: "Course is too long (80 characters max)" };
  if (!SIGNUP_REFERRALS.includes(referralSource)) return { error: "Please tell us how you heard about us" };
  return { name, phone, emergencyContact, course: course || null, referralSource };
}

// Takes the "being handled" lock on a pending sign-up for this staff member. Each step is a
// single conditional UPDATE, so when two people press Approve together exactly one wins: free
// → mine, already mine → refreshed, someone else's but older than 15 minutes → taken over.
async function claimSignup(db: ReturnType<typeof adminClient>, id: string, staffId: string) {
  const now = new Date().toISOString();
  const attempts = [
    (q: any) => q.is("claimed_by_staff_id", null),
    (q: any) => q.eq("claimed_by_staff_id", staffId),
    (q: any) => q.lt("claimed_at", signupClaimCutoff()),
  ];
  for (const narrow of attempts) {
    const { data } = await narrow(db.from("signup_requests").update({ claimed_by_staff_id: staffId, claimed_at: now }).eq("id", id)).select("*");
    if (data?.length) return data[0];
  }
  return null;
}

// Why a claim/deny failed, in words for the staff member.
async function signupBusyMessage(db: ReturnType<typeof adminClient>, id: string): Promise<string> {
  const { data } = await db.from("signup_requests").select("id, staff:claimed_by_staff_id(display_name, username)").eq("id", id).maybeSingle();
  if (!data) return "This sign-up was already handled by someone else (or has expired).";
  const who = (data.staff as unknown as { display_name?: string; username?: string } | null);
  return `This sign-up is being handled by ${who?.display_name || who?.username || "another staff member"}.`;
}

// ─── ID proof (Aadhaar) photos, migration 056 ───
// Front and back, images only, at most 1 MB each. The browser shrinks the photo before it is
// sent; the api trusts nothing it is told and checks the bytes themselves. Seeing a photo:
// the staff member approving a waiting sign-up, and the owner/admin for a student. Replacing
// a student's photo: owner/admin only (the old one is kept). Every view is logged.
const ID_PROOF_MAX_BYTES = 1024 * 1024;
type IdImage = { mime: string; bytes: Uint8Array };
type IdSide = "front" | "back";
type IdOwner = { studentId: string } | { signupId: string };

function sniffImageType(b: Uint8Array): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b[i] === v)) return "image/png";
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

// A photo as sent by the page: a data URL (or bare base64). null when the field is empty.
function parseIdImage(v: unknown, side: IdSide): IdImage | { error: string } | null {
  if (v == null || v === "") return null;
  const unreadable = { error: `The ${side} photo of the Aadhaar card could not be read. Choose the photo again.` };
  if (typeof v !== "string") return unreadable;
  const m = /^data:[^,]*;base64,/.exec(v);
  const b64 = (m ? v.slice(m[0].length) : v).replace(/\s/g, "");
  const tooBig = { error: `The ${side} photo is larger than 1 MB. Take the photo again or choose a smaller one.` };
  // Refuse before decoding anything: base64 is 4 characters per 3 bytes.
  if (b64.length > Math.ceil(ID_PROOF_MAX_BYTES / 3) * 4) return tooBig;
  let bin: string;
  try { bin = atob(b64); } catch { return unreadable; }
  if (!bin.length) return unreadable;
  if (bin.length > ID_PROOF_MAX_BYTES) return tooBig;
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const mime = sniffImageType(bytes);
  if (!mime) return { error: `The ${side} photo must be an image (JPEG, PNG or WebP).` };
  return { mime, bytes };
}

// Both sides from a request (fields idFront and idBack); either may be missing.
function parseIdImages(p: Record<string, unknown>): { front: IdImage | null; back: IdImage | null } | { error: string } {
  const front = parseIdImage(p.idFront, "front");
  if (front && "error" in front) return front;
  const back = parseIdImage(p.idBack, "back");
  if (back && "error" in back) return back;
  return { front, back };
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
// bytea goes to and from PostgREST as "\x" followed by hex.
function toByteaHex(b: Uint8Array): string {
  const out = new Array<string>(b.length);
  for (let i = 0; i < b.length; i++) out[i] = HEX[b[i]];
  return "\\x" + out.join("");
}
function byteaHexToBase64(hex: string): string {
  const h = hex.startsWith("\\x") ? hex.slice(2) : hex;
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < h.length; i += CHUNK * 2) {
    const part = h.slice(i, i + CHUNK * 2);
    const codes = new Array<number>(part.length / 2);
    for (let j = 0; j < codes.length; j++) codes[j] = parseInt(part.substr(j * 2, 2), 16);
    bin += String.fromCharCode(...codes);
  }
  return btoa(bin);
}

async function saveIdImages(db: ReturnType<typeof adminClient>, owner: IdOwner, staffId: string | null, front: IdImage | null, back: IdImage | null) {
  const { error } = await db.rpc("id_proof_save", {
    p_student_id: "studentId" in owner ? owner.studentId : null,
    p_signup_id: "signupId" in owner ? owner.signupId : null,
    p_staff_id: staffId,
    p_front_mime: front?.mime ?? null, p_front: front ? toByteaHex(front.bytes) : null,
    p_back_mime: back?.mime ?? null, p_back: back ? toByteaHex(back.bytes) : null,
  });
  if (error) {
    console.error("id_proof_save failed:", error.message);
    throw new Error("The Aadhaar photos could not be saved. Please try again.");
  }
}

// Admin switch (app_settings 'id_proof_required_at_desk', one for all branches): whether staff
// must add Aadhaar photos at a desk registration. The join link always requires them. Read
// fresh each time (one row by key), not from the 60 s worker cache, so an admin turning it
// back on applies at once. A missing row or a failed read counts as ON: required.
const ID_PROOF_SETTING_KEY = "id_proof_required_at_desk";
async function idProofSetting(db: ReturnType<typeof adminClient>) {
  const { data, error } = await db.from("app_settings")
    .select("value, updated_at, staff:updated_by_staff_id(display_name, username)")
    .eq("key", ID_PROOF_SETTING_KEY).maybeSingle();
  if (error || !data) return { required: true, updatedAt: null as string | null, updatedBy: null as string | null };
  const s = data.staff as { display_name?: string; username?: string } | null;
  return {
    required: data.value !== "off",
    updatedAt: data.updated_at as string | null,
    updatedBy: s ? (s.display_name || s.username || null) : null,
  };
}

// Which sides are on file right now (the image bytes are not read).
async function idProofSides(db: ReturnType<typeof adminClient>, owner: IdOwner) {
  // paging-ok: at most 2 rows, one current photo per side (unique index, migration 056)
  const base = db.from("id_proofs").select("side, size_bytes, created_at, uploaded_by_staff_id, staff:uploaded_by_staff_id(display_name, username)");
  const { data, error } = "studentId" in owner
    ? await base.eq("student_id", owner.studentId).is("replaced_at", null)
    : await base.eq("signup_request_id", owner.signupId);
  if (error) throw new Error(dbMessage(error));
  type Row = { side: IdSide; size_bytes: number; created_at: string; uploaded_by_staff_id: string | null; staff: { display_name: string | null; username: string } | null };
  const rows = (data ?? []) as unknown as Row[];
  const pick = (side: IdSide) => {
    const r = rows.find((x) => x.side === side);
    return r ? {
      uploadedAt: r.created_at, sizeBytes: r.size_bytes,
      uploadedBy: r.uploaded_by_staff_id ? (r.staff?.display_name || r.staff?.username || "staff") : "the student (sign-up link)",
    } : null;
  };
  return { front: pick("front"), back: pick("back") };
}

// The current photos as data URLs, for the viewer.
async function idProofImages(db: ReturnType<typeof adminClient>, owner: IdOwner) {
  // paging-ok: at most 2 rows, one current photo per side (unique index, migration 056)
  const base = db.from("id_proofs").select("side, mime_type, image");
  const { data, error } = "studentId" in owner
    ? await base.eq("student_id", owner.studentId).is("replaced_at", null)
    : await base.eq("signup_request_id", owner.signupId);
  if (error) throw new Error(dbMessage(error));
  const rows = (data ?? []) as { side: IdSide; mime_type: string; image: string }[];
  const url = (side: IdSide) => {
    const r = rows.find((x) => x.side === side);
    return r ? `data:${r.mime_type};base64,${byteaHexToBase64(r.image)}` : null;
  };
  return { front: url("front"), back: url("back") };
}

async function logIdProofView(db: ReturnType<typeof adminClient>, staff: StaffRow, owner: IdOwner, context: "approval" | "profile") {
  const { error } = await db.from("id_proof_views").insert({
    student_id: "studentId" in owner ? owner.studentId : null,
    signup_request_id: "signupId" in owner ? owner.signupId : null,
    viewed_by_staff_id: staff.id, viewer_name: staff.display_name || staff.username, viewer_role: staff.role, context,
  });
  // No log, no photo: a view that cannot be recorded is refused.
  if (error) {
    console.error("id_proof_views insert failed:", error.message);
    throw new Error("The ID photo could not be opened right now. Please try again.");
  }
}

async function recordPayout(db: ReturnType<typeof adminClient>, row: Record<string, unknown>) {
  const { error } = await db.from("payouts").insert(row);
  if (error) {
    console.error("payouts insert failed:", error.message, JSON.stringify(row));
    throw new Error(`The ₹${row.amount} refund (${row.payout_type}) could not be saved to the ledger. Note it down and report it.`);
  }
}

// Income side of a membership close/delete settlement. Everything the student owed is
// settled at that moment — the positive net (if any) in cash/UPI, and the rest by netting it
// against the credits owed back to them (deposit, Food Pass balance, cashback, unused-days
// refund) — while each of those credits is logged in full as its own payout. Recording only
// the net as income took the credits off Net Revenue twice (once inside the net, then again
// as payouts) and, when the net favoured the student, dropped the dues they settled from
// revenue altogether. The netted part goes in as payment mode "other", since no cash or UPI
// moved for it, so the payment-channel split still matches what reached the drawer.
// Each owed line is recorded under its own category (membership / locker / food / overtime)
// so the Revenue breakdown shows, say, overtime as overtime; the cash collected is applied
// to the lines in that order and whatever it doesn't cover was settled by the netting.
type SettlementOwed = {
  netAmount: number; membershipDue: number; overstayCharge: number; overstayDays: number;
  lockerDue: number; foodPassOwed: number; unpaidFoodTotal: number; overtimeDue: number;
};
function settlementIncomeRows(s: SettlementOwed, paymentMode: string | undefined, label: string) {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const lines = [
    { category: "membership", amount: s.membershipDue + s.overstayCharge, what: [
      s.membershipDue > 0 && `membership due ₹${r2(s.membershipDue)}`,
      s.overstayCharge > 0 && `₹${r2(s.overstayCharge)} for ${s.overstayDays} day(s) used after expiry`,
    ] },
    { category: "locker", amount: s.lockerDue, what: [`locker rent ₹${r2(s.lockerDue)}`] },
    { category: "food", amount: s.foodPassOwed + s.unpaidFoodTotal, what: [
      s.unpaidFoodTotal > 0 && `unpaid food bills ₹${r2(s.unpaidFoodTotal)}`,
      s.foodPassOwed > 0 && `Food Pass deficit ₹${r2(s.foodPassOwed)}`,
    ] },
    { category: "overtime", amount: s.overtimeDue, what: [`overtime ₹${r2(s.overtimeDue)}`] },
  ];
  let cashLeft = r2(Math.max(s.netAmount, 0));
  const rows: { category: string; amount: number; payment_mode: string; notes: string }[] = [];
  for (const line of lines) {
    const amount = r2(line.amount);
    if (!(amount > 0)) continue;
    const what = line.what.filter(Boolean).join(", ");
    const paid = r2(Math.min(cashLeft, amount));
    const offset = r2(amount - paid);
    cashLeft = r2(cashLeft - paid);
    if (paid > 0) {
      rows.push({ category: line.category, amount: paid, payment_mode: paymentMode ?? "cash", notes: `Final settlement at ${label} (${what})` });
    }
    if (offset > 0) {
      rows.push({ category: line.category, amount: offset, payment_mode: "other", notes: `Settled against refunds owed to the student at ${label}, no cash paid (${what})` });
    }
  }
  return rows;
}

async function recordSettlementIncome(
  db: ReturnType<typeof adminClient>,
  base: { student_id: string; branch_id: string; membership_id: string; created_by_staff_id: string },
  s: SettlementOwed, paymentMode: string | undefined, label: string,
) {
  for (const row of settlementIncomeRows(s, paymentMode, label)) {
    await recordTransaction(db, { ...base, ...row });
  }
}

// RSP O1–O3 — overstay after a plan ends, for Quit and for Delete-after-expiry. Counted from the
// day after end_date up to the student's LAST MEMBER CHECK-IN after it (walk-in visits were paid
// for separately and don't count); ₹0 if they never came back. Check-in is refused once the
// MEMBERSHIP_GRACE_DAYS grace is over, so this naturally stops at 10 days — capped here as well.
// It used to charge every day since expiry, even weeks after the student could no longer get in.
// Rate is the plan's normal daily rate, monthly fee ÷ 30.
async function computeOverstay(db: ReturnType<typeof adminClient>, mem: { student_id: string; end_date: string; monthly_fee: number }) {
  const dailyRate = Number(mem.monthly_fee) / 30;
  const none = { overstayDays: 0, overstayCharge: 0, lastVisitDate: null as string | null, overstayDailyRate: Math.round(dailyRate * 100) / 100 };
  if (mem.end_date >= todayISO()) return none;
  const { data, error } = await db.from("bookings").select("start_time")
    .eq("student_id", mem.student_id).neq("booking_type", "walkin").neq("status", "cancelled")
    .gte("start_time", istDayStart(addDays(mem.end_date, 1)))
    .order("start_time", { ascending: false }).limit(1);
  if (error) throw new Error(dbMessage(error));
  const lastVisitDate = data?.[0] ? toISTDateStr(data[0].start_time) : null;
  if (!lastVisitDate) return none;
  const overstayDays = Math.min(Math.max(daysBetween(mem.end_date, lastVisitDate), 0), MEMBERSHIP_GRACE_DAYS);
  return { ...none, overstayDays, overstayCharge: Math.round(dailyRate * overstayDays), lastVisitDate };
}

// RSP D1–D3 — refund for the unused days of a deleted membership, at the rate the student actually
// paid for the plan: plan price AFTER the multi-month discount ÷ plan days (the owner's choice;
// it used to use the undiscounted price, refunding more per day than the student had paid).
// plan_amount/plan_days are stored since migration 050; older rows fall back to the best estimate.
// Unused days count from today, or from the start date if the period hasn't begun yet. Holds push
// end_date out without adding paid days, so days-to-end are exactly the unused paid days.
function unusedDaysRefund(
  mem: { start_date: string; end_date: string; months_paid: number; monthly_fee: number; discount_percent?: number | null; plan_amount?: number | null; plan_days?: number | null; total_paid: number; fee_due?: number | null },
  today: string, waive: boolean,
) {
  const planAmount = mem.plan_amount != null
    ? Number(mem.plan_amount)
    : Number(mem.monthly_fee) * Number(mem.months_paid) * (1 - Number(mem.discount_percent ?? 0) / 100);
  const planDays = mem.plan_days != null && Number(mem.plan_days) > 0 ? Number(mem.plan_days) : membershipTotalDays(mem);
  const refDate = mem.start_date > today ? addDays(mem.start_date, -1) : today;
  const remainingDays = Math.max(0, Math.round(
    (new Date(mem.end_date + "T00:00:00Z").getTime() - new Date(refDate + "T00:00:00Z").getTime()) / 86_400_000,
  ));
  const refundDailyRate = planAmount / planDays;
  const raw = waive ? 0 : refundDailyRate * remainingDays;
  const proratedRefund = Math.round(Math.max(0, Math.min(raw, Number(mem.total_paid) + Number(mem.fee_due ?? 0))));
  return { proratedRefund, remainingDays, totalDays: planDays, planAmount: Math.round(planAmount * 100) / 100, refundDailyRate: Math.round(refundDailyRate * 100) / 100 };
}

// Food bills a student ran up without paying (no Food Pass, or more than the pass held).
// Checkout lets a member carry these for up to 3 days, so a membership can end with some
// still open — closing/deleting it now collects them in the final settlement instead of
// the food simply never being paid for.
async function unpaidFoodBillsFor(db: ReturnType<typeof adminClient>, studentId: string) {
  const { data, error } = await db.from("food_bills").select("id, total").eq("student_id", studentId).eq("paid", false);
  if (error) throw new Error(dbMessage(error));
  const bills = (data ?? []) as { id: string; total: number }[];
  return { bills, total: Math.round(bills.reduce((sum, b) => sum + Number(b.total), 0) * 100) / 100 };
}

// Migration 054: the five money actions (record_payment, record_locker_payment,
// topup_food_pass, create_food_bill, apply_loyalty_discount) as ONE database transaction
// each, with the changed row locked, so a failure half way leaves nothing behind and two
// requests at the same moment cannot both work from the old balance. Returns null when the
// database does not have 054 yet (PostgREST PGRST202): the caller then runs its old steps.
// A rule broken (SQLSTATE P0001) comes back as the same 400 message staff saw before.
async function moneyTx(
  db: ReturnType<typeof adminClient>, fn: string, params: Record<string, unknown>,
): Promise<{ data?: Record<string, unknown>; fail?: Response } | null> {
  const { data, error } = await db.rpc(fn, params);
  if (!error) return { data: data as Record<string, unknown> };
  if (error.code === "PGRST202") {
    console.error(`${fn} unavailable (migration 054 missing), using the step-by-step path`);
    return null;
  }
  if (error.code === "P0001") return { fail: dbErr(error) };
  console.error(`${fn} failed:`, error.message);
  return { fail: dbErr(error, 500) };
}

async function insertPaymentTransactions(
  db: ReturnType<typeof adminClient>,
  base: Record<string, unknown>,
  paymentMode: string | undefined, amount: number,
  cashAmount?: number | string, upiAmount?: number | string,
) {
  // Nothing collected (Pay Later, a zero advance) — no ₹0 rows in the ledger.
  if (!(Number(amount) > 0)) return;
  if (paymentMode === "split") {
    const cash = Math.round((Number(cashAmount) || 0) * 100) / 100;
    const upi = Math.round((Number(upiAmount) || 0) * 100) / 100;
    if (Math.round((cash + upi) * 100) !== Math.round(Number(amount) * 100)) {
      throw new Error("Cash + UPI amounts must add up to the total");
    }
    if (cash > 0) await recordTransaction(db, { ...base, amount: cash, payment_mode: "cash" });
    if (upi > 0) await recordTransaction(db, { ...base, amount: upi, payment_mode: "upi" });
  } else {
    await recordTransaction(db, { ...base, amount, payment_mode: paymentMode ?? "cash" });
  }
}

// Any flow that ends, pauses, or relocates a membership must not run while the student is
// physically still checked in: the booking would be left status='active' forever with its
// membership gone (orphaning the row, and keeping a desk tied up), and any overtime/food
// owed for that session would never be billed because checkout never happens. Callers gate
// on this and tell staff to check the student out first.
async function hasOpenSession(db: ReturnType<typeof adminClient>, studentId: string) {
  const { data } = await db.from("bookings").select("id")
    .eq("student_id", studentId).eq("status", "active").limit(1);
  return !!data?.length;
}

// One student can't be in two sessions at once. add_attendance / update_attendance write
// sessions straight into history with staff-typed times, skipping the one-active-session
// guard live check-in has — so re-saving a session that was already recorded silently made
// a duplicate: double the visits and hours studied, and a second unbilled overtime row that
// gets charged at the next renewal. An active session is open-ended (it runs until checkout,
// however long ago it started), so it's fetched separately from the time-windowed query.
async function findOverlappingSession(
  db: ReturnType<typeof adminClient>, studentId: string, startIso: string, endIso: string, excludeBookingId?: string,
) {
  const startMs = new Date(startIso).getTime();
  // A closed session never runs past a day, so only ones that started in the 24h before this
  // one can reach into it — keeps this off the student's whole history.
  const windowStart = new Date(startMs - 86_400_000).toISOString();
  const [{ data: closed }, { data: open }] = await Promise.all([
    db.from("bookings").select("id, status, start_time, end_time")
      .eq("student_id", studentId).eq("status", "completed")
      .gte("start_time", windowStart).lt("start_time", endIso),
    db.from("bookings").select("id, status, start_time, end_time")
      .eq("student_id", studentId).eq("status", "active").lt("start_time", endIso),
  ]);
  return [...(open ?? []), ...(closed ?? [])].find(b =>
    b.id !== excludeBookingId && (b.status === "active" || new Date(b.end_time).getTime() > startMs),
  ) ?? null;
}

// "25-09-26, 09:00–15:00" in IST (or just "25-09-26, 09:00" without an end) — how the rest
// of the app shows a session to staff.
function formatISTSession(startIso: string, endIso?: string) {
  const d = toISTDateStr(startIso);
  const hhmm = (iso: string) => new Date(new Date(iso).getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);
  return `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(2, 4)}, ${hhmm(startIso)}${endIso ? `–${hhmm(endIso)}` : ""}`;
}

// Claims a desk for a student, atomically. Picking a free desk and then reserving it are two
// separate statements, so two registrations landing in the same moment could both read the
// same desk as free and both "claim" it — the second silently overwriting the first and
// leaving two students on one cabin. Constraining the UPDATE to rows still status='free' and
// checking what came back means exactly one caller can win; the loser is told to retry.
// Returns true if this call actually claimed the desk.
async function claimDesk(db: ReturnType<typeof adminClient>, deskId: string, studentId: string) {
  const { data } = await db.from("desks")
    .update({ status: "reserved", seat_type: "fixed", assigned_student_id: studentId })
    .eq("id", deskId).eq("status", "free")
    .select("id");
  return !!data?.length;
}

async function createAlert(db: ReturnType<typeof adminClient>, studentId: string, branchId: string, type: string, dueDate: string, message: string) {
  const { data: existing } = await db.from("alerts").select("id")
    .eq("student_id", studentId).eq("alert_type", type).eq("status", "pending").maybeSingle();
  if (existing) {
    await db.from("alerts").update({ due_date: dueDate, message }).eq("id", existing.id);
  } else {
    await db.from("alerts").insert({ student_id: studentId, branch_id: branchId, alert_type: type, due_date: dueDate, message });
  }
}

serveWithCors(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const body = await req.json();
    const { action, ...payload } = body;
    const db = adminClient();

    // ─── PUBLIC ───
    if (action === "login") {
      // Stray leading/trailing whitespace (a common typo/autocomplete artifact) shouldn't
      // ever be the reason a valid login fails.
      const username = String(payload.username ?? "").trim();
      const password = String(payload.password ?? "").trim();
      if (!username || !password) return err("Username and password required");
      // Lockout (migration 053): 5 failures within 15 minutes, for this username or from
      // this IP, lock both for 15 minutes. Checked at the same time as the password, so it
      // adds no wait; a locked login is refused whatever the password was. If the lockout
      // function is missing (053 not applied yet) logins work as before.
      const ip = clientIp(req);
      const userKey = username.toLowerCase();
      const [lock, { data, error }] = await Promise.all([
        db.rpc("login_locked_until", { p_username: userKey, p_ip: ip }),
        db.rpc("verify_staff_login", { p_username: username, p_password: password }),
      ]);
      if (lock.error) console.error("login lockout check unavailable:", lock.error.message);
      if (lock.data) {
        const mins = Math.max(1, Math.ceil((Date.parse(lock.data) - Date.now()) / 60_000));
        return err(`Too many failed sign-in attempts. Please wait ${mins} minute${mins === 1 ? "" : "s"} and try again.`, 429);
      }
      if (error || !data?.length) {
        const { error: failErr } = await db.from("login_failures").insert({ username: userKey, ip: ip ?? "unknown" });
        if (failErr && !lock.error) console.error("Failed to record a failed login:", failErr.message);
        return err("Invalid login credentials", 401);
      }
      const row = data[0];

      // Independent of each other, so run together: the end-of-day check, attendance
      // marking (an upsert that never changes an existing row, so marking before the
      // check passes leaves the same state as before), the branch override, and clearing
      // this username's failed attempts.
      const [{ data: att }, , { data: overrideRow }] = await Promise.all([
        row.role !== "owner"
          ? db.from("staff_attendance").select("last_logout_at")
            .eq("staff_id", row.id).eq("attendance_date", todayISO()).maybeSingle()
          : Promise.resolve({ data: null }),
        // Auto-mark attendance on first login of the day (no-op if already marked) — owner is exempt
        markAttendanceIfNeeded(db, row.id, row.role, row.branch_id),
        db.from("staff").select("override_branch_id, override_date").eq("id", row.id).single(),
        lock.error ? Promise.resolve(null) : db.from("login_failures").delete().eq("username", userKey),
      ]);

      // Once a staff member has ended their session for the day, they're locked out of
      // logging back in until tomorrow — mirrors clocking out at a physical front desk.
      // Owner is exempt (End Session isn't offered to them in the first place).
      if (att?.last_logout_at) {
        return err("You ended your session for today. You can log in again tomorrow.", 403);
      }

      const token = await signToken({ sub: row.id, role: row.role, username: row.username });

      // Keep every account's last successful login (shown on the Staff page: admins see
      // everyone's, the owner sees the staff members'). The login response is unchanged, and
      // login never fails because this optional timestamp could not be written.
      {
        const { error: loginStampError } = await db.from("staff")
          .update({ last_login_at: new Date().toISOString() })
          .eq("id", row.id);
        if (loginStampError) console.error("Failed to record login time:", loginStampError.message);
      }

      // If the owner reassigned this staff member to a different branch for today (covering
      // an absence), log them into that branch instead of their permanent home branch.
      let effectiveBranchId = row.branch_id;
      let effectiveBranchName = row.branch_name;
      let isOverrideToday = false;
      if (overrideRow?.override_branch_id && overrideRow.override_date === todayISO()) {
        const overrideBranch = (await getAllBranches(db)).find((b) => b.id === overrideRow.override_branch_id) ?? null;
        if (overrideBranch) {
          effectiveBranchId = overrideBranch.id;
          effectiveBranchName = overrideBranch.name;
          isOverrideToday = true;
        }
      }

      return json({
        token,
        staff: {
          id: row.id, username: row.username, role: row.role,
          displayName: row.display_name, branchId: effectiveBranchId, branchName: effectiveBranchName,
          homeBranchId: row.branch_id, isOverrideToday,
        },
      });
    }

    // Public (unauthenticated) endpoint for the marketing website's enquiry form. Guarded by a
    // shared secret only as a soft deterrent against casual bot/scraper spam — not real
    // security, since this is a static site and the secret is visible in its JS source. The
    // actual security boundary is unchanged: RLS on `enquiries` has zero policies, so the only
    // way in is this service-role adminClient() path, exactly like every other action.
    if (action === "public_create_enquiry") {
      const expectedKey = Deno.env.get("PUBLIC_SITE_KEY");
      if (!expectedKey || payload.siteKey !== expectedKey) return err("Unauthorized", 401);

      const name = String(payload.name ?? "").trim();
      const phone = String(payload.phone ?? "").trim();
      const branchLabel = String(payload.branch ?? "").trim();
      const packageInterest = String(payload.packageInterest ?? "").trim();
      const message = String(payload.message ?? "").trim();

      if (!name) return err("Name is required");
      if (!phone) return err("Phone is required");
      // Limits so one request can't stuff the enquiry list or the staff popup with pages of text.
      if (name.length > 80) return err("Name is too long (80 characters max)");
      const phoneDigits = phone.replace(/\D/g, "").length;
      if (phone.length > 20 || phoneDigits < 10 || phoneDigits > 13) return err("Please enter a valid phone number");
      if (branchLabel.length > 80 || packageInterest.length > 80) return err("Invalid branch or package");
      if (message.length > 2000) return err("Message is too long (2000 characters max)");

      // Website copy says "100ft Road"; the DB's seeded name is "100 Feet Road". Translate here
      // so the website never has to change its copy, and branches are looked up by name at
      // request time (never a hardcoded UUID) so this stays correct if the DB is reseeded.
      const BRANCH_ALIASES: Record<string, string> = { "100ft Road": "100 Feet Road" };
      const resolvedBranchName = BRANCH_ALIASES[branchLabel] ?? branchLabel;

      const { data: branch, error: branchError } = await db.from("branches")
        .select("id").eq("name", resolvedBranchName).maybeSingle();
      if (branchError || !branch) return err("Invalid branch");

      // The same phone already enquired at this branch today (a double click, or a bot
      // repeating itself): answer as if it worked, but don't add a second row or popup.
      // paging-ok: limit(1), only asks whether one exists
      const { data: repeat } = await db.from("enquiries").select("id")
        .eq("branch_id", branch.id).eq("phone", phone).eq("source", "website_form").gte("created_at", dayAgo()).limit(1);
      if (repeat?.length) return json({ ok: true });
      if (!(await takePublicFormSlot(db, "enquiry", clientIp(req)))) {
        return err("Too many enquiries have been sent from this connection today. Please call us instead.", 429);
      }

      // No dedicated "package interest" column downstream — fold it into the free-text message,
      // prefixed so staff see it at a glance without losing whatever the visitor typed.
      let combinedMessage = packageInterest ? `Package interest: ${packageInterest}` : "";
      if (message) combinedMessage += (combinedMessage ? "\n\n" : "") + message;

      const { error: insertError } = await db.from("enquiries").insert({
        branch_id: branch.id,
        name,
        phone,
        source: "website_form",
        message: combinedMessage || null,
        created_by_staff_id: null,
      });
      if (insertError) return dbErr(insertError, 500);

      // Surface it to that branch's staff the same way as any other system-generated
      // notice — tagged so useMessageAlerts gives it its own icon/title instead of an
      // indistinguishable chat bubble, exactly like the [cross_branch] check-in notice
      // above. sender_staff_id is null: no staff member triggered this, the public
      // website form did, and the column allows null for that reason.
      await db.from("messages").insert({
        branch_id: branch.id, sender_staff_id: null, recipient_type: "staff",
        content: `[new_enquiry] ${name} (${phone}) enquired via the website${packageInterest ? ` (${packageInterest})` : ""}.`,
      });

      return json({ ok: true });
    }

    // ─── SSP: public self sign-up page (/join/<code>) ───
    // Unauthenticated, so these two can only *submit*: nothing here reads back any stored
    // student data, and the answer is the same whether or not the phone is already a member
    // (that is shown to staff instead), so the page can't be used to look people up.
    if (action === "public_signup_info" || action === "public_signup_submit") {
      const code = payload.code;
      const { data: signupBranch } = isSignupLinkCode(code)
        ? await db.from("branches").select("id, name").eq("signup_code", code).eq("is_active", true).maybeSingle()
        : { data: null };
      if (!signupBranch) return err("This sign-up link is no longer valid. Please ask the desk for the current link.", 404);
      if (action === "public_signup_info") return json({ branchName: signupBranch.name });

      // Hidden "website" field: people never see it, form-filling bots do. Pretend it worked.
      if (String(payload.website ?? "").trim()) return json({ ok: true, ref: newSignupRef() });
      const v = validateSignupFields(payload);
      if ("error" in v) return err(v.error);
      const ids = parseIdImages(payload);
      if ("error" in ids) return err(ids.error);
      if (!ids.front || !ids.back) return err("Please add photos of the front and back of your Aadhaar card");
      // Taken before the slow part (saving the photos), so the slot counts from this moment.
      if (!(await takePublicFormSlot(db, "signup", clientIp(req)))) {
        return err("Too many sign-ups have been sent from this connection today. Please speak to the desk.", 429);
      }

      await purgeExpiredSignups(db);
      const fields = {
        name: v.name, phone: v.phone, emergency_contact: v.emergencyContact,
        course: v.course, referral_source: v.referralSource,
      };
      const busy = "The desk is already processing your details. Please speak to them.";
      const updateExisting = async (): Promise<Response | null> => {
        const { data: existing } = await db.from("signup_requests").select("id, ref_code, claimed_by_staff_id, claimed_at")
          .eq("branch_id", signupBranch.id).eq("phone", v.phone).maybeSingle();
        if (!existing) return null;
        // A resubmission corrects the waiting entry (same Ref) — unless staff are on it.
        const cutoff = signupClaimCutoff();
        if (existing.claimed_by_staff_id && existing.claimed_at && Date.parse(existing.claimed_at) >= Date.parse(cutoff)) return err(busy, 409);
        const { data: updated } = await db.from("signup_requests")
          .update({ ...fields, claimed_by_staff_id: null, claimed_at: null })
          .eq("id", existing.id)
          .or(`claimed_by_staff_id.is.null,claimed_at.lt.${cutoff}`)
          .select("id");
        if (!updated?.length) return err(busy, 409);
        try {
          await saveIdImages(db, { signupId: existing.id }, null, ids.front, ids.back);
        } catch (e) {
          return err(e instanceof Error ? e.message : "Your photos could not be saved. Please try again.", 500);
        }
        return json({ ok: true, ref: existing.ref_code, updated: true });
      };
      const resubmitted = await updateExisting();
      if (resubmitted) return resubmitted;

      const { count: pendingCount } = await db.from("signup_requests")
        .select("*", { count: "exact", head: true }).eq("branch_id", signupBranch.id);
      if ((pendingCount ?? 0) >= SIGNUP_PENDING_LIMIT) {
        return err("We can't take more sign-ups right now. Please speak to the desk.", 429);
      }

      for (let attempt = 0; attempt < 5; attempt++) {
        const ref = newSignupRef();
        const { data: inserted, error: insErr } = await db.from("signup_requests").insert({ branch_id: signupBranch.id, ref_code: ref, ...fields }).select("id");
        if (!insErr) {
          // The photos are part of the sign-up: if they can't be stored, the sign-up is taken
          // back out (its photo rows go with it) and the student is asked to send it again.
          const signupId = inserted?.[0]?.id as string;
          try {
            await saveIdImages(db, { signupId }, null, ids.front, ids.back);
          } catch (e) {
            await db.from("signup_requests").delete().eq("id", signupId);
            return err(e instanceof Error ? e.message : "Your photos could not be saved. Please try again.", 500);
          }
          // Popup for that branch's staff and the owner, through the same tagged-message path
          // as website enquiries. Only the last 4 digits of the phone go into chat.
          await db.from("messages").insert({
            branch_id: signupBranch.id, sender_staff_id: null, recipient_type: "staff",
            content: `[new_signup] ${v.name} (…${v.phone.slice(-4)}) · Ref #${ref}`,
          });
          return json({ ok: true, ref });
        }
        if (insErr.code !== "23505") {
          console.error("signup_requests insert failed:", insErr.message);
          return err("Your details could not be saved. Please try again or speak to the desk.", 500);
        }
        // Unique clash: the same phone sent twice at the same moment (update that one), or the
        // random Ref collided with another waiting sign-up (try a new Ref).
        const raced = await updateExisting();
        if (raced) return raced;
      }
      return err("Your details could not be saved. Please try again or speak to the desk.", 500);
    }

    const staff = await authStaff(req);
    if (!staff) return err("Unauthorized", 401);
    await markAttendanceIfNeeded(db, staff.id, staff.role, staff.homeBranchId);

    // Every staff action goes through withIdempotency: a write that carries an
    // Idempotency-Key header runs once, however often it arrives (migration 053).
    return await withIdempotency(req, db, staff, action, payload, () => handleStaffAction(db, staff, action, payload)
      // A write may change what the Students list shows: drop this worker's cached rows.
      .finally(() => { if (isWriteAction(action)) forgetStudentRows(); }));
  } catch (e) {
    return err(e instanceof Error ? e.message : "Server error", 500);
  }
});

// Every action that needs a signed-in staff member. Moved here unchanged from inside
// Deno.serve so withIdempotency can wrap it; errors it throws still become the 500 above.
// deno-lint-ignore no-explicit-any
async function handleStaffAction(db: ReturnType<typeof adminClient>, staff: StaffRow, action: string, payload: any): Promise<Response> {
    // Lets the frontend re-sync a staff member's own profile (display name, branch
    // reassignment, etc.) without needing to log out and back in — polled periodically
    // so an owner's edit shows up in that staff member's already-open session promptly.
    // Also doubles as a lightweight "am I still allowed in" check: since it goes through
    // the same authStaff() gate above, a deactivated account or an ended-for-today
    // session gets a 401 here just like any other action.
    if (action === "whoami") {
      const { data: branch } = staff.branch_id
        ? await db.from("branches").select("name").eq("id", staff.branch_id).single()
        : { data: null };
      return json({
        staff: {
          id: staff.id, username: staff.username, role: staff.role,
          displayName: staff.display_name, branchId: staff.branch_id, branchName: branch?.name ?? null,
          homeBranchId: staff.homeBranchId, isOverrideToday: staff.isOverrideToday,
        },
      });
    }

    // ─── Fewer calls per page (2b-D) ───
    // batch: up to 10 READ actions in one request, run side by side through this same
    // handler, so each answer is exactly what its own call would return. Writes are refused
    // (they must keep their own request and idempotency key); batches do not nest.
    if (action === "batch") {
      const calls = Array.isArray(payload.calls) ? payload.calls : [];
      if (!calls.length || calls.length > 10) return err("A batch takes 1 to 10 calls");
      for (const c of calls) {
        if (typeof c?.action !== "string" || c.action === "batch" || isWriteAction(c.action)) return err(`Not allowed in a batch: ${c?.action}`);
      }
      const results = await Promise.all(calls.map(async ({ action: a, ...p }: { action: string }) => {
        try {
          const r = await handleStaffAction(db, staff, a, p);
          return { status: r.status, body: await r.json() };
        } catch (e) {
          return { status: 500, body: { error: e instanceof Error ? e.message : "Server error" } };
        }
      }));
      return json({ results });
    }

    // The session-end alerts (every open tab, every minute) only need when each open session
    // ends; list_today_bookings also loads food bills, memberships, passes and lockers.
    if (action === "poll_session_alerts") {
      const { branchId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data, error: pErr } = await allRows(() => db.from("bookings")
        .select("id, start_time, end_time, hours, is_paused, students(name)")
        .eq("branch_id", branchId).eq("status", "active"));
      if (pErr) return dbErr(pErr);
      return json({ bookings: data ?? [] });
    }

    // The new-task bell (every open tab, every minute) only needs the tasks assigned to this
    // staff member, as list_tasks would show them; list_tasks returns every task with joins.
    if (action === "poll_my_tasks") {
      if (!isOwnerOrAdmin(staff) && !staff.branch_id) return err("Branch access denied", 403);
      const { data, error: tErr } = await allRows(() => {
        const q = db.from("tasks").select("id, title, assigned_by_staff_id, assigned_to_staff_id").eq("assigned_to_staff_id", staff.id);
        return isOwnerOrAdmin(staff) ? q : q.eq("branch_id", staff.branch_id!);
      });
      if (tErr) return dbErr(tErr);
      return json({ tasks: data ?? [] });
    }

    // ─── BRANCHES ───
    if (action === "list_branches") {
      const rows = (await activeBranches(db)).filter((b) => isOwnerOrAdmin(staff) || b.id === staff.branch_id);
      return json({ branches: rows.map(({ id, name, desk_count, shift_config, locker_capacity }) => ({ id, name, desk_count, shift_config, locker_capacity })) });
    }

    // Destination options for Transfer Branch. list_branches deliberately narrows staff to
    // their own branch (it drives branch pickers everywhere else), so transferring needed a
    // dedicated read: every branch is returned, but only id/name — no desk counts, capacity
    // or config that staff have no business seeing for a branch they don't work at.
    if (action === "list_transfer_branches") {
      return json({ branches: (await activeBranches(db)).map(({ id, name }) => ({ id, name })) });
    }

    // Free cabins at a transfer destination. get_seat_map is branch-gated (correctly — it
    // exposes who is sitting where, including student names), so this returns the bare
    // minimum a transfer needs: the id and label of unoccupied desks, nothing about people.
    if (action === "list_transfer_desks") {
      const { branchId } = payload;
      if (!branchId) return err("Branch is required");
      const { data } = await db.from("desks").select("id, label")
        .eq("branch_id", branchId).eq("status", "free").order("sort_order");
      return json({ desks: data ?? [] });
    }

    if (action === "update_branch") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { branchId, deskCount, shiftConfig, lockerCapacity } = payload;
      const updates: Record<string, unknown> = {};
      if (deskCount !== undefined) updates.desk_count = deskCount;
      if (shiftConfig !== undefined) updates.shift_config = shiftConfig;
      if (lockerCapacity !== undefined) {
        const cap = Number(lockerCapacity);
        if (!Number.isFinite(cap) || cap < 0) return err("Locker capacity must be a non-negative number");
        updates.locker_capacity = cap;
      }
      await db.from("branches").update(updates).eq("id", branchId);
      forget("branches");
      return json({ ok: true });
    }

    if (action === "add_desk") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { branchId, label } = payload;
      const { data: maxSort } = await db.from("desks").select("sort_order").eq("branch_id", branchId).order("sort_order", { ascending: false }).limit(1).maybeSingle();
      await db.from("desks").insert({ branch_id: branchId, label, sort_order: (maxSort?.sort_order ?? 0) + 1 });
      await db.from("branches").update({ desk_count: (await db.from("desks").select("*", { count: "exact", head: true }).eq("branch_id", branchId)).count }).eq("id", branchId);
      forget("branches");
      return json({ ok: true });
    }

    if (action === "remove_desk") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { deskId } = payload;
      const { data: desk } = await db.from("desks").select("*").eq("id", deskId).single();
      if (desk?.status !== "free") return err("Cannot remove occupied desk");
      await db.from("desks").delete().eq("id", deskId);
      return json({ ok: true });
    }

    // ─── DASHBOARD ───
    if (action === "get_dashboard") {
      const { branchId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);

      const today = todayISO();
      // Every count in one database call (migration 053), at the same time as the three
      // lists: four calls side by side instead of ten one after another.
      const [counts, { data: alerts }, { data: dueToday }, { data: expiredToday }] = await Promise.all([
        db.rpc("dashboard_counts", { p_branch: branchId, p_today: today, p_from: istDayStart(today), p_to: istDayEnd(today) }),
        db.from("alerts").select("*, students(name, phone)")
          .eq("branch_id", branchId).eq("status", "pending").order("due_date").limit(10),
        // Not just "due/expired exactly today" — any membership that's overdue and hasn't
        // been settled/renewed yet should keep showing up until it's dealt with.
        allRows(() => db.from("memberships").select("*, students(name, phone)")
          .eq("branch_id", branchId).eq("is_active", true).lte("due_date", today).gt("fee_due", 0)),
        allRows(() => db.from("memberships").select("*, students(name, phone)")
          .eq("branch_id", branchId).eq("is_active", true).lt("end_date", today)),
      ]);

      let c = counts.data as Record<string, number> | null;
      if (counts.error || !c) {
        // The previous method, kept only for a database without 053.
        console.error("dashboard_counts unavailable, counting separately:", counts.error?.message);
        const n = (q: PromiseLike<{ count: number | null }>) => Promise.resolve(q).then((r) => r.count ?? 0);
        const [deskRows, active, pending, temporary, permanent, currentlyStudying, checkedInToday] = await Promise.all([
          db.from("desks").select("status").eq("branch_id", branchId).then((r) => r.data ?? []),
          // Count from memberships — avoids walk-in students inflating the "active" count
          n(db.from("memberships").select("*", { count: "exact", head: true })
            .eq("branch_id", branchId).eq("is_active", true).gte("end_date", today)),
          n(db.from("memberships").select("*", { count: "exact", head: true })
            .eq("branch_id", branchId).eq("is_active", true).gt("fee_due", 0)),
          n(db.from("memberships").select("*", { count: "exact", head: true })
            .eq("branch_id", branchId).eq("is_active", true).eq("category", "temporary").gte("end_date", today)),
          n(db.from("memberships").select("*", { count: "exact", head: true })
            .eq("branch_id", branchId).eq("is_active", true).eq("category", "permanent").gte("end_date", today)),
          // Students currently in an active session right now (scoped to today, same as list_today_bookings)
          n(db.from("bookings").select("*", { count: "exact", head: true })
            .eq("branch_id", branchId).eq("status", "active").eq("is_paused", false)
            .gte("created_at", istDayStart(today)).lte("created_at", istDayEnd(today))),
          // By when the session started, not when the row was written — past attendance added
          // from a student's profile today would otherwise count as someone who came in today.
          n(db.from("bookings").select("*", { count: "exact", head: true })
            .eq("branch_id", branchId).gte("start_time", istDayStart(today)).lte("start_time", istDayEnd(today))),
        ]);
        c = {
          free: deskRows.filter((d) => d.status === "free").length,
          occupied: deskRows.filter((d) => d.status === "occupied").length,
          reserved: deskRows.filter((d) => d.status === "reserved").length,
          desks: deskRows.length, active, pending, temporary, permanent, currentlyStudying, checkedInToday,
        };
      }

      return json({
        seats: { free: Number(c.free), occupied: Number(c.occupied), reserved: Number(c.reserved), total: Number(c.desks) },
        students: {
          active: Number(c.active),
          pending: Number(c.pending),
          temporary: Number(c.temporary),
          permanent: Number(c.permanent),
          currentlyStudying: Number(c.currentlyStudying),
          checkedInToday: Number(c.checkedInToday),
        },
        alerts: alerts ?? [],
        actionable: {
          dueToday: dueToday ?? [],
          expiredToday: expiredToday ?? [],
        },
      });
    }

    // Full activity feed branch-wide, newest first — every new booking/check-in, every new
    // membership, and every payment-related transaction (walk-in fee, membership payment,
    // food, locker, overtime), merged into one timeline. Moved off the Dashboard onto the
    // Reports page as its own lightweight action so Reports doesn't need the full
    // get_dashboard payload just to show this feed.
    if (action === "get_recent_activity") {
      const { branchId, date, period, dateFrom, dateTo } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      // Same range logic as get_daily_report — staff only ever see a single day; the
      // owner's Day/Week/Month/Custom picker at the top of Reports scopes this too.
      const range = period && isOwnerOrAdmin(staff) ? dateRange(period, dateFrom, dateTo) : { from: date ?? todayISO(), to: date ?? todayISO() };
      const fromTs = istDayStart(range.from);
      const toTs = istDayEnd(range.to);
      // Instant bounds for the in-JS re-check below (fromTs/toTs carry +05:30 while DB
      // timestamps come back as Z, so they must be compared as parsed instants, not strings).
      const fromMs = new Date(fromTs).getTime();
      const toMs = new Date(toTs).getTime();

      // A month of one branch's sessions passes 1000 rows easily, so every list is paged.
      const [{ data: recentBookings }, { data: recentMemberships }, { data: recentTxns }, { data: recentCashbacks }, { data: recentPayouts }] = await Promise.all([
        allRows(() => db.from("bookings").select("id, booking_type, status, created_at, start_time, end_time, students(name, phone)")
          .eq("branch_id", branchId).gte("created_at", fromTs).lte("created_at", toTs)),
        allRows(() => db.from("memberships").select("id, category, total_paid, created_at, students(name, phone)")
          .eq("branch_id", branchId).gte("created_at", fromTs).lte("created_at", toTs)),
        allRows(() => db.from("transactions").select("id, category, amount, payment_mode, created_at, students(name, phone)")
          .eq("branch_id", branchId).gte("created_at", fromTs).lte("created_at", toTs)),
        // Granted and redeemed/settled can each fall in range independently of one
        // another, so fetch anything touched (created OR redeemed) within the window.
        allRows(() => db.from("cashbacks").select("id, cashback_type, cashback_value, status, redeemed_amount, created_at, redeemed_at, students(name, phone)")
          .eq("branch_id", branchId)
          .or(`and(created_at.gte.${fromTs},created_at.lte.${toTs}),and(redeemed_at.gte.${fromTs},redeemed_at.lte.${toTs})`)),
        allRows(() => db.from("payouts").select("id, payout_type, amount, created_at, students(name, phone)")
          .eq("branch_id", branchId).eq("payout_type", "membership_refund")
          .gte("created_at", fromTs).lte("created_at", toTs)),
      ]);

      const cashbackFeed: Record<string, unknown>[] = [];
      for (const c of recentCashbacks ?? []) {
        const valueLabel = c.cashback_type === "percent" ? `${c.cashback_value}%` : `₹${Number(c.cashback_value)}`;
        if (new Date(c.created_at).getTime() >= fromMs && new Date(c.created_at).getTime() <= toMs) {
          cashbackFeed.push({
            id: `cashback-grant-${c.id}`, kind: "cashback", label: `Cashback granted (${valueLabel})`,
            studentName: c.students?.name, studentPhone: c.students?.phone,
            time: c.created_at, status: "pending", amount: c.cashback_type === "fixed" ? Number(c.cashback_value) : null,
          });
        }
        if (c.redeemed_at && c.status !== "pending" && new Date(c.redeemed_at).getTime() >= fromMs && new Date(c.redeemed_at).getTime() <= toMs) {
          cashbackFeed.push({
            id: `cashback-${c.status}-${c.id}`, kind: "cashback", label: `Cashback ${c.status}`,
            studentName: c.students?.name, studentPhone: c.students?.phone,
            time: c.redeemed_at, status: c.status, amount: c.redeemed_amount != null ? Number(c.redeemed_amount) : null,
          });
        }
      }

      const feed = [
        ...(recentBookings ?? []).map(b => ({
          id: `booking-${b.id}`, kind: "booking", label: b.booking_type,
          studentName: b.students?.name, studentPhone: b.students?.phone,
          time: b.created_at, status: b.status, amount: null,
          // A row written after its own session had already ended was typed in from the
          // student's profile (Add Attendance), not a live check-in — a live one is created
          // at check-in and only gets its end_time at checkout, later. Without this, ten past
          // days entered back to back read as ten check-ins minutes apart.
          manual: b.status === "completed" && !!b.end_time && new Date(b.created_at).getTime() > new Date(b.end_time).getTime(),
          sessionLabel: formatISTSession(b.start_time, b.end_time ?? undefined),
        })),
        ...(recentMemberships ?? []).map(m => ({
          id: `membership-${m.id}`, kind: "membership", label: `New ${m.category} membership`,
          studentName: m.students?.name, studentPhone: m.students?.phone,
          time: m.created_at, status: null, amount: Number(m.total_paid),
        })),
        ...(recentTxns ?? []).map(t => ({
          id: `transaction-${t.id}`, kind: "transaction", label: t.category,
          studentName: t.students?.name, studentPhone: t.students?.phone,
          time: t.created_at, status: t.payment_mode, amount: Number(t.amount),
        })),
        ...cashbackFeed,
        ...(recentPayouts ?? []).map(p => ({
          id: `payout-${p.id}`, kind: "membership_refund", label: "Membership deleted: refund",
          studentName: p.students?.name, studentPhone: p.students?.phone,
          time: p.created_at, status: "refunded", amount: -Number(p.amount),
        })),
      ].sort((a: { time: string }, b: { time: string }) => b.time.localeCompare(a.time));

      return json({ recentActivity: feed });
    }

    // ─── SEAT MAP ───
    if (action === "get_seat_map") {
      const { branchId, shift } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);

      const { data: desks } = await db.from("desks").select(`
        id, label, status, seat_type, assigned_student_id,
        students:assigned_student_id(name),
        bookings:current_booking_id(id, start_time, end_time, hours, booking_type, students(name, phone))
      `).eq("branch_id", branchId).order("sort_order");

      // Seat map only shows two colors — yellow (free or occupied floating desks) and grey (permanent/reserved)
      const permanent = desks?.filter(d => d.status === "reserved").length ?? 0;
      const free = (desks?.length ?? 0) - permanent;
      const occupied = desks?.filter(d => d.status === "occupied").length ?? 0;

      return json({ desks: desks ?? [], summary: { free, occupied, permanent, total: desks?.length ?? 0 }, shift });
    }

    // ─── COMBINED HALL (owner, all branches) ───
    if (action === "get_combined_hall") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const branchesList = (await activeBranches(db)).map(({ id, name }) => ({ id, name }));
      const today = todayISO();

      const rows = [];
      for (const b of branchesList ?? []) {
        const { data: desks } = await db.from("desks").select("status").eq("branch_id", b.id);
        const permanentDesks = desks?.filter(d => d.status === "reserved").length ?? 0;
        const freeDesks = (desks?.length ?? 0) - permanentDesks;

        const { count: currentlyStudying } = await db.from("bookings")
          .select("*", { count: "exact", head: true })
          .eq("branch_id", b.id).eq("status", "active").eq("is_paused", false)
          .gte("created_at", istDayStart(today)).lte("created_at", istDayEnd(today));
        const { count: activeMemberships } = await db.from("memberships")
          .select("*", { count: "exact", head: true }).eq("branch_id", b.id).eq("is_active", true).gte("end_date", today);
        const { count: temporary } = await db.from("memberships")
          .select("*", { count: "exact", head: true }).eq("branch_id", b.id).eq("is_active", true).eq("category", "temporary").gte("end_date", today);
        const { count: permanent } = await db.from("memberships")
          .select("*", { count: "exact", head: true }).eq("branch_id", b.id).eq("is_active", true).eq("category", "permanent").gte("end_date", today);
        // "Pending" = any outstanding balance, regardless of due_date — due_date is always
        // set a month out on creation/renewal even for a partial payment made today, so
        // gating on it would hide a real balance for a full month.
        const { count: pending } = await db.from("memberships")
          .select("*", { count: "exact", head: true }).eq("branch_id", b.id).eq("is_active", true).gt("fee_due", 0);

        rows.push({
          id: b.id, name: b.name,
          freeDesks, permanentDesks, totalDesks: desks?.length ?? 0,
          currentlyStudying: currentlyStudying ?? 0, activeMemberships: activeMemberships ?? 0,
          temporary: temporary ?? 0, permanent: permanent ?? 0, pending: pending ?? 0,
        });
      }

      const totals = rows.reduce((acc, r) => ({
        freeDesks: acc.freeDesks + r.freeDesks, permanentDesks: acc.permanentDesks + r.permanentDesks,
        totalDesks: acc.totalDesks + r.totalDesks, currentlyStudying: acc.currentlyStudying + r.currentlyStudying,
        activeMemberships: acc.activeMemberships + r.activeMemberships, temporary: acc.temporary + r.temporary,
        permanent: acc.permanent + r.permanent, pending: acc.pending + r.pending,
      }), { freeDesks: 0, permanentDesks: 0, totalDesks: 0, currentlyStudying: 0, activeMemberships: 0, temporary: 0, permanent: 0, pending: 0 });

      return json({ branches: rows, totals });
    }

    if (action === "get_combined_seatmap") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const branchesList = (await activeBranches(db)).map(({ id, name }) => ({ id, name }));

      const branchesOut = [];
      for (const b of branchesList ?? []) {
        const { data: desks } = await db.from("desks").select(`
          id, label, status, seat_type, assigned_student_id,
          students:assigned_student_id(name),
          bookings:current_booking_id(id, start_time, end_time, hours, booking_type, students(name, phone))
        `).eq("branch_id", b.id).order("sort_order");
        const permanent = desks?.filter(d => d.status === "reserved").length ?? 0;
        const free = (desks?.length ?? 0) - permanent;
        branchesOut.push({ id: b.id, name: b.name, desks: desks ?? [], summary: { free, permanent, total: desks?.length ?? 0 } });
      }

      return json({ branches: branchesOut });
    }

    if (action === "get_combined_pending") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { date } = payload;
      const targetDate = date || todayISO();

      // Any outstanding balance counts as pending, regardless of due_date — due_date is
      // always set a month out even on a same-day partial payment, so gating on it would
      // hide a real balance for a full month. Still sorted by due_date so overdue-longest
      // shows first.
      const { data: duePayments } = await allRows(() => db.from("memberships")
        .select("*, students(name, phone, course), branches(name)")
        .eq("is_active", true).gt("fee_due", 0)
        .order("due_date"));
      const { data: expiredMemberships } = await allRows(() => db.from("memberships")
        .select("*, students(name, phone, course), branches(name)")
        .eq("is_active", true).eq("end_date", targetDate)
        .order("end_date"));

      return json({ date: targetDate, duePayments: duePayments ?? [], expiredMemberships: expiredMemberships ?? [] });
    }

    // ─── STUDENT LOOKUP ───
    if (action === "lookup_student") {
      const { phone } = payload;
      const { data, error: lookupErr } = await db.from("students").select("id, name, phone, course, status, emergency_contact")
        .eq("phone", phone).maybeSingle();
      if (lookupErr) return dbErr(lookupErr);
      if (!data) return json({ student: null });
      const { data: membership } = await db.from("memberships").select("*, branches(name)")
        .eq("student_id", data.id).eq("is_active", true)
        .order("end_date", { ascending: false }).limit(1).maybeSingle();
      // A student whose memberships are all inactive is a *returning* student — re-registering
      // them is the supported flow, and must reuse this same student record (keeping their
      // history) rather than creating a second person on the same phone number.
      const { data: pastMems } = await db.from("memberships").select("end_date, category")
        .eq("student_id", data.id).eq("is_active", false)
        .order("end_date", { ascending: false }).limit(1);
      const lastPast = pastMems?.[0] ?? null;
      const idSides = await idProofSides(db, { studentId: data.id });
      return json({
        student: {
          ...data,
          has_id_proof: !!(idSides.front && idSides.back),
          has_any_id_proof: !!(idSides.front || idSides.back),
          active_membership: membership ?? null,
          is_member: !!membership,
          active_branch_name: (membership?.branches as { name: string } | null)?.name ?? null,
          is_returning: !membership && !!lastPast,
          last_membership_end: lastPast?.end_date ?? null,
          last_membership_category: lastPast?.category ?? null,
        },
      });
    }

    if (action === "search_students_by_name") {
      const { branchId, query } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const q = (query ?? "").trim();
      if (q.length < 2) return json({ students: [] });
      // Recognize a student by full name or phone number in the same search box.
      const { data } = await db.from("students").select("id, name, phone")
        .eq("branch_id", branchId).or(`name.ilike.%${q}%,phone.ilike.%${q}%`).order("name").limit(8);
      return json({ students: data ?? [] });
    }

    // ─── WALK-IN ───
    if (action === "create_walkin") {
      const { branchId, name, phone, hours, paymentMode, cashAmount, upiAmount, startTime: startTimeStr, deskId: manualDeskId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      if (!name || !phone || !hours) return err("Name, phone, and hours required");

      // A walk-in by someone who already holds a membership must leave that member's record
      // alone. upsertStudent re-homes a student to whichever branch the call came from and
      // renames them to whatever was typed — so a member dropping into another branch for a
      // day got moved there: their own cabin then read as a cross-branch visit (no cabin at
      // check-in) and their home branch lost access to their profile. Walk-in-only students
      // still follow the branch they visit, as before.
      const { data: phoneOwner } = await db.from("students").select("id").eq("phone", phone).maybeSingle();
      const { count: ownerActiveMemberships } = phoneOwner
        ? await db.from("memberships").select("*", { count: "exact", head: true }).eq("student_id", phoneOwner.id).eq("is_active", true)
        : { count: 0 };
      const isExistingMember = !!phoneOwner && (ownerActiveMemberships ?? 0) > 0;
      const { id: studentId, isNew: isNewStudent } = isExistingMember
        ? { id: phoneOwner!.id, isNew: false }
        : await upsertStudent(db, name, phone, branchId);

      // Desk is optional for walk-ins — staff no longer assigns a desk
      let desk = null;
      if (manualDeskId) {
        const { data: d } = await db.from("desks").select("*").eq("id", manualDeskId).eq("branch_id", branchId).single();
        if (!d || d.status !== "free") return err("Selected desk is not available");
        desk = d;
      }

      const amount = await getWalkinFee(db, Number(hours));
      // startTimeStr is a full UTC ISO string sent by the frontend after local→UTC conversion
      const startTime = startTimeStr ? new Date(startTimeStr).toISOString() : new Date().toISOString();
      const endTime = new Date(new Date(startTime).getTime() + Number(hours) * 3600000).toISOString();

      const { data: booking, error: bErr } = await db.from("bookings").insert({
        student_id: studentId, branch_id: branchId, desk_id: desk?.id ?? null,
        booking_type: "walkin", start_time: startTime, end_time: endTime,
        hours: Number(hours), scheduled_hours: Number(hours), amount, status: "active",
        payment_mode: storedPaymentMode(paymentMode), created_by_staff_id: staff.id,
      }).select("id").single();
      if (bErr) return err(openSessionMessage(bErr));

      if (desk) {
        await db.from("desks").update({ status: "occupied", current_booking_id: booking!.id }).eq("id", desk.id);
      }
      await insertPaymentTransactions(db, {
        student_id: studentId, branch_id: branchId, booking_id: booking!.id,
        category: "desk", created_by_staff_id: staff.id,
      }, paymentMode, amount, cashAmount, upiAmount);
      const { data: st } = await db.from("students").select("total_visits, total_hours_studied").eq("id", studentId).single();
      await db.from("students").update({
        total_visits: (st?.total_visits ?? 0) + 1,
        total_hours_studied: Number(st?.total_hours_studied ?? 0) + Number(hours),
        // A member's status comes from their membership (dues, expiry) — a paid walk-in
        // doesn't make a member with pending dues "active".
        ...(isExistingMember ? {} : { status: "active" }),
      }).eq("id", studentId);

      return json({ booking: { ...booking, deskLabel: desk?.label ?? null, amount, studentName: name }, isNewStudent });
    }

    // ─── MEMBERSHIP ───
    // Study-report WhatsApp message (Active Members 💬): every session in the chosen dates. A
    // dedicated action because get_student_profile only returns a student's latest 100 bookings,
    // which would silently drop days from an older or longer range.
    if (action === "get_student_study_report") {
      const { studentId, dateFrom, dateTo } = payload;
      if (!isISODate(dateFrom) || !isISODate(dateTo)) return err("Pick a start date and an end date");
      if (dateFrom > dateTo) return err("The start date must be on or before the end date");
      if (dateTo > todayISO()) return err("The end date can't be in the future");
      if (daysBetween(dateFrom, dateTo) + 1 > STUDY_REPORT_MAX_DAYS) {
        return err(`Pick a period of at most ${STUDY_REPORT_MAX_DAYS} days`);
      }
      const { data: student } = await db.from("students").select("id, name, branch_id").eq("id", studentId).maybeSingle();
      if (!student) return err("Student not found");
      if (!requireBranch(staff, student.branch_id)) return err("Branch access denied", 403);

      const fromTs = istDayStart(dateFrom);
      const toTs = istDayEnd(dateTo);
      const rows = await fetchAllRows<{ id: string; start_time: string; end_time: string | null; status: string }>(() =>
        db.from("bookings").select("id, start_time, end_time, status")
          .eq("student_id", studentId).neq("status", "cancelled")
          .gte("start_time", fromTs).lte("start_time", toTs)
          .order("start_time").order("id"));
      return json({
        studentName: student.name, dateFrom, dateTo,
        bookings: rows.map((b) => ({ start_time: b.start_time, end_time: b.end_time, status: b.status })),
      });
    }

    // ─── SSP: staff side of self sign-up ───
    if (action === "list_signup_requests") {
      const { branchId, allBranches } = payload;
      // paging-ok: at most SIGNUP_PENDING_LIMIT (50) waiting per branch, purged after a day
      let q = db.from("signup_requests")
        .select("id, branch_id, ref_code, name, phone, emergency_contact, course, referral_source, claimed_by_staff_id, claimed_at, created_at, branches(name), staff:claimed_by_staff_id(display_name, username)")
        .order("created_at").order("id");
      if (allBranches && isOwnerOrAdmin(staff)) {
        // every branch (owner/admin oversee all of them)
      } else {
        const bid = branchId ?? staff.branch_id;
        if (!bid || !requireBranch(staff, bid)) return err("Branch access denied", 403);
        q = q.eq("branch_id", bid);
      }
      await purgeExpiredSignups(db);
      const { data, error } = await q;
      if (error) return dbErr(error, 500);
      type SignupRow = { id: string; branch_id: string; ref_code: string; name: string; phone: string; emergency_contact: string; course: string | null; referral_source: string; claimed_by_staff_id: string | null; claimed_at: string | null; created_at: string; branches: { name: string } | null; staff: { display_name: string | null; username: string } | null };
      const list = (data ?? []) as unknown as SignupRow[];

      // A phone that already holds an active membership must be renewed, not registered
      // again (create_membership refuses it) — flag it so Approve is disabled up front.
      const phones = [...new Set(list.map((r) => r.phone))];
      const members = new Map<string, { studentId: string; name: string; endDate: string; branch: string | null }>();
      if (phones.length) {
        const { data: studs } = await allRowsIn(phones, (p) => db.from("students").select("id, name, phone").in("phone", p));
        const ids = (studs ?? []).map((s: { id: string }) => s.id);
        if (ids.length) {
          const { data: live } = await allRowsIn(ids, (p) => db.from("memberships").select("student_id, end_date, branches(name)").in("student_id", p).eq("is_active", true));
          for (const m of (live ?? []) as unknown as { student_id: string; end_date: string; branches: { name: string } | null }[]) {
            const s = (studs ?? []).find((x: { id: string }) => x.id === m.student_id) as { id: string; name: string; phone: string } | undefined;
            if (s) members.set(s.phone, { studentId: s.id, name: s.name, endDate: m.end_date, branch: m.branches?.name ?? null });
          }
        }
      }
      // Which waiting sign-ups carry both Aadhaar photos (sent before 056 they have none).
      const withIdSides = new Map<string, number>();
      if (list.length) {
        const { data: proofRows } = await allRowsIn(list.map((r) => r.id), (p) => db.from("id_proofs").select("signup_request_id").in("signup_request_id", p));
        for (const pr of (proofRows ?? []) as { signup_request_id: string }[]) {
          withIdSides.set(pr.signup_request_id, (withIdSides.get(pr.signup_request_id) ?? 0) + 1);
        }
      }
      const cutoffMs = Date.parse(signupClaimCutoff());
      return json({
        requests: list.map((r) => {
          const claimActive = !!r.claimed_by_staff_id && !!r.claimed_at && Date.parse(r.claimed_at) >= cutoffMs;
          return {
            id: r.id, branchId: r.branch_id, branchName: r.branches?.name ?? null, ref: r.ref_code,
            name: r.name, phone: r.phone, emergencyContact: r.emergency_contact, course: r.course,
            referralSource: r.referral_source, createdAt: r.created_at,
            handledBy: claimActive ? (r.staff?.display_name || r.staff?.username || "another staff member") : null,
            handledByMe: claimActive && r.claimed_by_staff_id === staff.id,
            activeMember: members.get(r.phone) ?? null,
            hasIdProof: (withIdSides.get(r.id) ?? 0) >= 2,
          };
        }),
      });
    }

    if (action === "claim_signup_request" || action === "release_signup_request" || action === "deny_signup_request") {
      const { id } = payload;
      const { data: reqRow } = await db.from("signup_requests").select("id, branch_id").eq("id", id).maybeSingle();
      if (!reqRow) return err("This sign-up was already handled by someone else (or has expired).", 409);
      if (!requireBranch(staff, reqRow.branch_id)) return err("Branch access denied", 403);

      if (action === "release_signup_request") {
        await db.from("signup_requests").update({ claimed_by_staff_id: null, claimed_at: null })
          .eq("id", id).eq("claimed_by_staff_id", staff.id);
        return json({ ok: true });
      }
      if (action === "claim_signup_request") {
        const claimed = await claimSignup(db, id, staff.id);
        if (!claimed) return err(await signupBusyMessage(db, id), 409);
        const sides = await idProofSides(db, { signupId: claimed.id });
        return json({
          request: {
            id: claimed.id, branchId: claimed.branch_id, ref: claimed.ref_code, name: claimed.name, phone: claimed.phone,
            emergencyContact: claimed.emergency_contact, course: claimed.course, referralSource: claimed.referral_source,
            hasIdProof: !!(sides.front && sides.back),
          },
        });
      }
      // Deny: deleted at once — but only if nobody else is mid-registration with it.
      for (const narrow of [
        (q: any) => q.is("claimed_by_staff_id", null),
        (q: any) => q.eq("claimed_by_staff_id", staff.id),
        (q: any) => q.lt("claimed_at", signupClaimCutoff()),
      ]) {
        const { data: gone } = await narrow(db.from("signup_requests").delete().eq("id", id)).select("id");
        if (gone?.length) return json({ ok: true });
      }
      return err(await signupBusyMessage(db, id), 409);
    }

    // The branch's public sign-up link. Any staff member of the branch can copy it (they hand
    // it to students at the desk); only the owner/admin can create it or make a new one, which
    // instantly stops the old link working (X3).
    if (action === "get_signup_link" || action === "rotate_signup_link") {
      const { branchId } = payload;
      if (!branchId || !requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data: br } = await db.from("branches").select("id, signup_code").eq("id", branchId).maybeSingle();
      if (!br) return err("Branch not found", 404);
      if (action === "get_signup_link" && (br.signup_code || !isOwnerOrAdmin(staff))) {
        return json({ code: br.signup_code ?? null });
      }
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      for (let attempt = 0; attempt < 3; attempt++) {
        const code = newSignupLinkCode();
        let upd = db.from("branches").update({ signup_code: code }).eq("id", branchId);
        // First-time creation only fills an empty slot, so two owners opening the page
        // together can't each mint a different link.
        if (action === "get_signup_link") upd = upd.is("signup_code", null);
        const { data: saved, error: upErr } = await upd.select("signup_code");
        if (upErr && upErr.code === "23505") continue;
        if (upErr) return dbErr(upErr, 500);
        if (saved?.length) return json({ code: saved[0].signup_code });
        const { data: now } = await db.from("branches").select("signup_code").eq("id", branchId).single();
        return json({ code: now?.signup_code ?? null });
      }
      return err("Could not create a link. Try again.", 500);
    }

    // ─── ID proof (Aadhaar) photos, migration 056 ───
    // A waiting sign-up's photos: only to the staff member who is approving it right now
    // (holds its lock, taken by Approve). Logged as an approval view.
    if (action === "get_signup_id_proof") {
      const { id } = payload;
      const { data: su } = await db.from("signup_requests").select("id, branch_id, claimed_by_staff_id, claimed_at").eq("id", id).maybeSingle();
      if (!su) return err("This sign-up was already handled by someone else (or has expired).", 409);
      if (!requireBranch(staff, su.branch_id)) return err("Branch access denied", 403);
      const mine = su.claimed_by_staff_id === staff.id && !!su.claimed_at && Date.parse(su.claimed_at) >= Date.parse(signupClaimCutoff());
      if (!mine) return err("Press Approve on this sign-up to see its Aadhaar photos.", 403);
      const images = await idProofImages(db, { signupId: su.id });
      if (!images.front && !images.back) return err("This sign-up has no Aadhaar photos. Add them in the registration form.", 404);
      await logIdProofView(db, staff, { signupId: su.id }, "approval");
      return json(images);
    }

    // What is on file for a student (no photo): any staff member of the student's branch.
    if (action === "get_id_proof_status" || action === "get_student_id_proof" || action === "save_student_id_proof" || action === "list_id_proof_views") {
      const { studentId } = payload;
      if (typeof studentId !== "string" || !studentId) return err("Student not found");
      const { data: student } = await db.from("students").select("id, branch_id").eq("id", studentId).maybeSingle();
      if (!student) return err("Student not found");
      if (!requireBranch(staff, student.branch_id)) return err("Branch access denied", 403);
      const owner = { studentId: student.id };

      if (action === "get_id_proof_status") {
        const sides = await idProofSides(db, owner);
        // paging-ok: counts only (head: true)
        const { count: replaced } = await db.from("id_proofs").select("id", { count: "exact", head: true })
          .eq("student_id", student.id).not("replaced_at", "is", null);
        return json({ ...sides, replacedCount: replaced ?? 0 });
      }

      // The photos themselves: owner and admin only. Logged as a profile view.
      if (action === "get_student_id_proof") {
        if (!isOwnerOrAdmin(staff)) return err("Only the owner or admin can see a student's Aadhaar photos.", 403);
        const images = await idProofImages(db, owner);
        if (!images.front && !images.back) return err("No Aadhaar photos on file for this student.", 404);
        await logIdProofView(db, staff, owner, "profile");
        return json(images);
      }

      // Who looked at this student's photos: the admin only (not the owner, not staff).
      if (action === "list_id_proof_views") {
        if (!isAdmin(staff)) return err("Only the admin can see who viewed the Aadhaar photos.", 403);
        const { data, error } = await db.from("id_proof_views").select("viewer_name, viewer_role, context, viewed_at")
          .eq("student_id", student.id).order("viewed_at", { ascending: false }).limit(50);
        if (error) return dbErr(error, 500);
        return json({ views: data ?? [] });
      }

      // Add or replace. Any staff member of the branch may add a side that is missing; only
      // the owner/admin may replace one that is on file (the old photo is kept, marked replaced).
      // A student with nothing on file needs both sides at once.
      const ids = parseIdImages(payload);
      if ("error" in ids) return err(ids.error);
      if (!ids.front && !ids.back) return err("Choose a photo of the front or back of the Aadhaar card");
      const current = await idProofSides(db, owner);
      const replacing = (ids.front && current.front) || (ids.back && current.back);
      if (replacing && !isOwnerOrAdmin(staff)) return err("Only the owner or admin can replace an Aadhaar photo that is already on file.", 403);
      if (!current.front && !current.back && (!ids.front || !ids.back)) return err("Add photos of both the front and back of the Aadhaar card");
      await saveIdImages(db, owner, staff.id, ids.front, ids.back);
      return json({ ok: true, ...(await idProofSides(db, owner)) });
    }

    if (action === "create_membership") {
      const {
        branchId, name, phone, category, hoursPerDay, timings, monthsPaid,
        paymentMode, cashAmount, upiAmount, course, lockerNo, withLocker,
        advanceAmount, emergencyContact, referralSource, startDate: customStartDate,
        isCustomPlan, customAmount, weekendHours,
        isCustomDays, customDays, customDaysAmount, deskId: selectedDeskId, signupId,
      } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      if (!emergencyContact) return err("Emergency contact is required");
      if (phone === emergencyContact) return err("Emergency contact cannot be the same as the primary phone number");
      const validReferrals = ["google_search", "instagram", "word_of_mouth", "flex", "ai_platform"];
      if (!validReferrals.includes(referralSource)) return err("Please select how the student heard about us");

      // SSP: registering from a self sign-up. This staff member must hold its lock (Approve
      // took it), so only one Register or Deny can ever succeed for one sign-up (C3). Checked
      // before anything is written; the sign-up is deleted only once the membership exists.
      let signupPhone: string | null = null;
      if (signupId) {
        const { data: su } = await db.from("signup_requests").select("id, branch_id, phone").eq("id", signupId).maybeSingle();
        signupPhone = su?.phone ?? null;
        if (!su) return err("This sign-up was already handled by someone else (or has expired). Clear the form and check before registering.", 409);
        if (su.branch_id !== branchId) return err("This sign-up belongs to another branch. Switch to that branch to register it.");
        if (!(await claimSignup(db, signupId, staff.id))) return err(await signupBusyMessage(db, signupId), 409);
      }

      // Duplicate-registration guard. A phone that already holds an ACTIVE membership —
      // at ANY branch, of any category — cannot be registered again: stacking a second
      // membership on top of a live one is exactly what produced the double-active records
      // this database had to be audited for (two cabins reserved for one person, inflated
      // active counts, ambiguous renewals). Checked before upsertStudent so a rejection
      // leaves no partial writes behind. An all-inactive history is deliberately allowed —
      // that's a returning student, and re-registering them is the supported path.
      const { data: dupStudent } = await db.from("students").select("id, name").eq("phone", phone).maybeSingle();
      if (dupStudent) {
        const { data: liveMems } = await db.from("memberships")
          .select("category, end_date, branches(name)")
          .eq("student_id", dupStudent.id).eq("is_active", true)
          .order("end_date", { ascending: false });
        const live = liveMems?.[0];
        if (live) {
          const liveBranch = (live.branches as unknown as { name: string } | null)?.name ?? "another branch";
          return err(
            `${dupStudent.name} (${phone}) already has an active ${live.category} membership at ${liveBranch}, valid until ${live.end_date}. ` +
            `Use Renew on their profile to extend it, Transfer Branch to move them, or close that membership first. Registering again would create a duplicate.`,
          );
        }
      }

      // Aadhaar photos (056), required for every new membership. They come from the student's
      // sign-up, or staff attach them in the form; a returning student who already has both on
      // file needs none. Checked here, before anything is written.
      const idImages = parseIdImages(payload);
      if ("error" in idImages) return err(idImages.error);
      const idGiven = !!(idImages.front || idImages.back);
      if (idGiven && !(idImages.front && idImages.back)) return err("Add photos of both the front and back of the Aadhaar card");
      const signupIdSides = signupId ? await idProofSides(db, { signupId }) : null;
      const studentIdSides = dupStudent ? await idProofSides(db, { studentId: dupStudent.id }) : null;
      const studentHasId = !!(studentIdSides?.front && studentIdSides?.back);
      const studentHasAnyId = !!(studentIdSides?.front || studentIdSides?.back);
      // A sign-up's photos are used only for the person who sent them (same phone), and never
      // to replace photos already on file: replacing is the owner/admin's own step on the
      // profile. A returning student's photos on file stay; the sign-up's go with the sign-up.
      const signupHasId = !!(signupIdSides?.front && signupIdSides?.back) && !studentHasAnyId;
      if (signupHasId && phone !== signupPhone) {
        return err("The phone number is different from the one on the sign-up, so its Aadhaar photos can't be used. Put the phone back, or Deny the sign-up and register the student without it.");
      }
      if (idGiven && signupHasId) return err("This sign-up already has the student's Aadhaar photos. Remove the photos you added in the form.");
      if (idGiven && studentHasAnyId && !isOwnerOrAdmin(staff)) {
        return err("This student already has Aadhaar photos on file. Only the owner or admin can replace them.", 403);
      }
      // The admin switch can make the photos optional at the desk (never on the join link).
      if (!idGiven && !signupHasId && !studentHasId && (await idProofSetting(db)).required) {
        return err("Add photos of the front and back of the student's Aadhaar card");
      }

      // Locker checks run here, before anything is written. They used to run after the
      // membership, payment and cabin were already saved, so "No lockers available" left a
      // half-registered student behind (and a retry was then blocked as a duplicate).
      if (withLocker) {
        if (!lockerNo) return err("Pick a locker number, or choose Avail Later for the locker");
        const { data: lockerBranch } = await db.from("branches").select("locker_capacity").eq("id", branchId).single();
        const { count: lockersInUse } = await db.from("lockers")
          .select("*", { count: "exact", head: true }).eq("branch_id", branchId).eq("is_active", true);
        if ((lockersInUse ?? 0) >= (lockerBranch?.locker_capacity ?? 0)) {
          return err("No lockers free at this branch. Choose Avail Later for the locker.");
        }
        const { data: lockerTaken } = await db.from("lockers").select("id")
          .eq("branch_id", branchId).eq("locker_no", lockerNo).eq("is_active", true).maybeSingle();
        if (lockerTaken) return err(`Locker ${lockerNo} is already assigned to another student. Pick another one.`);
      }

      // Reaching here with an existing record means a returning student (the guard above
      // already rejected anyone holding a live membership). Their visit/hours totals belong
      // to the membership they were earned under, so a fresh membership starts the counters
      // at zero rather than carrying the old figures forward. Their underlying per-session
      // rows (bookings/transactions) are deliberately left intact as historical record.
      const isReturningStudent = !!dupStudent;

      const { id: studentId } = await upsertStudent(db, name, phone, branchId, {
        course, status: "active",
        emergency_contact: emergencyContact, referral_source: referralSource,
        ...(isReturningStudent ? { total_visits: 0, total_hours_studied: 0 } : {}),
      });

      // The photos go onto the student before the membership is made, so a failure here
      // leaves no membership or payment behind (a retry finds a returning student). A
      // sign-up's photos move across now, before the sign-up row is deleted at the end.
      if (signupHasId) {
        const { error: attachErr } = await db.rpc("id_proof_attach_signup", { p_signup_id: signupId, p_student_id: studentId, p_staff_id: staff.id });
        if (attachErr) {
          console.error("id_proof_attach_signup failed:", attachErr.message);
          return err("The Aadhaar photos from the sign-up could not be saved, so the membership was not created. Please try again.", 500);
        }
      } else if (idGiven) {
        try {
          await saveIdImages(db, { studentId }, staff.id, idImages.front, idImages.back);
        } catch {
          return err("The Aadhaar photos could not be saved, so the membership was not created. Please try again.", 500);
        }
      }

      // A Custom plan skips the fixed fee_config tiers entirely — staff enter a negotiated
      // monthly amount directly, plus separate weekday/weekend hour allotments (enforced at
      // check-in). hours_per_day_weekend being set is what marks a membership as custom
      // everywhere else (renewal, check-in) — a normal package never sets it.
      let monthlyFee: number;
      let weekdayHoursValue: number;
      let weekendHoursValue: number | null = null;
      if (isCustomPlan) {
        monthlyFee = Number(customAmount);
        if (!(monthlyFee > 0)) return err("Enter a valid custom amount");
        weekdayHoursValue = Number(hoursPerDay);
        if (!(weekdayHoursValue > 0)) return err("Enter valid weekday hours");
        weekendHoursValue = Number(weekendHours) || weekdayHoursValue;
      } else {
        const pkgFee = await getMembershipPackage(db, Number(hoursPerDay), category);
        if (!pkgFee) return err("Invalid membership package");
        monthlyFee = pkgFee;
        weekdayHoursValue = Number(hoursPerDay);
      }

      // A custom day count bypasses the whole-month billing model entirely — end date is
      // exactly startDate + days (inclusive), fee is auto-prorated from the plan's monthly
      // rate but staff can override it, and no multi-month discount applies since it isn't a
      // whole-month plan. months_paid still needs an integer for the column (and is reused
      // elsewhere as a rough multiplier, e.g. cashback base) — a rounded month-equivalent is
      // stored there; the actual money and end date come from the exact day count, not this.
      const isCustomDaysPlan = !!isCustomDays;
      let months: number;
      let discount: number;
      let gross: number;
      let customDaysCount: number | null = null;
      if (isCustomDaysPlan) {
        customDaysCount = Number(customDays);
        if (!(customDaysCount > 0)) return err("Enter a valid number of days");
        months = Math.max(1, Math.round(customDaysCount / 30));
        discount = 0;
        gross = customDaysAmount != null && customDaysAmount !== ""
          ? Number(customDaysAmount)
          : Math.round((monthlyFee / 30) * customDaysCount);
        if (!(gross > 0)) return err("Enter a valid amount collected");
      } else {
        months = Number(monthsPaid) || 1;
        discount = multiMonthDiscount(months);
        gross = monthlyFee * months;
      }
      const totalPaid = gross * (1 - discount / 100);
      const startDate = customStartDate ? customStartDate : todayISO();
      // Paying today for a plan that starts later is allowed, up to MAX_FUTURE_START_DAYS
      // ahead: the payment is recorded today, the plan (end, due and locker dates) runs from
      // the start date, and check-in opens on the start date (check_in_member).
      if (startDate > addDays(todayISO(), MAX_FUTURE_START_DAYS)) {
        return err(`The start date can be at most ${MAX_FUTURE_START_DAYS} days ahead`);
      }

      // What's collected right now, split between the membership and the locker's ₹200
      // (₹100 deposit + ₹100 first month). The form totals membership + locker together, and
      // Full/Partial/Pay Later apply to that grand total — so an advance pays the membership
      // first and only what's left over goes to the locker; whatever the locker is still owed
      // becomes the locker's own fee_due, same as add_locker's Pay Later. Previously an
      // advance was credited entirely to the membership and the locker's ₹200 was always
      // recorded as collected, so a Pay Later registration with a locker put ₹200 into
      // Revenue that nobody paid, and the student's dues came out ₹200 short.
      const LOCKER_SIGNUP_TOTAL = 200;
      const grandTotal = totalPaid + (withLocker ? LOCKER_SIGNUP_TOTAL : 0);
      let paidNow = grandTotal;
      if (advanceAmount != null) {
        paidNow = Number(advanceAmount);
        if (!(paidNow >= 0)) return err("Enter a valid advance amount");
        if (Math.round(paidNow * 100) > Math.round(grandTotal * 100)) {
          return err(`The advance (₹${paidNow}) is more than the total of ₹${grandTotal}. Choose Full payment instead.`);
        }
      }
      const membershipPaidNow = Math.min(paidNow, totalPaid);
      const lockerPaidNow = withLocker ? Math.round((paidNow - membershipPaidNow) * 100) / 100 : 0;
      let lockerCash = 0;
      let lockerUpi = 0;
      let membershipCash: number | string | undefined = cashAmount;
      let membershipUpi: number | string | undefined = upiAmount;
      if (paymentMode === "split" && paidNow > 0) {
        const cash = Math.round((Number(cashAmount) || 0) * 100) / 100;
        const upi = Math.round((Number(upiAmount) || 0) * 100) / 100;
        if (Math.round((cash + upi) * 100) !== Math.round(paidNow * 100)) {
          return err("Cash + UPI amounts must add up to the total");
        }
        lockerCash = Math.min(lockerPaidNow, cash);
        lockerUpi = Math.round((lockerPaidNow - lockerCash) * 100) / 100;
        membershipCash = Math.round((cash - lockerCash) * 100) / 100;
        membershipUpi = Math.round((upi - lockerUpi) * 100) / 100;
      }
      const endDate = isCustomDaysPlan ? addDays(startDate, customDaysCount! - 1) : endDateForMonths(startDate, months);
      // Derived the same clamp-aware way as endDate (not a raw addMonths) so a start date
      // on the 29th/30th/31st can't make dueDate collide with a 1-month endDate instead of
      // landing the day after it.
      const dueDate = isCustomDaysPlan ? addDays(endDate, 1) : addDays(endDateForMonths(startDate, 1), 1);
      const seatType = category === "permanent" ? "fixed" : "floating";
      let deskId = null;
      let cabinNo = null;

      if (category === "permanent") {
        // The cabin is chosen explicitly at registration rather than auto-assigned to the
        // lowest free sort_order — staff seat people deliberately (near a window, away from
        // the door, next to a friend), and silently picking for them meant a reassignment
        // straight after almost every permanent signup. Same claim-then-verify race guard as
        // every other cabin assignment path.
        if (!selectedDeskId) return err("Select a cabin for this permanent membership");
        const { data: chosenDesk } = await db.from("desks").select("id, label, status")
          .eq("id", selectedDeskId).eq("branch_id", branchId).maybeSingle();
        if (!chosenDesk) return err("Cabin not found at this branch");
        if (chosenDesk.status !== "free") return err("This cabin is no longer free. Pick another one.");
        if (!(await claimDesk(db, chosenDesk.id, studentId))) {
          return err("Another registration just took this cabin. Pick another one.");
        }
        deskId = chosenDesk.id;
        cabinNo = chosenDesk.label;
      }

      const monthLabel = new Date().toLocaleString("en-US", { month: "long" }).toUpperCase();

      const { data: mem, error: mErr } = await db.from("memberships").insert({
        student_id: studentId, branch_id: branchId, category, seat_type: seatType,
        desk_id: deskId, cabin_no: cabinNo, month: monthLabel,
        hours_per_day: weekdayHoursValue, hours_per_day_weekend: weekendHoursValue,
        timings: timings ?? '', start_date: startDate, end_date: endDate,
        due_date: dueDate, months_paid: months, discount_percent: discount,
        monthly_fee: monthlyFee,
        total_paid: membershipPaidNow,
        fee_due: Math.max(Math.round((totalPaid - membershipPaidNow) * 100) / 100, 0),
        payment_mode: storedPaymentMode(paymentMode), created_by_staff_id: staff.id,
        // RSP: the plan's own price (after the multi-month discount) and length, for an exact
        // per-day rate if the membership is deleted early.
        plan_amount: Math.round(totalPaid * 100) / 100,
        plan_days: isCustomDaysPlan ? customDaysCount : daysBetween(startDate, endDate) + 1,
      }).select("id").single();
      if (mErr) return dbErr(mErr);

      await insertPaymentTransactions(db, {
        student_id: studentId, branch_id: branchId, membership_id: mem!.id,
        category: "membership", created_by_staff_id: staff.id,
      }, paymentMode, membershipPaidNow, membershipCash, membershipUpi);

      // Availability was checked before anything was written; this only fails if another
      // registration took the same number in the moments since. The membership and its
      // payment are real and stay — the locker just isn't assigned, and nothing is recorded
      // for it, instead of charging for a locker that was never created.
      let lockerWarning: string | null = null;
      if (withLocker) {
        const lockerDue = addMonths(startDate, 1);
        const { error: lockerErr } = await db.from("lockers").insert({
          branch_id: branchId, student_id: studentId, locker_no: lockerNo,
          locker_due_date: lockerDue, deposit_amount: 100, monthly_fee: 100,
          amount_paid: lockerPaidNow,
          fee_due: Math.round((LOCKER_SIGNUP_TOTAL - lockerPaidNow) * 100) / 100,
        });
        const lockerTxnBase = {
          student_id: studentId, branch_id: branchId, category: "locker",
          notes: "Locker rent + deposit", created_by_staff_id: staff.id,
        };
        if (lockerErr) {
          lockerWarning = lockerPaidNow > 0
            ? `Locker ${lockerNo} was just taken by another registration, so no locker was assigned. Hand back the ₹${lockerPaidNow} collected for it, then add a locker from the student's profile.`
            : `Locker ${lockerNo} was just taken by another registration, so no locker was assigned and nothing was charged for it. Add one from the student's profile.`;
        } else if (paymentMode === "split") {
          if (lockerCash > 0) await recordTransaction(db, { ...lockerTxnBase, amount: lockerCash, payment_mode: "cash" });
          if (lockerUpi > 0) await recordTransaction(db, { ...lockerTxnBase, amount: lockerUpi, payment_mode: "upi" });
        } else if (lockerPaidNow > 0) {
          await recordTransaction(db, {
            ...lockerTxnBase, amount: lockerPaidNow, payment_mode: paymentMode ?? "cash",
          });
        }
      }

      await refreshStudentStatus(db, studentId);
      if (signupId) await db.from("signup_requests").delete().eq("id", signupId);
      return json({ membership: mem, totalPaid, cabinNo, lockerWarning });
    }

    // ─── PERMANENT MEMBERSHIP WAITLIST ───
    // "Full" means zero free desks at the branch — any free desk can become a permanent
    // cabin, so this is the same condition create_membership itself checks.
    if (action === "get_permanent_waitlist") {
      const { branchId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { count: freeDesks } = await db.from("desks").select("*", { count: "exact", head: true })
        .eq("branch_id", branchId).eq("status", "free");
      const { data: waitlist } = await db.from("permanent_waitlist").select("*")
        .eq("branch_id", branchId).eq("status", "waiting").order("created_at", { ascending: true });
      return json({ isFull: (freeDesks ?? 0) === 0, freeDesks: freeDesks ?? 0, waitlist: waitlist ?? [] });
    }

    if (action === "join_permanent_waitlist") {
      const { branchId, name, phone, hoursPerDay, notes } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      if (!name || !phone) return err("Name and phone are required");
      const { count: freeDesks } = await db.from("desks").select("*", { count: "exact", head: true })
        .eq("branch_id", branchId).eq("status", "free");
      if ((freeDesks ?? 0) > 0 && !DEV_MODE) return err("Permanent seats are still free. Register the student directly instead of waitlisting.");

      const { error } = await db.from("permanent_waitlist").insert({
        branch_id: branchId, name, phone, hours_per_day: hoursPerDay || null, notes: notes || null,
        created_by_staff_id: staff.id,
      });
      if (error) return dbErr(error);
      return json({ ok: true });
    }

    if (action === "remove_from_waitlist") {
      const { waitlistId, status } = payload;
      const { data: entry } = await db.from("permanent_waitlist").select("branch_id").eq("id", waitlistId).single();
      if (!entry) return err("Waitlist entry not found");
      if (!requireBranch(staff, entry.branch_id)) return err("Branch access denied", 403);
      await db.from("permanent_waitlist").update({
        status: status === "fulfilled" ? "fulfilled" : "cancelled",
        fulfilled_at: status === "fulfilled" ? new Date().toISOString() : null,
      }).eq("id", waitlistId);
      return json({ ok: true });
    }

    // ─── LOCKERS (add / remove after registration) ───
    if (action === "get_locker_status") {
      const { branchId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data: branchRow } = await db.from("branches").select("name, locker_capacity").eq("id", branchId).single();
      const capacity = branchRow?.locker_capacity ?? 0;
      const { data: activeLockers } = await db.from("lockers").select("locker_no").eq("branch_id", branchId).eq("is_active", true);
      const used = activeLockers?.map(l => l.locker_no) ?? [];
      const usedSet = new Set(used);
      const allNumbers = lockerNumberSequence(branchRow?.name, capacity);
      const availableNumbers = allNumbers.filter(label => !usedSet.has(label));
      return json({ capacity, used: used.length, available: capacity - used.length, availableNumbers });
    }

    // Full list of currently-assigned lockers at a branch, for the Membership page's Locker tab.
    if (action === "list_lockers") {
      const { branchId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data } = await db.from("lockers")
        .select("id, student_id, locker_no, created_at, locker_due_date, fee_due, students(name, phone)")
        .eq("branch_id", branchId).eq("is_active", true);
      return json({ lockers: data ?? [] });
    }

    if (action === "add_locker") {
      const { studentId, branchId, lockerNo, paymentMode, cashAmount, upiAmount, payLater } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data: lockerStudent } = await db.from("students").select("branch_id").eq("id", studentId).single();
      if (!lockerStudent || lockerStudent.branch_id !== branchId) return err("Student does not belong to this branch", 403);

      const { data: existing } = await db.from("lockers").select("id").eq("student_id", studentId).eq("is_active", true).maybeSingle();
      if (existing) return err("Student already has an active locker");

      const { data: branchRow } = await db.from("branches").select("locker_capacity").eq("id", branchId).single();
      const { count: usedLockers } = await db.from("lockers")
        .select("*", { count: "exact", head: true }).eq("branch_id", branchId).eq("is_active", true);
      if ((usedLockers ?? 0) >= (branchRow?.locker_capacity ?? 0)) return err("No lockers available at this branch");

      const { data: membership } = await db.from("memberships").select("end_date")
        .eq("student_id", studentId).eq("is_active", true).order("end_date", { ascending: false }).limit(1).maybeSingle();
      const today = todayISO();
      const endDate = membership?.end_date && membership.end_date > today ? membership.end_date : addMonths(today, 1);
      const daysRemaining = Math.max(1, Math.ceil((new Date(endDate + "T12:00:00").getTime() - new Date(today + "T12:00:00").getTime()) / 86_400_000));
      const proratedFee = Math.round((100 / 30) * daysRemaining);
      const deposit = 100;
      const totalDue = deposit + proratedFee;

      // Pay Later defers the whole thing — deposit included — into fee_due; nothing is
      // collected or recorded as a transaction at assignment time in that case.
      const amountPaid = payLater ? 0 : totalDue;
      const feeDue = payLater ? totalDue : 0;

      const { data: locker, error: lErr } = await db.from("lockers").insert({
        branch_id: branchId, student_id: studentId, locker_no: lockerNo,
        locker_due_date: endDate, deposit_amount: deposit, monthly_fee: 100,
        amount_paid: amountPaid, fee_due: feeDue,
      }).select("*").single();
      if (lErr) return dbErr(lErr);

      if (amountPaid > 0) {
        await insertPaymentTransactions(db, {
          student_id: studentId, branch_id: branchId, category: "locker",
          notes: `Locker: prorated ${daysRemaining}d rent (₹${proratedFee}) + deposit (₹${deposit})`,
          created_by_staff_id: staff.id,
        }, paymentMode, amountPaid, cashAmount, upiAmount);
      }

      await refreshStudentStatus(db, studentId);
      return json({ ok: true, locker, amountCharged: amountPaid, proratedFee, deposit, totalDue, daysRemaining, payLater: !!payLater });
    }

    // Preview for the Remove Locker confirmation — locker-only money, deliberately excludes
    // membership fee_due or any other pending balance the student might have.
    if (action === "get_locker_removal_summary") {
      const { lockerId } = payload;
      const { data: locker } = await db.from("lockers").select("*").eq("id", lockerId).single();
      if (!locker) return err("Locker not found");
      if (!requireBranch(staff, locker.branch_id)) return err("Branch access denied", 403);

      const rentDue = Number(locker.fee_due ?? 0);
      const depositRefund = locker.deposit_returned ? 0 : Number(locker.deposit_amount ?? 0);
      // Positive = still owed to the branch (rent exceeds the deposit that would offset it).
      // Negative = owed back to the student (deposit exceeds any pending rent).
      const netAmount = rentDue - depositRefund;
      return json({ lockerNo: locker.locker_no, rentDue, depositRefund, netAmount });
    }

    if (action === "remove_locker") {
      const { lockerId, paymentMode, cashAmount, upiAmount, withholdDeposit } = payload;
      const { data: locker } = await db.from("lockers").select("*").eq("id", lockerId).single();
      if (!locker) return err("Locker not found");
      if (!requireBranch(staff, locker.branch_id)) return err("Branch access denied", 403);

      // withholdDeposit forfeits the caution deposit instead of refunding it (e.g. the
      // locker was damaged) — the locker is still freed either way, just not paid back.
      const rentDue = Number(locker.fee_due ?? 0);
      const depositRefund = locker.deposit_returned || withholdDeposit ? 0 : Number(locker.deposit_amount ?? 0);
      const netAmount = rentDue - depositRefund;
      if (netAmount > 0 && !paymentMode) {
        return err(`Collect ₹${netAmount} before returning the locker. Choose a payment mode.`);
      }

      // Claim the locker first, conditional on it still being active: two Remove clicks
      // landing together both read deposit_returned=false above, and without this guard both
      // would pay the deposit out (same pattern as close/delete membership).
      const { data: releasedRows, error: relErr } = await db.from("lockers")
        .update({ is_active: false, fee_due: 0, deposit_returned: true })
        .eq("id", lockerId).eq("is_active", true).select("id");
      if (relErr) return dbErr(relErr);
      if (!releasedRows?.length) return err("This locker was already returned. Refresh the page.");

      if (netAmount > 0) {
        // Owed rent exceeds the deposit that would offset it — collect just the difference.
        await insertPaymentTransactions(db, {
          student_id: locker.student_id, branch_id: locker.branch_id, category: "locker",
          notes: `Locker removed: outstanding rent (₹${rentDue}) net of deposit (₹${depositRefund})`,
          created_by_staff_id: staff.id,
        }, paymentMode, netAmount, cashAmount, upiAmount);
      } else if (netAmount < 0) {
        // Deposit refund exceeds any owed rent — the branch owes the student the difference.
        await recordPayout(db, {
          student_id: locker.student_id, branch_id: locker.branch_id, payout_type: "locker_deposit",
          amount: -netAmount, notes: "Locker caution deposit returned (locker removed)",
          created_by_staff_id: staff.id,
        });
      }

      await refreshStudentStatus(db, locker.student_id);
      return json({ ok: true, rentDue, depositRefund, netAmount });
    }

    if (action === "update_locker_due_date") {
      const { lockerId, dueDate } = payload;
      if (!dueDate) return err("Due date is required");
      const { data: locker } = await db.from("lockers").select("branch_id, student_id").eq("id", lockerId).single();
      if (!locker) return err("Locker not found");
      if (!requireBranch(staff, locker.branch_id)) return err("Branch access denied", 403);

      await db.from("lockers").update({ locker_due_date: dueDate }).eq("id", lockerId);
      if (locker.student_id) await refreshStudentStatus(db, locker.student_id);
      return json({ ok: true });
    }

    // Reassigns which physical locker number is on record for this student (e.g. staff
    // typo'd the number when adding it, or the student is moved to a different locker) —
    // doesn't touch fee/due-date/deposit, purely a label swap onto a still-free number.
    if (action === "update_locker_number") {
      const { lockerId, lockerNo } = payload;
      if (!lockerNo) return err("Locker number is required");
      const { data: locker } = await db.from("lockers").select("*").eq("id", lockerId).single();
      if (!locker) return err("Locker not found");
      if (!requireBranch(staff, locker.branch_id)) return err("Branch access denied", 403);
      if (lockerNo === locker.locker_no) return err("That's already this locker's number");

      const { data: existing } = await db.from("lockers").select("id")
        .eq("branch_id", locker.branch_id).eq("locker_no", lockerNo).eq("is_active", true).maybeSingle();
      if (existing) return err(`Locker ${lockerNo} is already assigned to another student`);

      await db.from("lockers").update({ locker_no: lockerNo }).eq("id", lockerId);
      return json({ ok: true });
    }

    // ─── MEMBER CHECK-IN (attendance) ───
    if (action === "check_in_member") {
      const { branchId, studentId, deskId: passedDeskId, startTime: startTimeStr } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);

      const { data: student } = await db.from("students").select("*").eq("id", studentId).single();
      if (!student) return err("Student not found");

      const { data: membership } = await db.from("memberships").select("*")
        .eq("student_id", studentId).eq("is_active", true)
        .order("end_date", { ascending: false }).limit(1).maybeSingle();
      if (!membership) return err("No active membership found");
      if (membership.is_paused) return err("Membership is currently on hold");

      const today = todayISO();
      if (membership.start_date > today && !membership.renewed_from_membership_id) {
        return err(`Membership starts on ${formatDateDMY(membership.start_date)} . Check-in opens that day.`);
      }
      const isExpiredMembership = membership.end_date < today;
      if (isExpiredMembership) {
        const daysSinceExpiry = daysBetween(membership.end_date, today);
        if (daysSinceExpiry > MEMBERSHIP_GRACE_DAYS) {
          const dueAmount = Number(membership.fee_due);
          if (dueAmount > 0) {
            return err(`Membership expired ${daysSinceExpiry} days ago with ₹${dueAmount} unpaid, and the ${MEMBERSHIP_GRACE_DAYS}-day grace period is over. Clear the dues and renew before check-in.`);
          }
          return err(`Membership expired ${daysSinceExpiry} days ago and the ${MEMBERSHIP_GRACE_DAYS}-day grace period is over. Renew before check-in.`);
        }
      }

      // Can't check in twice at once — but a member CAN split their daily hour quota across
      // multiple sessions the same day (e.g. 3h morning + 3h evening on a 6h/day plan), as
      // long as they've checked out of the previous one first.
      const { data: activeToday } = await db.from("bookings").select("id")
        .eq("student_id", studentId)
        .in("booking_type", ["temporary", "permanent"])
        .eq("status", "active")
        .maybeSingle();
      if (activeToday) return err("This student is already checked in. Check them out first.");

      // Sum actual time already used today (completed sessions' real duration, since end_time
      // is stamped with the true checkout time) to figure out how much of the daily quota
      // remains for a possible additional split session. Keyed on start_time, not created_at:
      // a past day's attendance added from the profile today is created today, and counting
      // it here used to block the student's real check-in with "quota already used".
      const { data: todaysSessions } = await db.from("bookings").select("start_time, end_time")
        .eq("student_id", studentId)
        .in("booking_type", ["temporary", "permanent"])
        .eq("status", "completed")
        .gte("start_time", istDayStart(today))
        .lte("start_time", istDayEnd(today));
      const usedMinutesToday = (todaysSessions ?? []).reduce((sum: number, b: { start_time: string; end_time: string }) => {
        return sum + Math.max(0, (new Date(b.end_time).getTime() - new Date(b.start_time).getTime()) / 60_000);
      }, 0);
      // A custom-plan membership (hours_per_day_weekend set) gets a different daily quota
      // on Sat/Sun than on weekdays — everyone else's hours_per_day applies every day.
      const istDayOfWeek = new Date(Date.now() + IST_OFFSET_MS).getUTCDay();
      const isWeekendToday = istDayOfWeek === 0 || istDayOfWeek === 6;
      const effectiveHoursPerDay = isWeekendToday && membership.hours_per_day_weekend != null
        ? Number(membership.hours_per_day_weekend)
        : Number(membership.hours_per_day);

      const remainingMinutes = effectiveHoursPerDay * 60 - usedMinutesToday;
      if (remainingMinutes <= 0) {
        return err(`Daily quota of ${effectiveHoursPerDay}h has already been used today (split across earlier sessions).`);
      }

      // A member visiting a branch other than their registered home branch can't use their
      // home cabin (it physically doesn't exist here) — treat them as floating for the day.
      const isCrossBranchVisit = student.branch_id != null && student.branch_id !== branchId;
      const deskId = membership.category === "permanent" && !isCrossBranchVisit ? membership.desk_id : (passedDeskId ?? null);

      let desk = null;
      if (deskId) {
        const { data: d } = await db.from("desks").select("*").eq("id", deskId).eq("branch_id", branchId).single();
        if (!d) return err("Desk not found");
        if (membership.category !== "permanent" && d.status !== "free") return err("Selected desk is not available");
        desk = d;
      }

      // startTimeStr is a full UTC ISO string sent by the frontend after local→UTC conversion
      const checkInTime = startTimeStr ? new Date(startTimeStr).toISOString() : new Date().toISOString();
      const sessionHours = remainingMinutes / 60;
      const endTime = new Date(new Date(checkInTime).getTime() + remainingMinutes * 60_000).toISOString();
      const bookingType = membership.category === "permanent" ? "permanent" : "temporary";

      const { data: booking, error: bErr } = await db.from("bookings").insert({
        student_id: studentId, branch_id: branchId, desk_id: desk?.id ?? null,
        membership_id: membership.id, booking_type: bookingType,
        start_time: checkInTime, end_time: endTime,
        hours: sessionHours, scheduled_hours: sessionHours, amount: 0, status: "active",
        created_by_staff_id: staff.id,
      }).select("id").single();
      if (bErr) return err(openSessionMessage(bErr));

      // Update desk status if a desk was assigned
      if (desk) {
        if (membership.category === "permanent") {
          // Permanent cabin stays 'reserved' — just link the booking
          await db.from("desks").update({ current_booking_id: booking!.id }).eq("id", desk.id);
        } else {
          await db.from("desks").update({ status: "occupied", current_booking_id: booking!.id }).eq("id", desk.id);
        }
      }
      await db.from("students").update({
        total_visits: (student.total_visits ?? 0) + 1,
        updated_at: new Date().toISOString(),
      }).eq("id", studentId);

      // Intimate the student's home branch that they attended a different branch today.
      // The [cross_branch] tag lets the frontend's notification hook (useMessageAlerts)
      // recognize this as a distinct alert type — its own icon/title — instead of showing
      // up as an indistinguishable generic chat message.
      if (isCrossBranchVisit) {
        const { data: currentBranch } = await db.from("branches").select("name").eq("id", branchId).single();
        await db.from("messages").insert({
          branch_id: student.branch_id, sender_staff_id: staff.id, recipient_type: "staff",
          content: `[cross_branch] ${student.name} (home branch) checked in at ${currentBranch?.name ?? "another branch"} today.`,
        });
      }

      return json({
        ok: true, bookingId: booking!.id, deskLabel: desk?.label ?? null, endTime,
        expiredMembership: isExpiredMembership, crossBranchVisit: isCrossBranchVisit,
        sessionHours: Math.round(sessionHours * 100) / 100,
        isSplitSession: usedMinutesToday > 0,
      });
    }

    // Edit a student's attendance record (check-in time / check-out time / hours / status) —
    // corrects mistakes like a wrong check-in or checkout time punched in by staff. Available
    // to both staff (their own branch) and owner (any branch). If an explicit endTime is given
    // it wins (and hours is derived from the gap); otherwise hours (or the existing hours) is
    // used to derive the end time, same as before.
    if (action === "update_attendance") {
      const { bookingId, startTime, endTime, hours, status, scheduledHours } = payload;
      const { data: booking } = await db.from("bookings").select("*").eq("id", bookingId).single();
      if (!booking) return err("Attendance record not found");
      if (!requireBranch(staff, booking.branch_id)) return err("Branch access denied", 403);

      // The originally booked/allotted session length — a stable baseline for recomputing
      // overtime that survives repeated edits. Deliberately read from scheduled_hours, NOT
      // the mutable `hours` column: `hours` gets overwritten below with the actual total
      // duration, so on a *second* edit it would no longer reflect the true original session
      // length, silently corrupting the overtime baseline. scheduled_hours is set once at
      // booking creation and never touched again — except here: an explicit scheduledHours
      // in the payload is a deliberate staff correction (e.g. a row whose scheduled_hours
      // was itself corrupted before this baseline existed), the one legitimate way to change it.
      const originalBookedHours = scheduledHours !== undefined && scheduledHours !== null && scheduledHours !== ""
        ? Number(scheduledHours)
        : Number(booking.scheduled_hours ?? booking.hours ?? 0);

      const newStartTime = startTime ? new Date(startTime).toISOString() : booking.start_time;
      let newEndTime: string;
      let newHours: number;
      if (endTime) {
        newEndTime = new Date(endTime).toISOString();
        if (new Date(newEndTime).getTime() <= new Date(newStartTime).getTime()) {
          return err("Check-out time must be after check-in time");
        }
        newHours = Math.round(((new Date(newEndTime).getTime() - new Date(newStartTime).getTime()) / 3_600_000) * 100) / 100;
      } else {
        newHours = hours !== undefined && hours !== null && hours !== "" ? Number(hours) : Number(booking.hours ?? 0);
        // end_time carries every finished break (resume_session extends it), so rebuilding it
        // from start + hours alone would silently hand those break minutes back as study time.
        newEndTime = new Date(
          new Date(newStartTime).getTime() + newHours * 3_600_000 + Number(booking.total_pause_minutes ?? 0) * 60_000,
        ).toISOString();
      }
      const newStatus = status || booking.status;

      // Only a completed session has a real end to compare — an active one's end_time is
      // just the scheduled end, and its own overlap is already prevented by the one-active-
      // session rule at check-in.
      if (newStatus === "completed") {
        const clash = await findOverlappingSession(db, booking.student_id, newStartTime, newEndTime, bookingId);
        if (clash) {
          return err(clash.status === "active"
            ? `These times overlap the session they're checked into right now (since ${formatISTSession(clash.start_time)}).`
            : `These times overlap another attendance record (${formatISTSession(clash.start_time, clash.end_time)}). Adjust them so they don't overlap.`);
        }
      }

      await db.from("bookings").update({
        start_time: newStartTime, end_time: newEndTime, hours: newHours, status: newStatus,
        scheduled_hours: originalBookedHours,
      }).eq("id", bookingId);

      // Log the correction to the same Edit History a cabin/end-date edit shows up in — a
      // member session's start/end time only, since membership_edits.membership_id is
      // NOT NULL and a walk-in booking has none.
      if (booking.membership_id && (newStartTime !== booking.start_time || newEndTime !== booking.end_time)) {
        await db.from("membership_edits").insert({
          membership_id: booking.membership_id, student_id: booking.student_id, branch_id: booking.branch_id,
          edit_type: "attendance",
          old_value: JSON.stringify({ start: booking.start_time, end: booking.end_time }),
          new_value: JSON.stringify({ start: newStartTime, end: newEndTime }),
          changed_by_staff_id: staff.id,
        });
      }

      const hoursDelta = newHours - Number(booking.hours ?? 0);
      if (hoursDelta !== 0) {
        const { data: st } = await db.from("students").select("total_hours_studied").eq("id", booking.student_id).single();
        await db.from("students").update({
          total_hours_studied: Math.max(0, Number(st?.total_hours_studied ?? 0) + hoursDelta),
        }).eq("id", booking.student_id);
      }

      // Recompute overtime against the corrected times — scheduled end is derived from the
      // *original* booked length (not the just-recomputed total-duration newHours), same
      // basis checkout_booking used when it first logged this booking's overtime.
      let overtimeAlreadyBilled = false;
      if (booking.status === "completed" || newStatus === "completed") {
        const scheduledEndMs = new Date(newStartTime).getTime() + originalBookedHours * 3_600_000;
        const otMinutes = Math.max(0, Math.round((new Date(newEndTime).getTime() - scheduledEndMs) / 60_000));
        const isWalkinBooking = booking.booking_type === "walkin";

        // The 10-hour/₹100 cap is walk-in-only (total visit hours vs. total visit cost) — for
        // a member, bookedHoursForCap=0 makes the cap trigger purely on overtimeHours itself.
        const bookedHoursForCap = isWalkinBooking ? originalBookedHours : 0;
        const baseFee = isWalkinBooking ? Number(booking.amount) : 0;
        const isWalkinThreeHour = isWalkinBooking && originalBookedHours === 3;
        const { overtimeCharge } = computeOvertimeCharge(otMinutes, bookedHoursForCap, baseFee, isWalkinThreeHour);

        // .maybeSingle() would silently return nothing (not an error) if more than one row
        // ever matched — risking a duplicate insert on top of stale rows instead of updating
        // in place. Fetching as a list and taking the first is robust either way.
        if (isWalkinBooking) {
          // Every step here is checked: a failed lookup used to read as "no overtime row yet"
          // and insert a second charge, and a failed update/delete left the old amount in
          // Revenue while the attendance edit reported success.
          const { data: existingTxns, error: otLookupErr } = await db.from("transactions").select("id, amount")
            .eq("booking_id", bookingId).eq("category", "overtime").order("created_at", { ascending: true });
          if (otLookupErr) return err(`Attendance saved, but the overtime charge couldn't be checked. ${dbMessage(otLookupErr)}`, 500);
          const existingTxn = existingTxns?.[0];
          if (existingTxn) {
            const { error: otWriteErr } = overtimeCharge > 0
              ? await db.from("transactions").update({ amount: overtimeCharge }).eq("id", existingTxn.id)
              : await db.from("transactions").delete().eq("id", existingTxn.id);
            if (otWriteErr) return err(`Attendance saved, but the overtime charge couldn't be updated. ${dbMessage(otWriteErr)}`, 500);
          } else if (overtimeCharge > 0) {
            await recordTransaction(db, {
              student_id: booking.student_id, branch_id: booking.branch_id,
              booking_id: bookingId, category: "overtime", amount: overtimeCharge,
              payment_mode: booking.payment_mode ?? "cash",
              notes: "Overtime recomputed after editing attendance", created_by_staff_id: staff.id,
            });
          }

          // Keep the history row (added at checkout, see checkout_booking) in sync with the
          // same recomputed numbers — a walk-in's overtime money is always adjusted directly
          // above (no billed-money-already-changed-hands guard needed, unlike members), so
          // this just mirrors that same update/insert/delete.
          const { data: existingOtRows } = await db.from("overtime_sessions").select("id")
            .eq("booking_id", bookingId).order("created_at", { ascending: true });
          const existingOtRow = existingOtRows?.[0];
          if (existingOtRow) {
            if (otMinutes > OVERTIME_GRACE_MINUTES) {
              await db.from("overtime_sessions").update({
                overtime_minutes: otMinutes, billed_amount: overtimeCharge,
              }).eq("id", existingOtRow.id);
            } else {
              await db.from("overtime_sessions").delete().eq("id", existingOtRow.id);
            }
          } else if (otMinutes > OVERTIME_GRACE_MINUTES) {
            await db.from("overtime_sessions").insert({
              booking_id: bookingId, student_id: booking.student_id, membership_id: null,
              branch_id: booking.branch_id, overtime_minutes: otMinutes,
              session_date: todayISO(), billed_amount: overtimeCharge,
              billed_at: new Date().toISOString(),
            });
          }
        } else {
          const { data: existingRows } = await db.from("overtime_sessions").select("id, billed_at")
            .eq("booking_id", bookingId).order("created_at", { ascending: true });
          const existingRow = existingRows?.[0];
          if (existingRow) {
            if (existingRow.billed_at) {
              // Already collected/settled — leave the historical record alone rather than
              // rewrite money that's already changed hands; just flag it in the response.
              overtimeAlreadyBilled = true;
            } else if (otMinutes > OVERTIME_GRACE_MINUTES) {
              await db.from("overtime_sessions").update({
                overtime_minutes: otMinutes, billed_amount: overtimeCharge,
              }).eq("id", existingRow.id);
            } else {
              await db.from("overtime_sessions").delete().eq("id", existingRow.id);
            }
          } else if (otMinutes > OVERTIME_GRACE_MINUTES) {
            await db.from("overtime_sessions").insert({
              booking_id: bookingId, student_id: booking.student_id,
              membership_id: booking.membership_id ?? null, branch_id: booking.branch_id,
              overtime_minutes: otMinutes,
              session_date: todayISO(), billed_amount: overtimeCharge, billed_at: null,
            });
          }
        }
      }

      return json({ ok: true, overtimeAlreadyBilled });
    }

    // Record a past attendance the staff forgot to punch in at the time (e.g. "she came in
    // yesterday evening but nobody checked her in"). Bypasses the daily-quota/one-active-
    // session checks that live check-in enforces, since this is a deliberate manual
    // correction of the historical record, not a new live session.
    if (action === "add_attendance") {
      const { branchId, studentId, startTime, endTime } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      if (!startTime || !endTime) return err("Check-in and check-out time are required");
      const newStartTime = new Date(startTime).toISOString();
      const newEndTime = new Date(endTime).toISOString();
      if (new Date(newEndTime).getTime() <= new Date(newStartTime).getTime()) {
        return err("Check-out time must be after check-in time");
      }

      const clash = await findOverlappingSession(db, studentId, newStartTime, newEndTime);
      if (clash) {
        return err(clash.status === "active"
          ? `This overlaps the session they're checked into right now (since ${formatISTSession(clash.start_time)}). Check them out first, or pick a different time.`
          : `Attendance for ${formatISTSession(clash.start_time, clash.end_time)} is already recorded and overlaps this one. Edit that record instead of adding it again.`);
      }

      const { data: student } = await db.from("students").select("*").eq("id", studentId).single();
      if (!student) return err("Student not found");

      const { data: membership } = await db.from("memberships").select("*")
        .eq("student_id", studentId).eq("is_active", true)
        .order("end_date", { ascending: false }).limit(1).maybeSingle();
      if (!membership) return err("No active membership found");

      const hours = Math.round(((new Date(newEndTime).getTime() - new Date(newStartTime).getTime()) / 3_600_000) * 100) / 100;
      const bookingType = membership.category === "permanent" ? "permanent" : "temporary";
      const isCrossBranchVisit = student.branch_id != null && student.branch_id !== branchId;
      const deskId = membership.category === "permanent" && !isCrossBranchVisit ? membership.desk_id : null;

      // Overtime must always be measured against the student's actual plan allotment for
      // the day this session falls on, never the duration the staff member happened to type
      // in — otherwise a manually-added session's "scheduled hours" always equals its actual
      // hours and overtime silently never triggers.
      const attendanceDayOfWeek = new Date(new Date(newStartTime).getTime() + IST_OFFSET_MS).getUTCDay();
      const isWeekendAttendance = attendanceDayOfWeek === 0 || attendanceDayOfWeek === 6;
      const scheduledHours = isWeekendAttendance && membership.hours_per_day_weekend != null
        ? Number(membership.hours_per_day_weekend)
        : Number(membership.hours_per_day);

      const { data: booking, error: bErr } = await db.from("bookings").insert({
        student_id: studentId, branch_id: branchId, desk_id: deskId,
        membership_id: membership.id, booking_type: bookingType,
        start_time: newStartTime, end_time: newEndTime,
        hours, scheduled_hours: scheduledHours, amount: 0, status: "completed",
        created_by_staff_id: staff.id,
      }).select("id").single();
      if (bErr) return dbErr(bErr);

      await db.from("students").update({
        total_visits: (student.total_visits ?? 0) + 1,
        total_hours_studied: Number(student.total_hours_studied ?? 0) + hours,
        updated_at: new Date().toISOString(),
      }).eq("id", studentId);

      // Log overtime immediately (unbilled — Pay Later — since there's no live checkout
      // moment for a backfilled session to ask Pay Now/Later), same basis as a normal
      // checkout: scheduled end = check-in + the plan's actual allotment for that day.
      const scheduledEndMs = new Date(newStartTime).getTime() + scheduledHours * 3_600_000;
      const otMinutes = Math.max(0, Math.round((new Date(newEndTime).getTime() - scheduledEndMs) / 60_000));
      if (otMinutes > OVERTIME_GRACE_MINUTES) {
        const { overtimeCharge } = computeOvertimeCharge(otMinutes, 0, 0, false);
        await db.from("overtime_sessions").insert({
          booking_id: booking!.id, student_id: studentId,
          membership_id: membership.id, branch_id: branchId,
          overtime_minutes: otMinutes,
          session_date: toISTDateStr(newStartTime), billed_amount: overtimeCharge, billed_at: null,
        });
      }

      return json({ ok: true, bookingId: booking!.id });
    }

    // ─── PAUSE / RESUME MEMBERSHIP ───
    if (action === "pause_membership") {
      const { membershipId } = payload;
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      if (mem.is_paused) return err("Membership is already on hold");
      if (await hasOpenSession(db, mem.student_id)) {
        return err("This student is checked in. Check them out before putting the membership on hold.");
      }
      const pausedAtNow = new Date().toISOString();

      // A permanent member's cabin sits idle while they're on hold — free it up so it can
      // be assigned to someone else in the meantime, rather than reserving a seat nobody's
      // using. Resuming will require picking a cabin again (possibly a different one).
      const releasingDesk = mem.category === "permanent" && !!mem.desk_id;
      if (releasingDesk) {
        const { error: deskErr } = await db.from("desks").update({ status: "free", seat_type: "floating", assigned_student_id: null }).eq("id", mem.desk_id);
        if (deskErr) return dbErr(deskErr);
      }

      await db.from("memberships").update({
        is_paused: true, paused_at: pausedAtNow,
        ...(releasingDesk ? { desk_id: null, cabin_no: null } : {}),
      }).eq("id", membershipId);
      await db.from("membership_holds").insert({
        membership_id: membershipId, student_id: mem.student_id, branch_id: mem.branch_id,
        paused_at: pausedAtNow,
      });
      return json({ ok: true, deskReleased: releasingDesk });
    }

    if (action === "resume_membership") {
      const { membershipId, deskId } = payload;
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      if (!mem.is_paused) return err("Membership is not on hold");

      // Their old cabin was freed for reuse when they paused, so a permanent membership
      // needs a (possibly new) cabin picked before it can resume, to avoid two students
      // colliding on the same seat.
      let newDeskId = mem.desk_id;
      let newCabinNo = mem.cabin_no;
      if (mem.category === "permanent" && !mem.desk_id) {
        if (!deskId) return err("Select a cabin to resume this permanent membership");
        const { data: desk } = await db.from("desks").select("*").eq("id", deskId).eq("branch_id", mem.branch_id).single();
        if (!desk) return err("Cabin not found");
        if (desk.status !== "free") return err("Selected cabin is not available");
        if (!(await claimDesk(db, deskId, mem.student_id))) {
          return err("This cabin was just taken. Pick another one.");
        }
        newDeskId = deskId;
        newCabinNo = desk.label;
      }

      // Calendar-day difference (IST), not raw elapsed hours — pausing and resuming on the
      // same IST calendar day is 0 days paused, not a floored-up 1. Using millisecond
      // elapsed time here previously rounded any same-day hold up to a full day, extending
      // the membership by a day it never actually lost.
      const pausedDateStr = toISTDateStr(mem.paused_at);
      const daysPaused = Math.max(0, Math.round(
        (new Date(todayISO() + "T00:00:00Z").getTime() - new Date(pausedDateStr + "T00:00:00Z").getTime()) / 86_400_000,
      ));
      const newEndDate = addDays(mem.end_date, daysPaused);

      await db.from("memberships").update({
        is_paused: false, paused_at: null,
        hold_days: (mem.hold_days ?? 0) + daysPaused,
        end_date: newEndDate, desk_id: newDeskId, cabin_no: newCabinNo,
      }).eq("id", membershipId);
      await db.from("membership_holds")
        .update({ resumed_at: new Date().toISOString(), days_paused: daysPaused })
        .eq("membership_id", membershipId).is("resumed_at", null);
      return json({ ok: true, daysPaused, newEndDate, cabinNo: newCabinNo });
    }

    // ─── CHECKOUT ───
    if (action === "checkout_booking") {
      const { bookingId, overtimeMinutes, overtimePaymentMode, overtimePayNow, settleFoodNow, foodPassPaymentMode, actualEndTime } = payload;
      const { data: booking } = await db.from("bookings").select("*").eq("id", bookingId).single();
      if (!booking) return err("Booking not found");
      if (!requireBranch(staff, booking.branch_id)) return err("Branch access denied", 403);

      // Staff can correct the recorded checkout moment (e.g. they forgot to check someone
      // out promptly and the resulting overtime is really just their own delay, not the
      // student's) — see the "Correct checkout time" control in the checkout modal, which
      // recomputes overtimeMinutes client-side against this same value before submitting.
      // Falls back to "now" exactly as before when omitted. Can't be before the session
      // started; a future timestamp is allowed since staff correcting toward "later than I
      // clicked" is a legitimate case too (e.g. filling this in a few minutes after the fact).
      let stampedEndTime = new Date().toISOString();
      if (actualEndTime) {
        const parsed = new Date(actualEndTime);
        if (isNaN(parsed.getTime())) return err("Invalid checkout time");
        if (parsed.getTime() < new Date(booking.start_time).getTime()) {
          return err("Checkout time can't be before the session started");
        }
        stampedEndTime = parsed.toISOString();
      }
      // Checkout moves real money (overtime billing, Food Pass deduction, shortfall
      // collection) and stamps end_time, none of it idempotent — so a repeat submission
      // (double-click, retry on a slow network, two staff on two devices) would charge
      // everything twice and rewrite the recorded session length. Only an open session
      // can be checked out; every comparable action guards its state the same way.
      if (booking.status !== "active") {
        return err("This session has already been checked out.");
      }

      const isMember = booking.booking_type !== "walkin";
      const FOOD_CARRY_DAYS = 3;

      // A Food Pass holder never pays cash for food at checkout — any bill still marked
      // unpaid (e.g. from before the pass existed) is deducted from the pass automatically.
      const { data: foodPass } = isMember
        ? await db.from("food_passes").select("*").eq("student_id", booking.student_id).maybeSingle()
        : { data: null };

      // A Food Pass balance is never allowed to end a session negative — ordering food
      // against an insufficient balance gets one grace window (skippable at order time),
      // but by checkout the shortfall must be collected, no skip option this time. Checked
      // before any mutation below so a "needs collection" response leaves nothing half-done.
      let passUnpaidBillIds: string[] = [];
      let foodPassNewBalance = 0;
      let foodPassShortfall = 0;
      if (foodPass) {
        const { data: passUnpaidBills } = await db.from("food_bills").select("id, total")
          .eq("student_id", booking.student_id).eq("paid", false);
        passUnpaidBillIds = (passUnpaidBills ?? []).map((b: { id: string }) => b.id);
        const passTotal = (passUnpaidBills ?? []).reduce((s: number, b: { total: number }) => s + Number(b.total), 0);
        const resultingBalance = Number(foodPass.balance) - passTotal;
        if (resultingBalance < 0) {
          foodPassShortfall = -resultingBalance;
          if (!foodPassPaymentMode) {
            return json({ needsFoodPassCollection: true, shortfall: foodPassShortfall });
          }
          // The shortfall is collected as cash/UPI below, so the pass itself settles at 0
          // rather than carrying a negative balance forward.
          foodPassNewBalance = 0;
        } else {
          foodPassNewBalance = resultingBalance;
        }
      }

      // Membership students without a pass can carry an unpaid food bill for up to 3 days
      // across sessions — check by student, not just this booking, since each day is a new booking.
      // Skipped entirely when staff opted to settle the food bill now (settleFoodNow): that
      // path pays it off below regardless of age, so the age check would otherwise block a
      // checkout that's about to resolve the exact debt it's complaining about.
      const { data: memberUnpaidBills } = isMember && !foodPass && !settleFoodNow
        ? await db.from("food_bills").select("id, total, created_at").eq("student_id", booking.student_id).eq("paid", false)
        : { data: null };
      if (memberUnpaidBills?.length) {
        const cutoff = Date.now() - FOOD_CARRY_DAYS * 86_400_000;
        const overdue = memberUnpaidBills.filter(b => new Date(b.created_at).getTime() < cutoff);
        if (overdue.length) {
          const overdueTotal = overdue.reduce((s, b) => s + Number(b.total), 0);
          return err(`Food bill of ₹${overdueTotal} is more than ${FOOD_CARRY_DAYS} days old. Settle it before checkout.`);
        }
      }

      // end_time was only ever the *scheduled* end time set at check-in — record the real
      // checkout time here so attendance history (and anything reading end_time) is accurate,
      // especially when the student stayed into overtime.
      // This conditional update is the real double-checkout guard: the status check above
      // is a separate read, so two submissions landing together could both pass it and both
      // bill food/overtime. Only one request can flip active → completed; the other gets no
      // row back and stops here, before any money moves.
      const { data: closedRows, error: closeErr } = await db.from("bookings").update({
        status: "completed", end_time: stampedEndTime,
        is_paused: false, paused_at: null, total_pause_minutes: 0,
      }).eq("id", bookingId).eq("status", "active").select("id");
      if (closeErr) return dbErr(closeErr);
      if (!closedRows?.length) return err("This session has already been checked out.");

      if (booking.desk_id) {
        const { data: desk } = await db.from("desks").select("seat_type").eq("id", booking.desk_id).single();
        if (desk?.seat_type === "floating") {
          await db.from("desks").update({ status: "free", current_booking_id: null }).eq("id", booking.desk_id);
        } else {
          await db.from("desks").update({ current_booking_id: null }).eq("id", booking.desk_id);
        }
      }

      if (foodPass) {
        // Deduct straight from the pass — no cash prompt, no 3-day rule (that's only for
        // students without a pass). Any shortfall was already gated above: if it would've
        // gone negative, foodPassPaymentMode is guaranteed to be set here, so the balance
        // is topped up by exactly that much in the same breath — it can never end negative.
        if (passUnpaidBillIds.length) {
          await db.from("food_passes").update({
            balance: foodPassNewBalance, updated_at: new Date().toISOString(),
          }).eq("id", foodPass.id);
          for (const billId of passUnpaidBillIds) {
            await db.from("food_bills").update({ paid: true, payment_mode: "other" }).eq("id", billId);
          }
        }
        if (foodPassShortfall > 0) {
          await recordTransaction(db, {
            student_id: booking.student_id, branch_id: booking.branch_id,
            category: "food", amount: foodPassShortfall, payment_mode: foodPassPaymentMode,
            notes: "Food Pass shortfall collected at checkout", created_by_staff_id: staff.id,
          });
        }
      } else {
        // Walk-ins always settle unpaid food at checkout (no carry-forward concept — the
        // session ends here). Members only settle now if staff explicitly chose to collect it
        // (settleFoodNow); otherwise it carries forward within the 3-day window checked above.
        const unpaidBillsQuery = isMember
          ? db.from("food_bills").select("id, total").eq("student_id", booking.student_id).eq("paid", false)
          : db.from("food_bills").select("id, total").eq("booking_id", bookingId).eq("paid", false);
        const shouldSettleNow = !isMember || settleFoodNow;
        const { data: unpaidBills } = shouldSettleNow ? await unpaidBillsQuery : { data: null };
        if (unpaidBills?.length) {
          const settleMode = overtimePaymentMode ?? booking.payment_mode ?? "cash";
          for (const bill of unpaidBills) {
            await db.from("food_bills").update({ paid: true, payment_mode: settleMode }).eq("id", bill.id);
            await recordTransaction(db, {
              student_id: booking.student_id, branch_id: booking.branch_id,
              food_bill_id: bill.id, category: "food", amount: bill.total,
              payment_mode: settleMode, created_by_staff_id: staff.id,
            });
          }
        }
      }

      const otMinutes = Number(overtimeMinutes) || 0;

      if (otMinutes > 0) {
        if (booking.booking_type === "walkin") {
          const bookedHours = Number(booking.scheduled_hours ?? booking.hours) || 1;
          const baseFee = Number(booking.amount);
          const isWalkinThreeHour = bookedHours === 3;
          const { overtimeHours, overtimeCharge } = computeOvertimeCharge(otMinutes, bookedHours, baseFee, isWalkinThreeHour);
          if (overtimeHours > 0) {
            // A walk-in has no "Pay Later" concept — the charge is collected immediately
            // as part of checkout below, so this row is recorded already-billed. It exists
            // purely so the student's profile shows the same Overtime History table a
            // member gets; it was never used for walk-in billing itself (that's the
            // transactions insert), so adding it doesn't change how/when money moves.
            await db.from("overtime_sessions").insert({
              booking_id: bookingId, student_id: booking.student_id, membership_id: null,
              branch_id: booking.branch_id, overtime_minutes: otMinutes,
              session_date: todayISO(), billed_amount: overtimeCharge,
              billed_at: new Date().toISOString(),
            });
          }
          if (overtimeCharge > 0) {
            await recordTransaction(db, {
              student_id: booking.student_id, branch_id: booking.branch_id,
              booking_id: bookingId, category: "overtime",
              amount: overtimeCharge,
              payment_mode: overtimePaymentMode ?? booking.payment_mode ?? "cash",
              notes: `${otMinutes}m overtime, flat-rate billed`,
              created_by_staff_id: staff.id,
            });
          }
        } else {
          // Member overtime is always logged (hours + computed amount) regardless of the
          // Pay Now / Pay Later choice, so the record exists either way. Pay Now settles it
          // immediately (billed_at set, transaction recorded today); Pay Later leaves it
          // unbilled — exactly as before this feature — to be picked up at the membership's
          // next renewal/closure settlement instead of today's bill.
          // The 10-hour/₹100 cap is walk-in-only (total visit hours vs. total visit cost) —
          // for a member there's no per-visit "total cost" to cap, so bookedHours=0 here makes
          // the cap trigger purely on overtimeHours itself reaching 10.
          const { overtimeHours, overtimeCharge } = computeOvertimeCharge(otMinutes, 0, 0, false);
          if (overtimeHours > 0) {
            const payNow = !!overtimePayNow;
            await db.from("overtime_sessions").insert({
              booking_id: bookingId,
              student_id: booking.student_id,
              membership_id: booking.membership_id ?? null,
              branch_id: booking.branch_id,
              overtime_minutes: otMinutes,
              session_date: todayISO(),
              billed_amount: overtimeCharge,
              billed_at: payNow ? new Date().toISOString() : null,
            });
            if (payNow && overtimeCharge > 0) {
              await recordTransaction(db, {
                student_id: booking.student_id, branch_id: booking.branch_id,
                booking_id: bookingId, category: "overtime",
                amount: overtimeCharge, payment_mode: overtimePaymentMode ?? "cash",
                notes: `${otMinutes}m overtime, flat-rate billed`, created_by_staff_id: staff.id,
              });
            }
          }
        }
      }

      return json({ ok: true });
    }

    // ─── STUDENTS LIST (spreadsheet view) ───
    if (action === "list_students") {
      const { branchId, allBranches } = payload;
      let branchIds: string[];
      if (allBranches) {
        if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
        const branchesList = (await activeBranches(db)).map(({ id }) => ({ id }));
        branchIds = (branchesList ?? []).map(b => b.id);
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        branchIds = [branchId];
      }

      return json({ students: await studentRows(db, branchIds) });
    }

    // ─── Students list, one page at a time (2b-C) ───
    // The Students page used to download every student and filter, sort and count them in
    // the browser. It now asks for one page (50 by default): the same filter and sort rules
    // run here, on the same rows list_students builds. export_students returns every row
    // that passes the filters, for the spreadsheet download only.
    if (action === "list_students_page" || action === "export_students") {
      const { branchId, allBranches } = payload;
      let branchIds: string[];
      if (allBranches) {
        if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
        branchIds = (await activeBranches(db)).map(({ id }) => id);
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        branchIds = [branchId];
      }
      // Migration 055: the database returns only the page (filters, search, sort, totals and
      // per-branch counts in SQL), so no worker loads the whole student list. The JavaScript
      // path below is the previous method, kept only for a database without 055.
      const sp = await db.rpc("students_page", {
        p_branch_ids: branchIds, p_combined: !!allBranches, p_today: todayISO(),
        p_search: String(payload.search ?? ""), p_status: payload.statusFilter ?? (allBranches ? "" : "active"),
        p_course: payload.courseFilter ?? "", p_filters: payload.filters ?? {},
        p_sort_key: payload.sortKey ?? "sNo", p_sort_dir: payload.sortDir ?? "asc", p_branch_name: payload.branchName ?? null,
        p_page: Math.floor(Number(payload.page) || 1), p_page_size: Math.floor(Number(payload.pageSize) || 50),
        p_export: action === "export_students",
      });
      if (!sp.error && sp.data) return json(sp.data);
      if (sp.error && sp.error.code !== "PGRST202") return dbErr(sp.error, 500);
      console.error("students_page unavailable (migration 055 missing), building the list in the worker");
      const all = await studentRows(db, branchIds);
      const view = allBranches ? filterCombinedStudents(all, payload) : filterSortStudents(all, payload);
      if (action === "export_students") return json({ students: view.rows, totalAll: all.length });
      const pageSize = Math.min(200, Math.max(1, Number(payload.pageSize) || 50));
      const pages = Math.max(1, Math.ceil(view.rows.length / pageSize));
      const page = Math.min(pages, Math.max(1, Number(payload.page) || 1));
      return json({
        rows: view.rows.slice((page - 1) * pageSize, page * pageSize),
        total: view.rows.length, totalAll: all.length, page, pages, pageSize,
        courses: view.courses, branchCounts: view.branchCounts,
      });
    }

    if (action === "get_student_profile") {
      const { studentId } = payload;
      const { data: student } = await db.from("students").select("*").eq("id", studentId).single();
      if (!student) return err("Student not found");
      if (!requireBranch(staff, student.branch_id)) return err("Branch access denied", 403);

      const { data: memberships } = await db.from("memberships").select("*").eq("student_id", studentId).order("created_at", { ascending: false });
      // 100, not 50: the WhatsApp study report reads its 21-day window from this list, and a
      // student with a few sessions a day would otherwise push the oldest days off the end.
      const { data: bookings } = await db.from("bookings").select("*, desks!desk_id(label)").eq("student_id", studentId).order("created_at", { ascending: false }).limit(100);
      const { data: transactions } = await db.from("transactions").select("*").eq("student_id", studentId).order("created_at", { ascending: false }).limit(50);
      const { data: locker } = await db.from("lockers").select("*").eq("student_id", studentId).eq("is_active", true).maybeSingle();
      const { data: overtimeSessions } = await db.from("overtime_sessions").select("*").eq("student_id", studentId).order("session_date", { ascending: false }).limit(50);
      const { data: holds } = await db.from("membership_holds").select("*").eq("student_id", studentId).order("paused_at", { ascending: false }).limit(50);
      const { data: discounts } = await db.from("membership_discounts").select("*, staff(display_name, username)").eq("student_id", studentId).order("created_at", { ascending: false }).limit(50);
      const { data: cashbacksRaw } = await db.from("cashbacks").select("*, staff:granted_by_staff_id(display_name, username)").eq("student_id", studentId).order("created_at", { ascending: false }).limit(50);
      const { data: planChanges } = await db.from("membership_plan_changes").select("*, staff:changed_by_staff_id(display_name, username)").eq("student_id", studentId).order("created_at", { ascending: false }).limit(50);
      const { data: edits } = await db.from("membership_edits").select("*, staff:changed_by_staff_id(display_name, username)").eq("student_id", studentId).order("created_at", { ascending: false }).limit(50);

      // Percent-type cashbacks that are still pending have no fixed rupee value yet — same
      // estimate as the Students page Cashback tab, off this student's current active
      // membership (monthly_fee * months_paid), so the Value column can show it alongside
      // the raw percentage instead of just "5%" with no sense of what that's actually worth.
      const activeMemForCashback = (memberships ?? []).find((m: { is_active: boolean }) => m.is_active);
      const cashbacks = (cashbacksRaw ?? []).map((c: Record<string, unknown>) => {
        let estimatedAmount = null;
        if (c.cashback_type === "fixed") {
          estimatedAmount = Number(c.cashback_value);
        } else if (c.status === "pending") {
          if (activeMemForCashback) {
            estimatedAmount = Number(activeMemForCashback.monthly_fee) * Number(activeMemForCashback.months_paid) * (Number(c.cashback_value) / 100);
          }
        } else {
          estimatedAmount = c.redeemed_amount != null ? Number(c.redeemed_amount) : null;
        }
        return { ...c, estimatedAmount };
      });

      // Same live status the Students list shows (computeStudentStatus), not the stored
      // column — which only refreshes on some events and so drifts (e.g. a locker added to
      // a walk-in, or a membership lapsing overnight).
      const liveStatus = computeStudentStatus(activeMemForCashback, locker, todayISO());

      // What renew_membership will add/apply, uncapped — the history lists above stop at 50
      // rows, so a renewal total built from them could miss an older unbilled overtime row
      // or pending cashback and then disagree with the amount actually charged.
      const [unbilledOvertime, pendingCashbacks] = await Promise.all([
        fetchAllRows<{ billed_amount: number | null }>(() => db.from("overtime_sessions").select("billed_amount")
          .eq("student_id", studentId).is("billed_at", null).eq("excluded", false).order("id")),
        fetchAllRows<{ cashback_type: string; cashback_value: number }>(() => db.from("cashbacks").select("cashback_type, cashback_value")
          .eq("student_id", studentId).eq("status", "pending").order("id")),
      ]);
      const unbilledOvertimeDue = unbilledOvertime.reduce((sum, o) => sum + Number(o.billed_amount ?? 0), 0);

      return json({
        student: { ...student, status: liveStatus }, memberships, bookings, transactions, locker,
        overtimeSessions: overtimeSessions ?? [], holds: holds ?? [], discounts: discounts ?? [],
        cashbacks, planChanges: planChanges ?? [], edits: edits ?? [],
        unbilledOvertimeDue, pendingCashbacks,
      });
    }

    // Edit a student's personal details from their profile — any staff role, limited to
    // their own branch (owner/admin: any branch). Only identity/contact fields: status,
    // branch (Transfer Branch), counters and membership data all have their own flows.
    if (action === "update_student_details") {
      const { studentId, name, phone, emergencyContact, course, referralSource } = payload;
      const { data: student } = await db.from("students").select("id, branch_id").eq("id", studentId).maybeSingle();
      if (!student) return err("Student not found");
      if (!requireBranch(staff, student.branch_id)) return err("Branch access denied", 403);

      const cleanName = String(name ?? "").trim();
      const cleanPhone = String(phone ?? "").trim();
      const cleanEmergency = String(emergencyContact ?? "").trim();
      const cleanCourse = String(course ?? "").trim();
      if (!cleanName) return err("Name is required");
      if (!/^\d{10}$/.test(cleanPhone)) return err("Phone must be a 10 digit number");
      // Optional so walk-ins (who never gave one) can still be edited, but if present it
      // follows the registration rules.
      if (cleanEmergency && !/^\d{10}$/.test(cleanEmergency)) return err("Emergency contact must be a 10 digit phone number");
      if (cleanEmergency && cleanEmergency === cleanPhone) return err("Emergency contact cannot be the same as the primary phone number");
      const validReferrals = ["google_search", "instagram", "word_of_mouth", "flex", "ai_platform"];
      if (referralSource && !validReferrals.includes(referralSource)) return err("Invalid referral source");

      // Phone is the unique key used to recognise returning students and walk-ins, so it
      // can't collide with anyone else's (friendly message instead of the DB unique error).
      const { data: phoneOwner } = await db.from("students").select("id, name").eq("phone", cleanPhone).neq("id", studentId).maybeSingle();
      if (phoneOwner) return err(`Phone ${cleanPhone} already belongs to another student (${phoneOwner.name})`);

      const { data: updated, error: upErr } = await db.from("students").update({
        name: cleanName, phone: cleanPhone,
        emergency_contact: cleanEmergency || null,
        course: cleanCourse || null,
        referral_source: referralSource || null,
        updated_at: new Date().toISOString(),
      }).eq("id", studentId).select("*").single();
      if (upErr) {
        if (upErr.code === "23505") return err(`Phone ${cleanPhone} already belongs to another student`);
        return dbErr(upErr);
      }
      return json({ ok: true, student: updated });
    }

    // Owner-only: permanently move a student (and their active membership) to a
    // different branch. A permanent-cabin desk is physically tied to its old branch, so
    // it's released there rather than dragged along — a permanent member must be handed
    // a specific free desk at the destination branch instead, and the transfer is refused
    // outright if none are available, rather than silently leaving them without a seat.
    if (action === "transfer_student_branch") {
      const { studentId, newBranchId, deskId } = payload;
      if (!studentId || !newBranchId) return err("Student and destination branch are required");

      const { data: student } = await db.from("students").select("id, branch_id").eq("id", studentId).single();
      if (!student) return err("Student not found");
      if (student.branch_id === newBranchId) return err("Student is already at this branch");
      // Staff can transfer, but only students who are currently at their own branch — they
      // can't reach into another branch and move someone out of it. Owners are unrestricted.
      if (!requireBranch(staff, student.branch_id!)) return err("Branch access denied", 403);

      const { data: newBranch } = await db.from("branches").select("id").eq("id", newBranchId).eq("is_active", true).maybeSingle();
      if (!newBranch) return err("Destination branch not found");

      if (await hasOpenSession(db, studentId)) {
        return err("This student is checked in. Check them out before transferring them to another branch.");
      }

      const { data: activeMem } = await db.from("memberships").select("id, desk_id, category").eq("student_id", studentId).eq("is_active", true).maybeSingle();

      let newDesk: { id: string; label: string } | null = null;
      if (activeMem?.category === "permanent") {
        if (!deskId) return err("Select a cabin at the destination branch");
        const { data: desk } = await db.from("desks").select("id, label, status").eq("id", deskId).eq("branch_id", newBranchId).maybeSingle();
        if (!desk) return err("Cabin not found at the destination branch");
        if (desk.status !== "free") return err("This cabin is no longer free. Pick another one.");
        newDesk = desk;
      }

      // Claim the destination cabin BEFORE releasing the current one: if the claim loses a
      // race, the student keeps the seat they already had instead of ending up with none.
      if (newDesk && !(await claimDesk(db, newDesk.id, studentId))) {
        return err("This cabin at the new branch was just taken. Pick another one.");
      }
      if (activeMem?.desk_id) {
        const { error: releaseErr } = await db.from("desks").update({ status: "free", seat_type: "floating", assigned_student_id: null }).eq("id", activeMem.desk_id);
        if (releaseErr) return dbErr(releaseErr);
      }
      if (activeMem) {
        const { error: memErr } = await db.from("memberships").update({
          branch_id: newBranchId,
          desk_id: newDesk?.id ?? null, cabin_no: newDesk?.label ?? null,
          seat_type: newDesk ? "fixed" : activeMem.category === "permanent" ? "floating" : undefined,
        }).eq("id", activeMem.id);
        if (memErr) return dbErr(memErr);
      }

      // A locker is physically tied to its branch, so it's surrendered on transfer. That's a
      // real settlement, not a silent flag flip: any unpaid rent is carried onto the
      // membership's fee_due (so it's still collected rather than vanishing), and the caution
      // deposit is genuinely refunded via a payouts row — previously this line just marked
      // deposit_returned = true with no money moving and wrote off pending rent entirely.
      const { data: transferLocker } = await db.from("lockers").select("*")
        .eq("student_id", studentId).eq("is_active", true).maybeSingle();
      let lockerRentCarried = 0;
      let lockerDepositRefunded = 0;
      if (transferLocker) {
        lockerRentCarried = Number(transferLocker.fee_due ?? 0);
        lockerDepositRefunded = transferLocker.deposit_returned ? 0 : Number(transferLocker.deposit_amount ?? 0);

        await db.from("lockers").update({ is_active: false, fee_due: 0, deposit_returned: true })
          .eq("id", transferLocker.id);

        if (lockerDepositRefunded > 0) {
          await recordPayout(db, {
            student_id: studentId, branch_id: transferLocker.branch_id, payout_type: "locker_deposit",
            amount: lockerDepositRefunded, notes: "Locker caution deposit returned (student transferred branch)",
            created_by_staff_id: staff.id,
          });
        }
        if (lockerRentCarried > 0 && activeMem) {
          const { data: memRow } = await db.from("memberships").select("fee_due").eq("id", activeMem.id).single();
          await db.from("memberships")
            .update({ fee_due: Number(memRow?.fee_due ?? 0) + lockerRentCarried })
            .eq("id", activeMem.id);
        }
      }

      const { error } = await db.from("students").update({ branch_id: newBranchId }).eq("id", studentId);
      if (error) return dbErr(error);

      return json({ ok: true, lockerRentCarried, lockerDepositRefunded });
    }

    // One-off owner-triggered repair for rows written before the addMonths/addDays
    // timezone fix and the switch to an inclusive-end billing convention — recomputes
    // end_date/due_date purely from each membership's own start_date, months_paid and
    // accumulated hold_days (the source-of-truth fields, which were never wrong), so
    // it's safe to run more than once and only touches rows that actually drifted.
    if (action === "fix_membership_dates") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      // Every membership ever made — unpaged, this repair silently stopped at the first 1000.
      const { data: memberships } = await allRows(() => db.from("memberships")
        .select("id, start_date, months_paid, hold_days, end_date, due_date"));
      let fixed = 0;
      for (const m of memberships ?? []) {
        const correctEndDate = addDays(endDateForMonths(m.start_date, m.months_paid), m.hold_days ?? 0);
        const correctDueDate = addDays(endDateForMonths(m.start_date, 1), 1);
        if (correctEndDate !== m.end_date || correctDueDate !== m.due_date) {
          await db.from("memberships").update({ end_date: correctEndDate, due_date: correctDueDate }).eq("id", m.id);
          fixed++;
        }
      }
      return json({ ok: true, checked: (memberships ?? []).length, fixed });
    }

    // One-off owner-triggered repair for Food Pass balances left negative by orders placed
    // before the "never go negative" fix was deployed — that fix only stops *new* orders
    // from overdrawing the pass, it doesn't retroactively correct a balance a pre-fix order
    // already pushed below zero. For each negative balance, the shortfall is converted into
    // a proper unpaid food_bills row (so it's still owed and gets compulsorily collected at
    // the student's next checkout, same as any other shortfall) and the balance is reset to
    // 0. Safe to run more than once — it only touches rows still sitting below zero.
    if (action === "fix_negative_food_pass_balances") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { data: passes } = await allRows(() => db.from("food_passes").select("*").lt("balance", 0));
      let fixed = 0;
      for (const p of passes ?? []) {
        const shortfall = -Number(p.balance);
        await db.from("food_bills").insert({
          branch_id: p.branch_id, student_id: p.student_id,
          subtotal: shortfall, total: shortfall, payment_mode: null, paid: false,
          created_by_staff_id: staff.id,
        });
        await db.from("food_passes").update({ balance: 0, updated_at: new Date().toISOString() }).eq("id", p.id);
        fixed++;
      }
      return json({ ok: true, checked: (passes ?? []).length, fixed });
    }

    if (action === "get_top_students") {
      const { branchId, sortBy, period } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);

      if (period === "month") {
        // First of the current IST month (todayISO() is already IST), not the server's UTC month.
        const monthStart = `${todayISO().slice(0, 7)}-01`;
        // Sessions that happened this month (start_time) — not rows typed in this month, which
        // would credit a backfilled last-month session to this month's leaderboard.
        // Counted and ranked by the database (migration 053): a month of one branch's
        // sessions passes 1000 rows easily. Paged rows are the fallback without 053.
        const col = sortBy === "hours" ? "hours" : "visits";
        let rows: { id: string; name: string; phone: string; course: string | null; total_visits: number; total_hours_studied: number }[];
        const top = await db.rpc("report_top_students", { p_branch: branchId, p_from: istDayStart(monthStart), p_sort: col, p_limit: 20 });
        if (!top.error && Array.isArray(top.data)) {
          rows = top.data.map((r: { id: string; name: string; phone: string; course: string | null; total_visits: number; total_hours_studied: number }) =>
            ({ ...r, total_visits: Number(r.total_visits), total_hours_studied: Number(r.total_hours_studied) }));
        } else {
          console.error("report_top_students unavailable, counting rows instead:", top.error?.message);
          const { data: bookings } = await allRows(() => db.from("bookings")
            .select("student_id, hours, students(id, name, phone, course)")
            .eq("branch_id", branchId).gte("start_time", istDayStart(monthStart)));
          const byStudent = new Map<string, { id: string; name: string; phone: string; course: string | null; visits: number; hours: number }>();
          for (const b of bookings ?? []) {
            const s = b.students as unknown as { id: string; name: string; phone: string; course: string | null } | null;
            if (!s) continue;
            const row = byStudent.get(s.id) ?? { id: s.id, name: s.name, phone: s.phone, course: s.course, visits: 0, hours: 0 };
            row.visits += 1;
            row.hours += Number(b.hours ?? 0);
            byStudent.set(s.id, row);
          }
          rows = [...byStudent.values()].sort((a, b) => b[col] - a[col]).slice(0, 20)
            .map(r => ({ id: r.id, name: r.name, phone: r.phone, course: r.course, total_visits: r.visits, total_hours_studied: r.hours }));
        }
        const { data: activeMemStudents } = rows.length
          // paging-ok: at most 20 students (the top-20 list)
          ? await db.from("memberships").select("student_id").in("student_id", rows.map(r => r.id)).eq("is_active", true)
          : { data: [] as { student_id: string }[] };
        const memberIds = new Set((activeMemStudents ?? []).map((m: { student_id: string }) => m.student_id));
        return json({ students: rows.map(r => ({ ...r, is_member: memberIds.has(r.id) })) });
      }

      const col = sortBy === "hours" ? "total_hours_studied" : "total_visits";
      const { data } = await db.from("students").select("id, name, phone, total_visits, total_hours_studied, loyalty_tag, course")
        .eq("branch_id", branchId).order(col, { ascending: false }).limit(20);
      const { data: activeMemStudents } = data?.length
        // paging-ok: at most 20 students (the top-20 list)
        ? await db.from("memberships").select("student_id").in("student_id", data.map((r: { id: string }) => r.id)).eq("is_active", true)
        : { data: [] as { student_id: string }[] };
      const memberIds = new Set((activeMemStudents ?? []).map((m: { student_id: string }) => m.student_id));
      return json({ students: (data ?? []).map((r: { id: string }) => ({ ...r, is_member: memberIds.has(r.id) })) });
    }

    if (action === "record_payment") {
      const { membershipId, amount, paymentMode, cashAmount, upiAmount } = payload;
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);

      // An amount is only ever meaningful against a real outstanding balance. Without these
      // guards a typo'd overpayment was clamped away silently (recorded as revenue but
      // credited to nothing), and a negative amount would *increase* what's owed while
      // filing a negative transaction. Same positive-amount rule the Food Pass top-up,
      // locker, and cashback actions already enforce.
      const payAmount = Number(amount);
      const currentDue = Number(mem.fee_due ?? 0);
      if (!(payAmount > 0)) return err("Payment amount must be greater than 0");
      if (currentDue <= 0) return err("This membership has no pending dues.");
      if (payAmount > currentDue) {
        return err(`The payment is more than the pending ₹${currentDue}. Collect at most that amount.`);
      }

      const tx = await moneyTx(db, "money_record_payment", {
        p_membership: membershipId, p_branch: mem.branch_id, p_staff: staff.id, p_amount: payAmount,
        p_mode: paymentMode ?? null, p_cash: Number(cashAmount) || 0, p_upi: Number(upiAmount) || 0,
      });
      if (tx) {
        if (tx.fail) return tx.fail;
        await refreshStudentStatus(db, mem.student_id);
        return json({ ok: true });
      }

      const newDue = Math.max(currentDue - payAmount, 0);
      // Only push the due date forward once the balance is fully cleared — otherwise a
      // partial payment would make a still-overdue membership vanish from overdue views.
      const newDueDate = newDue === 0 ? addMonths(mem.due_date, 1) : mem.due_date;
      await db.from("memberships").update({
        fee_due: newDue, due_date: newDueDate, total_paid: Number(mem.total_paid) + payAmount,
      }).eq("id", membershipId);

      await insertPaymentTransactions(db, {
        student_id: mem.student_id, branch_id: mem.branch_id, membership_id: membershipId,
        category: "membership", created_by_staff_id: staff.id,
      }, paymentMode, payAmount, cashAmount, upiAmount);

      if (newDue === 0) {
        await db.from("alerts").update({ status: "resolved" }).eq("student_id", mem.student_id).eq("alert_type", "payment_due").eq("status", "pending");
      }
      await refreshStudentStatus(db, mem.student_id);
      return json({ ok: true });
    }

    // Owner-only: reward a loyal/high-hours student by knocking a % or fixed ₹ amount
    // off their currently pending membership fee. No money changes hands — this only
    // reduces fee_due — so it's tracked in its own audited table, not `transactions`.
    if (action === "apply_loyalty_discount") {
      const { membershipId, discountType, discountValue, remarks } = payload;
      if (!["percent", "fixed"].includes(discountType)) return err("Invalid discount type");
      const value = Number(discountValue);
      if (!(value > 0)) return err("Discount value must be greater than 0");
      // Same cap grant_cashback already enforces. Without it, "1000" typed into the value
      // box with the type left on Percent (meaning ₹1000, a one-keystroke mistake) doesn't
      // just clear the fee — the excess is banked as a cashback below, which is later paid
      // out in real cash at closure. A 1000% discount on ₹2,100 owed banks ₹18,900.
      if (discountType === "percent" && value > 100) return err("Percentage discount cannot exceed 100");

      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);

      const tx = await moneyTx(db, "money_apply_loyalty_discount", {
        p_membership: membershipId, p_branch: mem.branch_id, p_staff: staff.id,
        p_type: discountType, p_value: value, p_remarks: remarks || null,
      });
      if (tx) {
        if (tx.fail) return tx.fail;
        await refreshStudentStatus(db, mem.student_id);
        return json(tx.data);
      }

      // Available even with nothing pending — a discount on a fully-paid membership (or one
      // larger than what's left owing) banks the leftover as a cashback instead of being wasted.
      const feeDue = Number(mem.fee_due);
      const discountBase = feeDue > 0 ? feeDue : Number(mem.monthly_fee) * Number(mem.months_paid);
      const rawAmount = discountType === "percent" ? discountBase * (value / 100) : value;
      const appliedToFee = Math.min(rawAmount, feeDue);
      const bankedAsCashback = Math.max(rawAmount - feeDue, 0);
      const newDue = feeDue - appliedToFee;

      await db.from("memberships").update({ fee_due: newDue }).eq("id", membershipId);
      await db.from("membership_discounts").insert({
        membership_id: membershipId, student_id: mem.student_id, branch_id: mem.branch_id,
        discount_type: discountType, discount_value: value, discount_amount: appliedToFee,
        remarks: remarks || null, applied_by_staff_id: staff.id,
      });

      let cashbackBankedNote = null;
      if (bankedAsCashback > 0) {
        // Cashbacks can stack — no need to merge into an existing pending one anymore, they're
        // all redeemed together at the next renewal/closure.
        await db.from("cashbacks").insert({
          student_id: mem.student_id, branch_id: mem.branch_id,
          month_label: new Date().toLocaleString("en-US", { month: "long", year: "numeric" }),
          cashback_type: "fixed", cashback_value: bankedAsCashback,
          notes: `Saved from a discount larger than the pending fee${remarks ? `: ${remarks}` : ""}`,
          granted_by_staff_id: staff.id,
        });
      }

      if (newDue === 0) {
        await db.from("alerts").update({ status: "resolved" }).eq("student_id", mem.student_id).eq("alert_type", "payment_due").eq("status", "pending");
      }
      await refreshStudentStatus(db, mem.student_id);
      return json({ ok: true, discountAmount: appliedToFee, newFeeDue: newDue, bankedAsCashback, cashbackBankedNote });
    }

    // Cashback for a top-hours student this month — staff or owner grants it after checking
    // the leaderboard. Sits pending until consumed at the student's next renewal (discount)
    // or, if they close out instead of renewing, paid out in cash at closure.
    if (action === "grant_cashback") {
      const { studentId, branchId, cashbackType, cashbackValue, monthLabel, notes } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data: cbStudent } = await db.from("students").select("branch_id").eq("id", studentId).single();
      if (!cbStudent || cbStudent.branch_id !== branchId) return err("Student does not belong to this branch", 403);
      if (!["percent", "fixed"].includes(cashbackType)) return err("Invalid cashback type");
      const value = Number(cashbackValue);
      if (!(value > 0)) return err("Cashback value must be greater than 0");
      if (cashbackType === "percent" && value > 100) return err("Percentage cashback cannot exceed 100");

      // Redemption only makes sense against a renewal or closure, both of which require
      // an active membership — walk-in-only students have neither.
      const { data: activeMem } = await db.from("memberships").select("id")
        .eq("student_id", studentId).eq("is_active", true).maybeSingle();
      if (!activeMem) return err("Cashback is only for students with an active membership.");

      // Multiple cashbacks can sit pending at once — they're all redeemed together at the
      // student's next renewal or closure, whichever comes first.
      await db.from("cashbacks").insert({
        student_id: studentId, branch_id: branchId, month_label: monthLabel || new Date().toLocaleString("en-US", { month: "long", year: "numeric" }),
        cashback_type: cashbackType, cashback_value: value, notes: notes || null, granted_by_staff_id: staff.id,
      });
      return json({ ok: true });
    }

    // Pays out a student's pending cashback(s) in cash right away, without waiting for a
    // renewal (discount) or closure (payout) — e.g. the student wants it now instead.
    // Same base and settlement convention as membership closure: current active
    // membership's monthly_fee * months_paid, marked "settled", logged as a payout.
    if (action === "redeem_cashback_now") {
      const { studentId } = payload;
      const { data: mem } = await db.from("memberships").select("*")
        .eq("student_id", studentId).eq("is_active", true).maybeSingle();
      if (!mem) return err("This student doesn't have an active membership");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);

      const cashbackBase = Number(mem.monthly_fee) * Number(mem.months_paid);
      const { cashbackAmount, contribs } = await settlePendingCashbacks(db, studentId, cashbackBase);
      if (cashbackAmount <= 0) return err("No pending cashback to redeem");

      for (const c of contribs) {
        await db.from("cashbacks").update({
          status: "settled", redeemed_amount: c.amount, redeemed_at: new Date().toISOString(),
        }).eq("id", c.id);
      }
      await recordPayout(db, {
        student_id: studentId, branch_id: mem.branch_id, payout_type: "cashback",
        amount: cashbackAmount, notes: "Cashback redeemed immediately as cash, outside a renewal/closure",
        created_by_staff_id: staff.id,
      });

      return json({ ok: true, cashbackAmount });
    }

    // All cashback grants for a branch, newest first — lets staff/owner see who still has
    // a cashback pending (yet to avail) vs. already redeemed or settled at closure.
    if (action === "list_cashbacks") {
      const { branchId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);

      // Every cashback the branch ever granted, so it grows without end.
      const { data: cashbacks } = await allRows(() => db.from("cashbacks")
        .select("*, students(name, phone)")
        .eq("branch_id", branchId)
        .order("created_at", { ascending: false }));

      // Percent-type cashbacks that are still pending have no fixed rupee value yet — the
      // amount depends on the membership fee it's applied against at renewal/closure. Estimate
      // it off each student's current active membership (monthly_fee * months_paid), the same
      // base renew_membership/close_membership use, so staff can see roughly what it's worth.
      const pendingStudentIds = [...new Set(
        (cashbacks ?? []).filter((c) => c.status === "pending" && c.cashback_type === "percent").map((c) => c.student_id),
      )];
      const { data: activeMems } = await allRowsIn(pendingStudentIds, (ids) =>
        db.from("memberships").select("student_id, monthly_fee, months_paid").in("student_id", ids).eq("is_active", true));
      const memByStudent = new Map((activeMems ?? []).map((m: { student_id: string; monthly_fee: number; months_paid: number }) => [m.student_id, m]));

      const rows = (cashbacks ?? []).map((c: Record<string, unknown>) => {
        let estimatedAmount = null;
        if (c.cashback_type === "fixed") {
          estimatedAmount = Number(c.cashback_value);
        } else if (c.status === "pending") {
          const mem = memByStudent.get(c.student_id as string);
          if (mem) estimatedAmount = Number(mem.monthly_fee) * Number(mem.months_paid) * (Number(c.cashback_value) / 100);
        } else {
          estimatedAmount = c.redeemed_amount != null ? Number(c.redeemed_amount) : null;
        }
        return {
          id: c.id,
          studentId: c.student_id,
          studentName: (c.students as { name?: string } | null)?.name ?? "-",
          studentPhone: (c.students as { phone?: string } | null)?.phone ?? "-",
          monthLabel: c.month_label,
          cashbackType: c.cashback_type,
          cashbackValue: c.cashback_value,
          estimatedAmount,
          status: c.status,
          redeemedAmount: c.redeemed_amount,
          redeemedAt: c.redeemed_at,
          notes: c.notes,
          createdAt: c.created_at,
        };
      });

      return json({ cashbacks: rows });
    }

    if (action === "record_locker_payment") {
      const { lockerId, amount, paymentMode, cashAmount, upiAmount } = payload;
      const { data: locker } = await db.from("lockers").select("*").eq("id", lockerId).single();
      if (!locker) return err("Locker not found");
      if (!requireBranch(staff, locker.branch_id)) return err("Branch access denied", 403);

      // Same guards as record_payment — an overpayment was previously clamped away silently
      // (booked as revenue but credited to nothing) and a negative amount would have raised
      // the balance owed while filing a negative transaction.
      const payAmount = Number(amount);
      const currentDue = Number(locker.fee_due ?? 0);
      if (!(payAmount > 0)) return err("Payment amount must be greater than 0");
      if (currentDue <= 0) return err("This locker has no pending dues.");
      if (payAmount > currentDue) {
        return err(`The payment is more than the pending ₹${currentDue}. Collect at most that amount.`);
      }

      const tx = await moneyTx(db, "money_record_locker_payment", {
        p_locker: lockerId, p_branch: locker.branch_id, p_staff: staff.id, p_amount: payAmount,
        p_mode: paymentMode ?? null, p_cash: Number(cashAmount) || 0, p_upi: Number(upiAmount) || 0,
      });
      if (tx) {
        if (tx.fail) return tx.fail;
        await refreshStudentStatus(db, locker.student_id);
        return json({ ok: true });
      }

      const newDue = Math.max(currentDue - payAmount, 0);
      await db.from("lockers").update({
        fee_due: newDue, amount_paid: Number(locker.amount_paid) + payAmount,
      }).eq("id", lockerId);

      await insertPaymentTransactions(db, {
        student_id: locker.student_id, branch_id: locker.branch_id,
        category: "locker", notes: "Locker pending payment", created_by_staff_id: staff.id,
      }, paymentMode, payAmount, cashAmount, upiAmount);

      await refreshStudentStatus(db, locker.student_id);
      return json({ ok: true });
    }

    // Manually record a payment that no automated flow produced — a cash settlement taken
    // outside the app, a correction for a past date, a one-off charge. Every other
    // transaction here is written as a side effect of some action (checkout, renewal,
    // locker); this is the escape hatch for the rest, so the student's Payment History can
    // be made complete rather than only covering what the software happened to handle.
    // Deliberately does NOT touch fee_due or any membership/locker balance: it records that
    // money moved, it doesn't settle a specific debt. Use the dedicated pay actions for that.
    if (action === "add_manual_payment") {
      const { studentId, date, reason, amount, paymentMode, cashAmount, upiAmount } = payload;
      const { data: student } = await db.from("students").select("id, branch_id").eq("id", studentId).single();
      if (!student) return err("Student not found");
      if (!requireBranch(staff, student.branch_id)) return err("Branch access denied", 403);

      const payAmount = Number(amount);
      if (!(payAmount > 0)) return err("Enter an amount greater than ₹0");
      if (!reason || !String(reason).trim()) return err("Enter a reason for this payment");
      // Backdating is allowed (that's much of the point — logging what was collected last
      // week), but a future-dated payment would mean money that hasn't been received yet.
      const entryDate = date || todayISO();
      if (entryDate > todayISO()) return err("Payment date cannot be in the future");

      // Stamped at noon IST on the chosen day so the row lands on that IST calendar date in
      // every report — istDayStart/istDayEnd bucket by IST, and a raw midnight would sit on
      // the boundary and risk being counted against the neighbouring day.
      const createdAt = entryDate === todayISO()
        ? new Date().toISOString()
        : new Date(`${entryDate}T12:00:00+05:30`).toISOString();

      // "fine" rather than a new "other" enum value: transactions.category is the Postgres
      // enum transaction_category ('desk','food','membership','locker','fine'), so anything
      // outside it fails the insert at runtime. "fine" is the only member no automated flow
      // writes, which leaves it free for manual entries — the reason text below is what
      // actually carries the meaning, and the UI shows it in place of the bare category.
      await insertPaymentTransactions(db, {
        student_id: studentId, branch_id: student.branch_id,
        category: "fine", notes: String(reason).trim(),
        created_by_staff_id: staff.id, created_at: createdAt,
      }, paymentMode, payAmount, cashAmount, upiAmount);

      return json({ ok: true });
    }

    // One-click locker renewal — the previous manual workaround required staff to remember
    // to separately edit the due date AND type in the right amount to "pay", with nothing
    // linking the two (fee_due only ever decreased via record_locker_payment, never
    // increased for a new cycle). This does both atomically: extends the due date by one
    // month and charges the standard monthly fee for it, Pay Now or Pay Later.
    if (action === "renew_locker") {
      const { lockerId, paymentMode, cashAmount, upiAmount, payLater } = payload;
      const { data: locker } = await db.from("lockers").select("*").eq("id", lockerId).single();
      if (!locker) return err("Locker not found");
      if (!requireBranch(staff, locker.branch_id)) return err("Branch access denied", 403);
      if (!locker.is_active) return err("Locker is not active");
      if (Number(locker.fee_due) > 0) {
        return err(`This locker still has ₹${Number(locker.fee_due)} pending. Clear it before renewing.`);
      }

      const monthlyFee = Number(locker.monthly_fee) || 100;
      const today = todayISO();
      // A renewal made before the current due date lapses extends from that due date (so
      // renewing early doesn't lose already-paid-for time) — same rule as membership renewal.
      const newDueDate = locker.locker_due_date && locker.locker_due_date >= today
        ? addMonths(locker.locker_due_date, 1)
        : addMonths(today, 1);

      const feeDue = payLater ? monthlyFee : 0;
      const amountPaidNow = payLater ? 0 : monthlyFee;

      await db.from("lockers").update({
        locker_due_date: newDueDate,
        fee_due: feeDue,
        amount_paid: Number(locker.amount_paid) + amountPaidNow,
      }).eq("id", lockerId);

      if (!payLater) {
        await insertPaymentTransactions(db, {
          student_id: locker.student_id, branch_id: locker.branch_id,
          category: "locker", notes: "Locker renewal", created_by_staff_id: staff.id,
        }, paymentMode, monthlyFee, cashAmount, upiAmount);
      }

      await refreshStudentStatus(db, locker.student_id);
      return json({ ok: true, newDueDate, amountCharged: monthlyFee, payLater: !!payLater });
    }

    // ─── FOOD PASS (prepaid wallet) ───
    if (action === "get_food_pass") {
      const { studentId } = payload;
      const { data: student } = await db.from("students").select("branch_id").eq("id", studentId).single();
      if (!student) return err("Student not found");
      if (!requireBranch(staff, student.branch_id)) return err("Branch access denied", 403);
      const { data: pass } = await db.from("food_passes").select("*").eq("student_id", studentId).maybeSingle();
      return json({ pass: pass ?? null });
    }

    if (action === "topup_food_pass") {
      const { studentId, branchId, amount, paymentMode } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data: passStudent } = await db.from("students").select("branch_id").eq("id", studentId).single();
      if (!passStudent || passStudent.branch_id !== branchId) return err("Student does not belong to this branch", 403);
      const amt = Number(amount);
      if (!(amt > 0)) return err("Top-up amount must be greater than 0");

      const tx = await moneyTx(db, "money_topup_food_pass", {
        p_student: studentId, p_branch: branchId, p_staff: staff.id, p_amount: amt, p_mode: paymentMode ?? null,
      });
      if (tx) return tx.fail ?? json(tx.data);

      // Same eligibility rule as cashback — a currently active membership, not just having
      // held one at some point (so a walk-in, or a student whose membership has since ended,
      // can't top up a Food Pass).
      const { count: activeMembershipCount } = await db.from("memberships")
        .select("*", { count: "exact", head: true }).eq("student_id", studentId).eq("is_active", true);
      if (!activeMembershipCount) return err("Food Pass is only available to students with an active membership");

      const { data: existing } = await db.from("food_passes").select("*").eq("student_id", studentId).maybeSingle();
      let newBalance;
      if (existing) {
        newBalance = Number(existing.balance) + amt;
        await db.from("food_passes").update({ balance: newBalance, updated_at: new Date().toISOString() }).eq("id", existing.id);
      } else {
        newBalance = amt;
        await db.from("food_passes").insert({ student_id: studentId, branch_id: branchId, balance: newBalance });
      }
      // Real revenue collected now — record it (topups are the only Food Pass event that's actual new money).
      await recordTransaction(db, {
        student_id: studentId, branch_id: branchId, category: "food",
        amount: amt, payment_mode: paymentMode ?? "cash", notes: "Food Pass top-up",
        created_by_staff_id: staff.id,
      });
      return json({ ok: true, balance: newBalance });
    }

    // Settles one specific unpaid food bill directly for cash/UPI right at order time — used
    // when a Food Pass order exceeds the available balance and staff choose to collect the
    // shortfall immediately instead of leaving it for compulsory collection at checkout.
    // Deliberately does NOT touch food_passes.balance: the shortfall was never deducted from
    // the pass (create_food_bill leaves it unpaid rather than overdrawing), so collecting cash
    // for it now just settles the bill in place, exactly like a non-pass-holder's unpaid bill.
    if (action === "collect_food_bill_shortfall") {
      const { billId, paymentMode } = payload;
      const { data: bill } = await db.from("food_bills").select("*").eq("id", billId).single();
      if (!bill) return err("Food bill not found");
      if (!requireBranch(staff, bill.branch_id)) return err("Branch access denied", 403);
      if (bill.paid) return err("This bill is already settled");
      await db.from("food_bills").update({ paid: true, payment_mode: paymentMode ?? "cash" }).eq("id", billId);
      await recordTransaction(db, {
        student_id: bill.student_id, branch_id: bill.branch_id, food_bill_id: bill.id,
        category: "food", amount: bill.total, payment_mode: paymentMode ?? "cash",
        notes: "Food Pass shortfall collected at order time", created_by_staff_id: staff.id,
      });
      return json({ ok: true });
    }

    // Per-row "omit from billing" toggle on the student profile's Overtime History table —
    // waives that specific overtime session without deleting its record. Only meaningful for
    // still-unbilled rows: once a row's already been collected/settled, toggling this after
    // the fact wouldn't undo the money that already changed hands.
    if (action === "set_overtime_excluded") {
      const { overtimeSessionId, excluded, reason } = payload;
      const { data: row } = await db.from("overtime_sessions").select("*").eq("id", overtimeSessionId).single();
      if (!row) return err("Overtime session not found");
      if (!requireBranch(staff, row.branch_id)) return err("Branch access denied", 403);
      if (row.billed_at) return err("This overtime was already billed/settled and can't be excluded");
      if (!!row.excluded === !!excluded) return json({ ok: true });
      // RSP W2b — omitting (or restoring) overtime changes what the student owes, so it needs a
      // reason and is logged with the amount and who did it.
      if (!reason || !String(reason).trim()) return err("Enter a reason");
      const { error: exclErr } = await db.from("overtime_sessions").update({ excluded: !!excluded }).eq("id", overtimeSessionId);
      if (exclErr) return dbErr(exclErr, 500);
      await recordWaiver(db, {
        branch_id: row.branch_id, student_id: row.student_id, membership_id: row.membership_id ?? null,
        waiver_type: excluded ? "overtime_omit" : "overtime_restore", amount: Number(row.billed_amount ?? 0),
        reason: String(reason).trim(), related_id: row.id, created_by_staff_id: staff.id,
      });
      return json({ ok: true });
    }

    // ─── FOOD ───
    if (action === "list_food_items") {
      const { branchId, allBranches } = payload;
      let q = db.from("food_items").select("*, branches(name)").eq("is_active", true).order("name");
      if (allBranches && isOwnerOrAdmin(staff)) {
        // no branch filter — every branch's menu, for the Combined Hall read-only view
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        q = q.eq("branch_id", branchId);
      }
      const { data } = await q;
      return json({ items: data ?? [] });
    }

    if (action === "create_food_bill") {
      const { branchId, studentId, studentName, studentPhone, bookingId, items, paymentMode, discountType, discountValue, discountAmount, skipFoodPass } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      if (studentId) {
        const { data: billStudent } = await db.from("students").select("branch_id").eq("id", studentId).single();
        if (!billStudent || billStudent.branch_id !== branchId) return err("Student does not belong to this branch", 403);
      }

      const tx = await moneyTx(db, "money_create_food_bill", {
        p_branch: branchId, p_staff: staff.id, p_student: studentId ?? null,
        p_student_name: studentName ?? null, p_student_phone: studentPhone ?? null, p_booking: bookingId ?? null,
        p_items: items ?? [], p_mode: paymentMode ?? null, p_discount_type: discountType ?? null,
        p_discount_value: discountValue ?? 0, p_discount_amount: Number(discountAmount) || 0,
        p_skip_pass: !!skipFoodPass,
      });
      if (tx) return tx.fail ?? json(tx.data);

      let subtotal = 0;
      const lineItems = [];
      for (const item of items) {
        const { data: fi } = await db.from("food_items").select("*").eq("id", item.foodItemId).single();
        if (!fi) continue;
        const qty = item.quantity || 1;
        if (fi.quantity != null && qty > fi.quantity) return err(`Only ${fi.quantity} of ${fi.name} available`);
        subtotal += Number(fi.price) * qty;
        lineItems.push({ food_item_id: fi.id, name: fi.name, price: fi.price, quantity: qty });
        if (fi.quantity != null) await db.from("food_items").update({ quantity: fi.quantity - qty }).eq("id", fi.id);
      }

      // Clamped to [0, subtotal] rather than trusted as sent: a negative discount would
      // *inflate* the bill above the sum of its own line items, and an oversized one would
      // record a discount_amount that doesn't match the total actually charged (total is
      // floored at 0 below, so the two would silently disagree on the receipt).
      const disc = Math.min(Math.max(Number(discountAmount) || 0, 0), subtotal);
      const total = subtotal - disc;

      // A student with a Food Pass pays through it exclusively — not a choice, a rule. The
      // pass balance itself must never go negative: if this order exceeds what's available,
      // the balance is left untouched and the bill is left unpaid, so it shows up in
      // checkout_booking's unpaid-bills query — collection is compulsory there, not here.
      // Exception: a pass with nothing left on it (skipFoodPass, set by the frontend when the
      // balance is 0) isn't usable at all — treated exactly like the student has no pass, so
      // staff get the normal Pay Now / Pay Later choice instead.
      let payFromPass = false;
      let newPassBalance = null;
      let pass = null;
      let passCoversOrder = false;
      if (studentId && !skipFoodPass) {
        const { data: p } = await db.from("food_passes").select("*").eq("student_id", studentId).maybeSingle();
        pass = p;
      }
      if (pass) {
        payFromPass = true;
        passCoversOrder = Number(pass.balance) >= total;
        if (passCoversOrder) {
          newPassBalance = Number(pass.balance) - total;
          await db.from("food_passes").update({
            balance: newPassBalance, updated_at: new Date().toISOString(),
          }).eq("id", pass.id);
        } else {
          newPassBalance = Number(pass.balance);
        }
      }

      // Otherwise: no payment mode ⇒ bill is recorded unpaid, carried on the student's tab
      // (membership students get up to 3 days before it must be settled at checkout).
      const isPaid = (payFromPass && passCoversOrder) || (!payFromPass && paymentMode != null);

      const { data: bill, error } = await db.from("food_bills").insert({
        branch_id: branchId, student_id: studentId, booking_id: bookingId,
        student_name: studentName, student_phone: studentPhone,
        subtotal, discount_type: discountType, discount_value: discountValue ?? 0,
        discount_amount: disc, total,
        payment_mode: passCoversOrder ? "other" : (isPaid ? paymentMode : null), paid: isPaid,
        created_by_staff_id: staff.id,
      }).select("id").single();
      if (error) return dbErr(error);

      for (const li of lineItems) {
        await db.from("food_bill_items").insert({ food_bill_id: bill!.id, ...li });
      }

      if (isPaid && !payFromPass) {
        await recordTransaction(db, {
          student_id: studentId, branch_id: branchId, food_bill_id: bill!.id,
          category: "food", amount: total, payment_mode: paymentMode,
          created_by_staff_id: staff.id,
        });
      }

      return json({
        bill: { id: bill!.id, total, subtotal, discountAmount: disc, items: lineItems, paid: isPaid, paidFromPass: payFromPass },
        foodPassBalance: newPassBalance,
        foodPassShortfall: payFromPass && !passCoversOrder ? Math.round((total - Number(newPassBalance)) * 100) / 100 : null,
      });
    }

    if (action === "create_food_item") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { branchId, name, price } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      if (!name?.trim() || !price) return err("Name and price are required");
      const { data, error } = await db.from("food_items").insert({
        branch_id: branchId, name: name.trim(), price: Number(price), is_active: true,
      }).select("id").single();
      if (error) return dbErr(error);
      return json({ ok: true, item: data });
    }

    if (action === "update_food_item") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { itemId, isActive, price } = payload;
      const updates: Record<string, unknown> = {};
      if (isActive !== undefined) updates.is_active = isActive;
      if (price !== undefined) updates.price = Number(price);
      await db.from("food_items").update(updates).eq("id", itemId);
      return json({ ok: true });
    }

    // ─── INVENTORY MANAGEMENT (fully separate from the food menu — see 045_inventory_items) ───
    if (action === "list_inventory_items") {
      const { branchId, allBranches } = payload;
      let q = db.from("inventory_items").select("*, branches(name)").order("name");
      if (allBranches && isOwnerOrAdmin(staff)) {
        // no branch filter — every branch's inventory, for the Combined Hall read-only view
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        q = q.eq("branch_id", branchId);
      }
      const { data } = await q;
      return json({ items: data ?? [] });
    }

    // Owner/admin types a name and a packet count. Upserts by (branch, lower(name)) — typing
    // an existing item's name adds to its count; typing a new name creates it. No link to
    // food_items at all, deliberately — inventory is tracked independently of the menu.
    if (action === "add_inventory_item") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { branchId, name, addQuantity } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const trimmedName = name?.trim();
      if (!trimmedName) return err("Enter an item name");
      const addNum = Number(addQuantity);
      if (!(addNum > 0)) return err("Enter a quantity greater than 0");

      const { data: existing } = await db.from("inventory_items").select("id, quantity")
        .eq("branch_id", branchId).ilike("name", trimmedName).maybeSingle();

      let itemId: string;
      let newQuantity: number;
      if (existing) {
        itemId = existing.id;
        newQuantity = Number(existing.quantity) + addNum;
        await db.from("inventory_items").update({ quantity: newQuantity }).eq("id", itemId);
      } else {
        const { data: created, error } = await db.from("inventory_items")
          .insert({ branch_id: branchId, name: trimmedName, quantity: addNum }).select("id").single();
        if (error) return dbErr(error);
        itemId = created!.id;
        newQuantity = addNum;
      }
      await db.from("inventory_logs").insert({
        inventory_item_id: itemId, branch_id: branchId, action: "add", quantity: addNum, created_by_staff_id: staff.id,
      });
      return json({ ok: true, itemId, quantity: newQuantity });
    }

    // Staff-facing "Avail" — one click marks one packet used.
    if (action === "avail_inventory_item") {
      const { itemId, quantity } = payload;
      const availNum = quantity != null ? Number(quantity) : 1;
      if (!(availNum > 0)) return err("Enter a quantity greater than 0");
      const { data: item } = await db.from("inventory_items").select("quantity, branch_id").eq("id", itemId).single();
      if (!item) return err("Item not found");
      if (!requireBranch(staff, item.branch_id)) return err("Branch access denied", 403);
      if (item.quantity <= 0) return err("Out of stock");
      if (availNum > item.quantity) return err(`Only ${item.quantity} in stock`);
      const newQuantity = item.quantity - availNum;
      await db.from("inventory_items").update({ quantity: newQuantity }).eq("id", itemId);
      await db.from("inventory_logs").insert({
        inventory_item_id: itemId, branch_id: item.branch_id, action: "avail", quantity: availNum, created_by_staff_id: staff.id,
      });
      return json({ ok: true, quantity: newQuantity });
    }

    if (action === "list_inventory_log") {
      const { branchId, allBranches } = payload;
      let q = db.from("inventory_logs")
        .select("*, inventory_items(name), branches(name), staff:created_by_staff_id(display_name, username)")
        .order("created_at", { ascending: false }).limit(100);
      if (allBranches && isOwnerOrAdmin(staff)) {
        // no branch filter — every branch's activity, for the Combined Hall read-only view
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        q = q.eq("branch_id", branchId);
      }
      const { data } = await q;
      return json({ logs: data ?? [] });
    }

    if (action === "list_food_bills") {
      const { branchId, dateFrom, dateTo, allBranches } = payload;
      const everyBranch = allBranches && isOwnerOrAdmin(staff);
      // no branch filter for everyBranch — every branch's bills, for the Combined Hall read-only view
      if (!everyBranch && !requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data } = await allRows(() => {
        const q = db.from("food_bills").select("*, food_bill_items(*), branches(name)")
          .gte("created_at", istDayStart(dateFrom)).lte("created_at", istDayEnd(dateTo))
          .order("created_at", { ascending: false });
        return everyBranch ? q : q.eq("branch_id", branchId);
      });
      return json({ bills: data ?? [] });
    }

    // ─── REVENUE (owner + staff see own branch only) ───
    if (action === "get_revenue") {
      const { branchId, period, dateFrom, dateTo, allBranches } = payload;
      if ((dateFrom != null && !isISODate(dateFrom)) || (dateTo != null && !isISODate(dateTo))) {
        return err("Invalid date. Use YYYY-MM-DD.");
      }
      const range = requestedRange(period, dateFrom, dateTo);
      if (range.from > range.to) return err("Start date must be on or before the end date");

      let branchFilter: string[] = [];
      if (allBranches && isOwnerOrAdmin(staff)) {
        const bs = (await getAllBranches(db)).map(({ id }) => ({ id }));
        branchFilter = bs?.map(b => b.id) ?? [];
      } else {
        const bid = branchId ?? staff.branch_id;
        if (!bid || !requireBranch(staff, bid)) return err("Branch access denied", 403);
        branchFilter = [bid];
      }

      const fromTs = istDayStart(range.from);
      const toTs = istDayEnd(range.to);
      const cats: Record<string, number> = { desk: 0, membership: 0, food: 0, locker: 0, overtime: 0, fine: 0 };
      const modes: Record<string, number> = { cash: 0, upi: 0, other: 0 };
      const byDay: Record<string, number> = {};
      const byBranchMap: Record<string, number> = {};
      const payoutTotals: Record<string, number> = { cashback: 0, locker_deposit: 0, food_pass_refund: 0, membership_refund: 0 };
      const addAll = (into: Record<string, number>, from: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(from ?? {})) into[k] = (into[k] ?? 0) + Number(v);
      };
      // Totals summed by the database (migration 053) — one call, no row cap. The
      // row-by-row path below is the previous method, kept only for a database without
      // 053; both fill the same five maps.
      const rev = await db.rpc("report_revenue", { p_branch_ids: branchFilter, p_from: fromTs, p_to: toTs });
      if (!rev.error && rev.data) {
        addAll(cats, rev.data.byCategory); addAll(modes, rev.data.byPaymentMode); addAll(byDay, rev.data.byDay);
        addAll(byBranchMap, rev.data.byBranch); addAll(payoutTotals, rev.data.payouts);
      } else {
        console.error("report_revenue unavailable, summing rows instead:", rev.error?.message);
        type RevenueTxn = { category: string; amount: number; payment_mode: string; branch_id: string; created_at: string };
        const [txns, payouts] = await Promise.all([
          fetchAllRows<RevenueTxn>(() => db.from("transactions").select("category, amount, payment_mode, branch_id, created_at")
            .in("branch_id", branchFilter).gte("created_at", fromTs).lte("created_at", toTs)
            .order("created_at").order("id")),
          // Cashback payouts, locker deposit refunds, unused Food Pass balances and membership
          // refunds handed back to students aren't revenue transactions — net them out below to
          // show the real final figure.
          fetchAllRows<{ payout_type: string; amount: number }>(() => db.from("payouts").select("payout_type, amount")
            .in("branch_id", branchFilter).gte("created_at", fromTs).lte("created_at", toTs)
            .order("created_at").order("id")),
        ]);
        for (const t of txns) {
          cats[t.category] = (cats[t.category] ?? 0) + Number(t.amount);
          modes[t.payment_mode] = (modes[t.payment_mode] ?? 0) + Number(t.amount);
          // Bucket by the IST calendar day, not the raw UTC date.
          const day = toISTDateStr(t.created_at);
          byDay[day] = (byDay[day] ?? 0) + Number(t.amount);
          byBranchMap[t.branch_id] = (byBranchMap[t.branch_id] ?? 0) + Number(t.amount);
        }
        for (const p of payouts) payoutTotals[p.payout_type] = (payoutTotals[p.payout_type] ?? 0) + Number(p.amount);
      }
      const total = Object.values(cats).reduce((a, b) => a + b, 0);

      // Daily trend — every day in the range gets a point, including ₹0 days — plotting only
      // days that had sales made the chart draw a straight line across quiet days.
      const trend = buildDateBuckets(range.from, range.to, "day").map(b => ({ date: b.label, amount: byDay[b.label] ?? 0 }));
      let branchRevenue: { name: string; amount: number }[] = [];
      if (Object.keys(byBranchMap).length > 1) {
        const { data: branchRows } = await db.from("branches").select("id, name").in("id", Object.keys(byBranchMap));
        const nameMap = new Map(branchRows?.map(b => [b.id, b.name]) ?? []);
        branchRevenue = Object.entries(byBranchMap)
          .map(([id, amount]) => ({ name: nameMap.get(id) ?? id, amount }))
          .sort((a, b) => b.amount - a.amount);
      }

      const totalPayouts = Object.values(payoutTotals).reduce((a, b) => a + b, 0);
      const netRevenue = total - totalPayouts;

      return json({
        total, byCategory: cats, byPaymentMode: modes, trend, byBranch: branchRevenue,
        dateFrom: range.from, dateTo: range.to,
        payouts: payoutTotals, totalPayouts, netRevenue,
      });
    }

    if (action === "get_referral_stats") {
      const { branchId, allBranches } = payload;
      let branchFilter: string[] = [];
      if (allBranches && isOwnerOrAdmin(staff)) {
        const bs = (await getAllBranches(db)).map(({ id }) => ({ id }));
        branchFilter = bs?.map(b => b.id) ?? [];
      } else {
        const bid = branchId ?? staff.branch_id;
        if (!bid || !requireBranch(staff, bid)) return err("Branch access denied", 403);
        branchFilter = [bid];
      }

      // All-time (not tied to the Revenue page's period picker) — paged, since a plain select
      // stopped counting at the 1000-row response cap once the student base grew past it.
      // Counted by the database (migration 053); the paged path is the previous method,
      // kept only for a database without 053.
      const counts: Record<string, number> = {};
      let notRecorded = 0;
      const ref = await db.rpc("report_referrals", { p_branch_ids: branchFilter });
      if (!ref.error && ref.data) {
        for (const [k, v] of Object.entries(ref.data.counts ?? {})) counts[k] = Number(v);
        notRecorded = Number(ref.data.notRecorded ?? 0);
      } else {
        console.error("report_referrals unavailable, counting rows instead:", ref.error?.message);
        const [students, { count, error: notRecordedErr }] = await Promise.all([
          fetchAllRows<{ referral_source: string }>(() => db.from("students").select("referral_source")
            .in("branch_id", branchFilter).not("referral_source", "is", null).order("id")),
          db.from("students").select("id", { count: "exact", head: true })
            .in("branch_id", branchFilter).is("referral_source", null),
        ]);
        if (notRecordedErr) return dbErr(notRecordedErr, 500);
        notRecorded = count ?? 0;
        for (const s of students) {
          const key = s.referral_source || "unknown";
          counts[key] = (counts[key] ?? 0) + 1;
        }
      }
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      const rows = Object.entries(counts)
        .map(([source, count]) => ({ source, count, percent: total ? Math.round((count / total) * 1000) / 10 : 0 }))
        .sort((a, b) => b.count - a.count);

      return json({ rows, total, notRecorded: notRecorded ?? 0 });
    }

    // RSP W1 — "Discounts & Waivers" for the Revenue page: every rupee knocked off or forgiven in
    // the selected range and branch scope, with who applied it. None of this is money in or out
    // (that is in get_revenue / list_transactions) — it is revenue the business chose not to take.
    if (action === "get_discounts_waivers") {
      const { branchId, period, dateFrom, dateTo, allBranches } = payload;
      if ((dateFrom != null && !isISODate(dateFrom)) || (dateTo != null && !isISODate(dateTo))) {
        return err("Invalid date. Use YYYY-MM-DD.");
      }
      const range = requestedRange(period, dateFrom, dateTo);
      if (range.from > range.to) return err("Start date must be on or before the end date");
      let branchFilter: string[] = [];
      if (allBranches && isOwnerOrAdmin(staff)) {
        const bs = (await getAllBranches(db)).map(({ id }) => ({ id }));
        branchFilter = bs?.map(b => b.id) ?? [];
      } else {
        const bid = branchId ?? staff.branch_id;
        if (!bid || !requireBranch(staff, bid)) return err("Branch access denied", 403);
        branchFilter = [bid];
      }
      const fromTs = istDayStart(range.from);
      const toTs = istDayEnd(range.to);

      type Who = { display_name?: string | null; username?: string | null } | null;
      type Stu = { name?: string | null; phone?: string | null } | null;
      const whoName = (w: Who) => w?.display_name || w?.username || null;
      const r2 = (n: number) => Math.round(n * 100) / 100;

      const [loyalty, cashbacks, foodBills, waivers, multiMonth, branchRows] = await Promise.all([
        fetchAllRows<{ id: string; discount_amount: number; remarks: string | null; created_at: string; branch_id: string; students: Stu; staff: Who }>(() =>
          db.from("membership_discounts").select("id, discount_amount, remarks, created_at, branch_id, students(name, phone), staff:applied_by_staff_id(display_name, username)")
            .in("branch_id", branchFilter).gte("created_at", fromTs).lte("created_at", toTs).order("created_at").order("id")),
        fetchAllRows<{ id: string; redeemed_amount: number | null; redeemed_at: string; month_label: string | null; branch_id: string; students: Stu; staff: Who }>(() =>
          db.from("cashbacks").select("id, redeemed_amount, redeemed_at, month_label, branch_id, students(name, phone), staff:granted_by_staff_id(display_name, username)")
            .in("branch_id", branchFilter).eq("status", "redeemed").gte("redeemed_at", fromTs).lte("redeemed_at", toTs).order("redeemed_at").order("id")),
        fetchAllRows<{ id: string; discount_amount: number; subtotal: number; created_at: string; branch_id: string; student_name: string | null; student_phone: string | null; staff: Who }>(() =>
          db.from("food_bills").select("id, discount_amount, subtotal, created_at, branch_id, student_name, student_phone, staff:created_by_staff_id(display_name, username)")
            .in("branch_id", branchFilter).gt("discount_amount", 0).gte("created_at", fromTs).lte("created_at", toTs).order("created_at").order("id")),
        fetchAllRows<{ id: string; waiver_type: string; amount: number; reason: string; created_at: string; branch_id: string; students: Stu; staff: Who }>(() =>
          db.from("waivers").select("id, waiver_type, amount, reason, created_at, branch_id, students(name, phone), staff:created_by_staff_id(display_name, username)")
            .in("branch_id", branchFilter).gte("created_at", fromTs).lte("created_at", toTs).order("created_at").order("id")),
        fetchAllRows<{ id: string; monthly_fee: number; months_paid: number; discount_percent: number; created_at: string; branch_id: string; students: Stu; staff: Who }>(() =>
          db.from("memberships").select("id, monthly_fee, months_paid, discount_percent, created_at, branch_id, students(name, phone), staff:created_by_staff_id(display_name, username)")
            .in("branch_id", branchFilter).gt("discount_percent", 0).gte("created_at", fromTs).lte("created_at", toTs).order("created_at").order("id")),
        db.from("branches").select("id, name").in("id", branchFilter).then((r: { data: { id: string; name: string }[] | null }) => r.data ?? []),
      ]);
      const branchName = new Map(branchRows.map((b: { id: string; name: string }) => [b.id, b.name]));

      const items: { id: string; type: string; date: string; student: string | null; phone: string | null; amount: number; by: string | null; detail: string | null; branch: string | null }[] = [];
      for (const d of loyalty) items.push({ id: `loyalty-${d.id}`, type: "loyalty", date: d.created_at, student: d.students?.name ?? null, phone: d.students?.phone ?? null, amount: r2(Number(d.discount_amount)), by: whoName(d.staff), detail: d.remarks, branch: branchName.get(d.branch_id) ?? null });
      for (const c of cashbacks) items.push({ id: `cashback-${c.id}`, type: "cashback", date: c.redeemed_at, student: c.students?.name ?? null, phone: c.students?.phone ?? null, amount: r2(Number(c.redeemed_amount ?? 0)), by: whoName(c.staff), detail: c.month_label ? `Granted for ${c.month_label}; taken off a renewal` : "Taken off a renewal", branch: branchName.get(c.branch_id) ?? null });
      for (const f of foodBills) items.push({ id: `food-${f.id}`, type: "food", date: f.created_at, student: f.student_name, phone: f.student_phone, amount: r2(Number(f.discount_amount)), by: whoName(f.staff), detail: `Off a ₹${r2(Number(f.subtotal))} bill`, branch: branchName.get(f.branch_id) ?? null });
      for (const w of waivers) {
        const sign = w.waiver_type === "overtime_restore" ? -1 : 1;
        items.push({ id: `waiver-${w.id}`, type: w.waiver_type === "overstay" ? "overstay" : "overtime", date: w.created_at, student: w.students?.name ?? null, phone: w.students?.phone ?? null, amount: r2(sign * Number(w.amount)), by: whoName(w.staff), detail: w.waiver_type === "overtime_restore" ? `Put back on the bill: ${w.reason}` : w.reason, branch: branchName.get(w.branch_id) ?? null });
      }
      for (const m of multiMonth) {
        const amount = r2(Number(m.monthly_fee) * Number(m.months_paid) * Number(m.discount_percent) / 100);
        items.push({ id: `multimonth-${m.id}`, type: "multi_month", date: m.created_at, student: m.students?.name ?? null, phone: m.students?.phone ?? null, amount, by: whoName(m.staff), detail: `${m.months_paid} months at ${Number(m.discount_percent)}% off`, branch: branchName.get(m.branch_id) ?? null });
      }
      items.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      const totals: Record<string, number> = { loyalty: 0, cashback: 0, food: 0, overstay: 0, overtime: 0, multi_month: 0 };
      for (const it of items) totals[it.type] = r2((totals[it.type] ?? 0) + it.amount);
      const total = r2(Object.values(totals).reduce((a, b) => a + b, 0));
      return json({ totals, total, items, dateFrom: range.from, dateTo: range.to });
    }

    if (action === "list_transactions") {
      const { branchId, period, dateFrom, dateTo, category, search, allBranches } = payload;
      // Defaults to "today" to match get_revenue — the Revenue page drives both handlers from
      // one period toggle, so a different fallback here made the Overview and Transactions
      // tabs silently disagree about which window they were showing.
      if ((dateFrom != null && !isISODate(dateFrom)) || (dateTo != null && !isISODate(dateTo))) {
        return err("Invalid date. Use YYYY-MM-DD.");
      }
      const range = requestedRange(period, dateFrom, dateTo);
      if (range.from > range.to) return err("Start date must be on or before the end date");
      // Owner "All branches (consolidated)" applies here exactly as it does in get_revenue;
      // without it the Transactions tab stayed pinned to one branch while the Overview totals
      // above it were consolidated, which read as the filter working only intermittently.
      let branchFilter: string[] = [];
      if (allBranches && isOwnerOrAdmin(staff)) {
        const bs = (await getAllBranches(db)).map(({ id }) => ({ id }));
        branchFilter = bs?.map(b => b.id) ?? [];
      } else {
        const bid = branchId ?? staff.branch_id;
        if (!bid || !requireBranch(staff, bid)) return err("Branch access denied", 403);
        branchFilter = [bid];
      }
      const fromTs = istDayStart(range.from);
      const toTs = istDayEnd(range.to);
      // Numeric instant bounds for the in-JS re-check below — fromTs/toTs carry a +05:30
      // offset while DB timestamps come back as Z/+00:00, so they can't be compared as raw
      // strings (different suffixes); compare parsed instants instead.
      const fromMs = new Date(fromTs).getTime();
      const toMs = new Date(toTs).getTime();

      // Every payout type the Overview nets out of Net Revenue gets a row here too, so the
      // ledger reconciles with the Surrendered-to-Students figure above it. Cashback payouts
      // are the exception: they're already represented per-cashback by the "Cashback
      // settled" rows below (one payouts row can cover several cashbacks), so listing the
      // payouts row as well would show the same money twice.
      const PAYOUT_FEED_LABELS: Record<string, string> = {
        membership_refund: "Membership deleted: refund",
        locker_deposit: "Locker deposit returned",
        food_pass_refund: "Food Pass balance refunded",
      };
      const TXN_CATEGORIES = ["desk", "membership", "food", "locker", "overtime", "fine"];
      const isPayoutCategory = !!category && Object.hasOwn(PAYOUT_FEED_LABELS, category);
      if (category && category !== "cashback" && !isPayoutCategory && !TXN_CATEGORIES.includes(category)) {
        return err("Unknown category");
      }
      const wantCashbacks = !category || category === "cashback";
      const payoutTypes = !category ? Object.keys(PAYOUT_FEED_LABELS) : isPayoutCategory ? [category] : [];
      const wantTxns = !category || TXN_CATEGORIES.includes(category);

      type Joined = { students?: { name?: string; phone?: string } | null; branches?: { name?: string } | null };
      type TxnRow = Joined & { id: string; category: string; amount: number; payment_mode: string | null; notes: string | null; created_at: string };
      type CbRow = Joined & { id: string; cashback_type: string; cashback_value: number; status: string; redeemed_amount: number | null; created_at: string; redeemed_at: string | null };
      type PayoutRow = Joined & { id: string; payout_type: string; amount: number; notes: string | null; created_at: string };

      const [data, cashbackRows, payoutRows] = await Promise.all([
        wantTxns
          ? fetchAllRows<TxnRow>(() => {
            let q = db.from("transactions").select("*, students(name, phone), branches(name)")
              .in("branch_id", branchFilter).gte("created_at", fromTs).lte("created_at", toTs)
              // Paged oldest-first so a payment recorded mid-fetch lands on the last page
              // instead of shifting every later page by one; display order is the sort below.
              .order("created_at").order("id");
            if (category) q = q.eq("category", category);
            return q;
          })
          : Promise.resolve([] as TxnRow[]),
        wantCashbacks
          ? fetchAllRows<CbRow>(() => db.from("cashbacks").select("id, cashback_type, cashback_value, status, redeemed_amount, created_at, redeemed_at, students(name, phone), branches(name)")
            .in("branch_id", branchFilter)
            .or(`and(created_at.gte.${fromTs},created_at.lte.${toTs}),and(redeemed_at.gte.${fromTs},redeemed_at.lte.${toTs})`)
            .order("created_at").order("id"))
          : Promise.resolve([] as CbRow[]),
        payoutTypes.length
          ? fetchAllRows<PayoutRow>(() => db.from("payouts").select("id, payout_type, amount, notes, created_at, students(name, phone), branches(name)")
            .in("branch_id", branchFilter).in("payout_type", payoutTypes)
            .gte("created_at", fromTs).lte("created_at", toTs)
            .order("created_at").order("id"))
          : Promise.resolve([] as PayoutRow[]),
      ]);

      // Shaped to match a normal transaction row (category/amount/payment_mode/created_at,
      // same students/branches joins) so the existing table/CSV export doesn't need two
      // different row shapes — "category" is a readable label since these aren't real rows
      // in the transactions table with a fixed category value to translate. entry_type tells
      // money in ("income", every real transaction) from money handed back ("payout", shown
      // negative) and bookkeeping-only events ("info": a cashback being granted, or applied
      // as a discount whose net effect is already inside the renewal's own transaction).
      const cashbackFeed: Record<string, unknown>[] = [];
      for (const c of cashbackRows) {
        const valueLabel = c.cashback_type === "percent" ? `${c.cashback_value}%` : `₹${Number(c.cashback_value)}`;
        if (new Date(c.created_at).getTime() >= fromMs && new Date(c.created_at).getTime() <= toMs) {
          cashbackFeed.push({
            id: `cashback-grant-${c.id}`, category: `Cashback granted (${valueLabel})`, entry_type: "info",
            amount: c.cashback_type === "fixed" ? Number(c.cashback_value) : null,
            payment_mode: null, notes: null, created_at: c.created_at, students: c.students, branches: c.branches,
          });
        }
        if (c.redeemed_at && c.status !== "pending" && new Date(c.redeemed_at).getTime() >= fromMs && new Date(c.redeemed_at).getTime() <= toMs) {
          // "settled" = paid out in cash (it has a matching payouts row netted from revenue);
          // "redeemed" = taken off a renewal fee, so no separate money moved.
          const paidOut = c.status === "settled";
          const amount = c.redeemed_amount != null ? Number(c.redeemed_amount) : null;
          cashbackFeed.push({
            id: `cashback-${c.status}-${c.id}`, category: `Cashback ${c.status}`, entry_type: paidOut ? "payout" : "info",
            amount: amount != null && paidOut ? -amount : amount,
            payment_mode: null, notes: null, created_at: c.redeemed_at, students: c.students, branches: c.branches,
          });
        }
      }

      const payoutFeed = payoutRows.map(r => ({
        id: `payout-${r.payout_type}-${r.id}`, category: PAYOUT_FEED_LABELS[r.payout_type] ?? r.payout_type, entry_type: "payout",
        amount: -Number(r.amount), payment_mode: null, notes: r.notes, created_at: r.created_at,
        students: r.students, branches: r.branches,
      }));

      let rows: (Joined & { created_at: string })[] = [
        ...data.map(t => ({ ...t, entry_type: "income" })), ...cashbackFeed as (Joined & { created_at: string })[], ...payoutFeed,
      ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      if (search) {
        const s = String(search).trim().toLowerCase();
        if (s) rows = rows.filter(r => r.students?.name?.toLowerCase().includes(s) || r.students?.phone?.includes(s));
      }
      return json({ transactions: rows });
    }

    if (action === "get_daily_report") {
      const { branchId, date, period, dateFrom, dateTo, allBranches } = payload;

      let branchFilter: string[] = [];
      if (allBranches && isOwnerOrAdmin(staff)) {
        const bs = (await getAllBranches(db)).map(({ id }) => ({ id }));
        branchFilter = bs?.map(b => b.id) ?? [];
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        branchFilter = [branchId];
      }

      // Staff only ever see a single day; the owner can additionally pick week/month/custom
      // (period-based) to see the same stats aggregated over a range.
      const range = period && isOwnerOrAdmin(staff) ? dateRange(period, dateFrom, dateTo) : { from: date ?? todayISO(), to: date ?? todayISO() };
      const fromTs = istDayStart(range.from);
      const toTs = istDayEnd(range.to);

      // New registrations — brand-new students created at this branch (or every branch, with
      // allBranches) in the range (membership or walk-in, whichever brought them in first).
      const newRegistrationsQuery = () => db.from("students")
        .select("*", { count: "exact", head: true }).in("branch_id", branchFilter)
        .gte("created_at", fromTs).lte("created_at", toTs);
      const showTrends = isOwnerOrAdmin(staff) && period && period !== "day";

      // Every figure counted by the database (migration 053), in one call. The Reports page
      // only shows how many walk-ins and new memberships there were, so counts are sent
      // instead of every row. The path after this block is the previous method, kept
      // only for a database without 053.
      const [daily, { count: newRegistrationsSql }] = await Promise.all([
        db.rpc("report_daily", { p_branch_ids: branchFilter, p_from: fromTs, p_to: toTs, p_today: todayISO() }),
        newRegistrationsQuery(),
      ]);
      if (!daily.error && daily.data) {
        const d = daily.data;
        const buckets = showTrends ? buildDateBuckets(range.from, range.to, "day") : [];
        return json({
          date: range.to, dateFrom: range.from, dateTo: range.to,
          walkinCount: Number(d.walkinCount), newMemberCount: Number(d.newMemberCount),
          attendanceTrend: showTrends ? buckets.map(b => ({ label: b.label, count: Number(d.attendanceByDay?.[b.label] ?? 0) })) : null,
          registrationsTrend: showTrends ? buckets.map(b => ({ label: b.label, count: Number(d.newMembersByDay?.[b.label] ?? 0) })) : null,
          attendanceBreakdown: {
            temporary: Number(d.attendance.temporary), permanent: Number(d.attendance.permanent),
            walkin: Number(d.attendance.walkin), total: Number(d.attendance.total),
          },
          newRegistrations: newRegistrationsSql ?? 0,
          activeMemberships: Number(d.activeMemberships),
          // Per-branch breakdown only once more than one branch is in view, as before.
          byBranch: branchFilter.length > 1
            ? (d.byBranch ?? []).map((b: { name: string; total: number; activeMemberships: number }) =>
              ({ name: b.name, total: Number(b.total), activeMemberships: Number(b.activeMemberships) }))
            : [],
        });
      }
      console.error("report_daily unavailable, counting rows instead:", daily.error?.message);

      // Month and custom ranges across every branch pass 1000 rows, so these lists are paged.
      const { data: walkins } = await allRows(() => db.from("bookings").select("*, students(name)")
        .in("branch_id", branchFilter).eq("booking_type", "walkin")
        .gte("created_at", fromTs).lte("created_at", toTs));

      const { data: newMembers } = await allRows(() => db.from("memberships").select("*, students(name)")
        .in("branch_id", branchFilter).gte("created_at", fromTs).lte("created_at", toTs));

      // Attendance breakdown over the range — how many sessions were temporary vs permanent
      // members vs plain walk-ins, counted by distinct student (not by session, so a member
      // who split their day into two sessions only counts once). With allBranches this
      // dedupes org-wide too — a student who visited two branches the same day (a "cross-
      // branch visit") is one person, counted once in the combined total. Ranged on
      // start_time (when they attended), not created_at (when the row was written) — past
      // attendance added from a profile would otherwise land on the day it was typed in.
      const { data: rangeBookingsRaw } = await allRows(() => db.from("bookings").select("student_id, booking_type, start_time, branch_id, branches(name)")
        .in("branch_id", branchFilter).gte("start_time", fromTs).lte("start_time", toTs));
      const rangeBookings = (rangeBookingsRaw ?? []) as { student_id: string; booking_type: string; start_time: string; branch_id: string; branches: { name: string } | null }[];
      const attendanceBreakdown = {
        temporary: new Set(rangeBookings.filter(b => b.booking_type === "temporary").map(b => b.student_id)).size,
        permanent: new Set(rangeBookings.filter(b => b.booking_type === "permanent").map(b => b.student_id)).size,
        walkin: new Set(rangeBookings.filter(b => b.booking_type === "walkin").map(b => b.student_id)).size,
        total: new Set(rangeBookings.map(b => b.student_id)).size,
      };

      // Active memberships right now (not "new in range" — currently valid, any branch in
      // scope) — the "how many memberships are in use" number the owner actually wants
      // alongside the attendance breakdown above.
      const { data: activeMembershipRows } = await allRows<{ branch_id: string }>(() => db.from("memberships")
        .select("branch_id").in("branch_id", branchFilter).eq("is_active", true).gte("end_date", todayISO()));
      const activeMemberships = (activeMembershipRows ?? []).length;

      // Per-branch breakdown — only meaningful (and only computed) once more than one branch
      // is in view, same convention as get_revenue's byBranch.
      let byBranch: { name: string; total: number; activeMemberships: number }[] = [];
      if (branchFilter.length > 1) {
        const byBranchIdMap: Record<string, { name: string; students: Set<string> }> = {};
        for (const b of rangeBookings) {
          const key = b.branch_id;
          if (!byBranchIdMap[key]) byBranchIdMap[key] = { name: b.branches?.name ?? "Unknown", students: new Set() };
          byBranchIdMap[key].students.add(b.student_id);
        }
        const activeMembershipCounts: Record<string, number> = {};
        for (const m of activeMembershipRows ?? []) activeMembershipCounts[m.branch_id] = (activeMembershipCounts[m.branch_id] ?? 0) + 1;
        const allBranchIds = new Set([...Object.keys(byBranchIdMap), ...Object.keys(activeMembershipCounts)]);
        const { data: branchNameRows } = await db.from("branches").select("id, name").in("id", [...allBranchIds]);
        const nameById = new Map(branchNameRows?.map(b => [b.id, b.name]) ?? []);
        byBranch = [...allBranchIds]
          .map(id => ({
            name: byBranchIdMap[id]?.name ?? nameById.get(id) ?? "Unknown",
            total: byBranchIdMap[id]?.students.size ?? 0,
            activeMemberships: activeMembershipCounts[id] ?? 0,
          }))
          .sort((a, b) => b.total - a.total);
      }

      const newRegistrations = newRegistrationsSql;

      // Trend charts (owner, non-single-day views only) — attendance and new-membership
      // registrations bucketed day-by-day, every date shown separately (never combined into
      // week-range buckets), so the owner can see day-on-day movement at a glance.
      let attendanceTrend = null;
      let registrationsTrend = null;
      if (showTrends) {
        const buckets = buildDateBuckets(range.from, range.to, "day");
        attendanceTrend = buckets.map(b => ({
          label: b.label,
          count: new Set(
            rangeBookings.filter(r => { const d = toISTDateStr(r.start_time); return d >= b.start && d <= b.end; }).map(r => r.student_id),
          ).size,
        }));
        registrationsTrend = buckets.map(b => ({
          label: b.label,
          count: (newMembers ?? []).filter((m: { created_at: string }) => { const d = toISTDateStr(m.created_at); return d >= b.start && d <= b.end; }).length,
        }));
      }

      return json({
        date: range.to, dateFrom: range.from, dateTo: range.to,
        walkins, newMembers, walkinCount: (walkins ?? []).length, newMemberCount: (newMembers ?? []).length,
        attendanceTrend, registrationsTrend,
        attendanceBreakdown, newRegistrations: newRegistrations ?? 0,
        activeMemberships, byBranch,
      });
    }

    // ─── FEE CONFIG ───
    if (action === "list_fee_config") {
      return json({ config: await feeConfigRows(db) });
    }

    if (action === "update_fee_config") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { id, fee } = payload;
      await db.from("fee_config").update({ fee }).eq("id", id);
      forget("fee_config");
      return json({ ok: true });
    }

    // Admin switch: Aadhaar photos required at desk registrations (all branches). Every staff
    // member reads whether it is on (the registration form needs it); only the admin sees who
    // changed it and when, and only the admin changes it.
    if (action === "get_id_proof_setting") {
      const s = await idProofSetting(db);
      return json(isAdmin(staff) ? s : { required: s.required });
    }

    if (action === "update_id_proof_setting") {
      if (!isAdmin(staff)) return err("Only an admin can change this setting", 403);
      if (typeof payload.required !== "boolean") return err("required must be true or false");
      const { error } = await db.from("app_settings").upsert({
        key: ID_PROOF_SETTING_KEY, value: payload.required ? "on" : "off",
        updated_by_staff_id: staff.id, updated_at: new Date().toISOString(),
      });
      if (error) return err("The setting could not be saved. Please try again.", 500);
      return json(await idProofSetting(db));
    }

    // Shared WhatsApp welcome-message template (app_settings row keyed 'welcome_template') —
    // every staff member's device reads the same value, and only owner/admin can change it.
    if (action === "get_welcome_template") {
      const data = await cached("welcome_template", async () => {
        const r = await db.from("app_settings").select("value").eq("key", "welcome_template").maybeSingle();
        if (r.error) throw new Error(dbMessage(r.error));
        return r.data;
      });
      return json({ value: data?.value ?? DEFAULT_WELCOME_TEMPLATE });
    }

    if (action === "update_welcome_template") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { value } = payload;
      if (!value || !String(value).trim()) return err("Template cannot be empty");
      await db.from("app_settings").upsert({
        key: "welcome_template", value: String(value), updated_by_staff_id: staff.id, updated_at: new Date().toISOString(),
      });
      forget("welcome_template");
      return json({ ok: true });
    }

    // ─── STAFF MANAGEMENT ───
    if (action === "list_staff") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      // Disambiguated FK hint (!branch_id) is required — staff now has two FKs to branches
      // (branch_id and override_branch_id from the branch-reassignment feature), so the
      // plain `branches(name)` embed is ambiguous to PostgREST and errors out silently.
      const { data } = await db.from("staff")
        .select("id, username, role, display_name, branch_id, is_active, last_login_at, branches!branch_id(name)")
        .neq("role", "admin").order("username");
      // Last login: an admin sees everyone's, the owner sees only the staff members'
      // (not the owner row). Rows the viewer may not see carry no last_login_at at all.
      const viewerIsAdmin = staff.role === "admin";
      const rows = (data ?? []).map((r: Record<string, unknown>) => {
        const { last_login_at, ...rest } = r;
        return viewerIsAdmin || r.role === "staff" ? { ...rest, last_login_at } : rest;
      });
      return json({ staff: rows });
    }

    // Kanban board data: every active staff member grouped under their EFFECTIVE branch for
    // today (override branch if one's set for today, otherwise their home branch) — so a
    // substitute shows up under the branch they're covering, not their home branch.
    if (action === "get_staff_grid") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const branches = (await activeBranches(db)).map(({ id, name }) => ({ id, name }));
      const { data: allStaff } = await db.from("staff")
        .select("id, username, display_name, role, branch_id, override_branch_id, override_date")
        .eq("is_active", true).neq("role", "owner").neq("role", "admin").order("display_name");

      const today = todayISO();
      const staffRows = (allStaff ?? []).map((s: { id: string; username: string; display_name: string | null; role: string; branch_id: string | null; override_branch_id: string | null; override_date: string | null }) => {
        const isOverrideToday = !!s.override_branch_id && s.override_date === today;
        return {
          id: s.id, username: s.username, displayName: s.display_name || s.username,
          homeBranchId: s.branch_id, effectiveBranchId: isOverrideToday ? s.override_branch_id : s.branch_id,
          isOverrideToday,
        };
      });

      return json({ date: today, branches: branches ?? [], staff: staffRows });
    }

    // Owner drags a staff card onto a different branch column — assigns them there for
    // today only. Dropping back onto their own home branch column clears the override.
    if (action === "assign_staff_override") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { staffId, branchId } = payload;
      const { data: target } = await db.from("staff").select("id, role, branch_id").eq("id", staffId).single();
      if (!target) return err("Staff not found");
      if (target.role === "owner") return err("Can't reassign an owner account");
      const { data: branch } = await db.from("branches").select("id").eq("id", branchId).single();
      if (!branch) return err("Branch not found");

      const today = todayISO();
      if (branchId === target.branch_id) {
        await db.from("staff").update({ override_branch_id: null, override_date: null }).eq("id", staffId);
      } else {
        await db.from("staff").update({ override_branch_id: branchId, override_date: today }).eq("id", staffId);
      }
      return json({ ok: true });
    }

    // Manually revert a staff member to their home branch before the day is over.
    if (action === "clear_staff_override") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { staffId } = payload;
      await db.from("staff").update({ override_branch_id: null, override_date: null }).eq("id", staffId);
      return json({ ok: true });
    }

    // ─── TASKS (two-way assignment) ───
    if (action === "list_branch_staff") {
      const { branchId } = payload;
      let q = db.from("staff").select("id, username, display_name, role, branch_id")
        .eq("is_active", true).neq("role", "admin").order("display_name");
      if (isOwnerOrAdmin(staff)) {
        // Include the owner themself (branch_id is null for owner accounts) so they can
        // self-assign a task regardless of which branch they're currently viewing.
        if (branchId) q = q.or(`branch_id.eq.${branchId},role.eq.owner`);
      } else {
        // Staff can also assign tasks to the owner, so include owner accounts (branch_id is
        // null for them) alongside this staff member's own branch.
        q = q.or(`branch_id.eq.${staff.branch_id!},role.eq.owner`);
      }
      const { data } = await q;
      const results = data ?? [];
      // Owner may not be tied to any single branch — always let them self-assign
      if (isOwnerOrAdmin(staff) && !results.some(s => s.id === staff.id)) {
        const { data: ownerRow } = await db.from("staff").select("id, username, display_name, role, branch_id").eq("id", staff.id).single();
        if (ownerRow) results.push(ownerRow);
      }
      return json({ staff: results });
    }

    if (action === "create_task") {
      const { branchId, assignedToStaffId, assignedToStaffIds, title, description, dueDate, repeatInterval } = payload;
      // Accepts either the older single assignedToStaffId, or a list to assign the same
      // task to several staff members at once — each gets their own independent task row
      // (own completion status), just created together in one go.
      const staffIds: string[] = assignedToStaffIds?.length ? assignedToStaffIds : (assignedToStaffId ? [assignedToStaffId] : []);
      if (!title) return err("Title is required");
      if (!staffIds.length) return err("Please select at least one person to assign this task to");
      if (repeatInterval && !["none", "daily", "weekly", "monthly"].includes(repeatInterval)) return err("Invalid repeat interval");
      const targetBranchId = branchId ?? staff.branch_id;
      if (!isOwnerOrAdmin(staff)) {
        if (!targetBranchId || targetBranchId !== staff.branch_id) return err("Branch access denied", 403);
        if (dueDate && dueDate < todayISO()) return err("Cannot assign a task on a past date");
        const { data: assignees } = await db.from("staff").select("id, branch_id, role").in("id", staffIds);
        const allValid = assignees?.length === staffIds.length
          && assignees.every(a => a.role === "owner" || a.branch_id === staff.branch_id);
        if (!allValid) return err("Can only assign tasks to staff in your branch, or the owner");
      }
      const rows = staffIds.map(sid => ({
        branch_id: targetBranchId, assigned_by_staff_id: staff.id, assigned_to_staff_id: sid,
        title, description: description ?? null, due_date: dueDate ?? null,
        repeat_interval: repeatInterval ?? "none",
      }));
      const { data: tasks, error: tErr } = await db.from("tasks").insert(rows).select("*");
      if (tErr) return dbErr(tErr);
      return json({ ok: true, tasks });
    }

    if (action === "list_tasks") {
      const { branchId, allBranches, date } = payload;
      const targetDate = date || todayISO();
      if (!isOwnerOrAdmin(staff) && !staff.branch_id) return err("Branch access denied", 403);
      const ownerIds = isOwnerOrAdmin(staff) ? [] : await getOwnerStaffIds(db);
      // Every task ever created (done one-offs included), so the list grows without end.
      const { data, error: lErr } = await allRows(() => {
        let q = db.from("tasks").select("*, assigned_to:assigned_to_staff_id(display_name, username, is_active), assigned_by:assigned_by_staff_id(display_name, username), branches(name)")
          .order("created_at", { ascending: false });
        if (isOwnerOrAdmin(staff)) {
          if (!allBranches && branchId) q = q.eq("branch_id", branchId);
        } else {
          q = q.eq("branch_id", staff.branch_id!).or(`assigned_to_staff_id.eq.${staff.id},assigned_by_staff_id.eq.${staff.id}`);
          if (ownerIds.length) q = q.not("assigned_to_staff_id", "in", `(${ownerIds.join(",")})`);
        }
        return q;
      });
      if (lErr) return dbErr(lErr);

      const recurringIds = (data ?? []).filter(t => t.repeat_interval !== "none").map(t => t.id);
      const { data: completions } = await allRowsIn(recurringIds, (ids) =>
        db.from("task_completions").select("task_id").eq("completion_date", targetDate).in("task_id", ids));
      const completedSet = new Set((completions ?? []).map(c => c.task_id));

      const tasks = (data ?? []).map(t => ({
        ...t,
        dueToday: isTaskDueOn(t, targetDate) && (t.assigned_to?.is_active !== false || targetDate < todayISO()),
        completedToday: t.repeat_interval === "none" ? t.status === "done" : completedSet.has(t.id),
      }));

      return json({ tasks });
    }

    if (action === "update_task_status") {
      const { taskId, done, date } = payload;
      const targetDate = date || todayISO();
      const { data: task } = await db.from("tasks").select("*").eq("id", taskId).single();
      if (!task) return err("Task not found");
      // Only the assignee can mark their own task complete — except the owner, who can
      // manually set completion status on any staff member's task (e.g. clearing missed
      // items in the Incomplete Tasks list).
      if (task.assigned_to_staff_id !== staff.id && !isOwnerOrAdmin(staff)) {
        return err("Only the person a task is assigned to can complete it", 403);
      }
      if (task.repeat_interval === "none") {
        await db.from("tasks").update({
          status: done ? "done" : "pending", completed_at: done ? new Date().toISOString() : null,
        }).eq("id", taskId);
      } else if (done) {
        await db.from("task_completions").upsert(
          { task_id: taskId, completion_date: targetDate },
          { onConflict: "task_id,completion_date", ignoreDuplicates: true },
        );
      } else {
        await db.from("task_completions").delete().eq("task_id", taskId).eq("completion_date", targetDate);
      }
      return json({ ok: true });
    }

    if (action === "get_my_tasks_today") {
      const { data } = await allRows(() => db.from("tasks").select("*, branches(name)").eq("assigned_to_staff_id", staff.id));
      const today = todayISO();
      const dueTasks = (data ?? []).filter(t => isTaskDueOn(t, today));
      const recurringIds = dueTasks.filter(t => t.repeat_interval !== "none").map(t => t.id);
      const { data: completions } = await allRowsIn(recurringIds, (ids) =>
        db.from("task_completions").select("task_id").eq("completion_date", today).in("task_id", ids));
      const completedSet = new Set((completions ?? []).map(c => c.task_id));
      const tasks = dueTasks.map(t => ({
        ...t,
        completedToday: t.repeat_interval === "none" ? t.status === "done" : completedSet.has(t.id),
      }));
      return json({ tasks });
    }

    if (action === "get_task_completion_report") {
      const { branchId, allBranches, date } = payload;
      const targetDate = date || todayISO();
      if (!isOwnerOrAdmin(staff) && !staff.branch_id) return err("Branch access denied", 403);
      const ownerIds = isOwnerOrAdmin(staff) ? [] : await getOwnerStaffIds(db);
      const { data, error: rErr } = await allRows(() => {
        let q = db.from("tasks").select("*, assigned_to:assigned_to_staff_id(display_name, username, is_active), branches(name)");
        if (isOwnerOrAdmin(staff)) {
          if (!allBranches && branchId) q = q.eq("branch_id", branchId);
        } else {
          q = q.eq("branch_id", staff.branch_id!);
          if (ownerIds.length) q = q.not("assigned_to_staff_id", "in", `(${ownerIds.join(",")})`);
        }
        return q;
      });
      if (rErr) return dbErr(rErr);

      const dueTasks = (data ?? []).filter(t => isTaskDueOn(t, targetDate) && (t.assigned_to?.is_active !== false || targetDate < todayISO()));
      const recurringIds = dueTasks.filter(t => t.repeat_interval !== "none").map(t => t.id);
      const { data: completions } = await allRowsIn(recurringIds, (ids) =>
        db.from("task_completions").select("task_id").eq("completion_date", targetDate).in("task_id", ids));
      const completedSet = new Set((completions ?? []).map(c => c.task_id));

      const tasks = dueTasks.map(t => ({
        ...t,
        completedToday: t.repeat_interval === "none" ? t.status === "done" : completedSet.has(t.id),
      }));

      return json({ date: targetDate, tasks });
    }

    if (action === "list_incomplete_tasks") {
      const { branchId, allBranches } = payload;
      if (!isOwnerOrAdmin(staff) && !staff.branch_id) return err("Branch access denied", 403);
      const ownerIds = isOwnerOrAdmin(staff) ? [] : await getOwnerStaffIds(db);
      const { data, error: tErr } = await allRows(() => {
        let q = db.from("tasks").select("*, assigned_to:assigned_to_staff_id(display_name, username), assigned_by:assigned_by_staff_id(display_name, username), branches(name)");
        if (isOwnerOrAdmin(staff)) {
          if (!allBranches && branchId) q = q.eq("branch_id", branchId);
        } else {
          q = q.eq("branch_id", staff.branch_id!).or(`assigned_to_staff_id.eq.${staff.id},assigned_by_staff_id.eq.${staff.id}`);
          if (ownerIds.length) q = q.not("assigned_to_staff_id", "in", `(${ownerIds.join(",")})`);
        }
        return q;
      });
      if (tErr) return dbErr(tErr);

      const today = todayISO();
      const LOOKBACK_DAYS = 7;
      const windowStart = addDays(today, -LOOKBACK_DAYS);

      // Recurring tasks × 7 days of completions can pass 1000 rows, so this is paged too.
      const recurringIds = (data ?? []).filter(t => t.repeat_interval !== "none").map(t => t.id);
      const { data: completions } = await allRowsIn(recurringIds, (ids) =>
        db.from("task_completions").select("task_id, completion_date").in("task_id", ids).gte("completion_date", windowStart));
      const completedSet = new Set((completions ?? []).map(c => `${c.task_id}:${c.completion_date}`));

      const missed: Array<Record<string, unknown>> = [];
      for (const t of data ?? []) {
        if (t.repeat_interval === "none") {
          if (t.due_date && t.due_date < today && t.due_date >= windowStart && t.status !== "done") {
            missed.push({
              id: `${t.id}:${t.due_date}`, taskId: t.id, title: t.title, description: t.description,
              repeatInterval: t.repeat_interval, missedDate: t.due_date, branchName: t.branches?.name ?? null,
              assignedTo: t.assigned_to, assignedBy: t.assigned_by, assignedToStaffId: t.assigned_to_staff_id,
            });
          }
          continue;
        }
        const anchor = t.due_date ?? toISTDateStr(t.created_at);
        let cursor = anchor > windowStart ? anchor : windowStart;
        while (cursor < today) {
          if (isTaskDueOn(t, cursor) && !completedSet.has(`${t.id}:${cursor}`)) {
            missed.push({
              id: `${t.id}:${cursor}`, taskId: t.id, title: t.title, description: t.description,
              repeatInterval: t.repeat_interval, missedDate: cursor, branchName: t.branches?.name ?? null,
              assignedTo: t.assigned_to, assignedBy: t.assigned_by, assignedToStaffId: t.assigned_to_staff_id,
            });
          }
          cursor = addDays(cursor, 1);
        }
      }

      missed.sort((a, b) => (b.missedDate as string).localeCompare(a.missedDate as string));
      return json({ tasks: missed });
    }

    if (action === "list_staff_attendance") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const targetDate = payload?.date || todayISO();

      // Disambiguated FK hint — see the comment in list_staff for why this is required now.
      const { data: allStaff } = await db.from("staff").select("id, username, display_name, branch_id, is_active, branches!branch_id(name)")
        .eq("is_active", true).neq("role", "owner").neq("role", "admin").order("display_name");
      // paging-ok: one row per staff member for one date
      const { data: present } = await db.from("staff_attendance").select("staff_id, first_login_at, last_logout_at")
        .eq("attendance_date", targetDate);
      const presentMap = new Map((present ?? []).map((p: { staff_id: string; first_login_at: string; last_logout_at: string | null }) => [p.staff_id, p]));

      const rows = (allStaff ?? []).map(s => {
        const rec = presentMap.get(s.id);
        return {
          staffId: s.id, displayName: s.display_name || s.username,
          branchId: s.branch_id ?? null, branchName: s.branches?.name ?? null,
          present: !!rec, firstLoginAt: rec?.first_login_at ?? null, lastLogoutAt: rec?.last_logout_at ?? null,
        };
      });

      return json({ date: targetDate, rows });
    }

    // Self-service: any staff (including owner) can mark when they end their session for
    // the day. No-op if they never logged in today (nothing to end).
    if (action === "end_staff_session") {
      const { password } = payload;
      if (!password) return err("Password required");
      // Confirms it's really this staff member ending their own day, not someone else
      // grabbing an unlocked, unattended computer — re-verifies their password the same
      // way login does, without issuing a new token.
      const { data: check } = await db.rpc("verify_staff_login", { p_username: staff.username, p_password: password });
      if (!check?.length || check[0].id !== staff.id) return err("Incorrect password", 401);

      const today = todayISO();
      await db.from("staff_attendance").update({ last_logout_at: new Date().toISOString() })
        .eq("staff_id", staff.id).eq("attendance_date", today);
      return json({ ok: true });
    }

    if (action === "create_staff") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { username, password, displayName, role, branchId } = payload;
      // The role is taken from the request, so it is checked here: only the staff_role
      // values exist, and only an admin may create an admin — admin outranks owner, so an
      // owner able to mint one could promote themselves past their own role. The staff
      // page itself only ever sends "staff".
      const newRole = role ?? "staff";
      if (!["staff", "owner", "admin"].includes(newRole)) return err("Invalid role");
      if (newRole === "admin" && !isAdmin(staff)) return err("Only an admin can create an admin account", 403);
      if (!String(username ?? "").trim()) return err("Username is required");
      const pwProblem = staffPasswordProblem(password);
      if (pwProblem) return err(pwProblem);
      // Trimmed, as login trims what is typed: a stray space at either end can't lock them out.
      const { data: hash } = await db.rpc("hash_staff_password", { plain_password: String(password).trim() });
      const { error } = await db.from("staff").insert({
        username, password_hash: hash, role: newRole,
        display_name: displayName, branch_id: branchId,
      });
      if (error) return err(error.code === "23505" ? "That username is already taken (usernames aren't case-sensitive)" : dbMessage(error));
      return json({ ok: true });
    }

    // Edit an existing staff account's credentials/branch, or toggle is_active.
    // verify_staff_login already requires is_active = true, so deactivating here
    // immediately blocks that account from signing in — and authStaff() re-checks
    // is_active on every request, so an already-issued token stops working too.
    if (action === "update_staff") {
      if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
      const { staffId, username, newPassword, displayName, branchId, isActive } = payload;
      if (!staffId) return err("Staff ID required");
      const { data: target } = await db.from("staff").select("id, role, is_active").eq("id", staffId).single();
      if (!target) return err("Staff not found");
      // The owner can edit/deactivate their own account, and admin (who outranks owner) can
      // edit/deactivate the owner's account too — but nobody else gets to touch an owner
      // account, and nobody but the owner gets to bypass the general self-edit block below.
      const isSelf = staffId === staff.id;
      if (target.role === "owner" && !isSelf && !isAdmin(staff)) return err("Owner accounts can't be edited here");
      if (isSelf && staff.role !== "owner") return err("You can't edit your own account from here");
      // Deactivation is permanent — once a staff account is turned off it can never be
      // switched back on, so this deliberately does not accept isActive: true on an
      // already-inactive account.
      if (!target.is_active) return err("This staff account has been permanently removed and cannot be reactivated");

      const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (username !== undefined && username !== "") updates.username = username;
      if (displayName !== undefined) updates.display_name = displayName;
      if (branchId !== undefined && branchId !== "") updates.branch_id = branchId;
      if (isActive === false) updates.is_active = false;
      if (newPassword) {
        const pwProblem = staffPasswordProblem(newPassword);
        if (pwProblem) return err(pwProblem);
        const { data: hash } = await db.rpc("hash_staff_password", { plain_password: String(newPassword).trim() });
        updates.password_hash = hash;
      }

      const { error } = await db.from("staff").update(updates).eq("id", staffId);
      if (error) return err(error.code === "23505" ? "That username is already taken (usernames aren't case-sensitive)" : dbMessage(error));

      // Deactivation removes the account permanently, so its tasks (recurring and
      // one-time alike) are removed too rather than left dangling — new occurrences
      // were already blocked by the is_active gate in list_tasks/get_task_completion_report,
      // this clears out what already existed.
      if (isActive === false) {
        const { data: ownTasks } = await db.from("tasks").select("id").eq("assigned_to_staff_id", staffId);
        const taskIds = (ownTasks ?? []).map(t => t.id);
        if (taskIds.length) await db.from("task_completions").delete().in("task_id", taskIds);
        await db.from("tasks").delete().eq("assigned_to_staff_id", staffId);
      }

      return json({ ok: true });
    }

    // ─── MESSAGES ───
    if (action === "list_messages") {
      const { branchId, channel, allBranches } = payload;
      // paging-ok: every branch of the if below adds .limit(50) or .limit(150)
      let q = db.from("messages")
        .select("*, staff:sender_staff_id(display_name, username), students:recipient_student_id(name, phone)")
        .order("sent_at", { ascending: false });
      if (channel === "all") {
        q = q.is("branch_id", null).limit(50);
      } else if (allBranches) {
        // Owner/admin oversee every branch, so a system notice (a new website enquiry, a
        // cross-branch check-in) has to reach them no matter which single branch they
        // currently have open in the UI — see useMessageAlerts on the frontend, which
        // filters this down to just the tagged system notices rather than every branch's
        // ordinary team chat. Higher limit than the single-branch case since this spans
        // every branch's channel at once.
        if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
        q = q.not("branch_id", "is", null).limit(150);
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        q = q.eq("branch_id", branchId).limit(50);
      }
      const { data } = await q;
      return json({ messages: data ?? [] });
    }

    if (action === "send_message") {
      const { branchId, channel, recipientType, recipientStudentId, recipientStaffId, content } = payload;
      const isAllStaffChannel = channel === "all";
      if (!isAllStaffChannel && !requireBranch(staff, branchId)) return err("Branch access denied", 403);
      await db.from("messages").insert({
        branch_id: isAllStaffChannel ? null : branchId, sender_staff_id: staff.id,
        recipient_type: recipientType, recipient_student_id: recipientStudentId,
        recipient_staff_id: recipientStaffId, content,
      });
      return json({ ok: true });
    }

    // ─── ALERTS ───
    if (action === "list_alerts") {
      const { branchId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data } = await allRows(() => db.from("alerts").select("*, students(name, phone)")
        .eq("branch_id", branchId).eq("status", "pending").order("due_date"));
      return json({ alerts: data ?? [] });
    }

    if (action === "resolve_alert") {
      const { alertId } = payload;
      const { data: alert } = await db.from("alerts").select("branch_id").eq("id", alertId).single();
      if (!alert) return err("Alert not found", 404);
      if (!requireBranch(staff, alert.branch_id)) return err("Branch access denied", 403);
      await db.from("alerts").update({ status: "resolved" }).eq("id", alertId);
      return json({ ok: true });
    }

    // ─── ACTIONABLE ITEMS ───
    if (action === "get_actionable_items") {
      const { branchId, allBranches } = payload;
      let branchFilter: string[] = [];
      if (allBranches && isOwnerOrAdmin(staff)) {
        const bs = (await getAllBranches(db)).map(({ id }) => ({ id }));
        branchFilter = bs?.map(b => b.id) ?? [];
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        branchFilter = [branchId];
      }
      const today = todayISO();
      const weekAgo = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);

      // Any outstanding balance is actionable, regardless of due_date — due_date is always
      // set a month out even on a same-day partial payment, so gating on it would hide a
      // real balance for a full month.
      // Across every branch each of these lists can pass 1000 rows, so all four are paged.
      const [{ data: dueToday }, { data: expiringSoon }, { data: expiredMemberships }, { data: overdueLockers }] = await Promise.all([
        allRows(() => db.from("memberships").select("*, students(name, phone, course), branches(name)")
          .in("branch_id", branchFilter).eq("is_active", true).gt("fee_due", 0)),
        allRows(() => db.from("memberships").select("*, students(name, phone), branches(name)")
          .in("branch_id", branchFilter).eq("is_active", true)
          .gte("end_date", today).lte("end_date", addDays(today, 7))),
        allRows(() => db.from("memberships").select("*, students(name, phone), branches(name)")
          .in("branch_id", branchFilter).eq("is_active", true).lt("end_date", today)),
        allRows(() => db.from("lockers").select("*, students(name, phone), branches(name)")
          .in("branch_id", branchFilter).eq("is_active", true).lt("locker_due_date", today)),
      ]);

      return json({
        dueToday: dueToday ?? [], expiringSoon: expiringSoon ?? [],
        expiredMemberships: expiredMemberships ?? [], overdueLockers: overdueLockers ?? [],
      });
    }

    // ─── TODAY'S BOOKINGS ───
    if (action === "list_today_bookings") {
      const { branchId, allBranches } = payload;
      let branchIds: string[];
      if (allBranches) {
        if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
        const branchesList = (await activeBranches(db)).map(({ id }) => ({ id }));
        branchIds = (branchesList ?? []).map(b => b.id);
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        branchIds = [branchId];
      }
      // status = "active" already means "not yet checked out" — that's true regardless of
      // which day the session started, so no date filter here. A leftover date range meant a
      // session staff forgot to check out would silently vanish from this tab the next day
      // even though it was still genuinely open; sessions now only ever leave this list when
      // checkout_booking explicitly closes them.
      // Every open session in every branch can pass 1000 rows; the lookups below then carry
      // that many ids each, so they go through allRowsIn (chunked and paged).
      const { data, error: bErr } = await allRows(() => db.from("bookings")
        .select("*, students(name, phone, course), desks!desk_id(label, seat_type), memberships:membership_id(total_paid, fee_due, monthly_fee, category, end_date), branches(name)")
        .in("branch_id", branchIds)
        .eq("status", "active")
        .order("created_at", { ascending: false }));
      if (bErr) return dbErr(bErr);

      const bookingIds = (data ?? []).map(b => b.id);
      const { data: foodBills } = await allRowsIn(bookingIds, (ids) =>
        db.from("food_bills").select("booking_id, total, paid").in("booking_id", ids));
      const foodTotals = new Map<string, number>();
      const unpaidFoodTotalsByBooking = new Map<string, number>();
      for (const fb of foodBills ?? []) {
        foodTotals.set(fb.booking_id, (foodTotals.get(fb.booking_id) ?? 0) + Number(fb.total));
        if (!fb.paid) unpaidFoodTotalsByBooking.set(fb.booking_id, (unpaidFoodTotalsByBooking.get(fb.booking_id) ?? 0) + Number(fb.total));
      }

      // A student can renew mid-session — pull each member's *current* active membership
      // rather than trusting the (possibly now-superseded) membership_id stored on the booking.
      const memberStudentIds = [...new Set((data ?? []).filter((b: any) => b.booking_type !== "walkin").map((b: any) => b.student_id))];
      const { data: activeMems } = await allRowsIn(memberStudentIds, (ids) =>
        db.from("memberships").select("student_id, total_paid, fee_due, monthly_fee, category, end_date")
          .in("student_id", ids).eq("is_active", true));
      const activeMemByStudent = new Map((activeMems ?? []).map((m: any) => [m.student_id, m]));

      // Members can carry an unpaid food bill across days (different booking_id each day),
      // so their unpaid total must be summed by student, not by today's booking alone.
      const { data: memberUnpaidBills } = await allRowsIn(memberStudentIds, (ids) =>
        db.from("food_bills").select("student_id, total").in("student_id", ids).eq("paid", false));
      const unpaidFoodTotalsByStudent = new Map<string, number>();
      for (const fb of memberUnpaidBills ?? []) {
        unpaidFoodTotalsByStudent.set(fb.student_id, (unpaidFoodTotalsByStudent.get(fb.student_id) ?? 0) + Number(fb.total));
      }

      // Food Pass holders never see a "pending, pay cash" food bill — it's auto-settled from
      // the pass at checkout — so the frontend needs to know who has one.
      const { data: foodPasses } = await allRowsIn(memberStudentIds, (ids) =>
        db.from("food_passes").select("student_id").in("student_id", ids));
      const foodPassStudentIds = new Set((foodPasses ?? []).map((p: { student_id: string }) => p.student_id));

      // Walk-ins holding a locker with no membership behind it: nothing releases that locker
      // automatically (a member's is settled at membership closure), so the checkout screen
      // reminds staff about it. A walk-in who is also a member is skipped — their locker is
      // handled when the membership closes.
      const walkinStudentIds = [...new Set((data ?? []).filter((b: any) => b.booking_type === "walkin" && b.student_id).map((b: any) => b.student_id))];
      const [{ data: walkinLockers }, { data: walkinMems }] = await Promise.all([
        allRowsIn(walkinStudentIds, (ids) =>
          db.from("lockers").select("id, student_id, locker_no, locker_due_date, fee_due, deposit_amount, deposit_returned")
            .in("student_id", ids).eq("is_active", true)),
        allRowsIn(walkinStudentIds, (ids) =>
          db.from("memberships").select("student_id").in("student_id", ids).eq("is_active", true)),
      ]);
      const walkinMemberIds = new Set((walkinMems ?? []).map((m: { student_id: string }) => m.student_id));
      const walkinLockerByStudent = new Map(
        (walkinLockers ?? []).filter((l: { student_id: string }) => !walkinMemberIds.has(l.student_id))
          .map((l: { student_id: string }) => [l.student_id, l]),
      );

      const bookings = (data ?? []).map(b => ({
        ...b,
        memberships: activeMemByStudent.get(b.student_id) ?? b.memberships,
        foodTotal: foodTotals.get(b.id) ?? 0,
        unpaidFoodTotal: b.booking_type === "walkin" ? (unpaidFoodTotalsByBooking.get(b.id) ?? 0) : (unpaidFoodTotalsByStudent.get(b.student_id) ?? 0),
        hasFoodPass: foodPassStudentIds.has(b.student_id),
        walkinLocker: b.booking_type === "walkin" ? (walkinLockerByStudent.get(b.student_id) ?? null) : null,
      }));
      return json({ bookings });
    }

    // ─── PAUSE / RESUME SESSION ───
    if (action === "pause_session") {
      const { bookingId } = payload;
      const { data: bk } = await db.from("bookings").select("*").eq("id", bookingId).single();
      if (!bk) return err("Booking not found");
      if (!requireBranch(staff, bk.branch_id)) return err("Branch access denied", 403);
      if (bk.is_paused) return err("Session is already on break");
      await db.from("bookings").update({
        is_paused: true, paused_at: new Date().toISOString(),
      }).eq("id", bookingId);
      return json({ ok: true });
    }

    if (action === "resume_session") {
      const { bookingId } = payload;
      const { data: bk } = await db.from("bookings").select("*").eq("id", bookingId).single();
      if (!bk) return err("Booking not found");
      if (!requireBranch(staff, bk.branch_id)) return err("Branch access denied", 403);
      if (!bk.is_paused) return err("Session is not on break");

      const pausedAt = new Date(bk.paused_at);
      const minutesPaused = Math.ceil((Date.now() - pausedAt.getTime()) / 60_000);
      const totalPause = (bk.total_pause_minutes ?? 0) + minutesPaused;
      const newEnd = new Date(new Date(bk.end_time).getTime() + minutesPaused * 60_000).toISOString();

      await db.from("bookings").update({
        is_paused: false, paused_at: null,
        total_pause_minutes: totalPause, end_time: newEnd,
      }).eq("id", bookingId);
      return json({ ok: true, minutesPaused, newEndTime: newEnd });
    }

    // ─── ACTIVE MEMBERSHIPS ───
    if (action === "list_active_memberships") {
      const { branchId, allBranches } = payload;
      let branchIds: string[];
      if (allBranches) {
        if (!isOwnerOrAdmin(staff)) return err("Owner only", 403);
        const branchesList = (await activeBranches(db)).map(({ id }) => ({ id }));
        branchIds = (branchesList ?? []).map(b => b.id);
      } else {
        if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
        branchIds = [branchId];
      }
      // All active memberships across branches pass 1000; the per-student lookups below
      // then carry that many ids, so they are chunked and paged too.
      const { data } = await allRows(() => db.from("memberships")
        .select("id, branch_id, category, hours_per_day, hours_per_day_weekend, monthly_fee, start_date, end_date, cabin_no, is_paused, hold_days, fee_due, total_paid, renewed_from_membership_id, students(id, name, phone), branches(name)")
        .in("branch_id", branchIds)
        .eq("is_active", true)
        .order("end_date"));
      type MemRow = { id: string; branch_id: string; category: string; hours_per_day: number; hours_per_day_weekend: number | null; monthly_fee: number; start_date: string; end_date: string; cabin_no: string | null; is_paused: boolean; hold_days: number; fee_due: number; total_paid: number; students: { id: string; name: string; phone: string } | null; branches: { name: string } | null };
      const studentIds = (data as MemRow[] ?? []).map(m => m.students?.id).filter((id): id is string => !!id);
      // Per student: the last pending cashback (pending_cashback), every pending cashback (the
      // renewal dialog has to show the same total renew_membership will charge, which applies
      // EVERY pending cashback, not just one) and the unbilled Pay Later overtime. Worked out
      // by the database in one call (migration 053); the chunked row lookups are the previous
      // method, kept only for a database without 053. Both fill the same three maps.
      type Cb = { cashback_type: string; cashback_value: number };
      const cashbackByStudent = new Map<string, Cb & { student_id?: string }>();
      const allCashbacksByStudent = new Map<string, Cb[]>();
      const overtimeDueByStudent = new Map<string, number>();
      const dues = await db.rpc("active_member_dues", { p_branch_ids: branchIds });
      if (!dues.error && dues.data) {
        for (const [sid, list] of Object.entries(dues.data.cashbacks ?? {}) as [string, Cb[]][]) {
          allCashbacksByStudent.set(sid, list);
          // Same object shape as the row the previous lookup returned.
          if (list.length) cashbackByStudent.set(sid, { student_id: sid, ...list[list.length - 1] });
        }
        for (const [sid, due] of Object.entries(dues.data.overtime ?? {})) overtimeDueByStudent.set(sid, Number(due));
      } else {
        console.error("active_member_dues unavailable, reading rows instead:", dues.error?.message);
        const { data: pendingCashbacks } = await allRowsIn(studentIds, (ids) =>
          db.from("cashbacks").select("student_id, cashback_type, cashback_value").in("student_id", ids).eq("status", "pending"));
        for (const c of (pendingCashbacks ?? []) as (Cb & { student_id: string })[]) {
          cashbackByStudent.set(c.student_id, c);
          allCashbacksByStudent.set(c.student_id, [...(allCashbacksByStudent.get(c.student_id) ?? []), { cashback_type: c.cashback_type, cashback_value: c.cashback_value }]);
        }
        const { data: unbilledOvertimeData, error: otErr } = await allRowsIn<{ student_id: string; billed_amount: number | null }>(studentIds, (ids) =>
          db.from("overtime_sessions").select("student_id, billed_amount")
            .in("student_id", ids).is("billed_at", null).eq("excluded", false));
        if (otErr) throw new Error(dbMessage(otErr));
        for (const o of unbilledOvertimeData ?? []) {
          overtimeDueByStudent.set(o.student_id, (overtimeDueByStudent.get(o.student_id) ?? 0) + Number(o.billed_amount ?? 0));
        }
      }

      const members = (data as MemRow[] ?? []).map(m => ({
        membership_id: m.id,
        branch_id: m.branch_id,
        branches: m.branches,
        student_id: m.students?.id,
        student_name: m.students?.name,
        student_phone: m.students?.phone,
        category: m.category,
        hours_per_day: m.hours_per_day,
        hours_per_day_weekend: m.hours_per_day_weekend,
        monthly_fee: m.monthly_fee,
        cabin_no: m.cabin_no,
        start_date: m.start_date,
        end_date: m.end_date,
        is_paused: m.is_paused,
        hold_days: m.hold_days,
        fee_due: m.fee_due,
        total_paid: m.total_paid,
        pending_cashback: m.students?.id ? (cashbackByStudent.get(m.students.id) ?? null) : null,
        pending_cashbacks: m.students?.id ? (allCashbacksByStudent.get(m.students.id) ?? []) : [],
        unbilled_overtime_due: m.students?.id ? (overtimeDueByStudent.get(m.students.id) ?? 0) : 0,
      }));

      // Remind staff to collect renewal during the student's final week of validity —
      // kept alive (re-upserted) every time this list loads, resolved on renew/close.
      // Batched: this used to call createAlert once per expiring member (two queries each,
      // one after another: about 3 s at 1,500 members). The end state is the same as that
      // loop's, member by member in list order:
      //   - exactly one pending expiry alert already there: it gets the last due date and
      //     message, and keeps its own branch (createAlert's update path);
      //   - none: one is inserted, with the branch of the student's first expiring
      //     membership and the due date and message of the last (insert, then updates);
      //   - two or more: createAlert's maybeSingle() saw none, so every pass inserted a
      //     new row; that is kept as it was.
      const today = todayISO();
      const weekOut = addDays(today, 7);
      const expiring = members.filter((m) => m.student_id && m.end_date >= today && m.end_date <= weekOut)
        .map((m) => ({
          studentId: m.student_id as string, branchId: m.branch_id, dueDate: m.end_date,
          message: `${m.student_name}'s membership expires on ${m.end_date}. Remind them to renew.`,
        }));
      if (expiring.length) {
        const { data: existing, error: exErr } = await allRowsIn<{ id: string; student_id: string; branch_id: string }>(
          expiring.map((e) => e.studentId),
          (ids) => db.from("alerts").select("id, student_id, branch_id")
            .in("student_id", ids).eq("alert_type", "expiry").eq("status", "pending"),
        );
        // As before, a failed alert step never fails the member list itself.
        if (exErr) console.error("Failed to read expiry alerts:", exErr.message);
        const existingByStudent = new Map<string, { id: string; branch_id: string }[]>();
        for (const a of existing ?? []) existingByStudent.set(a.student_id, [...(existingByStudent.get(a.student_id) ?? []), a]);
        const passesByStudent = new Map<string, typeof expiring>();
        for (const e of expiring) passesByStudent.set(e.studentId, [...(passesByStudent.get(e.studentId) ?? []), e]);

        const updates: Record<string, unknown>[] = [];
        const inserts: Record<string, unknown>[] = [];
        const newAlert = (e: typeof expiring[number], branchId: string) => ({
          student_id: e.studentId, branch_id: branchId, alert_type: "expiry", due_date: e.dueDate, message: e.message,
        });
        for (const [studentId, passes] of exErr ? [] : passesByStudent) {
          const found = existingByStudent.get(studentId) ?? [];
          const last = passes[passes.length - 1];
          if (found.length === 1) {
            updates.push({ id: found[0].id, student_id: studentId, branch_id: found[0].branch_id, alert_type: "expiry", status: "pending", due_date: last.dueDate, message: last.message });
          } else if (found.length === 0) {
            inserts.push(newAlert(last, passes[0].branchId));
          } else {
            for (const p of passes) inserts.push(newAlert(p, p.branchId));
          }
        }
        // Upsert on the primary key: only the columns sent are written, the rest of each
        // existing row (created_at …) stays as it was.
        if (updates.length) {
          const { error: upErr } = await db.from("alerts").upsert(updates, { onConflict: "id" });
          if (upErr) console.error("Failed to refresh expiry alerts:", upErr.message);
        }
        if (inserts.length) {
          const { error: insErr } = await db.from("alerts").insert(inserts);
          if (insErr) console.error("Failed to create expiry alerts:", insErr.message);
        }
      }

      return json({ members });
    }

    // Mid-cycle plan change (temp <-> permanent, or an hours/day change) on the CURRENT
    // active membership — doesn't touch the expiry date or months_paid, just prorates the
    // difference between old and new daily rate over the days remaining in the cycle.
    // Logged to membership_plan_changes so the closure summary can show every plan a
    // student was on during this membership period.
    if (action === "change_membership_plan") {
      const { membershipId, newCategory, newHoursPerDay, newEndDate } = payload;
      if (!["temporary", "permanent"].includes(newCategory)) return err("Invalid category");
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      { const gap = notStartedYetMessage(mem, "change the plan from the membership that is running now"); if (gap) return err(gap); }
      if (!mem.is_active) return err("Membership is not active");

      const newHours = Number(newHoursPerDay);
      const newMonthlyFee = await getMembershipPackage(db, newHours, newCategory);
      if (!newMonthlyFee) return err("Invalid membership package for that category/hours combination");
      const planUnchanged = newCategory === mem.category && newHours === Number(mem.hours_per_day);
      const wantsEndDateChange = newEndDate && newEndDate !== mem.end_date;
      if (planUnchanged && !wantsEndDateChange) {
        return err("That's already the current plan");
      }
      // A membership can't end before it starts — this is the same hand-edited end_date
      // that once collapsed to 1 day after start_date and blew up the per-day rate used by
      // Quit/Delete Membership (see membershipTotalDays). That's now floored so it can't
      // overcharge, but there's no legitimate reason to allow the date itself to be invalid.
      if (wantsEndDateChange && newEndDate < mem.start_date) {
        return err("End date can't be before the membership's start date");
      }

      // An expired membership can still have its due/end date corrected — staff routinely fix
      // a date that was mistyped at signup, or extend one that lapsed over a holiday, and
      // forcing a renewal to do that would fabricate a payment that never happened. The plan
      // itself stays locked though: proration is computed over days remaining, and on an
      // expired membership that count is zero or negative, so a category/hours change here
      // would bill a nonsense amount.
      const alreadyExpired = mem.end_date < todayISO();
      if (alreadyExpired && !planUnchanged) {
        return err("The membership has expired. Renew it before changing the plan. The expiry date can still be corrected on its own.");
      }

      const today = todayISO();
      const remainingDays = Math.max(1, Math.ceil((new Date(mem.end_date + "T12:00:00").getTime() - new Date(today + "T12:00:00").getTime()) / 86_400_000));
      const oldDailyRate = Number(mem.monthly_fee) / 30;
      const newDailyRate = newMonthlyFee / 30;
      const proratedAmount = Math.round((newDailyRate - oldDailyRate) * remainingDays);

      // Reassign the cabin/seat if the category is changing, same as at renewal.
      let seatType = mem.seat_type;
      let deskId = mem.desk_id;
      let cabinNo = mem.cabin_no;
      if (newCategory !== mem.category) {
        if (mem.desk_id) {
          await db.from("desks").update({ status: "free", seat_type: "floating", assigned_student_id: null }).eq("id", mem.desk_id);
          deskId = null;
          cabinNo = null;
        }
        seatType = newCategory === "permanent" ? "fixed" : "floating";
        if (newCategory === "permanent") {
          const { data: freeDesk } = await db.from("desks").select("*")
            .eq("branch_id", mem.branch_id).eq("status", "free").order("sort_order").limit(1).maybeSingle();
          if (!freeDesk) return err("No cabin available for permanent membership");
          if (!(await claimDesk(db, freeDesk.id, mem.student_id))) {
            return err("This cabin was just taken. Try again.");
          }
          deskId = freeDesk.id;
          cabinNo = freeDesk.label;
        }
      }

      // A cheaper plan credits the difference against fee_due (and banks any leftover as
      // cashback, same pattern as a discount); a pricier plan adds to fee_due to be collected.
      let newFeeDue = Number(mem.fee_due);
      let bankedAsCashback = 0;
      if (proratedAmount > 0) {
        newFeeDue += proratedAmount;
      } else if (proratedAmount < 0) {
        const credit = -proratedAmount;
        const appliedToFee = Math.min(credit, newFeeDue);
        newFeeDue -= appliedToFee;
        bankedAsCashback = credit - appliedToFee;
        if (bankedAsCashback > 0) {
          await db.from("cashbacks").insert({
            student_id: mem.student_id, branch_id: mem.branch_id,
            month_label: new Date().toLocaleString("en-US", { month: "long", year: "numeric" }),
            cashback_type: "fixed", cashback_value: bankedAsCashback,
            notes: "Banked from a plan downgrade credit that exceeded the pending fee",
            granted_by_staff_id: staff.id,
          });
        }
      }

      // due_date is always the day right after end_date (the inclusive-end billing
      // convention — see endDateForMonths) — a manual end-date edit must shift it in step
      // so the two never drift apart.
      await db.from("memberships").update({
        category: newCategory, hours_per_day: newHours, monthly_fee: newMonthlyFee,
        seat_type: seatType, desk_id: deskId, cabin_no: cabinNo, fee_due: newFeeDue,
        ...(wantsEndDateChange ? { end_date: newEndDate, due_date: addDays(newEndDate, 1) } : {}),
      }).eq("id", membershipId);

      if (!planUnchanged) {
        await db.from("membership_plan_changes").insert({
          membership_id: membershipId, student_id: mem.student_id, branch_id: mem.branch_id,
          old_category: mem.category, old_hours_per_day: mem.hours_per_day, old_monthly_fee: mem.monthly_fee,
          new_category: newCategory, new_hours_per_day: newHours, new_monthly_fee: newMonthlyFee,
          prorated_amount: proratedAmount, changed_by_staff_id: staff.id,
        });
      }
      if (wantsEndDateChange) {
        await db.from("membership_edits").insert({
          membership_id: membershipId, student_id: mem.student_id, branch_id: mem.branch_id,
          edit_type: "end_date", old_value: mem.end_date, new_value: newEndDate,
          changed_by_staff_id: staff.id,
        });
      }

      await refreshStudentStatus(db, mem.student_id);
      return json({ ok: true, proratedAmount, newFeeDue, bankedAsCashback, remainingDays });
    }

    // Reassign a permanent member to a different cabin/desk — e.g. they asked to move, or
    // the current desk needs to be freed up for maintenance.
    if (action === "change_membership_cabin") {
      const { membershipId, deskId: newDeskId } = payload;
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      if (!mem.is_active) return err("Membership is not active");
      if (mem.end_date < todayISO()) return err("The membership has expired. Renew it before changing the cabin.");
      if (mem.category !== "permanent") return err("Only permanent memberships have an assigned cabin");

      const { data: newDesk } = await db.from("desks").select("*").eq("id", newDeskId).eq("branch_id", mem.branch_id).single();
      if (!newDesk) return err("Desk not found");
      if (newDesk.status !== "free") return err("Selected cabin is not available");

      // Claim the new cabin before releasing the old one — losing the race must leave them
      // on their existing seat rather than with none at all.
      if (!(await claimDesk(db, newDesk.id, mem.student_id))) {
        return err("This cabin was just taken. Pick another one.");
      }
      if (mem.desk_id) {
        await db.from("desks").update({ status: "free", seat_type: "floating", assigned_student_id: null }).eq("id", mem.desk_id);
      }
      await db.from("memberships").update({ desk_id: newDesk.id, cabin_no: newDesk.label }).eq("id", membershipId);
      await db.from("membership_edits").insert({
        membership_id: membershipId, student_id: mem.student_id, branch_id: mem.branch_id,
        edit_type: "cabin", old_value: mem.cabin_no, new_value: newDesk.label,
        changed_by_staff_id: staff.id,
      });

      // If they're currently mid-session in the old cabin, move the active booking's desk too.
      const { data: activeBooking } = await db.from("bookings").select("id, desk_id")
        .eq("membership_id", membershipId).eq("status", "active").maybeSingle();
      if (activeBooking) {
        await db.from("bookings").update({ desk_id: newDesk.id }).eq("id", activeBooking.id);
        await db.from("desks").update({ current_booking_id: activeBooking.id }).eq("id", newDesk.id);
      }

      return json({ ok: true, cabinNo: newDesk.label });
    }

    // ─── RENEW MEMBERSHIP ───
    if (action === "renew_membership") {
      const {
        membershipId, monthsPaid, paymentMode, cashAmount, upiAmount, advanceAmount, category, hoursPerDay,
        isCustomPlan, customAmount, weekendHours,
        isCustomDays, customDays, customDaysAmount, startDate: customStartDate, expectedTotal,
      } = payload;
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      // Renewal creates a new membership row and charges for it, so a double-submit (an
      // impatient second click, a stale tab) would bill the student twice and leave two
      // memberships behind. The fee_due check below can't catch that — a fully-paid renewal
      // leaves the old row at 0 due, so the second attempt sails straight past it. Same
      // re-entry guard delete_membership already uses.
      if (!mem.is_active) {
        return err("This membership was already renewed or ended. Refresh the page.");
      }
      if (Number(mem.fee_due ?? 0) > 0) {
        return err(`This membership still has ₹${Number(mem.fee_due)} pending. Clear it before renewing.`);
      }
      // RSP R4: an on-hold membership has a moving end date (resuming extends it) and an open
      // hold row — renewing it used to leave that hold open forever on the old membership.
      if (mem.is_paused) return err("This membership is on hold. Resume it before renewing.");
      // RSP R4: this membership is itself an early renewal that hasn't started yet.
      if (mem.start_date > todayISO()) {
        return err(`This student already renewed early. The new period starts on ${mem.start_date}. To change it, cancel the early renewal first.`);
      }
      const kind = renewalKind(mem.end_date, todayISO());

      const wasCustomPlan = mem.hours_per_day_weekend != null;
      const newCategory = category ?? mem.category;

      // A custom plan renews the same way it was created — a negotiated amount and
      // weekday/weekend hours instead of a fee_config package lookup. If the renewal
      // doesn't explicitly re-specify custom terms, the expiring membership's own custom
      // amount/hours just carry forward unchanged.
      let monthlyFee: number;
      let newHoursPerDay: number;
      let newWeekendHours: number | null = null;
      if (isCustomPlan || (wasCustomPlan && isCustomPlan === undefined)) {
        monthlyFee = customAmount != null ? Number(customAmount) : Number(mem.monthly_fee);
        if (!(monthlyFee > 0)) return err("Enter a valid custom amount");
        newHoursPerDay = hoursPerDay != null ? Number(hoursPerDay) : Number(mem.hours_per_day);
        if (!(newHoursPerDay > 0)) return err("Enter valid weekday hours");
        newWeekendHours = weekendHours != null ? Number(weekendHours) : Number(mem.hours_per_day_weekend ?? newHoursPerDay);
      } else {
        newHoursPerDay = Number(hoursPerDay ?? mem.hours_per_day);
        const pkgFee = await getMembershipPackage(db, newHoursPerDay, newCategory);
        if (!pkgFee) return err("Invalid membership package");
        monthlyFee = pkgFee;
      }

      // RSP R3: an early renewal keeps the same plan. The new membership becomes the active one
      // straight away, so a different plan would apply to the days the student already paid for
      // under the old one (a free upgrade, or a downgrade nobody asked for). Change Plan works
      // normally once the new period has started.
      if (kind === "early") {
        const oldWeekend = mem.hours_per_day_weekend != null ? Number(mem.hours_per_day_weekend) : null;
        if (newCategory !== mem.category || newHoursPerDay !== Number(mem.hours_per_day) || (newWeekendHours ?? null) !== oldWeekend) {
          return err(`An early renewal keeps the same plan (${mem.category}, ${mem.hours_per_day}h/day). Renew on this plan now, then use Change Plan from ${addDays(mem.end_date, 1)}.`);
        }
      }

      // Same custom-day-count model as create_membership — bypasses the whole-month billing
      // entirely, auto-prorated from monthlyFee but overridable via customDaysAmount.
      const isCustomDaysPlan = !!isCustomDays;
      let months: number;
      let discount: number;
      let gross: number;
      let customDaysCount: number | null = null;
      if (isCustomDaysPlan) {
        customDaysCount = Number(customDays);
        if (!(customDaysCount > 0)) return err("Enter a valid number of days");
        months = Math.max(1, Math.round(customDaysCount / 30));
        discount = 0;
        gross = customDaysAmount != null && customDaysAmount !== ""
          ? Number(customDaysAmount)
          : Math.round((monthlyFee / 30) * customDaysCount);
        if (!(gross > 0)) return err("Enter a valid amount collected");
      } else {
        months = Number(monthsPaid) || 1;
        discount = multiMonthDiscount(months);
        gross = monthlyFee * months;
      }
      const totalBeforeCashback = gross * (1 - discount / 100);

      const { cashbackAmount, contribs: cashbackContribs } = await settlePendingCashbacks(db, mem.student_id, totalBeforeCashback);

      // Any "Pay Later" overtime logged since the last settlement gets folded into this
      // renewal's bill — each row already carries its own flat-rate-computed charge from
      // checkout time (computeOvertimeCharge), so this just sums what's still unbilled
      // rather than re-deriving an amount from raw minutes.
      const { data: unbilledOvertime } = await db.from("overtime_sessions").select("id, overtime_minutes, billed_amount")
        .eq("student_id", mem.student_id).is("billed_at", null).eq("excluded", false);
      const overtimeMinutes = (unbilledOvertime ?? []).reduce((s: number, o: { overtime_minutes: number }) => s + Number(o.overtime_minutes), 0);
      const overtimeDue = (unbilledOvertime ?? []).reduce((s: number, o: { billed_amount: number | null }) => s + Number(o.billed_amount ?? 0), 0);

      const totalFee = totalBeforeCashback - cashbackAmount + overtimeDue;

      // Full payment records totalFee as collected, so it has to be the amount the renewal
      // form showed staff. The forms used to leave out unbilled overtime and count only one
      // of several pending cashbacks, so the ledger could claim money nobody was asked for
      // (or a split payment was rejected as not adding up). expectedTotal is what the form
      // displayed; a mismatch means its data was stale, so stop before anything is written.
      if (advanceAmount == null && expectedTotal != null && Math.abs(Number(expectedTotal) - totalFee) > 0.5) {
        const parts = [
          `₹${Math.round(totalBeforeCashback * 100) / 100} renewal`,
          cashbackAmount > 0 && `− ₹${Math.round(cashbackAmount * 100) / 100} cashback`,
          overtimeDue > 0 && `+ ₹${overtimeDue} unbilled overtime`,
        ].filter(Boolean).join(" ");
        return err(`The amount due is ₹${Math.round(totalFee * 100) / 100} (${parts}), not the ₹${expectedTotal} shown. Refresh the page and renew again.`);
      }
      if (advanceAmount != null) {
        const adv = Number(advanceAmount);
        if (!(adv >= 0)) return err("Enter a valid advance amount");
        if (Math.round(adv * 100) > Math.round(totalFee * 100)) {
          return err(`The advance (₹${adv}) is more than the ₹${Math.round(totalFee * 100) / 100} due. Choose Full payment instead.`);
        }
      }

      const feePaid = advanceAmount != null ? Number(advanceAmount) : totalFee;
      const feeDue = Math.max(totalFee - feePaid, 0);

      const today = todayISO();
      // RSP R2 — the start date follows from the renewal kind:
      //  • early (on or before end_date): the day after end_date, fixed. The student keeps every
      //    remaining day; this is the one case where the new period starts in the future.
      //  • grace (within MEMBERSHIP_GRACE_DAYS after end_date): also the day after end_date, fixed
      //    — the owner's rule is that grace days count as used whether or not the student came.
      //  • late: today by default; staff may backdate (a renewal actually paid a few days ago),
      //    but never into the old period and never into the future.
      // The current end_date is the last day covered (inclusive), so starting on it again would
      // double-count it — and staff picking "today" during the early window used to silently
      // throw away the student's remaining days.
      const continuationStart = addDays(mem.end_date, 1);
      let startDate: string;
      if (kind === "late") {
        startDate = customStartDate || today;
        if (!isISODate(startDate)) return err("Invalid start date");
        if (startDate > today) return err("Start date cannot be in the future");
        if (startDate < continuationStart) {
          return err(`The start date can't be before ${continuationStart} , or it would overlap the previous plan.`);
        }
      } else {
        if (customStartDate && customStartDate !== continuationStart) {
          return err(`This is ${kind === "early" ? "an early" : "a grace-period"} renewal, so the new period starts on ${continuationStart}, the day after the current plan ends.`);
        }
        startDate = continuationStart;
      }
      // Checked before anything is written: insertPaymentTransactions throws on a split that
      // doesn't add up, and by then the renewal would already be half done.
      if (paymentMode === "split" && feePaid > 0) {
        const splitPaise = Math.round(((Number(cashAmount) || 0) + (Number(upiAmount) || 0)) * 100);
        if (splitPaise !== Math.round(feePaid * 100)) return err("Cash + UPI amounts must add up to the total");
      }
      const endDate = isCustomDaysPlan ? addDays(startDate, customDaysCount! - 1) : endDateForMonths(startDate, months);
      const dueDate = isCustomDaysPlan ? addDays(endDate, 1) : addDays(endDateForMonths(startDate, 1), 1);
      const monthLabel = new Date(startDate).toLocaleString("en-US", { month: "long", year: "numeric" });

      // Claim the renewal before writing anything: switch the old membership off only if it's
      // still active. The is_active check above is a separate read, so two submissions landing
      // together could both pass it and create two memberships with two charges — only one
      // request gets a row back here, and the other stops before anything is written. Every
      // failure below switches the old membership back on, so a failed renewal never leaves
      // the student with no membership at all.
      const { data: claimedRows, error: claimErr } = await db.from("memberships").update({ is_active: false })
        .eq("id", membershipId).eq("is_active", true).select("id");
      if (claimErr) return dbErr(claimErr);
      if (!claimedRows?.length) {
        return err("This membership was already renewed or ended. Refresh the page.");
      }
      const restoreOldMembership = () => db.from("memberships").update({ is_active: true }).eq("id", membershipId);

      // Plan can change on renewal — reassign the cabin/seat if the category changed. A new
      // cabin is claimed before the old one is released (and the old one only once the new
      // membership exists), so a failure part-way can't leave the student without a seat.
      let seatType = mem.seat_type;
      let deskId = mem.desk_id;
      let cabinNo = mem.cabin_no;
      let claimedNewDeskId: string | null = null;
      const categoryChanged = newCategory !== mem.category;
      if (categoryChanged) {
        deskId = null;
        cabinNo = null;
        seatType = newCategory === "permanent" ? "fixed" : "floating";
        if (newCategory === "permanent") {
          const { data: freeDesk } = await db.from("desks").select("*")
            .eq("branch_id", mem.branch_id).eq("status", "free").order("sort_order").limit(1).maybeSingle();
          if (!freeDesk) {
            await restoreOldMembership();
            return err("No cabin available for permanent membership");
          }
          if (!(await claimDesk(db, freeDesk.id, mem.student_id))) {
            await restoreOldMembership();
            return err("This cabin was just taken. Try again.");
          }
          deskId = freeDesk.id;
          cabinNo = freeDesk.label;
          claimedNewDeskId = freeDesk.id;
        }
      }

      const { data: newMem, error: mErr } = await db.from("memberships").insert({
        student_id: mem.student_id, branch_id: mem.branch_id,
        category: newCategory, seat_type: seatType,
        desk_id: deskId, cabin_no: cabinNo,
        month: monthLabel, hours_per_day: newHoursPerDay, hours_per_day_weekend: newWeekendHours,
        timings: mem.timings ?? '', start_date: startDate, end_date: endDate,
        due_date: dueDate, months_paid: months, discount_percent: discount,
        monthly_fee: monthlyFee, total_paid: feePaid, fee_due: feeDue,
        payment_mode: storedPaymentMode(paymentMode), created_by_staff_id: staff.id,
        // RSP: which membership this continued (Cancel Early Renewal restores it) and the plan's
        // own price/length (the exact per-day rate for a Delete refund).
        renewed_from_membership_id: mem.id,
        plan_amount: Math.round(totalBeforeCashback * 100) / 100,
        plan_days: isCustomDaysPlan ? customDaysCount : daysBetween(startDate, endDate) + 1,
      }).select("id").single();
      if (mErr) {
        if (claimedNewDeskId) {
          await db.from("desks").update({ status: "free", seat_type: "floating", assigned_student_id: null }).eq("id", claimedNewDeskId);
        }
        await restoreOldMembership();
        return dbErr(mErr);
      }
      // The new membership exists — only now is it safe to give up the old cabin.
      if (categoryChanged && mem.desk_id) {
        await db.from("desks").update({ status: "free", seat_type: "floating", assigned_student_id: null }).eq("id", mem.desk_id);
      }

      // The payment covers unbilled member overtime and the renewal itself. Each part is
      // recorded under its own category so Revenue's Overtime figure includes member overtime.
      // Overtime is paid off first: whatever a partial advance leaves unpaid stays on the new
      // membership's fee_due, and record_payment books that as membership — so the leftover
      // is always the renewal part, and every rupee ends up under the right heading.
      const r2 = (n: number) => Math.round(n * 100) / 100;
      const overtimePaidNow = r2(Math.min(feePaid, overtimeDue));
      const renewalPaidNow = r2(feePaid - overtimePaidNow);
      let otCash: number | undefined, otUpi: number | undefined, renCash: number | undefined, renUpi: number | undefined;
      if (paymentMode === "split") {
        const cash = r2(Number(cashAmount) || 0);
        const upi = r2(Number(upiAmount) || 0);
        otCash = r2(Math.min(overtimePaidNow, cash));
        otUpi = r2(overtimePaidNow - otCash);
        renCash = r2(cash - otCash);
        renUpi = r2(upi - otUpi);
      }
      const ledgerBase = { student_id: mem.student_id, branch_id: mem.branch_id, membership_id: newMem!.id, created_by_staff_id: staff.id };
      await insertPaymentTransactions(db, {
        ...ledgerBase, category: "overtime",
        notes: `Overtime (${overtimeMinutes}m, Pay Later) settled at renewal`,
      }, paymentMode, overtimePaidNow, otCash, otUpi);
      await insertPaymentTransactions(db, {
        ...ledgerBase, category: "membership",
        notes: [
          kind === "early" ? `Renewal (early, starts ${startDate})` : kind === "grace" ? `Renewal (grace, from ${startDate})` : "Renewal",
          cashbackAmount > 0 ? `₹${r2(cashbackAmount)} cashback applied` : null,
        ].filter(Boolean).join(", "),
      }, paymentMode, renewalPaidNow, renCash, renUpi);

      // (The old membership was already switched off above, as the renewal's claim.)
      await db.from("alerts").update({ status: "resolved" }).eq("student_id", mem.student_id).eq("alert_type", "expiry").eq("status", "pending");

      for (const c of cashbackContribs) {
        await db.from("cashbacks").update({
          status: "redeemed", redeemed_membership_id: newMem!.id,
          redeemed_amount: c.amount, redeemed_at: new Date().toISOString(),
        }).eq("id", c.id);
      }

      if (unbilledOvertime?.length) {
        // billed_amount is already correct per-row (set at checkout time) — only mark
        // settled, don't overwrite each row with the aggregate sum.
        await db.from("overtime_sessions").update({ billed_at: new Date().toISOString() })
          .in("id", unbilledOvertime.map((o: { id: string }) => o.id));
      }

      await refreshStudentStatus(db, mem.student_id);
      return json({
        ok: true, membershipId: newMem!.id, kind, startDate, endDate,
        cashbackApplied: cashbackAmount > 0 ? cashbackAmount : null,
        overtimeCharged: overtimeDue > 0 ? overtimeDue : null,
      });
    }

    // RSP R6 — undo an early renewal before its new period starts (a mistake, or the student
    // changed their mind). Puts the student back exactly where they were: the previous
    // membership active again with its own end date, the renewal money refunded, cashbacks
    // that renewal used back to pending, and anything recorded in the meantime moved back.
    // Overtime that was settled inside the renewal stays settled — it was owed regardless.
    // Money is never deleted from the books: the refund is its own payout row.
    if (action === "cancel_early_renewal") {
      const { membershipId, reason } = payload;
      if (!reason || !String(reason).trim()) return err("A reason is required to cancel an early renewal");
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      if (!mem.is_active) return err("This membership is no longer active. Refresh the page.");
      if (!(mem.start_date > todayISO())) {
        return err("This renewal has already started and can't be cancelled. Use Delete Membership instead.");
      }
      if (!mem.renewed_from_membership_id) return err("This membership isn't an early renewal.");
      if (mem.is_paused) return err("This membership is on hold. Resume it before cancelling the early renewal.");

      const { data: prev } = await db.from("memberships").select("*").eq("id", mem.renewed_from_membership_id).single();
      if (!prev) return err("The membership this renewed could not be found.");
      if (prev.is_active) return err("The previous membership is already active. Refresh the page.");
      if (prev.branch_id !== mem.branch_id) {
        return err("The student moved branch after renewing early, so the old membership can't be restored. Use Delete Membership once the new period starts.");
      }

      // Renewal money actually received for the new membership: its "membership" ledger rows
      // (the renewal payment plus anything paid later against its dues). Its "overtime" rows
      // were old overtime settled at renewal and stay settled.
      const { data: paidRows, error: paidErr } = await db.from("transactions").select("amount")
        .eq("membership_id", mem.id).eq("category", "membership");
      if (paidErr) return dbErr(paidErr, 500);
      const refund = Math.round((paidRows ?? []).reduce((sum, t: { amount: number }) => sum + Number(t.amount), 0) * 100) / 100;

      // Claim first (only one cancel can win), then restore — same pattern as renewal itself.
      const { data: endedRows, error: endErr } = await db.from("memberships").update({ is_active: false, fee_due: 0 })
        .eq("id", mem.id).eq("is_active", true).select("id");
      if (endErr) return dbErr(endErr);
      if (!endedRows?.length) return err("This membership is no longer active. Refresh the page.");

      // Hold days taken during the gap pushed the NEW end date out; they belong to the old period.
      const gapHoldDays = Number(mem.hold_days ?? 0);
      const { error: restoreErr } = await db.from("memberships").update({
        is_active: true,
        end_date: gapHoldDays > 0 ? addDays(prev.end_date, gapHoldDays) : prev.end_date,
        hold_days: Number(prev.hold_days ?? 0) + gapHoldDays,
      }).eq("id", prev.id);
      if (restoreErr) {
        await db.from("memberships").update({ is_active: true }).eq("id", mem.id);
        return err(`Couldn't restore the previous membership. ${dbMessage(restoreErr)}`, 500);
      }

      // Attendance / overtime / holds recorded against the new membership during the gap belong
      // to the period that was actually running.
      await db.from("bookings").update({ membership_id: prev.id }).eq("membership_id", mem.id);
      await db.from("overtime_sessions").update({ membership_id: prev.id }).eq("membership_id", mem.id);
      await db.from("membership_holds").update({ membership_id: prev.id }).eq("membership_id", mem.id);
      // Cashbacks this renewal used as a discount go back to pending for the next renewal.
      await db.from("cashbacks").update({
        status: "pending", redeemed_membership_id: null, redeemed_amount: null, redeemed_at: null,
      }).eq("redeemed_membership_id", mem.id).eq("status", "redeemed");

      if (refund > 0) {
        await recordPayout(db, {
          student_id: mem.student_id, branch_id: mem.branch_id, payout_type: "membership_refund",
          amount: refund, notes: `Early renewal cancelled, renewal money refunded. Reason: ${String(reason).trim()}`,
          created_by_staff_id: staff.id,
        });
      }
      await db.from("membership_edits").insert({
        membership_id: mem.id, student_id: mem.student_id, branch_id: mem.branch_id,
        edit_type: "cancel_early_renewal", old_value: `${mem.start_date} → ${mem.end_date}`,
        new_value: String(reason).trim(), changed_by_staff_id: staff.id,
      });

      await refreshStudentStatus(db, mem.student_id);
      return json({ ok: true, refund, restoredMembershipId: prev.id, restoredEndDate: gapHoldDays > 0 ? addDays(prev.end_date, gapHoldDays) : prev.end_date });
    }

    // ─── CLOSE MEMBERSHIP ───
    if (action === "get_membership_closure_summary") {
      const { membershipId } = payload;
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      { const gap = notStartedYetMessage(mem, "close the membership that is running now"); if (gap) return err(gap); }

      const { data: locker } = await db.from("lockers").select("*")
        .eq("student_id", mem.student_id).eq("is_active", true).maybeSingle();
      const { data: foodPass } = await db.from("food_passes").select("*")
        .eq("student_id", mem.student_id).maybeSingle();
      const { data: unbilledOvertime } = await db.from("overtime_sessions").select("overtime_minutes, billed_amount")
        .eq("student_id", mem.student_id).is("billed_at", null).eq("excluded", false);
      const { data: planChanges } = await db.from("membership_plan_changes").select("*")
        .eq("membership_id", membershipId).order("created_at", { ascending: true });
      const { total: unpaidFoodTotal } = await unpaidFoodBillsFor(db, mem.student_id);

      const membershipDue = Number(mem.fee_due ?? 0);
      const lockerDue = Number(locker?.fee_due ?? 0);
      // The caution deposit is owed back to the student once the locker is given up —
      // it's a credit against whatever else they owe, not revenue.
      const lockerDepositRefund = locker && !locker.deposit_returned ? Number(locker.deposit_amount ?? 0) : 0;
      const foodPassBalance = Number(foodPass?.balance ?? 0);
      const foodPassRefund = Math.max(foodPassBalance, 0);
      const foodPassOwed = Math.max(-foodPassBalance, 0);
      const cashbackBase = Number(mem.monthly_fee) * Number(mem.months_paid);
      const { cashbackAmount } = await settlePendingCashbacks(db, mem.student_id, cashbackBase);
      const overtimeMinutes = (unbilledOvertime ?? []).reduce((s: number, o: { overtime_minutes: number }) => s + Number(o.overtime_minutes), 0);
      const overtimeDue = (unbilledOvertime ?? []).reduce((s: number, o: { billed_amount: number | null }) => s + Number(o.billed_amount ?? 0), 0);

      // Overstay (RSP O1–O3): only up to the last member check-in after expiry. This preview
      // returns the full charge; the dialog strikes it through if staff tick "waive".
      const { overstayDays, overstayCharge, lastVisitDate, overstayDailyRate } = await computeOverstay(db, mem);

      const totalOwed = membershipDue + lockerDue + foodPassOwed + unpaidFoodTotal + overtimeDue + overstayCharge;
      const totalCredit = lockerDepositRefund + foodPassRefund + cashbackAmount;
      const netAmount = totalOwed - totalCredit;

      return json({
        membershipDue, lockerDue, lockerDepositRefund,
        foodPassBalance, foodPassRefund, foodPassOwed, unpaidFoodTotal,
        cashbackAmount, overtimeMinutes, overtimeDue,
        overstayDays, overstayCharge, lastVisitDate, overstayDailyRate,
        planEndDate: mem.end_date,
        totalOwed, totalCredit, netAmount,
        canClose: true,
        locker: locker ?? null,
        planChanges: planChanges ?? [],
      });
    }

    // Shared by get_membership_delete_summary and delete_membership so the preview and
    // the actual execution can never disagree — computes every owed/credit line close_membership
    // does (locker, food pass, cashback, overtime), plus the prorated refund for unused days
    // that's unique to a deletion. "Membership amount paid" for the prorated formula is the
    // pre-multi-month-discount gross (monthly_fee * months_paid), per how it was specified;
    // the raw result is capped at total_paid + fee_due (what the student will have been
    // charged in total once this same settlement collects the outstanding balance below) —
    // NOT total_paid alone, since that would short the refund by exactly the still-unpaid
    // balance whenever the membership was only partially paid off.
    async function computeDeleteSettlement(
      mem: Record<string, any>, waiveOverstayCharge = false, withholdLockerDeposit = false, waiveProratedRefund = false,
    ) {
      const { data: locker } = await db.from("lockers").select("*")
        .eq("student_id", mem.student_id).eq("is_active", true).maybeSingle();
      const { data: foodPass } = await db.from("food_passes").select("*")
        .eq("student_id", mem.student_id).maybeSingle();
      const { data: unbilledOvertime } = await db.from("overtime_sessions").select("id, overtime_minutes, billed_amount")
        .eq("student_id", mem.student_id).is("billed_at", null).eq("excluded", false);
      const { data: planChanges } = await db.from("membership_plan_changes").select("*")
        .eq("membership_id", mem.id).order("created_at", { ascending: true });
      const { bills: unpaidFoodBills, total: unpaidFoodTotal } = await unpaidFoodBillsFor(db, mem.student_id);

      const membershipDue = Number(mem.fee_due ?? 0);
      const lockerDue = Number(locker?.fee_due ?? 0);
      const lockerDepositRefund = locker && !locker.deposit_returned && !withholdLockerDeposit ? Number(locker.deposit_amount ?? 0) : 0;
      const foodPassBalance = Number(foodPass?.balance ?? 0);
      const foodPassRefund = Math.max(foodPassBalance, 0);
      const foodPassOwed = Math.max(-foodPassBalance, 0);
      const cashbackBase = Number(mem.monthly_fee) * Number(mem.months_paid);
      const { cashbackAmount, contribs: cashbackContribs } = await settlePendingCashbacks(db, mem.student_id, cashbackBase);
      const overtimeMinutes = (unbilledOvertime ?? []).reduce((s: number, o: { overtime_minutes: number }) => s + Number(o.overtime_minutes), 0);
      const overtimeDue = (unbilledOvertime ?? []).reduce((s: number, o: { billed_amount: number | null }) => s + Number(o.billed_amount ?? 0), 0);

      const today = todayISO();
      // A membership is either still running (unused days to refund) or already over (possible
      // overstay) — never both. waiveProratedRefund lets staff omit the refund entirely (e.g. a
      // no-refund policy for leaving early by choice).
      const { proratedRefund, remainingDays, totalDays, planAmount, refundDailyRate } = unusedDaysRefund(mem as any, today, !!waiveProratedRefund);
      // Same overstay rule as Quit (RSP O1–O3); the full amount is kept for the waiver log.
      const overstay = await computeOverstay(db, mem as any);
      const overstayDays = overstay.overstayDays;
      const overstayChargeBeforeWaive = overstay.overstayCharge;
      const overstayCharge = waiveOverstayCharge ? 0 : overstayChargeBeforeWaive;

      const totalOwed = membershipDue + lockerDue + foodPassOwed + unpaidFoodTotal + overtimeDue + overstayCharge;
      const totalCredit = lockerDepositRefund + foodPassRefund + cashbackAmount + proratedRefund;
      const netAmount = totalOwed - totalCredit;

      return {
        membershipDue, lockerDue, lockerDepositRefund,
        foodPassBalance, foodPassRefund, foodPassOwed, unpaidFoodTotal, unpaidFoodBills,
        cashbackAmount, cashbackContribs, overtimeMinutes, overtimeDue,
        proratedRefund, remainingDays, totalDays, planAmount, refundDailyRate,
        overstayDays, overstayCharge, overstayChargeBeforeWaive, lastVisitDate: overstay.lastVisitDate, overstayDailyRate: overstay.overstayDailyRate,
        totalOwed, totalCredit, netAmount,
        locker: locker ?? null, foodPass: foodPass ?? null, unbilledOvertime: unbilledOvertime ?? [],
        planChanges: planChanges ?? [],
      };
    }

    // Preview for the Delete Membership confirmation modal — same shape/checks as
    // get_membership_closure_summary, plus the proratedRefund/remainingDays/totalDays lines.
    if (action === "get_membership_delete_summary") {
      const { membershipId } = payload;
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      if (mem.renewed_from_membership_id) { const gap = notStartedYetMessage(mem, "delete the membership that is running now"); if (gap) return err(gap); }
      if (!mem.is_active) return err("Membership is not active");

      const settlement = await computeDeleteSettlement(mem);
      return json({ ...settlement, canDelete: true });
    }

    // Ends a membership immediately — runs every check/settlement close_membership does
    // (locker deposit, Food Pass balance, pending cashback, unbilled overtime) plus the
    // prorated refund for the membership's unused days, all netted into one final amount.
    // A positive net still owed blocks the delete until a payment mode is chosen, exactly
    // like close_membership; a negative net pays out each credit as its own ledger entry.
    if (action === "delete_membership") {
      const { membershipId, paymentMode, reason, waiveOverstayCharge, withholdLockerDeposit, waiveProratedRefund } = payload;
      // Delete Membership is the most destructive membership action in the app —
      // irreversible, moves real money via prorated refunds/payouts. Open to all staff
      // (not owner-only), but a reason is mandatory and logged to membership_edits
      // alongside cabin/end-date/attendance edits, so every deletion is attributable.
      if (!reason || !reason.trim()) return err("A reason is required to delete a membership");
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      if (mem.renewed_from_membership_id) { const gap = notStartedYetMessage(mem, "delete the membership that is running now"); if (gap) return err(gap); }
      if (!mem.is_active) return err("Membership is not active");
      if (await hasOpenSession(db, mem.student_id)) {
        return err("This student is checked in. Check them out before deleting the membership.");
      }

      const s = await computeDeleteSettlement(mem, !!waiveOverstayCharge, !!withholdLockerDeposit, !!waiveProratedRefund);

      if (s.netAmount > 0 && !paymentMode) {
        return err(`Collect ₹${s.netAmount.toFixed(2)} before deleting. Choose a payment mode.`);
      }
      // RSP W2a — waiving overstay needs a reason (checked before anything is written).
      const waiveReason = String(payload.waiveReason ?? "").trim();
      if (waiveOverstayCharge && s.overstayChargeBeforeWaive > 0 && !waiveReason) {
        return err("Enter a reason for waiving the overstay charge");
      }

      // Conditional on is_active so two deletes landing together can't both pay out the
      // refund/deposit/cashback below — the is_active check above is only a separate read.
      const { data: endedRows, error: endErr } = await db.from("memberships").update({ is_active: false, fee_due: 0 })
        .eq("id", membershipId).eq("is_active", true).select("id");
      if (endErr) return dbErr(endErr);
      if (!endedRows?.length) return err("Membership is not active");

      await db.from("membership_edits").insert({
        membership_id: membershipId, student_id: mem.student_id, branch_id: mem.branch_id,
        edit_type: "delete_membership", old_value: "active", new_value: reason.trim(),
        changed_by_staff_id: staff.id,
      });

      // Deleting while on hold would otherwise leave the hold row open forever, showing
      // "Still on hold" in Hold History for a membership that no longer exists.
      await db.from("membership_holds")
        .update({ resumed_at: new Date().toISOString(), days_paused: 0 })
        .eq("membership_id", membershipId).is("resumed_at", null);

      if (mem.desk_id) {
        await db.from("desks").update({ status: "free", seat_type: "floating", assigned_student_id: null }).eq("id", mem.desk_id);
      }

      if (s.unbilledOvertime.length) {
        // billed_amount is already correct per-row (set at checkout time) — only mark
        // settled, don't overwrite each row with the aggregate sum.
        await db.from("overtime_sessions").update({ billed_at: new Date().toISOString() })
          .in("id", s.unbilledOvertime.map((o: { id: string }) => o.id));
      }

      if (s.locker) {
        await db.from("lockers").update({ is_active: false, fee_due: 0, deposit_returned: true }).eq("id", s.locker.id);
        if (s.lockerDepositRefund > 0) {
          await recordPayout(db, {
            student_id: mem.student_id, branch_id: mem.branch_id, payout_type: "locker_deposit",
            amount: s.lockerDepositRefund, notes: "Locker caution deposit returned (membership deleted)",
            created_by_staff_id: staff.id,
          });
        }
      }
      if (s.foodPass) {
        await db.from("food_passes").update({ balance: 0, updated_at: new Date().toISOString() }).eq("id", s.foodPass.id);
        if (s.foodPassRefund > 0) {
          await recordPayout(db, {
            student_id: mem.student_id, branch_id: mem.branch_id, payout_type: "food_pass_refund",
            amount: s.foodPassRefund, notes: "Unused Food Pass balance returned (membership deleted)",
            created_by_staff_id: staff.id,
          });
        }
      }
      for (const c of s.cashbackContribs) {
        await db.from("cashbacks").update({
          status: "settled", redeemed_amount: c.amount, redeemed_at: new Date().toISOString(),
        }).eq("id", c.id);
      }
      if (s.cashbackAmount > 0) {
        await recordPayout(db, {
          student_id: mem.student_id, branch_id: mem.branch_id, payout_type: "cashback",
          amount: s.cashbackAmount, notes: "Cashback settled (membership deleted)",
          created_by_staff_id: staff.id,
        });
      }
      if (s.proratedRefund > 0) {
        await recordPayout(db, {
          student_id: mem.student_id, branch_id: mem.branch_id, payout_type: "membership_refund",
          amount: s.proratedRefund, notes: `Refund for ${s.remainingDays} unused day(s) × ₹${s.refundDailyRate} (plan ₹${s.planAmount} ÷ ${s.totalDays} days), membership deleted`,
          created_by_staff_id: staff.id,
        });
      }

      await db.from("alerts").update({ status: "resolved" }).eq("student_id", mem.student_id).eq("alert_type", "expiry").eq("status", "pending");

      if (s.unpaidFoodBills.length) {
        // Checked: bills left marked unpaid here could be charged again with a later membership.
        const { error: foodSettleErr } = await db.from("food_bills").update({ paid: true, payment_mode: "other" })
          .in("id", s.unpaidFoodBills.map(b => b.id));
        if (foodSettleErr) throw new Error(`Couldn't mark the unpaid food bills as settled. ${dbMessage(foodSettleErr)}`);
      }

      // Credits were logged in full as payouts above; this records every owed line as income
      // (cash/UPI for the net collected, "other" for the part netted off) — see
      // recordSettlementIncome for why the net alone double-counted the credits.
      await recordSettlementIncome(db, {
        student_id: mem.student_id, branch_id: mem.branch_id, membership_id: membershipId, created_by_staff_id: staff.id,
      }, s, paymentMode, "membership deletion");
      if (waiveOverstayCharge && s.overstayChargeBeforeWaive > 0) {
        await recordWaiver(db, {
          branch_id: mem.branch_id, student_id: mem.student_id, membership_id: membershipId, waiver_type: "overstay",
          amount: s.overstayChargeBeforeWaive, reason: waiveReason, created_by_staff_id: staff.id,
        });
      }

      await refreshStudentStatus(db, mem.student_id);
      return json({
        ok: true, netAmount: s.netAmount,
        collectedAmount: Math.max(s.netAmount, 0), refundAmount: Math.max(-s.netAmount, 0),
        proratedRefund: s.proratedRefund, remainingDays: s.remainingDays, totalDays: s.totalDays,
        lockerDepositRefund: s.lockerDepositRefund, foodPassRefund: s.foodPassRefund, cashbackAmount: s.cashbackAmount,
        overtimeDue: s.overtimeDue, overstayDays: s.overstayDays, overstayCharge: s.overstayCharge,
      });
    }

    if (action === "close_membership") {
      const { membershipId, paymentMode, withholdLockerDeposit, waiveOverstayCharge } = payload;
      const { data: mem } = await db.from("memberships").select("*").eq("id", membershipId).single();
      if (!mem) return err("Membership not found");
      if (!requireBranch(staff, mem.branch_id)) return err("Branch access denied", 403);
      { const gap = notStartedYetMessage(mem, "close the membership that is running now"); if (gap) return err(gap); }
      // Most of this settlement self-heals on a re-run (the deposit is marked returned, the
      // pass is zeroed, fee_due is cleared), but the overstay charge does not — it's derived
      // from end_date vs today, which nothing here resets, so a second Quit would re-bill the
      // same days. Same re-entry guard delete_membership already uses.
      if (!mem.is_active) {
        return err("This membership has already ended. Refresh the page.");
      }

      const { data: locker } = await db.from("lockers").select("*")
        .eq("student_id", mem.student_id).eq("is_active", true).maybeSingle();
      const { data: foodPass } = await db.from("food_passes").select("*")
        .eq("student_id", mem.student_id).maybeSingle();
      const { data: unbilledOvertime } = await db.from("overtime_sessions").select("id, overtime_minutes, billed_amount")
        .eq("student_id", mem.student_id).is("billed_at", null).eq("excluded", false);

      if (await hasOpenSession(db, mem.student_id)) {
        return err("This student is checked in. Check them out before quitting the membership.");
      }
      const { bills: unpaidFoodBills, total: unpaidFoodTotal } = await unpaidFoodBillsFor(db, mem.student_id);

      // Final settlement: what's owed to the business nets against what's owed back to
      // the student (locker deposit, unredeemed Food Pass balance, unredeemed cashback).
      // withholdLockerDeposit lets staff forfeit the caution deposit instead of refunding it
      // (e.g. locker damage) — it's still deactivated and freed either way, just not paid back.
      const membershipDue = Number(mem.fee_due ?? 0);
      const lockerDue = Number(locker?.fee_due ?? 0);
      const lockerDepositRefund = locker && !locker.deposit_returned && !withholdLockerDeposit ? Number(locker.deposit_amount ?? 0) : 0;
      const foodPassBalance = Number(foodPass?.balance ?? 0);
      const foodPassRefund = Math.max(foodPassBalance, 0);
      const foodPassOwed = Math.max(-foodPassBalance, 0);
      const cashbackBase = Number(mem.monthly_fee) * Number(mem.months_paid);
      const { cashbackAmount, contribs: cashbackContribs } = await settlePendingCashbacks(db, mem.student_id, cashbackBase);
      const overtimeMinutes = (unbilledOvertime ?? []).reduce((s: number, o: { overtime_minutes: number }) => s + Number(o.overtime_minutes), 0);
      const overtimeDue = (unbilledOvertime ?? []).reduce((s: number, o: { billed_amount: number | null }) => s + Number(o.billed_amount ?? 0), 0);

      // Overstay (RSP O1–O3): only up to the last member check-in after expiry; staff can still
      // waive it (the full amount is kept for the waiver log).
      const overstay = await computeOverstay(db, mem);
      const overstayDays = overstay.overstayDays;
      const overstayChargeBeforeWaive = overstay.overstayCharge;
      const overstayCharge = waiveOverstayCharge ? 0 : overstayChargeBeforeWaive;

      const totalOwed = membershipDue + lockerDue + foodPassOwed + unpaidFoodTotal + overtimeDue + overstayCharge;
      const totalCredit = lockerDepositRefund + foodPassRefund + cashbackAmount;
      const netAmount = totalOwed - totalCredit;

      if (netAmount > 0 && !paymentMode) {
        return err(`Collect ₹${netAmount.toFixed(2)} before closing. Choose a payment mode.`);
      }
      // RSP W2a — waiving overstay needs a reason (checked before anything is written).
      const waiveReason = String(payload.waiveReason ?? "").trim();
      if (waiveOverstayCharge && overstayChargeBeforeWaive > 0 && !waiveReason) {
        return err("Enter a reason for waiving the overstay charge");
      }

      // Conditional on is_active so two closes landing together can't both pay out the
      // deposit/Food Pass/cashback refunds below — the is_active check above is only a read.
      const { data: endedRows, error: endErr } = await db.from("memberships").update({ is_active: false, fee_due: 0 })
        .eq("id", membershipId).eq("is_active", true).select("id");
      if (endErr) return dbErr(endErr);
      if (!endedRows?.length) return err("This membership has already ended. Refresh the page.");

      // Quitting while on hold would otherwise leave the hold row open forever, showing
      // "Still on hold" in Hold History for a membership that's already ended.
      await db.from("membership_holds")
        .update({ resumed_at: new Date().toISOString(), days_paused: 0 })
        .eq("membership_id", membershipId).is("resumed_at", null);

      if (unbilledOvertime?.length) {
        // billed_amount is already correct per-row (set at checkout time) — only mark
        // settled, don't overwrite each row with the aggregate sum.
        await db.from("overtime_sessions").update({ billed_at: new Date().toISOString() })
          .in("id", unbilledOvertime.map((o: { id: string }) => o.id));
      }

      if (locker) {
        await db.from("lockers").update({
          is_active: false, fee_due: 0, deposit_returned: true,
        }).eq("id", locker.id);
        if (lockerDepositRefund > 0) {
          await recordPayout(db, {
            student_id: mem.student_id, branch_id: mem.branch_id, payout_type: "locker_deposit",
            amount: lockerDepositRefund, notes: "Locker caution deposit returned at membership closure",
            created_by_staff_id: staff.id,
          });
        }
      }
      if (foodPass) {
        await db.from("food_passes").update({ balance: 0, updated_at: new Date().toISOString() }).eq("id", foodPass.id);
        if (foodPassRefund > 0) {
          await recordPayout(db, {
            student_id: mem.student_id, branch_id: mem.branch_id, payout_type: "food_pass_refund",
            amount: foodPassRefund, notes: "Unused Food Pass balance returned at membership closure",
            created_by_staff_id: staff.id,
          });
        }
      }
      for (const c of cashbackContribs) {
        await db.from("cashbacks").update({
          status: "settled", redeemed_amount: c.amount, redeemed_at: new Date().toISOString(),
        }).eq("id", c.id);
      }
      if (cashbackAmount > 0) {
        await recordPayout(db, {
          student_id: mem.student_id, branch_id: mem.branch_id, payout_type: "cashback",
          amount: cashbackAmount, notes: "Cashback settled at membership closure",
          created_by_staff_id: staff.id,
        });
      }

      // Release reserved desk if permanent
      if (mem.desk_id) {
        await db.from("desks").update({
          status: "free", seat_type: "floating", assigned_student_id: null,
        }).eq("id", mem.desk_id);
      }

      await db.from("alerts").update({ status: "resolved" }).eq("student_id", mem.student_id).eq("alert_type", "expiry").eq("status", "pending");

      // Credits were logged in full as payouts above; this records every owed line as income
      // (cash/UPI for the net collected, "other" for the part netted off) — see
      // recordSettlementIncome for why the net alone double-counted the credits.
      if (unpaidFoodBills.length) {
        // Checked: bills left marked unpaid here could be charged again with a later membership.
        const { error: foodSettleErr } = await db.from("food_bills").update({ paid: true, payment_mode: "other" })
          .in("id", unpaidFoodBills.map(b => b.id));
        if (foodSettleErr) throw new Error(`Couldn't mark the unpaid food bills as settled. ${dbMessage(foodSettleErr)}`);
      }
      await recordSettlementIncome(db, {
        student_id: mem.student_id, branch_id: mem.branch_id, membership_id: membershipId, created_by_staff_id: staff.id,
      }, { netAmount, membershipDue, overstayCharge, overstayDays, lockerDue, foodPassOwed, unpaidFoodTotal, overtimeDue }, paymentMode, "membership closure");
      if (waiveOverstayCharge && overstayChargeBeforeWaive > 0) {
        await recordWaiver(db, {
          branch_id: mem.branch_id, student_id: mem.student_id, membership_id: membershipId, waiver_type: "overstay",
          amount: overstayChargeBeforeWaive, reason: waiveReason, created_by_staff_id: staff.id,
        });
      }

      await refreshStudentStatus(db, mem.student_id);
      return json({
        ok: true, netAmount,
        collectedAmount: Math.max(netAmount, 0), refundAmount: Math.max(-netAmount, 0),
        cashbackAmount, lockerDepositRefund, foodPassRefund, overtimeDue,
        overstayDays, overstayCharge,
      });
    }

    // ─── ENQUIRIES (leads pipeline) ───
    if (action === "list_enquiries") {
      const { branchId, allBranches } = payload;
      const everyBranch = allBranches && isOwnerOrAdmin(staff);
      // no branch filter for everyBranch — every branch's enquiries, for the Combined Hall read-only view
      if (!everyBranch && !requireBranch(staff, branchId)) return err("Branch access denied", 403);
      // Every enquiry ever received, so the list grows without end.
      const { data } = await allRows(() => {
        const q = db.from("enquiries").select("*, branches(name)").order("created_at", { ascending: false });
        return everyBranch ? q : q.eq("branch_id", branchId);
      });
      return json({ enquiries: data ?? [] });
    }

    if (action === "create_enquiry") {
      const { branchId, name, phone, email, source, message } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      if (!name?.trim()) return err("Name is required");
      const { data, error } = await db.from("enquiries").insert({
        branch_id: branchId, name: name.trim(), phone: phone || null, email: email || null,
        source: source || "walk_in", message: message || null, created_by_staff_id: staff.id,
      }).select("*").single();
      if (error) return dbErr(error);
      return json({ enquiry: data });
    }

    if (action === "update_enquiry") {
      const { id, fields } = payload;
      const { data: enq } = await db.from("enquiries").select("branch_id").eq("id", id).single();
      if (!enq) return err("Enquiry not found");
      if (!requireBranch(staff, enq.branch_id)) return err("Branch access denied", 403);
      const { error } = await db.from("enquiries").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", id);
      if (error) return dbErr(error);
      return json({ ok: true });
    }

    if (action === "delete_enquiries") {
      const ids: string[] = payload.ids ?? (payload.id ? [payload.id] : []);
      if (!ids.length) return err("No enquiry ids provided");
      // Chunked: a large selection put every id into one URL (414).
      const { data: rows } = await allRowsIn<{ id: string; branch_id: string }>(ids, (p) => db.from("enquiries").select("id, branch_id").in("id", p));
      if (!rows?.length) return err("Enquiry not found");
      if (!rows.every(r => requireBranch(staff, r.branch_id))) return err("Branch access denied", 403);
      for (let i = 0; i < ids.length; i += IN_CHUNK) {
        const { error } = await db.from("enquiries").delete().in("id", ids.slice(i, i + IN_CHUNK));
        if (error) return dbErr(error);
      }
      return json({ ok: true });
    }

    if (action === "add_enquiry_activity") {
      const { enquiryId, type, note } = payload;
      const { data: enq } = await db.from("enquiries").select("branch_id").eq("id", enquiryId).single();
      if (!enq) return err("Enquiry not found");
      if (!requireBranch(staff, enq.branch_id)) return err("Branch access denied", 403);
      const { error } = await db.from("enquiry_activities").insert({ enquiry_id: enquiryId, type, note: note || null });
      if (error) return dbErr(error);
      return json({ ok: true });
    }

    if (action === "list_enquiry_activities") {
      const { enquiryId } = payload;
      const { data: enq } = await db.from("enquiries").select("branch_id").eq("id", enquiryId).single();
      if (!enq) return err("Enquiry not found");
      if (!requireBranch(staff, enq.branch_id)) return err("Branch access denied", 403);
      const { data } = await db.from("enquiry_activities").select("*").eq("enquiry_id", enquiryId).order("created_at", { ascending: true });
      return json({ activities: data ?? [] });
    }

    if (action === "add_enquiry_followup") {
      const { enquiryId, note, dueAt } = payload;
      const { data: enq } = await db.from("enquiries").select("branch_id").eq("id", enquiryId).single();
      if (!enq) return err("Enquiry not found");
      if (!requireBranch(staff, enq.branch_id)) return err("Branch access denied", 403);
      if (!dueAt) return err("Due date/time is required");
      const { error } = await db.from("enquiry_followups").insert({
        enquiry_id: enquiryId, branch_id: enq.branch_id, note: note || "Follow up", due_at: dueAt,
      });
      if (error) return dbErr(error);
      return json({ ok: true });
    }

    if (action === "list_enquiry_followups") {
      const { enquiryId } = payload;
      const { data: enq } = await db.from("enquiries").select("branch_id").eq("id", enquiryId).single();
      if (!enq) return err("Enquiry not found");
      if (!requireBranch(staff, enq.branch_id)) return err("Branch access denied", 403);
      const { data } = await db.from("enquiry_followups").select("*").eq("enquiry_id", enquiryId).order("due_at", { ascending: true });
      return json({ followups: data ?? [] });
    }

    if (action === "update_enquiry_followup") {
      const { id, fields } = payload;
      const { data: fu } = await db.from("enquiry_followups").select("branch_id").eq("id", id).single();
      if (!fu) return err("Follow-up not found");
      if (!requireBranch(staff, fu.branch_id)) return err("Branch access denied", 403);
      const { error } = await db.from("enquiry_followups").update(fields).eq("id", id);
      if (error) return dbErr(error);
      return json({ ok: true });
    }

    if (action === "list_open_enquiry_followups") {
      const { branchId } = payload;
      if (!requireBranch(staff, branchId)) return err("Branch access denied", 403);
      const { data } = await allRows(() => db.from("enquiry_followups").select("*").eq("branch_id", branchId).eq("done", false).order("due_at", { ascending: true }));
      return json({ followups: data ?? [] });
    }

    return err(`Unknown action: ${action}`);
}
