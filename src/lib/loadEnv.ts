import fs from "fs";
import path from "path";
import dotenv from "dotenv";

/**
 * Env files, picked by NODE_ENV (no editing on the server):
 *   local  (NODE_ENV unset)       → .env
 *   server (NODE_ENV=production)  → .env.production, then .env for anything it doesn't set
 *   live   (NODE_ENV=live)        → .env.live, .env.production, .env — your Mac on the LIVE database (npm run dev:live)
 * Real environment variables always win; files never override them. Files are read from the backend
 * folder (the process cwd — PM2's ecosystem.config.js sets cwd to it). Keep in sync with knexfile.js.
 */
const mode = process.env.NODE_ENV || "development";
// "live" = local dev against the production database: .env.live overrides, the rest comes from .env.production.
const files = mode === "live" ? [".env.live", ".env.production", ".env"] : [`.env.${mode}`, ".env"];
for (const file of files) {
  const p = path.join(process.cwd(), file);
  if (fs.existsSync(p)) dotenv.config({ path: p, quiet: true } as any);
}
