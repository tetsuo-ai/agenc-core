import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readAgenCDaemonProcessStart } from "../../app-server/daemon-instance-identity.js";
import { type DaemonRuntimeInfo, readDaemonRuntimeInfo, resolveAgenCDaemonRuntimeInfoPath } from "../../app-server/daemon-runtime-info.js";
import type { ValidationResult } from "../validation.js";
import {
  disableAllPluginsOp,
  formatPluginList,
  installPluginOp,
  listInstalledPlugins,
  setPluginEnabledOp,
  uninstallPluginOp,
  updatePluginOp,
  validatePluginPath,
  type PluginCliIo,
  type PluginListResult,
  type InstalledPluginSummary,
  type PluginScope,
} from "./pluginOperations.js";
import {
  addMarketplaceOp,
  readMarketplaceIndex,
  type Fetcher,
  type MarketplaceOperationOptions,
  removeMarketplaceOp,
  upgradeMarketplaceOp,
} from "../marketplace/marketplace.js";
import {
  buildMarketplaceCatalog,
  ensureOfficialMarketplace,
  refreshStaleMarketplaces,
  installRequiresSignature,
  resolveMarketplaceInstallTarget,
  PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
  PLUGIN_MARKETPLACE_INSTALL_KIND,
  type MarketplaceCatalogDocument,
  type MarketplaceCatalogPluginRow,
} from "../marketplace/catalog-cli.js";
import {
  redactPluginInstallSource,
  type PluginInstallSource,
} from "../resolution.js";

export type AgenCPluginCliCommand =
  | {
      readonly kind: "list";
      readonly json: boolean;
      /** Installed plugins only: no marketplace refresh, no update check. */
      readonly noRefresh?: boolean;
    }
  | { readonly kind: "validate"; readonly path: string; readonly marketplace: boolean; readonly json: boolean }
  | { readonly kind: "install"; readonly source: string; readonly scope: PluginScope; readonly name?: string; readonly force: boolean }
  | { readonly kind: "uninstall"; readonly pluginId: string; readonly scope: PluginScope; readonly keepData: boolean }
  | { readonly kind: "update"; readonly pluginId: string; readonly scope: PluginScope; readonly source?: string }
  | { readonly kind: "enable"; readonly pluginId: string; readonly path?: string }
  | { readonly kind: "disable"; readonly pluginId: string }
  | { readonly kind: "disable-all" }
  | { readonly kind: "marketplace-list"; readonly json: boolean }
  | { readonly kind: "marketplace-add"; readonly source: string; readonly name?: string; readonly ref?: string; readonly sparse?: string; readonly force: boolean }
  | { readonly kind: "marketplace-remove"; readonly name: string }
  | { readonly kind: "marketplace-upgrade"; readonly name?: string }
  | { readonly kind: "marketplace-catalog"; readonly product?: string; readonly json: boolean }
  | {
      readonly kind: "marketplace-install";
      readonly pluginId: string;
      readonly product?: string;
      readonly scope: PluginScope;
      readonly force: boolean;
      readonly json: boolean;
    }
  | { readonly kind: "help"; readonly text: string }
  | { readonly kind: "error"; readonly message: string };

export interface AgenCPluginCliOptions extends MarketplaceOperationOptions {
  readonly agencHome?: string;
  readonly pluginStorageRoot: string;
  readonly sessionTempRoot: string;
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly io?: PluginCliIo;
}

export function pluginListWithCatalog(
  result: PluginListResult,
  catalog: MarketplaceCatalogDocument,
): PluginListResult {
  return { ...result, plugins: result.plugins.map((plugin) => {
    const matches = catalog.marketplaces.flatMap((marketplace) =>
      marketplace.plugins.filter((row) => {
        if (row.name !== plugin.name) return false;
        return marketplaceRowMatchesInstalledPlugin(plugin, marketplace.name, row);
      }),
    );
    const current = matches.length === 1 ? matches[0] : undefined;
    const signedInstall = plugin.verificationState === "verified" ||
      plugin.verificationState === "failed" || plugin.payloadDigest !== undefined;
    const updateVerificationState = plugin.payloadDigest !== undefined &&
      current?.payloadDigest !== undefined ? "verified" : "unavailable";
    return { ...plugin,
      ...(current !== undefined ? { lastRefreshTime: current.lastRefreshTime } : {}),
      ...(signedInstall ? { updateVerificationState } : {}),
      updateAvailable: signedInstall
        ? plugin.payloadDigest !== undefined && current?.payloadDigest !== undefined &&
          plugin.payloadDigest !== current.payloadDigest
        : plugin.version !== undefined && current?.version !== undefined &&
          plugin.version !== current.version,
    };
  }) };
}

function marketplaceRowMatchesInstalledPlugin(
  plugin: InstalledPluginSummary,
  marketplaceName: string,
  row: Pick<MarketplaceCatalogPluginRow, "source">,
): boolean {
  // Recorded provenance follows its marketplace, even when the marketplace
  // moves the plugin to another source. Only an install without it falls
  // back to matching the exact source: repository and subdirectory.
  if (plugin.marketplace !== undefined) return plugin.marketplace === marketplaceName;
  if (row.source.type === "git") {
    const normalizePath = (path: string | undefined): string =>
      path?.replace(/^\.\//u, "").replace(/\/$/u, "") ?? "";
    return plugin.sourceLocation === row.source.url &&
      normalizePath(plugin.sourcePath) === normalizePath(row.source.path);
  }
  return plugin.sourceLocation === row.source.path;
}

export function formatAgenCPluginCliHelpText(): string {
  return [
    "Usage: agenc plugin <command> [options]",
    "",
    "Commands:",
    "  list [--json] [--no-refresh]                   List installed plugins",
    "  validate <path> [--marketplace] [--json]       Validate a plugin or marketplace manifest",
    "  install <source> [--scope <user|project|local>]  Install from ./path, npm, git, tarball, or mcpb",
    "  uninstall <id> [--scope <user|project|local>]  Remove an installed plugin",
    "  update <id> [--source <source>]                Refresh an installed plugin from its source",
    "  enable <id> [--path <path>]                    Enable a plugin in user config",
    "  disable <id>                                   Disable a plugin in user config",
    "  disable-all                                    Disable every currently enabled plugin",
    "  marketplace list [--json]                      List configured marketplaces",
    "  marketplace add <path|git|url|github> [--name <name>]",
    "                                                   Add local, git, URL, or GitHub marketplace",
    "  marketplace remove <name>                      Remove a marketplace",
    "  marketplace upgrade [name]                     Refresh git or local marketplaces",
    "  marketplace catalog [--product <id>] [--json]  List installable plugins per marketplace",
    "  marketplace install <plugin@marketplace>       Install a catalog plugin",
    "                     [--product <id>] [--scope user|project] [--force] [--json]",
    "",
    "List options:",
    "  --no-refresh      Read installed plugins only: no marketplace refresh or update check",
    "",
    "Install options:",
    "  --name <name>     Set the installed plugin ID or marketplace name",
    "  --force           Replace an existing install",
    "  --keep-data       Keep plugin data during uninstall",
    "",
    "Marketplace options:",
    "  --ref <ref>       Git branch, tag, or revision to checkout",
    "  --sparse <path>   Git sparse-checkout path containing marketplace.json",
    "",
    "Examples:",
    "  agenc plugin list",
    "  agenc plugin install ./my-plugin --scope project",
    "  agenc plugin enable my-plugin",
    "  agenc plugin marketplace add ./marketplace --name team",
  ].join("\n");
}

export function parseAgenCPluginCliArgs(
  argv: readonly string[],
): AgenCPluginCliCommand | null {
  if (argv[0] !== "plugin") return null;
  const action = argv[1];
  if (action === undefined || action === "--help" || action === "-h") {
    return { kind: "help", text: formatAgenCPluginCliHelpText() };
  }
  switch (action) {
    case "list":
      return parseList(argv.slice(2));
    case "validate":
      return parseValidate(argv.slice(2));
    case "install":
      return parseInstall(argv.slice(2));
    case "uninstall":
      return parseUninstall(argv.slice(2));
    case "update":
      return parseUpdate(argv.slice(2));
    case "enable":
      return parseEnable(argv.slice(2));
    case "disable":
      return parseDisable(argv.slice(2));
    case "disable-all":
      return parseDisableAll(argv.slice(2));
    case "marketplace":
      return parseMarketplace(argv.slice(2));
    default:
      return { kind: "error", message: `unknown plugin command: ${action}` };
  }
}

/**
 * Names the plugin components a non-user-scope (repository-controlled)
 * install will silently strip: hooks and MCP servers declared by the
 * canonical manifest.
 */
async function detectProvenanceStrippedComponents(
  pluginRoot: string,
): Promise<string[]> {
  let manifest: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(pluginRoot, ".agenc-plugin", "plugin.json"), "utf8"),
    );
    if (parsed !== null && typeof parsed === "object") {
      manifest = parsed as Record<string, unknown>;
    }
  } catch {
    // No readable canonical manifest means there is nothing to report here.
  }
  const stripped: string[] = [];
  if (manifest.hooks !== undefined) {
    stripped.push("hooks");
  }
  if (manifest.mcpServers !== undefined) {
    stripped.push("MCP servers");
  }
  return stripped;
}

/** Desktop can start the catalog first. Follow the first live daemon in this home. */
async function followCatalogDaemon(options: AgenCPluginCliOptions) {
  if (!options.agencHome) return;
  const path = resolveAgenCDaemonRuntimeInfoPath(options.agencHome);
  const controller = new AbortController();
  let followed: DaemonRuntimeInfo | undefined;
  let staleId: string | undefined;
  let recheckAt = 0;
  const check = async () => {
    if (controller.signal.aborted) return;
    let current = readDaemonRuntimeInfo(path);
    if (!followed) {
      if (!current?.instanceId || !current.processStart || (current.instanceId === staleId && Date.now() < recheckAt)) return;
      // A timeout or an unreadable start token does not establish a stale identity.
      const start = await readAgenCDaemonProcessStart(current.pid).catch(() => null);
      if (start !== current.processStart) {
        staleId = current.instanceId;
        recheckAt = start === null ? Date.now() + 1_000 : Infinity;
        return;
      }
      followed = current;
      recheckAt = Date.now() + 5_000;
      current = readDaemonRuntimeInfo(path);
    }
    // A read error also returns null. Check the bound process even in that case.
    if (current && (current.stopping || current.instanceId !== followed.instanceId ||
        current.pid !== followed.pid || current.processStart !== followed.processStart)) {
      return controller.abort();
    }
    // A crash can leave the record unchanged. Signal zero only checks for existence.
    try {
      process.kill(followed.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return controller.abort();
    }
    // A reused PID still answers signal zero. Never stall the stop check on a slow probe.
    if (Date.now() >= recheckAt) {
      recheckAt = Infinity;
      const bound = followed;
      void readAgenCDaemonProcessStart(bound.pid).catch(() => null).then(start => {
        if (start !== null && start !== bound.processStart) controller.abort();
        recheckAt = Date.now() + 5_000;
      });
    }
  };
  // Share an in-flight identity check between the timer and the next download.
  let pending: Promise<void> | undefined;
  const poll = () => pending ??= check().finally(() => { pending = undefined; });
  await poll();
  const timer = setInterval(poll, 100).unref();
  const fetcher: Fetcher = options.fetcher ?? globalThis.fetch;
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const guarded: Fetcher = async (url, init) => {
    await poll();
    signal.throwIfAborted();
    const combined = init?.signal && init.signal !== signal ? AbortSignal.any([signal, init.signal]) : signal;
    return fetcher(url, { ...init, signal: combined });
  };
  return { options: { ...options, signal, fetcher: guarded }, dispose: () => clearInterval(timer) };
}

export async function runAgenCPluginCli(
  command: AgenCPluginCliCommand,
  options: AgenCPluginCliOptions,
): Promise<number> {
  const downloads = command.kind === "marketplace-catalog" || (command.kind === "list" && !command.noRefresh)
    ? await followCatalogDaemon(options) : undefined;
  return executePluginCommand(command, downloads?.options ?? options).finally(downloads?.dispose);
}

async function executePluginCommand(
  command: AgenCPluginCliCommand,
  options: AgenCPluginCliOptions,
): Promise<number> {
  const io = options.io ?? { stdout: process.stdout, stderr: process.stderr };
  try {
    switch (command.kind) {
      case "help":
        io.stdout.write(`${command.text}\n`);
        return 0;
      case "error":
        io.stderr.write(`agenc: ${command.message}\n`);
        io.stderr.write(`${formatAgenCPluginCliHelpText()}\n`);
        return 1;
      case "list": {
        const result = await listInstalledPlugins(options);
        let freshResult = result;
        // The update check refreshes a marketplace older than its window and
        // fetches the pinned manifests of installed plugins. A client that
        // lists plugins before anyone asked for updates (AgenC Desktop at
        // startup and in its composer) reads with --no-refresh: from disk only.
        if (command.noRefresh !== true) {
          try {
            await refreshStaleMarketplaces(options);
            freshResult = pluginListWithCatalog(result,
              await buildMarketplaceCatalog(options, undefined, true, true,
                (marketplaceName, row) => result.plugins.some((plugin) => {
                  return row.name === plugin.name &&
                    marketplaceRowMatchesInstalledPlugin(plugin, marketplaceName, row);
                })));
          } catch {
            // Local installed inventory remains usable if a marketplace is broken.
          }
        }
        io.stdout.write(command.json
          ? `${JSON.stringify(freshResult, null, 2)}\n`
          : `${formatPluginList(freshResult)}\n`);
        return 0;
      }
      case "validate": {
        const result = await validatePluginPath(command.path, {
          marketplace: command.marketplace,
          workspaceRoot: options.workspaceRoot,
        });
        io.stdout.write(command.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : `${formatValidationResult(result)}\n`);
        return result.success ? 0 : 1;
      }
      case "install": {
        const result = await installPluginOp({
          ...options,
          source: command.source,
          scope: command.scope,
          ...(command.name !== undefined ? { name: command.name } : {}),
          force: command.force,
        });
        io.stdout.write(
          `Installed plugin ${result.plugin.id} to ${result.scope} scope: ${result.destination}\n`,
        );
        // Workspace-resident plugin content is repository-controlled, which
        // strips hooks and MCP servers at load time (plugins/loader.ts). Say
        // so at install time instead of letting those components vanish
        // silently.
        if (result.scope !== "user") {
          const stripped = await detectProvenanceStrippedComponents(
            result.destination,
          );
          if (stripped.length > 0) {
            io.stderr.write(
              `Warning: this plugin ships ${stripped.join(" and ")}, which do NOT load from ` +
                `${result.scope} scope (workspace content is repository-controlled). ` +
                `Install with --scope user to enable them.\n`,
            );
          }
        }
        return 0;
      }
      case "uninstall": {
        const result = await uninstallPluginOp({
          ...options,
          pluginId: command.pluginId,
          scope: command.scope,
          keepData: command.keepData,
        });
        io.stdout.write(
          `Uninstalled plugin ${result.pluginId}: ${result.removedRoots.length} path(s) removed\n`,
        );
        return 0;
      }
      case "update": {
        const result = await updatePluginOp({
          ...options,
          pluginId: command.pluginId,
          scope: command.scope,
          ...(command.source !== undefined ? { source: command.source } : {}),
        });
        io.stdout.write(
          `Updated plugin ${result.plugin.id} from ${formatPluginUpdateSource(result.source)}: ${result.destination}\n`,
        );
        return 0;
      }
      case "enable": {
        const result = await setPluginEnabledOp({
          ...options,
          pluginId: command.pluginId,
          enabled: true,
          ...(command.path !== undefined ? { path: command.path } : {}),
        });
        io.stdout.write(`Enabled plugin ${result.pluginId} in ${result.configPath}\n`);
        return 0;
      }
      case "disable": {
        const result = await setPluginEnabledOp({
          ...options,
          pluginId: command.pluginId,
          enabled: false,
        });
        io.stdout.write(`Disabled plugin ${result.pluginId} in ${result.configPath}\n`);
        return 0;
      }
      case "disable-all": {
        const result = await disableAllPluginsOp(options);
        io.stdout.write(`Disabled ${result.disabled.length} plugin(s) in ${result.configPath}\n`);
        return 0;
      }
      case "marketplace-list": {
        const index = await readMarketplaceIndex(options);
        const marketplaces = Object.values(index.marketplaces)
          .sort((a, b) => a.name.localeCompare(b.name));
        if (command.json) {
          io.stdout.write(`${JSON.stringify({ marketplaces }, null, 2)}\n`);
        } else if (marketplaces.length === 0) {
          io.stdout.write("No AgenC plugin marketplaces configured.\n");
        } else {
          io.stdout.write([
            "AgenC plugin marketplaces:",
            ...marketplaces.map((marketplace) =>
              `- ${marketplace.name} (${marketplace.sourceType}) ${marketplace.source}`),
          ].join("\n") + "\n");
        }
        return 0;
      }
      case "marketplace-add": {
        const result = await addMarketplaceOp({
          ...options,
          source: command.source,
          ...(command.name !== undefined ? { name: command.name } : {}),
          ...(command.ref !== undefined ? { ref: command.ref } : {}),
          ...(command.sparse !== undefined ? { sparse: command.sparse } : {}),
          force: command.force,
        });
        io.stdout.write(
          `${result.replaced ? "Updated" : "Added"} marketplace ${result.marketplace.name}: ${result.marketplace.installedPath}\n`,
        );
        return 0;
      }
      case "marketplace-remove": {
        const result = await removeMarketplaceOp({
          ...options,
          name: command.name,
        });
        io.stdout.write(`Removed marketplace ${result.marketplaceName}\n`);
        return 0;
      }
      case "marketplace-catalog": {
        // A profile with no marketplaces has nothing installable to report;
        // register the official one first so a fresh client sees the
        // shipped plugins instead of an empty shelf.
        await ensureOfficialMarketplace(options, addMarketplaceOp);
        await refreshStaleMarketplaces(options);
        const catalog = await buildMarketplaceCatalog(options, command.product, true);
        if (command.json) {
          io.stdout.write(`${JSON.stringify(catalog, null, 2)}\n`);
          return 0;
        }
        if (catalog.marketplaces.length === 0) {
          io.stdout.write("No AgenC plugin marketplaces configured.\n");
        }
        for (const marketplace of catalog.marketplaces) {
          io.stdout.write(`${marketplace.name} (${marketplace.sourceType}):\n`);
          for (const plugin of marketplace.plugins) {
            io.stdout.write(`- ${plugin.id} (${plugin.policy.installation})\n`);
          }
        }
        for (const failure of catalog.errors) {
          io.stderr.write(`agenc: marketplace ${failure.marketplace}: ${failure.message}\n`);
        }
        // A catalog that lists nothing because every marketplace failed is
        // an error; partial success is still a usable catalog.
        return catalog.errors.length > 0 && catalog.marketplaces.length === 0 ? 1 : 0;
      }
      case "marketplace-install": {
        const target = await resolveMarketplaceInstallTarget(
          options,
          command.pluginId,
          command.product,
        );
        const result = await installPluginOp({
          ...options,
          // Bundled marketplace entries are plain directory sources. Git
          // coordinates stay structured. requireSignature still applies to
          // both; a directory on disk is not a signature waiver.
          source:
            target.source.type === "local"
              ? target.source.path
              : target.source,
          scope: command.scope,
          name: target.pluginName,
          marketplace: target.marketplaceName,
          force: command.force,
          requireSignature: installRequiresSignature(target.record),
        });
        if (command.json) {
          io.stdout.write(`${JSON.stringify({
            schemaVersion: PLUGIN_MARKETPLACE_CATALOG_SCHEMA_VERSION,
            kind: PLUGIN_MARKETPLACE_INSTALL_KIND,
            ok: true,
            pluginId: `${target.pluginName}@${target.marketplaceName}`,
            marketplace: target.marketplaceName,
            ...(command.product !== undefined ? { product: command.product } : {}),
            plugin: result.plugin,
            destination: result.destination,
            scope: result.scope,
            resolutionKind: result.resolutionKind,
            signatureVerified: result.signatureVerified,
          }, null, 2)}\n`);
        } else {
          io.stdout.write(
            `Installed ${target.pluginName}@${target.marketplaceName} to ${result.destination}` +
              `${result.signatureVerified ? " (signature verified)" : ""}\n`,
          );
        }
        return 0;
      }
      case "marketplace-upgrade": {
        const result = await upgradeMarketplaceOp({
          ...options,
          ...(command.name !== undefined ? { name: command.name } : {}),
        });
        io.stdout.write(`Upgraded ${result.upgraded.length} marketplace(s)\n`);
        for (const skipped of result.skipped) {
          io.stdout.write(`Skipped marketplace ${skipped.marketplace.name}: ${skipped.reason}\n`);
        }
        return 0;
      }
    }
  } catch (error) {
    io.stderr.write(`agenc: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function parseList(args: readonly string[]): AgenCPluginCliCommand {
  let json = false;
  let noRefresh = false;
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      return { kind: "help", text: formatAgenCPluginCliHelpText() };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--no-refresh") {
      noRefresh = true;
      continue;
    }
    return { kind: "error", message: `plugin list does not accept argument '${arg}'` };
  }
  return { kind: "list", json, ...(noRefresh ? { noRefresh: true } : {}) };
}

function parseValidate(args: readonly string[]): AgenCPluginCliCommand {
  let json = false;
  let marketplace = false;
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      return { kind: "help", text: formatAgenCPluginCliHelpText() };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--marketplace") {
      marketplace = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return { kind: "error", message: `unknown plugin validate option: ${arg}` };
    }
    positional.push(arg);
  }
  if (positional.length !== 1) {
    return { kind: "error", message: "plugin validate requires exactly one path" };
  }
  return { kind: "validate", path: positional[0]!, marketplace, json };
}

function parseInstall(args: readonly string[]): AgenCPluginCliCommand {
  let scope: PluginScope = "user";
  let name: string | undefined;
  let force = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help", text: formatAgenCPluginCliHelpText() };
    if (arg === "--force") {
      force = true;
      continue;
    }
      const parsed = parseValueOption(args, i, arg, ["--scope", "--name"]);
      if (parsed !== null) {
        i = parsed.nextIndex;
        if (parsed.value.length === 0) {
          return { kind: "error", message: `${parsed.name} requires a value` };
        }
        if (parsed.name === "--scope") {
        const parsedScope = parseScope(parsed.value);
        if (parsedScope === null) return { kind: "error", message: "--scope must be user, project, or local" };
        scope = parsedScope;
      } else {
        name = parsed.value;
      }
      continue;
    }
    if (arg.startsWith("-")) return { kind: "error", message: `unknown plugin install option: ${arg}` };
    positional.push(arg);
  }
  if (positional.length !== 1) {
    return { kind: "error", message: "plugin install requires exactly one source" };
  }
  return {
    kind: "install",
    source: positional[0]!,
    scope,
    ...(name !== undefined ? { name } : {}),
    force,
  };
}

function parseUninstall(args: readonly string[]): AgenCPluginCliCommand {
  let scope: PluginScope = "user";
  let keepData = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help", text: formatAgenCPluginCliHelpText() };
    if (arg === "--keep-data") {
      keepData = true;
      continue;
    }
    const parsed = parseValueOption(args, i, arg, ["--scope"]);
    if (parsed !== null) {
      i = parsed.nextIndex;
      if (parsed.value.length === 0) {
        return { kind: "error", message: `${parsed.name} requires a value` };
      }
      const parsedScope = parseScope(parsed.value);
      if (parsedScope === null) return { kind: "error", message: "--scope must be user, project, or local" };
      scope = parsedScope;
      continue;
    }
    if (arg.startsWith("-")) return { kind: "error", message: `unknown plugin uninstall option: ${arg}` };
    positional.push(arg);
  }
  if (positional.length !== 1) {
    return { kind: "error", message: "plugin uninstall requires exactly one plugin name" };
  }
  return { kind: "uninstall", pluginId: positional[0]!, scope, keepData };
}

function parseUpdate(args: readonly string[]): AgenCPluginCliCommand {
  let scope: PluginScope = "user";
  let source: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help", text: formatAgenCPluginCliHelpText() };
    const parsed = parseValueOption(args, i, arg, ["--scope", "--source"]);
    if (parsed !== null) {
      i = parsed.nextIndex;
      if (parsed.value.length === 0) {
        return { kind: "error", message: `${parsed.name} requires a value` };
      }
      if (parsed.name === "--scope") {
        const parsedScope = parseScope(parsed.value);
        if (parsedScope === null) return { kind: "error", message: "--scope must be user, project, or local" };
        scope = parsedScope;
      } else {
        source = parsed.value;
      }
      continue;
    }
    if (arg.startsWith("-")) return { kind: "error", message: `unknown plugin update option: ${arg}` };
    positional.push(arg);
  }
  if (positional.length !== 1) {
    return { kind: "error", message: "plugin update requires exactly one plugin name" };
  }
  return {
    kind: "update",
    pluginId: positional[0]!,
    scope,
    ...(source !== undefined ? { source } : {}),
  };
}

function parseEnable(args: readonly string[]): AgenCPluginCliCommand {
  let path: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help", text: formatAgenCPluginCliHelpText() };
    const parsed = parseValueOption(args, i, arg, ["--path"]);
    if (parsed !== null) {
      i = parsed.nextIndex;
      if (parsed.value.length === 0) {
        return { kind: "error", message: `${parsed.name} requires a value` };
      }
      path = parsed.value;
      continue;
    }
    if (arg.startsWith("-")) return { kind: "error", message: `unknown plugin enable option: ${arg}` };
    positional.push(arg);
  }
  if (positional.length !== 1) {
    return { kind: "error", message: "plugin enable requires exactly one plugin name" };
  }
  return {
    kind: "enable",
    pluginId: positional[0]!,
    ...(path !== undefined ? { path } : {}),
  };
}

function parseDisable(args: readonly string[]): AgenCPluginCliCommand {
  if (args.length !== 1 || args[0] === "--help" || args[0] === "-h") {
    return args[0] === "--help" || args[0] === "-h"
      ? { kind: "help", text: formatAgenCPluginCliHelpText() }
      : { kind: "error", message: "plugin disable requires exactly one plugin name" };
  }
  return { kind: "disable", pluginId: args[0]! };
}

function parseDisableAll(args: readonly string[]): AgenCPluginCliCommand {
  if (args.length === 0) return { kind: "disable-all" };
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { kind: "help", text: formatAgenCPluginCliHelpText() };
  }
  return { kind: "error", message: "plugin disable-all accepts no arguments" };
}

function parseMarketplace(args: readonly string[]): AgenCPluginCliCommand {
  const action = args[0];
  if (action === undefined || action === "--help" || action === "-h") {
    return { kind: "help", text: formatAgenCPluginCliHelpText() };
  }
  switch (action) {
    case "list":
      return parseMarketplaceList(args.slice(1));
    case "add":
      return parseMarketplaceAdd(args.slice(1));
    case "remove":
      return parseMarketplaceRemove(args.slice(1));
    case "upgrade":
      return parseMarketplaceUpgrade(args.slice(1));
    case "catalog":
      return parseMarketplaceCatalog(args.slice(1));
    case "install":
      return parseMarketplaceInstall(args.slice(1));
    default:
      return { kind: "error", message: `unknown plugin marketplace command: ${action}` };
  }
}

function parseMarketplaceList(args: readonly string[]): AgenCPluginCliCommand {
  let json = false;
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") return { kind: "help", text: formatAgenCPluginCliHelpText() };
    return { kind: "error", message: `plugin marketplace list does not accept argument '${arg}'` };
  }
  return { kind: "marketplace-list", json };
}

function parseMarketplaceAdd(args: readonly string[]): AgenCPluginCliCommand {
  let name: string | undefined;
  let ref: string | undefined;
  let sparse: string | undefined;
  let force = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help", text: formatAgenCPluginCliHelpText() };
    if (arg === "--force") {
      force = true;
      continue;
    }
    const parsed = parseValueOption(args, i, arg, ["--name", "--ref", "--sparse"]);
    if (parsed !== null) {
      i = parsed.nextIndex;
      if (parsed.value.length === 0) {
        return { kind: "error", message: `${parsed.name} requires a value` };
      }
      if (parsed.name === "--name") name = parsed.value;
      if (parsed.name === "--ref") ref = parsed.value;
      if (parsed.name === "--sparse") sparse = parsed.value;
      continue;
    }
    if (arg.startsWith("-")) return { kind: "error", message: `unknown marketplace add option: ${arg}` };
    positional.push(arg);
  }
  if (positional.length !== 1) {
    return { kind: "error", message: "plugin marketplace add requires exactly one source" };
  }
  return {
    kind: "marketplace-add",
    source: positional[0]!,
    ...(name !== undefined ? { name } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(sparse !== undefined ? { sparse } : {}),
    force,
  };
}

function parseMarketplaceRemove(args: readonly string[]): AgenCPluginCliCommand {
  if (args.length !== 1 || args[0] === "--help" || args[0] === "-h") {
    return args[0] === "--help" || args[0] === "-h"
      ? { kind: "help", text: formatAgenCPluginCliHelpText() }
      : { kind: "error", message: "plugin marketplace remove requires exactly one name" };
  }
  return { kind: "marketplace-remove", name: args[0]! };
}

/** `plugin marketplace catalog [--product <id>] [--json]` */
function parseMarketplaceCatalog(args: readonly string[]): AgenCPluginCliCommand {
  let product: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      return { kind: "help", text: formatAgenCPluginCliHelpText() };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--product") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { kind: "error", message: "plugin marketplace catalog --product requires a value" };
      }
      product = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--product=")) {
      product = arg.slice("--product=".length);
      if (product.length === 0) {
        return { kind: "error", message: "plugin marketplace catalog --product requires a value" };
      }
      continue;
    }
    return { kind: "error", message: `plugin marketplace catalog does not accept argument '${arg}'` };
  }
  return { kind: "marketplace-catalog", ...(product !== undefined ? { product } : {}), json };
}

/** `plugin marketplace install <plugin@marketplace> [--product <id>] [--scope <scope>] [--force] [--json]` */
function parseMarketplaceInstall(args: readonly string[]): AgenCPluginCliCommand {
  let product: string | undefined;
  let scope: PluginScope = "user";
  let force = false;
  let json = false;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      return { kind: "help", text: formatAgenCPluginCliHelpText() };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--product" || arg.startsWith("--product=")) {
      const value = arg.startsWith("--product=")
        ? arg.slice("--product=".length)
        : args[++index];
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        return { kind: "error", message: "plugin marketplace install --product requires a value" };
      }
      product = value;
      continue;
    }
    if (arg === "--scope" || arg.startsWith("--scope=")) {
      const value = arg.startsWith("--scope=")
        ? arg.slice("--scope=".length)
        : args[++index];
      if (value !== "user" && value !== "project") {
        return { kind: "error", message: "plugin marketplace install --scope must be 'user' or 'project'" };
      }
      scope = value;
      continue;
    }
    if (arg.startsWith("-")) {
      return { kind: "error", message: `plugin marketplace install does not accept argument '${arg}'` };
    }
    positional.push(arg);
  }
  const [pluginId, ...rest] = positional;
  if (pluginId === undefined || rest.length > 0) {
    return { kind: "error", message: "plugin marketplace install requires exactly one <plugin@marketplace> argument" };
  }
  return {
    kind: "marketplace-install",
    pluginId,
    ...(product !== undefined ? { product } : {}),
    scope,
    force,
    json,
  };
}

function parseMarketplaceUpgrade(args: readonly string[]): AgenCPluginCliCommand {
  if (args.length === 0) return { kind: "marketplace-upgrade" };
  if (args.length === 1 && args[0] !== "--help" && args[0] !== "-h") {
    return { kind: "marketplace-upgrade", name: args[0]! };
  }
  if (args.length === 1) return { kind: "help", text: formatAgenCPluginCliHelpText() };
  return { kind: "error", message: "plugin marketplace upgrade accepts at most one name" };
}

function parseValueOption(
  args: readonly string[],
  index: number,
  arg: string,
  names: readonly string[],
): { readonly name: string; readonly value: string; readonly nextIndex: number } | null {
  for (const name of names) {
    if (arg === name) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { name, value: "", nextIndex: index };
      }
      return { name, value, nextIndex: index + 1 };
    }
    if (arg.startsWith(`${name}=`)) {
      return { name, value: arg.slice(name.length + 1), nextIndex: index };
    }
  }
  return null;
}

function parseScope(value: string): PluginScope | null {
  return value === "user" || value === "project" || value === "local" ? value : null;
}

function formatPluginUpdateSource(source: PluginInstallSource): string {
  const redacted = redactPluginInstallSource(source);
  return typeof redacted === "string" ? redacted : redacted.url;
}

function formatValidationResult(result: ValidationResult): string {
  const kind = result.success ? "Valid" : "Invalid";
  const lines = [`${kind} ${result.fileType}: ${result.filePath}`];
  if (result.errors.length > 0) {
    lines.push("Errors:");
    lines.push(...result.errors.map((error) => `- ${error.path}: ${error.message}`));
  }
  if (result.warnings.length > 0) {
    lines.push("Warnings:");
    lines.push(...result.warnings.map((warning) => `- ${warning.path}: ${warning.message}`));
  }
  return lines.join("\n");
}
