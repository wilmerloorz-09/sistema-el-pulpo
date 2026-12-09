const STORAGE_KEY = "extraStationBranchId";

function readStorageItem(storage: Storage): string | null {
  try {
    const value = storage.getItem(STORAGE_KEY)?.trim();
    return value || null;
  } catch {
    return null;
  }
}

/** Sucursal elegida en /extra-acceso o en el login, vía ?sucursal=. */
export function readExtraBranchFromSearch(search?: string): string | null {
  try {
    const params = new URLSearchParams(search ?? window.location.search);
    const id = params.get("sucursal")?.trim();
    return id || null;
  } catch {
    return null;
  }
}

export function extraPathWithBranch(
  destino: "/extra" | "/extra-empaquetador",
  branchId: string,
) {
  return `${destino}?sucursal=${encodeURIComponent(branchId)}`;
}

/**
 * La URL gana. Luego localStorage y al final sessionStorage.
 * sessionStorage viejo (casi siempre P1 - Mañana) no puede tapar una elección nueva.
 */
export function getExtraStationBranchId(search?: string): string | null {
  return readExtraBranchFromSearch(search) || readStorageItem(localStorage) || readStorageItem(sessionStorage);
}

export function setExtraStationBranchId(branchId: string) {
  const id = branchId.trim();
  if (!id) return;
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // ignore
  }
  try {
    localStorage.setItem("activeBranchId", id);
  } catch {
    // ignore
  }
  try {
    sessionStorage.setItem(STORAGE_KEY, id);
  } catch {
    // ignore
  }
}

export function clearExtraStationBranchId() {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
