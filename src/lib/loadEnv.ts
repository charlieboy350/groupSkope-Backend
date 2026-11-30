import fs from "fs";
import path from "path";
import dotenv from "dotenv";

/**
 * One env file: backend/.env — the same file on your Mac and on the EC2 server.
 * Real environment variables always win (PM2 sets NODE_ENV=production; `npm run dev` switches off WhatsApp and
 * background jobs on your Mac). Read from the backend folder (the process cwd — PM2's ecosystem.config.js sets it).
 * Keep in sync with knexfile.js.
 */
const p = path.join(process.cwd(), ".env");
if (fs.existsSync(p)) dotenv.config({ path: p, quiet: true } as any);
