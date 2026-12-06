import { assertChangeInBranch } from '../submit.js';
import { z } from 'zod';
import { pool, withTx } from '../db.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { membership, requireRole } from '../permissions.js';
import { applyChange, auditOnly, isChangeKind } from '../mutations.js';
import { userId } from '../app.js';
const treeParam = z.object({ treeId: z.string().uuid() });
const crParam = z.object({ treeId: z.string().uuid(), changeId: z.string().uuid() });
/** Review queue: contributor proposals wait here for the owner / admins. */
export default async function changeRoutes(app) {
    app.addHook('onRequest', app.authenticate);
    // Admins see everything; others see only their own proposals.
    app.get('/trees/:treeId/changes', async (req) => {
        const { treeId } = treeParam.parse(req.params);
        const q = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).default('pending') }).parse(req.query);
        const uid = userId(req);
        const m = await membership(pool, treeId, uid);
        const reviewer = m.role === 'owner' || m.role === 'admin';
        const { rows } = await pool.query(`SELECT r.*, u.display_name AS proposed_by_name
         FROM change_requests r JOIN users u ON u.id = r.proposed_by
        WHERE r.tree_id = $1 AND r.status = $2 AND ($3::boolean OR r.proposed_by = $4)
        ORDER BY r.created_at`, [treeId, q.status, reviewer, uid]);
        // Names of everyone a proposal mentions, so the queue reads "Delete Ali" rather than an id.
        const ids = new Set();
        for (const r of rows) {
            const p = r.payload ?? {};
            const link = p.link ?? {};
            for (const v of [r.entity_id, p.id, p.partnerA, p.partnerB, p.parentId, p.childId, link.spouseOf, link.parentOf, ...(link.childOf ?? [])]) {
                if (typeof v === 'string')
                    ids.add(v);
            }
        }
        const names = {};
        if (ids.size) {
            const { rows: ns } = await pool.query(`SELECT DISTINCT ON (n.person_id) n.person_id, n.full_name FROM person_names n
          JOIN persons p ON p.id = n.person_id AND p.tree_id = $1
         WHERE n.person_id = ANY($2::uuid[]) ORDER BY n.person_id, n.is_original DESC`, [treeId, [...ids]]);
            for (const n of ns)
                names[n.person_id] = n.full_name;
        }
        return rows.map((r) => ({ ...r, names }));
    });
    app.post('/trees/:treeId/changes/:changeId/approve', async (req) => {
        const p = crParam.parse(req.params);
        const b = z.object({ note: z.string().max(2000).optional() }).parse(req.body ?? {});
        const uid = userId(req);
        return withTx(async (c) => {
            const reviewer = await requireRole(c, p.treeId, uid, 'admin');
            const { rows } = await c.query(`SELECT * FROM change_requests WHERE id = $1 AND tree_id = $2 FOR UPDATE`, [p.changeId, p.treeId]);
            const cr = rows[0];
            if (!cr)
                throw notFound('change_request');
            if (cr.status !== 'pending')
                throw conflict('not_pending');
            if (!isChangeKind(cr.entity_type))
                throw badRequest('unknown_kind');
            // an admin limited to one branch can only approve changes inside it
            await assertChangeInBranch(c, reviewer, p.treeId, cr.entity_type, cr.payload);
            // Applied as the reviewer, linked to the request, so the audit log shows both people.
            const result = await applyChange(c, { treeId: p.treeId, actorId: uid, changeRequestId: cr.id }, cr.entity_type, cr.payload);
            await c.query(`UPDATE change_requests SET status = 'approved', reviewed_by = $2, reviewed_at = now(), review_note = $3 WHERE id = $1`, [cr.id, uid, b.note ?? null]);
            return { status: 'approved', result };
        });
    });
    app.post('/trees/:treeId/changes/:changeId/reject', async (req) => {
        const p = crParam.parse(req.params);
        const b = z.object({ note: z.string().max(2000).optional() }).parse(req.body ?? {});
        const uid = userId(req);
        return withTx(async (c) => {
            await requireRole(c, p.treeId, uid, 'admin');
            const { rows } = await c.query(`UPDATE change_requests SET status = 'rejected', reviewed_by = $3, reviewed_at = now(), review_note = $4
          WHERE id = $1 AND tree_id = $2 AND status = 'pending' RETURNING *`, [p.changeId, p.treeId, uid, b.note ?? null]);
            if (!rows[0])
                throw notFound('change_request');
            await auditOnly(c, { treeId: p.treeId, actorId: uid, changeRequestId: p.changeId }, 'change.reject', 'change_request', p.changeId, null, { note: b.note ?? null });
            return { status: 'rejected' };
        });
    });
    // The proposer can withdraw their own pending proposal.
    app.delete('/trees/:treeId/changes/:changeId', async (req) => {
        const p = crParam.parse(req.params);
        const uid = userId(req);
        const { rows } = await pool.query(`SELECT proposed_by, status FROM change_requests WHERE id = $1 AND tree_id = $2`, [p.changeId, p.treeId]);
        if (!rows[0])
            throw notFound('change_request');
        if (rows[0].proposed_by !== uid)
            throw forbidden();
        if (rows[0].status !== 'pending')
            throw conflict('not_pending');
        await pool.query(`UPDATE change_requests SET status = 'cancelled' WHERE id = $1`, [p.changeId]);
        return { status: 'cancelled' };
    });
}
