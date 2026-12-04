// Aadhaar (ID proof) photos, migration 056, on the local dummy stack (writes dummy rows only).
// Rules agreed with the owner on 3 Dec 2026:
//  - images only (JPEG/PNG/WebP, checked by their bytes), at most 1 MB per side, both sides
//    required on the sign-up link and on New Registration;
//  - while a sign-up waits, only the staff member approving it sees the photos; afterwards only
//    the owner and admin; only the admin sees who viewed them;
//  - only owner/admin replace a photo, the old one is kept; staff may add a missing ID;
//  - a student's photos are never deleted (membership delete keeps them; a DELETE is refused);
//    a denied sign-up's photos are deleted with it.
// Also proves a full-size request (2 x 1 MB, about 2.8 MB of JSON) gets through the gateway.
import { execFileSync } from "node:child_process";
const DB = `${process.env.SCALE_PREFIX || "psslocal"}-db`;
const sql = (q) => execFileSync("docker", ["exec", DB, "psql", "-U", "postgres", "-d", "postgres", "-tAc", q], { encoding: "utf8" }).trim();
const sqlFails = (q) => {
  try { execFileSync("docker", ["exec", DB, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-tAc", q], { encoding: "utf8", stdio: "pipe" }); return ""; }
  catch (e) { return String(e.stderr || e.message); }
};
const call = async (body, token) => {
  const r = await fetch("http://127.0.0.1:8010/functions/v1/api", { method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
      "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
let fails = 0;
const ok = (c, label) => { console.log(`  ${c ? "PASS" : "FAIL"}  ${label}`); if (!c) fails++; };
const said = (r) => `HTTP ${r.status}${r.body?.error ? ` "${r.body.error}"` : ""}`;
const login = async (u, p) => (await call({ action: "login", username: u, password: p })).body.token;
const rnd = () => "6" + String(Math.floor(Math.random() * 1e9)).padStart(9, "0");

// Dummy "photos": the api only checks the leading bytes, so filler after a real header is enough.
const image = (kind, size) => {
  const head = { jpeg: [0xff, 0xd8, 0xff, 0xe0], png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], pdf: [0x25, 0x50, 0x44, 0x46] }[kind];
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + 7) & 0xff;
  Buffer.from(head).copy(b, 0);
  return b;
};
const dataUrl = (b, mime = "image/jpeg") => `data:${mime};base64,${b.toString("base64")}`;
const bytesOf = (url) => Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
const MB = 1024 * 1024;
const FRONT = image("jpeg", MB), BACK = image("jpeg", 300 * 1024);

const owner = await login("owner", "local-owner-pass");
const admin = await login("localadmin", "local-admin-pass");
const staff1 = await login("staff_1", "local-staff-pass");
ok(owner && admin && staff1, "owner, admin and staff_1 log in");
const branch = sql("select branch_id from staff where username = 'staff_1'");
const code = (await call({ action: "get_signup_link", branchId: branch }, owner)).body.code;
ok(!!code, "the branch has a sign-up link");

const signup = (phone, extra) => call({ action: "public_signup_submit", code, name: "Idproof Test Student", phone,
  emergencyContact: rnd(), referralSource: "word_of_mouth", course: "Test", ...extra });

console.log("-- 1. the sign-up link: photos required, images only, 1 MB per side");
const p1 = rnd();
let r = await signup(p1, {});
ok(r.status === 400 && /front and back of your Aadhaar/.test(r.body.error ?? ""), `no photos refused: ${said(r)}`);
r = await signup(p1, { idFront: dataUrl(FRONT) });
ok(r.status === 400, `front only refused: ${said(r)}`);
r = await signup(p1, { idFront: dataUrl(image("pdf", 2000), "image/jpeg"), idBack: dataUrl(BACK) });
ok(r.status === 400 && /must be an image/.test(r.body.error ?? ""), `a PDF named as a JPEG refused: ${said(r)}`);
r = await signup(p1, { idFront: dataUrl(image("jpeg", MB + 1)), idBack: dataUrl(BACK) });
ok(r.status === 400 && /larger than 1 MB/.test(r.body.error ?? ""), `1 MB + 1 byte refused: ${said(r)}`);
ok(sql(`select count(*) from signup_requests where phone = '${p1}'`) === "0", "nothing was saved by the refused attempts");
r = await signup(p1, { idFront: dataUrl(FRONT), idBack: dataUrl(BACK) });
ok(r.status === 200 && !!r.body.ref, `exactly 1 MB front + 300 KB back accepted through the gateway: ${said(r)}`);
const su1 = sql(`select id from signup_requests where phone = '${p1}'`);
ok(sql(`select string_agg(side || ':' || size_bytes || ':' || mime_type, ',' order by side) from id_proofs where signup_request_id = '${su1}'`)
  === `back:${300 * 1024}:image/jpeg,front:${MB}:image/jpeg`, "both photos stored with the sign-up, sizes exact");
r = await signup(p1, { idFront: dataUrl(BACK), idBack: dataUrl(BACK) });
ok(r.status === 200 && r.body.updated && sql(`select string_agg(size_bytes::text, ',' order by side) from id_proofs where signup_request_id = '${su1}'`) === `${300 * 1024},${300 * 1024}`,
  `sending again replaces the waiting sign-up's photos (no extra rows): ${said(r)}`);
await signup(p1, { idFront: dataUrl(FRONT), idBack: dataUrl(BACK) }); // back to the 1 MB front for the round trip below

console.log("\n-- 2. while it waits: only the staff member approving it sees the photos");
const list = (await call({ action: "list_signup_requests", branchId: branch }, staff1)).body.requests ?? [];
ok(list.find((x) => x.id === su1)?.hasIdProof === true, "the pending list shows the photos are attached");
r = await call({ action: "get_signup_id_proof", id: su1 }, staff1);
ok(r.status === 403, `before Approve, staff_1 cannot see them: ${said(r)}`);
r = await call({ action: "claim_signup_request", id: su1 }, staff1);
ok(r.status === 200 && r.body.request?.hasIdProof === true, `staff_1 presses Approve: ${said(r)}, hasIdProof ${r.body.request?.hasIdProof}`);
r = await call({ action: "get_signup_id_proof", id: su1 }, staff1);
ok(r.status === 200 && bytesOf(r.body.front ?? "").equals(FRONT) && bytesOf(r.body.back ?? "").equals(BACK),
  `staff_1 (approving) sees them, byte for byte: ${said(r)}`);
r = await call({ action: "get_signup_id_proof", id: su1 }, owner);
ok(r.status === 403, `the owner, not approving it, cannot see a waiting sign-up's photos: ${said(r)}`);
ok(sql(`select count(*) || ':' || min(context) from id_proof_views where signup_request_id = '${su1}'`) === "1:approval", "the approval view is recorded");

console.log("\n-- 3. registered: photos move to the student; staff can no longer see them");
const reg = (phone, extra) => call({ action: "create_membership", branchId: branch, name: "Idproof Test Student", phone,
  category: "temporary", hoursPerDay: 6, monthsPaid: 1, paymentMode: "cash", course: "Test",
  emergencyContact: rnd(), referralSource: "word_of_mouth", advanceAmount: null, ...extra }, staff1);
r = await reg(p1, { signupId: su1 });
ok(r.status === 200, `registered from the sign-up: ${said(r)}`);
const st1 = sql(`select id from students where phone = '${p1}'`);
ok(sql(`select count(*) from signup_requests where id = '${su1}'`) === "0", "the sign-up row is gone");
ok(sql(`select count(*) from id_proofs where student_id = '${st1}' and replaced_at is null`) === "2", "both photos now belong to the student");
ok(sql(`select count(*) from id_proof_views where student_id = '${st1}' and context = 'approval'`) === "1", "the approval view moved with them");
r = await call({ action: "get_student_id_proof", studentId: st1 }, staff1);
ok(r.status === 403, `staff_1 cannot see a registered student's photos: ${said(r)}`);
r = await call({ action: "get_student_id_proof", studentId: st1 }, owner);
ok(r.status === 200 && bytesOf(r.body.front ?? "").equals(FRONT), `the owner can: ${said(r)}`);
r = await call({ action: "get_student_id_proof", studentId: st1 }, admin);
ok(r.status === 200 && bytesOf(r.body.back ?? "").equals(BACK), `the admin can: ${said(r)}`);
r = await call({ action: "get_id_proof_status", studentId: st1 }, staff1);
ok(r.status === 200 && !!r.body.front && !!r.body.back && !("image" in r.body), `staff see only "on file": ${said(r)}`);

console.log("\n-- 4. who viewed: the admin only");
r = await call({ action: "list_id_proof_views", studentId: st1 }, staff1);
ok(r.status === 403, `staff refused: ${said(r)}`);
r = await call({ action: "list_id_proof_views", studentId: st1 }, owner);
ok(r.status === 403, `owner refused: ${said(r)}`);
r = await call({ action: "list_id_proof_views", studentId: st1 }, admin);
const ctx = (r.body.views ?? []).map((v) => `${v.viewer_role}/${v.context}`).sort().join(",");
ok(r.status === 200 && ctx === "admin/profile,owner/profile,staff/approval", `admin sees every view (${ctx})`);

console.log("\n-- 5. replacing: owner/admin only, the old photo is kept");
const NEWFRONT = image("png", 50 * 1024);
r = await call({ action: "save_student_id_proof", studentId: st1, idFront: dataUrl(NEWFRONT, "image/png") }, staff1);
ok(r.status === 403, `staff_1 cannot replace: ${said(r)}`);
r = await call({ action: "save_student_id_proof", studentId: st1, idFront: dataUrl(NEWFRONT, "image/png") }, owner);
ok(r.status === 200, `the owner replaces the front: ${said(r)}`);
ok(sql(`select count(*) || ':' || count(*) filter (where replaced_at is not null) || ':' || count(*) filter (where replaced_at is null and side = 'front' and mime_type = 'image/png')
  from id_proofs where student_id = '${st1}'`) === "3:1:1", "3 rows: the old front kept as replaced, the new PNG front current");
r = await call({ action: "get_id_proof_status", studentId: st1 }, owner);
ok(r.body.replacedCount === 1, `status counts 1 older photo (${r.body.replacedCount})`);

console.log("\n-- 6. New Registration at the desk: photos required");
const p2 = rnd();
r = await reg(p2, {});
ok(r.status === 400 && /Aadhaar/.test(r.body.error ?? ""), `without photos refused: ${said(r)}`);
ok(sql(`select count(*) from students where phone = '${p2}'`) === "0", "nothing written by the refusal");
r = await reg(p2, { idFront: dataUrl(BACK), idBack: dataUrl(BACK) });
ok(r.status === 200, `with photos: ${said(r)}`);
const st2 = sql(`select id from students where phone = '${p2}'`);
ok(sql(`select count(*) from id_proofs where student_id = '${st2}' and uploaded_by_staff_id is not null`) === "2", "both photos saved, uploaded by staff");
const lk = (await call({ action: "lookup_student", phone: p2 }, staff1)).body.student;
ok(lk?.has_id_proof === true, `lookup_student reports the ID on file (${lk?.has_id_proof})`);

console.log("\n-- 7. deleting the membership keeps the student and the photos; a returning student needs none");
const m2 = sql(`select id from memberships where student_id = '${st2}' and is_active`);
r = await call({ action: "delete_membership", membershipId: m2, paymentMode: "cash", reason: "id proof test" }, owner);
ok(r.status === 200, `membership deleted: ${said(r)}`);
ok(sql(`select count(*) from students where id = '${st2}'`) === "1" && sql(`select count(*) from id_proofs where student_id = '${st2}'`) === "2",
  "the student and both photos are still there");
r = await reg(p2, {});
ok(r.status === 200, `returning student registered again without new photos: ${said(r)}`);

console.log("\n-- 8. never deleted: a DELETE on a student's photos or view log is refused");
ok(/never deleted/.test(sqlFails(`delete from id_proofs where student_id = '${st2}'`)), "DELETE of a student's photos refused by the database");
ok(/never deleted/.test(sqlFails(`delete from id_proof_views where student_id = '${st1}'`)), "DELETE of a student's view log refused");
ok(sql(`select count(*) from id_proofs where student_id = '${st2}'`) === "2", "the photos are untouched");

console.log("\n-- 9. a denied sign-up's photos are deleted with it");
const p3 = rnd();
r = await signup(p3, { idFront: dataUrl(BACK), idBack: dataUrl(BACK) });
const su3 = sql(`select id from signup_requests where phone = '${p3}'`);
ok(r.status === 200 && sql(`select count(*) from id_proofs where signup_request_id = '${su3}'`) === "2", "sign-up with photos waiting");
r = await call({ action: "deny_signup_request", id: su3 }, staff1);
ok(r.status === 200 && sql(`select count(*) from id_proofs where signup_request_id = '${su3}'`) === "0", `denied: photos gone (${said(r)})`);

console.log("\n-- 10. a student with no ID (joined before 056): staff add both sides, cannot replace afterwards");
const st0 = sql(`select s.id from students s where s.branch_id = '${branch}' and not exists (select 1 from id_proofs p where p.student_id = s.id) order by s.s_no limit 1`);
r = await call({ action: "save_student_id_proof", studentId: st0, idFront: dataUrl(BACK) }, staff1);
ok(r.status === 400 && /both/.test(r.body.error ?? ""), `one side only refused: ${said(r)}`);
r = await call({ action: "save_student_id_proof", studentId: st0, idFront: dataUrl(BACK), idBack: dataUrl(BACK) }, staff1);
ok(r.status === 200 && !!r.body.front && !!r.body.back, `staff add both sides: ${said(r)}`);
r = await call({ action: "save_student_id_proof", studentId: st0, idBack: dataUrl(BACK) }, staff1);
ok(r.status === 403, `staff cannot replace afterwards: ${said(r)}`);
const other = sql(`select s.id from students s where s.branch_id <> '${branch}' order by s.s_no limit 1`);
r = await call({ action: "get_id_proof_status", studentId: other }, staff1);
ok(r.status === 403, `another branch's student refused: ${said(r)}`);

console.log("\n-- 11. a sign-up's photos never replace photos on file, and only go to the phone that sent them");
// A returning student (photos on file, membership ended) signs up again with new photos and a
// staff member approves it: the photos on file stay, the sign-up's go with the sign-up.
const p4 = rnd();
await reg(p4, { idFront: dataUrl(BACK), idBack: dataUrl(BACK) });
const st4 = sql(`select id from students where phone = '${p4}'`);
await call({ action: "delete_membership", membershipId: sql(`select id from memberships where student_id = '${st4}' and is_active`), paymentMode: "cash", reason: "id proof test" }, owner);
const onFile4 = sql(`select string_agg(id::text, ',' order by side) from id_proofs where student_id = '${st4}' and replaced_at is null`);
r = await signup(p4, { idFront: dataUrl(FRONT), idBack: dataUrl(FRONT) });
const su4 = sql(`select id from signup_requests where phone = '${p4}'`);
await call({ action: "claim_signup_request", id: su4 }, staff1);
r = await reg(p4, { signupId: su4 });
ok(r.status === 200, `staff register the returning student from the sign-up: ${said(r)}`);
ok(sql(`select string_agg(id::text, ',' order by side) from id_proofs where student_id = '${st4}' and replaced_at is null`) === onFile4
  && sql(`select count(*) from id_proofs where student_id = '${st4}'`) === "2",
  "the photos on file are still the current ones (nothing replaced by staff)");
ok(sql(`select count(*) from id_proofs where signup_request_id = '${su4}'`) === "0", "the sign-up's photos went with the sign-up");
// Staff change the phone in the form: the sign-up's photos must not land on another person.
const p5 = rnd();
await signup(p5, { idFront: dataUrl(BACK), idBack: dataUrl(BACK) });
const su5 = sql(`select id from signup_requests where phone = '${p5}'`);
await call({ action: "claim_signup_request", id: su5 }, staff1);
const p6 = rnd();
r = await reg(p6, { signupId: su5 });
ok(r.status === 400 && /different from the one on the sign-up/.test(r.body.error ?? ""), `another phone with the sign-up's photos refused: ${said(r)}`);
ok(sql(`select count(*) from students where phone = '${p6}'`) === "0" && sql(`select count(*) from id_proofs where signup_request_id = '${su5}'`) === "2",
  "nothing written; the photos stay with the sign-up");

console.log("\n-- 12. the admin switch (4 Dec 2026): photos optional at the desk, never on the sign-up link");
r = await call({ action: "get_id_proof_setting" }, staff1);
ok(r.status === 200 && r.body.required === true, `on by default, and staff can read it: ${said(r)} required=${r.body.required}`);
for (const [who, tok] of [["staff_1", staff1], ["the owner", owner]]) {
  r = await call({ action: "update_id_proof_setting", required: false }, tok);
  ok(r.status === 403, `${who} cannot change it: ${said(r)}`);
}
r = await call({ action: "update_id_proof_setting", required: "off" }, admin);
ok(r.status === 400, `a value that is not true/false refused: ${said(r)}`);
ok(sql(`select count(*) from app_settings where key = 'id_proof_required_at_desk'`) === "0", "nothing saved by the refused calls");
r = await call({ action: "update_id_proof_setting", required: false }, admin);
ok(r.status === 200 && r.body.required === false && !!r.body.updatedAt && !!r.body.updatedBy, `the admin turns it off: ${said(r)} by ${r.body.updatedBy}`);
const p7 = rnd();
r = await reg(p7, {});
ok(r.status === 200, `off: staff register without photos: ${said(r)}`);
const st7 = sql(`select id from students where phone = '${p7}'`);
ok(!!st7 && sql(`select count(*) from id_proofs where student_id = '${st7}'`) === "0", "the student is saved with no ID on file");
r = await reg(rnd(), { idFront: dataUrl(BACK) });
ok(r.status === 400, `off: one side only is still refused: ${said(r)}`);
const p8 = rnd();
r = await reg(p8, { idFront: dataUrl(BACK), idBack: dataUrl(BACK) });
ok(r.status === 200 && sql(`select count(*) from id_proofs i join students s on s.id = i.student_id where s.phone = '${p8}'`) === "2",
  `off: photos given are still saved: ${said(r)}`);
r = await call({ action: "get_id_proof_setting" }, staff1);
ok(r.status === 200 && r.body.required === false && !("updatedBy" in r.body) && !("updatedAt" in r.body),
  `staff see only whether it is on, not who changed it: ${JSON.stringify(r.body)}`);
r = await call({ action: "get_id_proof_setting" }, admin);
ok(r.status === 200 && !!r.body.updatedBy && !!r.body.updatedAt, `the admin sees who changed it and when: ${r.body.updatedBy}`);
r = await signup(rnd(), {});
ok(r.status === 400 && /Aadhaar/.test(r.body.error ?? ""), `off: the sign-up link still requires the photos: ${said(r)}`);
r = await call({ action: "update_id_proof_setting", required: true }, admin);
ok(r.status === 200 && r.body.required === true, `the admin turns it back on: ${said(r)}`);
r = await reg(rnd(), {});
ok(r.status === 400 && /Aadhaar/.test(r.body.error ?? ""), `on again: refused at once without photos (no cache delay): ${said(r)}`);
sql(`delete from app_settings where key = 'id_proof_required_at_desk'`);

console.log(`\nResult: ${fails ? fails + " FAIL" : "all PASS"}`);
process.exit(fails ? 1 : 0);
