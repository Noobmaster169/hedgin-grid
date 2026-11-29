/**
 * The one-off import of the previous version's `data/grid.json` and `data/rpc-usage.jsonl` into the
 * database (see docs/cutover.md). In production run the built one: `npm run import-json`. This is the
 * same, run from source: `npx tsx scripts/import-json.ts` (and `--reset`, `--reset --yes-delete`).
 */
import { main } from "../src/store/importCli.js";

await main();
