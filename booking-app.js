const bookingForm = document.querySelector("#booking-form");
const bookingService = document.querySelector("#booking-service");
const bookingMeta = document.querySelector("#booking-service-meta");
const bookingStatus = document.querySelector("#booking-status");
const bookingDate = document.querySelector("#booking-date");
const bookingTime = document.querySelector("#booking-time");
const bookingTimeOptions = document.querySelector("#booking-time-options");
const bookingSubmit = document.querySelector("#booking-submit");
const catalogList = document.querySelector("#catalog-list");
const catalogById = new Map();
const bookingConfig = window.GUAPA_BOOKING_CONFIG;
const bookingSteps = [...document.querySelectorAll(".booking-step")];
const bookingIndicators = [...document.querySelectorAll("[data-step-indicator]")];
const bookingDateFormatter = new Intl.DateTimeFormat("en", {
  timeZone: "Europe/Belgrade",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});
let availabilityRequestId = 0;
let catalogGroups = [];

function bookingText(key) {
  return window.GUAPA_I18N?.t(key) || key;
}

function displayServiceName(service) {
  return window.GUAPA_I18N?.serviceName(service) || service.name;
}

function isBookingBackendConfigured() {
  return Boolean(
    bookingConfig?.bookingEnabled &&
    bookingConfig.supabaseUrl &&
    bookingConfig.supabaseAnonKey
  );
}

function bookingApiUrl(functionName) {
  return `${bookingConfig.supabaseUrl.replace(/\/$/, "")}/functions/v1/${functionName}`;
}

function bookingApiHeaders() {
  return {
    apikey: bookingConfig.supabaseAnonKey,
    Authorization: `Bearer ${bookingConfig.supabaseAnonKey}`,
    "Content-Type": "application/json"
  };
}

function getBelgradeDate() {
  const dateParts = bookingDateFormatter.formatToParts(new Date());
  const dateValues = Object.fromEntries(dateParts.map(({ type, value }) => [type, value]));
  return `${dateValues.year}-${dateValues.month}-${dateValues.day}`;
}

if (bookingForm) {
  bookingDate.min = getBelgradeDate();
  bookingDate.max = (() => {
    const maxDate = new Date(`${bookingDate.min}T12:00:00Z`);
    maxDate.setUTCDate(maxDate.getUTCDate() + 21);
    return maxDate.toISOString().slice(0, 10);
  })();
}

function showBookingStep(stepNumber) {
  for (const step of bookingSteps) {
    const isActive = Number(step.dataset.step) === stepNumber;
    step.hidden = !isActive;
    step.classList.toggle("is-active", isActive);
    for (const control of step.querySelectorAll("input, select, textarea")) {
      control.required = isActive && control.dataset.optional !== "true";
    }
  }
  for (const indicator of bookingIndicators) {
    const isCurrent = Number(indicator.dataset.stepIndicator) === stepNumber;
    indicator.classList.toggle("is-current", isCurrent);
    if (isCurrent) {
      indicator.setAttribute("aria-current", "step");
    } else {
      indicator.removeAttribute("aria-current");
    }
  }
  bookingStatus.textContent = "";
}

async function updateTimeOptions() {
  const requestId = ++availabilityRequestId;
  const selectedTime = bookingTime.value;
  bookingTimeOptions.replaceChildren();
  bookingTime.value = "";
  const selectedDate = bookingDate.value;
  const service = catalogById.get(bookingService.value);
  if (!selectedDate || !service) {
    return;
  }

  if (!isBookingBackendConfigured()) {
    bookingTimeOptions.textContent = bookingText("bookingUnavailable");
    return;
  }

  bookingTimeOptions.textContent = bookingText("checkingAvailability");
  try {
    const response = await fetch(bookingApiUrl("available-slots"), {
      method: "POST",
      headers: bookingApiHeaders(),
      body: JSON.stringify({ service_id: service.id, date: selectedDate })
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.error || bookingText("availabilityError"));
    }
    if (requestId !== availabilityRequestId) {
      return;
    }

    bookingTimeOptions.replaceChildren();
    for (const slot of result.slots) {
      const time = String(slot).slice(0, 5);
      const button = document.createElement("button");
      button.className = "booking-time-button";
      button.type = "button";
      button.textContent = time;
      button.setAttribute("aria-pressed", String(time === selectedTime));
      button.addEventListener("click", () => {
        bookingTime.value = time;
        for (const option of bookingTimeOptions.querySelectorAll(".booking-time-button")) {
          option.setAttribute("aria-pressed", String(option === button));
        }
      });
      bookingTimeOptions.append(button);
      if (time === selectedTime) {
        bookingTime.value = time;
      }
    }

    if (!bookingTimeOptions.childElementCount) {
      bookingTimeOptions.textContent = bookingText("noAvailableTimes");
    } else if (selectedTime && !bookingTime.value) {
      bookingStatus.textContent = bookingText("timeJustTaken");
    }
  } catch (error) {
    if (requestId === availabilityRequestId) {
      bookingTimeOptions.textContent = error.message || bookingText("availabilityError");
    }
  }
}

function formatPrice(price) {
  return window.GUAPA_I18N?.formatPrice(price)
    || (price === 0 ? "Besplatno" : `${new Intl.NumberFormat("sr-RS").format(price)} RSD`);
}

function addServiceOption(group, service) {
  const option = document.createElement("option");
  option.value = service.id;
  option.textContent = `${displayServiceName(service)} — ${formatPrice(service.price_rsd)} · ${service.duration_minutes} ${bookingText("minutes")}`;
  group.append(option);
  catalogById.set(service.id, service);
}

function addCatalogGroup(group) {
  const details = document.createElement("details");
  details.className = "catalog-category";

  const summary = document.createElement("summary");
  summary.className = "catalog-category-title";
  summary.textContent = window.GUAPA_I18N?.category(group) || group.name;

  const list = document.createElement("ul");
  list.className = "catalog-services";

  for (const service of group.services) {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.className = "catalog-service-name";
    name.dataset.serviceName = service.id;
    name.textContent = displayServiceName(service);

    const duration = document.createElement("span");
    duration.className = "catalog-service-duration";
    duration.textContent = `${service.duration_minutes} min`;

    const price = document.createElement("span");
    price.className = "catalog-service-price";
    if (service.old_price_rsd) {
      const oldPrice = document.createElement("del");
      oldPrice.textContent = formatPrice(service.old_price_rsd);
      price.append(oldPrice, document.createTextNode(" "));
    }
    price.append(document.createTextNode(formatPrice(service.price_rsd)));

    item.append(name, duration, price);
    list.append(item);
  }

  details.append(summary, list);
  catalogList.append(details);
}

async function loadCatalog() {
  const response = await fetch("services.json");
  if (!response.ok) {
    throw new Error("Cenovnik trenutno nije dostupan.");
  }

  const catalog = await response.json();
  catalogGroups = catalog.groups;
  if (bookingService) {
    bookingService.replaceChildren(new Option(bookingText("selectService"), ""));
  }
  catalogList.replaceChildren();
  for (const group of catalog.groups) {
    for (const service of group.services) {
      catalogById.set(service.id, service);
    }
    if (bookingService) {
      const optionGroup = document.createElement("optgroup");
      optionGroup.label = window.GUAPA_I18N?.category(group) || group.name;
      for (const service of group.services) {
        addServiceOption(optionGroup, service);
      }
      bookingService.append(optionGroup);
    }
    addCatalogGroup(group);
  }
  if (bookingService) {
    const savedServiceId = sessionStorage.getItem("guapa-selected-service");
    if (savedServiceId && catalogById.has(savedServiceId)) {
      bookingService.value = savedServiceId;
      sessionStorage.removeItem("guapa-selected-service");
      bookingService.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
}

if (bookingForm) {
bookingService.addEventListener("change", () => {
  const service = catalogById.get(bookingService.value);
  bookingMeta.textContent = service
    ? `${formatPrice(service.price_rsd)} · ${service.duration_minutes} minuta`
    : "";
  updateTimeOptions();
});

bookingDate.addEventListener("change", updateTimeOptions);

bookingForm.addEventListener("click", (event) => {
  const nextButton = event.target.closest("[data-next]");
  const backButton = event.target.closest("[data-back]");
  if (backButton) {
    showBookingStep(Number(backButton.dataset.back));
    return;
  }
  if (!nextButton) {
    return;
  }

  const currentStep = Number(nextButton.closest(".booking-step").dataset.step);
  if (currentStep === 1 && !catalogById.has(bookingService.value)) {
    bookingService.reportValidity();
    return;
  }
  if (currentStep === 2) {
    if (!bookingDate.value || bookingDate.value < bookingDate.min || bookingDate.value > bookingDate.max) {
      bookingDate.reportValidity();
      return;
    }
    if (!bookingTime.value) {
      bookingStatus.textContent = bookingText("chooseTime");
      bookingTimeOptions.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
  }
  showBookingStep(Number(nextButton.dataset.next));
});

bookingForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  bookingStatus.textContent = "";

  if (!bookingForm.reportValidity()) {
    return;
  }

  const formData = new FormData(bookingForm);
  if (formData.get("_gotcha")) {
    return;
  }

  const service = catalogById.get(String(formData.get("service")));
  if (!service) {
    bookingStatus.textContent = bookingText("chooseServiceFromCatalog");
    return;
  }

  const request = {
    Usluga: service.name,
    Cena: formatPrice(service.price_rsd),
    Trajanje: `${service.duration_minutes} min`,
    Datum: formData.get("date"),
    Vreme: formData.get("time"),
    Ime: String(formData.get("name")).trim(),
    Telefon: String(formData.get("phone")).trim(),
    Email: String(formData.get("email")).trim(),
    Napomena: String(formData.get("note")).trim() || "—",
    _replyto: String(formData.get("email")).trim(),
    _subject: "Zahtev za termin — Guapa Beauty Concept",
    _gotcha: ""
  };

  if (!request.Datum || !request.Vreme) {
    bookingStatus.textContent = bookingText("chooseDateAndTime");
    showBookingStep(2);
    return;
  }

  if (!isBookingBackendConfigured()) {
    bookingStatus.textContent = bookingText("calendarNotConnected");
    return;
  }

  bookingSubmit.disabled = true;
  bookingSubmit.textContent = bookingText("sending");

  try {
    const response = await fetch(
      bookingApiUrl("create-booking"),
      {
        method: "POST",
        headers: bookingApiHeaders(),
        body: JSON.stringify({
          service_id: service.id,
          date: request.Datum,
          time: request.Vreme,
          customer_name: request.Ime,
          customer_phone: request.Telefon,
          customer_email: request.Email,
          note: request.Napomena === "—" ? "" : request.Napomena,
          consent: formData.get("consent") === "on",
          _gotcha: String(formData.get("_gotcha") || "")
        })
      }
    );
    const result = await response.json();

    if (!response.ok) {
      if (response.status === 409) {
        await updateTimeOptions();
      }
      throw new Error(result.error || bookingText("requestFailed"));
    }

    bookingForm.reset();
    bookingDate.min = getBelgradeDate();
    bookingMeta.textContent = "";
    updateTimeOptions();
    showBookingStep(1);
    bookingStatus.textContent = result.email_sent
      ? bookingText("requestSavedEmailSent")
      : bookingText("requestSavedEmailFailed");
  } catch (error) {
    bookingStatus.textContent = error.message || bookingText("requestError");
  } finally {
    bookingSubmit.disabled = false;
    bookingSubmit.textContent = bookingText("sendRequest");
  }
});

  showBookingStep(1);
  bookingSubmit.disabled = !isBookingBackendConfigured();
  if (!isBookingBackendConfigured()) {
    bookingStatus.textContent = bookingText("calendarNotConnected");
  }
}

loadCatalog().catch((error) => {
  if (bookingService) {
    bookingService.replaceChildren(new Option(bookingText("catalogUnavailable"), ""));
  }
  if (bookingSubmit) bookingSubmit.disabled = true;
  catalogList.textContent = error.message;
  if (bookingStatus) bookingStatus.textContent = bookingText("callSalon");
});

window.addEventListener("guapa:select-service", (event) => {
  if (!bookingService) return;
  const serviceId = event.detail;
  if (!catalogById.has(serviceId)) return;
  sessionStorage.removeItem("guapa-selected-service");
  bookingService.value = serviceId;
  bookingService.dispatchEvent(new Event("change", { bubbles: true }));
});

window.addEventListener("guapa:language-change", () => {
  if (bookingStatus) bookingStatus.textContent = "";
  for (const [serviceId, service] of catalogById) {
    const option = bookingService?.querySelector(`option[value="${CSS.escape(serviceId)}"]`);
    const name = catalogList.querySelector(`[data-service-name="${CSS.escape(serviceId)}"]`);
    if (option) {
      option.textContent = `${displayServiceName(service)} — ${formatPrice(service.price_rsd)} · ${service.duration_minutes} ${bookingText("minutes")}`;
    }
    if (name) name.textContent = displayServiceName(service);
  }
  for (const [index, group] of catalogGroups.entries()) {
    const categoryName = window.GUAPA_I18N.category(group);
    const optionGroup = bookingService?.querySelectorAll("optgroup")[index];
    const summary = catalogList.querySelectorAll(".catalog-category-title")[index];
    if (optionGroup) optionGroup.label = categoryName;
    if (summary) summary.textContent = categoryName;
  }
  const service = bookingService ? catalogById.get(bookingService.value) : null;
  if (service) {
    bookingMeta.textContent = `${formatPrice(service.price_rsd)} · ${service.duration_minutes} ${bookingText("minutes")}`;
  }
  if (bookingForm && !bookingSteps[1].hidden && bookingDate.value && service) {
    updateTimeOptions();
  }
});

window.setInterval(() => {
  if (bookingForm && bookingDate.value && bookingService.value && !bookingSteps[1].hidden) {
    updateTimeOptions();
  }
}, 30000);
