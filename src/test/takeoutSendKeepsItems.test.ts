import { describe, expect, it } from "vitest";
import {
  missingExpectedOrderItemIds,
  missingSubmittedDraftIds,
  shouldKeepNewerOrderCache,
} from "@/hooks/useOrder";
import {
  HUB_MIN_REFETCH_GAP_MS,
  payableGapRetryDelayMs,
} from "@/lib/queryEgress";
import { qk } from "@/lib/queryKeys";

describe("Envío de cualquier orden conserva el producto agregado", () => {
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

  it("conserva la orden recién enviada si una lectura vieja termina después", () => {
    expect(shouldKeepNewerOrderCache(1_000, 1_500)).toBe(true);
    expect(shouldKeepNewerOrderCache(1_000, 900)).toBe(false);
  });

  it("detecta el producto que no quedó en la orden de mesa, express o extra", () => {
    expect(
      missingExpectedOrderItemIds(
        [
          { id: "line-1", quantity: 4 },
          { id: "line-2", quantity: 1 },
        ],
        [{ id: "line-1", quantity: 4, original_quantity: 4 }],
      ),
    ).toEqual(["line-2"]);
  });
});
