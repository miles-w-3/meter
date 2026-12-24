// Submission reasons are machine codes, not safe display strings. In particular,
// backend diagnostics may contain request data or provider error bodies.
export function terminalResult(result:{status:string;reason:string;answer?:string;outputLimited?:boolean}):string | undefined {
  if (result.status==='done') {
    const answer=result.answer?.trim() ? result.answer : undefined;
    if (result.outputLimited) return answer
      ? `${answer}\n\n[The response reached its output limit and may be incomplete.]`
      : '[The response reached its output limit without returning final text.]';
    return answer ?? '[The request completed without final text.]';
  }
  if (result.status!=='unanswered') return undefined;
  switch (result.reason) {
    case 'aborted': return 'The request was stopped before a final answer was returned.';
    case 'interrupted': return 'The request was interrupted before a final answer was returned. Check /status before retrying.';
    case 'model_error': return 'The model returned an error before a final answer was available. Check /status before retrying.';
    case 'restart_limit': return 'The request stopped after repeated interruptions. Check /status before retrying.';
    case 'no_model': return 'No model was available for this request. Select one with /model before retrying.';
    case 'nothing_to_answer': return 'The request ended without an answer.';
    case 'turn_limit': return 'The request reached its turn limit before a final answer was returned.';
    case 'recalled': return 'The queued request was recalled before it was answered.';
    case 'discarded_after_recall': return 'The queued request was discarded after a recall and was not answered.';
    case 'reset': return 'The request ended because the conversation was reset.';
    case 'stale': return 'The queued request was no longer valid and was not answered.';
    default: return 'The request ended without an answer. Check /status before retrying.';
  }
}
