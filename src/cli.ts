#!/usr/bin/env node
import { parseArgs } from "node:util";
import { COMMANDS, COMMAND_USAGE, runCommand, type Command } from "./client/commands.js";
import { startDaemon } from "./daemon.js";
import { loadEnvFile } from "./env.js";
import { callTool, firstText } from "./mcpClient.js";
import { initProject } from "./project/init.js";
import { VERSION } from "./version.js";

const USAGE = `Usage:
  mem-port serve [--port <port>] [--data-dir <dir>] [--env-file <path>]
  mem-port export --library-id <id> [--port <port>] [--memory-types t1,t2] [--since <iso date>]
  mem-port import --library-id <id> --in <path> [--mode merge|overwrite] [--on-conflict skip|update] [--dry-run] [--port <port>]
  mem-port init [<project dir>] [--user <handle>] [--search-scope both|project|global] [--library-id <id>] [--port <port>]
                [--name <mcp server name>] [--no-register]
  mem-port --version

Browse and edit a library through the running daemon:
${COMMAND_USAGE}`;

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;

  switch (command) {
    case "--version":
    case "-v": {
      console.log(VERSION);
      break;
    }

    case "--help":
    case "-h":
    case "help": {
      console.log(USAGE);
      break;
    }

    case "serve":
    case undefined: {
      const { values } = parseArgs({
        args: rest,
        options: {
          port: { type: "string" },
          "data-dir": { type: "string" },
          "env-file": { type: "string" },
        },
      });
      // Before resolveConfig reads anything, and only for `serve` — the client
      // subcommands talk to an already-configured daemon over HTTP.
      loadEnvFile(values["env-file"]);
      await startDaemon({
        port: values.port ? Number(values.port) : undefined,
        dataDir: values["data-dir"],
      });
      break;
    }

    case "export": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "library-id": { type: "string" },
          port: { type: "string", default: "8787" },
          "memory-types": { type: "string" },
          since: { type: "string" },
        },
      });
      if (!values["library-id"]) {
        console.error(USAGE);
        process.exit(1);
      }
      const result = await callTool(Number(values.port), values["library-id"], "export_library", {
        memory_types: values["memory-types"]?.split(","),
        since: values.since,
      });
      console.log(firstText(result));
      break;
    }

    case "import": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "library-id": { type: "string" },
          in: { type: "string" },
          mode: { type: "string", default: "merge" },
          "on-conflict": { type: "string" },
          "dry-run": { type: "boolean" },
          port: { type: "string", default: "8787" },
        },
      });
      if (!values["library-id"] || !values.in) {
        console.error(USAGE);
        process.exit(1);
      }
      const result = await callTool(Number(values.port), values["library-id"], "import_library", {
        bundle_path: values.in,
        mode: values.mode,
        on_conflict: values["on-conflict"],
        dry_run: values["dry-run"],
      });
      console.log(firstText(result));
      break;
    }

    case "init": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          user: { type: "string" },
          "search-scope": { type: "string" },
          "library-id": { type: "string" },
          port: { type: "string" },
          name: { type: "string", default: "mem-port" },
          "no-register": { type: "boolean" },
        },
      });
      if (positionals.length > 1) {
        console.error(USAGE);
        process.exit(1);
      }
      const report = await initProject({
        dir: positionals[0],
        user: values.user,
        searchScope: values["search-scope"],
        libraryId: values["library-id"],
        port: values.port ? Number(values.port) : undefined,
        serverName: values.name!,
        register: !values["no-register"],
      });
      console.log(report.join("\n"));
      break;
    }

    default:
      if ((COMMANDS as readonly string[]).includes(command)) {
        console.log(await runCommand(command as Command, rest));
        break;
      }
      console.error(`Unknown command: ${command}`);
      console.error(USAGE);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
