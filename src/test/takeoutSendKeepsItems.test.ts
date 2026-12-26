import { describe, expect, it } from "vitest";
import { missingSubmittedDraftIds } from "@/hooks/useOrder";
import {
  HUB_MIN_REFETCH_GAP_MS,
  payableGapRetryDelayMs,
} from "@/lib/queryEgress";
import { qk } from "@/lib/queryKeys";

describe("Envío de para llevar conserva el producto agregado", () => {
  it("detecta el borrador que no quedó enviado", () => {
    expect(
      missingSubmittedDraftIds(
        ["draft-1"],
        [{ id: "sent-1", status: "SENT", quantity: 4 }],
      ),
    ).toEqual(["draft-1"]);
  });

  it("acepta el borrador cuando ya quedó enviado", () => {
    expect(
      missingSubmittedDraftIds(
        ["draft-1"],
        [
          { id: "sent-1", status: "SENT", quantity: 4 },
          { id: "draft-1", status: "SENT", quantity: 1 },
        ],
      ),
    ).toEqual([]);
  });

  it("reintenta Recaudar cuando el evento llegó dentro del gap", () => {
    const now = 1_000_000;
    expect(
      payableGapRetryDelayMs({
        source: "orders",
        queryKey: qk.payableOrders,
        updatedAt: now - 2_000,
        now,
      }),
    ).toBe(HUB_MIN_REFETCH_GAP_MS - 2_000);
    expect(
      payableGapRetryDelayMs({
        source: "orders",
        queryKey: qk.payableOrders,
        updatedAt: now - (HUB_MIN_REFETCH_GAP_MS + 1),
        now,
      }),
    ).toBe(0);
  });
});
