import { AGENT_PERMISSIONS } from './store.js';

export const DEFAULT_OWNER_ID = 'local-user';

export const ACTION_PERMISSIONS = Object.freeze({
  read: 'read',
  search: 'search',
  list: 'read',
  history: 'read',
  related: 'read',
  create: 'create',
  update: 'update',
  append: 'update',
  archive: 'archive',
  delete: 'delete',
  change_visibility: 'update',
});

const PERMISSION_SET = new Set(AGENT_PERMISSIONS);

/**
 * Single-user/multi-agent memory policy. The implementation is intentionally
 * stateless: owner_id comes from the authenticated principal, never from a
 * request parameter. Future multi-user/tenant policies can replace this class
 * as long as they expose the same interface.
 */
export class MemoryPolicy {
  hasPermission(principal, permission) {
    if (!PERMISSION_SET.has(permission)) return false;
    const permissions = principal?.permissions;
    return permissions instanceof Set ? permissions.has(permission) : Array.isArray(permissions) && permissions.includes(permission);
  }

  _deny(reason) {
    return { allowed: false, reason };
  }

  _visible(principal, resource) {
    if (!principal?.ownerId || !principal?.agentId || !resource) return false;
    if (resource.ownerId !== principal.ownerId) return false;
    switch (resource.visibility) {
      case 'global':
        return true;
      case 'private':
        return resource.ownerAgentId === principal.agentId;
      case 'restricted':
        return resource.ownerAgentId === principal.agentId ||
          (Array.isArray(resource.allowedAgents) && resource.allowedAgents.includes(principal.agentId));
      default:
        return false;
    }
  }

  authorize(principal, action, resource = null) {
    const required = ACTION_PERMISSIONS[action];
    if (!required) return this._deny(`Unknown memory action: ${action}`);
    if (!principal?.ownerId || !principal?.agentId) return this._deny('Authenticated owner and agent are required');
    if (!this.hasPermission(principal, required)) {
      return this._deny(`Permission denied: "${required}" is required`);
    }

    if (action === 'search' || action === 'list') {
      return { allowed: true };
    }

    if (!resource) return this._deny(`A memory resource is required for action "${action}"`);
    if (resource.ownerId !== principal.ownerId) return this._deny('Memory belongs to another owner');

    if (action === 'create') {
      if (resource.ownerAgentId !== undefined && resource.ownerAgentId !== principal.agentId) {
        return this._deny('A memory must be owned by the authenticated agent');
      }
      return { allowed: true };
    }

    if (!this._visible(principal, resource)) {
      return this._deny('Memory is not visible to the current agent');
    }

    if (action === 'change_visibility') {
      if (resource.ownerAgentId !== principal.agentId) {
        return this._deny('Only the owning agent can change visibility or the restricted allowlist');
      }
      return { allowed: true };
    }

    return { allowed: true };
  }

  assertAllowed(principal, action, resource = null) {
    const decision = this.authorize(principal, action, resource);
    if (!decision.allowed) {
      const error = new Error(decision.reason);
      error.code = 'FORBIDDEN';
      throw error;
    }
    return true;
  }

  canChangeVisibility(principal, resource) {
    return this.authorize(principal, 'change_visibility', resource).allowed;
  }

  canSetAllowedAgents(principal, resource) {
    return this.canChangeVisibility(principal, resource);
  }

  /**
   * SQL predicate for search/list. The store only applies this opaque filter;
   * it does not know anything about users, visibility levels or tenants.
   */
  readFilter(principal, alias = 'm') {
    if (!principal?.ownerId || !principal?.agentId) {
      throw new Error('Authenticated owner and agent are required');
    }
    if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) {
      throw new Error(`Invalid SQL table alias: ${alias}`);
    }
    return {
      sql:
        `(${alias}.owner_id = ? AND (${alias}.visibility = 'global' OR ${alias}.owner_agent_id = ? ` +
        `OR (${alias}.visibility = 'restricted' AND EXISTS (SELECT 1 FROM json_each(${alias}.allowed_agents) WHERE value = ?))))`,
      params: [principal.ownerId, principal.agentId, principal.agentId],
    };
  }
}

export const defaultMemoryPolicy = new MemoryPolicy();
