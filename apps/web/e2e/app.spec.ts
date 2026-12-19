import { expect, test, type APIRequestContext } from "@playwright/test";

// Must be the web app's own key (WEB_API_KEY): the console shows only that workspace.
const API = process.env.API_URL ?? "http://localhost:3000";
const KEY = process.env.E2E_API_KEY;
const TOOLS = process.env.E2E_TOOLS_URL;
const run = Date.now();
const prefix = `e2e${run}`;

const send = (request: APIRequestContext, path: string, token: string, data: object = {}) =>
  request.post(`${API}${path}`, { headers: { authorization: `Bearer ${token}` }, data });

test.beforeAll(() => {
  test.skip(!KEY || !TOOLS, "E2E_API_KEY and E2E_TOOLS_URL not set");
});

test("a policy is published, an agent is held, a person approves, the call runs once, and the log verifies", async ({ page, request }) => {
  for (const tool of ["hris.get_leave_balance", "hris.update_salary"]) {
    const res = await send(request, "/v1/tools", KEY!, { name: `${prefix}.${tool}`, url: `${TOOLS}/${tool}` });
    expect(res.status()).toBe(201);
  }

  await page.goto("/policy");
  const editor = page.getByRole("textbox", { name: "Policy", exact: true });
  const policy = [
    `allow read: agent ${prefix}-* calls ${prefix}.hris.get_*`,
    `approve salary: agent ${prefix}-* for role hr-manager calls ${prefix}.hris.update_salary`,
  ].join("\n");
  await editor.fill("allow oops agent x calls y");
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "line 1" })).toContainText(`expected ":" after the rule name`);
  await expect(editor).toHaveValue("allow oops agent x calls y");
  await editor.fill(policy);
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.getByLabel("Preview").getByText(`needs a person's approval to call ${prefix}.hris.update_salary`)).toBeVisible();
  await page.getByLabel("Your name").fill("E2E Admin");
  await page.getByRole("button", { name: /^Publish version/ }).click();
  await expect(page.getByText(/^Version \d+ is live$/)).toBeVisible();

  const session = (await (
    await send(request, "/v1/sessions", KEY!, { agent: `${prefix}-bot`, user: `priya.${run}@example.com`, roles: ["hr-manager"] })
  ).json()) as { token: string };
  const read = await send(request, "/v1/agent/calls", session.token, {
    tool: `${prefix}.hris.get_leave_balance`,
    args: { employee: "E-1" },
  });
  expect(await read.json()).toMatchObject({ status: "succeeded", result: { casual: 4 } });
  const held = (await (
    await send(request, "/v1/agent/calls", session.token, {
      tool: `${prefix}.hris.update_salary`,
      args: { employee: "E-1", amount: 90000 },
    })
  ).json()) as { id: number; status: string };
  expect(held.status).toBe("pending_approval");

  await page.goto("/");
  await page
    .getByRole("table")
    .first()
    .getByRole("link", { name: `${prefix}.hris.update_salary` })
    .click();
  await page.waitForURL(`**/calls/${held.id}`);
  await expect(page.getByText('"amount": 90000')).toBeVisible();
  await expect(page.getByLabel("Your name")).toHaveCSS("border-top-style", "solid");
  await page.getByLabel("Your name").fill("E2E Manager");
  await page.getByLabel(/^Reason/).fill("Annual review");
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("E2E Manager: Annual review")).toBeVisible();

  expect((await send(request, `/v1/agent/calls/${held.id}/execute`, session.token)).status()).toBe(200);
  expect((await send(request, `/v1/agent/calls/${held.id}/execute`, session.token)).status()).toBe(409);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("succeeded");

  await page.goto("/access");
  await page
    .getByRole("row")
    .filter({ hasText: `priya.${run}@example.com` })
    .getByRole("button", { name: /Revoke/ })
    .click();
  await expect(page.getByRole("row").filter({ hasText: `priya.${run}@example.com` })).toContainText("revoked");
  expect((await send(request, "/v1/agent/calls", session.token, { tool: `${prefix}.hris.get_leave_balance` })).status()).toBe(401);

  await page.goto("/audit");
  await expect(page.getByRole("cell", { name: "approval.approved" }).first()).toBeVisible();
  await page.getByRole("link", { name: "Verify the log" }).click();
  await expect(page.getByText(/^Intact: \d+ events checked$/)).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Export (JSONL)" }).click()]);
  expect(download.suggestedFilename()).toBe("audit.jsonl");
});
