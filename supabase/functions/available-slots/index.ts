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
    return jsonResponse({ error: "Kalendar salona još nije podešen." }, 503);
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

  const serviceId = typeof input.service_id === "string" ? input.service_id : "";
  const date = typeof input.date === "string" ? input.date : "";
  if (!/^[a-z0-9-]{1,160}$/.test(serviceId) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return jsonResponse({ error: "Izaberite važeću uslugu i datum." }, 400);
  }
  const parsedDate = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    return jsonResponse({ error: "Izaberite važeći datum." }, 400);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false }
  });
  const { data, error } = await supabase.rpc("get_available_slots", {
    p_service_id: serviceId,
    p_date: date
  });

  if (error) {
    console.error("Could not load available booking slots.", error);
    return jsonResponse({ error: "Slobodne termine trenutno nije moguće učitati." }, 500);
  }

  const { data: service, error: serviceError } = await supabase
    .from("booking_services")
    .select("duration_minutes")
    .eq("id", serviceId)
    .eq("active", true)
    .maybeSingle();
  if (serviceError || !service) {
    console.error("Could not load duration for booking service.", serviceError);
    return jsonResponse({ error: "Izabranu uslugu trenutno nije moguće proveriti." }, 500);
  }

  try {
    const busyPeriods = await getBusyPeriods(date);
    const slots = (data ?? [])
      .map((row: { slot: string }) => row.slot)
      .filter((slot: string) => !overlapsBusyPeriod(date, slot, service.duration_minutes, busyPeriods));
    return jsonResponse({ slots });
  } catch (error) {
    console.error("Could not check Google Calendar availability.", error);
    return jsonResponse({ error: "Google Calendar trenutno nije dostupan." }, 503);
  }
});
