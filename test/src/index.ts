import "dotenv/config";
import { setupAudit } from "./setup-audit.js";

async function main(): Promise<void> {
  await setupAudit();
  console.log("Аудит настроен.");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Ошибка:", err);
    process.exit(1);
  });