// Copies the built plugin into the vault's plugin folder.
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const vault = process.env.VAULT;
if (!vault) {
  console.error("Set VAULT to the vault folder, e.g. VAULT=~/notes/my-vault npm run install-vault");
  process.exit(1);
}
const dest = join(vault, ".obsidian/plugins/vault-autocommit");
mkdirSync(dest, { recursive: true });
for (const f of ["main.js", "manifest.json"]) copyFileSync(f, join(dest, f));
console.log(`installed to ${dest}`);
