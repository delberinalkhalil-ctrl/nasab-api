import { z } from 'zod';
import { pool, withTx } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { membership, requireRole } from '../permissions.js';
import { auditOnly } from '../mutations.js';
import { userId } from '../app.js';
const locale = z.enum(['ar', 'tr', 'fa', 'ckb', 'kmr', 'hi', 'en', 'fr', 'de']);
const templates = z.enum(['royal_gold', 'emerald', 'midnight', 'aurora', 'sunset', 'modern_white', 'heritage', 'iznik', 'marble', 'carpet', 'olive', 'kids']);
const theme = z.object({
    template: templates,
    background: z.string().max(40).optional(),
    lineColor: z.string().max(40).optional(),
    cardShape: z.enum(['rounded', 'square', 'circle', 'leaf']).optional(),
    photoShape: z.enum(['circle', 'square']).optional(),
    nameSize: z.number().min(8).max(48).optional(),
    font: z.string().max(60).optional(),
    layout: z.enum(['vertical', 'horizontal', 'radial']).optional(),
    lineStyle: z.enum(['curved', 'straight']).optional(),
    cardStyle: z.enum(['card', 'medallion', 'compact']).optional(), // cards / round portraits / compact   // connector lines between generations
}).strict();
const id = z.object({ treeId: z.string().uuid() });
export default async function treeRoutes(app) {
    app.addHook('onRequest', app.authenticate);
    app.post('/trees', async (req, reply) => {
        const b = z.object({
            name: z.string().trim().min(1).max(200),
            description: z.string().max(5000).optional(),
            defaultLocale: locale.optional(),
            theme: theme.optional(),
        }).parse(req.body);
        const uid = userId(req);
        const tree = await withTx(async (c) => {
            // Free plan limits how many trees you OWN — never how many people a tree holds.
            const { rows: lim } = await c.query(`SELECT p.max_trees_owned,
                (SELECT count(*)::int FROM trees WHERE owner_id = $1 AND deleted_at IS NULL) AS owned
           FROM plans p
          WHERE p.code = coalesce((SELECT plan FROM subscriptions WHERE user_id = $1 AND status IN ('active','trialing')
                                   ORDER BY (plan = 'premium') DESC LIMIT 1), 'free')`, [uid]);
            if (lim[0].max_trees_owned !== null && lim[0].owned >= lim[0].max_trees_owned) {
                throw new AppError(402, 'tree_limit_reached');
            }
            const { rows } = await c.query(`INSERT INTO trees (name, description, owner_id, default_locale, theme)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`, [b.name, b.description ?? null, uid, b.defaultLocale ?? 'ar', JSON.stringify(b.theme ?? { template: 'royal_gold' })]);
            await c.query(`INSERT INTO tree_members (tree_id, user_id, role) VALUES ($1, $2, 'owner')`, [rows[0].id, uid]);
            await auditOnly(c, { treeId: rows[0].id, actorId: uid }, 'tree.create', 'tree', rows[0].id, null, rows[0]);
            return rows[0];
        });
        reply.status(201);
        return tree;
    });
    app.get('/trees', async (req) => {
        const { rows } = await pool.query(`SELECT t.id, t.name, t.description, t.privacy, t.default_locale, t.theme, t.root_person_id,
              m.role, t.updated_at,
              (SELECT count(*)::int FROM persons p WHERE p.tree_id = t.id AND p.deleted_at IS NULL) AS person_count,
              (SELECT count(*)::int FROM tree_members x WHERE x.tree_id = t.id) AS member_count,
              (SELECT count(*)::int FROM change_requests r WHERE r.tree_id = t.id AND r.status = 'pending') AS pending_changes
         FROM tree_members m JOIN trees t ON t.id = m.tree_id
        WHERE m.user_id = $1 AND t.deleted_at IS NULL
        ORDER BY t.updated_at DESC`, [userId(req)]);
        return rows;
    });
    app.get('/trees/:treeId', async (req) => {
        const { treeId } = id.parse(req.params);
        const m = await membership(pool, treeId, userId(req));
        const { rows } = await pool.query(`SELECT t.*, (SELECT count(*)::int FROM persons p WHERE p.tree_id = t.id AND p.deleted_at IS NULL) AS person_count
         FROM trees t WHERE t.id = $1`, [treeId]);
        return { ...rows[0], my_role: m.role, my_branch_root_id: m.branchRootId };
    });
    app.patch('/trees/:treeId', async (req) => {
        const { treeId } = id.parse(req.params);
        const b = z.object({
            name: z.string().trim().min(1).max(200).optional(),
            description: z.string().max(5000).nullish(),
            privacy: z.enum(['private', 'members_link', 'public']).optional(),
            defaultLocale: locale.optional(),
            rootPersonId: z.string().uuid().nullish(),
            requireApproval: z.boolean().optional(),
            theme: theme.optional(),
        }).parse(req.body);
        const uid = userId(req);
        // Privacy and the approval rule are owner decisions; the rest is admin+.
        const needsOwner = b.privacy !== undefined || b.requireApproval !== undefined;
        await requireRole(pool, treeId, uid, needsOwner ? 'owner' : 'admin');
        return withTx(async (c) => {
            if (b.rootPersonId) {
                const r = await c.query(`SELECT 1 FROM persons WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL`, [b.rootPersonId, treeId]);
                if (!r.rows[0])
                    throw notFound('person');
            }
            const { rows: before } = await c.query(`SELECT * FROM trees WHERE id = $1`, [treeId]);
            const { rows } = await c.query(`UPDATE trees SET
            name = coalesce($2, name),
            description = CASE WHEN $3::boolean THEN $4 ELSE description END,
            privacy = coalesce($5, privacy),
            default_locale = coalesce($6, default_locale),
            root_person_id = CASE WHEN $7::boolean THEN $8::uuid ELSE root_person_id END,
            require_approval = coalesce($9, require_approval),
            theme = coalesce($10, theme)
          WHERE id = $1 RETURNING *`, [treeId, b.name ?? null, b.description !== undefined, b.description ?? null, b.privacy ?? null,
                b.defaultLocale ?? null, b.rootPersonId !== undefined, b.rootPersonId ?? null,
                b.requireApproval ?? null, b.theme ? JSON.stringify(b.theme) : null]);
            await auditOnly(c, { treeId, actorId: uid }, 'tree.update', 'tree', treeId, before[0], rows[0]);
            return rows[0];
        });
    });
    app.delete('/trees/:treeId', async (req) => {
        const { treeId } = id.parse(req.params);
        const uid = userId(req);
        await requireRole(pool, treeId, uid, 'owner');
        await withTx(async (c) => {
            await c.query(`UPDATE trees SET deleted_at = now() WHERE id = $1`, [treeId]);
            await auditOnly(c, { treeId, actorId: uid }, 'tree.delete', 'tree', treeId, null, null);
        });
        return { ok: true };
    });
    // Full export of a family's data (privacy requirement). Admin+ only.
    app.get('/trees/:treeId/export', async (req, reply) => {
        const { treeId } = id.parse(req.params);
        await requireRole(pool, treeId, userId(req), 'admin');
        const q = (sql) => pool.query(sql, [treeId]).then((r) => r.rows);
        const [tree] = await q(`SELECT * FROM trees WHERE id = $1`);
        const data = {
            format: 'nasab-export', version: 1, exportedAt: new Date().toISOString(),
            tree,
            persons: await q(`SELECT * FROM persons WHERE tree_id = $1 AND deleted_at IS NULL`),
            names: await q(`SELECT n.* FROM person_names n JOIN persons p ON p.id = n.person_id WHERE p.tree_id = $1 AND p.deleted_at IS NULL`),
            unions: await q(`SELECT * FROM unions WHERE tree_id = $1`),
            parentChild: await q(`SELECT * FROM parent_child WHERE tree_id = $1`),
            places: await q(`SELECT * FROM places WHERE tree_id = $1`),
            events: await q(`SELECT * FROM events WHERE tree_id = $1`),
            media: await q(`SELECT id, kind, mime_type, size_bytes, title, description, taken_date, storage_key FROM media WHERE tree_id = $1 AND deleted_at IS NULL`),
            personMedia: await q(`SELECT pm.* FROM person_media pm JOIN persons p ON p.id = pm.person_id WHERE p.tree_id = $1`),
        };
        reply.header('content-disposition', `attachment; filename="nasab-${treeId}.json"`);
        return data;
    });
    // Audit log: who added / changed / deleted what.
    app.get('/trees/:treeId/audit', async (req) => {
        const { treeId } = id.parse(req.params);
        const q = z.object({
            entityId: z.string().uuid().optional(),
            before: z.coerce.number().int().optional(), // cursor: audit id
            limit: z.coerce.number().int().min(1).max(200).default(50),
        }).parse(req.query);
        await requireRole(pool, treeId, userId(req), 'editor');
        const { rows } = await pool.query(`SELECT a.id, a.action, a.entity_type, a.entity_id, a.before, a.after, a.change_request_id, a.created_at,
              a.actor_id, u.display_name AS actor_name
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
        WHERE a.tree_id = $1 AND ($2::uuid IS NULL OR a.entity_id = $2)
          AND ($3::bigint IS NULL OR a.id < $3)
        ORDER BY a.id DESC LIMIT $4`, [treeId, q.entityId ?? null, q.before ?? null, q.limit]);
        return { items: rows, nextCursor: rows.length === q.limit ? rows[rows.length - 1].id : null };
    });
}
