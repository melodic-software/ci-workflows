import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

export type Block = Readonly<Record<string, unknown>>;

export interface ModelRequest {
  readonly system?: unknown;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
  readonly tools?: readonly { readonly name: string; readonly description?: string }[];
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

function streamReply(response: http.ServerResponse, block: Block, delta: Block): void {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const id = `msg_${randomUUID()}`;
  const stopReason = block.type === "tool_use" ? "tool_use" : "end_turn";
  const events: readonly Block[] = [
    {
      type: "message_start",
      message: { id, type: "message", role: "assistant", model: "m", content: [], usage },
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage },
    { type: "message_stop" },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

export function toolResultsIn({ messages }: ModelRequest): ReadonlyMap<string, string> {
  const blocks = messages.flatMap(({ content }) =>
    Array.isArray(content) ? (content as readonly Block[]) : [],
  );
  return new Map(
    blocks
      .filter(({ type }) => type === "tool_result")
      .map((block) => [String(block.tool_use_id), JSON.stringify(block.content)]),
  );
}

export async function startStandInModel(
  answer: (request: ModelRequest) => ToolCall | undefined | Promise<ToolCall | undefined>,
) {
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    if (!/\/v1\/messages(?:\?|$)/u.test(request.url ?? "")) {
      response.writeHead(404).end("{}");
      return;
    }
    const call = await answer(JSON.parse(body) as ModelRequest);
    if (call === undefined) {
      streamReply(response, { type: "text", text: "" }, { type: "text_delta", text: "Done." });
      return;
    }
    streamReply(
      response,
      { type: "tool_use", id: call.id, name: call.name, input: {} },
      { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
