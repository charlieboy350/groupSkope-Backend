import fs from "fs";
import knex, { Knex } from "knex";

/**
 * Data layer: Knex over PostgreSQL — local Docker in dev, AWS RDS / Aurora in production.
 * Keep in sync with knexfile.js (same connection rules, used by the migration CLI).
 *
 * Production (RDS): prefer the discrete DB_* variables (RDS passwords often contain characters that break URLs):
 *   DB_HOST=database-1.cluster-xxxx.ap-southeast-2.rds.amazonaws.com  DB_PORT=5432
 *   DB_USER=postgres  DB_PASSWORD=…  DB_NAME=groupskope
 *   DB_SSL_CA=/etc/ssl/certs/rds-global-bundle.pem     ← Amazon RDS CA bundle; turns on verified TLS
 * DB_SSL=true enables TLS without a custom CA (only for servers whose certificate Node already trusts).
 */
function connection(): Knex.StaticConnectionConfig | string {
  const caPath = process.env.DB_SSL_CA;
  // DB_SSL=no-verify: encrypted connection without checking the server certificate (no CA file needed).
  const noVerify = /^no-verify$/i.test(process.env.DB_SSL || "");
  const sslOn = !!caPath || noVerify || /^(1|true|require)$/i.test(process.env.DB_SSL || "");
  if (caPath && !fs.existsSync(caPath)) throw new Error(`DB_SSL_CA file not found: ${caPath} — download it with: sudo curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o ${caPath}`);
  // DB_SSL_SERVERNAME: when connecting through an SSH tunnel (host=127.0.0.1), still verify the certificate is the RDS one.
  const serverName = process.env.DB_SSL_SERVERNAME;
  const ssl = sslOn ? { rejectUnauthorized: !noVerify, ...(caPath ? { ca: fs.readFileSync(caPath, "utf8") } : {}),
    ...(serverName ? { checkServerIdentity: (_host: string, cert: any) => require("tls").checkServerIdentity(serverName, cert) } : {}) } : undefined;
  if (process.env.DATABASE_URL) {
    if (!ssl) return process.env.DATABASE_URL;
    // node-postgres lets sslmode=… in the URL override the ssl object, so drop it — TLS comes from DB_SSL / DB_SSL_CA.
    const u = new URL(process.env.DATABASE_URL);
    for (const k of ["sslmode", "sslrootcert", "sslcert", "sslkey", "uselibpqcompat"]) u.searchParams.delete(k);
    return { connectionString: u.toString(), ssl } as any;
  }
  return { host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || "groupskope", password: process.env.DB_PASSWORD || "groupskope",
    database: process.env.DB_NAME || "groupskope", ...(ssl ? { ssl } : {}) };
}

export const db: Knex = knex({ client: "pg", connection: connection(), pool: { min: 2, max: 10 } });
export const newId = () => require("crypto").randomUUID() as string;
export const now = () => new Date();
