import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isLoopbackHost, loadConfig, loadSharingConfig } from "../src/config.mjs";

describe("manager gateway config", () => {
  it("uses a loopback default and accepts provider configuration", () => {
    const config = loadConfig({
      MANAGER_GATEWAY_RESEARCH_BASE_URL: "http://127.0.0.1:9000/v1",
      MANAGER_GATEWAY_RESEARCH_MODEL: "local-test",
      MANAGER_GATEWAY_MAX_SESSIONS: "3"
    });
    assert.deepEqual(config.server, {
      host: "127.0.0.1",
      port: 43118,
      token: undefined,
      corsOrigin: "*",
      stateDir: config.server.stateDir
    });
    assert.deepEqual(config.research, {
      baseUrl: "http://127.0.0.1:9000/v1",
      apiKey: undefined,
      model: "local-test"
    });
    assert.equal(config.codex.model, undefined);
    assert.equal(config.maxSessions, 3);
    assert.equal(isLoopbackHost(config.server.host), true);
  });

  it("requires a token for a non-loopback listener", () => {
    assert.throws(() => loadConfig({ MANAGER_GATEWAY_HOST: "0.0.0.0" }), /MANAGER_GATEWAY_TOKEN is required/);
  });

  it("accepts the Manager shared control environment variable", () => {
    const config = loadConfig({ CODEX_ACCOUNTS_MANAGER_CONTROL_TOKEN: "shared-control-token" });
    assert.equal(config.manager.token, "shared-control-token");
  });

  it("passes the Workbench data service URL and token through configuration", () => {
    const config = loadConfig({
      WORKBENCH_DATA_URL: "http://127.0.0.1:43119",
      WORKBENCH_DATA_TOKEN: "workbench-data-token"
    });
    assert.equal(config.workbenchDataUrl, "http://127.0.0.1:43119");
    assert.equal(config.workbenchDataToken, "workbench-data-token");
  });

  it("accepts an accounting-only Codex model hint for no-interface devices", () => {
    const config = loadConfig({ MANAGER_GATEWAY_CODEX_MODEL: "gpt-6-astra" });
    assert.equal(config.codex.model, "gpt-6-astra");
  });

  it("rejects a relative Codex home to keep Manager and Gateway auth aligned", () => {
    assert.throws(
      () => loadConfig({ MANAGER_GATEWAY_CODEX_HOME: "./codex-home" }),
      /MANAGER_GATEWAY_CODEX_HOME must be an absolute path/
    );
  });

  it("rejects an ephemeral external port so browser configuration stays stable", () => {
    assert.throws(
      () => loadConfig({ MANAGER_GATEWAY_PORT: "0" }),
      /MANAGER_GATEWAY_PORT must be an integer from 1 to 65535/
    );
  });
});

describe("standalone sharing Relay config", () => {
  it("uses an independent state directory and a loopback listener by default", () => {
    const env = { MANAGER_GATEWAY_SHARING_BOOTSTRAP_TOKEN: "test-enrollment" };
    const config = loadSharingConfig(env);
    assert.equal(config.server.host, "127.0.0.1");
    assert.equal(config.server.port, 43120);
    assert.notEqual(config.sharing.stateDir, loadConfig(env).sharing.stateDir);
    assert.throws(() => loadSharingConfig({}), /MANAGER_GATEWAY_SHARING_BOOTSTRAP_TOKEN is required/);
  });

  it("uses the configured address and state directory with sharing authentication alone", () => {
    const config = loadSharingConfig({
      MANAGER_GATEWAY_HOST: "100.64.0.1",
      MANAGER_GATEWAY_PORT: "43122",
      MANAGER_GATEWAY_SHARING_BOOTSTRAP_TOKEN: "test-enrollment",
      MANAGER_GATEWAY_SHARING_STATE_DIR: "test-sharing-state"
    });
    assert.equal(config.server.host, "100.64.0.1");
    assert.equal(config.server.port, 43122);
    assert.deepEqual(config.sharing, { bootstrapToken: "test-enrollment", stateDir: "test-sharing-state" });
  });
});
