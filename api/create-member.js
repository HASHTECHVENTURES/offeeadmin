/**
 * Vercel serverless function: POST /api/create-member
 * Creates or links a user and adds them to the workspace. Requires SUPABASE_SERVICE_ROLE_KEY.
 * Set in Vercel: VITE_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY
 */
import { createClient } from "@supabase/supabase-js";

const DEFAULT_ROLES = [
  { name: "Admin", slug: "admin", can_access_admin_panel: true, can_manage_okrs: false, can_manage_key_results: false, dashboard_type: "my" },
  { name: "CEO", slug: "ceo", can_access_admin_panel: false, can_manage_okrs: true, can_manage_key_results: true, dashboard_type: "ceo" },
  { name: "Leader", slug: "leader", can_access_admin_panel: false, can_manage_okrs: false, can_manage_key_results: false, dashboard_type: "my" },
  { name: "HR", slug: "hr", can_access_admin_panel: false, can_manage_okrs: false, can_manage_key_results: false, dashboard_type: "my" },
  { name: "Member", slug: "member", can_access_admin_panel: false, can_manage_okrs: false, can_manage_key_results: false, dashboard_type: "my" },
];

async function ensureDefaultRoles(supabaseClient, workspaceId) {
  const now = new Date().toISOString();
  for (const r of DEFAULT_ROLES) {
    const { error } = await supabaseClient
      .from("roles")
      .upsert(
        {
          workspace_id: workspaceId,
          name: r.name,
          slug: r.slug,
          can_access_admin_panel: r.can_access_admin_panel,
          can_manage_okrs: r.can_manage_okrs,
          can_manage_key_results: r.can_manage_key_results,
          dashboard_type: r.dashboard_type,
          updated_at: now,
        },
        { onConflict: "workspace_id,slug" }
      );
    if (error) return error.message;
  }
  return null;
}

function json(res, status, data) {
  res.setHeader("Content-Type", "application/json");
  res.status(status).end(JSON.stringify(data));
}

function getBody(req) {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) return req.body;
  if (typeof req.body === "string") return req.body ? JSON.parse(req.body) : {};
  return {};
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  if (req.method !== "POST") {
    return json(res, 405, { error: "Method not allowed" });
  }

  const url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    return json(res, 500, { error: "Server missing Supabase config (VITE_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)" });
  }

  let data = {};
  try {
    data = getBody(req);
  } catch (e) {
    return json(res, 400, { error: "Invalid JSON body" });
  }

  try {
    const supabase = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { email, full_name, designation, password, workspace_id, role_id, role_slug } = data;
    if (!email || typeof email !== "string" || !email.trim()) {
      return json(res, 400, { error: "email is required" });
    }
    const passwordVal = (password && typeof password === "string") ? password : "";
    const wsId = (workspace_id && String(workspace_id).trim()) || null;
    if (!wsId) {
      return json(res, 400, { error: "workspace_id is required" });
    }

    const { data: wsRow, error: wsErr } = await supabase.from("workspaces").select("id").eq("id", wsId).maybeSingle();
    if (wsErr || !wsRow?.id) {
      const msg = wsErr?.message || "Workspace not found. Use a valid workspace_id from your workspace list.";
      return json(res, 400, { error: msg });
    }

    const fullNameVal = (full_name && String(full_name).trim()) || null;
    const designationVal = (designation && String(designation).trim()) || null;
    const emailNorm = email.trim().toLowerCase();
    let uid = null;
    let existingUserEmail = null;

    const { data: profileRow } = await supabase.from("profiles").select("id").eq("email", emailNorm).maybeSingle();
    if (profileRow?.id) {
      uid = profileRow.id;
      existingUserEmail = emailNorm;
    }

    if (!uid) {
      if (!passwordVal || passwordVal.length < 6) {
        return json(res, 400, { error: "Password is required for new users (min 6 characters)" });
      }
      const { data: userData, error: authErr } = await supabase.auth.admin.createUser({
        email: emailNorm,
        password: passwordVal,
        email_confirm: true,
        user_metadata: { full_name: fullNameVal, designation: designationVal },
      });
      if (authErr) {
        if (authErr.message && /already|registered|exists/i.test(authErr.message)) {
          const { data: listData } = await supabase.auth.admin.listUsers({ perPage: 1000 });
          const existing = listData?.users?.find((u) => (u.email || "").toLowerCase() === emailNorm);
          if (existing?.id) {
            uid = existing.id;
            existingUserEmail = existing.email;
          }
        }
        if (!uid) {
          return json(res, 400, { error: authErr.message || "Failed to create user" });
        }
      } else {
        uid = userData?.user?.id;
        existingUserEmail = userData?.user?.email;
        if (!uid) {
          return json(res, 500, { error: "User created but no id returned" });
        }
      }
    }

    const emailForProfile = existingUserEmail || emailNorm;
    const now = new Date().toISOString();
    const profilePayload = {
      id: uid,
      email: emailForProfile,
      full_name: fullNameVal || emailForProfile?.split("@")[0] || null,
      role: "member",
      updated_at: now,
    };
    const { error: profileErr } = await supabase.from("profiles").upsert(profilePayload, { onConflict: "id" });
    if (profileErr) {
      return json(res, 500, { error: profileErr.message || "Failed to save profile" });
    }
    if (designationVal) {
      await supabase.from("profiles").update({ leader_title: designationVal, updated_at: now }).eq("id", uid);
    }

    let resolvedRoleId = null;
    if (role_id && typeof role_id === "string" && role_id.trim()) {
      const { data: roleRow } = await supabase
        .from("roles")
        .select("id")
        .eq("id", role_id.trim())
        .eq("workspace_id", wsId)
        .maybeSingle();
      if (roleRow?.id) resolvedRoleId = roleRow.id;
    }
    if (!resolvedRoleId && role_slug && typeof role_slug === "string" && role_slug.trim()) {
      const err = await ensureDefaultRoles(supabase, wsId);
      if (err) return json(res, 500, { error: err });
      const { data: roleBySlug } = await supabase
        .from("roles")
        .select("id")
        .eq("workspace_id", wsId)
        .eq("slug", role_slug.trim().toLowerCase())
        .maybeSingle();
      if (roleBySlug?.id) resolvedRoleId = roleBySlug.id;
    }
    const clientSentRole = (role_id && String(role_id).trim()) || (role_slug && String(role_slug).trim());
    if (!resolvedRoleId) {
      const err = await ensureDefaultRoles(supabase, wsId);
      if (err) return json(res, 500, { error: err });
      const { data: memberRole } = await supabase
        .from("roles")
        .select("id")
        .eq("workspace_id", wsId)
        .eq("slug", "member")
        .limit(1);
      resolvedRoleId = memberRole?.[0]?.id ?? null;
    }
    if (clientSentRole && !resolvedRoleId) {
      return json(res, 400, { error: "Could not resolve the selected role. Check that the workspace has roles." });
    }

    const { error: memberErr } = await supabase.from("workspace_members").upsert(
      {
        workspace_id: wsId,
        user_id: uid,
        role: "member",
        status: "active",
        role_id: resolvedRoleId,
        updated_at: now,
      },
      { onConflict: "workspace_id,user_id" }
    );
    if (memberErr) {
      return json(res, 500, { error: memberErr.message || "Failed to add member to workspace" });
    }
    return json(res, 200, { ok: true, user_id: uid, email: emailForProfile });
  } catch (err) {
    console.error("create-member error:", err);
    return json(res, 500, { error: err?.message || "A server error has occurred" });
  }
}
