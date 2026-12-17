// Collects a business's ad platform billing documents for one month and posts each PDF into the
// app (POST /api/ingest/:businessId/documents), where it shows in the business's document list.
//
//   node scripts/collect-ad-invoices.mjs --config <file.json> [--month YYYY-MM] [--only google|meta] [--dry]
//
// Why a browser: Google Ads gives statement PDFs over its API only to monthly-invoiced accounts
// (a card-paid account answers BILLING_SETUP_NOT_ON_MONTHLY_INVOICING), and Meta has no API for
// receipt PDFs. Both pages open in a Chrome profile that is signed in to the agency's Google and
// Facebook accounts, driven through the Orellius bridge's local HTTP shim (its own window).
//
// Google Ads: Billing > Documents lists one monthly statement per month, issued about the 5th
//   business day of the next month. The PDF's summary (opening + activity + payments = closing) is
//   checked against the closing amount the page lists; the month's activity is the amount stored.
// Meta: every "Your Meta ads receipt (Account ID: <id>)" mail of the month in the agency's Gmail
//   (read with the gws CLI) names a transaction; its receipt PDF comes from Meta's billing page.
//
// Config (kept outside the repo, it holds client ids):
// {
//   "apiBase": "https://sendtoamram.co.il",
//   "cronSecretFile": "<env file holding CRON_SECRET=...>",
//   "shimUrl": "http://127.0.0.1:18801",
//   "shimScript": "<path to orellius-browser-bridge/host/http-shim.js>",   (started if not running)
//   "pdftotext": "pdftotext",
//   "gws": "gws",
//   "logFile": "<path>.jsonl",
//   "clients": [{ "name": "...", "businessId": "<uuid>",
//                 "google": { "customerId": "123-456-7890", "ocid": "...", "c": "..." },
//                 "meta": { "adAccountId": "123456789" } }]
// }
//
// Re-running is safe: each document has a stable reference and the app stores it once.
// Exit: 0 all done, 2 something is not issued yet (run again later), 1 a failure.

import { readFileSync, writeFileSync, appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------- pure helpers (tested in src/test/collect-ad-invoices.test.ts) ----------

export function previousMonth(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function monthBounds(month) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`bad month ${month}`);
  const [y, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1));
  const end = new Date(Date.UTC(y, m, 1));
  const last = new Date(Date.UTC(y, m, 0));
  return { y, m, start, end, last };
}

/** The issue date Google's document list shows for a month's statement: "November 30, 2026". */
export function statementLabel(month) {
  const { last } = monthBounds(month);
  return new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }).format(last);
}

const MONEY = /-?\d{1,3}(?:,\d{3})*\.\d{2}/g;
export const toCents = (s) => Math.round(Number(String(s).replace(/,/g, "")) * 100);

/**
 * Reads the four summary numbers at the top of a Google Ads statement (pdftotext -layout):
 * opening balance, the month's activity, payments (negative), closing balance. Some months have a
 * fees line after the activity; it is part of the month's expense. Valid only when they add up
 * and the closing amount matches what the documents page lists.
 */
export function parseGoogleStatement(text, listedClosingCents) {
  const all = (text.match(MONEY) || []).slice(0, 5).map(toCents);
  const withFees = all.length === 5 && all[3] < 0 && all[0] + all[1] + all[2] + all[3] === all[4];
  const nums = withFees ? [all[0], all[1] + all[2], all[3], all[4]] : all.slice(0, 4);
  if (nums.length < 4) return { ok: false, reason: "summary numbers not found" };
  const [opening, activity, payments, closing] = nums;
  if (opening + activity + payments !== closing) return { ok: false, reason: "summary does not add up", nums };
  if (listedClosingCents != null && closing !== listedClosingCents) return { ok: false, reason: "closing differs from the list", nums };
  return { ok: true, opening, activity, payments, closing };
}

/** Transaction id, amount and currency from a Meta ads receipt mail's snippet. */
export function parseMetaReceiptSnippet(snippet) {
  const tx = (snippet.match(/Transaction ID\s+([0-9]+-[0-9]+)/) || [])[1];
  const amt = snippet.match(/Amount billed\s+[^\d-]*([\d,]+\.\d{2})\s+([A-Z]{3})/);
  if (!tx || !amt) return null;
  return { txid: tx, amountCents: toCents(amt[1]), currency: amt[2] };
}

/** A shim answer's result: the page's return value, JSON-decoded when it came back as a string literal. */
export function shimValue(answer) {
  if (answer == null) return null;
  if (answer.error) throw new Error(`browser: ${String(answer.error).slice(0, 200)}`);
  let r = answer.result;
  if (typeof r === "string" && r.startsWith('"')) { try { r = JSON.parse(r); } catch { /* keep text */ } }
  return r;
}

// ---------- runtime ----------

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readSecret(file, key) {
  const line = readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
  if (!line) throw new Error(`${key} not found in the secret file`);
  return line.slice(key.length + 1).trim().replace(/^"|"$/g, "").replace(/\\n$/, "");
}

class Browser {
  constructor(url, script) { this.url = url; this.script = script; this.child = null; this.tab = null; }
  async healthy() { try { const r = await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; } }
  async start() {
    if (await this.healthy()) return;
    if (!this.script) throw new Error("browser shim is not running and no shimScript is configured");
    const env = { ...process.env, ORELLIUS_HTTP_PORT: new URL(this.url).port };
    delete env.ORELLIUS_HUB_REMOTE; delete env.ORELLIUS_HUB_HOST; delete env.ORELLIUS_HUB_PORT;
    this.child = spawn(process.execPath, [this.script], { env, stdio: "ignore", windowsHide: true });
    for (let i = 0; i < 30; i++) { await sleep(2000); if (await this.healthy()) return; }
    throw new Error("browser shim did not come up in 60 s");
  }
  stop() { if (this.child) { try { this.child.kill(); } catch { /* gone */ } this.child = null; } }
  async call(tool, args, timeoutMs = 150000) {
    const r = await fetch(`${this.url}/tool`, {
      method: "POST", body: JSON.stringify({ tool, args }), signal: AbortSignal.timeout(timeoutMs),
    });
    return r.json();
  }
  async openTab() {
    const ctx = shimValue(await this.call("tabs_context_mcp", { createIfEmpty: true }));
    const id = Number((String(ctx).match(/"?tabId"?\s*[:=]?\s*(\d+)/) || [])[1]);
    if (!id) throw new Error("no browser tab");
    this.tab = id;
  }
  // A slow page (Google Ads takes 60 s+) makes the navigate call time out while the tab keeps
  // loading; the waitFor that follows decides whether the page arrived.
  async go(url) {
    try { return shimValue(await this.call("navigate", { tabId: this.tab, url })); }
    catch (e) { if (/timed out/i.test(e.message)) return "navigate timed out, page still loading"; throw e; }
  }
  async js(code) {
    return shimValue(await this.call("javascript_tool", { tabId: this.tab, action: "javascript_exec", text: code }));
  }
  /** Runs code until it returns something truthy (page calls can time out while a page loads). */
  async waitFor(code, seconds) {
    const until = Date.now() + seconds * 1000;
    let last = null;
    while (Date.now() < until) {
      try { last = await this.js(code); if (last && last !== "null" && last !== "false") return last; } catch (e) { last = e.message; }
      await sleep(4000);
    }
    return null;
  }
  /** Fetches a same-origin URL in the page (signed-in cookies), keeps it in window.__adpdf, returns the bytes. */
  async fetchPdf(urlExpr) {
    const meta = await this.js(`(function(){ try {
      var u = ${urlExpr};
      var x = new XMLHttpRequest(); x.open("GET", u, false); x.overrideMimeType("text/plain; charset=x-user-defined"); x.send();
      var s = x.responseText, b = ""; for (var i = 0; i < s.length; i++) b += String.fromCharCode(s.charCodeAt(i) & 255);
      window.__adpdf = btoa(b);
      return JSON.stringify({ status: x.status, type: x.getResponseHeader("content-type"), len: b.length, b64: window.__adpdf.length });
    } catch (e) { return JSON.stringify({ error: e.message }); } })()`);
    const m = JSON.parse(meta);
    if (m.error) throw new Error(`pdf fetch: ${m.error}`);
    if (m.status !== 200 || !/pdf/.test(m.type || "")) throw new Error(`pdf fetch answered ${m.status} ${m.type}`);
    let b64 = "";
    for (let off = 0; off < m.b64; off += 400000) b64 += await this.js(`window.__adpdf.slice(${off}, ${off + 400000})`);
    const bytes = Buffer.from(b64, "base64");
    if (bytes.length !== m.len) throw new Error(`pdf copy is ${bytes.length} bytes, the page had ${m.len}`);
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error("not a PDF");
    await this.js("window.__adpdf = null; 'ok'");
    return bytes;
  }
}

function pdfText(bin, bytes) {
  const dir = mkdtempSync(join(tmpdir(), "adinv-"));
  try {
    const f = join(dir, "doc.pdf");
    writeFileSync(f, bytes);
    return execFileSync(bin, ["-layout", f, "-"], { encoding: "utf8", windowsHide: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function gwsJson(bin, args) {
  const out = execFileSync(bin, args, { encoding: "utf8", windowsHide: true, shell: process.platform === "win32" && !/\.exe$/i.test(bin), maxBuffer: 20e6 });
  return JSON.parse(out.slice(out.indexOf("{")));
}
// cmd.exe needs the JSON quoted for the shell; execFile without a shell passes it as is.
const shellJson = (o) => (process.platform === "win32" ? `"${JSON.stringify(o).replace(/"/g, '\\"')}"` : JSON.stringify(o));

async function ingest(cfg, secret, businessId, doc, dry) {
  if (dry) return { dry: true, externalRef: doc.externalRef, amountCents: doc.amountCents, bytes: doc.bytes.length };
  const body = {
    source: doc.source, externalRef: doc.externalRef, vendorName: doc.vendorName, type: doc.type,
    amountCents: doc.amountCents, currency: doc.currency, issuedAt: doc.issuedAt, category: "שיווק",
    comments: doc.comments, rawText: doc.rawText?.slice(0, 20000) ?? null, needsReview: Boolean(doc.needsReview),
    file: {
      filename: doc.filename, mimeType: "application/pdf", base64: doc.bytes.toString("base64"),
      sha256: createHash("sha256").update(doc.bytes).digest("hex"),
    },
  };
  const r = await fetch(`${cfg.apiBase}/api/ingest/${businessId}/documents`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`app answered ${r.status} ${j.message ?? j.error ?? ""}`.trim());
  return j;
}

async function collectGoogle(b, cfg, client, month) {
  const g = client.google;
  const label = statementLabel(month);
  // The first load after the browser bridge starts can stall; a second load usually lands in ~25 s.
  let frame = null;
  for (let attempt = 0; attempt < 2 && !frame; attempt++) {
    if (attempt > 0) await b.openTab();
    await b.go(`https://ads.google.com/aw/billing/documents?ocid=${g.ocid}&__c=${g.c}`);
    frame = await b.waitFor(`(function(){ var f = document.querySelector('iframe[src*="documentcenter"]'); return f ? f.src : null; })()`, 180);
  }
  if (!frame) throw new Error("Google Ads documents frame did not load (signed out, or the page stalled)");
  await b.go(frame);
  const rows = await b.waitFor(`(function(){ var a = Array.from(document.querySelectorAll("a")).filter(function(a){ return a.textContent.trim() === "Download"; });
    return a.length ? JSON.stringify(a.map(function(x){ return { row: x.closest("tr").innerText.replace(/\\s+/g, " ").trim(), i: 0 }; })) : null; })()`, 90);
  if (!rows) throw new Error("Google payments document list did not load");
  const list = JSON.parse(rows);
  const idx = list.findIndex((r) => r.row.startsWith(label) && /Statement/.test(r.row));
  if (idx < 0) return { status: "not-issued", note: `no statement dated ${label} yet` };
  const listedClosing = toCents((list[idx].row.match(MONEY) || [])[0] ?? "NaN");
  const bytes = await b.fetchPdf(`Array.from(document.querySelectorAll("a")).filter(function(a){ return a.textContent.trim() === "Download"; })[${idx}].parentElement.dataset.url`);
  const text = pdfText(cfg.pdftotext || "pdftotext", bytes);
  const sum = parseGoogleStatement(text, Number.isFinite(listedClosing) ? listedClosing : null);
  const ils = (c) => (c / 100).toLocaleString("en-US", { minimumFractionDigits: 2 });
  const { last } = monthBounds(month);
  return {
    status: "found",
    doc: {
      source: "GOOGLE_ADS",
      externalRef: `google-ads:${g.customerId}:${month}`,
      vendorName: "Google Ads",
      type: "INVOICE",
      amountCents: sum.ok ? sum.activity : (Number.isFinite(listedClosing) ? listedClosing : 0),
      currency: "ILS",
      issuedAt: new Date(last.getTime() + 12 * 3600e3).toISOString(),
      filename: `google-ads-statement-${month}-${g.customerId}.pdf`,
      needsReview: !sum.ok,
      comments: sum.ok
        ? `Google Ads monthly statement ${month}, account ${g.customerId}: opening ${ils(sum.opening)}, activity ${ils(sum.activity)}, payments ${ils(-sum.payments)}, closing ${ils(sum.closing)} ILS.`
        : `Google Ads monthly statement ${month}, account ${g.customerId}. Amount not confirmed from the PDF (${sum.reason}); the list shows closing ${ils(listedClosing)} ILS.`,
      rawText: text,
      bytes,
    },
  };
}

export function metaReceiptMails(cfg, client, month) {
  const { start, end } = monthBounds(month);
  const after = new Date(start.getTime() - 2 * 864e5), before = new Date(end.getTime() + 2 * 864e5);
  const ymd = (d) => `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  // No double quotes in the query: on Windows the JSON goes through cmd.exe.
  const q = `from:business-updates.facebook.com subject:(Meta ads receipt ${client.meta.adAccountId}) after:${ymd(after)} before:${ymd(before)}`;
  const bin = cfg.gws || "gws";
  const list = gwsJson(bin, ["gmail", "users", "messages", "list", "--params", shellJson({ userId: "me", q, maxResults: 50 })]);
  const out = [];
  for (const m of list.messages ?? []) {
    const msg = gwsJson(bin, ["gmail", "users", "messages", "get", "--params", shellJson({ userId: "me", id: m.id, format: "metadata", metadataHeaders: ["Date", "Subject"] })]);
    const when = new Date(Number(msg.internalDate));
    // The month a receipt belongs to is its payment date in Israel time.
    const il = new Date(when.toLocaleString("en-US", { timeZone: "Asia/Jerusalem" }));
    const key = `${il.getFullYear()}-${String(il.getMonth() + 1).padStart(2, "0")}`;
    if (key !== month) continue;
    const p = parseMetaReceiptSnippet(msg.snippet ?? "");
    out.push(p ? { ...p, gmailId: m.id, when } : { gmailId: m.id, when, unreadable: true });
  }
  return out;
}

async function collectMeta(b, cfg, client, month) {
  const act = client.meta.adAccountId;
  const mails = metaReceiptMails(cfg, client, month);
  if (mails.length === 0) return [{ status: "none", note: `no Meta receipt mail for ${month}` }];
  await b.go(`https://business.facebook.com/billing_hub/payment_activity?asset_id=${act}`);
  // The receipt URL is relative: fetching it from any other origin answers that site's 404 page.
  let onMeta = await b.waitFor(`location.hostname === "business.facebook.com" && document.readyState === "complete" ? "ok" : null`, 90);
  if (!onMeta) {
    await b.openTab();
    await b.go(`https://business.facebook.com/billing_hub/payment_activity?asset_id=${act}`);
    onMeta = await b.waitFor(`location.hostname === "business.facebook.com" && document.readyState === "complete" ? "ok" : null`, 90);
  }
  if (!onMeta) throw new Error("Meta billing page did not open (signed out, or the page stalled)");
  const results = [];
  for (const r of mails) {
    if (r.unreadable) { results.push({ status: "error", note: `receipt mail ${r.gmailId} has no transaction id` }); continue; }
    const bytes = await b.fetchPdf(JSON.stringify(`/ads/manage/billing_transaction/?act=${act}&pdf=true&print=false&source=billing_summary&tx_type=3&txid=${r.txid}`));
    const text = pdfText(cfg.pdftotext || "pdftotext", bytes);
    const amountShown = (text.match(MONEY) || []).map(toCents).includes(r.amountCents);
    const confirmed = text.includes(r.txid) && amountShown;
    const day = r.when.toISOString().slice(0, 10);
    results.push({
      status: "found",
      doc: {
        source: "META_ADS",
        externalRef: `meta-ads:${r.txid}`,
        vendorName: "Meta Ads",
        type: "RECEIPT",
        amountCents: r.amountCents,
        currency: r.currency,
        issuedAt: r.when.toISOString(),
        filename: `meta-ads-receipt-${day}-${r.txid}.pdf`,
        needsReview: !confirmed,
        comments: `Meta ads receipt, ad account ${act}, transaction ${r.txid}, paid ${day}.${confirmed ? "" : " The PDF did not show this amount and transaction: check it."}`,
        rawText: text,
        bytes,
      },
    });
  }
  return results;
}

/** Tells the app to pass new invoices on to an expenses bot now; its own schedule is the retry. */
export async function passOnToBots(apiBase, secret, fetchFn = fetch) {
  const res = await fetchFn(`${apiBase}/api/cron/bot-delivery`, {
    method: "POST", headers: { authorization: `Bearer ${secret}` },
  });
  if (!res.ok) throw new Error(`bot delivery answered ${res.status}`);
  const { sent = 0, waitingForReview = 0, problems = [] } = await res.json();
  if (waitingForReview > 0) problems.push(`${waitingForReview} invoice(s) wait for someone to confirm the amount in the app`);
  return { sent, problems };
}

async function main() {
  const cfg = JSON.parse(readFileSync(arg("config") ?? "", "utf8"));
  const month = arg("month") ?? previousMonth();
  const only = arg("only");
  const dry = process.argv.includes("--dry");
  monthBounds(month);
  const secret = dry ? "" : readSecret(cfg.cronSecretFile, "CRON_SECRET");
  const log = (o) => {
    const line = JSON.stringify({ at: new Date().toISOString(), month, ...o });
    console.log(line);
    if (cfg.logFile) appendFileSync(cfg.logFile, line + "\n");
  };

  const b = new Browser(cfg.shimUrl, cfg.shimScript);
  let failed = 0, pending = 0;
  try {
    await b.start();
    await b.openTab();
    for (const client of cfg.clients) {
      const jobs = [];
      if (client.google && only !== "meta") jobs.push(["google", () => collectGoogle(b, cfg, client, month).then((x) => [x])]);
      if (client.meta && only !== "google") jobs.push(["meta", () => collectMeta(b, cfg, client, month)]);
      for (const [platform, run] of jobs) {
        let found;
        try { found = await run(); } catch (e) { failed++; log({ client: client.name, platform, status: "error", note: e.message }); continue; }
        for (const f of found) {
          if (f.status !== "found") {
            if (f.status === "not-issued") pending++;
            if (f.status === "error") failed++;
            log({ client: client.name, platform, status: f.status, note: f.note });
            continue;
          }
          try {
            const res = await ingest(cfg, secret, client.businessId, f.doc, dry);
            log({
              client: client.name, platform, status: res.dry ? "dry" : res.created ? "stored" : "already-stored",
              documentId: res.documentId, externalRef: f.doc.externalRef, file: f.doc.filename,
              amount: f.doc.amountCents / 100, currency: f.doc.currency, needsReview: f.doc.needsReview,
              bytes: f.doc.bytes.length, sha256: createHash("sha256").update(f.doc.bytes).digest("hex"),
            });
          } catch (e) { failed++; log({ client: client.name, platform, status: "error", externalRef: f.doc.externalRef, note: e.message }); }
        }
      }
    }
    if (!dry) {
      try {
        const { sent, problems } = await passOnToBots(cfg.apiBase, secret);
        log({ platform: "expenses-bot", status: "sent", count: sent });
        for (const note of problems) { failed++; log({ platform: "expenses-bot", status: "error", note }); }
      } catch (e) { failed++; log({ platform: "expenses-bot", status: "error", note: e.message }); }
    }
  } catch (e) {
    failed++;
    log({ status: "error", note: e.message });
  } finally {
    b.stop();
  }
  process.exitCode = failed ? 1 : pending ? 2 : 0;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  main();
}
