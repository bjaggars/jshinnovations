// Pure helpers for JSH Fax (no Deno or Supabase imports: unit-tested in tests/fax-lib.test.mjs)

const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** US 10/11-digit numbers become +1XXXXXXXXXX; anything starting with + is kept if it is a plausible E.164 number. */
export function e164(raw: string): string | null {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s.startsWith("+")) { const d = "+" + s.replace(/\D/g, ""); return /^\+[1-9]\d{7,14}$/.test(d) ? d : null; }
  const d = s.replace(/\D/g, "");
  if (d.length === 10 && /^[2-9]/.test(d)) return "+1" + d;
  if (d.length === 11 && d[0] === "1" && /^[2-9]/.test(d.slice(1))) return "+" + d;
  return null;
}

export function prettyNumber(n?: string | null): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(n || ""));
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : String(n || "");
}

export const isPdf = (b: Uint8Array) => b.length > 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46; // %PDF

/** Constant-time string compare (tokens). */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0 && a.length > 0;
}

/** Inbound fax downloads are only followed to the carrier's own hosts, over TLS. */
export function hostAllowed(u: unknown): boolean {
  try {
    const url = new URL(String(u));
    if (url.protocol !== "https:" || url.username || url.password) return false;
    const h = url.hostname.toLowerCase();
    return h === "telnyx.com" || h.endsWith(".telnyx.com") || h.endsWith(".amazonaws.com");
  } catch { return false; }
}

// ---------- AES-256-GCM sealing: [12-byte nonce][ciphertext+tag] ----------
const aes = (key: Uint8Array, use: KeyUsage[]) => crypto.subtle.importKey("raw", key, "AES-GCM", false, use);
export async function seal(plain: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
  if (key.length !== 32) throw new Error("bad file key");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aes(key, ["encrypt"]), plain));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return out;
}
export async function open(sealed: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
  if (key.length !== 32 || sealed.length < 28) throw new Error("file can't be opened");
  try { return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(0, 12) }, await aes(key, ["decrypt"]), sealed.slice(12))); }
  catch { throw new Error("file can't be opened (it was altered or the key changed)"); }
}

/** Telnyx signs `${timestamp}|${rawBody}` with Ed25519; reject anything older than 5 minutes. */
export async function verifyTelnyx(raw: string, sig: string | null, ts: string | null, publicKeyB64: string, now = Date.now()): Promise<boolean> {
  try {
    if (!sig || !ts || !/^\d+$/.test(ts)) return false;
    if (Math.abs(now / 1000 - Number(ts)) > 300) return false;
    const key = await crypto.subtle.importKey("raw", b64(publicKeyB64.trim()), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, b64(sig), new TextEncoder().encode(`${ts}|${raw}`));
  } catch { return false; }
}

/** Carrier failure codes in plain words. */
export function failureText(code?: string | null): string {
  const c = String(code || "");
  const map: Record<string, string> = {
    user_busy: "The line was busy.",
    receiver_no_answer: "No answer at that number.",
    receiver_no_response: "No answer at that number.",
    receiver_decline: "The receiving line declined the call.",
    receiver_call_dropped: "The call dropped partway through.",
    receiver_communication_error: "The receiving fax machine had a transmission error.",
    receiver_incompatible_destination: "That number didn't answer as a fax machine.",
    receiver_invalid_number_format: "That fax number isn't valid.",
    receiver_unallocated_number: "That number isn't in service.",
    receiver_recovery_on_timer_expire: "The receiving machine stopped responding.",
    invalid_ecm_response_from_receiver: "The receiving fax machine had a transmission error.",
    fax_initial_communication_timeout: "That number didn't answer as a fax machine.",
    fax_signaling_error: "The two fax machines couldn't connect.",
    destination_invalid: "That fax number isn't valid.",
    destination_unreachable: "That number couldn't be reached.",
    destination_not_in_countries_whitelist: "Your fax line isn't set to call that country.",
    destination_not_in_service_plan: "Your fax line's plan doesn't cover that destination.",
    unverified_destination_not_allowed: "Your carrier account must be verified before faxing this number.",
    unverified_origination_number: "Your fax number isn't verified with the carrier yet.",
    no_outbound_profile: "Carrier setup is incomplete: the fax line has no outbound profile.",
    account_disabled: "The carrier account is disabled.",
    outbound_profile_daily_spend_limit_exceeded: "The carrier's daily spend limit was reached.",
    service_unavailable: "The carrier was temporarily unavailable.",
  };
  return map[c] || (c ? "Not delivered (" + c.replace(/_/g, " ") + ")." : "Not delivered.");
}
