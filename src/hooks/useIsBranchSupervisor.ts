import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { useBranch } from "@/contexts/BranchContext";

/** Supervisor de la sucursal activa: rol Supervisor o delegación temporal vigente. */
export function useIsBranchSupervisor(): boolean {
  const { user } = useAuth();
  const { activeBranchId, isTemporarySupervisor } = useBranch();
  const userId = user?.id ?? null;

  const query = useQuery({
    queryKey: ["is-branch-supervisor", activeBranchId, userId],
    enabled: Boolean(activeBranchId && userId),
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("user_is_branch_supervisor_permanent" as any, {
        p_user_id: userId,
        p_branch_id: activeBranchId,
      } as any);
      if (error) throw error;
      return data === true;
    },
  });

  return isTemporarySupervisor || query.data === true;
}
