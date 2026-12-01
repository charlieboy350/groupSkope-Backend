// Knex config (JS so the knex CLI runs without a TS loader). Used by migrations/ and seeds/.
// Same connection rules as src/lib/db.ts — keep them in sync (DB_* vars + DB_SSL_CA for AWS RDS).
const fs = require("fs");
// Same as src/lib/loadEnv.ts: one env file, backend/.env (real environment variables win).
{ const p = require("path").join(__dirname, ".env"); if (fs.existsSync(p)) require("dotenv").config({ path: p, quiet: true }); }

function connection() {
  const caPath = process.env.DB_SSL_CA;
  // DB_SSL=no-verify: encrypted connection without checking the server certificate (no CA file needed).
  const noVerify = /^no-verify$/i.test(process.env.DB_SSL || "");
  const sslOn = !!caPath || noVerify || /^(1|true|require)$/i.test(process.env.DB_SSL || "");
  if (caPath && !fs.existsSync(caPath)) throw new Error(`DB_SSL_CA file not found: ${caPath} — download it with: sudo curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o ${caPath}`);
  // DB_SSL_SERVERNAME: when connecting through an SSH tunnel (host=127.0.0.1), still verify the certificate is the RDS one.
  const serverName = process.env.DB_SSL_SERVERNAME;
  const ssl = sslOn ? { rejectUnauthorized: !noVerify, ...(caPath ? { ca: fs.readFileSync(caPath, "utf8") } : {}),
    ...(serverName ? { checkServerIdentity: (_host, cert) => require("tls").checkServerIdentity(serverName, cert) } : {}) } : undefined;
  if (process.env.DATABASE_URL) {
    if (!ssl) return process.env.DATABASE_URL;
    const u = new URL(process.env.DATABASE_URL); // sslmode in the URL would override the ssl object in node-postgres
    for (const k of ["sslmode", "sslrootcert", "sslcert", "sslkey", "uselibpqcompat"]) u.searchParams.delete(k);
    return { connectionString: u.toString(), ssl };
  }
  return { host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || "groupskope", password: process.env.DB_PASSWORD || "groupskope",
    database: process.env.DB_NAME || "groupskope", ...(ssl ? { ssl } : {}) };
}

const config = { client: "pg", connection: connection(), pool: { min: 2, max: 10 },
  migrations: { directory: "./migrations", tableName: "knex_migrations" }, seeds: { directory: "./seeds" } };
module.exports = { development: config, production: { ...config, pool: { min: 2, max: 20 } } };
