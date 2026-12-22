import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ModelRequest {
  authorization?: string;
  body: {
    model: string;
    messages: Array<{ role: string; content: unknown }>;
    tools?: Array<{ function: { name: string } }>;
    thinking?: unknown;
    reasoning_effort?: unknown;
  };
}

type Reply =
  | { text: string }
  | { tool: string; args: Record<string, unknown> }
  | { status: number; error: string };

/** OpenAI-compatible chat completions server that answers from a script. */
export class FakeModel {
  readonly requests: ModelRequest[] = [];
  private replies: Reply[] = [];
  private server?: Server;

  script(...replies: Reply[]): void {
    this.requests.length = 0;
    this.replies = replies;
  }

  async start(): Promise<number> {
    this.server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (!request.url?.endsWith('/chat/completions')) {
        response.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString()) as ModelRequest['body'];
      this.requests.push({ authorization: request.headers.authorization, body });
      const reply = this.replies.shift() ?? { status: 400, error: 'unexpected request' };
      if ('status' in reply) {
        response
          .writeHead(reply.status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: reply.error } }));
        return;
      }
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({
          id: 'chatcmpl-smoke',
          object: 'chat.completion.chunk',
          created: 0,
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if ('tool' in reply) {
        const call = {
          index: 0,
          id: `call_${this.requests.length}`,
          type: 'function',
          function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
        };
        response.write(chunk({ role: 'assistant', tool_calls: [call] }, null));
        response.write(chunk({}, 'tool_calls'));
      } else {
        response.write(chunk({ role: 'assistant', content: reply.text }, null));
        response.write(chunk({}, 'stop'));
      }
      response.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '0.0.0.0', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    await new Promise((resolve) => (this.server ? this.server.close(resolve) : resolve(undefined)));
  }
}
