import fs from "node:fs";
import path from "node:path";
import { BannerRuleSchema, type BannerRule } from "./schema.js";

export function loadBannerRules(rulesDir = path.resolve("rules")): BannerRule[] {
  if (!fs.existsSync(rulesDir)) return [];
  const files = fs
    .readdirSync(rulesDir)
    .filter((f) => f.endsWith(".json"))
    .sort();

  const rules: BannerRule[] = [];
  for (const file of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(rulesDir, file), "utf8"));
    const parsed = BannerRuleSchema.parse(raw);
    rules.push(parsed);
  }
  return rules.sort((a, b) => a.priority - b.priority);
}
