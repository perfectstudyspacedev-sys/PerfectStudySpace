// Security fixes of 5 Dec 2026, on the local dummy stack (writes dummy rows only, removes them):
//  - the website enquiry form: field length limits, a valid phone, one enquiry per phone per
//    branch per day, at most 5 per sender address per day (migration 057);
//  - the /join sign-up link: at most 20 per sender address per day; older ones don't count;
//  - staff passwords: at least 8 characters when set or reset, trimmed as login trims;
//  - a database error reaches the person as a plain sentence, never Postgres text.
// The sender address is sent as X-Forwarded-For from documentation ranges (RFC 5737); the
// api takes the last public entry, which is the one the server's nginx adds.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const DB = `${process.env.SCALE_PREFIX || "psslocal"}-db`;
const sql = (q) => execFileSync("docker", ["exec", DB, "psql", "-U", "postgres", "-d", "postgres", "-tAc", q], { encoding: "utf8" }).trim();
const call = async (body, { token, ip } = {}) => {
  const r = await fetch("http://127.0.0.1:8010/functions/v1/api", { method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(ip ? { "x-forwarded-for": ip } : {}), "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
let fails = 0;
const ok = (c, label) => { console.log(`  ${c ? "PASS" : "FAIL"}  ${label}`); if (!c) fails++; };
const said = (r) => `HTTP ${r.status}${r.body?.error ? ` "${r.body.error}"` : ""}`;
const login = async (u, p) => (await call({ action: "login", username: u, password: p })).body.token;
const rnd = () => "6" + String(Math.floor(Math.random() * 1e9)).padStart(9, "0");
const TEST_IPS = "ip like '203.0.113.%' or ip like '198.51.100.%'";

// The local stack's dummy site key (made by setup.sh), read here and never printed.
const here = dirname(fileURLToPath(import.meta.url));
const envFile = join(here, "..", "..", ".scale-test", "backend", "functions.env");
const siteKey = (readFileSync(envFile, "utf8").match(/^PUBLIC_SITE_KEY=(.*)$/m) ?? [])[1]?.trim();

const owner = await login("owner", "local-owner-pass");
ok(!!owner && !!siteKey, "owner logs in; the local stack has a site key");
const branchId = sql("select branch_id from staff where username = 'staff_1'");
const branchName = sql(`select name from branches where id = '${branchId}'`);
sql(`delete from public_form_submissions where ${TEST_IPS}`);

console.log("-- 1. website enquiry form");
const enquiry = (phone, extra = {}, ip = "203.0.113.10") => call({ action: "public_create_enquiry", siteKey,
  name: "Enquiry Test", phone, branch: branchName, packageInterest: "Monthly", message: "Hello", ...extra }, { ip });
const enquiryRows = (phone) => sql(`select count(*) from enquiries where phone = '${phone}'`);
const popups = (phone) => sql(`select count(*) from messages where content like '[new_enquiry]%${phone}%'`);
const e1 = rnd();
let r = await enquiry(e1, { name: "x".repeat(81) });
ok(r.status === 400 && /too long/.test(r.body.error ?? ""), `an 81-character name refused: ${said(r)}`);
r = await enquiry("12345");
ok(r.status === 400 && /valid phone/.test(r.body.error ?? ""), `a 5-digit phone refused: ${said(r)}`);
r = await enquiry(e1, { message: "x".repeat(2001) });
ok(r.status === 400 && /too long/.test(r.body.error ?? ""), `a 2001-character message refused: ${said(r)}`);
ok(enquiryRows(e1) === "0", "nothing saved by the refused attempts");
r = await enquiry(e1);
ok(r.status === 200 && enquiryRows(e1) === "1" && popups(e1) === "1", `a valid enquiry saved, staff popup sent: ${said(r)}`);
r = await enquiry(e1);
ok(r.status === 200 && enquiryRows(e1) === "1" && popups(e1) === "1", `the same phone again the same day: answered OK, no second row or popup: ${said(r)}`);
const more = [rnd(), rnd(), rnd(), rnd()];
let allOk = true;
for (const p of more) allOk = allOk && (await enquiry(p)).status === 200;
ok(allOk, "4 more enquiries from the same address accepted (5 in all)");
const e6 = rnd();
r = await enquiry(e6);
ok(r.status === 429 && enquiryRows(e6) === "0", `the 6th from that address in a day refused, nothing saved: ${said(r)}`);
r = await enquiry(e6, {}, "198.51.100.20");
ok(r.status === 200 && enquiryRows(e6) === "1", `the same enquiry from another address accepted: ${said(r)}`);

console.log("-- 2. sign-up link: 20 per address per day");
const code = (await call({ action: "get_signup_link", branchId }, { token: owner })).body.code;
const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64")}`;
const signup = (phone, ip) => call({ action: "public_signup_submit", code, name: "Limit Test Student", phone,
  emergencyContact: rnd(), referralSource: "word_of_mouth", idFront: jpeg, idBack: jpeg }, { ip });
const signupPhones = [];
const fill = (ip, n, ago = "0 hours") => sql(`insert into public_form_submissions (form, ip, submitted_at)
  select 'signup', '${ip}', now() - interval '${ago}' from generate_series(1, ${n})`);
fill("203.0.113.30", 19);
let p = rnd(); signupPhones.push(p);
r = await signup(p, "203.0.113.30");
ok(r.status === 200 && !!r.body.ref, `the 20th sign-up from one address accepted: ${said(r)}`);
p = rnd(); signupPhones.push(p);
r = await signup(p, "203.0.113.30");
ok(r.status === 429 && sql(`select count(*) from signup_requests where phone = '${p}'`) === "0",
  `the 21st refused, nothing saved: ${said(r)}`);
fill("203.0.113.31", 20, "25 hours");
p = rnd(); signupPhones.push(p);
r = await signup(p, "203.0.113.31");
ok(r.status === 200, `sign-ups older than a day don't count: ${said(r)}`);
ok(sql("select count(*) from public_form_submissions where submitted_at < now() - interval '24 hours'") === "0",
  "rows older than a day were cleared as the new one was written");
ok(sql("select count(*) from public_form_submissions where ip = '203.0.113.31' and form = 'signup'") === "1",
  "the accepted sign-up was counted against its address");
// 10 sent at the same moment with 5 slots left: the cap still holds (the security review of
// 0445491 found a count taken before the row was written let a burst through).
fill("203.0.113.32", 15);
const burst = Array.from({ length: 10 }, () => rnd());
signupPhones.push(...burst);
const results = await Promise.all(burst.map((ph) => signup(ph, "203.0.113.32")));
const accepted = results.filter((x) => x.status === 200).length;
ok(accepted <= 5 && results.every((x) => x.status === 200 || x.status === 429),
  `10 at the same moment with 5 slots left: ${accepted} accepted, the rest refused`);
ok(Number(sql("select count(*) from public_form_submissions where ip = '203.0.113.32'")) <= 20,
  "the address never goes past 20 for the day");
ok(sql(`select count(*) from signup_requests where phone in (${burst.map((x) => `'${x}'`).join(",")})`) === String(accepted),
  "only the accepted ones were saved");

console.log("-- 3. staff passwords: at least 8 characters");
const uname = `pwtest_${Date.now()}`;
r = await call({ action: "create_staff", username: uname, password: "short12", displayName: "Pw Test", role: "staff", branchId }, { token: owner });
ok(r.status === 400 && /at least 8/.test(r.body.error ?? ""), `a 7-character password refused: ${said(r)}`);
r = await call({ action: "create_staff", username: uname, password: "  padded88  ", displayName: "Pw Test", role: "staff", branchId }, { token: owner });
ok(r.status === 200, `an 8-character password (spaces around it) accepted: ${said(r)}`);
ok(!!(await login(uname, "padded88")), "they log in with it, the spaces trimmed as login trims");
const sid = sql(`select id from staff where username = '${uname}'`);
r = await call({ action: "update_staff", staffId: sid, newPassword: "abc" }, { token: owner });
ok(r.status === 400 && /at least 8/.test(r.body.error ?? ""), `a 3-character reset refused: ${said(r)}`);
ok(!!(await login(uname, "padded88")), "the old password still works after the refused reset");
r = await call({ action: "update_staff", staffId: sid, newPassword: "longer-pass-9" }, { token: owner });
ok(r.status === 200 && !!(await login(uname, "longer-pass-9")), `a valid reset works: ${said(r)}`);
ok(!!(await login("staff_1", "local-staff-pass")), "an existing account's password is untouched");

console.log("-- 4. database errors come back as plain text");
r = await call({ action: "create_staff", username: `${uname}_b`, password: "longer-pass-9", displayName: "Pw Test", role: "staff", branchId: "not-a-uuid" }, { token: owner });
ok(r.status >= 400 && /server problem/.test(r.body.error ?? "") && !/uuid|syntax|invalid input/i.test(r.body.error ?? ""),
  `a bad id gives the plain message, not Postgres text: ${said(r)}`);

// Clean up the dummy rows (the staff account is deactivated: staff are never deleted).
await call({ action: "update_staff", staffId: sid, isActive: false }, { token: owner });
const phones = [e1, ...more, e6].map((x) => `'${x}'`).join(",");
sql(`delete from messages where content like '[new_enquiry] Enquiry Test%'`);
sql(`delete from enquiries where phone in (${phones})`);
sql(`delete from signup_requests where phone in (${signupPhones.map((x) => `'${x}'`).join(",")})`);
sql(`delete from public_form_submissions where ${TEST_IPS}`);

console.log(`\nResult: ${fails ? `${fails} FAILED` : "all PASS"}`);
process.exit(fails ? 1 : 0);
