import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getBusyPeriods, overlapsBusyPeriod } from "../_shared/google-calendar.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sendEmail(
  apiKey: string,
  from: string,
  to: string,
  replyTo: string,
  subject: string,
  text: string
) {
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ from, to: [to], reply_to: replyTo, subject, text })
    });
    if (!response.ok) {
      console.error("Email provider rejected a booking notification.", await response.text());
      return false;
    }
    return true;
  } catch (error) {
    console.error("Could not send booking notification.", error);
    return false;
  }
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const salonEmail = Deno.env.get("SALON_NOTIFICATION_EMAIL");
  const resendApiKey = Deno.env.get("RESEND_API_KEY");
  const resendFrom = Deno.env.get("RESEND_FROM");
  const siteUrl = Deno.env.get("SITE_URL");
  if (!supabaseUrl || !serviceRoleKey || !salonEmail || !resendApiKey || !resendFrom || !siteUrl) {
    return jsonResponse({ error: "Slanje zahteva još nije podešeno." }, 503);
  }

  let input: Record<string, unknown>;
  try {
    input = await request.json();
  } catch {
    return jsonResponse({ error: "Neispravan zahtev." }, 400);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return jsonResponse({ error: "Neispravan zahtev." }, 400);
  }
  if (typeof input._gotcha === "string" && input._gotcha.length > 0) {
    return jsonResponse({ ok: true }, 200);
  }

  const serviceId = typeof input.service_id === "string" ? input.service_id : "";
  const date = typeof input.date === "string" ? input.date : "";
  const time = typeof input.time === "string" ? input.time : "";
  const name = typeof input.customer_name === "string" ? input.customer_name.trim() : "";
  const phone = typeof input.customer_phone === "string" ? input.customer_phone.trim() : "";
  const email = typeof input.customer_email === "string" ? input.customer_email.trim().toLowerCase() : "";
  const note = typeof input.note === "string" ? input.note.trim() : "";

  if (
    !/^[a-z0-9-]{1,160}$/.test(serviceId) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
    name.length < 2 ||
    name.length > 100 ||
    phone.length < 6 ||
    phone.length > 30 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    email.length > 254 ||
    note.length > 500 ||
    input.consent !== true
  ) {
    return jsonResponse({ error: "Proverite unete podatke i pokušajte ponovo." }, 400);
  }

  const parsedDate = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    return jsonResponse({ error: "Izaberite važeći datum." }, 400);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false }
  });
  const { data: service, error: serviceError } = await supabase
    .from("booking_services")
    .select("duration_minutes")
    .eq("id", serviceId)
    .eq("active", true)
    .maybeSingle();
  if (serviceError || !service) {
    console.error("Could not load duration for requested booking service.", serviceError);
    return jsonResponse({ error: "Izabranu uslugu trenutno nije moguće proveriti." }, 500);
  }

  try {
    const busyPeriods = await getBusyPeriods(date);
    if (overlapsBusyPeriod(date, time, service.duration_minutes, busyPeriods)) {
      return jsonResponse({ error: "Ovaj termin je zauzet u kalendaru salona. Izaberite drugi slobodan sat." }, 409);
    }
  } catch (error) {
    console.error("Could not verify requested time against Google Calendar.", error);
    return jsonResponse({ error: "Google Calendar trenutno nije dostupan." }, 503);
  }

  const salonToken = randomToken();
  const customerToken = randomToken();
  const [salonTokenHash, customerTokenHash] = await Promise.all([
    hashToken(salonToken),
    hashToken(customerToken)
  ]);
  const { data, error } = await supabase.rpc("create_booking_request_with_tokens", {
    p_service_id: serviceId,
    p_date: date,
    p_time: time,
    p_customer_name: name,
    p_customer_phone: phone,
    p_customer_email: email,
    p_note: note,
    p_salon_action_token_hash: salonTokenHash,
    p_customer_cancel_token_hash: customerTokenHash
  });

  if (error) {
    if (error.code === "P0001") {
      return jsonResponse({ error: error.message }, 409);
    }
    console.error("Could not save booking request.", error);
    return jsonResponse({ error: error.message || "Zahtev nije moguće sačuvati." }, 400);
  }

  const booking = data?.[0];
  if (!booking?.booking_id) {
    console.error("Booking request was not returned after successful insert.", data);
    return jsonResponse({ error: "Zahtev nije moguće potvrditi." }, 500);
  }

  const actionUrl = new URL("/booking-action.html", siteUrl);
  const salonUrl = new URL(actionUrl);
  salonUrl.searchParams.set("token", salonToken);
  salonUrl.searchParams.set("actor", "salon");
  const customerUrl = new URL(actionUrl);
  customerUrl.searchParams.set("token", customerToken);
  customerUrl.searchParams.set("actor", "customer");
  const salonMessage = [
    "NOVI ZAHTEV ZA TERMIN — čeka potvrdu salona",
    "",
    `Usluga: ${booking.service_name}`,
    `Trajanje: ${booking.duration_minutes} min`,
    `Cena: ${new Intl.NumberFormat("sr-RS").format(booking.price_rsd)} RSD`,
    `Željeni termin: ${date} u ${time}`,
    "",
    `Ime: ${name}`,
    `Telefon: ${phone}`,
    `Email: ${email}`,
    `Napomena: ${note || "—"}`,
    "",
    "Termin je privremeno blokiran.",
    `Otvori bezbednu stranicu za potvrdu, odbijanje ili otkazivanje: ${salonUrl}`
  ].join("\n");
  const customerMessage = [
    "Primili smo vaš zahtev za termin u salonu Guapa Beauty Concept.",
    "",
    `Usluga: ${booking.service_name}`,
    `Trajanje: ${booking.duration_minutes} min`,
    `Datum i vreme: ${date} u ${time}`,
    "",
    "Termin je privremeno zabeležen i čeka potvrdu salona.",
    `Ako želite da otkažete, otvorite ovaj bezbedni link: ${customerUrl}`,
    "Otkazivanje je moguće najkasnije 3 sata pre početka termina.",
    "",
    "Guapa Beauty Concept"
  ].join("\n");
  const [salonEmailSent, customerEmailSent] = await Promise.all([
    sendEmail(
      resendApiKey,
      resendFrom,
      salonEmail,
      email,
      `Zahtev za termin: ${name} — ${date}`,
      salonMessage
    ),
    sendEmail(
      resendApiKey,
      resendFrom,
      email,
      salonEmail,
      "Primili smo vaš zahtev za termin — Guapa Beauty Concept",
      customerMessage
    )
  ]);

  return jsonResponse({
    ok: true,
    email_sent: salonEmailSent,
    customer_email_sent: customerEmailSent,
    booking_id: booking.booking_id
  }, 201);
});
