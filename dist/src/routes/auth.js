import { hashPassword, verifyPassword } from '../auth/password.js';
import { z } from 'zod';
import { pool, withTx } from '../db.js';
import { config } from '../config.js';
import { AppError, conflict } from '../errors.js';
import { randomToken, sha256 } from '../auth/tokens.js';
import { userId } from '../app.js';
const locale = z.enum(['ar', 'tr', 'fa', 'ckb', 'kmr', 'hi', 'en', 'fr', 'de']);
const registerBody = z.object({
    email: z.string().email().max(320),
    password: z.string().min(8).max(200),
    displayName: z.string().trim().min(1).max(120),
    locale: locale.optional(),
});
const loginBody = z.object({ email: z.string().email(), password: z.string().min(1) });
const deviceInfo = z.object({ deviceName: z.string().max(120).optional() });
export default async function authRoutes(app) {
    const strict = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
    async function issueTokens(reply, uid, deviceName) {
        const refresh = randomToken();
        await pool.query(`INSERT INTO sessions (user_id, refresh_hash, device_name, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(days => $4))`, [uid, sha256(refresh), deviceName ?? null, config.refreshTokenDays]);
        const accessToken = await reply.jwtSign({ sub: uid });
        const { rows } = await pool.query(`SELECT id, email, display_name, locale, theme, avatar_url FROM users WHERE id = $1`, [uid]);
        return { accessToken, refreshToken: refresh, user: rows[0] };
    }
    app.post('/register', strict, async (req, reply) => {
        const b = registerBody.parse(req.body);
        const d = deviceInfo.parse(req.body);
        const hash = await hashPassword(b.password);
        const uid = await withTx(async (c) => {
            const exists = await c.query(`SELECT 1 FROM auth_identities WHERE provider = 'email' AND provider_uid = lower($1)`, [b.email]);
            if (exists.rows[0])
                throw conflict('email_taken');
            const { rows } = await c.query(`INSERT INTO users (email, display_name, locale) VALUES (lower($1), $2, $3) RETURNING id`, [b.email, b.displayName, b.locale ?? 'ar']);
            await c.query(`INSERT INTO auth_identities (user_id, provider, provider_uid, password_hash) VALUES ($1, 'email', lower($2), $3)`, [rows[0].id, b.email, hash]);
            await c.query(`INSERT INTO subscriptions (user_id, plan, status, store) VALUES ($1, 'free', 'active', 'none')`, [rows[0].id]);
            return rows[0].id;
        });
        // TODO(phase 5): send verification email.
        reply.status(201);
        return issueTokens(reply, uid, d.deviceName);
    });
    // A real argon2 hash to verify against when the email is unknown, so both cases take as long.
    let dummy = null;
    const dummyHash = () => (dummy ??= hashPassword(randomToken()));
    app.post('/login', strict, async (req, reply) => {
        const b = loginBody.parse(req.body);
        const d = deviceInfo.parse(req.body);
        const { rows } = await pool.query(`SELECT i.user_id, i.password_hash FROM auth_identities i JOIN users u ON u.id = i.user_id
        WHERE i.provider = 'email' AND i.provider_uid = lower($1) AND u.deleted_at IS NULL`, [b.email]);
        // Same error — and the same time — for unknown email and wrong password.
        const ok = rows[0]?.password_hash
            ? await verifyPassword(rows[0].password_hash, b.password)
            : (await verifyPassword(await dummyHash(), b.password), false);
        if (!rows[0] || !ok) {
            throw new AppError(401, 'invalid_credentials');
        }
        return issueTokens(reply, rows[0].user_id, d.deviceName);
    });
    // Google / Apple: the app signs in natively and sends us the ID token.
    async function socialLogin(provider, id, displayName) {
        return withTx(async (c) => {
            const found = await c.query(`SELECT i.user_id FROM auth_identities i JOIN users u ON u.id = i.user_id
          WHERE i.provider = $1 AND i.provider_uid = $2 AND u.deleted_at IS NULL`, [provider, id.sub]);
            if (found.rows[0])
                return found.rows[0].user_id;
            // Link to an existing account only when the provider has verified the email.
            let uid;
            if (id.email && id.emailVerified) {
                const u = await c.query(`SELECT id, email_verified FROM users WHERE email = lower($1) AND deleted_at IS NULL`, [id.email]);
                uid = u.rows[0]?.id;
                if (uid && !u.rows[0].email_verified) {
                    // Someone registered this address with a password but never proved they own it.
                    // The real owner has now proved it: their account wins, the unproven password and
                    // any sessions made with it stop working.
                    await c.query(`DELETE FROM auth_identities WHERE user_id = $1 AND provider = 'email'`, [uid]);
                    await c.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [uid]);
                    await c.query(`UPDATE users SET email_verified = true WHERE id = $1`, [uid]);
                }
            }
            if (!uid) {
                const { rows } = await c.query(`INSERT INTO users (email, email_verified, display_name) VALUES (lower($1), $2, $3) RETURNING id`, [id.email ?? null, id.emailVerified, displayName || id.name || id.email?.split('@')[0] || 'Nasab']);
                uid = rows[0].id;
                await c.query(`INSERT INTO subscriptions (user_id, plan, status, store) VALUES ($1, 'free', 'active', 'none')`, [uid]);
            }
            await c.query(`INSERT INTO auth_identities (user_id, provider, provider_uid) VALUES ($1, $2, $3)`, [uid, provider, id.sub]);
            return uid;
        });
    }
    app.post('/google', strict, async (req, reply) => {
        const b = z.object({ idToken: z.string().min(10) }).parse(req.body);
        const uid = await socialLogin('google', await app.verifier.google(b.idToken));
        return issueTokens(reply, uid, deviceInfo.parse(req.body).deviceName);
    });
    app.post('/apple', strict, async (req, reply) => {
        // Apple sends the user's name only on the very first sign-in, so the app forwards it.
        const b = z.object({ identityToken: z.string().min(10), displayName: z.string().max(120).optional() }).parse(req.body);
        const uid = await socialLogin('apple', await app.verifier.apple(b.identityToken), b.displayName);
        return issueTokens(reply, uid, deviceInfo.parse(req.body).deviceName);
    });
    // Rotating refresh tokens: each use revokes the old one.
    app.post('/refresh', strict, async (req, reply) => {
        const b = z.object({ refreshToken: z.string().min(10) }).parse(req.body);
        const { rows } = await pool.query(`UPDATE sessions s SET revoked_at = now()
         FROM users u
        WHERE s.refresh_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
          AND u.id = s.user_id AND u.deleted_at IS NULL
        RETURNING s.user_id, s.device_name`, [sha256(b.refreshToken)]);
        if (!rows[0]) {
            // A token that was already rotated is being used again: it was probably stolen.
            // Sign that account out everywhere so the thief's copy dies too.
            await pool.query(`UPDATE sessions SET revoked_at = now()
          WHERE revoked_at IS NULL AND user_id = (SELECT user_id FROM sessions WHERE refresh_hash = $1 AND revoked_at IS NOT NULL)`, [sha256(b.refreshToken)]);
            throw new AppError(401, 'invalid_refresh_token');
        }
        return issueTokens(reply, rows[0].user_id, rows[0].device_name);
    });
    app.post('/logout', async (req) => {
        const b = z.object({ refreshToken: z.string() }).parse(req.body);
        await pool.query(`UPDATE sessions SET revoked_at = now() WHERE refresh_hash = $1`, [sha256(b.refreshToken)]);
        return { ok: true };
    });
    // ---- current user
    app.get('/me', { onRequest: app.authenticate }, async (req) => {
        const { rows } = await pool.query(`SELECT u.id, u.email, u.display_name, u.locale, u.theme, u.avatar_url, u.prefs,
              coalesce((SELECT plan FROM subscriptions s WHERE s.user_id = u.id AND s.status IN ('active','trialing')
                        ORDER BY (plan = 'premium') DESC LIMIT 1), 'free') AS plan
         FROM users u WHERE u.id = $1 AND u.deleted_at IS NULL`, [userId(req)]);
        if (!rows[0])
            throw new AppError(401, 'unauthorized');
        return rows[0];
    });
    app.patch('/me', { onRequest: app.authenticate }, async (req) => {
        const b = z.object({
            displayName: z.string().trim().min(1).max(120).optional(),
            locale: locale.optional(),
            theme: z.enum(['light', 'dark', 'system']).optional(),
            // Display preferences; merged into what is stored, so the app can send one field at a time.
            prefs: z.object({
                template: z.enum(['royal_gold', 'emerald', 'midnight', 'aurora', 'sunset', 'modern_white', 'heritage', 'iznik', 'marble', 'carpet', 'olive', 'kids']).optional(),
                cardStyle: z.enum(['card', 'medallion', 'compact']).optional(),
                lineStyle: z.enum(['curved', 'straight']).optional(),
                textSize: z.enum(['s', 'm', 'l', 'xl']).optional(),
                highContrast: z.boolean().optional(),
                setupDone: z.boolean().optional(),
            }).strict().optional(),
        }).parse(req.body);
        await pool.query(`UPDATE users SET display_name = coalesce($2, display_name), locale = coalesce($3, locale),
              theme = coalesce($4, theme), prefs = prefs || coalesce($5::jsonb, '{}') WHERE id = $1`, [userId(req), b.displayName ?? null, b.locale ?? null, b.theme ?? null, b.prefs ? JSON.stringify(b.prefs) : null]);
        return { ok: true };
    });
    // Account deletion: refuses while the user still owns trees, unless they ask
    // to delete those trees too (ownership can be transferred first instead).
    app.delete('/me', { onRequest: app.authenticate }, async (req) => {
        const q = z.object({ deleteOwnedTrees: z.enum(['true', 'false']).optional() }).parse(req.query);
        const uid = userId(req);
        return withTx(async (c) => {
            const owned = await c.query(`SELECT id, name FROM trees WHERE owner_id = $1 AND deleted_at IS NULL`, [uid]);
            if (owned.rows.length && q.deleteOwnedTrees !== 'true') {
                throw new AppError(409, 'owns_trees', 'transfer or delete owned trees first', owned.rows);
            }
            await c.query(`UPDATE trees SET deleted_at = now() WHERE owner_id = $1`, [uid]);
            await c.query(`DELETE FROM tree_members WHERE user_id = $1 AND role <> 'owner'`, [uid]);
            await c.query(`DELETE FROM auth_identities WHERE user_id = $1`, [uid]);
            // the family kept in the account (phone and website copy) and its photos go too
            await c.query(`DELETE FROM family_cloud_photos WHERE user_id = $1`, [uid]);
            await c.query(`DELETE FROM family_cloud WHERE user_id = $1`, [uid]);
            await c.query(`DELETE FROM sessions WHERE user_id = $1`, [uid]);
            await c.query(`UPDATE users SET deleted_at = now(), email = NULL, display_name = 'deleted', avatar_url = NULL WHERE id = $1`, [uid]);
            return { ok: true };
        });
    });
}
