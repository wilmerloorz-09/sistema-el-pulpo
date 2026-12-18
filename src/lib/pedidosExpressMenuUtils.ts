export function formatPedidosExpressMoney(value: number) {
  return new Intl.NumberFormat("es-EC", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(Number(value) || 0);
}

export function resolvePedidosExpressAncestorIds(
  nodeId: string,
  parentByNodeId: Map<string, string | null>,
): string[] {
  const ids: string[] = [nodeId];
  let current: string | null | undefined = nodeId;
  const guard = new Set<string>();
  while (current) {
    if (guard.has(current)) break;
    guard.add(current);
    const parent = parentByNodeId.get(current) ?? null;
    if (!parent) break;
    ids.push(parent);
    current = parent;
  }
  return ids;
}
