import { expect, test } from "@playwright/test";
import { connectAs } from "./connect-as";

/**
 * Administration E2E.
 *
 * Before this screen existed, the only way to add a person to a deployed system was to
 * run a CLI on the server. What this checks is not "the screen renders" but **whether a
 * change started in the browser reaches the DB and comes back to the screen**.
 */

test.describe("Administration", () => {
  test("invites a Registry administrator without carrying over an organization", async ({ page }) => {
    await connectAs(page, "Operator A");
    await page.goto("/w/admin");
    await page.getByText("Invite a person", { exact: true }).click();
    const panel = page.getByTestId("admin-invitations");
    const email = `registry-admin-${Date.now()}@example.test`;
    await panel.getByLabel("Email address").fill(email);
    const organization = panel.getByRole("combobox", { name: "Organisation", exact: true });
    await organization.selectOption({ index: 1 });
    await panel.getByLabel("Invitation role").selectOption("administrator");
    await expect(organization).toHaveCount(0);
    const send = panel.getByRole("button", { name: "Send invitation" });
    await expect(send).toBeDisabled();
    await panel.getByLabel("How did you verify").fill("Confirmed operator identity");
    const request = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith("/admin/invitations"));
    await send.click();
    expect((await request).postDataJSON()).not.toHaveProperty("organizationId");
    await expect(panel.getByTestId("invitation-list")).toContainText(email);
    await page.reload();
    await page.getByText("Invite a person", { exact: true }).click();
    await expect(panel.getByTestId("invitation-list")).toContainText(email);
  });

  test("adds a person without the CLI and sees them in the list", async ({ page }) => {
    const name = `Added in browser ${Date.now()}`;
    await connectAs(page, "Operator A");
    await page.goto("/w/admin");

    await page.locator("summary").filter({ hasText: /^Add a person without sign-in$/ }).click();
    await page.getByRole("textbox", { name: "Name" }).fill(name);
    await page.getByRole("button", { name: "Add person" }).click();

    await expect(page.getByTestId("admin-subjects")).toContainText(name);
    // Created with neither wallet nor role. Each is a separate, deliberate step.
    await expect(page.getByTestId("admin-subjects").locator("tr", { hasText: name })).toContainText("cannot sign in");
  });

  test("an administrator approves their own role proposal", async ({ page }) => {
    const name = `Grant target ${Date.now()}`;
    await connectAs(page, "Operator A");
    await page.goto("/w/admin");

    await page.locator("summary").filter({ hasText: /^Add a person without sign-in$/ }).click();
    await page.getByRole("textbox", { name: "Name" }).fill(name);
    await page.getByRole("button", { name: "Add person" }).click();
    await expect(page.getByTestId("admin-subjects")).toContainText(name);

    const row = page.getByTestId("admin-subjects").locator("tr", { hasText: name });
    await row.getByRole("button", { name: "Propose role" }).click();
    const role = page.getByRole("combobox", { name: "Role", exact: true });
    const organization = page.getByLabel("Organization", { exact: true });
    await role.selectOption("project_member");
    await organization.selectOption({ index: 1 });
    await role.selectOption("administrator");
    await expect(organization).toHaveCount(0);
    await role.selectOption("reviewer");
    await expect(organization).toHaveValue("");
    await page.getByRole("textbox", { name: "Why" }).fill("Handles evidence registration");
    await page.getByRole("button", { name: "Propose", exact: true }).click();

    await page.locator("summary").filter({ hasText: /^Role approvals/ }).click();
    const proposal = page.getByTestId("admin-role-grants").locator("tr", { hasText: name });
    await proposal.getByRole("button", { name: "Approve" }).click();
    await expect(row).toContainText("reviewer");
    await expect(proposal).toHaveCount(0);
  });

  test("sets a person's assurance level only with what was checked, and attaches no wallet", async ({ page }) => {
    // The level is the person's (WP5): an admin no longer attaches a key to someone else's
    // account. Setting it is a choice, and the choice needs a stated basis.
    const name = `Assurance target ${Date.now()}`;
    await connectAs(page, "Operator A");
    await page.goto("/w/admin");

    await page.locator("summary").filter({ hasText: /^Add a person without sign-in$/ }).click();
    await page.getByRole("textbox", { name: "Name" }).fill(name);
    await page.getByRole("button", { name: "Add person" }).click();
    const row = page.getByTestId("admin-subjects").locator("tr", { hasText: name });
    await expect(row).toBeVisible();
    await expect(row.getByRole("button", { name: "Bind wallet" })).toHaveCount(0);

    await row.getByRole("button", { name: "Set assurance" }).click();
    await page.getByRole("combobox", { name: "Assurance level" }).selectOption("high_assurance");

    // No stated basis, no change.
    const set = page.getByRole("button", { name: "Set level", exact: true });
    await expect(set).toBeDisabled();
    await page
      .getByRole("textbox", { name: "What you checked (required)" })
      .fill("ID document checked in person");
    await expect(set).toBeEnabled();
    await set.click();

    await expect(row.getByTestId("subject-assurance")).toHaveText("high_assurance");
  });

  test("an administrator can reject their own revocation proposal", async ({ page }) => {
    await connectAs(page, "Operator A");
    await page.goto("/w/admin");

    // Reject the proposal so the seeded voter retains their role on a retry.
    const row = page.getByTestId("admin-subjects").locator("tr", { hasText: "Voter A" });
    await expect(row).toContainText("project_member");

    // The seed runs once per run and CI retries once. On a retry the first attempt's proposal
    // is already open, and the row shows that instead of the button.
    const propose = row.getByRole("button", { name: "Propose revocation" });
    if ((await propose.count()) > 0) {
      await propose.click();
      await page.getByLabel("Revocation reason").selectOption("duty_change");
      await page.getByRole("textbox", { name: "What changed" }).fill("No longer votes for the protocol");
      await page.getByRole("button", { name: "Submit revocation" }).click();
    }

    await expect(row).toContainText("revocation pending");
    await page.locator("summary").filter({ hasText: /^Role approvals/ }).click();
    const revocations = page.getByTestId("admin-role-revocations");
    const pending = revocations.locator("tr", { hasText: "Voter A" });
    await pending.getByRole("button", { name: "Reject" }).click();
    await expect(pending).toHaveCount(0);
    await expect(row).toContainText("project_member");
  });

  test("the last approver cannot propose revoking their own role", async ({ page }) => {
    await connectAs(page, "Operator A");
    await page.goto("/w/admin");

    // Operator A is the only Registry-wide approver. Revoking that role would leave the Registry
    // recoverable only through the bootstrap CLI, so the server refuses the proposal.
    const row = page.getByTestId("admin-subjects").locator("tr", { hasText: "Operator A" });
    await row.getByRole("button", { name: "Propose revocation" }).click();
    await page.getByRole("textbox", { name: "What changed" }).fill("Stepping down");
    await page.getByRole("button", { name: "Submit revocation" }).click();

    await expect(page.getByTestId("error-notice")).toContainText("ROLE_REVOCATION_LAST_APPROVER");
    await expect(row).not.toContainText("revocation pending");
  });

  test("without admin permission, access is blocked with a reason", async ({ page }) => {
    await connectAs(page, "Steward A");
    await page.goto("/w/admin");

    await expect(page.getByTestId("error-notice")).toContainText("AUTHORIZATION_DENIED");
  });
});
