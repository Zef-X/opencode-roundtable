import type {
  SessionClient,
  SessionPromptResult,
} from "../session-client.js";

export interface PromptCall {
  sessionId: string;
  agent: string;
  prompt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type PromptHandler = (call: PromptCall) => Promise<SessionPromptResult> | SessionPromptResult;

export class FakeSessionClient implements SessionClient {
  readonly created: string[] = [];
  readonly createdAgents: Array<string | undefined> = [];
  readonly deleted: string[] = [];
  readonly aborted: string[] = [];
  readonly prompts: PromptCall[] = [];
  private nextId = 1;
  private readonly handler: PromptHandler;

  constructor(handler: PromptHandler) {
    this.handler = handler;
  }

  async createSession(agent?: string): Promise<string> {
    const id = `session-${this.nextId++}`;
    this.created.push(id);
    this.createdAgents.push(agent);
    return id;
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.deleted.push(sessionId);
  }

  async abortSession(sessionId: string): Promise<void> {
    this.aborted.push(sessionId);
  }

  async promptAgent(call: PromptCall): Promise<SessionPromptResult> {
    this.prompts.push(call);
    return await this.handler(call);
  }
}
