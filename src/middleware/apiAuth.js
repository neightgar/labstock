const prisma = require("../utils/prisma");

/**
 * API authentication middleware.
 * Accepts: X-API-Key header OR active session cookie.
 * On success: populates req.user (with workspaces) and req.apiUserId.
 *
 * Workspace resolution for API:
 *   - Admin: activeWorkspaceId = null (sees everything)
 *   - User:  ?workspaceId=<id> for a specific filter, ?workspaceId=all for all
 *            workspaces; absent defaults to the first membership. Editing is
 *            always limited to the user's member workspaces.
 */
async function apiAuth(req, res, next) {
  let user = null;

  // 1. Try X-API-Key header
  const apiKey = req.headers["x-api-key"];
  if (apiKey) {
    try {
      user = await prisma.user.findUnique({
        where: { apiKey },
        include: {
          workspaceMembers: { include: { workspace: true }, orderBy: { assignedAt: "asc" } },
        },
      });
    } catch (err) {
      console.error("[apiAuth] DB error:", err.message);
    }
    if (!user) {
      return res.status(401).json({
        success: false,
        error: { code: "INVALID_API_KEY", message: "Invalid API key" },
      });
    }

    // API keys exist for administrators only (they unlock every workspace)
    if (user.role !== "admin") {
      return res.status(403).json({
        success: false,
        error: { code: "API_KEY_ADMIN_ONLY", message: "API keys are available to administrators only" },
      });
    }
  }

  // 2. Try active session
  if (!user && req.session && req.session.userId) {
    try {
      user = await prisma.user.findUnique({
        where: { id: req.session.userId },
        include: {
          workspaceMembers: { include: { workspace: true }, orderBy: { assignedAt: "asc" } },
        },
      });
    } catch (err) {
      console.error("[apiAuth] DB error:", err.message);
    }
  }

  if (!user) {
    return res.status(401).json({
      success: false,
      error: { code: "UNAUTHORIZED", message: "Authentication required. Use X-API-Key header or a valid session." },
    });
  }

  // All workspaces are visible; edit access is limited by membership separately.
  const allWorkspaces = await prisma.workspace.findMany({ orderBy: { id: "asc" } });
  user.workspaces = allWorkspaces;
  user.memberWorkspaceIds = user.role === "admin"
    ? null
    : user.workspaceMembers.map((m) => m.workspaceId);

  // Resolve active workspace — honour ?workspaceId=query for API
  // (null means all workspaces; absent defaults to the user's first membership)
  let activeWorkspaceId = null;
  if (user.role !== "admin") {
    const rawWs = req.query.workspaceId;
    if (rawWs === "all" || rawWs === "0") {
      activeWorkspaceId = null;
    } else if (rawWs !== undefined && rawWs !== "") {
      const reqWsId = parseInt(rawWs, 10);
      const validReqWs = allWorkspaces.some((w) => w.id === reqWsId) ? reqWsId : null;
      activeWorkspaceId = validReqWs ?? user.memberWorkspaceIds[0] ?? null;
    } else {
      activeWorkspaceId = user.memberWorkspaceIds[0] ?? null;
    }
  }
  user.activeWorkspaceId = activeWorkspaceId;

  req.user      = user;
  req.apiUserId = user.id;
  return next();
}

module.exports = { apiAuth };
