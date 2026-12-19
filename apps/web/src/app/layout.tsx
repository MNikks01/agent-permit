import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Agent Permit", template: "%s · Agent Permit" },
  description: "What AI agents may do in your HR and IT tools: policy, approvals and an audit log.",
};

const nav = "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="font-sans">
        <header className="border-b border-zinc-200 dark:border-zinc-800">
          <nav className="mx-auto flex max-w-6xl items-center gap-6 px-4 py-4 text-sm">
            <Link href="/" className="font-semibold">
              Agent Permit
            </Link>
            <Link href="/" className={nav}>
              Approvals
            </Link>
            <Link href="/policy" className={nav}>
              Policy
            </Link>
            <Link href="/audit" className={nav}>
              Audit log
            </Link>
            <Link href="/access" className={nav}>
              Tools and sessions
            </Link>
          </nav>
        </header>
        <main className="mx-auto max-w-6xl px-4 py-8">{children}</main>
      </body>
    </html>
  );
}
