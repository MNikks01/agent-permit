import type { Metadata } from "next";
import Link from "next/link";
import { z } from "zod";
import { Badge, Empty, NeedsKey, Table, Td } from "@/app/ui";
import { apiGet, AuditSchema, configured, VerifySchema } from "@/lib/api";
import { details, when } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Audit log" };

const PAGE = 50;
const Query = z.object({
  before: z.coerce.number().int().positive().optional().catch(undefined),
  verify: z.literal("1").optional().catch(undefined),
});

export default async function AuditPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!configured()) return <NeedsKey />;
  const { before, verify } = Query.parse(await searchParams);
  const [log, check] = await Promise.all([
    apiGet(`/v1/audit?limit=${PAGE}${before ? `&before=${before}` : ""}`, AuditSchema),
    verify ? apiGet("/v1/audit/verify", VerifySchema) : null,
  ]);
  if (!log) return null;
  const last = log.events.at(-1);
  return (
    <div className="space-y-4">
      <h1 className="text-3xl font-semibold tracking-tight">Audit log</h1>
      <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
        Every decision, approval and change. Each entry&apos;s hash covers the entry before it, so a later edit or deletion shows.
      </p>
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <Link href="/audit?verify=1" prefetch={false} className="underline underline-offset-2">
          Verify the log
        </Link>
        <a href="/audit/export" className="underline underline-offset-2">
          Export (JSONL)
        </a>
        {check ? (
          check.valid ? (
            <Badge tone="good">Intact: {check.events} events checked</Badge>
          ) : (
            <Badge tone="bad">
              Broken at event {check.brokenAtSeq}: {check.reason}
            </Badge>
          )
        ) : null}
      </div>
      <Table
        head={["#", "Event", "By", "Details", "At (IST)", "Hash"]}
        empty={log.events.length ? undefined : <Empty cols={6}>Nothing recorded yet.</Empty>}
      >
        {log.events.map((e) => (
          <tr key={e.seq}>
            <Td>{e.seq}</Td>
            <Td className="whitespace-nowrap font-medium">{e.type}</Td>
            <Td>{e.actor}</Td>
            <Td className="max-w-md break-words text-xs">{details(e.data)}</Td>
            <Td className="whitespace-nowrap">{when(e.createdAt)}</Td>
            <Td className="font-mono text-xs">{e.hash.slice(0, 10)}</Td>
          </tr>
        ))}
      </Table>
      {last && last.seq > 1 ? (
        <Link href={`/audit?before=${last.seq}`} className="text-sm underline underline-offset-2">
          Older events
        </Link>
      ) : null}
    </div>
  );
}
