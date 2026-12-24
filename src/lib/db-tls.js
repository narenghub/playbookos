'use strict';

// TLS FOR OUTBOUND DATABASE CONNECTIONS TO ANOTHER PRODUCT.
//
// `algolia-sync.js` and `seo-agent.js` both connected to the Abiozen storefront with
// `ssl: { rejectUnauthorized: false }`. That encrypts the channel and AUTHENTICATES NOTHING: any
// certificate is accepted, so a machine-in-the-middle presenting its own cert is indistinguishable
// from the real database. The traffic carries product pricing and a database credential.
//
// ⚠️ A `sslmode=verify-full` in the connection URL DOES NOT FIX THIS. `pg` lets the explicit `ssl`
// object win, so the URL parameter is silently ignored. The code is the control.
//
// Default is to VERIFY. The escape hatch is explicit, named, and has to be set deliberately —
// rather than being the default nobody noticed.

/**
 * SSL options for a connection to the storefront database.
 *
 * · ABIOZEN_DB_CA_CERT set — verify against that CA. This is the correct production shape for a
 *   managed Postgres whose certificate is signed by a provider CA rather than a public root.
 * · ABIOZEN_DB_TLS_INSECURE=1 — accept any certificate. Deliberately ugly to type, and it logs a
 *   warning every time, because an unauthenticated channel should never be quiet.
 * · otherwise — verify against the system trust store.
 */
function storefrontSsl(env = process.env, log = console.warn) {
  const ca = env.ABIOZEN_DB_CA_CERT;
  if (ca && String(ca).trim()) {
    return { ca: String(ca), rejectUnauthorized: true };
  }
  if (env.ABIOZEN_DB_TLS_INSECURE === '1') {
    log('[db-tls] ABIOZEN_DB_TLS_INSECURE=1 — the storefront TLS certificate is NOT being verified. '
      + 'The channel is encrypted but unauthenticated. Set ABIOZEN_DB_CA_CERT instead.');
    return { rejectUnauthorized: false };
  }
  return { rejectUnauthorized: true };
}

module.exports = { storefrontSsl };
