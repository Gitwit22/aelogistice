# AE Logistics — Public Website

Public website for **AE Logistics, LLC** (All Encompass Logistics), a Detroit / Metro Detroit medical courier and business delivery company. Hosted on Cloudflare Pages at **https://aelogistics.us**.

Plain HTML, CSS, and vanilla JavaScript with **zero dependencies**. Pages are generated from shared content and layout by a small Node script, and the generated HTML is **committed**, so Cloudflare Pages still deploys the repository root with no build command.

> Sign-in lives on **Chain of Trace** (https://chain-of-care.itstheplugllc.workers.dev), the operations platform. The top nav's **Client Portal** button (`PORTAL` in `src/content.mjs`) links there; clients, couriers and staff share one login. This site hosts no login pages itself.

## Structure

| Path | Purpose |
| --- | --- |
| `src/content.mjs` | **Edit here.** Business details, form endpoints + n8n webhook URL, nav, services, industries, owners, testimonials, courier expectations. |
| `src/seo.mjs` | **SEO config.** Titles, social image, verification tokens, and JSON-LD structured data builders. |
| `src/layout.mjs` | Shared head, header, footer, CTA band, and form renderer. |
| `src/pages/*.mjs` | One file per page (home, services, industries, about, safety-compliance, become-a-courier, request-service, contact, 404). |
| `assets/js/forms.js` | Form schemas + validation + payload builder. Single source of truth used by the build, the browser, and tests. |
| `assets/js/main.js` | Browser behavior: mobile nav, logo fallbacks, form submission. |
| `functions/api/submit.js` + `src/submit-handler.mjs` | Pages Function at `POST /api/submit`: saves each submission to D1, then forwards it to n8n. |
| `db/schema.sql` | D1 schema for saved submissions. |
| `assets/css/styles.css` | Mobile-first styles using the brand palette. |
| `assets/img/` | Brand assets cropped from the supplied artwork (logos, badge, icons, van photo, OG image, favicon). |
| `scripts/build.mjs` | Generator. Writes `index.html`, `*/index.html`, `404.html`, `sitemap.xml`, `robots.txt`. |
| `tests/` | `node:test` suites for form validation and generated pages. |
| `_headers` | Cloudflare Pages security headers (CSP). |

Do not hand-edit generated HTML — edit `src/` and rebuild.

## Commands (Node 22+)

```sh
npm run build   # regenerate HTML after editing src/ or assets/js/forms.js
npm run check   # fail if committed HTML is stale
npm test        # validation + page tests (includes the staleness check)
npm run serve   # preview at http://localhost:8080 (Python)
```

Always run `npm run build && npm test` and commit the generated files together with source changes.

## Business configuration

In `src/content.mjs`:

- `BUSINESS` — name, legal name, phone, email, service area, `hours` (empty = hidden), taglines.
- `OWNERS` — only approved bios. `photo` and `linkedin` stay hidden while empty.
- `TESTIMONIALS` — only real, approved quotes. The home-page section is hidden while empty.
- Do not add certifications, licenses, insurance levels, HIPAA/regulatory compliance claims, pricing, or physical addresses without explicit approval.

## Forms and webhooks

Three forms post to this site's own Pages Function at `/api/submit` (configured in `FORM_ENDPOINTS`). The function:

1. Rebuilds the payload from the form schema (extra fields are dropped) and re-runs the validation rules. Mismatches are **recorded** in `validation_errors`, not rejected, so a real customer is never turned away by a rule drift. Unknown `formType`, wrong encoding, malformed or oversized bodies are rejected (4xx) and not stored.
2. **Saves the submission to D1** (`SUBMISSIONS_DB`, table `submissions`) and the optional resume to R2 (`RESUMES`, key `resumes/<id>/<filename>`).
3. Forwards the same payload to the n8n workflow (`N8N_FORMS_WEBHOOK`), which emails the team, and records the result on the row: `forward_status` = `sent` / `failed` (with `forward_http_status`, `forward_error`) / `skipped`.

Once a submission is saved the visitor sees success even if n8n or Gmail fails — the data is safe in D1. If D1 is unavailable, the function falls back to the old behavior and reports success only when n8n returns 2xx.

| Binding / variable | Where | Purpose |
| --- | --- | --- |
| `SUBMISSIONS_DB` | Production | D1 database `ae-website-submissions` (schema: `db/schema.sql`). |
| `RESUMES` | Production | Private R2 bucket `ae-website-resumes` for courier resumes. |
| `FORWARD_TO_N8N=true` | Production only | Forward to n8n. Previews have no bindings, so their forms answer 503 and never send real emails. |

**Find submissions that did not reach the team's inbox** (Cloudflare dashboard → D1 → `ae-website-submissions` → Console):

```sql
SELECT received_at, form_type, name, email, phone, forward_status, forward_error
FROM submissions WHERE forward_status != 'sent' ORDER BY received_at DESC;
```

Form encodings:

| Form | Page | Config key | Encoding |
| --- | --- | --- | --- |
| Service request | `/request-service/` | `serviceRequest` | `application/json` |
| Contact / business inquiry | `/contact/` | `contact` | `application/json` |
| Courier application | `/become-a-courier/` | `courierApplication` | `multipart/form-data` (optional `resume` file part) |

**While an endpoint is empty, that form does not submit.** It shows an error with the phone/email fallback instead of a false success message. Browsers only talk to this site (`connect-src 'self'` in `_headers`); n8n is called server-side, so its allowed-origins setting no longer affects the forms.

### Payload contract

Every payload contains `formType` and `sourcePage`, plus **every** field from the form's schema in `assets/js/forms.js`, always as a string (`""` when empty; checkbox groups joined with `", "`). The honeypot field is never sent; honeypot submissions are silently discarded in the browser.

Service request example:

```json
{
  "formType": "serviceRequest",
  "sourcePage": "/request-service/",
  "companyName": "", "contactName": "", "email": "", "phone": "",
  "pickupAddress": "", "deliveryAddress": "",
  "serviceType": "Medical Courier Services",
  "deliveryType": "STAT",
  "estimatedDeliveries": "", "requestedStartDate": "YYYY-MM-DD",
  "notes": "", "preferredContactMethod": "Email"
}
```

Contact fields: `name, companyName, email, phone, inquiryType, message`.
Courier fields: `name, email, phone, city, driversLicenseStatus, hasVehicle, vehicleYear, vehicleMakeModel, vehicleTypes, hasDrivers, driverCount, drivers, insuranceStatus, workInterest, availability, experience, notes` + optional file part `resume` (PDF/DOC/DOCX, ≤ 5 MB).

`drivers` is a JSON array string of `{ "name", "email" }` (or `""`), e.g. `[{"name":"Ann Lee","email":"ann@example.com"}]`. The form shows one optional row per driver once `hasDrivers` is "Yes, I have drivers working under me" and `driverCount` is set (up to 20 rows; larger fleets use Additional notes). Emails that are entered must be valid. It is always `""` when the applicant has no drivers.

Browser rules (see `forms.js`): required fields, email-or-phone for service/contact forms, preferred contact method must match a provided detail, option lists, max lengths, vehicle year range, driver count (1–500, required only when `hasDrivers` is "Yes, I have drivers working under me"), driver roster (≤ 20 rows; names ≤ 150 chars; emails valid when entered), resume type/size. **Browser validation is not a security boundary — revalidate everything server-side.**

### What the n8n workflow must do

The website now keeps its own copy of every submission in D1. The n8n workflow is still responsible for:

1. Revalidating input (same rules + limits), rate limiting, and spam control.
2. **Storing** the submission in its review queue (n8n Data Table `ae_website_submissions`) — service requests and courier applications are review queues; applicants are never auto-approved.
3. **Emailing a notification to `aelogisticsdet@gmail.com`** using credentials stored in n8n, never in this repo.
4. For courier applications: validating the resume type/size again and storing the file privately.
5. Returning **2xx only after the submission is stored**; non-2xx otherwise. Avoid redirects.

The browser prevents double submits, times out after 20 s, keeps entries on failure, and resets the form only after a confirmed 2xx. A timeout can occur after the server accepted a request, so the error message tells users to check before resubmitting time-sensitive requests. Form data is never logged or stored in the browser.

Deep links: `/request-service/?service=<service-slug>&type=<Scheduled|Recurring|Same-Day|STAT>` preselects the form.

## SEO

- **Metadata:** `src/seo.mjs` renders the title, description, robots tag, canonical link, Open Graph tags, and Twitter card tags for every page. A page can set `seoTitle` (otherwise `"<title> | AE Logistics"`), `schemaType` (`AboutPage`, `ContactPage`, …), and `schema(url)` for extra structured data.
- **Structured data:** every page has a JSON-LD `@graph` with one shared `LocalBusiness` node and a `WebSite` node, plus `WebPage` + `BreadcrumbList` on inner pages. The Services page adds a `Service` node per service and `FAQPage` data mirroring the visible FAQ (`SERVICE_FAQS` in `content.mjs`). About adds the owners as `Person` nodes. Never add reviews, ratings, addresses, hours, prices, or certifications unless they are real and visible on the site.
- **Sitemap / robots:** `npm run build` writes `sitemap.xml` (indexable pages only; any page with `noindex: true` is excluded) and `robots.txt` (allows the site, disallows the future `/portal/`, references the sitemap). robots.txt is not access control.
- **Indexing protection (`_headers`):** `X-Robots-Tag: noindex` on repo files that Pages serves (`/src/`, `/scripts/`, `/tests/`, `README.md`, `package.json`, `/assets/js/`) and on all `*.pages.dev` hostnames, so only the custom domain is indexed.
- **Search Console / Bing:** paste the verification token (the `content` value only) into `SEO.verification.google` / `SEO.verification.bing` in `src/seo.mjs`, rebuild, and deploy. Then submit `https://aelogistics.us/sitemap.xml` in each console.
- **Analytics:** none is installed. If GA4 (or similar) is added later, load it from `renderPage` in `src/layout.mjs` and add its origins to the CSP `script-src`/`connect-src` in `_headers`.
- `npm test` includes SEO regression tests (unique titles/descriptions, canonical/OG/Twitter tags, valid JSON-LD, sitemap/robots contents, image alt/dimensions).

## Deploy to Cloudflare Pages

Unchanged: framework preset **None**, **empty build command**, output directory **`/`**. Commits to the production branch publish automatically. Custom domain: `aelogistics.us` (canonical; redirect `www.aelogistics.us` to it). Cloudflare serves `404.html` for unknown paths.

### Launch checks

- Keep the Pages production bindings above in place; verify response headers on the deployed site.
- Submit each form for real: success (2xx), rejection (non-2xx), and network failure; confirm the record is stored and the email arrives.
- Check mobile navigation, keyboard focus, and no horizontal overflow.
