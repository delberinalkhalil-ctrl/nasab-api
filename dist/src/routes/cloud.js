import { z } from 'zod';
import { pool, withTx } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { userId } from '../app.js';
const photoId = z.object({ photoId: z.string().min(1).max(120).regex(/^[\w.-]+$/) });
const family = z.object({
    v: z.literal(1),
    name: z.string().max(300),
    persons: z.array(z.unknown()).max(20000),
    unions: z.array(z.unknown()),
    links: z.array(z.unknown()),
    places: z.array(z.unknown()),
    media: z.array(z.object({ id: z.string() }).passthrough()),
    events: z.array(z.unknown()).optional(),
    muted: z.array(z.string()).optional(),
}).passthrough();
export default async function cloudRoutes(app) {
    app.addHook('onRequest', app.authenticate);
    app.get('/me/family', async (req) => {
        const uid = userId(req);
        const { rows } = await pool.query(`SELECT rev, data, device, updated_at FROM family_cloud WHERE user_id = $1`, [uid]);
        if (!rows[0])
            return { rev: 0, data: null, photoIds: [] };
        const photos = await pool.query(`SELECT photo_id FROM family_cloud_photos WHERE user_id = $1`, [uid]);
        return { rev: rows[0].rev, data: rows[0].data, device: rows[0].device, updatedAt: rows[0].updated_at, photoIds: photos.rows.map((r) => r.photo_id) };
    });
    app.put('/me/family', { bodyLimit: 15 * 1024 * 1024 }, async (req) => {
        const uid = userId(req);
        const b = z.object({ baseRev: z.number().int().min(0), data: family, device: z.string().max(120).optional() }).parse(req.body);
        return withTx(async (c) => {
            const cur = await c.query(`SELECT rev FROM family_cloud WHERE user_id = $1 FOR UPDATE`, [uid]);
            const rev = cur.rows[0]?.rev ?? 0;
            if (rev !== b.baseRev)
                throw new AppError(409, 'family_changed', 'another device saved first', { rev });
            const next = rev + 1;
            await c.query(`INSERT INTO family_cloud (user_id, rev, data, device, updated_at) VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (user_id) DO UPDATE SET rev = $2, data = $3, device = $4, updated_at = now()`, [uid, next, JSON.stringify(b.data), b.device ?? null]);
            // Photos no longer used by the family are removed.
            const keep = b.data.media.map((m) => String(m.id));
            await c.query(`DELETE FROM family_cloud_photos WHERE user_id = $1 AND NOT (photo_id = ANY($2::text[]))`, [uid, keep]);
            return { rev: next };
        });
    });
    app.get('/me/family/photos/:photoId', async (req) => {
        const { photoId: id } = photoId.parse(req.params);
        const { rows } = await pool.query(`SELECT data_url FROM family_cloud_photos WHERE user_id = $1 AND photo_id = $2`, [userId(req), id]);
        if (!rows[0])
            throw notFound('photo');
        return { dataUrl: rows[0].data_url };
    });
    app.put('/me/family/photos/:photoId', { bodyLimit: 12 * 1024 * 1024 }, async (req) => {
        const { photoId: id } = photoId.parse(req.params);
        const b = z.object({ dataUrl: z.string().max(11 * 1024 * 1024).regex(/^data:image\/[\w.+-]+;base64,/) }).parse(req.body);
        await pool.query(`INSERT INTO family_cloud_photos (user_id, photo_id, data_url) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, photo_id) DO UPDATE SET data_url = $3, updated_at = now()`, [userId(req), id, b.dataUrl]);
        return { ok: true };
    });
}
