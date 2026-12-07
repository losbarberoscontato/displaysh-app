import { endpoint, json } from "../_shared/http.ts";
import { requireServiceInvocation, rpc, serviceClient } from "../_shared/supabase.ts";

type Candidate = { evidence_id: string | null; storage_path: string };

Deno.serve((request) => endpoint(request, async () => {
  requireServiceInvocation(request);
  const candidates = await rpc<Candidate[]>("contract_evidence_purge_candidates", { p_limit: 100 });
  const storage = serviceClient().storage.from("contract-evidence");
  let purged = 0;
  for (const candidate of candidates) {
    const { error } = await storage.remove([candidate.storage_path]);
    if (error) continue;
    if (candidate.evidence_id) await rpc("mark_contract_evidence_purged", {
      p_evidence_id: candidate.evidence_id, p_storage_path: candidate.storage_path,
    });
    purged++;
  }
  return json(request, { purged });
}));
