import { keepPreviousData, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { dbSelectStrict, supabase } from "@/services/DatabaseService";
import { toast } from "sonner";
import { useBranch } from "@/contexts/BranchContext";
import { useAuth } from "@/contexts/AuthContext";
import { computeOperationalQuantities, fetchOperationalMapsForOrders } from "@/lib/orderOperational";
import { buildUserDisplayMap } from "@/lib/userDisplay";
import { resolveCreatorDisplayName } from "@/lib/deliveryCreatorName";
import { useBranchShiftGate } from "@/hooks/useBranchShiftGate";
import { getOpenCashShiftForBranch, orderBelongsToOpenCashShift, repairOpenShiftOrderCashShiftIds, openCashShiftFromGate } from "@/lib/openCashShift";
import { OPERATIONAL_STALE_MS, OPERATIONAL_LIST_BACKUP_POLL_MS, useAdaptiveRefetchInterval, useOperationalOrdersRealtime, invalidateOperationalOrderQueries } from "@/lib/queryEgress";

export interface KitchenOrderItem {
  id: string;
  description_snapshot: string;
  created_at?: string | null;
  quantity_ordered: number;
  quantity_pending_prepare: number;
  quantity_ready_available: number;
  quantity_dispatched: number;
  quantity_cancelled: number;
  tray_item_type?: "A" | "B" | "C" | null;
  tray_container_cost?: number;
  modifiers: { description: string }[];
  item_note?: string | null;
  sent_to_kitchen_at: string | null;
}

export interface KitchenOrder {
  card_id: string;
  id: string;
  order_number: number | null;
  order_code: string | null;
  order_type: "DINE_IN" | "TAKEOUT";
  is_special: boolean;
  is_tray_order?: boolean;
  created_by: string | null;
  created_by_name: string | null;
  table_name: string | null;
  split_code: string | null;
  sent_at: string;
  pending_prepare_count: number;
  items: KitchenOrderItem[];
  locked_for_editing?: boolean;
}

export interface ReadyOperationPayload {
  orderId: string;
  operationType: "partial" | "total";
  items: Array<{ order_item_id: string; quantity_ready: number }>;
}

function sortBySentAt<T extends { sent_at: string }>(rows: T[]) {
  return [...rows].sort((left, right) => new Date(left.sent_at).getTime() - new Date(right.sent_at).getTime());
}

export function useKitchenOrders() {
  const qc = useQueryClient();
  const { activeBranchId } = useBranch();
  const { user } = useAuth();
  const { data: shiftGate } = useBranchShiftGate();

  const adaptiveListPoll = useAdaptiveRefetchInterval(
    activeBranchId,
    OPERATIONAL_LIST_BACKUP_POLL_MS,
    Boolean(activeBranchId),
  );

  const query = useQuery({
    queryKey: ["kitchen-orders", activeBranchId, shiftGate?.shiftId ?? "_"],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      if (!activeBranchId) return [];

      // Repair en background (throttle interno); no bloquear el listado.
      void repairOpenShiftOrderCashShiftIds(activeBranchId);

      // Preferir gate con openedAt; sin openedAt hay que leer BD (filtro de turno).
      let openShift = openCashShiftFromGate(shiftGate);
      if (!openShift) {
        openShift = await getOpenCashShiftForBranch(activeBranchId, { strict: true });
      }
      if (!openShift) {
        if (shiftGate?.shiftId) {
          throw new Error("No se pudo leer el turno abierto de la sucursal");
        }
        return [];
      }

      const orders = (
        await dbSelectStrict<{
        id: string;
        order_number: number | null;
        order_code: string | null;
        order_type: string;
        is_special: boolean | null;
        is_tray_order?: boolean | null;
        created_by?: string | null;
        creado_por_usuario_express_nombre?: string | null;
        table_id: string | null;
        split_id: string | null;
        updated_at: string;
        sent_to_kitchen_at: string | null;
        locked_for_editing?: boolean | null;
        cash_shift_id?: string | null;
        created_at?: string | null;
      }>("orders", {
        select: "id, order_number, order_code, order_type, is_special, is_tray_order, created_by, creado_por_usuario_express_nombre, table_id, split_id, created_at, updated_at, sent_to_kitchen_at, status, locked_for_editing, cash_shift_id",
        branchId: activeBranchId,
        filters: [
          { column: "status", op: "in", value: ["SENT_TO_KITCHEN", "READY"] },
          { column: "cash_shift_id", op: "eq", value: openShift.id },
        ],
        orderBy: { column: "updated_at", ascending: true },
      })
      ).filter((o) => orderBelongsToOpenCashShift(o, openShift));

      if (orders.length === 0) return [];

      const creatorIds = Array.from(new Set(orders.map((order) => order.created_by).filter(Boolean))) as string[];
      const tableIdSet = new Set<string>(orders.map((o: any) => o.table_id).filter(Boolean));
      const tableIds = Array.from(tableIdSet);
      const splitIdSet = new Set<string>(orders.map((o: any) => o.split_id).filter(Boolean));
      const splitIds = Array.from(splitIdSet);
      const orderIds = orders.map((o) => o.id);

      const [creatorProfiles, tables, splits, items] = await Promise.all([
        creatorIds.length > 0
          ? dbSelectStrict<any>("profiles", {
              select: "id, first_name, full_name, username, alias, email",
              filters: [{ column: "id", op: "in", value: creatorIds }],
            })
          : Promise.resolve([] as any[]),
        tableIds.length > 0
          ? dbSelectStrict<{ id: string; name: string }>("restaurant_tables", {
              select: "id, name",
              filters: [{ column: "id", op: "in", value: tableIds }],
            })
          : Promise.resolve([] as { id: string; name: string }[]),
        splitIds.length > 0
          ? dbSelectStrict<any>("table_splits", {
              select: "id, split_code",
              filters: [{ column: "id", op: "in", value: splitIds }],
            })
          : Promise.resolve([] as any[]),
        dbSelectStrict<{
          id: string;
          order_id: string;
          description_snapshot: string;
          quantity: number;
          item_note?: string | null;
          tray_item_type?: "A" | "B" | "C" | null;
          tray_container_cost?: number | null;
          sent_to_kitchen_at: string | null;
          created_at?: string | null;
        }>("order_items", {
          select: "id, order_id, description_snapshot, quantity, item_note, tray_item_type, tray_container_cost, status, sent_to_kitchen_at, created_at",
          filters: [{ column: "order_id", op: "in", value: orderIds }],
          orderBy: { column: "created_at", ascending: true },
        }),
      ]);

      const creatorNameMap = buildUserDisplayMap(creatorProfiles);
      const tablesMap = Object.fromEntries(tables.map((t) => [t.id, t.name]));
      const splitsMap = Object.fromEntries((splits ?? []).map((s: any) => [s.id, s.split_code]));

      const itemIds = items.map((item) => item.id);
      const modsMap: Record<string, { description: string }[]> = {};

      const [mods, operationalMaps] = await Promise.all([
        itemIds.length > 0
          ? dbSelectStrict<any>("order_item_modifiers", {
              select: "id, order_item_id, modifiers(description)",
              filters: [{ column: "order_item_id", op: "in", value: itemIds }],
            })
          : Promise.resolve([] as any[]),
        fetchOperationalMapsForOrders(orderIds),
      ]);

      for (const modifier of mods ?? []) {
        const rawDescription = Array.isArray(modifier.modifiers)
          ? modifier.modifiers[0]?.description
          : modifier.modifiers?.description;
        const description = String(rawDescription ?? "").trim();
        if (!description) continue;
        if (!modsMap[modifier.order_item_id]) modsMap[modifier.order_item_id] = [];
        modsMap[modifier.order_item_id].push({ description });
      }

      const { readyMap, dispatchedTotalMap, cancelledPendingMap, cancelledReadyMap, cancelledDispatchedMap } =
        operationalMaps;

      const cards = orders.flatMap((order) => {
        const mappedItems = items
          .filter((item) => item.order_id === order.id && !!(item.sent_to_kitchen_at ?? order.sent_to_kitchen_at))
          .map((item) => {
            const quantities = computeOperationalQuantities({
              quantityOrdered: Number(item.quantity ?? 0),
              quantityReadyTotal: readyMap[item.id] ?? 0,
              quantityDispatchedTotal: dispatchedTotalMap[item.id] ?? 0,
              quantityCancelledPending: cancelledPendingMap[item.id] ?? 0,
              quantityCancelledReady: cancelledReadyMap[item.id] ?? 0,
              quantityCancelledDispatched: cancelledDispatchedMap[item.id] ?? 0,
            });

            return {
              id: item.id,
              description_snapshot: item.description_snapshot,
              created_at: item.created_at ?? null,
              quantity_ordered: quantities.quantityOrdered,
              quantity_pending_prepare: quantities.quantityPendingPrepare,
              quantity_ready_available: quantities.quantityReadyAvailable,
              quantity_dispatched: quantities.quantityDispatchedAvailable,
              quantity_cancelled: quantities.quantityCancelledTotal,
              tray_item_type: item.tray_item_type ?? null,
              tray_container_cost: Number(item.tray_container_cost ?? 0),
              item_note: item.item_note ?? null,
              modifiers: modsMap[item.id] ?? [],
              sent_to_kitchen_at: item.sent_to_kitchen_at ?? order.sent_to_kitchen_at,
            };
          })
          .filter((item) => item.quantity_ordered - item.quantity_cancelled > 0 && !!item.sent_to_kitchen_at);

        const batches = new Map<string, KitchenOrderItem[]>();
        for (const item of mappedItems) {
          const batchKey = item.sent_to_kitchen_at as string;
          if (!batches.has(batchKey)) batches.set(batchKey, []);
          batches.get(batchKey)!.push(item);
        }

        return Array.from(batches.entries()).map(([sentAt, batchItems]) => {
          const sortedBatchItems = [...batchItems].sort((left, right) => {
            const leftTime = new Date(left.created_at ?? sentAt).getTime();
            const rightTime = new Date(right.created_at ?? sentAt).getTime();
            if (leftTime !== rightTime) return leftTime - rightTime;
            return left.id.localeCompare(right.id, "es");
          });
          const pendingPrepareCount = batchItems.reduce((sum, item) => sum + item.quantity_pending_prepare, 0);

          return {
            card_id: `${order.id}:${sentAt}`,
            id: order.id,
            order_number: order.order_number,
            order_code: order.order_code ?? null,
            order_type: order.order_type as "DINE_IN" | "TAKEOUT",
            is_special: Boolean(order.is_special),
            is_tray_order: Boolean(order.is_tray_order),
            created_by: order.created_by ?? null,
            created_by_name: resolveCreatorDisplayName(order, creatorNameMap),
            table_name: order.table_id ? tablesMap[order.table_id] ?? null : null,
            split_code: order.split_id ? splitsMap[order.split_id] ?? null : null,
            sent_at: sentAt,
            pending_prepare_count: pendingPrepareCount,
            items: sortedBatchItems,
            locked_for_editing: Boolean(order.locked_for_editing),
          };
        });
      });

      return sortBySentAt(cards).filter((order) => order.pending_prepare_count > 0) as KitchenOrder[];
    },
    staleTime: OPERATIONAL_STALE_MS,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    refetchInterval: adaptiveListPoll,
  });

  useOperationalOrdersRealtime({
    branchId: activeBranchId,
    queryClient: qc,
    channelPrefix: "kitchen-orders-rt",
    enabled: Boolean(activeBranchId),
    queryKeys: [["kitchen-orders"]],
    shiftId: shiftGate?.shiftId ?? null,
  });

  const applyReadyOperation = useMutation({
    mutationFn: async (payload: ReadyOperationPayload) => {
      if (!user?.id) throw new Error("Usuario no autenticado");

      const { error } = await (supabase as any).rpc("mark_order_quantities_ready", {
        p_order_id: payload.orderId,
        p_ready_by: user.id,
        p_items: payload.items,
        p_operation_type: payload.operationType,
        p_source_module: "kitchen",
        p_notes: null,
      });

      if (error) throw error;
    },
    onSuccess: () => {
      invalidateOperationalOrderQueries(qc, {
        branchId: activeBranchId,
        includeTables: true,
        includeCompletedPayments: false,
      });
      toast.success("Operacion de listo aplicada");
    },
    onError: (err: any) => toast.error(err.message || "No se pudo aplicar la operacion de listo"),
  });

  return {
    orders: query.data ?? [],
    isLoading: query.isLoading,
    applyReadyOperation,
  };
}
