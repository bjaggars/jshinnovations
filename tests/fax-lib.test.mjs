// node --experimental-strip-types tests/fax-lib.test.mjs
import assert from "node:assert/strict";
import { e164, prettyNumber, isPdf, safeEqual, hostAllowed, seal, open, verifyTelnyx, failureText } from "../supabase/functions/fax/lib.ts";

assert.equal(e164("(352) 555-0142"), "+13525550142");
assert.equal(e164("1-352-555-0142"), "+13525550142");
assert.equal(e164("+44 20 7946 0958"), "+442079460958");
assert.equal(e164("555-0142"), null);
assert.equal(e164("052 555 0142"), null);
assert.equal(e164(""), null);
assert.equal(prettyNumber("+13525550142"), "(352) 555-0142");
assert.equal(prettyNumber("+442079460958"), "+442079460958");
assert.ok(isPdf(new TextEncoder().encode("%PDF-1.7")));
assert.ok(!isPdf(new TextEncoder().encode("<html>")));
assert.ok(safeEqual("abc123", "abc123")); assert.ok(!safeEqual("abc123", "abc124")); assert.ok(!safeEqual("", "")); assert.ok(!safeEqual("abc", "abcd"));
assert.ok(hostAllowed("https://s3.amazonaws.com/faxes/x.pdf?sig=1"));
assert.ok(hostAllowed("https://media.telnyx.com/x.pdf"));
assert.ok(!hostAllowed("http://s3.amazonaws.com/x.pdf"));
assert.ok(!hostAllowed("https://evil.example/x.pdf"));
assert.ok(!hostAllowed("https://amazonaws.com.evil.example/x"));
assert.ok(!hostAllowed("https://telnyx.com@evil.example/x"));
assert.ok(!hostAllowed("https://169.254.169.254/latest"));
assert.ok(!hostAllowed(undefined));

// sealing round-trip, nonce uniqueness, tamper + wrong-key rejection
const key = crypto.getRandomValues(new Uint8Array(32));
const doc = crypto.getRandomValues(new Uint8Array(50_000));
const a = await seal(doc, key), b = await seal(doc, key);
assert.equal(a.length, doc.length + 28);
assert.notDeepEqual(a, b);
assert.deepEqual(await open(a, key), doc);
const bad = a.slice(); bad[100] ^= 1;
await assert.rejects(open(bad, key));
await assert.rejects(open(a, crypto.getRandomValues(new Uint8Array(32))));
await assert.rejects(seal(doc, new Uint8Array(16)));

// Telnyx-style Ed25519 webhook signature
const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("base64");
const body = JSON.stringify({ data: { event_type: "fax.delivered", payload: { fax_id: "x" } } });
const ts = String(Math.floor(Date.now() / 1000));
const sig = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, new TextEncoder().encode(`${ts}|${body}`))).toString("base64");
assert.ok(await verifyTelnyx(body, sig, ts, pub));
assert.ok(!(await verifyTelnyx(body + " ", sig, ts, pub)), "altered body");
assert.ok(!(await verifyTelnyx(body, sig, String(Number(ts) - 900), pub)), "stale timestamp");
assert.ok(!(await verifyTelnyx(body, sig, ts, pub, Date.now() + 600_000)), "replayed later");
assert.ok(!(await verifyTelnyx(body, null, ts, pub)));
assert.ok(!(await verifyTelnyx(body, sig, ts, "not-a-key")));
assert.equal(failureText("user_busy"), "The line was busy.");
assert.equal(failureText("something_new"), "Not delivered (something new).");
console.log("fax-lib: all checks passed");
