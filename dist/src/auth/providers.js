import { OAuth2Client } from 'google-auth-library';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from '../config.js';
import { AppError } from '../errors.js';
const googleClient = new OAuth2Client();
const appleJwks = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));
export const realVerifier = {
    async google(idToken) {
        if (config.googleClientIds.length === 0)
            throw new AppError(501, 'google_not_configured');
        try {
            const ticket = await googleClient.verifyIdToken({ idToken, audience: config.googleClientIds });
            const p = ticket.getPayload();
            if (!p?.sub)
                throw new Error('no sub');
            return { sub: p.sub, email: p.email, emailVerified: !!p.email_verified, name: p.name };
        }
        catch {
            throw new AppError(401, 'invalid_provider_token');
        }
    },
    async apple(identityToken) {
        try {
            const { payload } = await jwtVerify(identityToken, appleJwks, {
                issuer: 'https://appleid.apple.com',
                audience: config.appleClientId,
            });
            return {
                sub: String(payload.sub),
                email: typeof payload.email === 'string' ? payload.email : undefined,
                emailVerified: payload.email_verified === true || payload.email_verified === 'true',
            };
        }
        catch {
            throw new AppError(401, 'invalid_provider_token');
        }
    },
};
