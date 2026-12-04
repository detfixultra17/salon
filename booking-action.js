const actionStatus = document.querySelector("#booking-action-status");
const actionDetails = document.querySelector("#booking-action-details");
const actionButtons = document.querySelector("#booking-action-buttons");
const params = new URLSearchParams(location.search);
const token = params.get("token") || "";
const actor = params.get("actor") || "";
const config = window.GUAPA_BOOKING_CONFIG;
const bookingApi = `${config.supabaseUrl.replace(/\/$/, "")}/functions/v1/booking-actions`;

const formatDate = (date, time) => {
  const [year, month, day] = date.split("-").map(Number);
  return new Intl.DateTimeFormat("sr-RS", {
    timeZone: "Europe/Belgrade",
    dateStyle: "long"
  }).format(new Date(Date.UTC(year, month - 1, day, 12))) + ` u ${time}`;
};

async function callBookingAction(action) {
  const response = await fetch(bookingApi, {
    method: "POST",
    headers: {
      apikey: config.supabaseAnonKey,
      Authorization: `Bearer ${config.supabaseAnonKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ token, actor, action })
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.error || "Radnju nije moguće izvršiti.");
  }
  return result;
}

function addButton(label, action, className = "") {
  const button = document.createElement("button");
  button.className = `booking-action-button ${className}`.trim();
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", async () => {
    actionButtons.replaceChildren();
    actionStatus.textContent = "Obrađujemo zahtev…";
    try {
      const result = await callBookingAction(action);
      actionStatus.textContent = result.notification_sent !== true
        ? "Status termina je promenjen, ali email obaveštenje nije poslato. Proverite podešavanja emaila."
        : result.status === "confirmed"
          ? "Termin je potvrđen i dodat u kalendar."
          : result.status === "declined"
            ? "Zahtev je odbijen. Klijent je obavešten."
            : result.cancelled_by === "customer"
              ? "Termin je otkazan i ponovo je slobodan. Salon je obavešten."
              : "Termin je otkazan i ponovo je slobodan. Klijent je obavešten.";
    } catch (error) {
      actionStatus.textContent = error.message || "Došlo je do greške. Pokušajte ponovo.";
      button.disabled = false;
      actionButtons.append(button);
    }
  });
  actionButtons.append(button);
}

async function loadBooking() {
  if (!config?.supabaseUrl || !config?.supabaseAnonKey || !/^[a-f0-9]{64}$/.test(token) || !["salon", "customer"].includes(actor)) {
    throw new Error("Link nije važeći. Otvorite najnoviji email sa linkom za termin.");
  }

  const { booking } = await callBookingAction("details");
  actionDetails.hidden = false;
  const details = [
    ["Usluga", booking.service_name],
    ["Datum i vreme", formatDate(booking.requested_date, booking.requested_time)],
    ["Status", booking.status === "confirmed" ? "Potvrđen" : booking.status === "pending" ? "Čeka potvrdu salona" : booking.status === "declined" ? "Odbijen" : "Otkazan"]
  ];
  if (actor === "salon") {
    details.splice(1, 0, ["Klijent", booking.customer_name]);
    details.push(["Telefon", booking.customer_phone], ["Email", booking.customer_email]);
  }
  for (const [label, value] of details) {
    const term = document.createElement("dt");
    const description = document.createElement("dd");
    term.textContent = label;
    description.textContent = value;
    actionDetails.append(term, description);
  }

  if (actor === "salon" && booking.status === "pending") {
    actionStatus.textContent = "Proverite termin, pa izaberite da li ćete ga potvrditi ili odbiti.";
    addButton("Potvrdi termin", "approve");
    addButton("Odbij zahtev", "decline", "is-secondary");
  } else if (actor === "salon" && booking.status === "confirmed" && Date.parse(booking.starts_at) > Date.now()) {
    actionStatus.textContent = "Ovaj termin je potvrđen. Možete ga otkazati ako je potrebno.";
    addButton("Otkaži termin", "cancel", "is-secondary");
  } else if (booking.status === "cancelled" && (booking.calendar_event_pending_delete || booking.slot_freed_notification_pending)) {
    actionStatus.textContent = booking.calendar_event_pending_delete
      ? "Otkazivanje je zabeleženo, ali događaj još nije uklonjen iz kalendara. Pokušajte ponovo."
      : "Termin je otkazan, ali email obaveštenje nije poslato. Pokušajte ponovo.";
    addButton(
      booking.calendar_event_pending_delete ? "Ponovi uklanjanje iz kalendara" : "Ponovi slanje obaveštenja",
      "cancel",
      "is-secondary"
    );
  } else if (actor === "customer" && ["pending", "confirmed"].includes(booking.status)) {
    const canCancel = Date.parse(booking.starts_at) - Date.now() > 3 * 60 * 60 * 1000;
    const appointmentStatus = booking.status === "confirmed" ? "Termin je potvrđen." : "Termin čeka potvrdu salona.";
    actionStatus.textContent = canCancel
      ? `${appointmentStatus} Otkazivanje je moguće najkasnije 3 sata pre početka.`
      : `${appointmentStatus} Termin više nije moguće otkazati preko ovog linka. Molimo pozovite salon.`;
    if (canCancel) {
      addButton("Otkaži moj termin", "cancel", "is-secondary");
    }
  } else if (booking.status === "cancelled") {
    actionStatus.textContent = "Ovaj termin je već otkazan.";
  } else if (booking.status === "declined") {
    actionStatus.textContent = "Zahtev je odbijen.";
  } else {
    actionStatus.textContent = "Ovaj termin više ne može da se menja.";
  }
}

loadBooking().catch((error) => {
  actionStatus.textContent = error.message || "Termin trenutno nije moguće učitati.";
});
