import { autoInstrument as __appmap_instrument__ } from "../appmap/appmap.ts";
// Waitlist submission endpoint with layered anti-spam:
//   1. Honeypot field must be empty
//   2. Email format validation
//   3. Per-IP rate limit (10 requests / 10 minutes)
//   4. Optional Cloudflare Turnstile token verification (server-side)
//   5. Insert into waitlist_signups; duplicate email → friendly success
//
// The function is public (no auth). It uses the service_role key to write
// to waitlist_signups and waitlist_rate_limits. If TURNSTILE_SECRET_KEY
// is not configured, Turnstile verification is skipped gracefully; the
// other three layers still enforce.

import { createClient } from "npm:@supabase/supabase-js@2";
import { withAppMap } from "../appmap/appmap.ts";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
};
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RATE_WINDOW_MINUTES = 10;
const RATE_MAX_REQUESTS = 10;
const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json"
    }
  });
}
json = __appmap_instrument__(json, {
  definedClass: "index",
  methodId: "json",
  path: "supabase/functions/waitlist-submit/index.ts",
  lineno: 32
}, ["status", "body"]);
function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("cf-connecting-ip") || "unknown";
}
getClientIp = __appmap_instrument__(getClientIp, {
  definedClass: "index",
  methodId: "getClientIp",
  path: "supabase/functions/waitlist-submit/index.ts",
  lineno: 39
}, ["req"]);
async function verifyTurnstile(token: string, ip: string): Promise<boolean> {
  const secret = Deno.env.get("TURNSTILE_SECRET_KEY");
  if (!secret) {
    // Key not configured — skip gracefully. Honeypot + rate limit + email
    // regex still protect the endpoint.
    console.info("[waitlist] TURNSTILE_SECRET_KEY not set; skipping verify");
    return true;
  }
  if (!token) return false;
  try {
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    form.append("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form
    });
    const data = await res.json();
    if (!data.success) {
      console.warn("[waitlist] turnstile rejected", data["error-codes"]);
    }
    return data.success === true;
  } catch (err) {
    console.error("[waitlist] turnstile verify failed", err);
    return false;
  }
}
verifyTurnstile = __appmap_instrument__(verifyTurnstile, {
  definedClass: "index",
  methodId: "verifyTurnstile",
  path: "supabase/functions/waitlist-submit/index.ts",
  lineno: 45
}, ["token", "ip"]);
async function checkRateLimit(ip: string): Promise<boolean> {
  const now = new Date();
  const windowStartCutoff = new Date(now.getTime() - RATE_WINDOW_MINUTES * 60 * 1000);
  const {
    data: existing
  } = await supabase.from("waitlist_rate_limits").select("count, window_start").eq("ip", ip).maybeSingle();
  if (!existing || new Date(existing.window_start) < windowStartCutoff) {
    // New window
    await supabase.from("waitlist_rate_limits").upsert({
      ip,
      count: 1,
      window_start: now.toISOString(),
      updated_at: now.toISOString()
    });
    return true;
  }
  if (existing.count >= RATE_MAX_REQUESTS) return false;
  await supabase.from("waitlist_rate_limits").update({
    count: existing.count + 1,
    updated_at: now.toISOString()
  }).eq("ip", ip);
  return true;
}
checkRateLimit = __appmap_instrument__(checkRateLimit, {
  definedClass: "index",
  methodId: "checkRateLimit",
  path: "supabase/functions/waitlist-submit/index.ts",
  lineno: 74
}, ["ip"]);
async function handleWaitlistRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders
    });
  }

  // Public config endpoint — returns the Turnstile site key (safe to expose)
  // so the client can render the widget without hardcoding it.
  if (req.method === "GET") {
    return json(200, {
      turnstile_site_key: Deno.env.get("TURNSTILE_SITE_KEY") ?? null
    });
  }
  if (req.method !== "POST") {
    return json(405, {
      error: "Method not allowed"
    });
  }
  const ip = getClientIp(req);
  let body: {
    first_name?: string;
    email?: string;
    // Honeypot — real users never fill this. Bots do.
    website?: string;
    turnstile_token?: string;
  };
  try {
    body = await req.json();
  } catch {
    return json(400, {
      error: "Invalid JSON"
    });
  }

  // Layer 1: honeypot
  if (body.website && body.website.trim().length > 0) {
    console.info("[waitlist] honeypot tripped", {
      ip
    });
    // Return the same friendly success shape so bots learn nothing.
    return json(200, {
      ok: true
    });
  }
  const firstName = (body.first_name ?? "").trim();
  const email = (body.email ?? "").trim().toLowerCase();
  if (!firstName || firstName.length > 100) {
    return json(400, {
      error: "Please enter your first name"
    });
  }

  // Layer 2: email format
  if (!email || email.length > 255 || !EMAIL_RE.test(email)) {
    return json(400, {
      error: "Please enter a valid email address"
    });
  }

  // Layer 3: per-IP rate limit
  const allowed = await checkRateLimit(ip);
  if (!allowed) {
    console.warn("[waitlist] rate limit exceeded", {
      ip
    });
    return json(429, {
      error: "Too many attempts. Please try again in a few minutes."
    });
  }

  // Layer 4: Turnstile
  const humanOk = await verifyTurnstile(body.turnstile_token ?? "", ip);
  if (!humanOk) {
    return json(400, {
      error: "Human verification failed. Please try again."
    });
  }

  // Layer 5: insert
  const {
    error: insertError
  } = await supabase.from("waitlist_signups").insert({
    first_name: firstName,
    email
  });

  // Duplicate email → same friendly response.
  if (insertError && insertError.code !== "23505") {
    console.error("[waitlist] insert failed", insertError);
    return json(500, {
      error: "Something went wrong. Please try again."
    });
  }
  return json(200, {
    ok: true
  });
}
handleWaitlistRequest = __appmap_instrument__(handleWaitlistRequest, {
  definedClass: "index",
  methodId: "handleWaitlistRequest",
  path: "supabase/functions/waitlist-submit/index.ts",
  lineno: 106
}, ["req"]);
Deno.serve(withAppMap(handleWaitlistRequest, {
  app: "waitlist-submit"
}));
