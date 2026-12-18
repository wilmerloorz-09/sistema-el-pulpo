import { dbSelectStrict } from "@/services/DatabaseService";

type CreatorOrder = {
  id?: string;
  created_by?: string | null;
  creado_por_usuario_express_nombre?: string | null;
};

export function resolveCreatorDisplayName(
  order: CreatorOrder,
  staffNames: Record<string, string | null | undefined> = {},
  deliveryNamesByOrderId: Record<string, string> = {},
): string | null {
  const fromRow = String(order.creado_por_usuario_express_nombre ?? "").trim();
  if (fromRow) return fromRow;
  const fromMap = String((order.id && deliveryNamesByOrderId[order.id]) ?? "").trim();
  if (fromMap) return fromMap;
  if (order.created_by) return String(staffNames[order.created_by] ?? "").trim() || "Usuario";
  return null;
}

export async function fetchDeliveryCreatorNames(orderIds: string[]): Promise<Record<string, string>> {
  const ids = Array.from(new Set(orderIds.filter(Boolean)));
  if (ids.length === 0) return {};
  try {
    const rows = await dbSelectStrict<{ id: string; creado_por_usuario_express_nombre: string | null }>("orders", {
      select: "id, creado_por_usuario_express_nombre",
      filters: [{ column: "id", op: "in", value: ids }],
      skipLocalCache: true,
    });
    const names: Record<string, string> = {};
    for (const row of rows ?? []) {
      const name = String(row.creado_por_usuario_express_nombre ?? "").trim();
      if (name) names[row.id] = name;
    }
    return names;
  } catch (error) {
    console.warn("[delivery] no se pudo leer el nombre del repartidor", error);
    return {};
  }
}
