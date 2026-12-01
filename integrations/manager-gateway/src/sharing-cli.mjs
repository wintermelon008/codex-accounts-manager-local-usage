#!/usr/bin/env node
import { loadSharingConfig } from "./config.mjs";
import { createGatewayServer, listen } from "./server.mjs";
import { createSharingRelay } from "./sharing-relay.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`manager-sharing-relay

  MANAGER_GATEWAY_SHARING_BOOTSTRAP_TOKEN  首次注册设备使用的令牌
  MANAGER_GATEWAY_SHARING_STATE_DIR        状态目录，默认 ~/.local/state/codex-accounts-manager/sharing-relay
  MANAGER_GATEWAY_HOST                    监听地址，默认 127.0.0.1
  MANAGER_GATEWAY_PORT                    监听端口，默认 43120
`);
} else {
  try {
    const config = loadSharingConfig();
    const sharingRelay = createSharingRelay(config.sharing);
    await sharingRelay.init();

    const server = createGatewayServer({ config, sharingRelay, sharingOnly: true });
    const address = await listen(server, config.server.host, config.server.port);
    console.log(`[manager-sharing-relay] listening on ${address.host}:${address.port}`);

    const stop = () => server.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    console.error(`[manager-sharing-relay] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
