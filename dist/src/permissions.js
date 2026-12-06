import { forbidden, notFound } from './errors.js';
export const RANK = { owner: 50, admin: 40, editor: 30, contributor: 20, viewer: 10 };
/** Loads the caller's membership; strangers get 404 so private trees stay invisible. */
export async function membership(db, treeId, userId) {
    const { rows } = await db.query(`SELECT m.role, m.branch_root_id, t.require_approval
       FROM tree_members m JOIN trees t ON t.id = m.tree_id
      WHERE m.tree_id = $1 AND m.user_id = $2 AND t.deleted_at IS NULL`, [treeId, userId]);
    if (!rows[0])
        throw notFound('tree');
    return {
        treeId, userId,
        role: rows[0].role,
        branchRootId: rows[0].branch_root_id,
        requireApproval: rows[0].require_approval,
    };
}
export async function requireRole(db, treeId, userId, min) {
    const m = await membership(db, treeId, userId);
    if (RANK[m.role] < RANK[min])
        throw forbidden('insufficient_role');
    return m;
}
/**
 * Members limited to a branch may only touch persons inside it (descendants of
 * the branch root + their spouses). Every person a change touches must be in the
 * branch, or be a stand-alone person not yet linked to anyone. Otherwise linking
 * an outsider as a child or spouse would pull them into the branch and let the
 * member edit or delete people they were never given.
 * `requireSome`: the change must touch at least one person (e.g. a new person must
 * be added as someone's relative, not floating in the tree).
 */
export async function assertInBranch(db, m, personIds, opts = {}) {
    if (!m.branchRootId || m.role === 'owner')
        return;
    const ids = [...new Set(personIds.filter((x) => !!x))];
    if (ids.length === 0) {
        if (opts.requireSome)
            throw forbidden('outside_branch');
        return;
    }
    const { rows } = await db.query(`SELECT x FROM unnest($2::uuid[]) AS x
      WHERE x NOT IN (SELECT person_id FROM branch_person_ids($1, 10000))
        AND (EXISTS (SELECT 1 FROM parent_child pc WHERE pc.parent_id = x OR pc.child_id = x)
             OR EXISTS (SELECT 1 FROM unions u WHERE x IN (u.partner_a, u.partner_b)))`, [m.branchRootId, ids]);
    if (rows.length)
        throw forbidden('outside_branch');
}
/**
 * Decides whether a write applies now or becomes a change request for review.
 *  - owner / admin: always direct
 *  - editor: direct, except deletions when the tree requires approval ("important changes")
 *  - contributor: always a proposal
 *  - viewer: not allowed
 */
export function writeMode(m, op) {
    if (RANK[m.role] >= RANK.admin)
        return 'direct';
    if (m.role === 'editor')
        return m.requireApproval && op === 'delete' ? 'review' : 'direct';
    if (m.role === 'contributor')
        return 'review';
    throw forbidden('insufficient_role');
}
