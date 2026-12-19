import { DatabaseSync } from "node:sqlite";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import http from "node:http";

const BASE = "http://localhost:5173";
const MCP = BASE + "/mcp";

function safe(x) { return typeof x === "string" ? x : JSON.stringify(x); }
function log(msg) { console.log(msg); }

async function waitForServer() {
  for (let i=0;i<30;i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch {}
    await new Promise(r=>setTimeout(r,1000));
  }
  throw new Error("server not ready");
}

function getCookie(res, jar) {
  const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of set) {
    const m = c.match(/^([^=]+)=([^;]*)/);
    if (m) jar[m[1]] = m[2];
  }
}
function cookieHeader(jar) {
  return Object.entries(jar).map(([k,v])=>`${k}=${v}`).join("; ");
}

function b64url(buf) { return Buffer.from(buf).toString("base64url"); }
function sha256(s) { return createHash("sha256").update(s).digest(); }

async function main() {
  await waitForServer();
  log("server: ready");

  const email = `localtest+${Date.now()}@example.test`;
  const password = "TestPass!" + randomUUID().slice(0,8);
  const name = "Local Test";

  // sign up
  let jar = {};
  let res = await fetch(BASE + "/api/auth/sign-up/email", {
    method: "POST",
    headers: {"content-type":"application/json","origin":BASE},
    body: JSON.stringify({name,email,password})
  });
  getCookie(res, jar);
  const signUpBody = await res.text();
  log(`sign-up: ${res.status}`);

  // sign in
  res = await fetch(BASE + "/api/auth/sign-in/email", {
    method: "POST",
    headers: {"content-type":"application/json","origin":BASE, cookie: cookieHeader(jar)},
    body: JSON.stringify({email,password,rememberMe:true})
  });
  getCookie(res, jar);
  await res.text();
  log(`sign-in: ${res.status}`);

  // find org for this user in local D1
  const dir = ".cloudflare/state/v3/d1/miniflare-D1DatabaseObject";
  const files = readdirSync(dir).filter(f=>f.endsWith('.sqlite') && !f.includes('metadata'));
  const db = new DatabaseSync(join(dir, files[0]));
  const user = db.prepare("select id, orgId from user where email=?").get(email);
  const membership = user ? db.prepare("select organizationId, role from member where userId=?").get(user.id) : null;
  db.close();
  if (!user || !membership) throw new Error("local test user/org not found in D1");
  log(`local user created: yes (role=${membership.role})`);

  // select organization (required by this server's flow)
  res = await fetch(BASE + "/select-organization", {
    method: "POST",
    headers: {"content-type":"application/json","origin":BASE, cookie: cookieHeader(jar)},
    body: JSON.stringify({organizationId: membership.organizationId})
  });
  getCookie(res, jar);
  await res.text();
  log(`select-organization: ${res.status}`);

  // DCR
  res = await fetch(BASE + "/.well-known/oauth-authorization-server/register", {
    method: "POST",
    headers: {"content-type":"application/json","origin":BASE},
    body: JSON.stringify({
      client_name: "local-test",
      redirect_uris: ["http://127.0.0.1:8788/callback"],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "mcp.read"
    })
  });
  const client = await res.json();
  if (!res.ok || !client.client_id) {
    log(`dcr: ${res.status} (failed)`);
    console.log(JSON.stringify({error:true, status:res.status, keys:Object.keys(client||{})}));
    return;
  }
  log(`dcr: ${res.status}`);

  // PKCE
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(sha256(verifier));
  const state = b64url(randomBytes(16));

  // start callback server
  let resolveCode;
  const codePromise = new Promise(r=>resolveCode=r);
  const srv = http.createServer((req, res2) => {
    const u = new URL(req.url, "http://127.0.0.1:8788");
    if (u.pathname === "/callback") {
      resolveCode({code: u.searchParams.get("code"), state: u.searchParams.get("state"), error: u.searchParams.get("error")});
      res2.writeHead(200, {"content-type":"text/plain"});
      res2.end("ok");
    } else { res2.writeHead(404); res2.end(); }
  });
  await new Promise(r=>srv.listen(8788,"127.0.0.1",r));

  const authUrl = new URL(BASE + "/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type","code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri","http://127.0.0.1:8788/callback");
  authUrl.searchParams.set("scope","mcp.read");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method","S256");
  authUrl.searchParams.set("resource", MCP);

  // follow authorize manually
  res = await fetch(authUrl, {redirect:"manual", headers:{cookie: cookieHeader(jar), origin:BASE}});
  getCookie(res, jar);
  log(`authorize: ${res.status}`);
  let location = res.headers.get("location");
  log(`authorize location: ${location ? new URL(location, BASE).pathname : "(none)"}`);

  // If redirected to consent, approve consent
  if (location) {
    const locUrl = new URL(location, BASE);
    if (locUrl.pathname === "/consent") {
      // try posting consent approval
      const consentCode = locUrl.searchParams.get("consent_code") || locUrl.searchParams.get("code");
      // first GET consent page to be realistic
      res = await fetch(locUrl, {headers:{cookie: cookieHeader(jar), origin:BASE}, redirect:"manual"});
      getCookie(res, jar);
      const consentPage = await res.text();
      // Try to extract consent_code from page
      const m = consentPage.match(/consent_code["']?\s*[:=]\s*["']([^"']+)["']/) || consentPage.match(/name="consent_code" value="([^"]+)"/);
      const cc = m ? m[1] : consentCode;
      res = await fetch(BASE + "/api/auth/oauth2/consent", {
        method:"POST",
        headers:{"content-type":"application/json","origin":BASE, cookie: cookieHeader(jar)},
        body: JSON.stringify({accept: true, consent_code: cc, scope: "mcp.read"})
      });
      getCookie(res, jar);
      const consentBody = await res.text();
      log(`consent: ${res.status}`);
      try {
        const j = JSON.parse(consentBody);
        if (j.redirectURI || j.redirectTo || j.uri || j.url) {
          location = j.redirectURI || j.redirectTo || j.uri || j.url;
          log(`consent redirect: ${new URL(location, BASE).pathname}`);
        } else {
          log(`consent keys: ${Object.keys(j).join(",")}`);
        }
      } catch {
        log(`consent body type: non-json`);
      }
    }
    // if we got a redirect to callback with code
    if (location && location.includes("/callback")) {
      const cb = new URL(location);
      resolveCode({code: cb.searchParams.get("code"), state: cb.searchParams.get("state"), error: cb.searchParams.get("error")});
    }
  }

  const cbResult = await Promise.race([codePromise, new Promise(r=>setTimeout(()=>r({timeout:true}), 5000))]);
  srv.close();
  if (cbResult.timeout || !cbResult.code) {
    log(`oauth: no code received (error=${cbResult.error||"none"})`);
    return;
  }
  log(`oauth: code received`);

  // token exchange
  res = await fetch(BASE + "/api/auth/oauth2/token", {
    method:"POST",
    headers:{"content-type":"application/x-www-form-urlencoded"},
    body: new URLSearchParams({
      grant_type:"authorization_code",
      code: cbResult.code,
      redirect_uri:"http://127.0.0.1:8788/callback",
      client_id: client.client_id,
      code_verifier: verifier,
      resource: MCP
    })
  });
  const tokenBody = await res.text();
  let token;
  try { token = JSON.parse(tokenBody).access_token; } catch {}
  log(`token: ${res.status} ${token ? "(received)" : "(missing)"}`);
  if (!token) { log("token body keys: " + Object.keys(JSON.parse(tokenBody||"{}")).join(",")); return; }

  // MCP calls
  async function mcpCall(method, params={}) {
    const r = await fetch(MCP, {
      method:"POST",
      headers:{
        "content-type":"application/json",
        "accept":"application/json, text/event-stream",
        "authorization": "Bearer " + token
      },
      body: JSON.stringify({jsonrpc:"2.0", id: Math.floor(Math.random()*100000), method, params})
    });
    const text = await r.text();
    // parse SSE or JSON
    let payload = text;
    const dataLines = text.split(/\r?\n/).filter(l=>l.startsWith("data: ")).map(l=>l.slice(6));
    if (dataLines.length) payload = dataLines[dataLines.length-1];
    try { return {status:r.status, json: JSON.parse(payload)}; } catch { return {status:r.status, text:text.slice(0,300)}; }
  }

  const init = await mcpCall("initialize", {protocolVersion:"2025-06-18", capabilities:{}, clientInfo:{name:"local-test",version:"1"}});
  log(`initialize: ${init.status} ${init.json?.result?.serverInfo?.name || ""}`);

  const tools = await mcpCall("tools/list", {});
  const names = tools.json?.result?.tools?.map(t=>t.name) || [];
  log(`tools/list: ${tools.status} count=${names.length}`);
  log(`tools: ${names.join(", ")}`);

  const list = await mcpCall("tools/call", {name:"list_orders", arguments:{limit:2}});
  const listStructured = list.json?.result?.structuredContent;
  log(`list_orders: ${list.status} isError=${!!list.json?.result?.isError} count=${listStructured?.count ?? "?"}`);

  const sum = await mcpCall("tools/call", {name:"get_sales_summary", arguments:{}});
  const sumS = sum.json?.result?.structuredContent;
  log(`get_sales_summary: ${sum.status} isError=${!!sum.json?.result?.isError} orders=${sumS?.summary?.order_count ?? "?"} revenue=${sumS?.summary?.total_revenue ?? "?"}`);

  // pick a known product/customer from the dev DB? we can look in Neon via the tool result or just try known ids.
  // Instead, create a small order using existing ids from list_orders if present, else try common seed.
  let createRes;
  const firstOrder = listStructured?.orders?.[0];
  // we need a customer and product - get from DB directly (no print)
  const { Client } = await import("pg");
  const owner = db; // not pg; use local? No.
  // read dev DB ids via pg owner URL
  // but we must not print URLs. We'll do it inline.
  const { readFileSync } = await import("node:fs");
  function loadEnv(path) { const out={}; for (const raw of readFileSync(path,"utf8").replace(/^\uFEFF/,"").split(/\r?\n/)){ const line=raw.trim(); if(!line||line.startsWith("#")) continue; const eq=line.indexOf("="); if(eq===-1) continue; out[line.slice(0,eq).trim()]=line.slice(eq+1).trim().replace(/^["']|["']$/g,""); } return out; }
  const dv = loadEnv(".dev.vars");
  const pg = await import("pg");
  const ownerUrl = new URL(dv.DATABASE_URL); ownerUrl.hostname = ownerUrl.hostname.replace(/-pooler\./g,'.');
  const c = new pg.Client({connectionString: ownerUrl.toString(), connectionTimeoutMillis:10000});
  c.on("error",()=>{});
  await c.connect();
  const cust = (await c.query("select id from public.customers limit 1")).rows[0];
  const prod = (await c.query("select id from public.products limit 1")).rows[0];
  await c.end().catch(()=>{});
  if (cust && prod) {
    createRes = await mcpCall("tools/call", {name:"create_order", arguments:{customer_id: cust.id, items:[{product_id: prod.id, quantity:1}]}});
    const cs = createRes.json?.result?.structuredContent;
    log(`create_order: ${createRes.status} isError=${!!createRes.json?.result?.isError} orderId=${cs?.order?.id ? "(created)" : "?"} total=${cs?.order?.total ?? "?"}`);
  } else {
    log("create_order: skipped (no customer/product found on dev)");
  }

  log("done");
}

main().catch(e=>{ console.error("error:", e instanceof Error ? e.name : "unknown"); process.exit(1); });
