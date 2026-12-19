import { apiRaw } from "@/lib/api";

export const dynamic = "force-dynamic";

/** Streams the API's export through, so the admin key stays on the server. */
export async function GET() {
  const res = await apiRaw("/v1/audit/export");
  if (!res.ok || !res.body) return new Response("The export is unavailable. Try again in a moment.", { status: 502 });
  return new Response(res.body, {
    headers: {
      "content-type": "application/x-ndjson",
      "content-disposition": 'attachment; filename="audit.jsonl"',
      "cache-control": "no-store",
    },
  });
}
