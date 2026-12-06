import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { AppError, badRequest, notFound } from './errors.js';
// ---------------------------------------------------------------- schemas
const uuid = z.string().uuid();
const precision = z.enum(['day', 'month', 'year', 'about', 'before', 'after']);
const dateInput = z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    precision: precision.default('day'),
}).nullable();
const nameInput = z.object({
    lang: z.string().min(2).max(15),
    givenName: z.string().trim().min(1).max(200),
    familyName: z.string().trim().max(200).nullish(),
    nickname: z.string().trim().max(200).nullish(),
    isOriginal: z.boolean().optional(),
});
const personFields = {
    sex: z.enum(['male', 'female', 'unknown']).optional(),
    birth: dateInput.optional(),
    death: dateInput.optional(),
    isLiving: z.boolean().optional(),
    birthPlaceId: uuid.nullish(),
    deathPlaceId: uuid.nullish(),
    residencePlaceId: uuid.nullish(),
    occupation: z.string().max(300).nullish(),
    bio: z.string().max(20000).nullish(),
    photoMediaId: uuid.nullish(),
    isMemorial: z.boolean().optional(),
};
export const schemas = {
    'person.create': z.object({
        ...personFields,
        names: z.array(nameInput).min(1).max(20),
        // Optionally link the new person in the same step.
        link: z.object({
            childOfUnion: uuid.optional(), // child of a couple
            childOf: z.array(uuid).max(2).optional(), // child of 1-2 parents
            spouseOf: uuid.optional(),
            parentOf: uuid.optional(),
            relation: z.enum(['biological', 'adoptive', 'step', 'foster', 'guardian', 'unknown']).optional(),
        }).optional(),
    }),
    'person.update': z.object({
        id: uuid,
        ...personFields,
        names: z.array(nameInput).max(20).optional(), // upsert by lang
        removeNameLangs: z.array(z.string()).optional(),
    }),
    // withDescendants: also remove the person's whole branch (children, grandchildren, their spouses).
    'person.delete': z.object({ id: uuid, withDescendants: z.boolean().default(false) }),
    'person.restore': z.object({ id: uuid }),
    'union.create': z.object({
        partnerA: uuid,
        partnerB: uuid,
        type: z.enum(['marriage', 'engagement', 'partnership', 'unknown']).default('marriage'),
        start: dateInput.optional(),
        end: dateInput.optional(),
        endReason: z.enum(['divorce', 'death', 'annulment', 'separation', 'other']).nullish(),
        sortOrder: z.number().int().min(0).max(100).optional(),
    }),
    'union.delete': z.object({ id: uuid }),
    'parent_child.create': z.object({
        parentId: uuid,
        childId: uuid,
        relation: z.enum(['biological', 'adoptive', 'step', 'foster', 'guardian', 'unknown']).default('biological'),
        unionId: uuid.nullish(),
        birthOrder: z.number().int().min(0).max(1000).nullish(),
    }),
    'parent_child.delete': z.object({ parentId: uuid, childId: uuid }),
    // Oldest first. Sets the order shown in the tree when birth dates are missing or wrong.
    'children.order': z.object({ parentId: uuid, childIds: z.array(uuid).min(1).max(300) }),
};
export const isChangeKind = (k) => k in schemas;
export function parsePayload(kind, payload) {
    const r = schemas[kind].safeParse(payload);
    if (!r.success)
        throw badRequest('invalid_payload', r.error.flatten());
    return r.data;
}
/** Person ids a change touches — used for branch-scope checks. */
export function touchedPersons(kind, p) {
    switch (kind) {
        case 'person.create':
            return p.link ? [p.link.spouseOf, p.link.parentOf, ...(p.link.childOf ?? [])].filter(Boolean) : [];
        case 'person.update':
        case 'person.delete':
        case 'person.restore': return [p.id];
        case 'union.create': return [p.partnerA, p.partnerB];
        case 'parent_child.create':
        case 'parent_child.delete': return [p.parentId, p.childId];
        case 'children.order': return [p.parentId, ...p.childIds];
        default: return [];
    }
}
async function audit(c, ctx, action, entityType, entityId, before, after) {
    await c.query(`INSERT INTO audit_log (tree_id, actor_id, action, entity_type, entity_id, before, after, change_request_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [ctx.treeId, ctx.actorId, action, entityType, entityId,
        before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after),
        ctx.changeRequestId ?? null]);
}
export async function personSnapshot(c, treeId, id) {
    const { rows } = await c.query(`SELECT p.*, coalesce(json_agg(n ORDER BY n.is_original DESC, n.lang) FILTER (WHERE n.id IS NOT NULL), '[]') AS names
       FROM persons p LEFT JOIN person_names n ON n.person_id = p.id
      WHERE p.id = $1 AND p.tree_id = $2 AND p.deleted_at IS NULL
      GROUP BY p.id`, [id, treeId]);
    return rows[0] ?? null;
}
async function assertPersonsInTree(c, treeId, ids) {
    const uniq = [...new Set(ids)];
    const { rows } = await c.query(`SELECT count(*)::int AS n FROM persons WHERE id = ANY($1::uuid[]) AND tree_id = $2 AND deleted_at IS NULL`, [uniq, treeId]);
    if (rows[0].n !== uniq.length)
        throw notFound('person');
}
async function assertPlacesInTree(c, treeId, ids) {
    const uniq = [...new Set(ids.filter((x) => !!x))];
    if (!uniq.length)
        return;
    const { rows } = await c.query(`SELECT count(*)::int AS n FROM places WHERE id = ANY($1::uuid[]) AND tree_id = $2`, [uniq, treeId]);
    if (rows[0].n !== uniq.length)
        throw notFound('place');
}
async function assertMediaInTree(c, treeId, id) {
    if (!id)
        return;
    const { rows } = await c.query(`SELECT 1 FROM media WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL`, [id, treeId]);
    if (!rows[0])
        throw notFound('media');
}
function normalizeNames(names, requireOriginal) {
    const langs = new Set();
    for (const n of names) {
        if (langs.has(n.lang))
            throw badRequest('duplicate_name_lang');
        langs.add(n.lang);
    }
    const originals = names.filter((n) => n.isOriginal).length;
    if (originals > 1)
        throw badRequest('multiple_original_names');
    if (requireOriginal && originals === 0)
        names[0] = { ...names[0], isOriginal: true };
    return names;
}
async function upsertNames(c, personId, names) {
    // If a new original is given, demote the old one first (one-original unique index).
    if (names.some((n) => n.isOriginal)) {
        await c.query(`UPDATE person_names SET is_original = false WHERE person_id = $1`, [personId]);
    }
    for (const n of names) {
        await c.query(`INSERT INTO person_names (person_id, lang, given_name, family_name, nickname, is_original)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (person_id, lang) DO UPDATE
         SET given_name = EXCLUDED.given_name, family_name = EXCLUDED.family_name,
             nickname = EXCLUDED.nickname,
             is_original = person_names.is_original OR EXCLUDED.is_original`, [personId, n.lang, n.givenName, n.familyName ?? null, n.nickname ?? null, !!n.isOriginal]);
    }
}
// Maps API fields → columns for person insert/update.
function personColumns(p) {
    const out = {};
    if (p.sex !== undefined)
        out.sex = p.sex;
    if (p.birth !== undefined) {
        out.birth_date = p.birth?.date ?? null;
        out.birth_precision = p.birth?.precision ?? null;
    }
    if (p.death !== undefined) {
        out.death_date = p.death?.date ?? null;
        out.death_precision = p.death?.precision ?? null;
        if (p.death && p.isLiving === undefined)
            out.is_living = false;
    }
    if (p.isLiving !== undefined)
        out.is_living = p.isLiving;
    if (p.birthPlaceId !== undefined)
        out.birth_place_id = p.birthPlaceId;
    if (p.deathPlaceId !== undefined)
        out.death_place_id = p.deathPlaceId;
    if (p.residencePlaceId !== undefined)
        out.residence_place_id = p.residencePlaceId;
    if (p.occupation !== undefined)
        out.occupation = p.occupation;
    if (p.bio !== undefined)
        out.bio = p.bio;
    if (p.photoMediaId !== undefined)
        out.photo_media_id = p.photoMediaId;
    if (p.isMemorial !== undefined)
        out.is_memorial = p.isMemorial;
    return out;
}
async function insertUnion(c, ctx, p) {
    if (p.partnerA === p.partnerB)
        throw badRequest('same_person');
    await assertPersonsInTree(c, ctx.treeId, [p.partnerA, p.partnerB]);
    const [a, b] = [p.partnerA, p.partnerB].sort();
    const { rows } = await c.query(`INSERT INTO unions (tree_id, partner_a, partner_b, type, start_date, start_precision,
                         end_date, end_precision, end_reason, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [ctx.treeId, a, b, p.type ?? 'marriage', p.start?.date ?? null, p.start?.precision ?? null,
        p.end?.date ?? null, p.end?.precision ?? null, p.endReason ?? null, p.sortOrder ?? 0]);
    await audit(c, ctx, 'union.create', 'union', rows[0].id, null, rows[0]);
    return rows[0];
}
async function insertParentChild(c, ctx, p) {
    await assertPersonsInTree(c, ctx.treeId, [p.parentId, p.childId]);
    if (p.unionId) {
        const { rows } = await c.query(`SELECT 1 FROM unions WHERE id = $1 AND tree_id = $2 AND $3 IN (partner_a, partner_b)`, [p.unionId, ctx.treeId, p.parentId]);
        if (!rows[0])
            throw badRequest('parent_not_in_union');
    }
    const { rows } = await c.query(`INSERT INTO parent_child (tree_id, parent_id, child_id, relation, union_id, birth_order)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [ctx.treeId, p.parentId, p.childId, p.relation ?? 'biological', p.unionId ?? null, p.birthOrder ?? null]);
    await audit(c, ctx, 'parent_child.create', 'parent_child', p.childId, null, rows[0]);
    return rows[0];
}
// ---------------------------------------------------------------- apply
export async function applyChange(c, ctx, kind, raw) {
    const p = parsePayload(kind, raw);
    switch (kind) {
        case 'person.create': {
            const names = normalizeNames(p.names, true);
            await assertPlacesInTree(c, ctx.treeId, [p.birthPlaceId, p.deathPlaceId, p.residencePlaceId]);
            await assertMediaInTree(c, ctx.treeId, p.photoMediaId);
            const cols = { tree_id: ctx.treeId, created_by: ctx.actorId, ...personColumns(p) };
            const keys = Object.keys(cols);
            const { rows } = await c.query(`INSERT INTO persons (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(cols));
            const id = rows[0].id;
            await upsertNames(c, id, names);
            const snap = await personSnapshot(c, ctx.treeId, id);
            await audit(c, ctx, 'person.create', 'person', id, null, snap);
            const l = p.link;
            const relation = l?.relation ?? 'biological';
            if (l?.childOfUnion) {
                const { rows: u } = await c.query(`SELECT * FROM unions WHERE id = $1 AND tree_id = $2`, [l.childOfUnion, ctx.treeId]);
                if (!u[0])
                    throw notFound('union');
                for (const parentId of [u[0].partner_a, u[0].partner_b]) {
                    await insertParentChild(c, ctx, { parentId, childId: id, relation, unionId: u[0].id });
                }
            }
            for (const parentId of l?.childOf ?? []) {
                await insertParentChild(c, ctx, { parentId, childId: id, relation });
            }
            if (l?.parentOf)
                await insertParentChild(c, ctx, { parentId: id, childId: l.parentOf, relation });
            if (l?.spouseOf)
                await insertUnion(c, ctx, { partnerA: id, partnerB: l.spouseOf, type: 'marriage' });
            return snap;
        }
        case 'person.update': {
            const before = await personSnapshot(c, ctx.treeId, p.id);
            if (!before)
                throw notFound('person');
            await assertPlacesInTree(c, ctx.treeId, [p.birthPlaceId, p.deathPlaceId, p.residencePlaceId]);
            await assertMediaInTree(c, ctx.treeId, p.photoMediaId);
            const cols = personColumns(p);
            const keys = Object.keys(cols);
            if (keys.length) {
                await c.query(`UPDATE persons SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND tree_id = $2`, [p.id, ctx.treeId, ...Object.values(cols)]);
            }
            if (p.names?.length)
                await upsertNames(c, p.id, normalizeNames(p.names, false));
            if (p.removeNameLangs?.length) {
                // The original name can never be removed — only replaced.
                await c.query(`DELETE FROM person_names WHERE person_id = $1 AND lang = ANY($2) AND NOT is_original`, [p.id, p.removeNameLangs]);
            }
            const after = await personSnapshot(c, ctx.treeId, p.id);
            await audit(c, ctx, 'person.update', 'person', p.id, before, after);
            return after;
        }
        case 'person.delete': {
            const before = await personSnapshot(c, ctx.treeId, p.id);
            if (!before)
                throw notFound('person');
            // Deleting someone from the family line would leave their children cut off from the tree.
            // A child stays connected only if another living parent also belongs to the line (has parents
            // here). Married-in spouses (no parents here) don't anchor the child, and deleting a married-in
            // spouse or a top ancestor never cuts anyone off — the other parent carries the line.
            const { rows: orphans } = await c.query(`SELECT count(*)::int AS n FROM parent_child pc JOIN persons ch ON ch.id = pc.child_id AND ch.deleted_at IS NULL
          WHERE pc.parent_id = $1
            AND EXISTS (SELECT 1 FROM parent_child up JOIN persons upp ON upp.id = up.parent_id AND upp.deleted_at IS NULL
                         WHERE up.child_id = $1)
            AND NOT EXISTS (
              SELECT 1 FROM parent_child o JOIN persons op ON op.id = o.parent_id AND op.deleted_at IS NULL
               WHERE o.child_id = pc.child_id AND o.parent_id <> $1
                 AND EXISTS (SELECT 1 FROM parent_child g JOIN persons gp ON gp.id = g.parent_id AND gp.deleted_at IS NULL
                              WHERE g.child_id = o.parent_id))`, [p.id]);
            let ids = [p.id];
            if (orphans[0].n > 0) {
                if (!p.withDescendants) {
                    throw new AppError(409, 'has_descendants', 'person has descendants', { count: orphans[0].n });
                }
                // Whole branch, except people who also belong to another line (e.g. a spouse with their own parents here).
                const { rows } = await c.query(`WITH b AS (SELECT person_id FROM branch_person_ids($1, 10000))
           SELECT b.person_id FROM b JOIN persons x ON x.id = b.person_id AND x.deleted_at IS NULL
            WHERE b.person_id = $1 OR NOT EXISTS (
              SELECT 1 FROM parent_child pc JOIN persons pp ON pp.id = pc.parent_id AND pp.deleted_at IS NULL
               WHERE pc.child_id = b.person_id AND pc.parent_id NOT IN (SELECT person_id FROM b))`, [p.id]);
                ids = rows.map((r) => r.person_id);
            }
            // Soft delete: hidden from the tree, restorable; links are kept so a restore reconnects the family.
            const batch = randomUUID();
            for (const id of ids) {
                const snap = id === p.id ? before : await personSnapshot(c, ctx.treeId, id);
                await c.query(`UPDATE persons SET deleted_at = now(), deleted_batch = $2 WHERE id = $1`, [id, batch]);
                await audit(c, ctx, 'person.delete', 'person', id, snap, null);
            }
            await c.query(`UPDATE trees SET root_person_id = NULL WHERE id = $1 AND root_person_id = ANY($2::uuid[])`, [ctx.treeId, ids]);
            return { id: p.id, deleted: ids.length, batch };
        }
        case 'person.restore': {
            // Restores the person and everyone deleted together with them.
            const { rows } = await c.query(`SELECT deleted_batch FROM persons WHERE id = $1 AND tree_id = $2 AND deleted_at IS NOT NULL`, [p.id, ctx.treeId]);
            if (!rows[0])
                throw notFound('person');
            const { rows: back } = await c.query(`UPDATE persons SET deleted_at = NULL, deleted_batch = NULL
          WHERE tree_id = $1 AND (id = $2 OR (deleted_batch IS NOT NULL AND deleted_batch = $3)) RETURNING id`, [ctx.treeId, p.id, rows[0].deleted_batch]);
            for (const r of back)
                await audit(c, ctx, 'person.restore', 'person', r.id, null, await personSnapshot(c, ctx.treeId, r.id));
            return { restored: back.length };
        }
        case 'union.create':
            return insertUnion(c, ctx, p);
        case 'union.delete': {
            const { rows } = await c.query(`DELETE FROM unions WHERE id = $1 AND tree_id = $2 RETURNING *`, [p.id, ctx.treeId]);
            if (!rows[0])
                throw notFound('union');
            await audit(c, ctx, 'union.delete', 'union', p.id, rows[0], null);
            return { id: p.id, deleted: true };
        }
        case 'parent_child.create':
            return insertParentChild(c, ctx, p);
        case 'parent_child.delete': {
            const { rows } = await c.query(`DELETE FROM parent_child WHERE parent_id = $1 AND child_id = $2 AND tree_id = $3 RETURNING *`, [p.parentId, p.childId, ctx.treeId]);
            if (!rows[0])
                throw notFound('relation');
            await audit(c, ctx, 'parent_child.delete', 'parent_child', p.childId, rows[0], null);
            return { deleted: true };
        }
        case 'children.order': {
            const ids = [...new Set(p.childIds)];
            const { rows } = await c.query(`SELECT count(DISTINCT child_id)::int AS n FROM parent_child WHERE tree_id = $1 AND parent_id = $2 AND child_id = ANY($3::uuid[])`, [ctx.treeId, p.parentId, ids]);
            if (rows[0].n !== ids.length)
                throw badRequest('not_children');
            const before = await c.query(`SELECT child_id, birth_order FROM parent_child WHERE parent_id = $1 ORDER BY birth_order NULLS LAST`, [p.parentId]);
            // the order is the child's place among their siblings, so it is kept on every parent's link
            for (let i = 0; i < ids.length; i++) {
                await c.query(`UPDATE parent_child SET birth_order = $2 WHERE tree_id = $1 AND child_id = $3`, [ctx.treeId, i + 1, ids[i]]);
            }
            await audit(c, ctx, 'children.order', 'person', p.parentId, before.rows, ids);
            return { parentId: p.parentId, order: ids };
        }
    }
}
export async function auditOnly(c, ctx, action, entityType, entityId, before, after) {
    return audit(c, ctx, action, entityType, entityId, before, after);
}
