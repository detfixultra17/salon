const timeZone = "Europe/Belgrade";
const calendarScope = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy"
].join(" ");
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const freeBusyEndpoint = "https://www.googleapis.com/calendar/v3/freeBusy";

type ServiceAccount = {
  client_email: string;
  private_key: string;
  token_uri?: string;
};

export type BusyPeriod = {
  start: string;
  end: string;
};

let cachedAccessToken: { value: string; expiresAt: number } | null = null;

function base64Url(value: string | Uint8Array) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function serviceAccountConfig() {
  const rawAccount = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_JSON");
  const calendarId = Deno.env.get("GOOGLE_CALENDAR_ID");
  if (!rawAccount || !calendarId) {
    throw new Error("Google Calendar nije podešen.");
  }

  let account: ServiceAccount;
  try {
    account = JSON.parse(rawAccount);
  } catch {
    throw new Error("Google Calendar konfiguracija nije važeća.");
  }

  if (!account.client_email || !account.private_key) {
    throw new Error("Google Calendar konfiguracija nije potpuna.");
  }

  return { account, calendarId };
}

async function getAccessToken(account: ServiceAccount) {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60_000) {
    return cachedAccessToken.value;
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(JSON.stringify({
    iss: account.client_email,
    scope: calendarScope,
    aud: account.token_uri || tokenEndpoint,
    iat: now,
    exp: now + 3600
  }));
  const unsignedToken = `${header}.${claims}`;
  const pem = account.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const privateKeyBytes = Uint8Array.from(atob(pem), (character) => character.charCodeAt(0));
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    privateKeyBytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(unsignedToken))
  );
  const assertion = `${unsignedToken}.${base64Url(signature)}`;
  const response = await fetch(account.token_uri || tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    })
  });
  if (!response.ok) {
    console.error("Google OAuth token request failed.", response.status);
    throw new Error("Google Calendar trenutno nije dostupan.");
  }

  const result = await response.json();
  if (typeof result.access_token !== "string" || typeof result.expires_in !== "number") {
    throw new Error("Google Calendar nije vratio važeći pristupni token.");
  }
  cachedAccessToken = {
    value: result.access_token,
    expiresAt: Date.now() + result.expires_in * 1000
  };
  return cachedAccessToken.value;
}

function localDateTimeToUtc(date: string, time: string) {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  let guess = targetAsUtc;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(guess)).map(({ type, value }) => [type, Number(value)])
    );
    const representedAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
    const adjustment = targetAsUtc - representedAsUtc;
    guess += adjustment;
    if (adjustment === 0) break;
  }

  return new Date(guess);
}

function nextDate(date: string) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

export async function getBusyPeriods(date: string): Promise<BusyPeriod[]> {
  const { account, calendarId } = serviceAccountConfig();
  const accessToken = await getAccessToken(account);
  const response = await fetch(freeBusyEndpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      timeMin: localDateTimeToUtc(date, "00:00").toISOString(),
      timeMax: localDateTimeToUtc(nextDate(date), "00:00").toISOString(),
      timeZone,
      items: [{ id: calendarId }]
    })
  });
  if (!response.ok) {
    console.error("Google Calendar free/busy request failed.", response.status);
    throw new Error("Zauzete termine trenutno nije moguće proveriti.");
  }

  const result = await response.json();
  const calendar = result.calendars?.[calendarId];
  if (!calendar || calendar.errors?.length) {
    console.error("Google Calendar returned no usable calendar data.", calendar?.errors);
    throw new Error("Google Calendar trenutno nije moguće pročitati.");
  }
  return Array.isArray(calendar.busy) ? calendar.busy : [];
}

export async function createBookingEvent(input: {
  id: string;
  date: string;
  time: string;
  durationMinutes: number;
  customerName: string;
  customerPhone: string;
  customerEmail: string;
  serviceName: string;
  note: string;
}) {
  const { account, calendarId } = serviceAccountConfig();
  const accessToken = await getAccessToken(account);
  const start = localDateTimeToUtc(input.date, input.time);
  const end = new Date(start.getTime() + input.durationMinutes * 60_000);
  const response = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        id: input.id,
        summary: `${input.serviceName} — ${input.customerName}`,
        description: [
          `Telefon: ${input.customerPhone}`,
          `Email: ${input.customerEmail}`,
          `Napomena: ${input.note || "—"}`
        ].join("\n"),
        start: { dateTime: start.toISOString(), timeZone },
        end: { dateTime: end.toISOString(), timeZone }
      })
    }
  );
  if (response.status === 409) {
    return;
  }
  if (!response.ok) {
    console.error("Could not create Google Calendar booking event.", response.status);
    throw new Error("Termin nije moguće dodati u Google Calendar.");
  }
}

export async function deleteBookingEvent(eventId: string) {
  const { account, calendarId } = serviceAccountConfig();
  const accessToken = await getAccessToken(account);
  const response = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` }
    }
  );
  if (response.status === 404 || response.status === 410) {
    return;
  }
  if (!response.ok) {
    console.error("Could not delete Google Calendar booking event.", response.status);
    throw new Error("Termin nije moguće ukloniti iz Google Calendar-a.");
  }
}

export function overlapsBusyPeriod(
  date: string,
  time: string,
  durationMinutes: number,
  busyPeriods: BusyPeriod[]
) {
  const start = localDateTimeToUtc(date, time).getTime();
  const end = start + durationMinutes * 60_000;
  return busyPeriods.some((period) => {
    const busyStart = Date.parse(period.start);
    const busyEnd = Date.parse(period.end);
    return Number.isFinite(busyStart) && Number.isFinite(busyEnd) && start < busyEnd && end > busyStart;
  });
}
