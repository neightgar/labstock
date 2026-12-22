/**
 * Workspace access helpers.
 *
 * Read access follows the selected workspace filter (`activeWorkspaceId`,
 * null = all workspaces). Edit/create/delete access is limited to workspaces
 * the user is a member of; administrators may edit everything.
 */

/** IDs of the workspaces a regular user belongs to. */
function memberWorkspaceIds(user) {
  if (!user) return [];
  if (Array.isArray(user.memberWorkspaceIds)) return user.memberWorkspaceIds.map(Number).filter(Number.isInteger);
  if (Array.isArray(user.workspaceMembers)) {
    return [...new Set(user.workspaceMembers.map((m) => Number(m.workspaceId)).filter(Number.isInteger))];
  }
  return [];
}

/** Can the user edit records that belong to this workspace? */
function canEditWorkspace(user, workspaceId) {
  if (!user || user.role === "admin") return true;
  const id = Number(workspaceId);
  if (!Number.isInteger(id) || id <= 0) return false;
  return memberWorkspaceIds(user).includes(id);
}

/** WHERE clause for read queries: selected workspace, or all when none selected. */
function readWorkspaceWhere(user) {
  if (!user) return {};
  const id = Number(user.activeWorkspaceId);
  return Number.isInteger(id) && id > 0 ? { workspaceId: id } : {};
}

/** WHERE clause for bulk mutations: only workspaces the user may edit. */
function editWorkspaceWhere(user) {
  if (!user || user.role === "admin") return {};
  const ids = memberWorkspaceIds(user);
  if (ids.length === 0) return { workspaceId: -1 };
  if (ids.length === 1) return { workspaceId: ids[0] };
  return { workspaceId: { in: ids } };
}

/** Workspace id for a new record: own active workspace for users. */
function resolveCreateWorkspaceId(data, user) {
  const requested = data?.workspaceId ? Number(data.workspaceId) : null;

  if (!user || user.role === "admin") {
    if (Number.isInteger(requested) && requested > 0) return requested;
    const active = Number(user?.activeWorkspaceId);
    if (Number.isInteger(active) && active > 0) return active;
    return 1;
  }

  if (Number.isInteger(requested) && requested > 0 && canEditWorkspace(user, requested)) {
    return requested;
  }
  const active = Number(user.activeWorkspaceId);
  if (Number.isInteger(active) && active > 0 && canEditWorkspace(user, active)) {
    return active;
  }
  const first = memberWorkspaceIds(user)[0];
  if (!first) {
    const err = new Error("No workspace assigned");
    err.status = 403;
    throw err;
  }
  return first;
}

/** Throw 403 unless the user may edit the given record. */
function assertEditAccess(item, user) {
  if (!item) return;
  if (canEditWorkspace(user, item.workspaceId)) return;
  const err = new Error("Access denied");
  err.status = 403;
  throw err;
}

module.exports = {
  memberWorkspaceIds,
  canEditWorkspace,
  readWorkspaceWhere,
  editWorkspaceWhere,
  resolveCreateWorkspaceId,
  assertEditAccess,
};
