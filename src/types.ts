export interface Env {
  AI: Ai;
  SESSION: DurableObjectNamespace<import("./session").CoachSession>;
  REVIEW: Workflow<ReviewParams>;
}

export type Role = "system" | "user" | "assistant";
export type Message = { role: Role; content: string };

export type ReviewParams = { sessionId: string };

export type Review = {
  summary: string;
  strengths: string[];
  improvements: string[];
  score: number;
};

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as const;
