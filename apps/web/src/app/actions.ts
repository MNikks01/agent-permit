"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { apiDelete, apiPost, Id, type Preview, PreviewSchema } from "@/lib/api";

const field = (form: FormData, name: string) => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};
/** Sends the person back to the page with the API's message, for forms that have no form state. */
const back = (path: string, error: string): never => redirect(`${path}?error=${encodeURIComponent(error.slice(0, 300))}`);

export async function decide(form: FormData): Promise<void> {
  const id = Id.parse(form.get("id"));
  const path = `/calls/${id}`;
  const res = await apiPost(`/v1/calls/${id}/decision`, {
    approve: field(form, "approve") === "true",
    by: field(form, "by"),
    reason: field(form, "reason"),
  });
  if (!res.ok) back(path, res.error);
  revalidatePath("/");
  redirect(path);
}

export interface PolicyState {
  source: string;
  error: string | null;
  preview: Preview | null;
  published: number;
}

/** One form, two buttons: preview shows what a draft means and changes; publish makes it live. */
export async function savePolicy(prev: PolicyState, form: FormData): Promise<PolicyState> {
  const source = field(form, "source");
  if (field(form, "intent") === "preview") {
    const res = await apiPost("/v1/policy/preview", { source, review: true });
    return res.ok
      ? { ...prev, source, error: null, preview: PreviewSchema.parse(res.data) }
      : { ...prev, source, error: res.error, preview: null };
  }
  const res = await apiPost("/v1/policy", { source, by: field(form, "by"), basedOn: Number(field(form, "basedOn")) });
  if (!res.ok) return { ...prev, source, error: res.error };
  revalidatePath("/policy");
  return { source, error: null, preview: null, published: prev.published + 1 };
}

export async function revokeSession(form: FormData): Promise<void> {
  const res = await apiDelete(`/v1/sessions/${Id.parse(form.get("id"))}`);
  if (!res.ok) back("/access", res.error);
  revalidatePath("/access");
  redirect("/access");
}
