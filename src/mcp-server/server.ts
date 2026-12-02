import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RegistryStore } from "../registry/store.js";
import { SuperAgentDatabase } from "../storage/db.js";
import { TicketService } from "../ticket/service.js";
import { CodexWorkerRunner } from "../worker-codex/runner.js";
import { GeminiWorkerTracker } from "../worker-gemini/tracker.js";
import {
  CONSOLE_RESOURCE_URI,
  readConsoleHtml,
  type SuperAgentAppContext,
} from "./context.js";
import { registerAppOnlyTools } from "./tools-app.js";
import { registerOrchestratorTools } from "./tools-orchestrator.js";

export interface CreateServerOptions {
  dataDir: string;
  consoleHtmlPath: string;
  outputSchemaPath: string;
}

export interface SuperAgentServerBundle {
  server: McpServer;
  context: SuperAgentAppContext;
  close: () => void;
}

export function createSuperAgentServer(
  opts: CreateServerOptions
): SuperAgentServerBundle {
  const storage = new SuperAgentDatabase(opts.dataDir);
  const registry = new RegistryStore(storage);
  const tickets = new TicketService(storage);
  tickets.reconcileOrphans();

  const codexRunner = new CodexWorkerRunner(
    storage,
    registry,
    tickets,
    opts.outputSchemaPath
  );
  const geminiTracker = new GeminiWorkerTracker(registry, tickets, () => {
    codexRunner.drainQueuedFollowups();
  });

  const context: SuperAgentAppContext = {
    storage,
    registry,
    tickets,
    codexRunner,
    geminiTracker,
    syncEngineTools: () => {},
    consoleHtmlPath: opts.consoleHtmlPath,
    outputSchemaPath: opts.outputSchemaPath,
  };

  const server = new McpServer({
    name: "superagent-hub",
    version: "0.1.0",
  });

  registerAppResource(
    server,
    "SuperAgent Console",
    CONSOLE_RESOURCE_URI,
    {
      description: "SuperAgent 侧边控制台与工单进度看板",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: CONSOLE_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: readConsoleHtml(context.consoleHtmlPath),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    })
  );

  registerOrchestratorTools(server, context);
  registerAppOnlyTools(server, context);

  const orphanTimer = setInterval(() => {
    try {
      tickets.reconcileOrphansIfNeeded();
    } catch (error) {
      console.error("定时回收孤儿运行失败", error);
    }
  }, 60_000).unref();

  return {
    server,
    context,
    close: () => {
      clearInterval(orphanTimer);
      storage.close();
    },
  };
}
