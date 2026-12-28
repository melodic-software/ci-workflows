import fs from "node:fs";
import path from "node:path";
import process from "node:process";

export function stageInvestigationFiles({ core, env = process.env }) {
  fs.mkdirSync(env.STAGE_DIR, { recursive: true });
  let pivot = env.PRECHECK_PIVOT === "true";
  const events = [];
  const summaries = {};
  for (const [envKey, targetName, evt] of [
    ["EXPLORE_ART", "explore.md", "explored"],
    ["RESEARCH_ART", "research.md", "researched"],
  ]) {
    const name = env[envKey];
    if (!name) continue;
    const full = path.join(env.ARTIFACT_DIR, name);
    if (!fs.existsSync(full)) continue;
    const payload = JSON.parse(fs.readFileSync(full, "utf8"));
    if (payload.existing_fix_detected === true) pivot = true;
    if (typeof payload.markdown === "string" && payload.markdown.trim() !== "") {
      fs.writeFileSync(
        path.join(env.STAGE_DIR, targetName),
        `${payload.markdown.trim()}\n`,
        "utf8",
      );
      events.push(evt);
      summaries[targetName] = {
        summary: payload.summary,
        affectedFiles: payload.affected_files,
      };
    }
  }
  core.setOutput("pivot", String(pivot));
  core.setOutput("events", events.join(","));
  core.setOutput("summaries", JSON.stringify(summaries));
}
