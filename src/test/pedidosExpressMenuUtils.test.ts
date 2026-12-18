import { describe, expect, it } from "vitest";
import {
  formatPedidosExpressMoney,
  resolvePedidosExpressAncestorIds,
} from "@/lib/pedidosExpressMenuUtils";

describe("pedidosExpressMenuUtils", () => {
  it("formatea montos en USD", () => {
    expect(formatPedidosExpressMoney(12.5)).toContain("12,50");
  });

  it("resuelve ancestros sin ciclos", () => {
    const parentByNodeId = new Map<string, string | null>([
      ["c", "b"],
      ["b", "a"],
      ["a", null],
    ]);
    expect(resolvePedidosExpressAncestorIds("c", parentByNodeId)).toEqual(["c", "b", "a"]);
  });
});
