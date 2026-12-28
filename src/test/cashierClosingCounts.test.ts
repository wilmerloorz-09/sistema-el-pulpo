import { describe, expect, it } from "vitest";
import { mergeCashierClosingCounts, type ClosedOpeningCountRow } from "@/lib/openingCashReport";

const row = (id: string, qty: number): ClosedOpeningCountRow => ({
  key: id, denominationId: id, value: 1, isBill: false, qtySystem: qty, qtyCounted: qty,
});
const counted = (id: string, qty: number) => ({
  denomination_id: id, denomination_value: 1, denomination_type: "coin", qty_counted: qty,
});

describe("mergeCashierClosingCounts", () => {
  it("usa lo contado por el cajero y conserva lo del sistema", () => {
    const [result] = mergeCashierClosingCounts([row("a", 10)], [counted("a", 8)]);
    expect(result).toMatchObject({ qtySystem: 10, qtyCounted: 8 });
  });

  it("respeta un conteo en cero", () => {
    expect(mergeCashierClosingCounts([row("a", 10)], [counted("a", 0)])[0].qtyCounted).toBe(0);
  });

  it("mantiene el sistema cuando no hay conteo del cajero", () => {
    expect(mergeCashierClosingCounts([row("a", 10)], [])[0].qtyCounted).toBe(10);
  });

  it("no duplica el conteo si el sistema tiene filas repetidas", () => {
    const result = mergeCashierClosingCounts([row("a", 4), row("a", 6)], [counted("a", 9), counted("b", 2)]);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ qtySystem: 10, qtyCounted: 9 });
    expect(result[1]).toMatchObject({ denominationId: "b", qtySystem: 0, qtyCounted: 2 });
  });
});
