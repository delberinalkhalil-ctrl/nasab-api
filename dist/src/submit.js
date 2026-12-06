import { withTx } from './db.js';
import { assertInBranch, membership, writeMode } from './permissions.js';
import { applyChange, parsePayload, touchedPersons } from './mutations.js';
const OP = {
    'person.create': 'create', 'person.update': 'update', 'person.delete': 'delete', 'person.restore': 'update',
    'union.create': 'create', 'union.delete': 'delete',
    'parent_child.create': 'create', 'parent_child.delete': 'delete',
    'children.order': 'update',
};
function entityId(kind, p) {
    if (kind === 'person.update' || kind === 'person.delete' || kind === 'person.restore' || kind === 'union.delete')
        return p.id;
    if (kind.startsWith('parent_child'))
        return p.childId;
    if (kind === 'children.order')
        return p.parentId;
    return null;
}
/** Branch rules for one change; used when it is made and again when a reviewer approves it. */
export async function assertChangeInBranch(c, m, treeId, kind, p) {
    let touched = touchedPersons(kind, p);
    if (kind === 'union.delete') {
        // the payload only names the union; branch rules apply to the two partners
        const u = await c.query(`SELECT partner_a, partner_b FROM unions WHERE id = $1 AND tree_id = $2`, [p.id, treeId]);
        touched = u.rows[0] ? [u.rows[0].partner_a, u.rows[0].partner_b] : [];
    }
    await assertInBranch(c, m, touched, { requireSome: kind === 'person.create' || kind === 'union.delete' });
}
/**
 * Single entry point for tree writes: applies directly or files a change
 * request for the owner/admins to approve, depending on the caller's role.
 */
export async function submitChange(treeId, actorId, kind, payload, note) {
    const p = parsePayload(kind, payload); // validate early, even for proposals
    return withTx(async (c) => {
        const m = await membership(c, treeId, actorId);
        const mode = writeMode(m, OP[kind]);
        await assertChangeInBranch(c, m, treeId, kind, p);
        if (mode === 'direct') {
            return { status: 'applied', result: await applyChange(c, { treeId, actorId }, kind, p) };
        }
        const { rows } = await c.query(`INSERT INTO change_requests (tree_id, proposed_by, entity_type, entity_id, operation, payload, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [treeId, actorId, kind, entityId(kind, p), OP[kind], JSON.stringify(p), note ?? null]);
        return { status: 'pending', changeRequestId: rows[0].id };
    });
}
