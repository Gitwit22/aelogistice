import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { handleSubmission } from "../src/submit-handler.mjs";
import { N8N_FORMS_WEBHOOK, SERVICES } from "../src/content.mjs";

// Minimal in-memory stand-in for a D1 binding: records INSERT rows and applies the forward UPDATE.
function fakeD1({ failInsert = false } = {}) {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (/^\s*INSERT/i.test(sql)) {
                if (failInsert) throw new Error("D1 unavailable");
                const [id, received_at, form_type, source_page, name, company, email, phone, payload_json, validation_errors, resume_key, resume_filename, resume_size, forward_status] = args;
                rows.set(id, { id, received_at, form_type, source_page, name, company, email, phone, payload_json, validation_errors, resume_key, resume_filename, resume_size, forward_status, forward_attempts: 0 });
              } else if (/^\s*UPDATE/i.test(sql)) {
                const [forward_status, forward_http_status, forward_error, forwarded_at, id] = args;
                const row = rows.get(id);
                Object.assign(row, { forward_status, forward_http_status, forward_error, forwarded_at, forward_attempts: row.forward_attempts + 1 });
              }
              return { success: true };
            }
          };
        }
      };
    }
  };
}

function fakeFetch(respond) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { calls, impl };
}

const serviceRequestBody = {
  formType: "serviceRequest",
  sourcePage: "/request-service/",
  companyName: "Example Lab",
  contactName: "Pat Example",
  email: "pat@example.com",
  phone: "",
  pickupAddress: "1 Main St",
  deliveryAddress: "",
  serviceType: SERVICES[0].name,
  deliveryType: "STAT",
  estimatedDeliveries: "",
  requestedStartDate: "",
  notes: "Two boxes",
  preferredContactMethod: "Email"
};

const jsonRequest = (body) =>
  new Request("https://aelogistics.us/api/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

const deps = (fetchImpl, extra = {}) => ({ fetchImpl, randomId: () => "sub-1", now: () => new Date("2026-12-03T15:00:00Z"), ...extra });

test("saves the submission before forwarding, and records a successful forward", async () => {
  const db = fakeD1();
  const n8n = fakeFetch(() => new Response(null, { status: 200 }));
  const response = await handleSubmission(jsonRequest(serviceRequestBody), { SUBMISSIONS_DB: db, FORWARD_TO_N8N: "true" }, deps(n8n.impl));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, id: "sub-1" });
  const row = db.rows.get("sub-1");
  assert.equal(row.form_type, "serviceRequest");
  assert.equal(row.name, "Pat Example");
  assert.equal(row.company, "Example Lab");
  assert.equal(row.validation_errors, null);
  assert.deepEqual(JSON.parse(row.payload_json), serviceRequestBody);
  assert.equal(row.forward_status, "sent");
  assert.equal(row.forward_attempts, 1);

  // n8n receives exactly the payload contract it always received.
  assert.equal(n8n.calls.length, 1);
  assert.equal(n8n.calls[0].url, N8N_FORMS_WEBHOOK);
  assert.deepEqual(JSON.parse(n8n.calls[0].init.body), serviceRequestBody);
  assert.equal(n8n.calls[0].init.headers["Content-Type"], "application/json");
});

test("a failed n8n run keeps the saved submission, reports success, and records the failure", async () => {
  const db = fakeD1();
  const n8n = fakeFetch(() => new Response("Workflow could not be started", { status: 500 }));
  const response = await handleSubmission(jsonRequest(serviceRequestBody), { SUBMISSIONS_DB: db, FORWARD_TO_N8N: "true" }, deps(n8n.impl));

  assert.equal(response.status, 200);
  const row = db.rows.get("sub-1");
  assert.equal(row.forward_status, "failed");
  assert.equal(row.forward_http_status, 500);
  assert.match(row.forward_error, /n8n responded 500/);
});

test("an unreachable n8n keeps the saved submission and records the network error", async () => {
  const db = fakeD1();
  const n8n = fakeFetch(() => {
    throw new TypeError("fetch failed");
  });
  const response = await handleSubmission(jsonRequest(serviceRequestBody), { SUBMISSIONS_DB: db, FORWARD_TO_N8N: "true" }, deps(n8n.impl));

  assert.equal(response.status, 200);
  const row = db.rows.get("sub-1");
  assert.equal(row.forward_status, "failed");
  assert.equal(row.forward_http_status, null);
  assert.match(row.forward_error, /fetch failed/);
});

test("forwarding runs in the background when waitUntil is available", async () => {
  const db = fakeD1();
  const n8n = fakeFetch(() => new Response(null, { status: 200 }));
  const pending = [];
  const response = await handleSubmission(jsonRequest(serviceRequestBody), { SUBMISSIONS_DB: db, FORWARD_TO_N8N: "true" }, deps(n8n.impl, { waitUntil: (p) => pending.push(p) }));

  assert.equal(response.status, 200);
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal(db.rows.get("sub-1").forward_status, "sent");
});

test("if saving fails, success is reported only when n8n confirms", async () => {
  const ok = await handleSubmission(jsonRequest(serviceRequestBody), { SUBMISSIONS_DB: fakeD1({ failInsert: true }), FORWARD_TO_N8N: "true" }, deps(fakeFetch(() => new Response(null, { status: 200 })).impl));
  assert.equal(ok.status, 200);

  const failed = await handleSubmission(jsonRequest(serviceRequestBody), { SUBMISSIONS_DB: fakeD1({ failInsert: true }), FORWARD_TO_N8N: "true" }, deps(fakeFetch(() => new Response(null, { status: 500 })).impl));
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).ok, false);
});

test("without a database binding it behaves like the old direct-to-n8n path", async () => {
  const success = await handleSubmission(jsonRequest(serviceRequestBody), { FORWARD_TO_N8N: "true" }, deps(fakeFetch(() => new Response(null, { status: 200 })).impl));
  assert.equal(success.status, 200);
  const failure = await handleSubmission(jsonRequest(serviceRequestBody), { FORWARD_TO_N8N: "true" }, deps(fakeFetch(() => new Response(null, { status: 404 })).impl));
  assert.equal(failure.status, 502);
});

test("preview deployments (no forwarding) store without emailing, or refuse when unconfigured", async () => {
  const db = fakeD1();
  const n8n = fakeFetch(() => new Response(null, { status: 200 }));
  const stored = await handleSubmission(jsonRequest(serviceRequestBody), { SUBMISSIONS_DB: db }, deps(n8n.impl));
  assert.equal(stored.status, 200);
  assert.equal(db.rows.get("sub-1").forward_status, "skipped");
  assert.equal(n8n.calls.length, 0);

  const refused = await handleSubmission(jsonRequest(serviceRequestBody), {}, deps(n8n.impl));
  assert.equal(refused.status, 503);
  assert.equal(n8n.calls.length, 0);
});

test("unknown forms, wrong encodings, bad JSON and oversized bodies are rejected without storing", async () => {
  const db = fakeD1();
  const n8n = fakeFetch(() => new Response(null, { status: 200 }));
  const env = { SUBMISSIONS_DB: db, FORWARD_TO_N8N: "true" };

  assert.equal((await handleSubmission(jsonRequest({ ...serviceRequestBody, formType: "admin" }), env, deps(n8n.impl))).status, 400);
  assert.equal((await handleSubmission(jsonRequest({ ...serviceRequestBody, formType: "toString" }), env, deps(n8n.impl))).status, 400);
  assert.equal((await handleSubmission(jsonRequest({ ...serviceRequestBody, formType: "courierApplication" }), env, deps(n8n.impl))).status, 400);
  const badJson = new Request("https://aelogistics.us/api/submit", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
  assert.equal((await handleSubmission(badJson, env, deps(n8n.impl))).status, 400);
  const text = new Request("https://aelogistics.us/api/submit", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "hi" });
  assert.equal((await handleSubmission(text, env, deps(n8n.impl))).status, 415);
  const huge = jsonRequest({ ...serviceRequestBody, notes: "x".repeat(70 * 1024) });
  assert.equal((await handleSubmission(huge, env, deps(n8n.impl))).status, 413);

  assert.equal(db.rows.size, 0);
  assert.equal(n8n.calls.length, 0);
});

test("fields outside the schema are dropped and rule mismatches are recorded, not rejected", async () => {
  const db = fakeD1();
  const n8n = fakeFetch(() => new Response(null, { status: 200 }));
  const body = { ...serviceRequestBody, serviceType: "Not a real service", injected: "<script>" };
  const response = await handleSubmission(jsonRequest(body), { SUBMISSIONS_DB: db, FORWARD_TO_N8N: "true" }, deps(n8n.impl));

  assert.equal(response.status, 200);
  const row = db.rows.get("sub-1");
  assert.ok(!("injected" in JSON.parse(row.payload_json)));
  assert.ok(JSON.parse(row.validation_errors).serviceType);
});

test("courier applications forward as multipart with the resume, and store the resume in R2", async () => {
  const db = fakeD1();
  const puts = [];
  const bucket = { async put(key, data, options) { puts.push({ key, size: data.byteLength, options }); } };
  const n8n = fakeFetch(() => new Response(null, { status: 200 }));

  const form = new FormData();
  const fields = {
    formType: "courierApplication", sourcePage: "/become-a-courier/", name: "Sam Driver", email: "sam@example.com", phone: "313-555-0102",
    city: "Detroit", driversLicenseStatus: "Valid driver's license", hasVehicle: "Yes", vehicleYear: "2019", vehicleMakeModel: "Ford Transit",
    vehicleTypes: "Cargo van, Box truck", hasDrivers: "Yes, I have drivers working under me", driverCount: "2",
    drivers: JSON.stringify([{ name: "Ann Lee", email: "ann@example.com" }, { name: "Bo", email: "" }]), insuranceStatus: "Currently insured", workInterest: "Either",
    availability: "Weekday mornings, Weekends", experience: "", notes: ""
  };
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  form.append("resume", new File([new Uint8Array(1024)], "My Resume.pdf", { type: "application/pdf" }));
  const request = new Request("https://aelogistics.us/api/submit", { method: "POST", body: form });

  const response = await handleSubmission(request, { SUBMISSIONS_DB: db, RESUMES: bucket, FORWARD_TO_N8N: "true" }, deps(n8n.impl));
  assert.equal(response.status, 200);

  const row = db.rows.get("sub-1");
  assert.equal(row.validation_errors, null);
  assert.equal(row.resume_key, "resumes/sub-1/My_Resume.pdf");
  assert.equal(row.resume_filename, "My Resume.pdf");
  assert.equal(row.resume_size, 1024);
  assert.equal(row.forward_status, "sent");
  assert.deepEqual(puts.map((put) => [put.key, put.size, put.options.httpMetadata.contentType]), [["resumes/sub-1/My_Resume.pdf", 1024, "application/pdf"]]);

  const sent = n8n.calls[0].init.body;
  assert.ok(sent instanceof FormData);
  assert.equal(sent.get("vehicleTypes"), "Cargo van, Box truck");
  assert.deepEqual(JSON.parse(sent.get("drivers")), [{ name: "Ann Lee", email: "ann@example.com" }, { name: "Bo", email: "" }]);
  assert.deepEqual(JSON.parse(JSON.parse(row.payload_json).drivers), [{ name: "Ann Lee", email: "ann@example.com" }, { name: "Bo", email: "" }]);
  assert.equal(sent.get("resume").name, "My Resume.pdf");
  assert.equal(sent.get("resume").size, 1024);
});

test("the Pages Function route delegates POST to the handler and rejects other methods", async () => {
  const route = await import("../functions/api/submit.js");
  assert.equal(typeof route.onRequestPost, "function");
  const response = route.onRequest();
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "POST");
});

test("CSP only allows same-origin form submissions", async () => {
  const headers = await readFile(new URL("../_headers", import.meta.url), "utf8");
  assert.match(headers, /connect-src 'self';/);
  assert.doesNotMatch(headers, /n8n\.cloud/);
});

test("an invalid or malformed driver roster is recorded for review, never rejected", async () => {
  const db = fakeD1();
  const n8n = fakeFetch(() => new Response(null, { status: 200 }));
  const build = (drivers) => {
    const form = new FormData();
    const fields = {
      formType: "courierApplication", sourcePage: "/become-a-courier/", name: "Sam", email: "sam@example.com", phone: "313-555-0102", city: "Detroit",
      driversLicenseStatus: "Valid driver's license", hasVehicle: "Yes", vehicleYear: "", vehicleMakeModel: "", vehicleTypes: "Cargo van",
      hasDrivers: "Yes, I have drivers working under me", driverCount: "1", drivers, insuranceStatus: "Currently insured", workInterest: "Either",
      availability: "Weekends", experience: "", notes: ""
    };
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    return new Request("https://aelogistics.us/api/submit", { method: "POST", body: form });
  };
  const env = { SUBMISSIONS_DB: db, FORWARD_TO_N8N: "true" };

  const bad = await handleSubmission(build(JSON.stringify([{ name: "Ann", email: "nope" }])), env, deps(n8n.impl, { randomId: () => "bad" }));
  assert.equal(bad.status, 200);
  assert.match(JSON.parse(db.rows.get("bad").validation_errors).drivers, /Driver 1/);

  const junk = await handleSubmission(build("{not json"), env, deps(n8n.impl, { randomId: () => "junk" }));
  assert.equal(junk.status, 200);
  assert.equal(JSON.parse(db.rows.get("junk").payload_json).drivers, "");
});

