import type { Metadata } from "next";
import { revokeSession } from "@/app/actions";
import { quiet } from "@/lib/styles";
import { Badge, Empty, ErrorNote, NeedsKey, Table, Td } from "@/app/ui";
import { apiGet, configured, SessionListSchema, ToolListSchema } from "@/lib/api";
import { left, when } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Tools and sessions" };

export default async function AccessPage({ searchParams }: { searchParams: Promise<{ error?: string | string[] }> }) {
  if (!configured()) return <NeedsKey />;
  const [tools, sessions] = await Promise.all([
    apiGet("/v1/tools?limit=100", ToolListSchema),
    apiGet("/v1/sessions?limit=50", SessionListSchema),
  ]);
  if (!tools || !sessions) return null;
  const now = Date.now();
  return (
    <div className="space-y-8">
      <ErrorNote error={(await searchParams).error} />
      <section className="space-y-3">
        <h1 className="text-3xl font-semibold tracking-tight">Agent sessions</h1>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          One agent acting for one person. Your backend starts them. Revoking one stops its next call, approved or not.
        </p>
        <Table
          head={["Agent", "Acting for", "Roles", "Started (IST)", "State", ""]}
          empty={sessions.sessions.length ? undefined : <Empty cols={6}>No sessions yet.</Empty>}
        >
          {sessions.sessions.map((s) => {
            const live = !s.revokedAt && Date.parse(s.expiresAt) > now;
            return (
              <tr key={s.id}>
                <Td>{s.agent}</Td>
                <Td>{s.user}</Td>
                <Td>{s.roles.join(", ")}</Td>
                <Td className="whitespace-nowrap">{when(s.createdAt)}</Td>
                <Td>
                  <Badge tone={live ? "good" : "neutral"}>
                    {live ? `live, ${left(s.expiresAt, now)} left` : s.revokedAt ? "revoked" : "expired"}
                  </Badge>
                </Td>
                <Td>
                  {live ? (
                    <form action={revokeSession}>
                      <input type="hidden" name="id" value={s.id} />
                      <button className={quiet} aria-label={`Revoke session ${s.id}`}>
                        Revoke
                      </button>
                    </form>
                  ) : null}
                </Td>
              </tr>
            );
          })}
        </Table>
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Tools</h2>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          What agents can ask for. Credentials stay here: the proxy adds them, and an agent never sees one.
        </p>
        <Table
          head={["Tool", "What it does", "Address", "Credential"]}
          empty={tools.tools.length ? undefined : <Empty cols={4}>No tools registered yet.</Empty>}
        >
          {tools.tools.map((t) => (
            <tr key={t.id}>
              <Td className="font-mono">{t.name}</Td>
              <Td>{t.description}</Td>
              <Td className="break-all">{t.url}</Td>
              <Td>{t.hasCredential ? "stored, encrypted" : "none"}</Td>
            </tr>
          ))}
        </Table>
      </section>
    </div>
  );
}
