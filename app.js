// Passenger (cPanel) starts this CommonJS file; the API itself is an ES module.
import('./dist/src/server.js').catch((e) => { console.error(e); process.exit(1); });
