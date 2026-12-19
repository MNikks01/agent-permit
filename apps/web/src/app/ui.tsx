import type { ReactNode } from "react";
import type { CallStatus } from "@/lib/api";

/** Shared table pieces, so every page's tables look the same. */
export function Table({ head, children, empty }: { head: ReactNode[]; children: ReactNode; empty?: ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
      <table className="w-full text-left text-sm">
        <thead className="bg-zinc-50 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
          <tr>
            {head.map((h, i) => (
              <th key={i} className="px-4 py-3 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">{empty ?? children}</tbody>
      </table>
    </div>
  );
}

export const Td = ({ children, className = "" }: { children: ReactNode; className?: string }) => (
  <td className={`px-4 py-3 align-top ${className}`}>{children}</td>
);

export function Empty({ cols, children }: { cols: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={cols} className="px-4 py-8 text-center text-zinc-500">
        {children}
      </td>
    </tr>
  );
}

const tones = {
  good: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  bad: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  neutral: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  warn: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300",
};
export const Badge = ({ tone, children }: { tone: keyof typeof tones; children: ReactNode }) => (
  <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${tones[tone]}`}>{children}</span>
);

/** A 4xx message passed back from a one-button form through ?error=. React escapes it. */
export function ErrorNote({ error }: { error: string | string[] | undefined }) {
  const text = Array.isArray(error) ? error[0] : error;
  return text ? <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">{text}</p> : null;
}

export const NeedsKey = () => (
  <p className="text-zinc-600">Set WEB_API_KEY to the workspace&apos;s admin key (node dist/keys.js web) and restart the web app.</p>
);

type Tone = keyof typeof tones;
const STATUS: Record<CallStatus, Tone> = {
  succeeded: "good",
  approved: "good",
  pending_approval: "warn",
  executing: "warn",
  denied: "bad",
  rejected: "bad",
  failed: "bad",
  unknown: "warn",
  expired: "neutral",
};
export const statusTone = (s: CallStatus): Tone => STATUS[s];
export const EffectBadge = ({ effect }: { effect: "allow" | "approve" | "deny" }) => (
  <Badge tone={effect === "allow" ? "good" : effect === "deny" ? "bad" : "warn"}>{effect === "approve" ? "needs approval" : effect}</Badge>
);
