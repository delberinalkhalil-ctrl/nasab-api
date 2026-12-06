/**
 * Object storage for photos, videos, voice recordings and documents.
 * Files never pass through the API in production: the app uploads straight to the
 * bucket with a short-lived signed URL, and views them through signed URLs too,
 * so a private family's photos are never publicly reachable.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config.js';
// ------------------------------------------------------------------ local disk
// Signed URLs point back at this API (/v1/storage/...), checked with an HMAC.
export function signLocal(method, key, exp, extra = '') {
    return createHmac('sha256', config.jwtSecret).update(`${method}\n${key}\n${exp}\n${extra}`).digest('base64url');
}
export function verifyLocal(method, key, exp, sig, extra = '') {
    if (!Number.isFinite(exp) || exp < Date.now() / 1000)
        return false;
    const want = Buffer.from(signLocal(method, key, exp, extra));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
}
export const localPath = (key) => {
    const root = path.resolve(config.storage.localDir);
    const p = path.resolve(root, key);
    if (!p.startsWith(root + path.sep))
        throw new Error('bad key');
    return p;
};
const localStorage = {
    async uploadUrl(key, mimeType, sizeBytes) {
        await mkdir(path.dirname(localPath(key)), { recursive: true });
        const exp = Math.floor(Date.now() / 1000) + config.storage.uploadUrlTtl;
        const extra = `${mimeType}\n${sizeBytes}`;
        return `${config.storage.publicApiUrl}/v1/storage/${key}?exp=${exp}&sig=${signLocal('PUT', key, exp, extra)}`;
    },
    async viewUrl(key) {
        const exp = Math.floor(Date.now() / 1000) + config.storage.viewUrlTtl;
        return `${config.storage.publicApiUrl}/v1/storage/${key}?exp=${exp}&sig=${signLocal('GET', key, exp)}`;
    },
    async head(key) {
        try {
            return (await stat(localPath(key))).size;
        }
        catch {
            return null;
        }
    },
    async remove(key) {
        await unlink(localPath(key)).catch(() => { });
    },
};
// ------------------------------------------------------------------ S3-compatible
function s3Storage() {
    const s = config.storage;
    const client = new S3Client({
        region: s.region, endpoint: s.endpoint, forcePathStyle: !!s.endpoint,
        credentials: { accessKeyId: s.accessKeyId, secretAccessKey: s.secretAccessKey },
    });
    return {
        uploadUrl: (key, mimeType, sizeBytes) => getSignedUrl(client, new PutObjectCommand({ Bucket: s.bucket, Key: key, ContentType: mimeType, ContentLength: sizeBytes }), { expiresIn: s.uploadUrlTtl }),
        viewUrl: (key) => getSignedUrl(client, new GetObjectCommand({ Bucket: s.bucket, Key: key }), { expiresIn: s.viewUrlTtl }),
        async head(key) {
            try {
                return (await client.send(new HeadObjectCommand({ Bucket: s.bucket, Key: key }))).ContentLength ?? null;
            }
            catch {
                return null;
            }
        },
        async remove(key) { await client.send(new DeleteObjectCommand({ Bucket: s.bucket, Key: key })); },
    };
}
export const storage = config.storage.driver === 's3' ? s3Storage() : localStorage;
