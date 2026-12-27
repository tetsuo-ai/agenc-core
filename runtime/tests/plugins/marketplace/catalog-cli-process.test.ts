import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { readAgenCDaemonProcessStart } from "../../../src/app-server/daemon-instance-identity.js";
import { resolveAgenCDaemonRuntimeInfoPath, writeDaemonRuntimeInfo } from "../../../src/app-server/daemon-runtime-info.js";
import { addMarketplaceOp } from "./marketplace.js";
import { pluginSignaturePayloadBytes } from "../resolution.js";

async function processMarket(prefix: string, count = 1) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const pluginStorageRoot = join(root, "plugins");
  const workspaceRoot = join(root, "workspace");
  const market = join(root, "market");
  await mkdir(join(market, ".agenc-plugin"), { recursive: true });
  await mkdir(workspaceRoot);
  await writeFile(join(market, ".agenc-plugin", "marketplace.json"), JSON.stringify({
    metadata: { name: "team" },
    plugins: Array.from({ length: count }, (_, index) => {
      const name = count === 1 ? "remote" : `remote-${String(index).padStart(2, "0")}`;
      return {
        name,
        source: { source: "git", url: "https://github.com/team/plugins.git", sha: "a".repeat(40),
          ...(count === 1 ? {} : { path: name }) },
        policy: { installation: "AVAILABLE", authentication: "ON_USE" },
      };
    }),
  }));
  await addMarketplaceOp({ pluginStorageRoot, workspaceRoot, source: market, name: "team" });
  return { root, pluginStorageRoot, workspaceRoot };
}

async function signedProcessMarket(prefix: string) {
  const fixture = await processMarket(prefix);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  await writeFile(join(fixture.root, "plugin-publishers.json"), JSON.stringify({ publishers: {
    team: { publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64") },
  } }));
  const manifest = Buffer.from(JSON.stringify({ name: "remote", version: "2.0.0" }));
  await writeFile(join(fixture.root, "manifest.json"), manifest);
  await writeFile(join(fixture.root, "signature.json"), JSON.stringify({ publisher: "team", files: {},
    signature: sign(null, pluginSignaturePayloadBytes(manifest, {}), privateKey).toString("base64"),
  }));
  return fixture;
}

describe("pinned advert refresh across CLI processes", () => {
  it("keeps a verified update visible to later CLI processes", async () => {
    const { root, pluginStorageRoot, workspaceRoot } =
      await signedProcessMarket("agenc-signed-advert-process-");
    const testDir = dirname(fileURLToPath(import.meta.url));
    const catalogModule = pathToFileURL(resolve(testDir,
      "../../../src/plugins/marketplace/catalog-cli.ts")).href;
    const cliModule = pathToFileURL(resolve(testDir,
      "../../../src/plugins/cli/pluginCliCommands.ts")).href;
    const childScript = `
      import { readFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { buildMarketplaceCatalog } from ${JSON.stringify(catalogModule)};
      import { pluginListWithCatalog } from ${JSON.stringify(cliModule)};
      const [pluginStorageRoot, workspaceRoot, agencHome] = process.argv.slice(1);
      const fetcher = async (url) => new Response(await readFile(join(agencHome,
        url.endsWith('/plugin.json') ? 'manifest.json' : 'signature.json')));
      const result = await buildMarketplaceCatalog({ pluginStorageRoot, workspaceRoot, agencHome,
        fetcher }, undefined, true);
      const compared = pluginListWithCatalog({ plugins: [{ id: 'remote@team', name: 'remote',
        version: '1.0.0', enabled: true, root: '/installed', source: 'remote@team',
        sourceKind: 'marketplace', marketplace: 'team', verificationState: 'verified',
        sourceLocation: 'https://github.com/team/plugins.git',
        payloadDigest: 'sha256:old' }], errors: [] }, result).plugins[0];
      process.stdout.write(JSON.stringify({ digest: result.marketplaces[0]?.plugins[0]?.payloadDigest,
        updateAvailable: compared.updateAvailable,
        updateVerificationState: compared.updateVerificationState }));
    `;
    const run = () => new Promise<{ digest: string; updateAvailable: boolean; updateVerificationState: string }>((resolveResult, reject) => {
      const child = spawn(process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", childScript,
          pluginStorageRoot, workspaceRoot, root],
        { cwd: resolve(testDir, "../../.."), stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("error", reject);
      child.on("exit", (code) => code === 0 ? resolveResult(JSON.parse(stdout)) :
        reject(new Error(stderr || `child exited ${code}`)));
    });
    const first = await run();
    expect(first.digest).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(first).toMatchObject({ updateAvailable: true, updateVerificationState: "verified" });
    expect(await run()).toEqual(first);
    expect(await run()).toEqual(first);
  }, 20_000);

  it("claims one deadline before two processes fetch the same failing pin", async () => {
    const { root, pluginStorageRoot, workspaceRoot } =
      await processMarket("agenc-advert-process-");
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      setTimeout(() => { response.writeHead(404).end(); }, 200);
    });
    try {
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("missing test server port");
      const testDir = dirname(fileURLToPath(import.meta.url));
      const catalogModule = pathToFileURL(resolve(testDir,
        "../../../src/plugins/marketplace/catalog-cli.ts")).href;
      const childScript = `
        import { buildMarketplaceCatalog } from ${JSON.stringify(catalogModule)};
        const [pluginStorageRoot, workspaceRoot, agencHome, port] = process.argv.slice(1);
        const fetcher = async () => fetch('http://127.0.0.1:' + port);
        await buildMarketplaceCatalog({ pluginStorageRoot, workspaceRoot, agencHome, fetcher }, undefined, true);
      `;
      const run = () => new Promise<number>((resolveExit, reject) => {
        const child = spawn(process.execPath,
          ["--import", "tsx", "--input-type=module", "--eval", childScript,
            pluginStorageRoot, workspaceRoot, root, String(address.port)],
          { cwd: resolve(testDir, "../../.."), stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on("error", reject);
        child.on("exit", (code) => {
          if (code !== 0) reject(new Error(stderr || `child exited ${code}`));
          else resolveExit(code);
        });
      });
      expect(await Promise.all([run(), run()])).toEqual([0, 0]);
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 20_000);

  it("claims one recovery fetch across processes after the binding key disappears", async () => {
    const { root, pluginStorageRoot, workspaceRoot } =
      await signedProcessMarket("agenc-advert-recovery-process-");
    const testDir = dirname(fileURLToPath(import.meta.url));
    const catalogModule = pathToFileURL(resolve(testDir,
      "../../../src/plugins/marketplace/catalog-cli.ts")).href;
    const childScript = `
      import { appendFile, readFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { buildMarketplaceCatalog } from ${JSON.stringify(catalogModule)};
      const [pluginStorageRoot, workspaceRoot, agencHome, mode] = process.argv.slice(1);
      const fetcher = async (url) => {
        if (mode === 'offline') {
          if (url.endsWith('/plugin.json')) await appendFile(join(agencHome, 'attempts'), 'manifest\\n');
          throw new Error('offline');
        }
        return new Response(await readFile(join(agencHome,
          url.endsWith('/plugin.json') ? 'manifest.json' : 'signature.json')));
      };
      await buildMarketplaceCatalog({ pluginStorageRoot, workspaceRoot, agencHome,
        fetcher }, undefined, true);
    `;
    const run = (mode: "online" | "offline") => new Promise<void>((resolveExit, reject) => {
      const child = spawn(process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", childScript,
          pluginStorageRoot, workspaceRoot, root, mode],
        { cwd: resolve(testDir, "../../.."), stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("error", reject);
      child.on("exit", (code) => code === 0 ? resolveExit() :
        reject(new Error(stderr || `child exited ${code}`)));
    });
    await run("online");
    await rm(join(root, "private", "plugin-adverts", "binding-key"));
    await Promise.all([run("offline"), run("offline")]);
    expect((await readFile(join(root, "attempts"), "utf8")).trim().split("\n")).toEqual(["manifest"]);
  }, 20_000);
});

it.each([
  { initial: "running", name: "stops a separate catalog process during logo 20 and retries on the next run" },
  { initial: "missing", name: "follows a daemon that starts after the catalog process" },
  { initial: "stopped", name: "ignores a stale stop record and follows the next daemon" },
  { initial: "dead", name: "ignores a dead daemon and follows the next daemon" },
  { initial: "none", name: "finishes all 40 logos and exits without a daemon" },
])("$name", async ({ initial }) => {
  const { root, pluginStorageRoot, workspaceRoot } = await processMarket("catalog-stop-", 40);
  const runtimePath = resolveAgenCDaemonRuntimeInfoPath(root);
  const processStart = await readAgenCDaemonProcessStart(process.pid);
  if (!processStart) throw new Error("missing test process identity");
  const daemon = {
    pid: process.pid, instanceId: "test-instance", processStart,
    runtimeVersion: "test", commit: "test", buildTime: "test", startedAt: new Date().toISOString(),
  };
  if (initial === "running") writeDaemonRuntimeInfo(runtimePath, daemon);
  if (initial === "stopped" || initial === "dead") {
    writeDaemonRuntimeInfo(runtimePath, {
      ...daemon, instanceId: "old-instance", pid: initial === "dead" ? 2_147_483_647 : process.pid,
      processStart: "old-start", stopping: initial === "stopped",
    });
  }
  const started = Promise.withResolvers<void>();
  const midway = Promise.withResolvers<void>();
  const logo = Buffer.from("89504e470d0a1a0a1234", "hex");
  const requests: string[] = [];
  let interrupted = false;
  const server = createServer((request, response) => {
    started.resolve();
    const path = request.url!;
    requests.push(path.split("/").at(-1)!);
    if (path.endsWith("/plugin.json")) return response.end(JSON.stringify({ interface: { logo: "logo.png" } }));
    if (path.endsWith("/signature.json")) return response.writeHead(404).end();
    const held = initial !== "none" && path.endsWith("/remote-19/logo.png") && !interrupted;
    response.write(logo.subarray(0, 4));
    const timer = setTimeout(() => response.end(logo.subarray(4)), held ? 1600 : 35);
    response.on("close", () => {
      clearTimeout(timer);
      if (held) interrupted = !response.writableEnded;
    });
    if (held) midway.resolve();
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test server port");
    const script = `
      import { runAgenCPluginCli } from "./src/plugins/cli/pluginCliCommands.ts";
      const [pluginStorageRoot, workspaceRoot, agencHome, base] = process.argv.slice(1);
      const fetcher = (url, init) => fetch(base + new URL(url).pathname, init);
      process.exitCode = await runAgenCPluginCli({ kind: "marketplace-catalog", product: "desktop", json: true }, {
        pluginStorageRoot, workspaceRoot, agencHome, fetcher, sessionTempRoot: workspaceRoot,
        env: { AGENC_SKIP_OFFICIAL_MARKETPLACE: "1" },
      });
    `;
    const run = async () => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script,
        pluginStorageRoot, workspaceRoot, root, `http://127.0.0.1:${address.port}`],
        { cwd: fileURLToPath(new URL("../../../", import.meta.url)), stdio: ["ignore", "ignore", "inherit"], timeout: 10_000 });
      expect((await once(child, "exit"))[0]).toBe(0);
    };
    const cardRequests = ["plugin.json", "signature.json", "logo.png"];
    const cache = join(pluginStorageRoot, "marketplaces", ".logo-cache");
    const catalog = run();
    if (initial === "none") {
      await catalog;
      expect(requests).toEqual(Array(40).fill(cardRequests).flat());
      expect((await readdir(cache)).filter(file => file.endsWith(".png"))).toHaveLength(40);
      return;
    }
    const earlyExit = catalog.then(() => { throw new Error("catalog ended before logo 20"); });
    if (initial !== "running") {
      // The first request proves the child already checked its startup record.
      await Promise.race([started.promise, earlyExit]);
      await delay(500);
      writeDaemonRuntimeInfo(runtimePath, daemon);
    }
    await Promise.race([midway.promise, earlyExit]);
    const start = performance.now();
    writeDaemonRuntimeInfo(runtimePath, { ...daemon, stopping: true });
    await catalog;
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(interrupted).toBe(true);
    expect(requests).toEqual(Array(20).fill(cardRequests).flat());
    const files = await readdir(cache);
    expect(files.filter(file => file.endsWith(".png"))).toHaveLength(19);
    for (const file of files) {
      const bytes = await readFile(join(cache, file));
      if (file.endsWith(".png")) expect(bytes).toEqual(logo);
      else {
        expect(file).toMatch(/\.meta\.json$/u);
        const metadata = JSON.parse(bytes.toString());
        expect(metadata).not.toHaveProperty("advertClaim");
        if (!metadata.logoExt) expect(metadata).not.toHaveProperty("advertRetryAfter");
      }
    }
    await rm(runtimePath);
    requests.length = 0;
    await run();
    expect(requests).toEqual(Array(21).fill(cardRequests).flat());
    expect((await readdir(cache)).filter(file => file.endsWith(".png"))).toHaveLength(40);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
