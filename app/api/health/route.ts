import { startAttentionSchedule } from "@/lib/attention-job";

export const dynamic = "force-dynamic";

startAttentionSchedule();

export function GET() {
  return new Response("ok", {
    status: 200,
    headers: { "content-type": "text/plain", "cache-control": "no-store" },
  });
}
