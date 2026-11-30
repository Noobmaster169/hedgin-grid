/**
 * Read-only: the running bot's margin figures beside Phoenix's own (see README, "Checking the bot's margin figures
 * against Phoenix"). In production run the built one: `npm run check-margin [bot url]`. This is the same, run from
 * source: `npx tsx scripts/check-margin.ts [bot url]`. Exit 0: within tolerance; 1: a row is not (named); 2: a side
 * could not be read.
 */
import { main } from "../src/checkMarginCli.js";

await main();
