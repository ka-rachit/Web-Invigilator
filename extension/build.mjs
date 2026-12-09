import esbuild from "esbuild";
import { loadConfig } from "../companion/src/config.js";

const config = loadConfig();

await esbuild.build({
  entryPoints: ["extension/src/background.ts", "extension/src/toast.ts"],
  outdir: "extension/dist",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "chrome120",
  define: {
    __RELAY_PORT__: JSON.stringify(config.relayPort),
    __RELAY_TOKEN__: JSON.stringify(config.relayToken),
  },
});

console.log(`[build:extension] Bundled extension to extension/dist (port=${config.relayPort})`);
