/**
 * argon2id password hashing in WebAssembly, so it runs on any host (the shared hosting's glibc
 * is too old for native argon2 builds). Hashes are standard PHC strings ($argon2id$v=19$...).
 */
import { argon2id, argon2Verify } from 'hash-wasm';
import { randomBytes } from 'node:crypto';
// Same cost as the argon2 package's defaults: 64 MiB, 3 passes, 4 lanes.
export const hashPassword = (password) => argon2id({ password, salt: randomBytes(16), parallelism: 4, iterations: 3, memorySize: 65536, hashLength: 32, outputType: 'encoded' });
export const verifyPassword = async (hash, password) => {
    try {
        return await argon2Verify({ password, hash });
    }
    catch {
        return false;
    }
};
