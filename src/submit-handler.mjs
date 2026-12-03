// SERVER-SIDE FORM SUBMISSION HANDLER — runs as the Cloudflare Pages Function at
// POST /api/submit (see functions/api/submit.js). Kept here, free of Pages-specific
// globals, so Node tests can exercise it directly.
//
// Order of operations (the reason this exists):
//   1. Parse + rebuild the payload from the form schema (same contract n8n always received).
//   2. SAVE it to D1 (and the optional resume to R2) — the durable record.
//   3. Forward it to the n8n workflow, which emails the team, and record the outcome.
// A submission that was saved is reported as received even if n8n/email fails, because
// the data is safe and visible in D1 (forward_status = 'failed'). If saving fails, the
// handler falls back to the old behaviour: success only when n8n confirms with a 2xx.
//
// Bindings / variables (Pages project → Settings):
//   SUBMISSIONS_DB  D1 database (schema: db/schema.sql). Required for durable storage.
//   RESUMES         R2 bucket for courier resumes. Optional; resumes are still forwarded to n8n.
//   FORWARD_TO_N8N  "true" to forward to n8n. Set on production only, so preview
//                   deployments never send real notification emails.

import { FORMS, validateForm, buildPayload, validateResume, cleanRoster, RESUME_RULES } from "../assets/js/forms.js";
import { BUSINESS, SERVICES, OTHER_SERVICE_OPTION, N8N_FORMS_WEBHOOK } from "./content.mjs";

const MAX_JSON_BYTES = 64 * 1024;
const MAX_MULTIPART_BYTES = RESUME_RULES.maxBytes + 256 * 1024;
const FORWARD_TIMEOUT_MS = 20000;
const MAX_SOURCE_PAGE_LENGTH = 200;

const SERVICE_OPTIONS = [...SERVICES.map((service) => service.name), OTHER_SERVICE_OPTION];

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });

const errorMessage = (error) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

const safeFilename = (name) => (String(name || "resume").replace(/[^A-Za-z0-9._-]/g, "_").slice(-100) || "resume");

// Reads the request into a flat object of raw values (strings, plus a File for the resume part).
async function readRaw(request, multipart) {
  if (multipart) {
    const formData = await request.formData();
    const raw = {};
    for (const [key, value] of formData.entries()) {
      if (!(key in raw)) raw[key] = value;
    }
    return raw;
  }
  const text = await request.text();
  if (text.length > MAX_JSON_BYTES) throw new RangeError("Payload too large");
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("Payload must be a JSON object");
  return parsed;
}

// Converts raw request values into the shape validateForm/buildPayload expect (mirrors readValues in main.js).
function toValues(schema, raw) {
  const values = {};
  for (const field of schema.fields) {
    const value = raw[field.name];
    if (field.type === "checkboxes") {
      values[field.name] = typeof value === "string" ? value.split(", ").map((item) => item.trim()).filter(Boolean) : [];
    } else if (field.type === "file") {
      values[field.name] = value && typeof value === "object" && typeof value.arrayBuffer === "function" && value.size > 0 ? value : null;
    } else if (field.type === "roster") {
      // Sent as a JSON array string; anything unparseable is treated as no rows.
      let rows = [];
      if (typeof value === "string" && value) {
        try {
          rows = JSON.parse(value);
        } catch {
          rows = [];
        }
      }
      values[field.name] = cleanRoster(rows);
    } else {
      values[field.name] = typeof value === "string" ? value.trim() : "";
    }
  }
  return values;
}

function optionSetsFor(schema) {
  const sets = {};
  for (const field of schema.fields) {
    if (field.options === "services") sets[field.name] = SERVICE_OPTIONS;
  }
  return sets;
}

async function forwardToN8n({ payload, multipart, resume, fetchImpl }) {
  let body;
  const headers = { Origin: BUSINESS.siteUrl };
  if (multipart) {
    body = new FormData();
    for (const [key, value] of Object.entries(payload)) body.append(key, value);
    if (resume) body.append("resume", resume, resume.name);
  } else {
    body = JSON.stringify(payload);
    headers["Content-Type"] = "application/json";
  }
  try {
    const response = await fetchImpl(N8N_FORMS_WEBHOOK, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS)
    });
    if (response.ok) return { ok: true, status: response.status, error: null };
    const detail = await response.text().catch(() => "");
    return { ok: false, status: response.status, error: `n8n responded ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}` };
  } catch (error) {
    return { ok: false, status: null, error: errorMessage(error) };
  }
}

/**
 * Handles one website form submission.
 * @param {Request} request
 * @param {object} env   Pages bindings (SUBMISSIONS_DB, RESUMES, FORWARD_TO_N8N)
 * @param {object} deps  { waitUntil, fetchImpl, now, randomId } — injectable for tests
 * @returns {Promise<Response>}
 */
export async function handleSubmission(request, env = {}, deps = {}) {
  const { waitUntil, fetchImpl = fetch, now = () => new Date(), randomId = () => crypto.randomUUID() } = deps;
  const db = env.SUBMISSIONS_DB || null;
  const bucket = env.RESUMES || null;
  const forwardEnabled = env.FORWARD_TO_N8N === "true";

  if (!db && !forwardEnabled) {
    return json(503, { ok: false, error: "Online submissions are not available on this deployment." });
  }

  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
  const multipart = contentType.startsWith("multipart/form-data");
  if (!multipart && !contentType.startsWith("application/json")) {
    return json(415, { ok: false, error: "Unsupported content type." });
  }
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > (multipart ? MAX_MULTIPART_BYTES : MAX_JSON_BYTES)) {
    return json(413, { ok: false, error: "Submission is too large." });
  }

  let raw;
  try {
    raw = await readRaw(request, multipart);
  } catch (error) {
    return json(error instanceof RangeError ? 413 : 400, { ok: false, error: "Submission could not be read." });
  }

  const formType = typeof raw.formType === "string" ? raw.formType : "";
  const schema = Object.hasOwn(FORMS, formType) ? FORMS[formType] : null;
  if (!schema) return json(400, { ok: false, error: "Unknown form." });
  if (Boolean(schema.multipart) !== multipart) return json(400, { ok: false, error: "Unexpected encoding for this form." });

  const values = toValues(schema, raw);
  // Browser validation already ran; disagreement here is recorded for review rather than
  // rejected, so a real customer is never turned away by a rule mismatch.
  const validationErrors = validateForm(schema, values, optionSetsFor(schema));
  const fileField = schema.fields.find((field) => field.type === "file");
  const resume = fileField && values[fileField.name] && !validateResume(values[fileField.name]) ? values[fileField.name] : null;

  const sourcePage = typeof raw.sourcePage === "string" ? raw.sourcePage.slice(0, MAX_SOURCE_PAGE_LENGTH) : "";
  const payload = buildPayload(formType, schema, values, sourcePage);
  const id = randomId();
  const receivedAt = now().toISOString();

  // 1. Durable record.
  let stored = false;
  let resumeKey = null;
  if (db) {
    if (resume && bucket) {
      try {
        resumeKey = `resumes/${id}/${safeFilename(resume.name)}`;
        await bucket.put(resumeKey, await resume.arrayBuffer(), { httpMetadata: { contentType: resume.type || "application/octet-stream" } });
      } catch (error) {
        console.error(`[submit ${id}] resume upload failed: ${errorMessage(error)}`);
        resumeKey = null;
      }
    }
    try {
      await db
        .prepare(
          `INSERT INTO submissions (id, received_at, form_type, source_page, name, company, email, phone, payload_json,
             validation_errors, resume_key, resume_filename, resume_size, forward_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          receivedAt,
          formType,
          sourcePage,
          payload.contactName || payload.name || "",
          payload.companyName || "",
          payload.email || "",
          payload.phone || "",
          JSON.stringify(payload),
          Object.keys(validationErrors).length ? JSON.stringify(validationErrors) : null,
          resumeKey,
          resume ? resume.name : null,
          resume ? resume.size : null,
          forwardEnabled ? "pending" : "skipped"
        )
        .run();
      stored = true;
    } catch (error) {
      console.error(`[submit ${id}] storing submission failed: ${errorMessage(error)}`);
    }
  }

  if (!forwardEnabled) {
    return stored ? json(200, { ok: true, id }) : json(503, { ok: false, error: "Submission could not be saved." });
  }

  // 2. Notify the team through n8n and record the outcome on the saved row.
  const forwardAndRecord = async () => {
    const result = await forwardToN8n({ payload, multipart, resume, fetchImpl });
    if (!result.ok) console.error(`[submit ${id}] forwarding to n8n failed: ${result.error}`);
    if (stored) {
      try {
        await db
          .prepare(
            `UPDATE submissions SET forward_status = ?, forward_attempts = forward_attempts + 1,
               forward_http_status = ?, forward_error = ?, forwarded_at = ? WHERE id = ?`
          )
          .bind(result.ok ? "sent" : "failed", result.status, result.error, now().toISOString(), id)
          .run();
      } catch (error) {
        console.error(`[submit ${id}] recording forward result failed: ${errorMessage(error)}`);
      }
    }
    return result;
  };

  if (stored) {
    // The data is safe; let the email happen after the visitor gets their confirmation.
    if (typeof waitUntil === "function") waitUntil(forwardAndRecord());
    else await forwardAndRecord();
    return json(200, { ok: true, id });
  }

  // Storage unavailable: only report success if n8n confirms it took the submission.
  const result = await forwardAndRecord();
  return result.ok ? json(200, { ok: true, id }) : json(502, { ok: false, error: "Submission could not be delivered." });
}
