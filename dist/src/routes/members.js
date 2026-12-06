import { z } from 'zod';
import { pool, withTx } from '../db.js';
import { config } from '../config.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { RANK, assertInBranch, membership, requireRole } from '../permissions.js';
import { auditOnly } from '../mutations.js';
import { randomToken, sha256 } from '../auth/tokens.js';
import { userId } from '../app.js';
const assignable = z.enum(['admin', 'editor', 'contributor', 'viewer']);
const treeParam = z.object({ treeId: z.string().uuid() });
const memberParam = z.object({ treeId: z.string().uuid(), userId: z.string().uuid() });
/** An actor may only grant roles strictly below their own. */
function canGrant(actor, role) {
    return RANK[actor] > RANK[role];
}
export default async function memberRoutes(app) {
    // ---------------------------------------------------------- members
    app.get('/trees/:treeId/members', { onRequest: app.authenticate }, async (req) => {
        const { treeId } = treeParam.parse(req.params);
        await membership(pool, treeId, userId(req));
        const { rows } = await pool.query(`SELECT m.user_id, u.display_name, u.avatar_url, m.role, m.branch_root_id, m.linked_person_id, m.joined_at
         FROM tree_members m JOIN users u ON u.id = m.user_id
        WHERE m.tree_id = $1 ORDER BY role_rank(m.role) DESC, m.joined_at`, [treeId]);
        return rows;
    });
    app.patch('/trees/:treeId/members/:userId', { onRequest: app.authenticate }, async (req) => {
        const p = memberParam.parse(req.params);
        const b = z.object({
            role: assignable.optional(),
            branchRootId: z.string().uuid().nullish(),
            linkedPersonId: z.string().uuid().nullish(),
        }).parse(req.body);
        const uid = userId(req);
        return withTx(async (c) => {
            const actor = await membership(c, p.treeId, uid);
            const { rows: t } = await c.query(`SELECT * FROM tree_members WHERE tree_id = $1 AND user_id = $2 FOR UPDATE`, [p.treeId, p.userId]);
            if (!t[0])
                throw notFound('member');
            const self = p.userId === uid;
            // Anyone may set their own "this is me" person; everything else needs authority over the target.
            const onlyLinkingSelf = self && b.role === undefined && b.branchRootId === undefined;
            if (!onlyLinkingSelf) {
                if (!canGrant(actor.role, t[0].role))
                    throw forbidden('insufficient_role');
                if (b.role && !canGrant(actor.role, b.role))
                    throw forbidden('insufficient_role');
            }
            for (const pid of [b.branchRootId, b.linkedPersonId]) {
                if (pid) {
                    const r = await c.query(`SELECT 1 FROM persons WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL`, [pid, p.treeId]);
                    if (!r.rows[0])
                        throw notFound('person');
                }
            }
            const { rows } = await c.query(`UPDATE tree_members SET role = coalesce($3, role),
                branch_root_id = CASE WHEN $4::boolean THEN $5::uuid ELSE branch_root_id END,
                linked_person_id = CASE WHEN $6::boolean THEN $7::uuid ELSE linked_person_id END
          WHERE tree_id = $1 AND user_id = $2 RETURNING *`, [p.treeId, p.userId, b.role ?? null, b.branchRootId !== undefined, b.branchRootId ?? null,
                b.linkedPersonId !== undefined, b.linkedPersonId ?? null]);
            await auditOnly(c, { treeId: p.treeId, actorId: uid }, 'member.update', 'member', p.userId, t[0], rows[0]);
            return rows[0];
        });
    });
    // Remove a member, or leave the tree yourself.
    app.delete('/trees/:treeId/members/:userId', { onRequest: app.authenticate }, async (req) => {
        const p = memberParam.parse(req.params);
        const uid = userId(req);
        return withTx(async (c) => {
            const actor = await membership(c, p.treeId, uid);
            const { rows: t } = await c.query(`SELECT * FROM tree_members WHERE tree_id = $1 AND user_id = $2`, [p.treeId, p.userId]);
            if (!t[0])
                throw notFound('member');
            if (t[0].role === 'owner')
                throw badRequest('owner_cannot_leave'); // transfer first
            if (p.userId !== uid && !canGrant(actor.role, t[0].role))
                throw forbidden('insufficient_role');
            await c.query(`DELETE FROM tree_members WHERE tree_id = $1 AND user_id = $2`, [p.treeId, p.userId]);
            await auditOnly(c, { treeId: p.treeId, actorId: uid }, 'member.remove', 'member', p.userId, t[0], null);
            return { ok: true };
        });
    });
    app.post('/trees/:treeId/transfer-ownership', { onRequest: app.authenticate }, async (req) => {
        const { treeId } = treeParam.parse(req.params);
        const b = z.object({ newOwnerId: z.string().uuid() }).parse(req.body);
        const uid = userId(req);
        return withTx(async (c) => {
            await requireRole(c, treeId, uid, 'owner');
            if (b.newOwnerId === uid)
                throw badRequest('already_owner');
            const t = await c.query(`SELECT 1 FROM tree_members WHERE tree_id = $1 AND user_id = $2`, [treeId, b.newOwnerId]);
            if (!t.rows[0])
                throw notFound('member');
            await c.query(`UPDATE tree_members SET role = 'admin' WHERE tree_id = $1 AND user_id = $2`, [treeId, uid]);
            await c.query(`UPDATE tree_members SET role = 'owner', branch_root_id = NULL WHERE tree_id = $1 AND user_id = $2`, [treeId, b.newOwnerId]);
            await c.query(`UPDATE trees SET owner_id = $2 WHERE id = $1`, [treeId, b.newOwnerId]);
            await auditOnly(c, { treeId, actorId: uid }, 'tree.transfer_ownership', 'tree', treeId, { owner: uid }, { owner: b.newOwnerId });
            return { ok: true };
        });
    });
    // ---------------------------------------------------------- invitations
    // One endpoint for all channels. The app turns `url` into a QR code,
    // shares it to WhatsApp via `whatsappUrl`, or the server emails it.
    app.post('/trees/:treeId/invitations', { onRequest: app.authenticate }, async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        const b = z.object({
            role: assignable.default('viewer'),
            channel: z.enum(['link', 'email', 'qr', 'whatsapp']).default('link'),
            email: z.string().email().optional(),
            maxUses: z.number().int().min(1).max(500).default(1),
            expiresInDays: z.number().int().min(1).max(90).default(14),
            branchRootId: z.string().uuid().optional(),
            message: z.string().max(500).optional(),
        }).parse(req.body);
        if (b.channel === 'email' && !b.email)
            throw badRequest('email_required');
        const uid = userId(req);
        const actor = await requireRole(pool, treeId, uid, 'admin');
        if (!canGrant(actor.role, b.role))
            throw forbidden('insufficient_role');
        // Branch-scoped admins can only invite into their own branch.
        if (b.branchRootId) {
            const r = await pool.query(`SELECT 1 FROM persons WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL`, [b.branchRootId, treeId]);
            if (!r.rows[0])
                throw notFound('person');
            await assertInBranch(pool, actor, [b.branchRootId]);
        }
        const branchRootId = b.branchRootId ?? actor.branchRootId ?? null;
        const token = randomToken(24);
        const inv = await withTx(async (c) => {
            const { rows } = await c.query(`INSERT INTO invitations (tree_id, token_hash, role, channel, email, branch_root_id, max_uses, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(days => $8), $9)
         RETURNING id, role, channel, email, max_uses, expires_at`, [treeId, sha256(token), b.role, b.channel, b.email?.toLowerCase() ?? null, branchRootId, b.maxUses, b.expiresInDays, uid]);
            await auditOnly(c, { treeId, actorId: uid }, 'invitation.create', 'invitation', rows[0].id, null, rows[0]);
            return rows[0];
        });
        const url = `${config.appUrl}/join/${token}`;
        const { rows: t } = await pool.query(`SELECT name FROM trees WHERE id = $1`, [treeId]);
        const text = `${b.message ?? t[0].name}\n${url}`;
        // TODO(phase 5): when channel = 'email', hand off to the mail service here.
        reply.status(201);
        return { ...inv, token, url, qrPayload: url, whatsappUrl: `https://wa.me/?text=${encodeURIComponent(text)}` };
    });
    app.get('/trees/:treeId/invitations', { onRequest: app.authenticate }, async (req) => {
        const { treeId } = treeParam.parse(req.params);
        await requireRole(pool, treeId, userId(req), 'admin');
        const { rows } = await pool.query(`SELECT i.id, i.role, i.channel, i.email, i.max_uses, i.uses, i.expires_at, i.revoked_at, i.created_at,
              u.display_name AS created_by_name
         FROM invitations i JOIN users u ON u.id = i.created_by
        WHERE i.tree_id = $1 ORDER BY i.created_at DESC`, [treeId]);
        return rows;
    });
    app.delete('/trees/:treeId/invitations/:invitationId', { onRequest: app.authenticate }, async (req) => {
        const p = z.object({ treeId: z.string().uuid(), invitationId: z.string().uuid() }).parse(req.params);
        await requireRole(pool, p.treeId, userId(req), 'admin');
        const { rowCount } = await pool.query(`UPDATE invitations SET revoked_at = now() WHERE id = $1 AND tree_id = $2 AND revoked_at IS NULL`, [p.invitationId, p.treeId]);
        if (!rowCount)
            throw notFound('invitation');
        return { ok: true };
    });
    // Public preview so the join screen can show "You're invited to the X family tree".
    app.get('/invitations/:token', async (req) => {
        const { token } = z.object({ token: z.string().min(10).max(100) }).parse(req.params);
        const { rows } = await pool.query(`SELECT t.name AS tree_name, i.role, i.expires_at, u.display_name AS invited_by
         FROM invitations i JOIN trees t ON t.id = i.tree_id JOIN users u ON u.id = i.created_by
        WHERE i.token_hash = $1 AND i.revoked_at IS NULL AND i.expires_at > now()
          AND i.uses < i.max_uses AND t.deleted_at IS NULL`, [sha256(token)]);
        if (!rows[0])
            throw notFound('invitation');
        return rows[0];
    });
    app.post('/invitations/:token/accept', { onRequest: app.authenticate }, async (req) => {
        const { token } = z.object({ token: z.string().min(10).max(100) }).parse(req.params);
        const uid = userId(req);
        return withTx(async (c) => {
            const { rows } = await c.query(`SELECT i.* FROM invitations i JOIN trees t ON t.id = i.tree_id
          WHERE i.token_hash = $1 AND i.revoked_at IS NULL AND i.expires_at > now()
            AND i.uses < i.max_uses AND t.deleted_at IS NULL
          FOR UPDATE OF i`, [sha256(token)]);
            const inv = rows[0];
            if (!inv)
                throw notFound('invitation');
            if (inv.email) {
                const u = await c.query(`SELECT email, email_verified FROM users WHERE id = $1`, [uid]);
                if (String(u.rows[0]?.email ?? '').toLowerCase() !== String(inv.email).toLowerCase()) {
                    throw forbidden('invitation_for_other_email');
                }
                // Anyone can type any address when registering: an invite sent to an address only
                // works for someone who has proved they own it (e.g. signed in with Google).
                if (!u.rows[0]?.email_verified)
                    throw forbidden('email_not_verified');
            }
            const existing = await c.query(`SELECT role FROM tree_members WHERE tree_id = $1 AND user_id = $2`, [inv.tree_id, uid]);
            if (existing.rows[0]) {
                // Already a member: never downgrade, upgrade if the invite grants more.
                if (RANK[inv.role] > RANK[existing.rows[0].role]) {
                    await c.query(`UPDATE tree_members SET role = $3 WHERE tree_id = $1 AND user_id = $2`, [inv.tree_id, uid, inv.role]);
                }
            }
            else {
                await c.query(`INSERT INTO tree_members (tree_id, user_id, role, branch_root_id, invited_by) VALUES ($1,$2,$3,$4,$5)`, [inv.tree_id, uid, inv.role, inv.branch_root_id, inv.created_by]);
            }
            await c.query(`UPDATE invitations SET uses = uses + 1 WHERE id = $1`, [inv.id]);
            await auditOnly(c, { treeId: inv.tree_id, actorId: uid }, 'member.join', 'member', uid, null, { role: inv.role, invitation: inv.id });
            return { treeId: inv.tree_id, role: existing.rows[0] && RANK[existing.rows[0].role] >= RANK[inv.role] ? existing.rows[0].role : inv.role };
        });
    });
}
