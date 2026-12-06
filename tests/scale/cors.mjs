// CORS (Sitting 5, 6 Dec 2026): the api answers browsers only from our own sites. On the local
// dummy stack; sends requests only, writes nothing.
//  - our sites (and Cloudflare Pages preview builds of the staff site) get their own origin back
//    in Access-Control-Allow-Origin, on the preflight, on normal answers and on error answers;
//  - any other site, look-alike addresses included, gets no Access-Control-Allow-Origin;
//  - every answer says Vary: Origin;
//  - calls without a browser (no Origin header) work as before.
const URL_API = "http://127.0.0.1:8010/functions/v1/api";
let fails = 0;
const ok = (c, label) => { console.log(`  ${c ? "PASS" : "FAIL"}  ${label}`); if (!c) fails++; };

const preflight = (origin) => fetch(URL_API, { method: "OPTIONS", headers: {
  ...(origin ? { origin } : {}), "access-control-request-method": "POST",
  "access-control-request-headers": "authorization, content-type, idempotency-key" } });
const post = (body, origin, raw) => fetch(URL_API, { method: "POST", headers: {
  "content-type": "application/json", ...(origin ? { origin } : {}) }, body: raw ?? JSON.stringify(body) });
const acao = (r) => r.headers.get("access-control-allow-origin");
const varies = (r) => /(^|,\s*)origin(\s*,|$)/i.test(r.headers.get("vary") ?? "");

const ours = [
  "https://perfect-study-space.pages.dev",
  "https://3f2a9c1e.perfect-study-space.pages.dev",
  "https://security-cors-own-sites.perfect-study-space.pages.dev",
  "https://join.perfectstudyspace.in",
  "https://perfectstudyspace.in",
  "https://www.perfectstudyspace.in",
  "http://localhost:5173",
];
const others = [
  "https://evil.example",
  "https://perfect-study-space.pages.dev.evil.example",
  "https://evilperfect-study-space.pages.dev",
  "https://a.b.perfect-study-space.pages.dev",
  "http://perfect-study-space.pages.dev",
  "https://perfectstudyspace.in.evil.example",
  "https://join.perfectstudyspace.in:8443",
  "http://localhost:3000",
  "null",
];

console.log("-- 1. preflight (OPTIONS)");
for (const o of ours) {
  const r = await preflight(o);
  ok(r.status === 200 && acao(r) === o && varies(r), `${o}: allowed (${r.status}, ${acao(r)})`);
}
for (const o of others) {
  const r = await preflight(o);
  ok(r.status === 200 && acao(r) === null && varies(r), `${o}: not allowed (no allow-origin; got ${acao(r)})`);
}
const h = (await preflight(ours[0])).headers.get("access-control-allow-headers") ?? "";
ok(["authorization", "content-type", "idempotency-key", "apikey"].every((x) => h.includes(x)),
  `allowed request headers unchanged: ${h}`);

console.log("-- 2. normal and error answers");
let r = await post({ action: "login", username: "nobody_cors_test", password: "wrong-password-1" }, ours[0]);
ok(r.status >= 400 && r.status < 500 && acao(r) === ours[0] && varies(r), `a refused login from the staff site carries its origin (${r.status})`);
r = await post({ action: "login", username: "nobody_cors_test", password: "wrong-password-1" }, others[0]);
ok(acao(r) === null && varies(r), `the same from another site: no allow-origin (${r.status})`);
r = await post(null, ours[3], "this is not json");
ok(r.status === 500 && acao(r) === ours[3], `a server error answer still carries the origin, so the page can show it (${r.status})`);
r = await post({ action: "get_staff" }, ours[4]);
ok(r.status === 401 && acao(r) === ours[4], `no login (401) from the public website carries its origin`);

console.log("-- 3. calls without a browser");
r = await post({ action: "keep_warm" });
ok(r.status === 401 && acao(r) === null, `no Origin header (the server's keep-warm call): answered as before (${r.status})`);
r = await preflight(null);
ok(r.status === 200 && acao(r) === null, `preflight without Origin: 200, no allow-origin`);

console.log(`\nResult: ${fails ? `${fails} FAILED` : "all PASS"}`);
process.exit(fails ? 1 : 0);
