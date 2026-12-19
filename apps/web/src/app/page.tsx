import Link from "next/link";
import { apiGet, type Call, CallListSchema, configured } from "@/lib/api";
import { label, left, when } from "@/lib/format";
import { AutoRefresh } from "./forms";
import { Badge, Empty, NeedsKey, statusTone, Table, Td } from "./ui";

export const dynamic = "force-dynamic";

const CallLink = ({ call }: { call: Call }) => (
  <Link href={`/calls/${call.id}`} className="font-mono font-medium underline-offset-2 hover:underline">
    {call.tool}
  </Link>
);
const Who = ({ call }: { call: Call }) => (
  <>
    {call.agent} <span className="text-zinc-500">for {call.user}</span>
  </>
);

export default async function ApprovalsPage() {
  if (!configured()) return <NeedsKey />;
  const [waiting, recent] = await Promise.all([
    apiGet("/v1/calls?status=pending_approval&limit=50", CallListSchema),
    apiGet("/v1/calls?limit=25", CallListSchema),
  ]);
  if (!waiting || !recent) return null;
  return (
    <div className="space-y-8">
      <AutoRefresh seconds={10} />
      <section className="space-y-3">
        <h1 className="text-3xl font-semibold tracking-tight">Waiting for approval</h1>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          These agents asked to do something your policy leaves to a person. Nothing runs until you approve it.
        </p>
        <Table
          head={["Call", "Agent", "Arguments", "Rule", "Time left"]}
          empty={waiting.calls.length ? undefined : <Empty cols={5}>Nothing is waiting.</Empty>}
        >
          {waiting.calls.map((c) => (
            <tr key={c.id}>
              <Td>
                <CallLink call={c} />
              </Td>
              <Td>
                <Who call={c} />
              </Td>
              <Td className="max-w-sm truncate font-mono text-xs">{JSON.stringify(c.args)}</Td>
              <Td>{c.rule}</Td>
              <Td className="whitespace-nowrap">{c.expiresAt ? left(c.expiresAt) : ""}</Td>
            </tr>
          ))}
        </Table>
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Recent calls</h2>
        <Table
          head={["Call", "Agent", "Status", "Rule", "Asked (IST)"]}
          empty={recent.calls.length ? undefined : <Empty cols={5}>No agent has called a tool yet.</Empty>}
        >
          {recent.calls.map((c) => (
            <tr key={c.id}>
              <Td>
                <CallLink call={c} />
              </Td>
              <Td>
                <Who call={c} />
              </Td>
              <Td>
                <Badge tone={statusTone(c.status)}>{label(c.status)}</Badge>
              </Td>
              <Td>{c.rule ?? <span className="text-zinc-500">no rule matched</span>}</Td>
              <Td className="whitespace-nowrap">{when(c.createdAt)}</Td>
            </tr>
          ))}
        </Table>
      </section>
    </div>
  );
}
