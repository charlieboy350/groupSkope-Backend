// PM2 on EC2:  npm ci && npm run build && npm run db:migrate && pm2 start ecosystem.config.js && pm2 save
// (run from the backend repo root)
module.exports = { apps: [{ name: "groupskope-api", script: "dist/src/index.js", cwd: __dirname, instances: 1, exec_mode: "fork",
  env: { NODE_ENV: "production", PORT: 4000 }, max_memory_restart: "512M", error_file: "./logs/err.log", out_file: "./logs/out.log" }] };
