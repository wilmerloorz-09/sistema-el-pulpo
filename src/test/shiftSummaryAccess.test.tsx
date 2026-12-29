import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ShiftSummary from "@/components/caja/ShiftSummary";
import type { CashShift } from "@/hooks/useCaja";

const shift = {
  id: "s1",
  branch_id: "b1",
  status: "OPEN",
  caja_status: "OPEN",
  cashier_id: "u1",
  capture_user_id: null,
  capture_device_label: null,
  opened_at: new Date().toISOString(),
  closed_at: null,
  notes: null,
  active_tables_count: 0,
  denoms: [],
  openingHistory: [],
} as CashShift;

afterEach(cleanup);

const buttons = (name: string) => screen.getAllByRole("button", { name }) as HTMLButtonElement[];

describe("ShiftSummary acceso a Resumen y Desglose", () => {
  it("desactiva Resumen y Desglose por defecto y mantiene Cambio y Cerrar caja", () => {
    render(<ShiftSummary shift={shift} onClose={() => {}} closing={false} />);
    for (const name of ["Resumen", "Desglose"]) {
      expect(buttons(name)).toHaveLength(2);
      expect(buttons(name).every((button) => button.disabled)).toBe(true);
    }
    expect(buttons("Cambio").every((button) => !button.disabled)).toBe(true);
    expect(buttons("Cerrar caja").every((button) => !button.disabled)).toBe(true);
    fireEvent.click(buttons("Resumen")[0]);
    expect(screen.queryByText("Resumen de caja")).toBeNull();
  });

  it("habilita Resumen y Desglose cuando la caja todavia no tiene pagos", () => {
    render(<ShiftSummary shift={shift} onClose={() => {}} closing={false} canViewSummary />);
    expect(buttons("Resumen").every((button) => !button.disabled)).toBe(true);
    fireEvent.click(buttons("Cerrar caja")[0]);
    expect(screen.queryByText("Cant.")).toBeNull();
  });

  it("habilita Resumen y Desglose para administradores", () => {
    render(<ShiftSummary shift={shift} onClose={() => {}} closing={false} canViewSummary showSystemCloseCounts />);
    expect(buttons("Desglose").every((button) => !button.disabled)).toBe(true);
    fireEvent.click(buttons("Resumen")[0]);
    expect(screen.getByText("Resumen de caja")).toBeTruthy();
  });
});

describe("ShiftSummary cierre de caja", () => {
  const shiftWithDenoms = {
    ...shift,
    denoms: [
      { id: "a", denomination_id: "d1", label: "$1", value: 1, denomination_type: "coin", display_order: 1, qty_initial: 10, qty_current: 37, image_url: null },
      { id: "b", denomination_id: "d5", label: "$5", value: 5, denomination_type: "bill", display_order: 2, qty_initial: 2, qty_current: 4, image_url: null },
    ],
  } as unknown as CashShift;

  it("oculta las cantidades del sistema y exige el conteo", () => {
    const onClose = vi.fn();
    render(<ShiftSummary shift={shiftWithDenoms} onClose={onClose} closing={false} />);
    fireEvent.click(buttons("Cerrar caja")[0]);
    expect(screen.queryByText("Cant.")).toBeNull();
    expect(screen.queryByText("Subt.")).toBeNull();
    expect(screen.queryByText("Diferencia")).toBeNull();
    const one = screen.getByLabelText("Contado $1.00") as HTMLInputElement;
    const five = screen.getByLabelText("Contado $5.00") as HTMLInputElement;
    expect(one.placeholder).toBe("");
    const submit = buttons("Procesar cierre de caja")[0];
    expect(submit.disabled).toBe(true);
    fireEvent.change(one, { target: { value: "3" } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(five, { target: { value: "0" } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(onClose).toHaveBeenCalledWith({
      notes: undefined,
      counts: [
        { denomination_id: "d1", qty_system: 37, qty_counted: 3 },
        { denomination_id: "d5", qty_system: 4, qty_counted: 0 },
      ],
    });
  });

  it("muestra la tabla completa a administradores", () => {
    render(<ShiftSummary shift={shiftWithDenoms} onClose={() => {}} closing={false} canViewSummary showSystemCloseCounts />);
    fireEvent.click(buttons("Cerrar caja")[0]);
    expect(screen.getByText("Cant.")).toBeTruthy();
    expect(screen.getByText("Subt.")).toBeTruthy();
    expect(screen.getByText("Diferencia")).toBeTruthy();
    expect(buttons("Procesar cierre de caja")[0].disabled).toBe(false);
  });
});
