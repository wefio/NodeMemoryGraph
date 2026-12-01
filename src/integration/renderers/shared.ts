import type { InformationView, PreparedInformationOutput } from "../../core/information-view.ts";
import { prepareInformationOutput } from "../information-output.ts";

/** Explicit memory tools already have domain limits (retrieval, excerpts and
 * follow-up counts). Do not apply a second 8k cutoff to exact evidence or a
 * successful write acknowledgement. Context consumers use their own budget.
 */
export function prepareMemorySurface(views: readonly InformationView[]): PreparedInformationOutput {
  return prepareInformationOutput(views, { maxCharacters: Number.MAX_SAFE_INTEGER });
}
