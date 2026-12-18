import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const sourceDir = path.resolve(root, "../src/sql");
const targetDir = path.resolve(root, "../dist/sql");
fs.mkdirSync(targetDir, { recursive: true });

for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".sql")) continue;
  fs.copyFileSync(path.join(sourceDir, entry.name), path.join(targetDir, entry.name));
}

const cliDir = path.resolve(root, "../dist/cli");
for (const entry of fs.readdirSync(cliDir, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
  fs.chmodSync(path.join(cliDir, entry.name), 0o755);
}
