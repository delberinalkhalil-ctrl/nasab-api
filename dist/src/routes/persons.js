import { z } from 'zod';
import { pool } from '../db.js';
import { membership, requireRole } from '../permissions.js';
import { isChangeKind } from '../mutations.js';
import { submitChange } from '../submit.js';
import { badRequest, notFound } from '../errors.js';
import { userId } from '../app.js';
import { withPhotoUrls } from './media.js';
import { storage } from '../storage/index.js';
const treeParam = z.object({ treeId: z.string().uuid() });
const personParam = z.object({ treeId: z.string().uuid(), personId: z.string().uuid() });
const lang = z.string().min(2).max(15).optional();
// Name to display: requested language → original → any.
const DISPLAY_NAME = (alias, langParam) => `
  (SELECT jsonb_build_object('given', n.given_name, 'family', n.family_name, 'full', n.full_name, 'lang', n.lang)
     FROM person_names n WHERE n.person_id = ${alias}.id
    ORDER BY (n.lang = ${langParam}) DESC, n.is_original DESC, n.lang LIMIT 1)`;
const PERSON_CARD = (alias, langParam) => `
  ${alias}.id, ${alias}.sex, ${alias}.is_living, ${alias}.is_memorial, ${alias}.photo_media_id,
  ${alias}.birth_date, ${alias}.birth_precision, ${alias}.death_date, ${alias}.death_precision,
  ${DISPLAY_NAME(alias, langParam)} AS name`;
function send(reply, r) {
    reply.status(r.status === 'applied' ? 201 : 202);
    return r;
}
export default async function personRoutes(app) {
    app.addHook('onRequest', app.authenticate);
    // ------------------------------------------------------------- writes
    // REST-style shortcuts; all go through submitChange (direct or review).
    app.post('/trees/:treeId/persons', async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        return send(reply, await submitChange(treeId, userId(req), 'person.create', req.body));
    });
    app.patch('/trees/:treeId/persons/:personId', async (req, reply) => {
        const p = personParam.parse(req.params);
        return send(reply, await submitChange(p.treeId, userId(req), 'person.update', { ...req.body, id: p.personId }));
    });
    app.delete('/trees/:treeId/persons/:personId', async (req, reply) => {
        const p = personParam.parse(req.params);
        const q = z.object({ withDescendants: z.enum(['true', 'false']).optional() }).parse(req.query);
        return send(reply, await submitChange(p.treeId, userId(req), 'person.delete', { id: p.personId, withDescendants: q.withDescendants === 'true' }));
    });
    // Undo a deletion (brings back everyone removed in the same step).
    app.post('/trees/:treeId/persons/:personId/restore', async (req, reply) => {
        const p = personParam.parse(req.params);
        return send(reply, await submitChange(p.treeId, userId(req), 'person.restore', { id: p.personId }));
    });
    app.post('/trees/:treeId/unions', async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        return send(reply, await submitChange(treeId, userId(req), 'union.create', req.body));
    });
    app.delete('/trees/:treeId/unions/:unionId', async (req, reply) => {
        const p = z.object({ treeId: z.string().uuid(), unionId: z.string().uuid() }).parse(req.params);
        return send(reply, await submitChange(p.treeId, userId(req), 'union.delete', { id: p.unionId }));
    });
    app.post('/trees/:treeId/parent-child', async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        return send(reply, await submitChange(treeId, userId(req), 'parent_child.create', req.body));
    });
    app.delete('/trees/:treeId/parent-child', async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        return send(reply, await submitChange(treeId, userId(req), 'parent_child.delete', req.body));
    });
    app.post('/trees/:treeId/children-order', async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        return send(reply, await submitChange(treeId, userId(req), 'children.order', req.body));
    });
    // Generic form, also used for proposals with a note ("source: birth certificate").
    app.post('/trees/:treeId/ops', async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        const b = z.object({ kind: z.string(), payload: z.unknown(), note: z.string().max(2000).optional() }).parse(req.body);
        if (!isChangeKind(b.kind))
            throw badRequest('unknown_kind');
        return send(reply, await submitChange(treeId, userId(req), b.kind, b.payload, b.note));
    });
    app.post('/trees/:treeId/places', async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        const b = z.object({
            name: z.string().trim().min(1).max(300),
            countryCode: z.string().length(2).toUpperCase().optional(),
            latitude: z.number().min(-90).max(90).optional(),
            longitude: z.number().min(-180).max(180).optional(),
        }).parse(req.body);
        await requireRole(pool, treeId, userId(req), 'contributor');
        const { rows } = await pool.query(`INSERT INTO places (tree_id, name, country_code, latitude, longitude) VALUES ($1,$2,$3,$4,$5) RETURNING *`, [treeId, b.name, b.countryCode ?? null, b.latitude ?? null, b.longitude ?? null]);
        reply.status(201);
        return rows[0];
    });
    app.get('/trees/:treeId/places', async (req) => {
        const { treeId } = treeParam.parse(req.params);
        await membership(pool, treeId, userId(req));
        const { rows } = await pool.query(`SELECT * FROM places WHERE tree_id = $1 ORDER BY name`, [treeId]);
        return rows;
    });
    // ------------------------------------------------------------- reads
    /**
     * Lazy branch loading for the tree view: descendants of `root` down to
     * `generations` levels, plus spouses. Frontier persons carry
     * `has_more_children` so the app shows an "expand" handle.
     */
    app.get('/trees/:treeId/branch', async (req) => {
        const { treeId } = treeParam.parse(req.params);
        const q = z.object({
            root: z.string().uuid().optional(),
            generations: z.coerce.number().int().min(0).max(12).default(3),
            lang,
        }).parse(req.query);
        await membership(pool, treeId, userId(req));
        let root = q.root;
        if (!root) {
            const { rows } = await pool.query(`SELECT coalesce(t.root_person_id,
                 (SELECT p.id FROM persons p WHERE p.tree_id = t.id AND p.deleted_at IS NULL
                   AND NOT EXISTS (SELECT 1 FROM parent_child pc JOIN persons pp ON pp.id = pc.parent_id
                                    WHERE pc.child_id = p.id AND pp.deleted_at IS NULL)
                   ORDER BY p.birth_date NULLS LAST, p.created_at LIMIT 1)) AS root
           FROM trees t WHERE t.id = $1`, [treeId]);
            root = rows[0]?.root;
            if (!root)
                return { root: null, persons: [], unions: [], links: [] };
        }
        const own = await pool.query(`SELECT 1 FROM persons WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL`, [root, treeId]);
        if (!own.rows[0])
            throw notFound('person');
        const { rows: persons } = await pool.query(`WITH b AS (SELECT * FROM branch_person_ids($1, $2))
       SELECT ${PERSON_CARD('p', '$3')}, b.generation,
              EXISTS (SELECT 1 FROM parent_child pc JOIN persons c ON c.id = pc.child_id AND c.deleted_at IS NULL
                       WHERE pc.parent_id = p.id AND pc.child_id NOT IN (SELECT person_id FROM b)) AS has_more_children,
              EXISTS (SELECT 1 FROM parent_child pc JOIN persons pa ON pa.id = pc.parent_id AND pa.deleted_at IS NULL
                       WHERE pc.child_id = p.id AND pc.parent_id NOT IN (SELECT person_id FROM b)) AS has_parents_outside
         FROM b JOIN persons p ON p.id = b.person_id AND p.deleted_at IS NULL
        ORDER BY b.generation, p.birth_date NULLS LAST`, [root, q.generations, q.lang ?? '']);
        const ids = persons.map((p) => p.id);
        const { rows: unions } = await pool.query(`SELECT id, partner_a, partner_b, type, start_date, end_date, end_reason, sort_order
         FROM unions WHERE partner_a = ANY($1::uuid[]) AND partner_b = ANY($1::uuid[])
        ORDER BY sort_order, start_date NULLS LAST`, [ids]);
        const { rows: links } = await pool.query(`SELECT parent_id, child_id, relation, union_id, birth_order
         FROM parent_child WHERE parent_id = ANY($1::uuid[]) AND child_id = ANY($1::uuid[])
        ORDER BY birth_order NULLS LAST`, [ids]);
        return { root, persons: await withPhotoUrls(persons), unions, links };
    });
    app.get('/trees/:treeId/ancestors', async (req) => {
        const { treeId } = treeParam.parse(req.params);
        const q = z.object({
            person: z.string().uuid(),
            generations: z.coerce.number().int().min(1).max(12).default(4),
            lang,
        }).parse(req.query);
        await membership(pool, treeId, userId(req));
        const { rows: persons } = await pool.query(`SELECT ${PERSON_CARD('p', '$3')}, a.generation
         FROM ancestor_ids($1, $2) a JOIN persons p ON p.id = a.person_id
        WHERE p.tree_id = $4 AND p.deleted_at IS NULL ORDER BY a.generation`, [q.person, q.generations, q.lang ?? '', treeId]);
        if (!persons.length)
            throw notFound('person');
        const ids = persons.map((p) => p.id);
        const { rows: links } = await pool.query(`SELECT parent_id, child_id, relation, union_id FROM parent_child
        WHERE parent_id = ANY($1::uuid[]) AND child_id = ANY($1::uuid[])`, [ids]);
        return { persons: await withPhotoUrls(persons), links };
    });
    // Name search across every language a name is stored in (prefix matches first).
    app.get('/trees/:treeId/search', async (req) => {
        const { treeId } = treeParam.parse(req.params);
        const q = z.object({ q: z.string().trim().min(1).max(100), lang, limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(req.query);
        await membership(pool, treeId, userId(req));
        const { rows } = await pool.query(`SELECT ${PERSON_CARD('p', '$3')},
              max(CASE WHEN n.full_name ILIKE $2 || '%' THEN 3 WHEN n.full_name ILIKE '% ' || $2 || '%' THEN 2 ELSE 1 END) AS score
         FROM person_names n JOIN persons p ON p.id = n.person_id
        WHERE p.tree_id = $1 AND p.deleted_at IS NULL
          AND (n.full_name ILIKE '%' || $2 || '%' OR n.nickname ILIKE '%' || $2 || '%')
        GROUP BY p.id ORDER BY score DESC LIMIT $4`, [treeId, q.q, q.lang ?? '', q.limit]);
        return withPhotoUrls(rows);
    });
    // Full profile: everything the person page shows.
    app.get('/trees/:treeId/persons/:personId', async (req) => {
        const p = personParam.parse(req.params);
        const { lang: l } = z.object({ lang }).parse(req.query);
        const m = await membership(pool, p.treeId, userId(req));
        const L = l ?? '';
        const { rows } = await pool.query(`SELECT p.*,
              (SELECT jsonb_agg(n ORDER BY n.is_original DESC, n.lang) FROM person_names n WHERE n.person_id = p.id) AS names,
              (SELECT to_jsonb(pl) FROM places pl WHERE pl.id = p.birth_place_id) AS birth_place,
              (SELECT to_jsonb(pl) FROM places pl WHERE pl.id = p.death_place_id) AS death_place,
              (SELECT to_jsonb(pl) FROM places pl WHERE pl.id = p.residence_place_id) AS residence_place
         FROM persons p WHERE p.id = $1 AND p.tree_id = $2 AND p.deleted_at IS NULL`, [p.personId, p.treeId]);
        if (!rows[0])
            throw notFound('person');
        const rel = (sql, withLang = true) => pool.query(sql, withLang ? [p.personId, L] : [p.personId]).then((r) => r.rows);
        const [parents, children, spouses, siblings, events, media] = await Promise.all([
            rel(`SELECT ${PERSON_CARD('x', '$2')}, pc.relation FROM parent_child pc JOIN persons x ON x.id = pc.parent_id
            WHERE pc.child_id = $1 AND x.deleted_at IS NULL`),
            rel(`SELECT ${PERSON_CARD('x', '$2')}, pc.relation, pc.union_id FROM parent_child pc JOIN persons x ON x.id = pc.child_id
            WHERE pc.parent_id = $1 AND x.deleted_at IS NULL ORDER BY pc.birth_order NULLS LAST, x.birth_date NULLS LAST`),
            rel(`SELECT ${PERSON_CARD('x', '$2')}, u.id AS union_id, u.type, u.start_date, u.end_date, u.end_reason
             FROM unions u JOIN persons x ON x.id = CASE WHEN u.partner_a = $1 THEN u.partner_b ELSE u.partner_a END
            WHERE $1 IN (u.partner_a, u.partner_b) AND x.deleted_at IS NULL ORDER BY u.sort_order, u.start_date NULLS LAST`),
            // Siblings share at least one parent (full and half siblings).
            rel(`SELECT DISTINCT ON (x.id) ${PERSON_CARD('x', '$2')},
              (SELECT count(*) FROM parent_child a JOIN parent_child b ON a.parent_id = b.parent_id
                WHERE a.child_id = $1 AND b.child_id = x.id) AS shared_parents
             FROM parent_child mine JOIN parent_child other ON other.parent_id = mine.parent_id
             JOIN persons x ON x.id = other.child_id
            WHERE mine.child_id = $1 AND other.child_id <> $1 AND x.deleted_at IS NULL`),
            rel(`SELECT e.* FROM events e WHERE e.person_id = $1 ORDER BY e.event_date NULLS LAST`, false),
            rel(`SELECT md.id, md.kind, md.mime_type, md.title, md.taken_date, md.visibility, md.approved, md.uploaded_by,
                  md.storage_key, pm.caption
             FROM person_media pm JOIN media md ON md.id = pm.media_id
            WHERE pm.person_id = $1 AND md.deleted_at IS NULL AND md.status = 'ready'
            ORDER BY md.taken_date NULLS LAST, md.created_at`, false),
        ]);
        // Media visibility: editors+ see 'editors', owner sees 'owner_only'; unapproved uploads only
        // to their uploader and reviewers.
        const me = userId(req);
        const reviewer = m.role === 'owner' || m.role === 'admin';
        const seeable = media.filter((x) => (x.approved || x.uploaded_by === me || reviewer) &&
            (x.uploaded_by === me ||
                x.visibility === 'members' ||
                (x.visibility === 'editors' && ['owner', 'admin', 'editor'].includes(m.role)) ||
                (x.visibility === 'owner_only' && m.role === 'owner')));
        const mediaOut = await Promise.all(seeable.map(async ({ storage_key, ...x }) => ({ ...x, url: await storage.viewUrl(storage_key) })));
        const [person] = await withPhotoUrls([rows[0]]);
        const [pa, ch, sp, si] = await Promise.all([parents, children, spouses, siblings].map((r) => withPhotoUrls(r)));
        return { ...person, parents: pa, children: ch, spouses: sp, siblings: si, events, media: mediaOut };
    });
}
