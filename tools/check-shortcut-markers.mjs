import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(new URL("../apps/voter-portal/package.json", import.meta.url));
const { parseSync } = await import(pathToFileURL(require.resolve("rolldown/experimental")).href);

export function isSourcePath(path) {
  return /^(apps|tools)\//.test(path)
    && /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/.test(path)
    && !/\.d\.[cm]?ts$/.test(path)
    && !/(?:^|\/)(?:node_modules|dist|build|coverage|vendor|generated|output|\.wrangler)\//.test(path);
}

function markers(source, path) {
  if (!source.includes("ponytail:")) return [];
  const lang = /\.tsx$/.test(path) ? "tsx" : /\.[cm]?ts$/.test(path) ? "ts" : "jsx";
  const parsed = parseSync(path, source, { lang });
  if (parsed.errors.length) throw new Error(`Cannot parse ${path}`);
  return parsed.comments.flatMap((comment) => comment.value.split("\n").flatMap((line, index) => {
    const text = line.replace(/^\s*\*?\s*/, "").trim();
    if (!text.startsWith("ponytail:")) return [];
    return [{ text, line: source.slice(0, comment.start).split("\n").length + index }];
  }));
}

export function checkSource(before, after, path = "source.js") {
  const existing = new Map();
  for (const { text } of markers(before, path)) existing.set(text, (existing.get(text) ?? 0) + 1);
  const findings = [];
  for (const { text, line } of markers(after, path)) {
    if (existing.get(text)) {
      existing.set(text, existing.get(text) - 1);
      continue;
    }
    const fields = text.slice("ponytail:".length).split(";").map((field) => field.trim());
    if (["ceiling", "revisit", "upgrade"].some((name) =>
      !fields.some((field) => new RegExp(`^${name}\\s*=\\s*\\S`).test(field)))) {
      findings.push(`${path}:${line}: ponytail comments require non-empty ceiling, revisit, and upgrade fields`);
    }
  }
  return findings;
}

function checkWorkingTree(base) {
  if (!base) throw new Error("Supply the reviewed base commit or ref");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const baseSha = git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim();
  const basePaths = new Set(git("ls-tree", "-r", "--name-only", "-z", baseSha, "--", "apps", "tools").split("\0"));
  const changedPaths = new Set([
    ...git("diff", "--name-only", "--diff-filter=ACMR", "-z", baseSha, "--", "apps", "tools").split("\0"),
    ...git("ls-files", "--others", "--exclude-standard", "-z", "--", "apps", "tools").split("\0"),
  ]);
  const findings = [];
  for (const path of changedPaths) {
    if (!isSourcePath(path)) continue;
    const before = basePaths.has(path) ? git("show", `${baseSha}:${path}`) : "";
    findings.push(...checkSource(before, readFileSync(resolve(root, path), "utf8"), path));
  }
  if (findings.length) throw new Error(findings.join("\n"));
  console.log("Changed JavaScript/TypeScript shortcut comments passed.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    checkWorkingTree(process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
