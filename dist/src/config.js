import 'dotenv/config';
function req(name, fallback) {
    const v = process.env[name] ?? fallback;
    if (v === undefined)
        throw new Error(`Missing env var ${name}`);
    return v;
}
const isProd = process.env.NODE_ENV === 'production';
export const config = {
    port: Number(process.env.PORT ?? 3000),
    databaseUrl: req('DATABASE_URL', 'postgres://nasab:nasab@localhost:5432/nasab'),
    // In production JWT_SECRET must be set (32+ random bytes).
    jwtSecret: isProd ? req('JWT_SECRET') : req('JWT_SECRET', 'dev-only-secret-change-me-dev-only-secret'),
    accessTokenTtl: '15m',
    refreshTokenDays: 60,
    appUrl: req('APP_URL', 'https://nasabapp.app'), // used to build invite links / QR
    googleClientIds: (process.env.GOOGLE_CLIENT_IDS ?? '').split(',').filter(Boolean),
    appleClientId: process.env.APPLE_CLIENT_ID ?? 'app.nasab.mobile',
    corsOrigins: (process.env.CORS_ORIGINS ?? '').split(',').filter(Boolean),
    // Media storage: 'local' (dev / small installs, files on disk served through signed API URLs)
    // or 's3' (any S3-compatible bucket: AWS S3, Cloudflare R2, Backblaze B2, MinIO).
    storage: {
        driver: (process.env.STORAGE_DRIVER ?? 'local'),
        localDir: process.env.STORAGE_DIR ?? './data/uploads',
        publicApiUrl: process.env.PUBLIC_API_URL ?? `http://localhost:${process.env.PORT ?? 3000}`,
        bucket: process.env.S3_BUCKET ?? '',
        region: process.env.S3_REGION ?? 'auto',
        endpoint: process.env.S3_ENDPOINT,
        accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
        uploadUrlTtl: 15 * 60, // seconds
        viewUrlTtl: 60 * 60,
    },
    isProd,
};
