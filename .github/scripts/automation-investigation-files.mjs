import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PLAIN_LANGUAGE = /^(?!(?:mermaid|geojson|topojson|stl)$)[\w+#.-]+$/iu;

/**
 * Published text loads nothing and hides no address: images, HTML and drawn code blocks lose their
 * effect, and each link shows its address. It changes code too, so that no parsing can be fooled.
 */
export function toPlainReport(text) {
  return String(text ?? "")
    .replace(/<(https?:\/\/[^\s<>]+)>/giu, "$1")
    .replace(/<(?=[a-z/!?])/giu, "< ")
    .replaceAll("![", "! [")
    .replaceAll("](", "] (")
    .replaceAll("]:", "] :")
    .replace(/(`{3,}|~{3,})([^\S\n]*)([^\s`]+)/gu, (all, fence, space, language) =>
      PLAIN_LANGUAGE.test(language) ? all : `${fence}${space}text`,
    );
}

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
        `${toPlainReport(payload.markdown).trim()}\n`,
        "utf8",
      );
      events.push(evt);
      summaries[targetName] = {
        summary: toPlainReport(payload.summary),
        affectedFiles: payload.affected_files,
      };
    }
  }
  core.setOutput("pivot", String(pivot));
  core.setOutput("events", events.join(","));
  core.setOutput("summaries", JSON.stringify(summaries));
}
