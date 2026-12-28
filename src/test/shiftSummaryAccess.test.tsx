import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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

  it("habilita Resumen y Desglose para administradores", () => {
    render(<ShiftSummary shift={shift} onClose={() => {}} closing={false} canViewSummary />);
    expect(buttons("Desglose").every((button) => !button.disabled)).toBe(true);
    fireEvent.click(buttons("Resumen")[0]);
    expect(screen.getByText("Resumen de caja")).toBeTruthy();
  });
});
