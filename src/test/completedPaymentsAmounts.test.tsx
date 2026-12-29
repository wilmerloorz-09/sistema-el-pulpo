import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import CompletedPaymentsList from "@/components/caja/CompletedPaymentsList";
import type { CompletedPayment } from "@/hooks/useCaja";

const payment: CompletedPayment = {
  id: "p1",
  payment_group_id: "p1",
  created_at: "2026-12-28T15:00:00.000Z",
  cashier_id: "u1",
  cashier_name: "Cajero",
  amount: 12.5,
  method_name: "Efectivo",
  order_id: "o1",
  order_number: 12,
  order_code: "L012",
  order_type: "TAKEOUT",
  is_special: false,
  created_by: "u1",
  created_by_name: "Cajero",
  table_name: null,
  split_code: null,
  order_total: 12.5,
  order_paid_amount: 12.5,
  order_pending_amount: 0,
  order_status: "PAID",
  status: "APPLIED",
  notes: null,
  tendered_amount: 15,
  payment_item_id: "pi1",
  item_id: "i1",
  item_description: "Encebollado",
  item_quantity: 2,
  item_paid_quantity: 2,
  item_amount: 12.5,
  order_has_dispatched_items: false,
  reversal_requested: false,
  order_has_voided_payments: false,
  successor_order_id: null,
  payment_opening_status: "abierta",
  cash_received_detail: [
    { denomination_id: "d5", label: "$5", value: 5, qty: 3, total: 15, image_url: null },
  ],
  cash_change_detail: [
    { denomination_id: "d1", label: "$1", value: 1, qty: 2, total: 2, image_url: null },
  ],
  cash_refund_detail: [],
  banco_id: null,
  banco_nombre: null,
  numero_transferencia: null,
  comprobante_urls: [],
};

const baseProps = {
  payments: [payment],
  total: 1,
  collectedTotal: 12.5,
  filters: { scope: "ALL" as const, cashierName: "ALL" },
  permissions: {},
  canVoidPayments: false,
  shiftDenoms: [],
  cashierUsers: [],
  currentUserId: "u1",
  onFiltersChange: vi.fn(),
  onRequestVoid: vi.fn(),
  onVoidWithSupervisor: vi.fn(),
};

afterEach(cleanup);

describe("CompletedPaymentsList montos", () => {
  it("oculta montos y conserva productos y cantidades", () => {
    render(<CompletedPaymentsList {...baseProps} hideCollectedAmounts />);

    expect(screen.queryByText("Total cobrado")).toBeNull();
    expect(screen.queryByText("$12.50")).toBeNull();
    expect(screen.getByText("Pagos")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Mostrar detalle"));
    expect(screen.getByText("2x Encebollado")).toBeTruthy();
    expect(screen.queryByText("Monto")).toBeNull();
    expect(screen.queryByText("$12.50")).toBeNull();

    fireEvent.click(screen.getByTitle("Detalle de pago y cambio"));
    expect(screen.getByText("3x $5")).toBeTruthy();
    expect(screen.getByText("2x $1")).toBeTruthy();
    expect(screen.queryByText("Cliente entrego")).toBeTruthy();
    expect(screen.queryByText("$15.00")).toBeNull();
    expect(screen.queryByText("$2.00")).toBeNull();
  });

  it("muestra montos y total a administradores", () => {
    render(<CompletedPaymentsList {...baseProps} />);

    expect(screen.getByText("Total cobrado")).toBeTruthy();
    expect(screen.getByText("$12.50")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Mostrar detalle"));
    expect(screen.getByText("2x Encebollado")).toBeTruthy();
    expect(screen.getByText("Monto")).toBeTruthy();
  });
});
