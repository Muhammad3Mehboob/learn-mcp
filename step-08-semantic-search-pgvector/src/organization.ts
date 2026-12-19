import { z } from "zod";
import {
  getOrgAdapter,
  type OrganizationOptions,
} from "better-auth/plugins/organization";
import { SafeToolError } from "./safety";
import type { TenantContext } from "./tenant";

// ============================================================================
// Company and membership operations through Better Auth's organization adapter
// ============================================================================
// The organization plugin's HTTP endpoints expect a signed-in browser session.
// MCP tools carry the connector's OAuth token instead, so the admin tools call
// the plugin's database adapter directly after checking the caller's current
// admin role from the verified TenantContext. Invitation acceptance is a
// signed-in browser page and enforces session, verified email and matching
// invitation email itself. The server sends no email.

export interface OrgMemberRecord {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
  createdAt?: Date | string;
  user?: {
    id: string;
    name?: string;
    email?: string;
    image?: string | null;
  };
}

export interface OrgInvitationRecord {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: string | Date;
  createdAt?: string | Date;
  inviterId: string;
}

export interface OrgOrganizationRecord {
  id: string;
  name: string;
  slug: string;
}

// The subset of Better Auth's organization adapter this server calls. The
// real adapter is attached in resolveOrgAdapter; tests supply an in-memory
// fake of the same shape.
export interface OrgAdapter {
  findMemberByOrgId(data: {
    userId: string;
    organizationId: string;
  }): Promise<OrgMemberRecord | null>;
  findMemberByEmail(data: {
    email: string;
    organizationId: string;
  }): Promise<OrgMemberRecord | null>;
  findPendingInvitation(data: {
    email: string;
    organizationId: string;
  }): Promise<OrgInvitationRecord[]>;
  createInvitation(data: {
    invitation: {
      email: string;
      role: string;
      organizationId: string;
      teamIds: string[];
    };
    user: { id: string };
  }): Promise<OrgInvitationRecord>;
  createMember(data: {
    userId: string;
    organizationId: string;
    role: string;
    createdAt: Date;
  }): Promise<OrgMemberRecord>;
  findInvitationById(id: string): Promise<OrgInvitationRecord | null>;
  updateInvitation(data: {
    invitationId: string;
    status: string;
    fromStatus?: string;
  }): Promise<OrgInvitationRecord | null>;
  deleteMember(data: {
    memberId: string;
    organizationId: string;
    userId: string;
  }): Promise<unknown>;
  findOrganizationById(id: string): Promise<OrgOrganizationRecord | null>;
}

type OrgAdapterContext = Parameters<typeof getOrgAdapter>[0];

/**
 * Wrap the organization adapter from a Better Auth instance. Better Auth types
 * its adapter generically from the plugin options, so narrow it once to the
 * structural OrgAdapter used here.
 */
export async function resolveOrgAdapter(auth: {
  $context: Promise<unknown>;
}): Promise<OrgAdapter> {
  const context = await auth.$context;
  const adapter = getOrgAdapter<OrganizationOptions>(
    context as OrgAdapterContext
  );
  return adapter as unknown as OrgAdapter;
}

// ---------------------------------------------------------------------------
// Tool inputs
// ---------------------------------------------------------------------------

export const InviteMemberInput = z
  .object({
    email: z
      .string()
      .trim()
      .min(3)
      .max(320)
      .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Enter a valid email address.")
      .transform((value) => value.toLowerCase())
      .describe("Email address of the person to invite."),
    role: z
      .enum(["member", "admin"])
      .describe("Role the invited person will have in this company."),
  })
  .strict();

export const RemoveMemberInput = z
  .object({
    target_user_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe("User ID of the member to remove from your company."),
  })
  .strict();

export type InviteMemberArgs = z.infer<typeof InviteMemberInput>;
export type RemoveMemberArgs = z.infer<typeof RemoveMemberInput>;

// ---------------------------------------------------------------------------
// list_my_companies
// ---------------------------------------------------------------------------

export interface CompanyMembership {
  organizationId: string;
  name: string;
  role: string;
}

export async function listCompaniesForUser(
  db: D1Database,
  userId: string
): Promise<CompanyMembership[]> {
  const res = await db
    .prepare(
      `select o.id as organizationId, o.name as name, m.role as role
       from member m
       join organization o on o.id = m.organizationId
       where m.userId = ?
       order by o.name, o.id`
    )
    .bind(userId)
    .all<{ organizationId: string; name: string; role: string }>();

  return res.results.map((row) => ({
    organizationId: String(row.organizationId),
    name: String(row.name),
    role: String(row.role),
  }));
}

// ---------------------------------------------------------------------------
// invite_member and remove_member
// ---------------------------------------------------------------------------

export interface InviteMemberResult {
  invitationId: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  acceptUrl: string;
}

function toIsoDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
    return String(value);
  }
  return "";
}

export async function inviteMember(
  tenant: TenantContext,
  adapter: OrgAdapter,
  input: InviteMemberArgs,
  baseURL: string
): Promise<InviteMemberResult> {
  if (tenant.role !== "admin") {
    throw new SafeToolError(
      "Forbidden: invite_member requires the admin role."
    );
  }

  const email = input.email.trim().toLowerCase();
  const organizationId = tenant.orgId;

  const existingMember = await adapter.findMemberByEmail({
    email,
    organizationId,
  });
  if (existingMember) {
    throw new SafeToolError(`'${email}' is already a member of this company.`);
  }

  const pending = await adapter.findPendingInvitation({ email, organizationId });
  if (pending.length > 0) {
    throw new SafeToolError(
      `An invitation for '${email}' is already pending for this company.`
    );
  }

  const invitation = await adapter.createInvitation({
    invitation: {
      email,
      role: input.role,
      organizationId,
      teamIds: [],
    },
    user: { id: tenant.userId },
  });

  if (!invitation || typeof invitation.id !== "string" || !invitation.id) {
    throw new SafeToolError("The invitation could not be created.");
  }

  const base = baseURL.replace(/\/+$/, "");
  return {
    invitationId: invitation.id,
    email: String(invitation.email ?? email).toLowerCase(),
    role: String(invitation.role ?? input.role),
    status: String(invitation.status ?? "pending"),
    expiresAt: toIsoDate(invitation.expiresAt),
    acceptUrl: `${base}/accept-invitation?id=${encodeURIComponent(invitation.id)}`,
  };
}

export interface RemoveMemberResult {
  removed: true;
  userId: string;
  role: string;
}

export async function removeMember(
  tenant: TenantContext,
  adapter: OrgAdapter,
  db: D1Database,
  targetUserId: string
): Promise<RemoveMemberResult> {
  if (tenant.role !== "admin") {
    throw new SafeToolError(
      "Forbidden: remove_member requires the admin role."
    );
  }
  if (targetUserId === tenant.userId) {
    throw new SafeToolError(
      "You cannot remove your own membership. Another admin must remove it."
    );
  }

  // Scope the target lookup to the verified company so a user ID belonging to
  // another company looks exactly like a missing one.
  const target = await adapter.findMemberByOrgId({
    userId: targetUserId,
    organizationId: tenant.orgId,
  });
  if (!target) {
    throw new SafeToolError(
      `User '${targetUserId}' is not a member of this company.`
    );
  }

  if (target.role === "admin") {
    const countRes = await db
      .prepare(
        "SELECT COUNT(*) AS count FROM member WHERE organizationId = ? AND role = 'admin'"
      )
      .bind(tenant.orgId)
      .first<{ count: number }>();
    if (Number(countRes?.count ?? 0) <= 1) {
      throw new SafeToolError("Cannot remove the last admin of this company.");
    }
  }

  await adapter.deleteMember({
    memberId: target.id,
    organizationId: tenant.orgId,
    userId: targetUserId,
  });

  return { removed: true, userId: targetUserId, role: target.role };
}

// ---------------------------------------------------------------------------
// /accept-invitation: signed-in browser acceptance
// ---------------------------------------------------------------------------

export interface InvitationUser {
  id: string;
  email: string;
  emailVerified: boolean;
}

export type InvitationPreview =
  | {
      ok: true;
      invitation: OrgInvitationRecord;
      organizationName: string;
    }
  | { ok: false; status: number; message: string };

function isExpired(value: string | Date): boolean {
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isNaN(time) || time <= Date.now();
}

/**
 * Validate that the signed-in user may see and accept an invitation. The
 * server sends no email, so these checks replace the link-only flow:
 * - the user must be signed in and have a verified email;
 * - the invitation must exist, be pending and unexpired;
 * - the verified account email must match the invited email exactly
 *   (case-insensitive).
 */
export async function previewInvitationForUser(
  adapter: OrgAdapter,
  user: InvitationUser,
  invitationId: string
): Promise<InvitationPreview> {
  const id = invitationId.trim();
  if (!id) {
    return { ok: false, status: 400, message: "Missing invitation ID." };
  }
  if (!user.emailVerified) {
    return {
      ok: false,
      status: 403,
      message: "Verify your email address before accepting an invitation.",
    };
  }

  const invitation = await adapter.findInvitationById(id);
  if (
    !invitation ||
    invitation.status !== "pending" ||
    isExpired(invitation.expiresAt)
  ) {
    return {
      ok: false,
      status: 400,
      message: "This invitation is not valid, has expired, or was already used.",
    };
  }

  if (
    invitation.email.trim().toLowerCase() !==
    user.email.trim().toLowerCase()
  ) {
    return {
      ok: false,
      status: 403,
      message: "This invitation is for a different email address.",
    };
  }

  const organization = await adapter.findOrganizationById(
    invitation.organizationId
  );
  if (!organization) {
    return {
      ok: false,
      status: 400,
      message: "The company for this invitation no longer exists.",
    };
  }

  return { ok: true, invitation, organizationName: organization.name };
}

export interface AcceptedInvitation {
  organizationId: string;
  organizationName: string;
  role: "admin" | "member";
  memberId: string;
}

export type AcceptInvitationOutcome =
  | { ok: true; accepted: AcceptedInvitation }
  | { ok: false; status: number; message: string };

export async function acceptInvitationForUser(
  adapter: OrgAdapter,
  user: InvitationUser,
  invitationId: string
): Promise<AcceptInvitationOutcome> {
  const preview = await previewInvitationForUser(adapter, user, invitationId);
  if (!preview.ok) return preview;

  const { invitation, organizationName } = preview;
  const existing = await adapter.findMemberByOrgId({
    userId: user.id,
    organizationId: invitation.organizationId,
  });
  if (existing) {
    return {
      ok: false,
      status: 409,
      message: "You are already a member of this company.",
    };
  }

  const role: "admin" | "member" =
    invitation.role === "admin" ? "admin" : "member";

  const accepted = await adapter.updateInvitation({
    invitationId: invitation.id,
    status: "accepted",
    fromStatus: "pending",
  });
  if (!accepted) {
    return {
      ok: false,
      status: 409,
      message: "This invitation is not valid, has expired, or was already used.",
    };
  }

  let member: OrgMemberRecord;
  try {
    member = await adapter.createMember({
      userId: user.id,
      organizationId: invitation.organizationId,
      role,
      createdAt: new Date(),
    });
  } catch (err) {
    // If creating the membership fails, put the invitation back so the user
    // can try again; the membership row was not created.
    try {
      await adapter.updateInvitation({
        invitationId: invitation.id,
        status: "pending",
        fromStatus: "accepted",
      });
    } catch {
      // Preserve the original failure.
    }
    throw err;
  }

  return {
    ok: true,
    accepted: {
      organizationId: invitation.organizationId,
      organizationName,
      role,
      memberId: member.id,
    },
  };
}

// ---------------------------------------------------------------------------
// HTML pages for /accept-invitation
// ---------------------------------------------------------------------------

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

interface MessagePageOptions {
  title: string;
  heading: string;
  message: string;
  linkHref?: string;
  linkLabel?: string;
}

const PAGE_STYLES = `
    :root {
      --paper: #fafaf9;
      --surface: #ffffff;
      --ink: #0f172a;
      --muted: #64748b;
      --brand: #1e3a8a;
      --brand-hover: #1e40af;
      --accent: #d97706;
      --border: #e2e8f0;
      --error: #b91c1c;
      --radius: 0.5rem;
      --shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      min-height: 100%;
      background: var(--paper);
      color: var(--ink);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      line-height: 1.5;
    }
    body { display: flex; align-items: center; justify-content: center; padding: 1.5rem; }
    main {
      width: 100%;
      max-width: 28rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      padding: 1.75rem;
    }
    .brand {
      font-size: 0.75rem;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--accent);
      margin-bottom: 0.5rem;
    }
    h1 { font-size: 1.375rem; font-weight: 700; margin-bottom: 0.75rem; }
    p { color: var(--muted); margin-bottom: 1rem; }
    dl { display: grid; gap: 0.5rem; margin: 1rem 0 1.25rem; }
    dt { font-size: 0.75rem; font-weight: 600; color: var(--muted); }
    dd { font-weight: 600; overflow-wrap: anywhere; }
    .error { color: var(--error); }
    button, .link-button {
      display: inline-block;
      width: 100%;
      text-align: center;
      background: var(--brand);
      color: #ffffff;
      border: 0;
      border-radius: var(--radius);
      padding: 0.75rem 1rem;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
    }
    button:hover, .link-button:hover { background: var(--brand-hover); }
`;

function renderPage(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)} · Stockroom MCP</title>
  <style>${PAGE_STYLES}  </style>
</head>
<body>
  <main>
    <div class="brand">Stockroom</div>
    ${body}
  </main>
</body>
</html>`;
}

export function renderInvitationMessagePage(options: MessagePageOptions): string {
  const isError = !options.linkHref;
  const link = options.linkHref
    ? `<a class="link-button" href="${escapeHtml(options.linkHref)}">${escapeHtml(options.linkLabel ?? "Continue")}</a>`
    : "";
  return renderPage(
    options.title,
    `<h1>${escapeHtml(options.heading)}</h1>
    <p${isError ? ' class="error"' : ""}>${escapeHtml(options.message)}</p>
    ${link}`
  );
}

export function renderInvitationConfirmPage(options: {
  invitationId: string;
  organizationName: string;
  role: string;
  email: string;
  signedInEmail: string;
}): string {
  return renderPage(
    "Accept invitation",
    `<h1>Accept invitation</h1>
    <p>You have been invited to join this company on Stockroom. Accepting adds your signed-in account as a member.</p>
    <dl>
      <dt>Company</dt>
      <dd>${escapeHtml(options.organizationName)}</dd>
      <dt>Role</dt>
      <dd>${escapeHtml(options.role)}</dd>
      <dt>Invited email</dt>
      <dd>${escapeHtml(options.email)}</dd>
      <dt>Signed in as</dt>
      <dd>${escapeHtml(options.signedInEmail)}</dd>
    </dl>
    <form method="POST" action="/accept-invitation">
      <input type="hidden" name="invitationId" value="${escapeHtml(options.invitationId)}">
      <button type="submit">Accept invitation</button>
    </form>`
  );
}

export function renderInvitationAcceptedPage(options: {
  organizationName: string;
  role: string;
}): string {
  return renderPage(
    "Invitation accepted",
    `<h1>Invitation accepted</h1>
    <p>You are now a <strong>${escapeHtml(options.role)}</strong> of <strong>${escapeHtml(options.organizationName)}</strong>.</p>
    <p>Reconnect the MCP server and choose this company to use its tools. No email confirmation is sent by the server.</p>`
  );
}
