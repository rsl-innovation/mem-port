type TextBlock = { type: "text"; text: string };

/**
 * A tool result's content is a list of blocks, not necessarily one text block.
 * The tools the CLI calls return text alone today, but reading
 * by type rather than by index keeps that assumption from being load-bearing.
 */
type ResourceBlock = { type: "resource"; resource: { uri: string; mimeType: string; text: string } };

interface ToolCallResult {
  content: Array<TextBlock | ResourceBlock>;
  isError?: boolean;
}

/** The text block a tool returned, ignoring any other block alongside it. */
export function firstText(result: ToolCallResult): string | undefined {
  return result.content.find((block): block is TextBlock => block.type === "text")?.text;
}

interface RpcResponse<T> {
  error?: { message: string };
  result?: T;
}

/** One JSON-RPC exchange with the daemon, which answers as JSON or as a single SSE event. */
async function rpc<T>(url: string, headers: Record<string, string>, method: string, params: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => undefined)) as { error?: unknown } | undefined;
    const reason = typeof body?.error === "string" ? `: ${body.error}` : "";
    const hint = res.status === 401 ? " (set MEM_PORT_API_KEY)" : "";
    throw new Error(`mem-port daemon returned HTTP ${res.status}${reason}${hint}`);
  }

  const text = await res.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  const payload = JSON.parse(dataLine ? dataLine.slice("data: ".length) : text) as RpcResponse<T>;

  if (payload.error) {
    throw new Error(`MCP error: ${payload.error.message}`);
  }
  if (!payload.result) {
    throw new Error("Malformed MCP response: missing result");
  }
  return payload.result;
}

/** What the daemon at `url` tells a client connecting with these headers. */
export async function serverInstructions(url: string, headers: Record<string, string>): Promise<string> {
  const result = await rpc<{ instructions?: string }>(url, headers, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "mem-port-cli", version: "0" },
  });
  return result.instructions ?? "";
}

/**
 * A minimal MCP-over-HTTP client for the CLI's subcommands.
 * Talks to a running `mem-port serve` daemon exactly like any other MCP
 * client would, over the same Streamable HTTP endpoint with the same
 * library-id header — no separate DB access path for the CLI.
 *
 * `target` is a port on this machine, or a full endpoint URL.
 */
export async function callTool(
  target: number | string,
  libraryId: string,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<ToolCallResult> {
  const url = typeof target === "number" ? `http://127.0.0.1:${target}/mcp` : target;
  let result: ToolCallResult;
  try {
    result = await rpc<ToolCallResult>(
      url,
      { "library-id": libraryId, ...headers },
      "tools/call",
      { name, arguments: args }
    );
  } catch (err) {
    // fetch reports every network failure as a TypeError.
    if (err instanceof TypeError) {
      throw new Error(`Couldn't reach mem-port daemon at ${url}. Is it running? (mem-port serve)`);
    }
    throw err;
  }

  if (result.isError) {
    throw new Error(`Tool error: ${firstText(result)}`);
  }
  return result;
}
