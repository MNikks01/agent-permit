"use client";

import { useRouter } from "next/navigation";
import { useActionState, useEffect, type ReactNode } from "react";
import { type PolicyState, savePolicy } from "./actions";
import { EffectBadge } from "./ui";

export const input = "rounded-md border border-zinc-300 bg-transparent px-2 py-1 text-sm dark:border-zinc-700";
export const button =
  "rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900";
export const quiet = "rounded-md border border-zinc-300 px-3 py-1.5 text-sm font-medium disabled:opacity-50 dark:border-zinc-700";
const Field = ({ name, children }: { name: string; children: ReactNode }) => (
  <label className="flex flex-col gap-1 text-sm">
    {name}
    {children}
  </label>
);

/** Reloads the server-rendered page on an interval, so the queue stays current. */
export function AutoRefresh({ seconds }: { seconds: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return null;
}

export function PolicyForm({ source, version }: { source: string; version: number }) {
  const [state, action, pending] = useActionState<PolicyState, FormData>(savePolicy, { source, error: null, preview: null, published: 0 });
  const { preview } = state;
  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="basedOn" value={version} />
      <Field name="Policy">
        <textarea
          // React resets a form after its action runs; the key puts the submitted draft back.
          key={state.source}
          name="source"
          defaultValue={state.source}
          rows={14}
          spellCheck={false}
          maxLength={50_000}
          className={`${input} w-full font-mono leading-6`}
        />
      </Field>
      <div className="flex flex-wrap items-end gap-3">
        <button name="intent" value="preview" disabled={pending} className={quiet} formNoValidate>
          Preview
        </button>
        <Field name="Your name">
          <input name="by" required maxLength={100} className={`${input} w-48`} />
        </Field>
        <button name="intent" value="publish" disabled={pending} className={button}>
          Publish version {version + 1}
        </button>
        {state.published > 0 && !state.error && !preview ? (
          <span className="text-sm text-emerald-700">Version {version} is live</span>
        ) : null}
      </div>
      {state.error ? (
        <p role="alert" className="text-sm text-red-600">
          {state.error}
        </p>
      ) : null}
      {preview ? (
        <section className="space-y-4 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800" aria-label="Preview">
          {preview.review ? (
            <div className="space-y-2 text-sm">
              <h2 className="font-semibold">Claude&apos;s review</h2>
              <p>{preview.review.summary}</p>
              <ul className="list-disc space-y-1 pl-5 text-amber-800 dark:text-amber-300">
                {preview.review.concerns.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="space-y-2">
            <h2 className="text-sm font-semibold">What this draft means</h2>
            <RuleList rules={preview.rules} />
          </div>
          <div className="space-y-2 text-sm">
            <h2 className="font-semibold">
              {preview.changes.length === 0
                ? `No change for the last ${preview.comparedCalls} calls`
                : `Would change ${preview.changes.length} of the last ${preview.comparedCalls} calls`}
            </h2>
            <ul className="space-y-1">
              {preview.changes.slice(0, 10).map((c) => (
                <li key={c.call} className="flex flex-wrap items-center gap-2">
                  <span>
                    #{c.call} {c.agent} for {c.user}: <code>{c.tool}</code>
                  </span>
                  <EffectBadge effect={c.before} />
                  <span>now</span>
                  <EffectBadge effect={c.after} />
                </li>
              ))}
            </ul>
            {preview.changes.length > 10 ? <p className="text-zinc-500">and {preview.changes.length - 10} more</p> : null}
          </div>
        </section>
      ) : null}
    </form>
  );
}

export const RuleList = ({ rules }: { rules: { id: string; effect: "allow" | "approve" | "deny"; text: string }[] }) => (
  <ul className="space-y-2 text-sm">
    {rules.map((r) => (
      <li key={r.id} className="flex items-start gap-3">
        <span className="w-28 shrink-0">
          <EffectBadge effect={r.effect} />
        </span>
        <span>{r.text}</span>
      </li>
    ))}
    <li className="flex items-start gap-3 text-zinc-500">
      <span className="w-28 shrink-0">
        <EffectBadge effect="deny" />
      </span>
      <span>Everything else.</span>
    </li>
  </ul>
);
