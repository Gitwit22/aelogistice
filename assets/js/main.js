// Site behavior: navigation, logo fallbacks, and form submission.
// Form fields and validation rules live in forms.js; business content lives in src/content.mjs.
import { FORMS, validateForm, buildPayload } from "./forms.js";

const SUBMIT_TIMEOUT_MS = 20000;

/* ---------- Navigation ---------- */
const menuButton = document.querySelector(".menu-toggle");
const nav = document.getElementById("site-nav");
if (menuButton && nav) {
  menuButton.hidden = false;
  nav.dataset.enhanced = "true";
  const closeMenu = () => {
    nav.classList.remove("is-open");
    menuButton.setAttribute("aria-expanded", "false");
  };
  menuButton.addEventListener("click", () => {
    const open = nav.classList.toggle("is-open");
    menuButton.setAttribute("aria-expanded", String(open));
  });
  nav.addEventListener("click", (event) => {
    if (event.target.closest("a")) closeMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && nav.classList.contains("is-open")) {
      closeMenu();
      menuButton.focus();
    }
  });
}

/* ---------- Logo fallbacks: show text branding if an image fails to load ---------- */
document.querySelectorAll(".optional-logo").forEach((image) => {
  const fallback = image.parentElement.querySelector(".logo-fallback, .brand-text, .footer-brand");
  const update = () => {
    const failed = image.complete && image.naturalWidth === 0;
    image.hidden = failed;
    if (fallback) fallback.hidden = !failed;
  };
  image.addEventListener("load", update);
  image.addEventListener("error", update);
  if (image.complete) update();
});

document.querySelectorAll("[data-year]").forEach((element) => {
  element.textContent = String(new Date().getFullYear());
});

/* ---------- Forms ---------- */

/* Roster fields: one name + email row per person, following a count field (e.g. drivers). */
const rosterFor = (formElement, name) => formElement.querySelector(`[data-roster="${name}"]`);

const readRosterRows = (formElement, name) => {
  const roster = rosterFor(formElement, name);
  if (!roster || roster.hidden) return [];
  return [...roster.querySelectorAll(".roster-row")].map((row) => ({
    name: row.querySelector('[data-part="name"]').value.trim(),
    email: row.querySelector('[data-part="email"]').value.trim()
  }));
};

const buildRosterRow = (roster, index, previous = { name: "", email: "" }) => {
  const baseId = `${roster.id}-${index}`;
  const row = document.createElement("div");
  row.className = "roster-row";
  const heading = document.createElement("p");
  heading.className = "roster-index";
  heading.textContent = `Driver ${index + 1}`;
  row.append(heading);
  for (const [part, label, type, max, autocomplete] of [["name", "Name", "text", 150, "off"], ["email", "Email", "email", 254, "off"]]) {
    const wrapper = document.createElement("div");
    const labelElement = document.createElement("label");
    labelElement.htmlFor = `${baseId}-${part}`;
    labelElement.textContent = label;
    const visuallyHidden = document.createElement("span");
    visuallyHidden.className = "visually-hidden";
    visuallyHidden.textContent = ` for driver ${index + 1}`;
    labelElement.append(visuallyHidden);
    const input = document.createElement("input");
    input.id = `${baseId}-${part}`;
    input.type = type;
    input.maxLength = max;
    input.autocomplete = autocomplete;
    input.dataset.part = part;
    input.value = previous[part] || "";
    wrapper.append(labelElement, input);
    row.append(wrapper);
  }
  return row;
};

// Shows the roster only while its condition matches, with one row per counted person
// (capped at data-max-rows). Values already typed are kept when the count changes.
const syncRoster = (formElement, roster) => {
  const showField = formElement.elements[roster.dataset.showField];
  const countField = formElement.elements[roster.dataset.countField];
  const maxRows = Number(roster.dataset.maxRows);
  const count = Number(countField.value);
  const active = showField.value === roster.dataset.showValue && Number.isInteger(count) && count >= 1;
  const rowsContainer = roster.querySelector(".roster-rows");
  const previous = readRosterRows(formElement, roster.dataset.roster);
  const wanted = active ? Math.min(count, maxRows) : 0;
  roster.hidden = !active;
  roster.querySelector(".roster-overflow").hidden = !(active && count > maxRows);
  if (rowsContainer.children.length === wanted) return;
  rowsContainer.replaceChildren(...Array.from({ length: wanted }, (_, index) => buildRosterRow(roster, index, previous[index])));
};

// Roster messages start with "Driver N:"; focus that row's email or name input.
const rosterErrorTarget = (roster, message) => {
  const rows = roster.querySelectorAll(".roster-row");
  const match = /^Driver (\d+):/.exec(message || "");
  const row = match ? rows[Number(match[1]) - 1] : null;
  if (!row) return roster.querySelector("input");
  return row.querySelector(/email/i.test(message) ? '[data-part="email"]' : '[data-part="name"]');
};

const setupRosters = (formElement) => {
  formElement.querySelectorAll("[data-roster]").forEach((roster) => {
    const sync = () => syncRoster(formElement, roster);
    const showField = formElement.elements[roster.dataset.showField];
    const countField = formElement.elements[roster.dataset.countField];
    // Entering a count implies "yes": answer the still-unanswered question for the
    // applicant so the rows appear. An explicit other answer (e.g. "No") is left alone.
    const countEntered = () => {
      const count = Number(countField.value);
      const yesOption = [...showField.options].some((option) => option.value === roster.dataset.showValue);
      if (!showField.value && yesOption && Number.isInteger(count) && count >= 1) {
        showField.value = roster.dataset.showValue;
        showField.removeAttribute("aria-invalid");
        const error = document.getElementById(`${showField.id}-error`);
        if (error) error.textContent = "";
      }
      sync();
    };
    for (const field of [showField, countField]) {
      field.addEventListener("input", field === countField ? countEntered : sync);
      field.addEventListener("change", field === countField ? countEntered : sync);
    }
    // form.reset() clears the controls after the event fires, so re-sync on the next tick.
    formElement.addEventListener("reset", () => setTimeout(sync));
    sync();
  });
};

const readValues = (formElement, schema) => {
  const values = {};
  for (const field of schema.fields) {
    if (field.type === "checkboxes") {
      values[field.name] = [...formElement.querySelectorAll(`input[name="${field.name}"]:checked`)].map((box) => box.value);
    } else if (field.type === "file") {
      values[field.name] = formElement.elements[field.name].files[0] || null;
    } else if (field.type === "roster") {
      values[field.name] = readRosterRows(formElement, field.name);
    } else {
      values[field.name] = formElement.elements[field.name].value.trim();
    }
  }
  return values;
};

const dynamicOptions = (formElement, schema) => {
  const sets = {};
  for (const field of schema.fields) {
    if (field.type === "select" && !Array.isArray(field.options)) {
      sets[field.name] = [...formElement.elements[field.name].options].map((option) => option.value).filter(Boolean);
    }
  }
  return sets;
};

const showErrors = (formElement, formType, schema, errors) => {
  for (const field of schema.fields) {
    const message = errors[field.name] || "";
    const errorElement = document.getElementById(`${formType}-${field.name}-error`);
    if (errorElement) errorElement.textContent = message;
    const control = field.type === "checkboxes" || field.type === "roster" ? document.getElementById(`${formType}-${field.name}`) : formElement.elements[field.name];
    if (message) control.setAttribute("aria-invalid", "true");
    else control.removeAttribute("aria-invalid");
  }
};

const focusFirstError = (formElement, formType, schema, errors) => {
  const first = schema.fields.find((field) => errors[field.name]);
  if (!first) return;
  const target =
    first.type === "checkboxes" ? formElement.querySelector(`input[name="${first.name}"]`)
    : first.type === "roster" ? rosterErrorTarget(rosterFor(formElement, first.name), errors[first.name])
    : formElement.elements[first.name];
  target.focus();
};

const setStatus = (formElement, message, state, includeFallback = false) => {
  const status = formElement.querySelector(".form-status");
  status.textContent = message;
  status.dataset.state = state;
  const { phone, email } = formElement.dataset;
  if (!includeFallback || !(phone || email)) return;
  status.append(document.createTextNode(" Please contact us directly: "));
  const contacts = [];
  if (phone) contacts.push({ label: phone, href: `tel:+1${phone.replace(/\D/g, "")}` });
  if (email) contacts.push({ label: email, href: `mailto:${email}` });
  contacts.forEach((contact, index) => {
    if (index) status.append(document.createTextNode(" or "));
    const link = document.createElement("a");
    link.textContent = contact.label;
    link.href = contact.href;
    status.append(link);
  });
  status.append(document.createTextNode("."));
};

const resolveEndpoint = (raw) => {
  if (!raw) return null;
  try {
    // Relative endpoints (e.g. "/api/submit") resolve against this site.
    const url = new URL(raw, window.location.origin);
    if (url.username || url.password) return null;
    if (url.origin !== window.location.origin && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
};

const preselectFromQuery = (formElement) => {
  const params = new URLSearchParams(window.location.search);
  const serviceSlug = params.get("service");
  const deliveryType = params.get("type");
  const serviceSelect = formElement.elements.serviceType;
  if (serviceSlug && serviceSelect) {
    const match = [...serviceSelect.options].find((option) => option.dataset.slug === serviceSlug);
    if (match) serviceSelect.value = match.value;
  }
  const typeSelect = formElement.elements.deliveryType;
  if (deliveryType && typeSelect && [...typeSelect.options].some((option) => option.value === deliveryType)) {
    typeSelect.value = deliveryType;
  }
};

document.querySelectorAll("form[data-form]").forEach((formElement) => {
  const formType = formElement.dataset.form;
  const schema = FORMS[formType];
  if (!schema) return;
  const submitButton = formElement.querySelector('button[type="submit"]');
  const idleButtonHTML = submitButton.innerHTML;
  let sending = false;

  if (formType === "serviceRequest") preselectFromQuery(formElement);
  setupRosters(formElement);

  formElement.addEventListener("submit", async (event) => {
    event.preventDefault();
    // Honeypot filled: silently discard without contacting the server.
    if (sending || formElement.elements.website.value) return;

    const values = readValues(formElement, schema);
    const errors = validateForm(schema, values, dynamicOptions(formElement, schema));
    showErrors(formElement, formType, schema, errors);
    if (Object.keys(errors).length) {
      setStatus(formElement, "Please correct the highlighted fields.", "error");
      focusFirstError(formElement, formType, schema, errors);
      return;
    }

    const endpoint = resolveEndpoint(formElement.dataset.endpoint.trim());
    if (!endpoint) {
      setStatus(formElement, "Online submissions are not available yet. Your information has not been sent.", "error", true);
      return;
    }

    const payload = buildPayload(formType, schema, values, window.location.pathname);
    let body;
    const headers = {};
    if (schema.multipart) {
      body = new FormData();
      Object.entries(payload).forEach(([key, value]) => body.append(key, value));
      const fileField = schema.fields.find((field) => field.type === "file");
      if (fileField && values[fileField.name]) body.append(fileField.name, values[fileField.name], values[fileField.name].name);
    } else {
      body = JSON.stringify(payload);
      headers["Content-Type"] = "application/json";
    }

    sending = true;
    submitButton.disabled = true;
    submitButton.textContent = "Sending…";
    formElement.setAttribute("aria-busy", "true");
    setStatus(formElement, "Sending…", "pending");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SUBMIT_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint.href, {
        method: "POST",
        headers,
        body,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`Request rejected (${response.status})`);
      formElement.reset();
      showErrors(formElement, formType, schema, {});
      setStatus(formElement, schema.successMessage, "success");
    } catch {
      // A timeout can occur after the server accepted the request, so warn before retrying.
      setStatus(formElement, "We could not confirm that your submission was received. Your entries have been kept. You can try again, but for a time-sensitive request check with our team before resubmitting.", "error", true);
    } finally {
      clearTimeout(timeout);
      sending = false;
      submitButton.disabled = false;
      submitButton.innerHTML = idleButtonHTML;
      formElement.removeAttribute("aria-busy");
    }
  });
});
