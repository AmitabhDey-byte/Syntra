export interface CustomAgentTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface CustomAgentClient {
  tools(): Promise<CustomAgentTool[]>;
  call<Result = unknown>(name: string, args?: Record<string, unknown>): Promise<Result>;
  close(): Promise<void>;
}

export function openCustomAgent(options?: {
  walletFile?: string;
  env?: Record<string, string | undefined>;
}): Promise<CustomAgentClient>;
