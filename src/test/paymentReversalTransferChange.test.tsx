import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PaymentReversalModal, { type ReversalPaymentData } from "@/components/caja/PaymentReversalModal";

const payment: ReversalPaymentData = {
  paymentId: "pay-1",
  orderId: "ord-1",
  orderCode: "M133",
  orderNumber: 133,
  tableLabel: "Mesa 7",
  createdAt: "2026-12-27T18:23:00Z",
  cashierName: "Cajera",
  cashierId: "u-1",
  amount: 4,
  status: "APPLIED",
  notes: null,
  methodsSummary: "Transferencia",
  orderHasDispatchedItems: false,
  transferChangeDetail: [
    { denomination_id: "d20", label: "$20", value: 20, qty: 1, total: 20 },
    { denomination_id: "d1", label: "$1", value: 1, qty: 4, total: 4 },
  ],
  items: [
    { id: "i1", paymentEntryId: "pi1", productName: "Encebollado", quantity: 2, amount: 4, methodName: "Transferencia", status: "APPLIED" },
  ],
};

afterEach(cleanup);

function renderModal(quantity: number) {
  const onSubmit = vi.fn();
  render(
    <PaymentReversalModal
      open
      onOpenChange={() => {}}
      payment={payment}
      shiftDenoms={[]}
      initialDraft={{ reason: "prueba", paymentSelections: [{ paymentEntryId: "pi1", quantity }], refundMethod: "TRANSFER" }}
      autoOpenConfirm
      onSubmit={onSubmit}
    />,
  );
  return onSubmit;
}

describe("PaymentReversalModal vuelto de transferencia", () => {
  it("avisa el reintegro en anulacion completa", async () => {
    const onSubmit = renderModal(2);
    expect(screen.getByText("Se reintegrarán $24.00 de vuelto a la caja")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirmar anulacion" }));
    });
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ refundMethod: "TRANSFER", cashChangeReturnDenoms: [] }));
  });

  it("no avisa reintegro en anulacion parcial", () => {
    renderModal(1);
    expect(screen.queryByText(/Se reintegrarán/)).toBeNull();
  });
});
