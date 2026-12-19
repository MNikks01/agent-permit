import type { Metadata } from "next";
import { PolicyForm, RuleList } from "@/app/forms";
import { NeedsKey } from "@/app/ui";
import { apiGet, configured, PolicySchema, PolicyVersionsSchema } from "@/lib/api";
import { when } from "@/lib/format";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Policy" };

const EXAMPLE = `# who (agent, role), what (tools, arguments), when (days, hours)
allow read-leave: agent hr-* calls hris.get_*
approve salary-change: agent hr-* for role hr-manager calls hris.update_salary
deny big-raise: agent any calls hris.update_salary if args.amount > 500000
`;

export default async function PolicyPage() {
  if (!configured()) return <NeedsKey />;
  const [policy, history] = await Promise.all([
    apiGet("/v1/policy", PolicySchema),
    apiGet("/v1/policy/versions?limit=20", PolicyVersionsSchema),
  ]);
  if (!policy || !history) return null;
  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <h1 className="text-3xl font-semibold tracking-tight">Policy</h1>
        <p className="max-w-2xl text-zinc-600 dark:text-zinc-400">
          Deny beats approve, and approve beats allow. A call no rule covers is denied. Preview a draft to see which recent calls it would
          have changed.
        </p>
        <PolicyForm source={policy.version === 0 ? EXAMPLE : policy.source} version={policy.version} />
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">{policy.version === 0 ? "Live now: no policy" : `Live now: version ${policy.version}`}</h2>
        <RuleList rules={policy.rules} />
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Versions</h2>
        <ul className="space-y-2 text-sm">
          {history.versions.map((v) => (
            <li key={v.version}>
              <details>
                <summary className="cursor-pointer">
                  Version {v.version} by {v.createdBy}, {when(v.createdAt)}
                </summary>
                <pre className="mt-2 overflow-x-auto rounded-lg bg-zinc-50 p-4 dark:bg-zinc-900">{v.source}</pre>
              </details>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
