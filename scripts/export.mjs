// npm run export [-- you@example.com]: downloads every reaction into export/<date>/ as plain files plus reactions.json.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const config = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
const setting = (name) => config.match(new RegExp(`"${name}":\\s*"([^"]+)"`))?.[1];
const email = process.argv[2];

const sql = `SELECT u.email AS account, r.* FROM reactions r JOIN users u ON u.id = r.user_id WHERE r.deleted_at IS NULL${
  email ? ` AND u.email = '${email.replaceAll("'", "''")}'` : ""} ORDER BY r.created_at`;
const out = execFileSync("npx", ["wrangler", "d1", "execute", setting("database_name"), "--remote", "--json", "--command", sql], {
  cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"],
});
const rows = JSON.parse(out)[0].results;
const accounts = [...new Set(rows.map((r) => r.account))];
if (accounts.length > 1) {
  console.error(`This vault has ${accounts.length} accounts. Say which one to export: npm run export -- <email>`);
  process.exit(1);
}

const dir = path.join(root, "export", new Date().toISOString().slice(0, 10));
fs.mkdirSync(path.join(dir, "media"), { recursive: true });

const names = new Set();
const jobs = rows.map((r) => {
  // Names are unique in practice; the id settles the rest
  const name = r.file_name && !names.has(r.file_name) ? r.file_name : `${r.id}-${r.file_name || path.basename(r.r2_key)}`;
  names.add(name);
  return { r, name };
});

const failed = [];
let saved = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const { r, name } = job;
    const file = path.join(dir, "media", path.basename(name));
    r.exported_file = `media/${path.basename(name)}`;
    if (!fs.existsSync(file)) {
      try {
        const res = await fetch(`${setting("R2_PUBLIC_URL")}/${r.r2_key}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        fs.writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
        fs.renameSync(`${file}.part`, file);
      } catch (err) {
        failed.push(`${name}: ${err.message}`);
        continue;
      }
    }
    saved++;
  }
}));

const keep = ["exported_file", "media_type", "mime_type", "user_notes", "ai_caption", "ai_vibes", "ai_ocr_text", "favorite", "sfw", "use_count", "source_url", "source_author", "source_text", "created_at", "id"];
fs.writeFileSync(path.join(dir, "reactions.json"), JSON.stringify(rows.map((r) => Object.fromEntries(keep.map((k) => [k, r[k]]))), null, 2));

console.log(`Saved ${saved} of ${rows.length} reactions to ${dir}`);
if (failed.length) {
  console.error(`Missing ${failed.length}. Run it again to retry:\n${failed.join("\n")}`);
  process.exit(1);
}
