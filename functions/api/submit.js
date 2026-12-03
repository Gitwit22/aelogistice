// Cloudflare Pages Function: POST /api/submit — saves a website form submission to D1,
// then forwards it to n8n. All logic lives in src/submit-handler.mjs (tested in Node).
import { handleSubmission } from "../../src/submit-handler.mjs";

export const onRequestPost = (context) =>
  handleSubmission(context.request, context.env, { waitUntil: (promise) => context.waitUntil(promise) });

export const onRequest = () =>
  new Response(JSON.stringify({ ok: false, error: "Method not allowed." }), {
    status: 405,
    headers: { Allow: "POST", "Content-Type": "application/json" }
  });
