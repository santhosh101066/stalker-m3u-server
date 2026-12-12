import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const uiRepo = process.env.UI_REPO || "https://github.com/santhosh101066/stalker-ui.git";
const uiBranch = process.env.UI_BRANCH || "main";
const cacheDir = path.join(rootDir, ".ui-cache");
const publicDir = path.join(rootDir, "public");

const run = (cmd, cwd = rootDir, extraEnv = {}) => {
  console.log(`> ${cmd}`);
  execSync(cmd, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
};

if (!fs.existsSync(path.join(cacheDir, ".git"))) {
  fs.rmSync(cacheDir, { recursive: true, force: true });
  run(`git clone --depth 1 --branch ${uiBranch} ${uiRepo} "${cacheDir}"`);
} else {
  run(`git fetch origin ${uiBranch} && git checkout ${uiBranch} && git reset --hard origin/${uiBranch}`, cacheDir);
}

run("npm ci", cacheDir);
run("npm run build -- --mode production", cacheDir, { VITE_API_HOST: "/" });

const distDir = path.join(cacheDir, "dist");
if (!fs.existsSync(distDir)) {
  throw new Error("UI build succeeded but dist/ folder was not found.");
}

fs.mkdirSync(publicDir, { recursive: true });
for (const entry of fs.readdirSync(publicDir)) {
  if (entry === "uploads" || entry === "stalker-logo.svg") continue;
  fs.rmSync(path.join(publicDir, entry), { recursive: true, force: true });
}

fs.cpSync(distDir, publicDir, { recursive: true });
console.log("UI synced to public/ successfully.");
