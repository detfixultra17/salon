import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { createBookingEvent, deleteBookingEvent } from "../_shared/google-calendar.ts";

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

async function hashValue(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("sr-RS", {
    timeZone: "Europe/Belgrade",
    dateStyle: "long"
  }).format(new Date(value));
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
      console.error("Email provider rejected a booking status notification.", await response.text());
      return false;
    }
    return true;
  } catch (error) {
    console.error("Could not send booking status notification.", error);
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
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "Servis za termine još nije podešen." }, 503);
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

  const token = typeof input.token === "string" ? input.token : "";
  const actor = input.actor === "salon" || input.actor === "customer" ? input.actor : "";
  const action = typeof input.action === "string" ? input.action : "";
  if (!/^[a-f0-9]{64}$/.test(token) || !actor || !["details", "approve", "decline", "cancel"].includes(action)) {
    return jsonResponse({ error: "Link nije važeći." }, 400);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false }
  });
  const tokenHash = await hashValue(token);
  const { data: detailRows, error: detailError } = await supabase.rpc("get_booking_action_details", {
    p_token_hash: tokenHash,
    p_actor: actor
  });
  if (detailError) {
    console.error("Could not read booking action details.", detailError);
    return jsonResponse({ error: "Zahtev trenutno nije moguće učitati." }, 500);
  }
  const booking = detailRows?.[0];
  if (!booking) {
    return jsonResponse({ error: "Link nije važeći ili je istekao." }, 404);
  }

  if (action === "details") {
    return jsonResponse({
      booking: {
        service_name: booking.service_name,
        requested_date: booking.requested_date,
        requested_time: String(booking.requested_time).slice(0, 5),
        starts_at: booking.starts_at,
        customer_name: booking.customer_name,
        customer_phone: actor === "salon" ? booking.customer_phone : undefined,
        customer_email: actor === "salon" ? booking.customer_email : undefined,
        status: booking.status,
        cancelled_by: booking.cancelled_by,
        calendar_event_pending_delete: booking.status === "cancelled" && Boolean(booking.calendar_event_id),
        slot_freed_notification_pending: booking.status === "cancelled" && !booking.slot_freed_notified_at,
        actor
      }
    });
  }

  if (action !== "cancel" && actor !== "salon") {
    return jsonResponse({ error: "Ova radnja nije dostupna." }, 403);
  }

  let calendarEventId: string | null = booking.calendar_event_id || null;
  if (action === "approve" && booking.status !== "confirmed") {
    calendarEventId = await hashValue(String(booking.booking_id));
    try {
      await createBookingEvent({
        id: calendarEventId,
        date: booking.requested_date,
        time: String(booking.requested_time).slice(0, 5),
        durationMinutes: booking.service_duration_minutes,
        customerName: booking.customer_name,
        customerPhone: booking.customer_phone,
        customerEmail: booking.customer_email,
        serviceName: booking.service_name,
        note: ""
      });
    } catch (error) {
      console.error("Could not create approved booking in Google Calendar.", error);
      return jsonResponse({ error: "Termin nije potvrđen jer nije moguće dodati ga u Google Calendar." }, 503);
    }
  }

  const { data: actionRows, error: actionError } = await supabase.rpc("apply_booking_email_action", {
    p_token_hash: tokenHash,
    p_actor: actor,
    p_action: action,
    p_calendar_event_id: action === "approve" ? calendarEventId : null
  });
  if (actionError) {
    console.error("Could not apply booking email action.", actionError);
    if (action === "approve" && calendarEventId && booking.status !== "confirmed") {
      try {
        await deleteBookingEvent(calendarEventId);
      } catch (cleanupError) {
        console.error("Could not remove unconfirmed calendar event.", cleanupError);
      }
    }
    return jsonResponse({ error: actionError.message || "Radnju nije moguće izvršiti." }, 409);
  }

  const result = actionRows?.[0];
  if (!result) {
    return jsonResponse({ error: "Radnju nije moguće potvrditi." }, 500);
  }

  const resendApiKey = Deno.env.get("RESEND_API_KEY");
  const resendFrom = Deno.env.get("RESEND_FROM");
  const salonEmail = Deno.env.get("SALON_NOTIFICATION_EMAIL");
  const date = formatDate(result.requested_date);
  const time = String(result.requested_time).slice(0, 5);
  let calendarDeleted = true;
  let notificationSent: boolean | null = null;

  if (action === "cancel" && result.calendar_event_id) {
    try {
      await deleteBookingEvent(result.calendar_event_id);
      const { error: clearEventError } = await supabase
        .from("booking_requests")
        .update({ calendar_event_id: null })
        .eq("id", result.booking_id)
        .eq("calendar_event_id", result.calendar_event_id);
      if (clearEventError) {
        console.error("Could not clear the deleted Google Calendar event ID.", clearEventError);
      }
    } catch (error) {
      calendarDeleted = false;
      console.error("Booking was cancelled but its Google Calendar event could not be deleted.", error);
    }
  }

  if (action === "cancel" && calendarDeleted && salonEmail && resendApiKey && resendFrom) {
    const { data: claimedRows, error: claimError } = await supabase
      .from("booking_requests")
      .update({ slot_freed_notified_at: new Date().toISOString() })
      .eq("id", result.booking_id)
      .is("slot_freed_notified_at", null)
      .select("id")
      .limit(1);
    if (claimError) {
      console.error("Could not claim the free-slot notification.", claimError);
    } else if (!claimedRows?.length) {
      notificationSent = true;
    } else {
      const customerCancelled = result.cancelled_by === "customer";
      const recipient = customerCancelled ? salonEmail : result.customer_email;
      const subject = customerCancelled
        ? `Termin je ponovo slobodan — ${date} u ${time}`
        : "Salon je otkazao vaš termin — Guapa Beauty Concept";
      const message = customerCancelled
        ? [
            "Termin je otkazan i ponovo slobodan.",
            "",
            `Usluga: ${result.service_name}`,
            `Datum i vreme: ${date} u ${time}`,
            `Klijent: ${result.customer_name}`,
            `Telefon: ${result.customer_phone}`,
            `Email: ${result.customer_email}`
          ].join("\n")
        : [
            "Salon Guapa Beauty Concept je otkazao vaš termin.",
            "",
            `Usluga: ${result.service_name}`,
            `Datum i vreme: ${date} u ${time}`,
            "",
            "Za novi termin posetite naš sajt ili pozovite salon."
          ].join("\n");
      notificationSent = await sendEmail(
        resendApiKey,
        resendFrom,
        recipient,
        customerCancelled ? result.customer_email : salonEmail,
        subject,
        message
      );
      if (!notificationSent) {
        const { error: resetNotificationError } = await supabase
          .from("booking_requests")
          .update({ slot_freed_notified_at: null })
          .eq("id", result.booking_id);
        if (resetNotificationError) {
          console.error("Could not reset the free-slot notification marker.", resetNotificationError);
        }
      }
    }
  }

  if (result.changed && (action === "approve" || action === "decline") && resendApiKey && resendFrom) {
    const approved = action === "approve";
    notificationSent = await sendEmail(
      resendApiKey,
      resendFrom,
      result.customer_email,
      salonEmail || resendFrom,
      approved ? "Termin je potvrđen — Guapa Beauty Concept" : "Zahtev za termin — Guapa Beauty Concept",
      [
        approved
          ? "Salon Guapa Beauty Concept je potvrdio vaš termin."
          : "Salon Guapa Beauty Concept, nažalost, ne može da prihvati vaš zahtev.",
        "",
        `Usluga: ${result.service_name}`,
        `Datum i vreme: ${date} u ${time}`,
        "",
        approved ? "Radujemo se vašoj poseti!" : "Izaberite drugi termin ili pozovite salon."
      ].join("\n")
    );
  }

  if (action === "cancel" && !calendarDeleted) {
    return jsonResponse({
      ok: false,
      status: result.status,
      error: "Otkazivanje je zabeleženo, ali događaj nije uklonjen iz kalendara. Kontaktirajte salon da proveri kalendar."
    }, 503);
  }

  return jsonResponse({
    ok: true,
    status: result.status,
    cancelled_by: result.cancelled_by,
    changed: result.changed,
    notification_sent: notificationSent
  });
});
