import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { decide } from "@/app/actions";
import { AutoRefresh } from "@/app/forms";
import { Badge, ErrorNote, NeedsKey, statusTone } from "@/app/ui";
import { apiGet, CallSchema, configured, Id } from "@/lib/api";
import { label, left, when } from "@/lib/format";
import { button, input, quiet } from "@/lib/styles";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Tool call" };

interface Props {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string | string[] }>;
}

export default async function CallPage({ params, searchParams }: Props) {
  if (!configured()) return <NeedsKey />;
  const id = Id.safeParse((await params).id);
  const call = id.success ? await apiGet(`/v1/calls/${id.data}`, CallSchema) : null;
  if (!call) notFound();
  const waiting = call.status === "pending_approval";
  const facts: [string, React.ReactNode][] = [
    ["Agent", call.agent],
    ["Acting for", `${call.user}${call.roles.length ? ` (${call.roles.join(", ")})` : ""}`],
    ["Asked (IST)", when(call.createdAt)],
    ["Rule", `${call.rule ?? "no rule matched"}, policy version ${call.policyVersion}`],
    ...(call.decidedBy
      ? [["Decided by", `${call.decidedBy}${call.decisionReason ? `: ${call.decisionReason}` : ""}`] as [string, React.ReactNode]]
      : []),
    ...(call.error ? [["Problem", call.error] as [string, React.ReactNode]] : []),
    ...(call.finishedAt ? [["Closed (IST)", when(call.finishedAt)] as [string, React.ReactNode]] : []),
  ];
  return (
    <div className="max-w-3xl space-y-6">
      {waiting || call.status === "approved" || call.status === "executing" ? <AutoRefresh seconds={5} /> : null}
      <h1 className="flex flex-wrap items-center gap-3 text-2xl font-semibold tracking-tight">
        <span className="font-mono">{call.tool}</span>
        <Badge tone={statusTone(call.status)}>{label(call.status)}</Badge>
      </h1>
      <ErrorNote error={(await searchParams).error} />
      <dl className="grid grid-cols-[8rem_1fr] gap-x-4 gap-y-2 text-sm">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-zinc-500">{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <section className="space-y-2">
        <h2 className="font-semibold">Arguments</h2>
        {call.args ? (
          <pre className="overflow-x-auto rounded-lg bg-zinc-50 p-4 text-sm dark:bg-zinc-900">{JSON.stringify(call.args, null, 2)}</pre>
        ) : (
          <p className="text-sm text-zinc-500">Cleared after the retention period.</p>
        )}
      </section>
      {waiting ? (
        <form action={decide} className="space-y-3 rounded-lg border border-amber-300 p-4 dark:border-amber-800">
          <h2 className="font-semibold">Your decision</h2>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Approving lets the agent run this call once, with exactly these arguments.
            {call.expiresAt ? ` Time left: ${left(call.expiresAt)}.` : ""}
          </p>
          <input type="hidden" name="id" value={call.id} />
          <div className="flex flex-wrap gap-3">
            <label className="flex flex-col gap-1 text-sm">
              Your name
              <input name="by" required maxLength={100} className={`${input} w-48`} />
            </label>
            <label className="flex grow flex-col gap-1 text-sm">
              Reason (kept in the audit log)
              <input name="reason" maxLength={2000} className={input} />
            </label>
          </div>
          <div className="flex gap-3">
            <button name="approve" value="true" className={button}>
              Approve
            </button>
            <button name="approve" value="false" className={quiet}>
              Reject
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
