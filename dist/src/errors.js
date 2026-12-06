// Errors carry a stable `code` the app translates into the user's language
// (the server never sends user-facing text, so all 9 languages stay in the app).
export class AppError extends Error {
    status;
    code;
    details;
    constructor(status, code, message, details) {
        super(message ?? code);
        this.status = status;
        this.code = code;
        this.details = details;
    }
}
export const notFound = (what = 'resource') => new AppError(404, 'not_found', `${what} not found`);
export const forbidden = (code = 'forbidden') => new AppError(403, code);
export const badRequest = (code, details) => new AppError(400, code, code, details);
export const conflict = (code, message) => new AppError(409, code, message);
// Translate Postgres errors raised by our constraints/triggers.
export function fromPg(e) {
    if (!e || typeof e.code !== 'string')
        return null;
    switch (e.code) {
        case '23505': return conflict('already_exists', e.detail);
        case '23503': return badRequest('invalid_reference', e.detail);
        case '23514':
            if (/own ancestor/.test(e.message))
                return conflict('relation_cycle', e.message);
            if (/two biological parents/.test(e.message))
                return conflict('too_many_parents', e.message);
            return badRequest('constraint_violation', e.message);
        case '22P02': return badRequest('invalid_id');
        case '22007':
        case '22008': return badRequest('invalid_date');
        default: return null;
    }
}
