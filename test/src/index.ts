import "dotenv/config";
import { setupAudit } from "./setup-audit.js";

async function main(): Promise<void> {
  await setupAudit();
  console.log("Audit enabled.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Error:", err);
    process.exit(1);
  });