import { createWriteStream } from 'node:fs';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool, withTx } from '../db.js';
import { config } from '../config.js';
import { AppError, badRequest, forbidden, notFound } from '../errors.js';
import { RANK, assertInBranch, membership, requireRole } from '../permissions.js';
import { auditOnly } from '../mutations.js';
import { storage, localPath, verifyLocal } from '../storage/index.js';
import { submitChange } from '../submit.js';
import { userId } from '../app.js';
const MB = 1024 * 1024;
/** Accepted formats and size limits per kind. HEIC = iPhone photos. */
export const MEDIA_RULES = {
    photo: { max: 25 * MB, types: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'] },
    video: { max: 500 * MB, types: ['video/mp4', 'video/quicktime', 'video/webm'] },
    audio: { max: 100 * MB, types: ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/x-m4a', 'audio/wav', 'audio/ogg'] },
    document: { max: 50 * MB, types: ['application/pdf', 'image/jpeg', 'image/png'] },
};
const EXT = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
    'audio/aac': 'aac', 'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'application/pdf': 'pdf',
};
const treeParam = z.object({ treeId: z.string().uuid() });
const mediaParam = z.object({ treeId: z.string().uuid(), mediaId: z.string().uuid() });
const isReviewer = (role) => RANK[role] >= RANK.admin;
/** Adds short-lived view URLs to rows that have `photo_media_id` (tree cards, search results, profiles). */
export async function withPhotoUrls(rows) {
    const ids = [...new Set(rows.map((r) => r.photo_media_id).filter((x) => !!x))];
    const keys = new Map();
    if (ids.length) {
        const { rows: m } = await pool.query(`SELECT id, storage_key FROM media WHERE id = ANY($1::uuid[]) AND status = 'ready' AND approved AND deleted_at IS NULL`, [ids]);
        for (const r of m)
            keys.set(r.id, await storage.viewUrl(r.storage_key));
    }
    return rows.map((r) => ({ ...r, photo_url: (r.photo_media_id && keys.get(r.photo_media_id)) || null }));
}
export default async function mediaRoutes(app) {
    // ---------------------------------------------------------------- 1. request upload
    app.post('/trees/:treeId/media', { onRequest: app.authenticate }, async (req, reply) => {
        const { treeId } = treeParam.parse(req.params);
        const b = z.object({
            kind: z.enum(['photo', 'video', 'audio', 'document']),
            mimeType: z.string().max(100),
            sizeBytes: z.number().int().positive(),
            title: z.string().max(300).optional(),
            description: z.string().max(5000).optional(),
            takenDate: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), precision: z.enum(['day', 'month', 'year', 'about', 'before', 'after']) }).optional(),
            visibility: z.enum(['members', 'editors', 'owner_only']).default('members'),
        }).parse(req.body);
        const uid = userId(req);
        const m = await requireRole(pool, treeId, uid, 'contributor');
        const rule = MEDIA_RULES[b.kind];
        if (!rule.types.includes(b.mimeType))
            throw badRequest('unsupported_file_type', { allowed: rule.types });
        if (b.sizeBytes > rule.max)
            throw badRequest('file_too_large', { maxBytes: rule.max });
        // Storage quota belongs to the tree owner's plan (free 1 GB, premium 50 GB).
        const { rows: q } = await pool.query(`SELECT pl.storage_quota_mb::bigint * 1048576 AS quota,
              (SELECT coalesce(sum(md.size_bytes), 0) FROM media md JOIN trees tt ON tt.id = md.tree_id
                WHERE tt.owner_id = t.owner_id AND md.deleted_at IS NULL) AS used
         FROM trees t
         JOIN plans pl ON pl.code = coalesce((SELECT plan FROM subscriptions s WHERE s.user_id = t.owner_id
                                              AND s.status IN ('active','trialing') ORDER BY (plan = 'premium') DESC LIMIT 1), 'free')
        WHERE t.id = $1`, [treeId]);
        if (Number(q[0].used) + b.sizeBytes > Number(q[0].quota)) {
            throw new AppError(402, 'storage_full', 'storage quota reached', { usedBytes: Number(q[0].used), quotaBytes: Number(q[0].quota) });
        }
        const id = randomUUID();
        const key = `trees/${treeId}/${b.kind}/${id}.${EXT[b.mimeType] ?? 'bin'}`;
        await pool.query(`INSERT INTO media (id, tree_id, kind, storage_key, mime_type, size_bytes, title, description, taken_date, taken_precision,
                          visibility, uploaded_by, approved)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [id, treeId, b.kind, key, b.mimeType, b.sizeBytes, b.title ?? null, b.description ?? null,
            b.takenDate?.date ?? null, b.takenDate?.precision ?? null, b.visibility, uid, m.role !== 'contributor']);
        reply.status(201);
        return {
            id,
            upload: { method: 'PUT', url: await storage.uploadUrl(key, b.mimeType, b.sizeBytes), headers: { 'content-type': b.mimeType } },
            expiresIn: config.storage.uploadUrlTtl,
        };
    });
    // ---------------------------------------------------------------- 3. confirm upload
    app.post('/trees/:treeId/media/:mediaId/complete', { onRequest: app.authenticate }, async (req) => {
        const p = mediaParam.parse(req.params);
        const b = z.object({
            personIds: z.array(z.string().uuid()).max(100).default([]), // people in the photo
            captions: z.record(z.string(), z.string().max(500)).optional(),
            setAsProfilePhotoOf: z.string().uuid().optional(),
        }).parse(req.body ?? {});
        const uid = userId(req);
        const m = await membership(pool, p.treeId, uid);
        const { rows } = await pool.query(`SELECT * FROM media WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL`, [p.mediaId, p.treeId]);
        const md = rows[0];
        if (!md)
            throw notFound('media');
        if (md.uploaded_by !== uid)
            throw forbidden();
        const size = await storage.head(md.storage_key);
        if (size === null)
            throw badRequest('upload_missing');
        if (size !== Number(md.size_bytes))
            throw badRequest('upload_size_mismatch', { expected: Number(md.size_bytes), got: size });
        const tagIds = [...new Set([...b.personIds, ...(b.setAsProfilePhotoOf ? [b.setAsProfilePhotoOf] : [])])];
        await withTx(async (c) => {
            if (tagIds.length) {
                const { rows: ok } = await c.query(`SELECT count(*)::int AS n FROM persons WHERE id = ANY($1::uuid[]) AND tree_id = $2 AND deleted_at IS NULL`, [tagIds, p.treeId]);
                if (ok[0].n !== tagIds.length)
                    throw notFound('person');
                await assertInBranch(c, m, tagIds);
            }
            await c.query(`UPDATE media SET status = 'ready' WHERE id = $1`, [md.id]);
            for (const pid of tagIds) {
                await c.query(`INSERT INTO person_media (person_id, media_id, caption) VALUES ($1,$2,$3)
           ON CONFLICT (person_id, media_id) DO UPDATE SET caption = coalesce(EXCLUDED.caption, person_media.caption)`, [pid, md.id, b.captions?.[pid] ?? null]);
            }
            await auditOnly(c, { treeId: p.treeId, actorId: uid }, 'media.upload', 'media', md.id, null, { kind: md.kind, title: md.title, persons: tagIds, approved: md.approved });
        });
        // Profile photo goes through the normal edit path (contributors → review queue).
        let profile = null;
        if (b.setAsProfilePhotoOf) {
            profile = md.approved
                ? await submitChange(p.treeId, uid, 'person.update', { id: b.setAsProfilePhotoOf, photoMediaId: md.id })
                : { status: 'pending_media_review' };
        }
        return { id: md.id, status: 'ready', approved: md.approved, url: await storage.viewUrl(md.storage_key), profile };
    });
    // ---------------------------------------------------------------- browse
    // Family archive: all photos / videos / documents, newest first, filterable by person and kind.
    app.get('/trees/:treeId/media', { onRequest: app.authenticate }, async (req) => {
        const { treeId } = treeParam.parse(req.params);
        const q = z.object({
            personId: z.string().uuid().optional(),
            kind: z.enum(['photo', 'video', 'audio', 'document']).optional(),
            pending: z.enum(['true', 'false']).optional(), // review queue for admins
            limit: z.coerce.number().int().min(1).max(100).default(40),
            before: z.string().datetime().optional(),
        }).parse(req.query);
        const uid = userId(req);
        const m = await membership(pool, treeId, uid);
        const reviewer = isReviewer(m.role);
        const { rows } = await pool.query(`SELECT md.id, md.kind, md.mime_type, md.size_bytes, md.title, md.description, md.taken_date, md.taken_precision,
              md.visibility, md.approved, md.created_at, md.uploaded_by, u.display_name AS uploaded_by_name, md.storage_key,
              coalesce((SELECT json_agg(json_build_object('person_id', pm.person_id, 'caption', pm.caption))
                          FROM person_media pm WHERE pm.media_id = md.id), '[]') AS people
         FROM media md LEFT JOIN users u ON u.id = md.uploaded_by
        WHERE md.tree_id = $1 AND md.deleted_at IS NULL AND md.status = 'ready'
          AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM person_media pm WHERE pm.media_id = md.id AND pm.person_id = $2))
          AND ($3::media_kind IS NULL OR md.kind = $3)
          AND (md.approved OR md.uploaded_by = $4 OR $5::boolean)
          AND ($6::boolean IS NOT TRUE OR NOT md.approved)
          AND (md.visibility = 'members' OR (md.visibility = 'editors' AND $7::int >= 30) OR (md.visibility = 'owner_only' AND $7::int >= 50)
               OR md.uploaded_by = $4)
          AND ($8::timestamptz IS NULL OR md.created_at < $8)
        ORDER BY md.created_at DESC LIMIT $9`, [treeId, q.personId ?? null, q.kind ?? null, uid, reviewer, q.pending === 'true', RANK[m.role], q.before ?? null, q.limit]);
        const items = await Promise.all(rows.map(async ({ storage_key, ...r }) => ({ ...r, url: await storage.viewUrl(storage_key) })));
        return { items, nextCursor: rows.length === q.limit ? rows[rows.length - 1].created_at : null };
    });
    // ---------------------------------------------------------------- edit / tag / review / delete
    app.patch('/trees/:treeId/media/:mediaId', { onRequest: app.authenticate }, async (req) => {
        const p = mediaParam.parse(req.params);
        const b = z.object({
            title: z.string().max(300).nullish(),
            description: z.string().max(5000).nullish(),
            visibility: z.enum(['members', 'editors', 'owner_only']).optional(),
            addPersons: z.array(z.string().uuid()).max(100).optional(),
            removePersons: z.array(z.string().uuid()).max(100).optional(),
        }).parse(req.body);
        const uid = userId(req);
        const m = await membership(pool, p.treeId, uid);
        return withTx(async (c) => {
            const { rows } = await c.query(`SELECT * FROM media WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL FOR UPDATE`, [p.mediaId, p.treeId]);
            if (!rows[0])
                throw notFound('media');
            if (rows[0].uploaded_by !== uid && RANK[m.role] < RANK.editor)
                throw forbidden('insufficient_role');
            if (b.addPersons?.length) {
                const ok = await c.query(`SELECT count(*)::int AS n FROM persons WHERE id = ANY($1::uuid[]) AND tree_id = $2 AND deleted_at IS NULL`, [b.addPersons, p.treeId]);
                if (ok.rows[0].n !== new Set(b.addPersons).size)
                    throw notFound('person');
                for (const pid of b.addPersons) {
                    await c.query(`INSERT INTO person_media (person_id, media_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [pid, p.mediaId]);
                }
            }
            if (b.removePersons?.length) {
                await c.query(`DELETE FROM person_media WHERE media_id = $1 AND person_id = ANY($2::uuid[])`, [p.mediaId, b.removePersons]);
            }
            const { rows: after } = await c.query(`UPDATE media SET title = CASE WHEN $3::boolean THEN $4 ELSE title END,
                          description = CASE WHEN $5::boolean THEN $6 ELSE description END,
                          visibility = coalesce($7, visibility)
          WHERE id = $1 AND tree_id = $2 RETURNING id, title, description, visibility`, [p.mediaId, p.treeId, b.title !== undefined, b.title ?? null, b.description !== undefined, b.description ?? null, b.visibility ?? null]);
            await auditOnly(c, { treeId: p.treeId, actorId: uid }, 'media.update', 'media', p.mediaId, { title: rows[0].title, visibility: rows[0].visibility }, { ...after[0], addPersons: b.addPersons, removePersons: b.removePersons });
            return after[0];
        });
    });
    app.post('/trees/:treeId/media/:mediaId/approve', { onRequest: app.authenticate }, async (req) => {
        const p = mediaParam.parse(req.params);
        const uid = userId(req);
        return withTx(async (c) => {
            await requireRole(c, p.treeId, uid, 'admin');
            const { rows } = await c.query(`UPDATE media SET approved = true WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL AND NOT approved RETURNING id`, [p.mediaId, p.treeId]);
            if (!rows[0])
                throw notFound('media');
            await auditOnly(c, { treeId: p.treeId, actorId: uid }, 'media.approve', 'media', p.mediaId, null, { approved: true });
            return { approved: true };
        });
    });
    app.delete('/trees/:treeId/media/:mediaId', { onRequest: app.authenticate }, async (req) => {
        const p = mediaParam.parse(req.params);
        const uid = userId(req);
        const m = await membership(pool, p.treeId, uid);
        return withTx(async (c) => {
            const { rows } = await c.query(`SELECT * FROM media WHERE id = $1 AND tree_id = $2 AND deleted_at IS NULL FOR UPDATE`, [p.mediaId, p.treeId]);
            if (!rows[0])
                throw notFound('media');
            // Uploader can remove their own; otherwise editors and up.
            if (rows[0].uploaded_by !== uid && RANK[m.role] < RANK.editor)
                throw forbidden('insufficient_role');
            await c.query(`UPDATE media SET deleted_at = now() WHERE id = $1`, [p.mediaId]);
            await c.query(`UPDATE persons SET photo_media_id = NULL WHERE photo_media_id = $1`, [p.mediaId]);
            await auditOnly(c, { treeId: p.treeId, actorId: uid }, 'media.delete', 'media', p.mediaId, { kind: rows[0].kind, title: rows[0].title, storage_key: rows[0].storage_key }, null);
            // The file itself is purged by a nightly job after 30 days, so a mistaken delete can be undone.
            return { deleted: true };
        });
    });
    // ---------------------------------------------------------------- local storage endpoints
    // Only used with STORAGE_DRIVER=local; the signature in the URL is the authorization.
    if (config.storage.driver === 'local') {
        await app.register(async (s) => {
            s.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
            s.put('/storage/*', { bodyLimit: 600 * MB }, async (req, reply) => {
                const key = req.params['*'];
                const q = z.object({ exp: z.coerce.number(), sig: z.string() }).parse(req.query);
                const mime = String(req.headers['content-type'] ?? '');
                const len = Number(req.headers['content-length'] ?? NaN);
                if (!verifyLocal('PUT', key, q.exp, q.sig, `${mime}\n${len}`))
                    throw forbidden('bad_signature');
                let seen = 0;
                const limiter = new Transform({
                    transform(chunk, _e, cb) { seen += chunk.length; seen > len ? cb(new Error('too large')) : cb(null, chunk); },
                });
                await pipeline(req.body, limiter, createWriteStream(localPath(key)));
                reply.status(200);
                return { ok: true };
            });
            s.get('/storage/*', async (req, reply) => {
                const key = req.params['*'];
                const q = z.object({ exp: z.coerce.number(), sig: z.string() }).parse(req.query);
                if (!verifyLocal('GET', key, q.exp, q.sig))
                    throw forbidden('bad_signature');
                const st = await stat(localPath(key)).catch(() => null);
                if (!st)
                    throw notFound('file');
                const ext = key.split('.').pop() ?? '';
                const type = Object.entries(EXT).find(([, e]) => e === ext)?.[0] ?? 'application/octet-stream';
                reply.header('content-type', type).header('content-length', st.size).header('cache-control', 'private, max-age=3600');
                return reply.send(createReadStream(localPath(key)));
            });
        });
    }
}
