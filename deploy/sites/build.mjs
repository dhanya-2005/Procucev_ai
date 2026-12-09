import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = resolve(process.argv[2] || "dist");
const projectId = process.env.VOXNOTE_SITE_ID;
const regularAssets = {
  "app.js": "text/javascript; charset=utf-8",
  "styles.css": "text/css; charset=utf-8",
  "pcm-worklet.js": "text/javascript; charset=utf-8",
  "icon.svg": "image/svg+xml",
};
const browserAssets = ["transport.js", "speech-worker.js"];
const assets = { "/": {
  contentType: "text/html; charset=utf-8",
  source: await readFile(resolve(root, "app/static/index.html"), "utf8"),
} };
for (const [file, contentType] of Object.entries(regularAssets)) {
  assets["/static/" + file] = {
    contentType,
    source: await readFile(resolve(root, "app/static", file), "utf8"),
  };
}
for (const file of browserAssets) {
  assets["/static/" + file] = {
    contentType: "text/javascript; charset=utf-8",
    source: await readFile(resolve(root, "deploy/browser", file), "utf8"),
  };
}

await mkdir(resolve(output, "server"), { recursive: true });
await mkdir(resolve(output, ".openai"), { recursive: true });
const worker = await readFile(resolve(root, "deploy/sites/worker.mjs"), "utf8");
await writeFile(resolve(output, "server/index.js"), "const CLIENT_ASSETS = " + JSON.stringify(assets) + ";\n" + worker);
const manifest = {
  project_id: projectId,
  d1: "DB",
  r2: null,
};
await writeFile(resolve(output, ".openai/hosting.json"), JSON.stringify(manifest, null, 2) + "\n");
await cp(resolve(root, "deploy/sites/migrations"), resolve(output, "drizzle"), { recursive: true });
