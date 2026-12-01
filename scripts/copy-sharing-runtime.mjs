import { copyFile, mkdir } from "node:fs/promises";

const destination = new URL("../out/sharing/", import.meta.url);
await mkdir(destination, { recursive: true });
await copyFile(
  new URL("../integrations/manager-gateway/src/sharing-state.cjs", import.meta.url),
  new URL("sharing-state.cjs", destination)
);
