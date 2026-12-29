import { getLogger } from "@logtape/logtape";
import { runAgent } from "~/agent/run-agent";
import { writeStepSummary } from "~/platform/summary";
import type { FlowResult } from "~/types/flow-result";

const log = getLogger(["szumrak", "flows", "ask"]);

export interface AskFlowInput {
  question: string;
}

/**
 * The ask flow: given a question, run the agent read-only against
 * `WORKSPACE_PATH` and write the answer to GITHUB_STEP_SUMMARY. Never
 * commits, pushes, or opens a PR — independent of the runner flow's
 * verify/PR gate (FR8).
 */
export async function runAskFlow({ question }: AskFlowInput): Promise<FlowResult> {
  const result = await runAgent(question, { readOnly: true });

  if (!result.succeeded) {
    log.error("agent_run_failed", { finalMessage: result.finalMessage });
    writeStepSummary(`Could not answer the question: ${result.finalMessage.slice(0, 300)}`);
    return { succeeded: false };
  }

  writeStepSummary(result.finalMessage, "✅");
  return { succeeded: true };
}
