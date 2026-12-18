import { describe, expect, it } from "vitest";
import { resolveCreatorDisplayName } from "@/lib/deliveryCreatorName";

describe("resolveCreatorDisplayName", () => {
  it("muestra el nombre del repartidor guardado en la orden", () => {
    expect(resolveCreatorDisplayName(
      { id: "o1", created_by: null, creado_por_usuario_express_nombre: "Rolando Pinargote" },
      {},
    )).toBe("Rolando Pinargote");
  });

  it("usa el nombre consultado por orden cuando el listado no trae la columna", () => {
    expect(resolveCreatorDisplayName(
      { id: "o1", created_by: null },
      {},
      { o1: "Rolando Pinargote" },
    )).toBe("Rolando Pinargote");
  });

  it("mantiene el nombre del personal cuando no hay repartidor", () => {
    expect(resolveCreatorDisplayName(
      { id: "o1", created_by: "user-1" },
      { "user-1": "Jose" },
    )).toBe("Jose");
  });
});
