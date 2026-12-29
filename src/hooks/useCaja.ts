import { useCallback, useRef } from "react";
import { keepPreviousData, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { dbSelect, dbSelectStrict, dbInsert, dbInsertMany, dbUpdate, dbDelete, supabase } from "@/services/DatabaseService";
import { toast } from "sonner";
import { useAuth } from "@/contexts/AuthContext";
import { useBranch } from "@/contexts/BranchContext";
import { generateUUID } from "@/lib/uuid";
import { dedupePaymentMethods, isCashPaymentMethodName, isTransferPaymentMethodName } from "@/lib/paymentMethods";
import { hasUnusedCashTender, UNUSED_CASH_PAYMENT_MESSAGE } from "@/lib/transferCashChange";
import { computeLineTotalWithContainer, roundMoney } from "@/lib/paymentQuantity";
import { buildMethodSummaryFromPayments } from "@/lib/paymentSummary";
import { computeOperationalQuantities, computeUndispatchedQuantity, fetchOperationalMapsForOrders } from "@/lib/orderOperational";
import type { Database } from "@/integrations/supabase/types";
import { buildUserDisplayMap, getUserDisplayName } from "@/lib/userDisplay";
import { fetchDeliveryCreatorNames, resolveCreatorDisplayName } from "@/lib/deliveryCreatorName";
import { useBranchShiftGate } from "@/hooks/useBranchShiftGate";
import { getOrderQueryKey } from "@/hooks/useOrder";
import { getOpenCashShiftForBranch, orderBelongsToOpenCashShift, repairOpenShiftOrderCashShiftIds, openCashShiftFromGate } from "@/lib/openCashShift";
import { openCashRegisterRpc } from "@/hooks/useOpenCashRegister";
import {
  fetchCajaPayableQueueBundle,
  operationalMapsFromCajaBundleItems,
  paidQtyMapFromCajaBundleItems,
  paymentsTotalMapFromCajaBundle,
} from "@/lib/cajaPayableQueueBundle";
import { isDispatchFirstOrder, orderIsPayableInCaja, orderBlocksCollectForUnsentDrafts, countUnsentDraftUnits } from "@/lib/orderFlow";
import { cleanOrderCode, resolveOrderTableName } from "@/lib/orderPresentation";
import {
  CATALOG_GC_MS,
  CATALOG_STALE_MS,
  OPERATIONAL_STALE_MS,
  OPERATIONAL_BACKUP_POLL_MS,
  OPERATIONAL_LIST_BACKUP_POLL_MS,
  invalidateOperationalOrderQueries,
  useAdaptiveRefetchInterval,
  useOperationalOrdersRealtime,
} from "@/lib/queryEgress";
import type { CajaRegisterDenomRow, CajaRegisterSnapshot } from "@/lib/cajaSummaryScope";
import { belongsToCashierRegisterActivity, resolveCashierOpening } from "@/lib/cajaSummaryScope";
import { qk } from "@/lib/queryKeys";
import {
  existeTransferenciaDuplicada,
  mensajeErrorPago,
  MENSAJE_TRANSFERENCIA_DUPLICADA,
  esErrorTransferenciaDuplicada,
} from "@/lib/transferenciaDuplicada";
import {
  archivarComprobantesPagoPendientesDeApertura,
  COMPROBANTES_PENDIENTES_QUERY_KEY,
  iniciarSubidaComprobanteEnSegundoPlano,
} from "@/lib/comprobantePagoPendienteLocal";
import { setTransferProofPendingMarker } from "@/lib/paymentNoteMarkers";
import { obtenerUrlsComprobantesPorPagos } from "@/lib/comprobantePagoTransferencia";
import type { AnalisisComprobanteTransferencia } from "@/services/analisisComprobanteTransferencia";
import type { ResultadoValidacionComprobante } from "@/lib/validacionComprobanteTransferencia";


export const ensureTableSnapshot = async (orderId: string) => {
  try {
    const orders = await dbSelect("orders", {
      select: "table_id, table_name_snapshot, split_id",
      filters: [{ column: "id", op: "eq", value: orderId }]
    });
    
    const order = orders[0];
    if (!order || order.table_name_snapshot) return; // already snapshotted
    
    let tableName = "Mesa";
    let tableId = order.table_id;
    
    if (!tableId && order.split_id) {
       const splits = await dbSelect("table_splits" as any, {
         select: "table_id",
         filters: [{ column: "id", op: "eq", value: order.split_id }]
       });
       if (splits[0]?.table_id) tableId = splits[0].table_id;
    }
    
    if (!tableId) {
      // Para llevar / Express sin mesa: no grabar snapshot genérico "Mesa".
      return;
    }

    const tables = await dbSelect("restaurant_tables", {
      select: "name, visual_order",
      filters: [{ column: "id", op: "eq", value: tableId }]
    });
    const table = tables[0];
    if (table) {
      const baseName = (table.name || "Mesa").trim();
      const hasNumber = /\d/.test(baseName);
      tableName = hasNumber ? baseName : `${baseName} ${Number(table.visual_order ?? 0) + 1}`;
    }

    await dbUpdate("orders", orderId, { table_name_snapshot: tableName });
  } catch (e) {
    console.error("Failed to ensure table snapshot", e);
  }
};

export interface Denomination {
  id: string;
  label: string;
  denomination_type?: "coin" | "bill";
  value: number;
  display_order: number;
  image_url?: string | null;
}

export interface ShiftDenom {
  id: string;
  denomination_id: string;
  label: string;
  denomination_type?: "coin" | "bill";
  display_order: number;
  value: number;
  image_url?: string | null;
  qty_initial: number;
  qty_current: number;
}

/** Conteo de cierre por denominación: lo que dice el sistema y lo que contó el cajero. */
export interface CashClosingCount {
  denomination_id: string;
  qty_system: number;
  qty_counted: number;
}

export interface CloseCashRegisterInput {
  notes?: string;
  counts?: CashClosingCount[];
}

export interface CashShift {
  id: string;
  branch_id: string;
  status: "OPEN" | "CLOSED";
  caja_status: Database["public"]["Enums"]["caja_status"];
  cashier_id: string;
  capture_user_id: string | null;
  capture_device_label: string | null;
  opened_at: string;
  closed_at: string | null;
  notes: string | null;
  active_tables_count: number;
  denoms: ShiftDenom[];
  openingHistory: CashRegisterOpeningHistoryEntry[];
  is_stale?: boolean;
}

export interface CashShiftCaptureCandidate {
  id: string;
  full_name: string;
  username: string;
  alias: string;
}

function mapCashRegisterOpeningRows(rows: any[] | null | undefined): CashRegisterOpeningHistoryEntry[] {
  return ((rows ?? []) as any[]).map((row) => ({
    id: row.id,
    shift_id: row.shift_id,
    status: row.status,
    cashier_id: row.cashier_id,
    cashier_name: row.cashier_name,
    cashier_username: row.cashier_username,
    opened_at: row.opened_at,
    closed_at: row.closed_at,
    initial_total: Number(row.initial_total ?? 0),
    notes: row.notes ?? null,
    anulada_por: row.anulada_por ?? null,
    anulada_por_nombre: row.anulada_por_nombre ?? null,
    anulada_por_username: row.anulada_por_username ?? null,
    anulada_at: row.anulada_at ?? null,
    motivo_anulacion: row.motivo_anulacion ?? null,
    is_current: Boolean(row.is_current),
    payment_count: Number(row.payment_count ?? 0),
  })) as CashRegisterOpeningHistoryEntry[];
}

export interface CashRegisterOpeningHistoryEntry {
  id: string;
  shift_id: string;
  status: "abierta" | "cerrada" | "anulada";
  cashier_id: string;
  cashier_name: string;
  cashier_username: string;
  opened_at: string;
  closed_at: string | null;
  initial_total: number;
  notes: string | null;
  anulada_por: string | null;
  anulada_por_nombre: string | null;
  anulada_por_username: string | null;
  anulada_at: string | null;
  motivo_anulacion: string | null;
  is_current: boolean;
  payment_count: number;
}

export interface CashRegisterTemplate {
  id: string;
  name: string;
  is_active: boolean;
  counts: { denomination_id: string; qty: number }[];
}

export interface PendingPaymentCaptureRequest {
  id: string;
  payment_id: string;
  status: "pending" | "opened" | "uploaded" | "approved" | "rejected" | "expired" | "canceled";
  secure_token: string;
  token_expires_at: string;
  created_at: string;
  amount: number;
  order_id: string;
  order_number: number | null;
  order_code: string | null;
  table_name: string | null;
  payment_method_name: string;
}

export interface CashRegisterMovement {
  id: string;
  shiftId: string;
  branchId: string;
  movementType: "entrada" | "salida" | "cambio_denominacion";
  amount: number;
  reason: string;
  movementDetail: CashRegisterMovementDetail | null;
  recordedBy: string;
  recordedByName: string | null;
  recordedByUsername: string | null;
  createdAt: string;
}

export interface CashRegisterMovementDetailLine {
  denomination_id: string;
  label: string;
  value: number;
  qty: number;
  total: number;
  image_url?: string | null;
}

export interface CashRegisterMovementDetail {
  kind: "cambio_denominacion";
  from: CashRegisterMovementDetailLine[];
  to: CashRegisterMovementDetailLine[];
  totals: {
    from: number;
    to: number;
  };
}

export async function fetchCashRegisterMovementsForShift(shiftId: string): Promise<CashRegisterMovement[]> {
  const { data, error } = await supabase.rpc("list_cash_register_movements" as any, {
    p_turno_id: shiftId,
  } as any);
  if (error) throw error;

  return ((data ?? []) as any[]).map((row) => ({
    id: row.id,
    shiftId: row.shift_id,
    branchId: row.branch_id,
    movementType: row.movement_type,
    amount: Number(row.amount ?? 0),
    reason: row.reason ?? "",
    movementDetail: (row.movement_detail ?? null) as CashRegisterMovementDetail | null,
    recordedBy: row.recorded_by,
    recordedByName: row.recorded_by_name ?? null,
    recordedByUsername: row.recorded_by_username ?? null,
    createdAt: row.created_at,
  })) as CashRegisterMovement[];
}

export async function fetchCompletedPaymentsForShift(shiftId: string): Promise<CompletedPayment[]> {
  const { data: orderIdsData, error: orderIdsError } = await supabase
    .from("orders")
    .select("id")
    .eq("cash_shift_id", shiftId);
  
  if (orderIdsError) throw orderIdsError;
  const branchOrderIds = (orderIdsData ?? []).map((o) => o.id);
  
  if (branchOrderIds.length === 0) return [];

  const { data, error } = await supabase
    .from("payments")
    .select(`
      id, 
      created_at, 
      amount, 
      notes,
      status,
      order_id, 
      payment_method_id, 
      created_by,
      payment_methods ( name ),
      orders ( order_code, order_number, table_name_snapshot ),
      profiles:created_by ( alias, username )
    `)
    .in("order_id", branchOrderIds)
    .order("created_at", { ascending: false });

  if (error) throw error;

  return (data ?? []).map((row: any) => {
    const notesText = String(row.notes ?? "");
    let status = String(row.status || "APPLIED");
    if (notesText.includes("VOIDED:") || status.toLowerCase() === "voided") status = "VOIDED";
    else if (notesText.includes("REVERSED:") || status.toLowerCase() === "reversed") status = "REVERSED";
    else if (status.toUpperCase() === "PARTIAL") status = "PARTIAL";
    else status = "APPLIED";

    return {
      id: row.id,
      created_at: row.created_at,
      amount: Number(row.amount ?? 0),
      notes: row.notes,
      method_name: row.payment_methods?.name || "N/D",
      order_code: cleanOrderCode(row.orders?.order_code),
      order_number: row.orders?.order_number,
      table_name: row.orders?.table_name_snapshot,
      cashier_name: getUserDisplayName(row.profiles) || "N/D",
      status,
    };
  }) as any[];
}

export async function fetchShiftSnapshot(shiftId: string): Promise<CashShiftSnapshot> {
  const { data: shiftData, error: shiftError } = await supabase
    .from("cash_shifts")
    .select("id, branch_id, status, caja_status, cashier_id, opened_at, closed_at, notes, active_tables_count")
    .eq("id", shiftId)
    .single();
  
  if (shiftError) throw shiftError;

  const { data: denomsData, error: denomsError } = await supabase
    .from("cash_shift_denoms")
    .select(`
      qty_initial,
      qty_current,
      denominations (
        label,
        value,
        display_order,
        denomination_type
      )
    `)
    .eq("shift_id", shiftId);
  
  if (denomsError) throw denomsError;

  const denoms = (denomsData ?? []).map((row: any) => ({
    label: row.denominations?.label || "N/D",
    value: Number(row.denominations?.value ?? 0),
    display_order: Number(row.denominations?.display_order ?? 0),
    denomination_type: row.denominations?.denomination_type,
    qty_initial: Number(row.qty_initial ?? 0),
    qty_current: Number(row.qty_current ?? 0),
  }));

  const { data: openingHistoryData, error: openingHistoryError } = await supabase.rpc("list_cash_register_openings" as any, { 
    p_shift_id: shiftId 
  });

  if (openingHistoryError) throw openingHistoryError;

  const openingHistory = ((openingHistoryData ?? []) as any[]).map((row) => ({
    opened_at: row.opened_at,
    closed_at: row.closed_at,
    status: row.status,
    cashier_name: row.cashier_name,
    cashier_username: row.cashier_username,
    initial_total: Number(row.initial_total ?? 0),
  }));

  return {
    id: shiftData.id,
    opened_at: shiftData.opened_at,
    caja_status: shiftData.caja_status,
    active_tables_count: Number(shiftData.active_tables_count ?? 0),
    denoms,
    openingHistory,
  };
}

export interface PayableOrderCliente {
  id: string;
  cedula: string;
  nombres: string;
  apellidos: string;
}

export interface PayableOrder {
  id: string;
  order_number: number | null;
  order_code: string | null;
  order_type: "DINE_IN" | "TAKEOUT" | "EXPRESS" | "EXTRA";
  is_special: boolean;
  is_tray_order?: boolean;
  locked_for_editing?: boolean;
  created_by: string | null;
  created_by_name: string | null;
  cliente?: PayableOrderCliente | null;
  special_total_manual: number | null;
  /** Valor manual SOLO del grupo especial (orden especial mixta). NULL = especial no mixta. */
  special_group_total?: number | null;
  special_real_total: number;
  special_paid_amount: number;
  special_pending_amount: number;
  table_name: string | null;
  table_name_snapshot?: string | null;
  split_code: string | null;
  total: number;
  tray_products_total?: number;
  tray_container_total?: number;
  /** Unidades de la orden que aún no fueron despachadas (solo relevante en despacho primero). */
  undispatched_units?: number;
  /** Unidades DRAFT aún no enviadas a caja (para llevar / express). */
  unsent_draft_units?: number;
  /** Si la orden puede abrir el diálogo de cobro (todo despachado / sin borradores pendientes). */
  ready_to_collect: boolean;
  items: {
    id: string;
    product_id: string;
    menu_node_id: string | null;
    image_url: string | null;
    icon: string | null;
    description_snapshot: string;
    quantity: number;
    unit_price: number;
    total: number;
    tray_item_type?: "A" | "B" | "C" | null;
    tray_container_cost?: number;
    /** Unidades de la linea en el grupo especial (orden especial mixta). */
    cantidad_especial?: number;
    paid_at: string | null;
    quantity_paid: number;
    quantity_pending: number;
    pending_total: number;
  }[];
}

export interface PaymentMethod {
  id: string;
  name: string;
}

export interface ItemPaymentInput {
  itemId: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

export interface PaymentSplitInput {
  methodId: string;
  amount: number;
}

export interface PaymentVoidSelectionInput {
  paymentEntryId: string;
  quantity: number;
}

export interface CashRefundDenomInput {
  denomination_id: string;
  qty: number;
}

export type PaymentRefundMethod = "CASH" | "TRANSFER";

export interface PayOrderParams {
  orderId: string;
  itemSelections: ItemPaymentInput[];
  paymentSplits: PaymentSplitInput[];
  tenderedSplits: PaymentSplitInput[];
  isSpecial?: boolean;
  specialAmount?: number;
  receivedTotal: number;
  totalAmount: number;
  cashReceivedDenoms: { denomination_id: string; qty: number }[];
  cashChangeDenoms: { denomination_id: string; qty: number }[];
  preparedTransferProofSession?: PreparedTransferProofSession | null;
  /** Comensal a vincular con la orden al confirmar el cobro. */
  clienteId?: string | null;
  /** ID de la predicción (oferta ganadora) a marcar como consumida tras el cobro. */
  prediccionIdAUsar?: string;
  /** Datos de transferencia bancaria cuando el cobro incluye transferencia. */
  transferencia?: {
    bancoId: string;
    numeroTransferencia: string;
    monto: number;
    /** Foto opcional; se sube a Storage al confirmar el cobro. */
    fotoArchivo?: File | Blob | null;
    analisisIa?: AnalisisComprobanteTransferencia | null;
    validacionComprobante?: ResultadoValidacionComprobante | null;
    motivoAceptacion?: string | null;
  } | null;
}

export interface PreparedTransferProofSession {
  paymentGroupId: string;
  paymentIds: string[];
  captureRequestIds: string[];
}

export type CompletedPaymentStatus = "APPLIED" | "PARTIAL" | "REVERSED" | "VOIDED";

export interface CompletedPayment {
  id: string;
  payment_group_id: string | null;
  created_at: string;
  cashier_id: string | null;
  cashier_name: string;
  amount: number;
  method_name: string;
  order_id: string;
  order_number: number | null;
  order_code: string | null;
  order_type: "DINE_IN" | "TAKEOUT";
  is_special: boolean;
  created_by: string | null;
  created_by_name: string | null;
  table_name: string | null;
  split_code: string | null;
  order_total: number;
  order_paid_amount: number;
  order_pending_amount: number;
  order_status: Database["public"]["Enums"]["order_status"];
  status: CompletedPaymentStatus;
  notes: string | null;
  tendered_amount: number | null;
  payment_item_id: string | null;
  item_id: string | null;
  item_description: string | null;
  item_quantity: number | null;
  item_paid_quantity: number | null;
  tray_item_type?: "A" | "B" | "C" | null;
  item_amount: number;
  order_has_dispatched_items: boolean;
  reversal_requested: boolean;
  order_has_voided_payments: boolean;
  /** Orden activa a re-cobrar tras anulación (VOID_SUCCESSOR_ORDER en la orden histórica). */
  successor_order_id: string | null;
  payment_opening_status: "abierta" | "cerrada" | "anulada" | null;
  cash_received_detail: CashMovementDetailLine[];
  cash_change_detail: CashMovementDetailLine[];
  /** Vuelto en efectivo realmente descontado por este pago de transferencia. */
  transfer_change_detail?: CashMovementDetailLine[];
  cash_refund_detail: CashMovementDetailLine[];
  /** Datos de transferencia (null si el pago no es por transferencia). */
  banco_id: string | null;
  banco_nombre: string | null;
  numero_transferencia: string | null;
  /** URLs firmadas de fotos de comprobante asociadas al pago. */
  comprobante_urls: string[];
}

export interface CashMovementDetailLine {
  denomination_id: string;
  label: string;
  value: number;
  qty: number;
  total: number;
  image_url?: string | null;
}

export type CompletedPaymentsScope = "ALL" | "TABLE" | "TAKEOUT" | "SPECIAL";

export interface CompletedPaymentsFilters {
  scope: CompletedPaymentsScope;
  cashierName: string;
}

interface CompletedPaymentsResult {
  rows: CompletedPayment[];
  total: number;
  methodSummary: CompletedPaymentsMethodSummary[];
  collectedTotal: number;
}

export interface CompletedPaymentsMethodSummary {
  methodId: string;
  methodName: string;
  amount: number;
  paymentCount: number;
}

const DEFAULT_CASHIER_REVERSE_WINDOW_MINUTES = 15;
const DEFAULT_PAYMENT_CAPTURE_TOKEN_TTL_MINUTES = 20;
function parseNumericSetting(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (value && typeof value === "object") {
    const candidate = (value as Record<string, unknown>).minutes;
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === "string") {
      const parsed = Number(candidate);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

type PaymentNoteMeta = {
  itemId: string | null;
  paymentGroupId: string | null;
  itemsAnchor: boolean;
  reversalRequested: boolean;
  reversed: boolean;
  voided: boolean;
  transferProofPending: boolean;
  quantity: number | null;
  tenderedAmount: number | null;
  cashReceivedDenoms: CashRefundDenomInput[];
  cashChangeDenoms: CashRefundDenomInput[];
};

function encodeDenomDetailForNote(denoms: Array<{ denomination_id: string; qty: number }>) {
  return encodeURIComponent(JSON.stringify(denoms.map((entry) => ({
    denomination_id: entry.denomination_id,
    qty: Math.max(0, Math.floor(Number(entry.qty ?? 0))),
  })).filter((entry) => entry.denomination_id && entry.qty > 0)));
}

function parseDenomDetailFromNote(value: string): CashRefundDenomInput[] {
  try {
    const parsed = JSON.parse(decodeURIComponent(value));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => ({
        denomination_id: String(entry?.denomination_id ?? ""),
        qty: Math.max(0, Math.floor(Number(entry?.qty ?? 0))),
      }))
      .filter((entry) => entry.denomination_id && entry.qty > 0);
  } catch {
    return [];
  }
}

function parsePaymentNotes(notes: string | null): PaymentNoteMeta {
  if (!notes) {
    return {
      itemId: null,
      paymentGroupId: null,
        itemsAnchor: false,
        reversalRequested: false,
        reversed: false,
        voided: false,
        transferProofPending: false,
        quantity: null,
        tenderedAmount: null,
        cashReceivedDenoms: [],
        cashChangeDenoms: [],
      };
  }

  const segments = notes.split("|").map((s) => s.trim());

  let itemId: string | null = null;
  let paymentGroupId: string | null = null;
  let itemsAnchor = false;
  let reversalRequested = false;
  let reversed = false;
  let voided = false;
  let transferProofPending = false;
  let quantity: number | null = null;
  let tenderedAmount: number | null = null;
  let cashReceivedDenoms: CashRefundDenomInput[] = [];
  let cashChangeDenoms: CashRefundDenomInput[] = [];

  for (const segment of segments) {
    if (segment.startsWith("ITEM:")) {
      itemId = segment.replace("ITEM:", "").trim() || null;
    }
    if (segment.startsWith("GROUP:")) {
      paymentGroupId = segment.replace("GROUP:", "").trim() || null;
    }
    if (segment.startsWith("ITEMS_ANCHOR:")) {
      itemsAnchor = segment.replace("ITEMS_ANCHOR:", "").trim() === "1";
    }
    if (segment.startsWith("REVERSAL_REQUESTED:")) {
      reversalRequested = true;
    }
    if (segment.startsWith("REVERSED:")) {
      reversed = true;
    }
    if (segment.startsWith("VOIDED:")) {
      voided = true;
    }
    if (segment === "TRANSFER_PROOF_PENDING:1") {
      transferProofPending = true;
    }
    if (segment.startsWith("QTY:")) {
      const parsedQty = Number(segment.replace("QTY:", "").trim());
      quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : null;
    }
    if (segment.startsWith("TENDERED:")) {
      const parsedTendered = Number(segment.replace("TENDERED:", "").trim());
      tenderedAmount = Number.isFinite(parsedTendered) && parsedTendered >= 0 ? roundMoney(parsedTendered) : null;
    }
    if (segment.startsWith("CASH_RECEIVED_DENOMS:")) {
      cashReceivedDenoms = parseDenomDetailFromNote(segment.replace("CASH_RECEIVED_DENOMS:", "").trim());
    }
    if (segment.startsWith("CASH_CHANGE_DENOMS:")) {
      cashChangeDenoms = parseDenomDetailFromNote(segment.replace("CASH_CHANGE_DENOMS:", "").trim());
    }
  }

  return { itemId, paymentGroupId, itemsAnchor, reversalRequested, reversed, voided, transferProofPending, quantity, tenderedAmount, cashReceivedDenoms, cashChangeDenoms };
}

function isSpecialOrderNote(notes: string | null) {
  return String(notes ?? "")
    .split("|")
    .map((segment) => segment.trim())
    .some((segment) => segment === "SPECIAL_ORDER:1");
}

function appendNoteMarker(existingNotes: string | null, marker: string): string {
  const current = (existingNotes ?? "").trim();
  if (!current) return marker;
  if (current.includes(marker)) return current;
  return `${current}|${marker}`;
}

function buildMarker(prefix: string, userId: string, reason: string): string {
  const encodedReason = encodeURIComponent(reason.trim());
  return `${prefix}:${new Date().toISOString()}:${userId}:${encodedReason}`;
}

function isMissingRpcSignature(error: any, functionName: string) {
  const message = String(error?.message ?? "");
  return message.includes("schema cache") || message.includes(`Could not find the function public.${functionName}`);
}

type RegisterPaymentRpcRow = {
  id: string;
  order_id: string;
  payment_method_id: string;
  amount: number;
  change_amount: number;
  notes: string;
  banco_id?: string | null;
  numero_transferencia?: string | null;
  created_by: string;
  created_at: string;
  validacion_transferencia?: {
    cuenta_bancaria_destino_id: string | null;
    estado: "VALIDADO" | "CON_NOVEDADES" | "NO_VERIFICABLE";
    analisis_ia: Record<string, unknown>;
    validaciones: Record<string, unknown>;
    novedades: string[];
    motivo_aceptacion: string | null;
  };
};

type RegisterPaymentItemRpcRow = {
  id: string;
  payment_id: string;
  order_item_id: string;
  quantity_paid: number;
  unit_price: number;
  total_amount: number;
};

type CashMovementBatchRpcRow = {
  movement_type: "PAYMENT_IN" | "CHANGE_OUT";
  qty_delta: number;
  payment_id: string;
  denomination_id: string;
  created_at: string;
};

function resolveTransferenciaCampos(
  methodId: string,
  transferMethodIds: Set<string>,
  transferencia?: PayOrderParams["transferencia"],
): { banco_id: string | null; numero_transferencia: string | null } {
  if (!transferMethodIds.has(methodId)) {
    return { banco_id: null, numero_transferencia: null };
  }
  return {
    banco_id: transferencia?.bancoId ?? null,
    numero_transferencia: transferencia?.numeroTransferencia?.trim() || null,
  };
}

function buildValidacionTransferencia(
  transferencia: PayOrderParams["transferencia"],
): RegisterPaymentRpcRow["validacion_transferencia"] | undefined {
  const analisis = transferencia?.analisisIa;
  const validacion = transferencia?.validacionComprobante;
  if (!transferencia?.fotoArchivo || !analisis || !validacion) return undefined;

  return {
    cuenta_bancaria_destino_id: validacion.cuentaDestinoId,
    estado: validacion.estado,
    analisis_ia: {
      numero_transferencia: analisis.numeroTransferencia,
      monto: analisis.monto,
      banco_origen: analisis.bancoOrigen,
      banco_destino: analisis.bancoDestino,
      titular_destino: analisis.titularDestino,
      cuenta_destino: analisis.cuentaDestino,
      fecha_transferencia: analisis.fechaTransferencia,
      confianza: analisis.confianza,
      observaciones: analisis.observaciones,
    },
    validaciones: {
      banco_destino: validacion.reglas.bancoDestino,
      titular_destino: validacion.reglas.titularDestino,
      cuenta_destino: validacion.reglas.cuentaDestino,
      fecha: validacion.reglas.fecha,
      monto: validacion.reglas.monto,
    },
    novedades: validacion.novedades,
    motivo_aceptacion: transferencia.motivoAceptacion?.trim() || null,
  };
}

async function registerPaymentWithItemsCompat(
  payments: RegisterPaymentRpcRow[],
  items: RegisterPaymentItemRpcRow[],
) {
  const { error } = await supabase.rpc("register_payment_with_items" as any, {
    p_payments: payments,
    p_items: items,
  });
  if (!error) return;
  if (esErrorTransferenciaDuplicada(error)) {
    throw new Error(MENSAJE_TRANSFERENCIA_DUPLICADA);
  }
  if (!isMissingRpcSignature(error, "register_payment_with_items")) throw error;

  for (const payment of payments) {
    await dbInsert(
      "payments",
      {
        id: payment.id,
        order_id: payment.order_id,
        payment_method_id: payment.payment_method_id,
        amount: payment.amount,
        change_amount: payment.change_amount,
        notes: payment.notes,
        banco_id: payment.banco_id ?? null,
        numero_transferencia: payment.numero_transferencia ?? null,
        created_by: payment.created_by,
        created_at: payment.created_at,
      },
      { hotPath: true },
    );
  }
  await dbInsertMany(
    "payment_items",
    items.map((item) => ({
      id: item.id,
      payment_id: item.payment_id,
      order_item_id: item.order_item_id,
      quantity_paid: item.quantity_paid,
      unit_price: item.unit_price,
      total_amount: item.total_amount,
    })),
    { hotPath: true },
  );
}

async function registerCashMovementsBatchCompat(
  shiftId: string,
  movements: CashMovementBatchRpcRow[],
  fallback: (movement: CashMovementBatchRpcRow) => Promise<void>,
) {
  if (movements.length === 0) return;

  const { error } = await supabase.rpc("registrar_movimientos_caja_operativos_batch" as any, {
    p_shift_id: shiftId,
    p_movements: movements,
  });
  if (!error) return;
  if (!isMissingRpcSignature(error, "registrar_movimientos_caja_operativos_batch")) throw error;

  await Promise.all(movements.map((movement) => fallback(movement)));
}

function isRowLevelSecurityError(error: any) {
  const message = String(error?.message ?? "");
  return message.toLowerCase().includes("row-level security");
}

function buildPosTerminalLabel() {
  if (typeof navigator === "undefined") return "POS no identificado";
  const platform = navigator.platform || "Plataforma desconocida";
  const userAgent = navigator.userAgent || "";

  if (/android|iphone|ipad|ipod|mobile/i.test(userAgent)) {
    return `POS movil - ${platform}`;
  }

  return `POS - ${platform}`;
}

function isMissingTableError(error: any, tableName: string) {
  const message = String(error?.message ?? "");
  return error?.code === "42P01"
    || error?.code === "PGRST205"
    || message.includes(`relation "${tableName}" does not exist`)
    || message.includes(`Could not find the table '${tableName}'`)
    || message.includes(`Could not find the table "${tableName}"`);
}

export async function syncOrderPaymentState(orderId: string) {
  const { data, error } = await supabase.rpc("sync_order_payment_state" as any, {
    p_order_id: orderId,
  });

  if (!error) {
    const row = Array.isArray(data)
      ? (data[0] as { order_id?: string; status?: string; paid_at?: string | null } | undefined)
      : undefined;

    return row
      ? {
          orderId: row.order_id ?? orderId,
          status: row.status ?? null,
          paidAt: row.paid_at ?? null,
        }
      : {
          orderId,
          status: null,
          paidAt: null,
        };
  }

  if (isMissingRpcSignature(error as any, "sync_order_payment_state")) {
    throw new Error(
      "La base de datos aun no tiene habilitada la sincronizacion segura de pagos. Aplica la migracion mas reciente."
    );
  }

  throw error;
}

function buildPaymentCaptureToken() {
  return generateUUID().replace(/-/g, "");
}

function buildPaymentNote(params: {
  paymentGroupId: string;
  index: number;
  tenderedAmount: number;
  appliedAmount: number;
  isSpecial: boolean;
  transferProofPending?: boolean;
  cashReceivedDenoms?: Array<{ denomination_id: string; qty: number }>;
  cashChangeDenoms?: Array<{ denomination_id: string; qty: number }>;
}) {
  return [
    `GROUP:${params.paymentGroupId}`,
    `ITEMS_ANCHOR:${params.index === 0 ? 1 : 0}`,
    `TENDERED:${params.tenderedAmount.toFixed(2)}`,
    `APPLIED:${params.appliedAmount.toFixed(2)}`,
    ...(params.cashReceivedDenoms?.length ? [`CASH_RECEIVED_DENOMS:${encodeDenomDetailForNote(params.cashReceivedDenoms)}`] : []),
    ...(params.cashChangeDenoms?.length ? [`CASH_CHANGE_DENOMS:${encodeDenomDetailForNote(params.cashChangeDenoms)}`] : []),
    ...(params.isSpecial ? ["SPECIAL_ORDER:1"] : []),
    ...(params.transferProofPending ? ["TRANSFER_PROOF_PENDING:1"] : []),
  ].join("|");
}

type PaymentItemRow = {
  id: string;
  payment_id: string;
  order_item_id: string;
  quantity_paid: number;
  unit_price: number;
  total_amount: number;
};

async function fetchActivePaymentItemsForOrderItems(
  orderItemIds: string[],
  readOpts?: { skipLocalCache?: boolean; strict?: boolean },
): Promise<PaymentItemRow[]> {
  if (orderItemIds.length === 0) return [];
  const read = readOpts?.strict ? dbSelectStrict : dbSelect;

  const paymentItems = await read<any>("payment_items", {
    select: "id, payment_id, order_item_id, quantity_paid, unit_price, total_amount",
    filters: [{ column: "order_item_id", op: "in", value: orderItemIds }],
    skipLocalCache: readOpts?.skipLocalCache,
  });

  const paymentIdSet = new Set<string>((paymentItems ?? []).map((row) => row.payment_id));
  const paymentIds = Array.from(paymentIdSet);
  if (paymentIds.length === 0) return [];

  const payments = await read<any>("payments", {
    select: "id, notes, status",
    filters: [{ column: "id", op: "in", value: paymentIds }],
    skipLocalCache: readOpts?.skipLocalCache,
  });

  const blockedPaymentIds = new Set(
    (payments ?? [])
      .filter((payment) => {
        const meta = parsePaymentNotes(payment.notes);
        return meta.reversed || meta.voided || meta.transferProofPending || payment.status === "voided" || payment.status === "reversed";
      })
      .map((payment) => payment.id)
  );

  return (paymentItems ?? [])
    .filter((row) => !blockedPaymentIds.has(row.payment_id))
    .map((row) => ({
      id: row.id,
      payment_id: row.payment_id,
      order_item_id: row.order_item_id,
      quantity_paid: Number(row.quantity_paid),
      unit_price: Number(row.unit_price),
      total_amount: Number(row.total_amount),
    }));
}

function aggregatePaidQuantityByOrderItem(rows: PaymentItemRow[]): Record<string, number> {
  const map: Record<string, number> = {};
  for (const row of rows) {
    map[row.order_item_id] = (map[row.order_item_id] ?? 0) + Number(row.quantity_paid);
  }
  return map;
}

async function fetchActivePaymentsTotalByOrder(
  orderIds: string[],
  readOpts?: { skipLocalCache?: boolean; strict?: boolean },
): Promise<Record<string, number>> {
  if (orderIds.length === 0) return {};
  const read = readOpts?.strict ? dbSelectStrict : dbSelect;

  const payments = await read<any>("payments", {
    select: "order_id, amount, notes, status",
    filters: [{ column: "order_id", op: "in", value: orderIds }],
    skipLocalCache: readOpts?.skipLocalCache,
  });

  const totals: Record<string, number> = {};
  for (const payment of payments ?? []) {
    const meta = parsePaymentNotes(payment.notes);
    if (meta.reversed || meta.voided || meta.transferProofPending || payment.status === "voided" || payment.status === "reversed") continue;
    totals[payment.order_id] = roundMoney((totals[payment.order_id] ?? 0) + Number(payment.amount ?? 0));
  }

  return totals;
}

async function fetchAppliedCancelledQuantityByOrderItem(
  orderItemIds: string[],
  readOpts?: { skipLocalCache?: boolean },
): Promise<Record<string, number>> {
  if (orderItemIds.length === 0) return {};

  try {
    const itemCancellations = await dbSelect<any>("order_item_cancellations" as any, {
      select: "order_item_id, quantity_cancelled, order_cancellation_id",
      filters: [{ column: "order_item_id", op: "in", value: orderItemIds }],
      skipLocalCache: readOpts?.skipLocalCache,
    });

    const cancellationIdSet = new Set<string>((itemCancellations ?? []).map((row) => row.order_cancellation_id));
    const cancellationIds = Array.from(cancellationIdSet);
    if (cancellationIds.length === 0) return {};

    const cancellationHeaders = await dbSelect<any>("order_cancellations", {
      select: "id, status",
      filters: [{ column: "id", op: "in", value: cancellationIds }],
      skipLocalCache: readOpts?.skipLocalCache,
    });

    const activeCancellationIds = new Set(
      (cancellationHeaders ?? []).filter((header) => header.status === "APPLIED").map((header) => header.id)
    );

    const map: Record<string, number> = {};
    for (const row of itemCancellations ?? []) {
      if (!activeCancellationIds.has(row.order_cancellation_id)) continue;
      map[row.order_item_id] = (map[row.order_item_id] ?? 0) + Number(row.quantity_cancelled);
    }
    return map;
  } catch {
    return {};
  }
}

function resolvePaidQuantity(params: {
  payableQuantity: number;
  orderedQuantity: number;
  paidQuantityFromPayments: number;
  paidAt?: string | null;
  allowPaidAtFallback?: boolean;
}) {
  const fallbackPaidQuantity = params.paidQuantityFromPayments > 0
    ? params.paidQuantityFromPayments
    : params.allowPaidAtFallback !== false && params.paidAt
      ? params.orderedQuantity
      : 0;

  return Math.min(params.payableQuantity, fallbackPaidQuantity);
}

function getPayableQuantityForOrderType(
  orderType: "DINE_IN" | "TAKEOUT" | "EXPRESS" | "EXTRA",
  quantities: ReturnType<typeof computeOperationalQuantities>,
  workflowMode: string,
) {
  if (orderType === "EXPRESS") {
    return quantities.quantityDispatchedAvailable;
  }
  if (orderType === "TAKEOUT" || (workflowMode === "CASH_THEN_DISPATCH" && (orderType === "DINE_IN" || orderType === "EXTRA"))) {
    return Math.max(0, quantities.quantityOrdered - quantities.quantityCancelledTotal);
  }

  return quantities.quantityDispatchedAvailable;
}

/** Construye una PayableOrder por id sin filtrar por cash_shift (recobro tras anulación). */
export async function buildPayableOrderById(params: {
  orderId: string;
  branchId: string;
  workflowMode: string;
  /** Tras anulación: ignorar cantidades pagadas y tratar todo el saldo activo como pendiente. */
  forRecharge?: boolean;
}): Promise<PayableOrder | null> {
  const { orderId, branchId, workflowMode, forRecharge = false } = params;

  const orderRows = await dbSelectStrict<any>("orders", {
    select: "id, order_number, order_code, order_type, table_id, split_id, status, is_special, is_tray_order, created_by, creado_por_usuario_express_nombre, special_total_manual, special_group_total, special_origin_table_id, table_name_snapshot, locked_for_editing, notes, cliente_id",
    branchId,
    filters: [{ column: "id", op: "eq", value: orderId }],
    skipLocalCache: true,
  });
  const order = orderRows[0];
  if (!order) return null;
  if (!forRecharge && String(order.notes ?? "").includes("VOID_SUCCESSOR_ORDER:")) return null;
  if (!orderIsPayableInCaja(order)) return null;

  const items = await dbSelectStrict<any>("order_items", {
    select: "id, order_id, product_id, description_snapshot, quantity, unit_price, total, status, paid_at, tray_item_type, tray_container_cost, cantidad_especial",
    filters: [{ column: "order_id", op: "eq", value: orderId }],
    skipLocalCache: true,
  });
  const orderItems = (items ?? []).filter((i) => i.status !== "DRAFT");
  const unsentDraftUnits = orderBlocksCollectForUnsentDrafts(order)
    ? countUnsentDraftUnits(items)
    : 0;
  if (orderItems.length === 0 && !order.is_special) return null;

  let tableName: string | null = null;
  if ((order.order_type === "DINE_IN" || order.is_special) && order.table_id) {
    const tables = await dbSelect<any>("restaurant_tables", {
      select: "id, name, visual_order",
      filters: [{ column: "id", op: "eq", value: order.table_id }],
      skipLocalCache: true,
    });
    const t = tables[0];
    if (t) {
      const baseName = (t.name || "Mesa").trim();
      tableName = /\d/.test(baseName) ? baseName : `${baseName} ${Number(t.visual_order ?? 0) + 1}`;
    } else {
      tableName = order.table_name_snapshot || "Mesa";
    }
  } else if (order.is_special) {
    const originTableId = (order as { special_origin_table_id?: string | null }).special_origin_table_id ?? null;
    if (originTableId) {
      const tables = await dbSelect<any>("restaurant_tables", {
        select: "id, name, visual_order",
        filters: [{ column: "id", op: "eq", value: originTableId }],
        skipLocalCache: true,
      });
      const t = tables[0];
      if (t) {
        const baseName = (t.name || "Mesa").trim();
        tableName = /\d/.test(baseName) ? baseName : `${baseName} ${Number(t.visual_order ?? 0) + 1}`;
      }
    }
    if (!tableName) {
      tableName = order.table_name_snapshot || null;
    }
  }

  let splitCode: string | null = null;
  if (order.split_id) {
    const splits = await dbSelect<any>("table_splits", {
      select: "id, split_code",
      filters: [{ column: "id", op: "eq", value: order.split_id }],
      skipLocalCache: true,
    });
    splitCode = splits[0]?.split_code ?? null;
  }

  let createdByName: string | null = resolveCreatorDisplayName(order);
  if (!createdByName && order.created_by) {
    const profiles = await dbSelect<any>("profiles", {
      select: "id, first_name, full_name, username, alias, email",
      filters: [{ column: "id", op: "eq", value: order.created_by }],
      skipLocalCache: true,
    });
    createdByName = profiles[0] ? getUserDisplayName(profiles[0]) : "Usuario";
  }

  let cliente: PayableOrderCliente | null = null;
  if (order.cliente_id) {
    const clientes = await dbSelect<PayableOrderCliente>("clientes", {
      select: "id, cedula, nombres, apellidos",
      filters: [{ column: "id", op: "eq", value: order.cliente_id }],
      skipLocalCache: true,
    });
    cliente = clientes[0] ?? null;
  }

  const orderItemIds = orderItems.map((i) => i.id);
  const legacyProductIds = Array.from(new Set(orderItems.map((i) => i.product_id).filter(Boolean)));
  let menuNodeByLegacyProductId: Record<string, { id: string; image_url: string | null; icon: string | null }> = {};
  if (legacyProductIds.length > 0) {
    const menuNodes = await dbSelect<any>("menu_nodes", {
      select: "id, legacy_product_id, image_url, icon",
      branchId,
      filters: [
        { column: "is_active", op: "eq", value: true },
        { column: "legacy_product_id", op: "in", value: legacyProductIds },
      ],
      skipLocalCache: true,
    });
    menuNodeByLegacyProductId = Object.fromEntries(
      ((menuNodes ?? []) as Array<{ id: string; legacy_product_id: string | null; image_url?: string | null; icon?: string | null }>)
        .filter((node) => Boolean(node.legacy_product_id))
        .map((node) => [
          node.legacy_product_id as string,
          { id: node.id, image_url: node.image_url ?? null, icon: node.icon ?? null },
        ]),
    );
  }

  const [activePaymentItems, activePaymentsTotalByOrder, operationalMaps] = await Promise.all([
    fetchActivePaymentItemsForOrderItems(orderItemIds, { skipLocalCache: true, strict: true }),
    fetchActivePaymentsTotalByOrder([orderId], { skipLocalCache: true, strict: true }),
    fetchOperationalMapsForOrders([orderId]),
  ]);
  const paidQtyMap = aggregatePaidQuantityByOrderItem(activePaymentItems);

  const requiresDispatchBeforePay = isDispatchFirstOrder(order, workflowMode);
  let undispatchedUnits = 0;
  if (requiresDispatchBeforePay) {
    for (const i of orderItems) {
      const quantities = computeOperationalQuantities({
        quantityOrdered: Number(i.quantity ?? 0),
        quantityReadyTotal: operationalMaps.readyMap[i.id] ?? 0,
        quantityDispatchedTotal: operationalMaps.dispatchedTotalMap[i.id] ?? 0,
        quantityCancelledPending: operationalMaps.cancelledPendingMap[i.id] ?? 0,
        quantityCancelledReady: operationalMaps.cancelledReadyMap[i.id] ?? 0,
        quantityCancelledDispatched: operationalMaps.cancelledDispatchedMap[i.id] ?? 0,
      });
      undispatchedUnits += computeUndispatchedQuantity(quantities);
    }
  }

  const mappedItems = orderItems
    .map((i) => {
      const quantities = computeOperationalQuantities({
        quantityOrdered: Number(i.quantity ?? 0),
        quantityReadyTotal: operationalMaps.readyMap[i.id] ?? 0,
        quantityDispatchedTotal: operationalMaps.dispatchedTotalMap[i.id] ?? 0,
        quantityCancelledPending: operationalMaps.cancelledPendingMap[i.id] ?? 0,
        quantityCancelledReady: operationalMaps.cancelledReadyMap[i.id] ?? 0,
        quantityCancelledDispatched: operationalMaps.cancelledDispatchedMap[i.id] ?? 0,
      });
      const activeOrderedQty = Math.max(0, quantities.quantityOrdered - quantities.quantityCancelledTotal);
      // En recobro tras anulación: cobran todo lo activo (sin exigir despacho DF ni saldo de pagos previos).
      const payableQty = forRecharge
        ? activeOrderedQty
        : order.is_special
          ? activeOrderedQty
          : getPayableQuantityForOrderType(
              order.order_type as "DINE_IN" | "TAKEOUT" | "EXPRESS" | "EXTRA",
              quantities,
              workflowMode,
            );
      const paidQty = forRecharge
        ? 0
        : resolvePaidQuantity({
            payableQuantity: payableQty,
            orderedQuantity: Number(i.quantity ?? 0),
            paidQuantityFromPayments: paidQtyMap[i.id] ?? 0,
            paidAt: i.paid_at,
            allowPaidAtFallback: false,
          });
      const pendingQty = Math.max(0, payableQty - paidQty);
      const unitPrice = Number(i.unit_price ?? 0);
      const trayContainerCost = Number(i.tray_container_cost ?? 0);
      return {
        id: i.id,
        product_id: i.product_id,
        menu_node_id: menuNodeByLegacyProductId[i.product_id]?.id ?? null,
        image_url: menuNodeByLegacyProductId[i.product_id]?.image_url ?? null,
        icon: menuNodeByLegacyProductId[i.product_id]?.icon ?? null,
        description_snapshot: i.description_snapshot,
        quantity: payableQty,
        unit_price: unitPrice,
        total: computeLineTotalWithContainer(payableQty, unitPrice, trayContainerCost),
        tray_item_type: (i.tray_item_type ?? null) as "A" | "B" | "C" | null,
        tray_container_cost: trayContainerCost,
        cantidad_especial: Math.min(Math.max(0, Number(i.cantidad_especial ?? 0)), payableQty),
        paid_at: forRecharge ? null : i.paid_at,
        quantity_paid: paidQty,
        quantity_pending: pendingQty,
        pending_total: computeLineTotalWithContainer(pendingQty, unitPrice, trayContainerCost),
      };
    })
    .filter((item) => item.quantity > 0 || item.quantity_paid > 0 || item.quantity_pending > 0);

  const isSpecial = Boolean(order.is_special);
  const specialRealTotal = roundMoney(mappedItems.reduce((sum, item) => sum + Number(item.total), 0));
  const specialManualTotal = isSpecial
    ? (order.special_total_manual == null ? null : Number(order.special_total_manual))
    : null;
  const specialPaidAmount = forRecharge
    ? 0
    : isSpecial
      ? roundMoney(activePaymentsTotalByOrder[orderId] ?? 0)
      : 0;
  const specialPendingAmount = isSpecial
    ? (specialManualTotal != null
        ? roundMoney(Math.max(0, specialManualTotal - specialPaidAmount))
        : roundMoney(Math.max(0, specialRealTotal - specialPaidAmount)))
    : roundMoney(mappedItems.reduce((sum, item) => sum + item.pending_total, 0));

  const hasPending = isSpecial
    ? specialPendingAmount > 0
    : mappedItems.some((item) => item.quantity_pending > 0);
  if (!hasPending) return null;

  return {
    id: order.id,
    order_number: order.order_number,
    order_code: cleanOrderCode(order.order_code) ?? null,
    order_type: order.order_type,
    is_special: isSpecial,
    is_tray_order: Boolean(order.is_tray_order),
    locked_for_editing: Boolean(order.locked_for_editing),
    created_by: order.created_by ?? null,
    created_by_name: createdByName,
    cliente,
    special_total_manual: specialManualTotal,
    special_group_total: order.special_group_total == null ? null : Number(order.special_group_total),
    special_real_total: specialRealTotal,
    special_paid_amount: specialPaidAmount,
    special_pending_amount: specialPendingAmount,
    table_name: tableName,
    table_name_snapshot: order.table_name_snapshot,
    split_code: splitCode,
    total: isSpecial && specialManualTotal != null ? specialManualTotal : specialRealTotal,
    tray_products_total: roundMoney(
      mappedItems.reduce((sum, item) => sum + Math.max(0, Number(item.total) - Number(item.tray_container_cost ?? 0)), 0),
    ),
    tray_container_total: roundMoney(mappedItems.reduce((sum, item) => sum + Number(item.tray_container_cost ?? 0), 0)),
    undispatched_units: requiresDispatchBeforePay && !forRecharge ? undispatchedUnits : 0,
    unsent_draft_units: unsentDraftUnits,
    ready_to_collect:
      (forRecharge || !requiresDispatchBeforePay || undispatchedUnits === 0)
      && unsentDraftUnits === 0,
    items: mappedItems,
  };
}

export function useCaja(params?: { 
  completedPaymentsFilters?: CompletedPaymentsFilters;
  autoOpenOrderId?: string | null;
  /** Solo montar el historial pesado cuando la UI lo muestra (pestaña Pagos realizados). */
  loadCompletedPayments?: boolean;
}) {
  const completedPaymentsFilters = params?.completedPaymentsFilters;
  const autoOpenOrderId = params?.autoOpenOrderId;
  const loadCompletedPayments = Boolean(params?.loadCompletedPayments);

  const { user } = useAuth();
  const { activeBranchId, activeBranch } = useBranch();
  const { data: shiftGate } = useBranchShiftGate();
  const qc = useQueryClient();
  const activeWorkflowMode = activeBranch?.workflow_mode ?? "CASH_THEN_DISPATCH";

  const adaptiveShiftPoll = useAdaptiveRefetchInterval(
    activeBranchId,
    OPERATIONAL_BACKUP_POLL_MS,
    Boolean(activeBranchId && user?.id),
    0, // sin safety poll: el shift se actualiza por hub / acciones locales
  );
  const adaptiveListPoll = useAdaptiveRefetchInterval(
    activeBranchId,
    OPERATIONAL_LIST_BACKUP_POLL_MS,
    Boolean(activeBranchId),
  );

  const denomsQuery = useQuery({
    queryKey: qk.denominations,
    queryFn: () =>
      dbSelect<Denomination>("denominations", {
        select: "id, label, denomination_type, value, display_order, image_url",
        filters: [{ column: "is_active", op: "eq", value: true }],
        orderBy: { column: "display_order" },
      }),
    enabled: true,
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
  });

  const branchTableSettingsQuery = useQuery({
    queryKey: ["branch-table-settings", activeBranchId],
    queryFn: async () => {
      if (!activeBranchId) return { reference_table_count: 0 };

      const branches = await dbSelect<any>("branches", {
        select: "reference_table_count",
        filters: [{ column: "id", op: "eq", value: activeBranchId }]
      });
      
      const branch = branches[0];
      return {
        reference_table_count: Number(branch?.reference_table_count ?? 0),
      };
    },
    enabled: !!activeBranchId,
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
  });

  const shiftQuery = useQuery({
    queryKey: ["current-shift", activeBranchId, user?.id ?? null],
    queryFn: async () => {
      if (!activeBranchId || !user?.id) return null;

      const shifts = await dbSelectStrict<any>("cash_shifts", {
        select: "id, branch_id, status, caja_status, cashier_id, capture_user_id, capture_device_label, opened_at, closed_at, notes, active_tables_count",
        branchId: activeBranchId,
        filters: [{ column: "status", op: "eq", value: "OPEN" }],
        orderBy: { column: "opened_at", ascending: false }
      });
      
      const shiftData = shifts[0];
      if (!shiftData) return null;

      // Consulta directa (sin fallback a cache local): si la red falla debe
      // lanzar error para que React Query reintente, en lugar de devolver []
      // y dejar la pantalla de cobro sin monedas/billetes hasta recargar.
      const { data: denomRows, error: denomsError } = await supabase
        .from("cash_shift_denoms")
        .select("id, denomination_id, qty_initial, qty_current, opening_id")
        .eq("shift_id", shiftData.id)
        .eq("cashier_id", user.id);
      if (denomsError) throw denomsError;

      const { data: openingHistoryData } = await supabase.rpc("list_cash_register_openings" as any, { 
        p_shift_id: shiftData.id 
      });

      const openingHistory = mapCashRegisterOpeningRows(openingHistoryData as any[])
        .filter((row) => row.cashier_id === user.id);

      // Un cajero que cerró y reabrió su caja tiene filas de cada apertura en el mismo turno.
      const currentOpening =
        openingHistory.find((entry) => entry.status === "abierta")
        ?? openingHistory
          .filter((entry) => entry.status !== "anulada")
          .sort((a, b) => new Date(b.opened_at).getTime() - new Date(a.opened_at).getTime())[0]
        ?? null;
      const denoms = (denomRows ?? []).filter(
        (row: any) => !currentOpening || !row.opening_id || row.opening_id === currentOpening.id,
      );

      const allDenoms = denomsQuery.data ?? [];
      const enriched: ShiftDenom[] = denoms.map(({ opening_id: _openingId, ...d }: any) => {
        const denom = allDenoms.find((ad) => ad.id === d.denomination_id);
        if (!denom) {
          console.warn(`Denomination ${d.denomination_id} not found in global list for shift ${shiftData.id}`);
        }
        return {
          ...d,
          label: denom?.label ?? d.label ?? `Valor $${(d.value ?? 0).toFixed(2)}`,
          denomination_type: denom?.denomination_type ?? d.denomination_type ?? "coin",
          display_order: denom?.display_order ?? d.display_order ?? 999,
          value: denom?.value ?? d.value ?? 0,
          image_url: denom?.image_url ?? d.image_url ?? null,
        };
      });

      // Guardia de consistencia: si el usuario tiene su caja abierta en este
      // turno, SIEMPRE deben existir denominaciones (la apertura las crea).
      // Un resultado vacio aqui es una lectura fallida/incompleta: reintentar
      // en lugar de dejar el cobro sin tarjetas de monedas/billetes.
      const hasOpenOwnCaja = openingHistory.some((entry) => entry.status === "abierta");
      if (hasOpenOwnCaja && enriched.length === 0 && (denomsQuery.data?.length ?? 0) > 0) {
        throw new Error("Caja abierta sin denominaciones cargadas; se reintentara la lectura");
      }

      const openedDate = new Date(shiftData.opened_at);
      const today = new Date();
      const isStale = openedDate.getFullYear() !== today.getFullYear() ||
                     openedDate.getMonth() !== today.getMonth() ||
                     openedDate.getDate() !== today.getDate();

      return {
        ...shiftData,
        capture_user_id: shiftData.capture_user_id ?? null,
        capture_device_label: shiftData.capture_device_label ?? null,
        denoms: enriched,
        openingHistory,
        is_stale: isStale,
      } as CashShift;
    },
    enabled: !!activeBranchId && !!user?.id && !!denomsQuery.data,
    // Realtime del hub invalida current-shift; poll solo si el hub no está SUBSCRIBED.
    // Mutaciones de apertura/cierre/denoms invalidan explícitamente.
    staleTime: OPERATIONAL_STALE_MS,
    refetchInterval: adaptiveShiftPoll,
    placeholderData: (prev: any) => prev,
  });

  const registerSnapshotQuery = useQuery({
    queryKey: ["current-shift", "register-snapshot", activeBranchId, shiftQuery.data?.id ?? null],
    enabled: Boolean(activeBranchId && shiftQuery.data?.id && denomsQuery.data),
    queryFn: async (): Promise<CajaRegisterSnapshot> => {
      const shiftId = shiftQuery.data?.id;
      if (!shiftId) {
        return { denoms: [], openingHistory: [] };
      }

      const { data: denomRows, error: denomsError } = await (supabase
        .from("cash_shift_denoms") as any)
        .select("id, denomination_id, cashier_id, opening_id, qty_initial, qty_current")
        .eq("shift_id", shiftId);
      if (denomsError) throw denomsError;

      const allDenoms = denomsQuery.data ?? [];
      const denoms: CajaRegisterDenomRow[] = (denomRows ?? []).map((row: any) => {
        const denom = allDenoms.find((item) => item.id === row.denomination_id);
        return {
          id: row.id,
          denomination_id: row.denomination_id,
          cashier_id: row.cashier_id ?? null,
          opening_id: row.opening_id ?? null,
          label: denom?.label ?? row.label ?? `Valor $${(row.value ?? 0).toFixed(2)}`,
          denomination_type: denom?.denomination_type ?? row.denomination_type ?? "coin",
          display_order: denom?.display_order ?? row.display_order ?? 999,
          value: denom?.value ?? row.value ?? 0,
          image_url: denom?.image_url ?? row.image_url ?? null,
          qty_initial: Number(row.qty_initial ?? 0),
          qty_current: Number(row.qty_current ?? 0),
        };
      });

      const { data: openingHistoryData, error: openingHistoryError } = await supabase.rpc(
        "list_cash_register_openings" as any,
        { p_shift_id: shiftId },
      );
      if (openingHistoryError) {
        console.warn("[useCaja] No se pudo leer el historial de aperturas para el resumen:", openingHistoryError.message);
      }

      return {
        denoms,
        openingHistory: mapCashRegisterOpeningRows(openingHistoryData as any[]),
      };
    },
    staleTime: OPERATIONAL_STALE_MS,
    refetchInterval: adaptiveShiftPoll,
    placeholderData: (prev: any) => prev,
  });

  const enabledShiftUsersQuery = useQuery({
    queryKey: ["shift-enabled-users", shiftQuery.data?.id],
    queryFn: async (): Promise<CashShiftCaptureCandidate[]> => {
      const shift = shiftQuery.data;
      if (!shift?.id) return [];

      const shiftUsers = await dbSelect<any>("cash_shift_users", {
        select: "user_id",
        filters: [
          { column: "shift_id", op: "eq", value: shift.id },
          { column: "is_enabled", op: "eq", value: true },
        ]
      });

      const userIds = Array.from(new Set((shiftUsers ?? []).map((r: any) => r.user_id).filter(Boolean)));
      if (userIds.length === 0) return [];

      const profiles = await dbSelect<any>("profiles", {
        select: "id, first_name, full_name, username, alias, is_active",
        filters: [{ column: "id", op: "in", value: userIds }]
      });

      return (profiles ?? [])
        .filter((p: any) => p.is_active !== false)
        .map((p: any) => ({
          id: p.id,
          full_name: p.first_name ?? p.full_name ?? "Usuario",
          username: p.username ?? "",
          alias: p.alias ?? p.username ?? "",
        }))
        .sort((a, b) =>
          a.full_name.localeCompare(b.full_name, "es", { sensitivity: "base" })
          || a.alias.localeCompare(b.alias, "es", { sensitivity: "base" }),
        );
    },
    enabled: !!shiftQuery.data?.id,
  });

  const captureCandidatesQuery = useQuery({
    queryKey: ["cash-shift-capture-candidates", shiftQuery.data?.id],
    queryFn: async (): Promise<CashShiftCaptureCandidate[]> => {
      const shift = shiftQuery.data;
      if (!shift?.id) return [];

      const shiftUsers = await dbSelect<any>("cash_shift_users", {
        select: "user_id",
        filters: [
          { column: "shift_id", op: "eq", value: shift.id },
          { column: "is_enabled", op: "eq", value: true },
          { column: "can_use_caja", op: "eq", value: true }
        ]
      });

      const userIdSet = new Set<string>((shiftUsers ?? []).map((row: any) => row.user_id).filter(Boolean));
      const userIds = Array.from(userIdSet);
      if (userIds.length === 0) return [];

      const profiles = await dbSelect<any>("profiles", {
        select: "id, first_name, full_name, username, alias, is_active",
        filters: [{ column: "id", op: "in", value: userIds }]
      });

      return (profiles ?? [])
        .filter((profile: any) => profile.is_active !== false)
        .map((profile: any) => ({
          id: profile.id,
          full_name: profile.first_name ?? profile.full_name ?? "Usuario",
          username: profile.username ?? "",
          alias: profile.alias ?? profile.username ?? "",
        }))
        .sort((a, b) =>
          a.full_name.localeCompare(b.full_name, "es", { sensitivity: "base" })
          || a.alias.localeCompare(b.alias, "es", { sensitivity: "base" }),
        );
    },
    enabled: !!shiftQuery.data?.id,
  });

  const pendingCaptureRequestsQuery = useQuery({
    queryKey: ["pending-payment-capture-requests", shiftQuery.data?.id, user?.id],
    queryFn: async (): Promise<PendingPaymentCaptureRequest[]> => {
      const shift = shiftQuery.data;
      if (!shift?.id || !user?.id) return [];
      if (shift.cashier_id !== user.id) return [];

      const requests = await dbSelect<any>("payment_capture_requests", {
        select: "id, payment_id, status, secure_token, token_expires_at, created_at",
        filters: [
          { column: "cash_session_id", op: "eq", value: shift.id },
          { column: "assigned_capture_user_id", op: "eq", value: user.id },
          { column: "status", op: "in", value: ["pending", "opened"] }
        ],
        orderBy: { column: "created_at", ascending: true }
      });

      if (requests.length === 0) return [];

      const paymentIdSet = new Set<string>(requests.map((row) => row.payment_id).filter(Boolean));
      const paymentIds = Array.from(paymentIdSet);

      const payments = await dbSelect<any>("payments", {
        select: "id, order_id, payment_method_id, amount",
        filters: [{ column: "id", op: "in", value: paymentIds }]
      });

      const orderIdSet = new Set<string>(payments.map((p) => p.order_id).filter(Boolean));
      const orderIds = Array.from(orderIdSet);
      const methodIdSet = new Set<string>(payments.map((p) => p.payment_method_id).filter(Boolean));
      const methodIds = Array.from(methodIdSet);

      const [orders, methods] = await Promise.all([
        dbSelect<any>("orders", { 
          select: "id, order_number, order_code, table_name_snapshot, table_id", 
          filters: [{ column: "id", op: "in", value: orderIds }] 
        }),
        dbSelect<any>("payment_methods", { 
          filters: [{ column: "id", op: "in", value: methodIds }] 
        })
      ]);

      const tableIdSet = new Set<string>(orders.map((o) => o.table_id).filter(Boolean));
      const tableIds = Array.from(tableIdSet);
      const tables = tableIds.length > 0 
        ? await dbSelect<any>("restaurant_tables", { select: "id, name", filters: [{ column: "id", op: "in", value: tableIds }] })
        : [];

      const paymentsMap = Object.fromEntries(payments.map((p) => [p.id, p]));
      const ordersMap = Object.fromEntries(orders.map((o) => [o.id, o]));
      const methodsMap = Object.fromEntries(methods.map((m) => [m.id, m]));
      const tablesMap = Object.fromEntries(tables.map((t) => [t.id, t]));

      return requests.map((request) => {
        const payment = paymentsMap[request.payment_id];
        const order = payment ? ordersMap[payment.order_id] : null;
        const method = payment ? methodsMap[payment.payment_method_id] : null;
        const table = order ? tablesMap[order.table_id] : null;

        return {
          ...request,
          amount: Number(payment?.amount ?? 0),
          order_id: payment?.order_id ?? "",
          order_number: order?.order_number ?? null,
          order_code: cleanOrderCode(order?.order_code) ?? null,
          table_name: table?.name || order?.table_name_snapshot || null,
          payment_method_name: method?.name ?? "Transferencia",
        };
      });
    },
    enabled: !!shiftQuery.data?.id && !!user?.id,
    staleTime: OPERATIONAL_STALE_MS,
    // Sin polling 3–5s: se invalida en mutaciones de captura y al cobrar.
  });

  const openCaptureRequest = useMutation({
    mutationFn: async (requestId: string) => {
      const shift = shiftQuery.data;
      if (!shift?.id) throw new Error("No hay turno abierto");
      if (!user?.id) throw new Error("No user");

      const now = new Date().toISOString();
      const { error } = await (supabase
        .from("payment_capture_requests" as any)
        .update({
          status: "opened",
          opened_at: now,
          updated_at: now,
        } as any)
        .eq("id", requestId)
        .eq("cash_session_id", shift.id)
        .eq("assigned_capture_user_id", user.id)
        .in("status", ["pending", "opened"]) as any);

      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pending-payment-capture-requests"], exact: false });
    },
    onError: (err: any) => {
      if (isMissingTableError(err, "payment_capture_requests")) {
        toast.error("La base de datos todavia no tiene habilitado el modulo de comprobantes.");
        return;
      }
      toast.error(err.message ?? "No se pudo abrir la solicitud de comprobante");
    },
  });

  const prepareTransferProof = useMutation({
    mutationFn: async ({
      orderId,
      paymentSplits,
      tenderedSplits,
      isSpecial = false,
    }: {
      orderId: string;
      paymentSplits: PaymentSplitInput[];
      tenderedSplits: PaymentSplitInput[];
      isSpecial?: boolean;
    }): Promise<PreparedTransferProofSession> => {
      const shift = shiftQuery.data;
      if (!shift) throw new Error("No hay turno abierto");
      if (!activeBranchId) throw new Error("No se pudo determinar la sucursal activa");
      if (!user) throw new Error("No user");

      const selectedMethods = await dbSelect<any>("payment_methods", {
        select: "id, name",
        filters: [{ column: "id", op: "in", value: paymentSplits.map((split) => split.methodId) }]
      });

      const transferMethodIds = new Set(
        (selectedMethods ?? [])
          .filter((method) => isTransferPaymentMethodName(method.name))
          .map((method) => method.id),
      );

      const transferSplits = paymentSplits.filter((split) => transferMethodIds.has(split.methodId));
      if (transferSplits.length === 0) {
        throw new Error("No hay pagos por transferencia para preparar.");
      }

      const existingRequests = await dbSelect<any>("payment_capture_requests", {
        select: "id",
        filters: [
          { column: "cash_session_id", op: "eq", value: shift.id },
          { column: "status", op: "in", value: ["pending", "opened"] }
        ]
      });

      if (existingRequests && existingRequests.length > 0) {
        throw new Error("Ya existe una solicitud de captura pendiente. Por favor, completa la captura actual antes de iniciar una nueva.");
      }
      if (!shift.cashier_id) {
        throw new Error("Este turno no tiene usuario de caja configurado.");
      }

      const orphanedPayments = await dbSelect<any>("payments", {
        select: "id",
        filters: [
          { column: "created_by", op: "eq", value: user.id },
          { column: "notes", op: "is" as any, value: "not.null" } 
        ]
      });
      
      const realOrphaned = (orphanedPayments ?? []).filter(p => String(p.notes || "").includes("TRANSFER_PROOF_PENDING:1"));

      if (realOrphaned.length > 0) {
        const orphanedPaymentIds = realOrphaned.map((p) => p.id);
        
        for (const pid of orphanedPaymentIds) {
          const relatedRequests = await dbSelect<any>("payment_capture_requests", {
            filters: [{ column: "payment_id", op: "eq", value: pid }]
          });
          for (const req of relatedRequests) {
            await dbDelete("payment_capture_requests", req.id);
          }
          await dbDelete("payments", pid);
        }
      }

      const now = new Date().toISOString();
      const paymentGroupId = generateUUID();
      const tenderedByMethod = Object.fromEntries(tenderedSplits.map((split) => [split.methodId, roundMoney(split.amount)]));

      const paymentsToInsert = transferSplits.map((paymentSplit, index) => ({
        id: generateUUID(),
        order_id: orderId,
        payment_method_id: paymentSplit.methodId,
        amount: paymentSplit.amount,
        change_amount: Math.max(0, Number(tenderedByMethod[paymentSplit.methodId] ?? paymentSplit.amount) - Number(paymentSplit.amount)),
        notes: buildPaymentNote({
          paymentGroupId,
          index,
          tenderedAmount: tenderedByMethod[paymentSplit.methodId] ?? paymentSplit.amount,
          appliedAmount: Number(paymentSplit.amount),
          isSpecial,
          transferProofPending: true,
        }),
        created_by: user.id,
        created_at: now,
      }));

      for (const p of paymentsToInsert) {
        await dbInsert("payments", p);
      }

      const captureRequestsToInsert = paymentsToInsert.map((payment) => ({
        id: generateUUID(),
        cash_session_id: shift.id,
        payment_id: payment.id,
        branch_id: activeBranchId,
        requested_by_user_id: user.id,
        assigned_capture_user_id: shift.cashier_id,
        status: "pending",
        secure_token: buildPaymentCaptureToken(),
        token_expires_at: new Date(Date.now() + DEFAULT_PAYMENT_CAPTURE_TOKEN_TTL_MINUTES * 60 * 1000).toISOString(),
        created_at: now,
        updated_at: now,
      }));

      try {
        for (const req of captureRequestsToInsert) {
          await dbInsert("payment_capture_requests", req);
        }
      } catch (error) {
        for (const p of paymentsToInsert) {
          await dbDelete("payments", p.id);
        }
        throw error;
      }

      return {
        paymentGroupId,
        paymentIds: paymentsToInsert.map((payment) => payment.id),
        captureRequestIds: captureRequestsToInsert.map((request) => request.id),
      };
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pending-payment-capture-requests"], exact: false });
      toast.success("Solicitud de foto enviada para el pago por transferencia.");
    },
    onError: (err: any) => toast.error(err.message ?? "No se pudo solicitar la foto de transferencia"),
  });

  const discardPreparedTransferProof = useMutation({
    mutationFn: async (session: PreparedTransferProofSession) => {
      if (session.captureRequestIds.length > 0) {
        for (const rid of session.captureRequestIds) {
          await dbDelete("payment_capture_requests", rid);
        }
      }

      if (session.paymentIds.length > 0) {
        for (const pid of session.paymentIds) {
          await dbDelete("payments", pid);
        }
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["pending-payment-capture-requests"], exact: false });
      invalidateOperationalOrderQueries(qc, {
        branchId: activeBranchId,
        includeTables: true,
        includeCompletedPayments: true,
      });
    },
  });

  const getTransferProofReadiness = async (paymentIds: string[]) => {
    if (paymentIds.length === 0) return { ready: true, uploadedCount: 0, totalCount: 0 };

    const { data, error } = await (supabase
      .from("payment_capture_requests" as any)
      .select("payment_id, status")
      .in("payment_id", paymentIds) as any);
    if (error) {
      if (isMissingTableError(error, "payment_capture_requests")) {
        throw new Error("La base de datos todavia no tiene habilitado el modulo de comprobantes.");
      }
      throw error;
    }

    const rows = (data ?? []) as Array<{ payment_id: string; status: PendingPaymentCaptureRequest["status"] }>;
    const uploadedCount = rows.filter((row) => ["uploaded", "approved"].includes(row.status)).length;
    return {
      ready: rows.length === paymentIds.length && uploadedCount === paymentIds.length,
      uploadedCount,
      totalCount: paymentIds.length,
    };
  };

  const openShiftIdForMovements = shiftQuery.data?.id;
  const movementsQuery = useQuery({
    queryKey: ["cash-register-movements", openShiftIdForMovements],
    queryFn: async ({ queryKey }) => {
      const shiftId = queryKey[1] as string | undefined;
      if (!shiftId) return [];

      return fetchCashRegisterMovementsForShift(shiftId);
    },
    enabled: !!openShiftIdForMovements,
  });

  const ordersQuery = useQuery({
    queryKey: [
      "payable-orders",
      activeBranchId,
      activeWorkflowMode,
      shiftGate?.shiftId ?? "_",
    ],
    queryFn: async () => {
      if (!activeBranchId) return [];

      // Repair en background; no bloquear cobro.
      void repairOpenShiftOrderCashShiftIds(activeBranchId);

      // Preferir gate con openedAt (filtro de turno correcto). Fallback estricto a BD.
      let openShift = openCashShiftFromGate(shiftGate);
      if (!openShift) {
        openShift = await getOpenCashShiftForBranch(activeBranchId, { strict: true });
      }
      if (!openShift) {
        // El gate ya confirmo turno abierto: una lectura vacia aqui es un fallo
        // transitorio, y devolver [] vaciaria la lista de cobro por un instante.
        if (shiftGate?.shiftId) {
          throw new Error("No se pudo leer el turno abierto de la sucursal");
        }
        return [];
      }

      let activeOrders: any[] = [];
      let items: any[] = [];
      let tablesMap: Record<string, { name: string; visual_order: number }> = {};
      let splitsMap: Record<string, string> = {};
      let creatorNameMap: Record<string, string> = {};
      let clientesMap: Record<string, PayableOrderCliente> = {};
      let menuNodeByLegacyProductId: Record<string, { id: string; image_url: string | null; icon: string | null }> = {};
      let paidQtyMap: Record<string, number> = {};
      let activePaymentsTotalByOrder: Record<string, number> = {};
      let operationalMaps = {
        readyMap: {} as Record<string, number>,
        readyAvailableMap: {} as Record<string, number>,
        dispatchedTotalMap: {} as Record<string, number>,
        dispatchedAvailableMap: {} as Record<string, number>,
        paidMap: {} as Record<string, number>,
        cancelledPendingMap: {} as Record<string, number>,
        cancelledReadyMap: {} as Record<string, number>,
        cancelledDispatchedMap: {} as Record<string, number>,
        cancelledTotalMap: {} as Record<string, number>,
      };
      let loadedFromBundle = false;

      try {
        const bundle = await fetchCajaPayableQueueBundle(activeBranchId, openShift.id);
        activeOrders = (bundle.orders ?? []).filter((order) => orderBelongsToOpenCashShift(order, openShift!));
        items = bundle.items ?? [];
        tablesMap = Object.fromEntries(
          (bundle.tables ?? []).map((t) => [t.id, { name: t.name, visual_order: Number(t.visual_order ?? 0) }]),
        );
        splitsMap = Object.fromEntries((bundle.splits ?? []).map((s) => [s.id, s.split_code]));
        creatorNameMap = buildUserDisplayMap(bundle.profiles);
        clientesMap = Object.fromEntries(
          (bundle.clientes ?? []).map((cliente) => [cliente.id, cliente as PayableOrderCliente]),
        );
        menuNodeByLegacyProductId = Object.fromEntries(
          (bundle.menu_nodes ?? [])
            .filter((node) => Boolean(node.legacy_product_id))
            .map((node) => [
              node.legacy_product_id as string,
              {
                id: node.id,
                image_url: node.image_url ?? null,
                icon: node.icon ?? null,
              },
            ]),
        );
        paidQtyMap = paidQtyMapFromCajaBundleItems(items);
        activePaymentsTotalByOrder = paymentsTotalMapFromCajaBundle(bundle.payments_total_by_order);
        operationalMaps = operationalMapsFromCajaBundleItems(items);
        loadedFromBundle = true;
      } catch (bundleError) {
        console.warn("[useCaja] RPC cola payable no disponible; camino legacy", bundleError);
      }

      if (!loadedFromBundle) {
      const orders = (
        await dbSelectStrict<any>("orders", {
          select: "id, order_number, order_code, order_type, table_id, split_id, status, is_special, is_tray_order, created_by, created_at, sent_to_kitchen_at, special_total_manual, special_group_total, special_origin_table_id, table_name_snapshot, locked_for_editing, notes, cliente_id, cash_shift_id",
          branchId: activeBranchId,
          filters: [
            { column: "status", op: "in", value: ["SENT_TO_KITCHEN", "READY", "KITCHEN_DISPATCHED"] },
            { column: "cash_shift_id", op: "eq", value: openShift.id },
          ],
          orderBy: { column: "updated_at", ascending: false },
          skipLocalCache: true,
        })
      ).filter((order) => orderBelongsToOpenCashShift(order, openShift));

      if (!orders || orders.length === 0) return [];

      activeOrders = orders.filter((order) => !String(order.notes ?? "").includes("VOID_SUCCESSOR_ORDER:"));
      if (activeOrders.length === 0) return [];

      const tableIdSet = new Set<string>();
      for (const o of activeOrders) {
        if (o.table_id) tableIdSet.add(o.table_id);
        const originTableId = (o as { special_origin_table_id?: string | null }).special_origin_table_id;
        if (originTableId) tableIdSet.add(originTableId);
      }
      const tableIds = Array.from(tableIdSet);
      if (tableIds.length > 0) {
        const tables = await dbSelectStrict<any>("restaurant_tables", {
          select: "id, name, visual_order",
          filters: [{ column: "id", op: "in", value: tableIds }]
        });
        tablesMap = Object.fromEntries((tables ?? []).map((t) => [t.id, { name: t.name, visual_order: t.visual_order }]));
      }

      const splitIdSet = new Set<string>(activeOrders.map((o) => o.split_id).filter(Boolean));
      const splitIds = Array.from(splitIdSet);
      if (splitIds.length > 0) {
        const splits = await dbSelectStrict<any>("table_splits", {
          select: "id, split_code",
          filters: [{ column: "id", op: "in", value: splitIds }]
        });
        splitsMap = Object.fromEntries((splits ?? []).map((s) => [s.id, s.split_code]));
      }

      const orderIds = activeOrders.map((o) => o.id);
      const creatorIds = Array.from(new Set(activeOrders.map((order) => order.created_by).filter(Boolean))) as string[];
      const creatorProfiles = creatorIds.length > 0
        ? await dbSelectStrict<any>("profiles", {
            select: "id, first_name, full_name, username, alias, email",
            filters: [{ column: "id", op: "in", value: creatorIds }],
          })
        : [];
      creatorNameMap = buildUserDisplayMap(creatorProfiles);

      const clienteIds = Array.from(
        new Set(activeOrders.map((order) => order.cliente_id).filter(Boolean)),
      ) as string[];
      const clientesRows = clienteIds.length > 0
        ? await dbSelectStrict<PayableOrderCliente>("clientes", {
            select: "id, cedula, nombres, apellidos",
            filters: [{ column: "id", op: "in", value: clienteIds }],
            skipLocalCache: true,
          })
        : [];
      clientesMap = Object.fromEntries(clientesRows.map((cliente) => [cliente.id, cliente]));

      items = await dbSelectStrict<any>("order_items", {
        select: "id, order_id, product_id, description_snapshot, quantity, unit_price, total, status, paid_at, tray_item_type, tray_container_cost, cantidad_especial",
        filters: [{ column: "order_id", op: "in", value: orderIds }]
      });

      const legacyProductIdSet = new Set<string>((items ?? []).map((item) => item.product_id).filter(Boolean));
      const legacyProductIds = Array.from(legacyProductIdSet);
      if (legacyProductIds.length > 0) {
        const menuNodes = await dbSelectStrict<any>("menu_nodes", {
          select: "id, legacy_product_id, image_url, icon",
          branchId: activeBranchId,
          filters: [
            { column: "is_active", op: "eq", value: true },
            { column: "legacy_product_id", op: "in", value: legacyProductIds }
          ]
        });

        menuNodeByLegacyProductId = Object.fromEntries(
          ((menuNodes ?? []) as Array<{ id: string; legacy_product_id: string | null; image_url?: string | null; icon?: string | null }>)
            .filter((node) => Boolean(node.legacy_product_id))
            .map((node) => [
              node.legacy_product_id as string,
              {
                id: node.id,
                image_url: node.image_url ?? null,
                icon: node.icon ?? null,
              },
            ]),
        );
      }

      const orderItemIds = (items ?? []).map((item) => item.id);
      const [activePaymentItems, paymentsTotal] = await Promise.all([
        fetchActivePaymentItemsForOrderItems(orderItemIds, { strict: true }),
        fetchActivePaymentsTotalByOrder(orderIds, { strict: true }),
      ]);
      paidQtyMap = aggregatePaidQuantityByOrderItem(activePaymentItems);
      activePaymentsTotalByOrder = paymentsTotal;
      operationalMaps = await fetchOperationalMapsForOrders(orderIds);
      }

      if (activeOrders.length === 0) return [];

      const deliveryNames = await fetchDeliveryCreatorNames(activeOrders.map((order) => order.id));

      const resolveTableName = (tableId: string | null, snapshotName?: string | null): string | null => {
        if (tableId && (tablesMap as any)[tableId]) {
          const t = (tablesMap as any)[tableId];
          const baseName = (t.name || "Mesa").trim();
          const hasNumber = /\d/.test(baseName);
          return hasNumber ? baseName : `${baseName} ${Number(t.visual_order ?? 0) + 1}`;
        }
        return snapshotName || "Mesa";
      };

      const payableSourceOrders = activeOrders.filter((o) => orderIsPayableInCaja(o));

      return payableSourceOrders
        .map((o) => {
          const orderRawItems = (items ?? []).filter((i) => i.order_id === o.id);
          const orderItems = orderRawItems.filter((i) => i.status !== "DRAFT");
          const requiresDispatchBeforePay = isDispatchFirstOrder(o, activeWorkflowMode);
          let undispatchedUnits = 0;
          if (requiresDispatchBeforePay) {
            for (const i of orderItems) {
              const quantities = computeOperationalQuantities({
                quantityOrdered: Number(i.quantity ?? 0),
                quantityReadyTotal: operationalMaps.readyMap[i.id] ?? 0,
                quantityDispatchedTotal: operationalMaps.dispatchedTotalMap[i.id] ?? 0,
                quantityCancelledPending: operationalMaps.cancelledPendingMap[i.id] ?? 0,
                quantityCancelledReady: operationalMaps.cancelledReadyMap[i.id] ?? 0,
                quantityCancelledDispatched: operationalMaps.cancelledDispatchedMap[i.id] ?? 0,
              });
              undispatchedUnits += computeUndispatchedQuantity(quantities);
            }
          }
          const unsentDraftUnits = orderBlocksCollectForUnsentDrafts(o)
            ? countUnsentDraftUnits(orderRawItems)
            : 0;
          const readyToCollect =
            (!requiresDispatchBeforePay || undispatchedUnits === 0)
            && unsentDraftUnits === 0;

          const mappedItems = orderItems
            .map((i) => {
              const quantities = computeOperationalQuantities({
                quantityOrdered: Number(i.quantity ?? 0),
                quantityReadyTotal: operationalMaps.readyMap[i.id] ?? 0,
                quantityDispatchedTotal: operationalMaps.dispatchedTotalMap[i.id] ?? 0,
                quantityCancelledPending: operationalMaps.cancelledPendingMap[i.id] ?? 0,
                quantityCancelledReady: operationalMaps.cancelledReadyMap[i.id] ?? 0,
                quantityCancelledDispatched: operationalMaps.cancelledDispatchedMap[i.id] ?? 0,
              });

              const activeOrderedQty = Math.max(0, quantities.quantityOrdered - quantities.quantityCancelledTotal);
              const payableQty = (o as { is_special?: boolean | null }).is_special
                ? activeOrderedQty
                : getPayableQuantityForOrderType(o.order_type as "DINE_IN" | "TAKEOUT" | "EXPRESS" | "EXTRA", quantities, activeWorkflowMode);
              const paidQty = resolvePaidQuantity({
                payableQuantity: payableQty,
                orderedQuantity: Number(i.quantity ?? 0),
                paidQuantityFromPayments: paidQtyMap[i.id] ?? 0,
                paidAt: i.paid_at,
                allowPaidAtFallback: false,
              });
              const pendingQty = Math.max(0, payableQty - paidQty);
              const unitPrice = Number(i.unit_price ?? 0);
              const trayContainerCost = Number(i.tray_container_cost ?? 0);
              const activeLineTotal = computeLineTotalWithContainer(payableQty, unitPrice, trayContainerCost);
              const pendingLineTotal = computeLineTotalWithContainer(pendingQty, unitPrice, trayContainerCost);

              return {
                id: i.id,
                product_id: i.product_id,
                menu_node_id: menuNodeByLegacyProductId[i.product_id]?.id ?? null,
                image_url: menuNodeByLegacyProductId[i.product_id]?.image_url ?? null,
                icon: menuNodeByLegacyProductId[i.product_id]?.icon ?? null,
                description_snapshot: i.description_snapshot,
                quantity: payableQty,
                unit_price: unitPrice,
                total: activeLineTotal,
                tray_item_type: (i.tray_item_type ?? null) as "A" | "B" | "C" | null,
                tray_container_cost: trayContainerCost,
                cantidad_especial: Math.min(Math.max(0, Number(i.cantidad_especial ?? 0)), payableQty),
                paid_at: i.paid_at,
                quantity_paid: paidQty,
                quantity_pending: pendingQty,
                pending_total: pendingLineTotal,
              };
            })
            .filter((item) => item.quantity > 0 || item.quantity_paid > 0 || item.quantity_pending > 0);

          const isSpecial = Boolean((o as { is_special?: boolean | null }).is_special);
          const isTrayOrder = Boolean((o as { is_tray_order?: boolean | null }).is_tray_order);
          const specialRealTotal = roundMoney(mappedItems.reduce((sum, item) => sum + Number(item.total), 0));
          const trayContainerTotal = roundMoney(mappedItems.reduce((sum, item) => sum + Number(item.tray_container_cost ?? 0), 0));
          const trayProductsTotal = roundMoney(mappedItems.reduce((sum, item) => sum + Math.max(0, Number(item.total) - Number(item.tray_container_cost ?? 0)), 0));
          const specialManualTotal = isSpecial
            ? ((o as { special_total_manual?: number | null }).special_total_manual == null
                ? null
                : Number((o as { special_total_manual?: number | null }).special_total_manual))
            : null;
          const specialPaidAmount = isSpecial ? roundMoney(activePaymentsTotalByOrder[o.id] ?? 0) : 0;
          const specialPendingAmount = isSpecial
            ? (specialManualTotal != null
                ? roundMoney(Math.max(0, specialManualTotal - specialPaidAmount))
                : roundMoney(Math.max(0, specialRealTotal - specialPaidAmount)))
            : 0;
          const displayTotal = isSpecial && specialManualTotal != null ? specialManualTotal : specialRealTotal;

          return {
            id: o.id,
            order_number: o.order_number,
            order_code: cleanOrderCode((o as any).order_code) ?? null,
            order_type: o.order_type,
            is_special: isSpecial,
            is_tray_order: isTrayOrder,
            locked_for_editing: Boolean(o.locked_for_editing),
            created_by: o.created_by ?? null,
            created_by_name: resolveCreatorDisplayName(o, creatorNameMap, deliveryNames),
            cliente: o.cliente_id ? (clientesMap[o.cliente_id] ?? null) : null,
            special_total_manual: specialManualTotal,
            special_group_total: (o as { special_group_total?: number | null }).special_group_total == null
              ? null
              : Number((o as { special_group_total?: number | null }).special_group_total),
            special_real_total: specialRealTotal,
            special_paid_amount: specialPaidAmount,
            special_pending_amount: isSpecial ? specialPendingAmount : roundMoney(mappedItems.reduce((sum, item) => sum + item.pending_total, 0)),
            table_name: resolveOrderTableName({
              is_special: isSpecial,
              table_id: o.table_id,
              special_origin_table_id: (o as { special_origin_table_id?: string | null }).special_origin_table_id,
              table_name_snapshot: (o as any).table_name_snapshot,
              tablesMap,
            }),
            table_name_snapshot: (o as any).table_name_snapshot,
            split_code: o.split_id ? splitsMap[o.split_id] : null,
            total: displayTotal,
            tray_products_total: trayProductsTotal,
            tray_container_total: trayContainerTotal,
            undispatched_units: requiresDispatchBeforePay ? undispatchedUnits : 0,
            unsent_draft_units: unsentDraftUnits,
            ready_to_collect: readyToCollect,
            items: mappedItems,
          } as PayableOrder;
        })
        .filter((order) =>
          order.is_special
            ? (order.special_pending_amount > 0)
            : order.items.some((item) => item.quantity_pending > 0),
        );
    },
    staleTime: OPERATIONAL_STALE_MS,
    // Recaudar: sin polling periódico. Realtime + refetch manual + reconnect.
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    refetchInterval: false,
    enabled: !!activeBranchId,
    // Al cambiar de sucursal o de turno se conserva la lista previa en lugar de
    // mostrar el vacio de carga.
    placeholderData: keepPreviousData,
  });

  useOperationalOrdersRealtime({
    branchId: activeBranchId,
    queryClient: qc,
    channelPrefix: "caja-payable-rt",
    enabled: Boolean(activeBranchId),
    queryKeys: loadCompletedPayments
      ? [qk.payableOrders, qk.completedPayments, qk.currentShift]
      : [qk.payableOrders, qk.currentShift],
    includePayments: true,
    shiftId: shiftGate?.shiftId ?? null,
  });

  const methodsQuery = useQuery({
    queryKey: ["payment-methods", activeBranchId],
    queryFn: async () => {
      if (!activeBranchId) return [];

      let methods = await dbSelect<PaymentMethod>("payment_methods", {
        select: "id, name",
        branchId: activeBranchId,
        filters: [{ column: "is_active", op: "eq", value: true }],
        orderBy: { column: "name" },
      });

      if (!methods.some((method) => isCashPaymentMethodName(method.name))) {
        const cashMethodId = generateUUID();
        await dbInsert("payment_methods", {
          id: cashMethodId,
          branch_id: activeBranchId,
          name: "Efectivo",
          is_active: true,
        });

        methods = await dbSelect<PaymentMethod>("payment_methods", {
          select: "id, name",
          branchId: activeBranchId,
          filters: [{ column: "is_active", op: "eq", value: true }],
          orderBy: { column: "name" },
        });
      }

      return dedupePaymentMethods(methods);
    },
    enabled: !!activeBranchId,
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
  });

  const cashierReverseWindowQuery = useQuery({
    queryKey: ["caja-cashier-reverse-window-minutes", activeBranchId],
    queryFn: async () => {
      if (!activeBranchId) return DEFAULT_CASHIER_REVERSE_WINDOW_MINUTES;

      const branchKey = `caja.cashier_reverse_window_minutes.branch:${activeBranchId}`;
      const globalKey = "caja.cashier_reverse_window_minutes";

      const settings = await dbSelect<any>("system_settings" as any, {
        select: "key, value",
        filters: [{ column: "key", op: "in", value: [branchKey, globalKey] }]
      });

      const byKey = new Map((settings ?? []).map((row) => [row.key, row.value]));
      const branchValue = parseNumericSetting(byKey.get(branchKey));
      const globalValue = parseNumericSetting(byKey.get(globalKey));
      const resolved = branchValue ?? globalValue ?? DEFAULT_CASHIER_REVERSE_WINDOW_MINUTES;

      return Math.max(0, Math.floor(resolved));
    },
    enabled: !!activeBranchId,
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
  });

  const completedPaymentsQuery = useQuery({
    queryKey: [
      "completed-payments",
      activeBranchId,
      shiftQuery.data?.id,
      completedPaymentsFilters?.scope ?? "ALL",
      completedPaymentsFilters?.cashierName ?? "ALL",
      completedPaymentsFilters?.cashierName === "ALL"
        ? "_"
        : resolveCashierOpening(
            registerSnapshotQuery.data?.openingHistory ?? shiftQuery.data?.openingHistory ?? [],
            completedPaymentsFilters?.cashierName ?? "ALL",
          )?.id ?? completedPaymentsFilters?.cashierName ?? "ALL",
    ],
    queryFn: async (): Promise<CompletedPaymentsResult> => {
      if (!activeBranchId) {
        return { rows: [], total: 0, methodSummary: [], collectedTotal: 0 };
      }

      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const todayStartIso = today.toISOString();
      const shiftOpenedAt = shiftQuery.data?.opened_at ?? null;
      const scope = completedPaymentsFilters?.scope ?? "ALL";
      const filterCashierId = completedPaymentsFilters?.cashierName ?? "ALL";

      const effectiveStartIso = shiftOpenedAt ?? todayStartIso;
      const effectiveEndIso = shiftQuery.data?.closed_at
        ? new Date(shiftQuery.data.closed_at).getTime() < Date.now()
          ? shiftQuery.data.closed_at
          : new Date().toISOString()
        : new Date().toISOString();

      const paymentsFilters: any[] = [
        { column: "created_at", op: "gte", value: effectiveStartIso },
      ];

      // Solo aplicar límite superior de fecha si el turno ya está cerrado.
      // Si el turno está abierto, no filtramos por fecha de cierre para evitar
      // excluir pagos de reemplazo creados por el trigger del servidor,
      // cuyo created_at puede ser ligeramente posterior al timestamp del cliente.
      if (shiftQuery.data?.closed_at) {
        paymentsFilters.push({ column: "created_at", op: "lte", value: effectiveEndIso });
      }

      const allPaymentsInRangeRaw = await dbSelect<any>("payments", {
        select: "id, created_at, amount, notes, order_id, payment_method_id, created_by, status, banco_id, numero_transferencia",
        filters: paymentsFilters,
        orderBy: { column: "created_at", ascending: false }
      });

      if (!allPaymentsInRangeRaw || allPaymentsInRangeRaw.length === 0) {
        return { rows: [], total: 0, methodSummary: [], collectedTotal: 0 };
      }

      let openingHistory =
        registerSnapshotQuery.data?.openingHistory ?? shiftQuery.data?.openingHistory ?? [];
      if (openingHistory.length === 0 && shiftQuery.data?.id) {
        const { data: openingHistoryData, error: openingHistoryError } = await supabase.rpc(
          "list_cash_register_openings" as any,
          { p_shift_id: shiftQuery.data.id },
        );
        if (openingHistoryError) throw openingHistoryError;
        openingHistory = mapCashRegisterOpeningRows(openingHistoryData as any[]);
      }

      const cashierOpening =
        filterCashierId !== "ALL"
          ? resolveCashierOpening(openingHistory, filterCashierId)
          : null;

      // Lista de "Pagos del turno": incluir anulados/reversados.
      // No usar get_register_opening_collected_payments aquí: esa RPC es para el
      // cuadre/resumen y excluye voided/reversed (por eso solo aparecían con "Todos").
      let paymentsScopedToRegister = allPaymentsInRangeRaw;
      if (filterCashierId !== "ALL") {
        paymentsScopedToRegister = allPaymentsInRangeRaw.filter((payment) =>
          belongsToCashierRegisterActivity({
            actorId: payment.created_by,
            activityAt: payment.created_at,
            cashierId: filterCashierId,
            opening: cashierOpening,
            openingHistory,
          }),
        );
      }

      if (paymentsScopedToRegister.length === 0) {
        return { rows: [], total: 0, methodSummary: [], collectedTotal: 0 };
      }

      // Fetch ONLY the orders corresponding to the scoped payments
      const paymentOrderIds = Array.from(new Set(paymentsScopedToRegister.map((p) => p.order_id).filter(Boolean)));
      if (paymentOrderIds.length === 0) {
        return { rows: [], total: 0, methodSummary: [], collectedTotal: 0 };
      }

      const ordersInRange = await dbSelect<any>("orders", {
        select: "id, order_number, order_code, order_type, table_id, split_id, branch_id, status, is_special, special_total_manual, created_by, creado_por_usuario_express_nombre, table_name_snapshot, notes",
        filters: [
          { column: "id", op: "in", value: paymentOrderIds },
          { column: "branch_id", op: "eq", value: activeBranchId }
        ]
      });

      // Filter by scope on the retrieved orders
      const validOrdersMap = new Map<string, any>();
      for (const order of (ordersInRange ?? [])) {
        let matchesScope = true;
        if (scope === "SPECIAL") {
          matchesScope = Boolean(order.is_special);
        } else if (scope === "TABLE") {
          matchesScope = !order.is_special && order.order_type === "DINE_IN";
        } else if (scope === "TAKEOUT") {
          matchesScope = !order.is_special && order.order_type === "TAKEOUT";
        }
        if (matchesScope) {
          validOrdersMap.set(order.id, order);
        }
      }

      // Filter the payments to keep only those belonging to valid orders
      const allPaymentsInRange = paymentsScopedToRegister.filter((p) => validOrdersMap.has(p.order_id));
      if (allPaymentsInRange.length === 0) {
        return { rows: [], total: 0, methodSummary: [], collectedTotal: 0 };
      }

      const orderIdSet = new Set<string>(allPaymentsInRange.map((p) => p.order_id));
      const orderIds = Array.from(orderIdSet);
      const methodIdSet = new Set<string>(allPaymentsInRange.map((p) => p.payment_method_id));
      const methodIds = Array.from(methodIdSet);
      const createdByIdSet = new Set<string>(allPaymentsInRange.map((p) => p.created_by));
      const createdByIds = Array.from(createdByIdSet);
      const bancoIdSet = new Set<string>(
        allPaymentsInRange.map((p) => p.banco_id).filter((id): id is string => Boolean(id)),
      );
      const bancoIds = Array.from(bancoIdSet);
      
      const selectedPaymentItems = await dbSelect<any>("payment_items", {
        select: "id, payment_id, order_item_id, quantity_paid, unit_price, total_amount",
        filters: [{ column: "payment_id", op: "in", value: allPaymentsInRange.map((payment) => payment.id) }]
      });

      const itemIdsFromNotes = allPaymentsInRange
        .map((payment) => parsePaymentNotes(payment.notes).itemId)
        .filter((itemId): itemId is string => Boolean(itemId));
      const itemIdsSet = new Set<string>([
        ...itemIdsFromNotes,
        ...(selectedPaymentItems ?? []).map((item) => item.order_item_id),
      ]);
      const itemIds = Array.from(itemIdsSet);

      const [methods, profiles, allOrderPayments, allOrderItems, bancos, comprobanteUrlsByPago] = await Promise.all([
        dbSelect<any>("payment_methods", { select: "id, name", filters: [{ column: "id", op: "in", value: methodIds }] }),
        dbSelect<any>("profiles", { select: "id, first_name, full_name, username, alias", filters: [{ column: "id", op: "in", value: createdByIds }] }),
        dbSelect<any>("payments", { select: "order_id, amount, notes, status", filters: [{ column: "order_id", op: "in", value: orderIds }] }),
        dbSelect<any>("order_items", { select: "id, order_id, total, status, description_snapshot, quantity, unit_price, tray_item_type", filters: [{ column: "order_id", op: "in", value: orderIds }] }),
        bancoIds.length > 0
          ? dbSelect<any>("bancos", { select: "id, nombre", filters: [{ column: "id", op: "in", value: bancoIds }] })
          : Promise.resolve([]),
        obtenerUrlsComprobantesPorPagos(allPaymentsInRange.map((payment) => payment.id)),
      ]);

      const orders = ordersInRange.filter((o) => validOrdersMap.has(o.id));


      const tableIdSet = new Set<string>(orders.map((o) => o.table_id).filter(Boolean));
      const tableIds = Array.from(tableIdSet);
      const splitIdSet = new Set<string>(orders.map((o) => o.split_id).filter(Boolean));
      const splitIds = Array.from(splitIdSet);

      const [tables, splits] = await Promise.all([
        tableIds.length > 0
          ? dbSelect<any>("restaurant_tables", { select: "id, name, visual_order", filters: [{ column: "id", op: "in", value: tableIds }] })
          : Promise.resolve([]),
        splitIds.length > 0
          ? dbSelect<any>("table_splits", { select: "id, split_code", filters: [{ column: "id", op: "in", value: splitIds }] })
          : Promise.resolve([]),
      ]);

      const ordersMap = Object.fromEntries(orders.map((o) => [o.id, o]));
      const methodsMap = Object.fromEntries(methods.map((m) => [m.id, m.name]));
      const profilesMap = Object.fromEntries(profiles.map((p) => [p.id, getUserDisplayName(p)]));
      const bancosMap = Object.fromEntries((bancos ?? []).map((b: any) => [b.id, b.nombre]));
      const orderCreatorIds = Array.from(new Set((orders ?? []).map((order: any) => order.created_by).filter(Boolean))) as string[];
      const orderCreatorProfiles = orderCreatorIds.length > 0
        ? await dbSelect<any>("profiles", {
            select: "id, first_name, full_name, username, alias, email",
            filters: [{ column: "id", op: "in", value: orderCreatorIds }],
          })
        : [];
      const orderCreatorNameMap = buildUserDisplayMap(orderCreatorProfiles);
      const tablesMap = Object.fromEntries((tables ?? []).map((t: any) => [t.id, { name: t.name, visual_order: t.visual_order }]));
      const splitsMap = Object.fromEntries((splits ?? []).map((s: any) => [s.id, s.split_code]));
      const itemsMap = Object.fromEntries(allOrderItems.map((i) => [i.id, i]));
      const orderHasDispatchedMap: Record<string, boolean> = {};

      for (const item of allOrderItems) {
        if (item.status === "KITCHEN_DISPATCHED") {
          orderHasDispatchedMap[item.order_id] = true;
        }
      }

      const allOrderItemIds = allOrderItems.map((item) => item.id).filter(Boolean);
      if (allOrderItemIds.length > 0) {
        const dispatchEvents = await dbSelect<any>("order_item_dispatch_events", {
          select: "order_item_id",
          filters: [
            { column: "order_item_id", op: "in", value: allOrderItemIds },
          ],
        });

        for (const event of dispatchEvents ?? []) {
          const item = itemsMap[event.order_item_id];
          if (item?.order_id) {
            orderHasDispatchedMap[item.order_id] = true;
          }
        }
      }

      const cashMovementRows = await dbSelect<any>("cash_movements", {
        select: "payment_id, denomination_id, movement_type, qty_delta",
        filters: [{ column: "payment_id", op: "in", value: allPaymentsInRange.map((payment) => payment.id) }],
      });
      const voidRequestRows = await dbSelect<any>("payment_void_requests", {
        select: "payment_id, cash_refund_detail, cash_change_return_detail, status",
        filters: [
          { column: "payment_id", op: "in", value: allPaymentsInRange.map((payment) => payment.id) },
          { column: "status", op: "eq", value: "executed" },
        ],
      });
      const denominationIds = Array.from(new Set([
        ...(cashMovementRows ?? []).map((row: any) => row.denomination_id).filter(Boolean),
        ...(voidRequestRows ?? []).flatMap((row: any) =>
          Array.isArray(row.cash_refund_detail)
            ? row.cash_refund_detail.map((entry: any) => entry?.denomination_id).filter(Boolean)
            : [],
        ),
      ]));
      const movementDenoms = denominationIds.length > 0
        ? await dbSelect<any>("denominations", {
            select: "id, label, value, image_url",
            filters: [{ column: "id", op: "in", value: denominationIds }],
          })
        : [];
      const movementDenomMap = Object.fromEntries([
        ...((shiftQuery.data?.denoms ?? []).map((denom: any) => [
          denom.denomination_id,
          { id: denom.denomination_id, label: denom.label, value: denom.value, image_url: denom.image_url },
        ])),
        ...((movementDenoms ?? []).map((denom: any) => [denom.id, denom])),
      ]);
      const buildDetailLine = (denominationId: string, qty: number): CashMovementDetailLine | null => {
        const denom = movementDenomMap[denominationId];
        const normalizedQty = Math.max(0, Math.floor(Number(qty ?? 0)));
        const value = Number(denom?.value ?? 0);
        if (!denominationId || normalizedQty <= 0 || value <= 0) return null;
        return {
          denomination_id: denominationId,
          label: denom?.label ?? `$${value.toFixed(2)}`,
          value,
          qty: normalizedQty,
          total: roundMoney(normalizedQty * value),
          image_url: denom?.image_url ?? null,
        };
      };
      const compactDetailLines = (lines: Array<CashMovementDetailLine | null>): CashMovementDetailLine[] => {
        const map = new Map<string, CashMovementDetailLine>();
        for (const line of lines) {
          if (!line) continue;
          const current = map.get(line.denomination_id);
          if (!current) {
            map.set(line.denomination_id, line);
            continue;
          }
          current.qty += line.qty;
          current.total = roundMoney(current.qty * current.value);
        }
        return Array.from(map.values()).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label, "es"));
      };
      /** Quita del vuelto las denominaciones de una anulación (también se guardan como CHANGE_OUT). */
      const subtractDetailLines = (
        base: CashMovementDetailLine[],
        subtract: CashMovementDetailLine[],
      ): CashMovementDetailLine[] => {
        if (base.length === 0) return [];
        if (subtract.length === 0) return base;
        const qtyById = new Map(base.map((line) => [line.denomination_id, line.qty]));
        for (const line of subtract) {
          const remaining = Math.max(0, (qtyById.get(line.denomination_id) ?? 0) - line.qty);
          if (remaining > 0) qtyById.set(line.denomination_id, remaining);
          else qtyById.delete(line.denomination_id);
        }
        return compactDetailLines(
          Array.from(qtyById.entries()).map(([denominationId, qty]) => buildDetailLine(denominationId, qty)),
        );
      };
      const cashChangeDetailByPayment: Record<string, CashMovementDetailLine[]> = {};
      const cashReceivedDetailByPayment: Record<string, CashMovementDetailLine[]> = {};
      for (const row of cashMovementRows ?? []) {
        if (!row.payment_id) continue;
        const line = buildDetailLine(row.denomination_id, row.qty_delta);
        if (!line) continue;
        if (row.movement_type === "CHANGE_OUT") {
          cashChangeDetailByPayment[row.payment_id] = compactDetailLines([...(cashChangeDetailByPayment[row.payment_id] ?? []), line]);
        }
        if (row.movement_type === "PAYMENT_IN") {
          cashReceivedDetailByPayment[row.payment_id] = compactDetailLines([...(cashReceivedDetailByPayment[row.payment_id] ?? []), line]);
        }
      }
      const transferChangeDetailByPayment: Record<string, CashMovementDetailLine[]> = {};
      for (const payment of allPaymentsInRange) {
        if (!isTransferPaymentMethodName(methodsMap[payment.payment_method_id] ?? "")) continue;
        transferChangeDetailByPayment[payment.id] = (cashChangeDetailByPayment[payment.id] ?? []).map((line) => ({ ...line }));
      }
      const cashRefundDetailByPayment: Record<string, CashMovementDetailLine[]> = {};
      for (const row of voidRequestRows ?? []) {
        if (row.payment_id && transferChangeDetailByPayment[row.payment_id] && Array.isArray(row.cash_change_return_detail)) {
          cashReceivedDetailByPayment[row.payment_id] = subtractDetailLines(
            cashReceivedDetailByPayment[row.payment_id] ?? [],
            compactDetailLines(
              row.cash_change_return_detail.map((entry: any) => buildDetailLine(String(entry?.denomination_id ?? ""), Number(entry?.qty ?? 0))),
            ),
          );
        }
        if (!row.payment_id || !Array.isArray(row.cash_refund_detail)) continue;
        cashRefundDetailByPayment[row.payment_id] = compactDetailLines(
          row.cash_refund_detail.map((entry: any) => buildDetailLine(String(entry?.denomination_id ?? ""), Number(entry?.qty ?? 0))),
        );
      }
      for (const payment of allPaymentsInRange) {
        const meta = parsePaymentNotes(payment.notes);
        // Preferir notas del cobro: tras anulación exacta hay PAYMENT_IN del vuelto
        // que no debe mezclarse con lo que el cliente entregó originalmente.
        if (meta.cashReceivedDenoms.length > 0) {
          cashReceivedDetailByPayment[payment.id] = compactDetailLines(
            meta.cashReceivedDenoms.map((entry) => buildDetailLine(entry.denomination_id, entry.qty)),
          );
        } else if ((cashReceivedDetailByPayment[payment.id] ?? []).length === 0) {
          // sin notas ni movimientos
        }

        const refundLines = cashRefundDetailByPayment[payment.id] ?? [];
        const hasRefund = refundLines.length > 0;
        // La anulación también inserta CHANGE_OUT: no mezclarlo con el vuelto del cobro.
        if (hasRefund && meta.cashChangeDenoms.length > 0) {
          cashChangeDetailByPayment[payment.id] = compactDetailLines(
            meta.cashChangeDenoms.map((entry) => buildDetailLine(entry.denomination_id, entry.qty)),
          );
        } else if (hasRefund && (cashChangeDetailByPayment[payment.id] ?? []).length > 0) {
          cashChangeDetailByPayment[payment.id] = subtractDetailLines(
            cashChangeDetailByPayment[payment.id] ?? [],
            refundLines,
          );
        } else if ((cashChangeDetailByPayment[payment.id] ?? []).length === 0 && meta.cashChangeDenoms.length > 0) {
          cashChangeDetailByPayment[payment.id] = compactDetailLines(
            meta.cashChangeDenoms.map((entry) => buildDetailLine(entry.denomination_id, entry.qty)),
          );
        }
      }

      const resolveTableName = (tableId: string | null, snapshotName?: string | null): string | null => {
        if (tableId && (tablesMap as any)[tableId]) {
          const t = (tablesMap as any)[tableId];
          const baseName = (t.name || "Mesa").trim();
          const hasNumber = /\d/.test(baseName);
          return hasNumber ? baseName : `${baseName} ${Number(t.visual_order ?? 0) + 1}`;
        }
        return snapshotName || "Mesa";
      };
      const orderPaidMap: Record<string, number> = {};
      const orderRealTotalMap: Record<string, number> = {};
      const orderHasVoidedPaymentsMap: Record<string, boolean> = {};
      
      for (const payment of allOrderPayments) {
        const meta = parsePaymentNotes(payment.notes);
        if (meta.voided || meta.reversed || payment.status === "voided" || payment.status === "reversed") {
          orderHasVoidedPaymentsMap[payment.order_id] = true;
        }
        if (meta.reversed || meta.voided || payment.status === "voided" || payment.status === "reversed" || meta.transferProofPending) continue;
        orderPaidMap[payment.order_id] = roundMoney((orderPaidMap[payment.order_id] || 0) + Number(payment.amount));
      }
      for (const item of allOrderItems) {
        if (item.status === "CANCELLED" || item.status === "DRAFT") continue;
        orderRealTotalMap[item.order_id] = roundMoney((orderRealTotalMap[item.order_id] || 0) + Number(item.total));
      }

      const paymentItemsByPayment: Record<string, PaymentItemRow[]> = {};
      for (const paymentItem of selectedPaymentItems ?? []) {
        if (!paymentItemsByPayment[paymentItem.payment_id]) {
          paymentItemsByPayment[paymentItem.payment_id] = [];
        }
        paymentItemsByPayment[paymentItem.payment_id].push({
          id: paymentItem.id,
          payment_id: paymentItem.payment_id,
          order_item_id: paymentItem.order_item_id,
          quantity_paid: Number(paymentItem.quantity_paid),
          unit_price: Number(paymentItem.unit_price),
          total_amount: Number(paymentItem.total_amount),
        });
      }

      const rows: CompletedPayment[] = [];
      const openings = [...(shiftQuery.data?.openingHistory ?? [])]
        .sort((a, b) => new Date(b.opened_at).getTime() - new Date(a.opened_at).getTime());

      const resolvePaymentOpeningStatus = (createdAt: string): "abierta" | "cerrada" | "anulada" | null => {
        const createdAtMs = new Date(createdAt).getTime();
        const matchedOpening = openings.find((opening) => {
          const openedAtMs = new Date(opening.opened_at).getTime();
          const closedAtMs = opening.closed_at ? new Date(opening.closed_at).getTime() : Number.POSITIVE_INFINITY;
          return openedAtMs <= createdAtMs && createdAtMs <= closedAtMs;
        });
        return matchedOpening?.status ?? null;
      };

      // Mapa rápido de id→payment para resolver reemplazos
      const paymentMapById: Record<string, any> = {};
      for (const p of allPaymentsInRange) {
        paymentMapById[p.id] = p;
      }

      for (const payment of allPaymentsInRange) {
        const order = ordersMap[payment.order_id];
        if (!order) continue;

        const meta = parsePaymentNotes(payment.notes);

        // Si este pago es un reemplazo (REPLACEMENT_FOR_VOID:...), usamos la info
        // del pedido ORIGINAL para mostrarlo con el mismo código/mesa que el pago anulado.
        const replacedPaymentId = String(payment.notes ?? "").match(/^REPLACEMENT_FOR_VOID:([a-f0-9-]+)/i)?.[1] ?? null;
        const originalPayment = replacedPaymentId ? paymentMapById[replacedPaymentId] : null;
        const originalOrder = originalPayment ? ordersMap[originalPayment.order_id] : null;
        // displayOrder: para código/mesa usamos el pedido original; para totales usamos el sucesor
        const displayOrder = originalOrder ?? order;

        const orderRealTotal = orderRealTotalMap[payment.order_id] ?? 0;
        const orderTotal = order.is_special && order.special_total_manual != null
          ? Number(order.special_total_manual)
          : orderRealTotal;
        const paidAmount = orderPaidMap[payment.order_id] ?? 0;
        const pendingAmount = Math.max(0, orderTotal - paidAmount);
        const successorOrderId =
          String(order.notes ?? "").match(/VOID_SUCCESSOR_ORDER:([a-f0-9-]{36})/i)?.[1] ?? null;

        let status: CompletedPaymentStatus = "APPLIED";
        if (meta.reversed || payment.status === "reversed") {
          status = "REVERSED";
        } else if (meta.voided || payment.status === "voided") {
          status = "VOIDED";
        }

        const itemRows = paymentItemsByPayment[payment.id] ?? [];

        if (itemRows.length > 0) {
          for (const paymentItem of itemRows) {
            const item = itemsMap[paymentItem.order_item_id];
            const paymentOpeningStatus = resolvePaymentOpeningStatus(payment.created_at);
            rows.push({
              id: payment.id,
              payment_group_id: parsePaymentNotes(payment.notes).paymentGroupId ?? payment.id,
              created_at: payment.created_at,
              cashier_id: payment.created_by ?? null,
              cashier_name: profilesMap[payment.created_by] ?? "Usuario",
              amount: Number(payment.amount),
              method_name: methodsMap[payment.payment_method_id] ?? "Metodo",
              order_id: displayOrder.id,
              order_number: displayOrder.order_number,
              order_code: cleanOrderCode((displayOrder as any).order_code) ?? null,
              order_type: displayOrder.order_type,
              is_special: Boolean(displayOrder.is_special),
              created_by: (displayOrder as any).created_by ?? null,
              created_by_name: resolveCreatorDisplayName(displayOrder as any, orderCreatorNameMap),
              table_name:
                displayOrder.order_type === "DINE_IN"
                  ? resolveTableName(displayOrder.table_id, (displayOrder as any).table_name_snapshot)
                  : null,
              split_code: displayOrder.split_id ? splitsMap[displayOrder.split_id] ?? null : null,
              order_total: orderTotal,
              order_paid_amount: paidAmount,
              order_pending_amount: pendingAmount,
              order_status: displayOrder.status,
              status,
              notes: payment.notes,
              tendered_amount: meta.tenderedAmount,
              payment_item_id: paymentItem.id,
              item_id: paymentItem.order_item_id,
              item_description: item?.description_snapshot ?? null,
              item_quantity: item?.quantity ?? null,
              item_paid_quantity: paymentItem.quantity_paid,
              tray_item_type: item?.tray_item_type ?? null,
              item_amount: paymentItem.total_amount,
              reversal_requested: meta.reversalRequested,
              order_has_dispatched_items: Boolean(orderHasDispatchedMap[order.id]),
              order_has_voided_payments: Boolean(orderHasVoidedPaymentsMap[order.id]),
              successor_order_id: successorOrderId,
              payment_opening_status: paymentOpeningStatus,
              cash_received_detail: cashReceivedDetailByPayment[payment.id] ?? [],
              cash_change_detail: cashChangeDetailByPayment[payment.id] ?? [],
              transfer_change_detail: transferChangeDetailByPayment[payment.id] ?? [],
              cash_refund_detail: cashRefundDetailByPayment[payment.id] ?? [],
              banco_id: payment.banco_id ?? null,
              banco_nombre: payment.banco_id ? (bancosMap[payment.banco_id] ?? null) : null,
              numero_transferencia: payment.numero_transferencia ?? null,
              comprobante_urls: comprobanteUrlsByPago[payment.id] ?? [],
            });
          }
        } else {
          const legacyItem = meta.itemId ? itemsMap[meta.itemId] : undefined;
          const paymentOpeningStatus = resolvePaymentOpeningStatus(payment.created_at);
          rows.push({
            id: payment.id,
            payment_group_id: parsePaymentNotes(payment.notes).paymentGroupId ?? payment.id,
            created_at: payment.created_at,
            cashier_id: payment.created_by ?? null,
            cashier_name: profilesMap[payment.created_by] ?? "Usuario",
            amount: Number(payment.amount),
            method_name: methodsMap[payment.payment_method_id] ?? "Metodo",
            order_id: displayOrder.id,
            order_number: displayOrder.order_number,
            order_code: cleanOrderCode((displayOrder as any).order_code) ?? null,
            order_type: displayOrder.order_type,
            is_special: Boolean(displayOrder.is_special),
            created_by: (displayOrder as any).created_by ?? null,
            created_by_name: resolveCreatorDisplayName(displayOrder as any, orderCreatorNameMap),
            table_name:
              displayOrder.order_type === "DINE_IN"
                ? resolveTableName(displayOrder.table_id, (displayOrder as any).table_name_snapshot)
                : null,
            split_code: displayOrder.split_id ? splitsMap[displayOrder.split_id] ?? null : null,
            order_total: orderTotal,
            order_paid_amount: paidAmount,
            order_pending_amount: pendingAmount,
            order_status: displayOrder.status,
            status,
            notes: payment.notes,
            tendered_amount: meta.tenderedAmount,
            payment_item_id: null,
            item_id: meta.itemId,
            item_description: isSpecialOrderNote(payment.notes) ? "Cobro especial" : legacyItem?.description_snapshot ?? null,
            item_quantity: isSpecialOrderNote(payment.notes) ? null : legacyItem?.quantity ?? null,
            item_paid_quantity: isSpecialOrderNote(payment.notes) ? null : legacyItem?.quantity ?? null,
            tray_item_type: isSpecialOrderNote(payment.notes) ? null : legacyItem?.tray_item_type ?? null,
            item_amount: Number(payment.amount),
            reversal_requested: meta.reversalRequested,
            order_has_dispatched_items: Boolean(orderHasDispatchedMap[payment.order_id]),
            order_has_voided_payments: orderHasVoidedPaymentsMap[payment.order_id] || false,
            successor_order_id: successorOrderId,
            payment_opening_status: paymentOpeningStatus,
            cash_received_detail: cashReceivedDetailByPayment[payment.id] ?? [],
            cash_change_detail: cashChangeDetailByPayment[payment.id] ?? [],
            transfer_change_detail: transferChangeDetailByPayment[payment.id] ?? [],
            cash_refund_detail: cashRefundDetailByPayment[payment.id] ?? [],
            banco_id: payment.banco_id ?? null,
            banco_nombre: payment.banco_id ? (bancosMap[payment.banco_id] ?? null) : null,
            numero_transferencia: payment.numero_transferencia ?? null,
            comprobante_urls: comprobanteUrlsByPago[payment.id] ?? [],
          });
        }
      }
      const methodSummary = buildMethodSummaryFromPayments(allPaymentsInRange, methodsMap);

      const collectedTotal = roundMoney(methodSummary.reduce((sum, row) => sum + row.amount, 0));

      return { rows, total: allPaymentsInRange.length, methodSummary, collectedTotal };
    },
    enabled: !!activeBranchId && !!shiftQuery.data?.id && loadCompletedPayments,
    // Historial: menos fresco que la cola cobrable; no invalidar por cada RT de payments.
    staleTime: 90_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    refetchInterval: adaptiveListPoll,
    // Actualización: invalidación post-cobro/anulación (no hub Realtime de payments).
    placeholderData: (prev: any) => prev,
  });

  const cashRegisterTemplatesQuery = useQuery({
    queryKey: ["cash-register-templates", activeBranchId],
    enabled: !!activeBranchId,
    staleTime: CATALOG_STALE_MS,
    gcTime: CATALOG_GC_MS,
    queryFn: async (): Promise<CashRegisterTemplate[]> => {
      if (!activeBranchId) return [];

      const data = await dbSelect<any>("cash_register_templates", {
        select: "id, name, is_active, cash_register_template_denoms(denomination_id, qty)",
        branchId: activeBranchId,
        filters: [
          { column: "is_active", op: "eq", value: true },
          { column: "is_auxiliary", op: "eq", value: false },
        ],
        orderBy: { column: "name", ascending: true }
      });

      return ((data ?? []) as any[]).map((row) => ({
        id: row.id,
        name: row.name,
        is_active: Boolean(row.is_active),
        counts: Array.isArray(row.cash_register_template_denoms)
          ? row.cash_register_template_denoms.map((item: any) => ({
              denomination_id: String(item.denomination_id),
              qty: Math.max(0, Math.trunc(Number(item.qty ?? 0))),
            }))
          : [],
      }));
    },
  });

  const openCashRegister = useMutation({
    mutationFn: async ({
      counts: denomCounts,
    }: {
      counts: { denomination_id: string; qty: number }[];
    }) => {
      if (!user) throw new Error("No user");
      if (!activeBranchId) throw new Error("No branch selected");
      const shift = shiftQuery.data;
      if (!shift) throw new Error("No hay turno abierto");

      await openCashRegisterRpc({
        shiftId: shift.id,
        cashierId: user.id,
        branchId: activeBranchId,
        counts: denomCounts,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["current-shift"] });
      qc.invalidateQueries({ queryKey: ["tables-with-status"] });
      qc.invalidateQueries({ queryKey: ["branch-table-settings"] });
      qc.invalidateQueries({ queryKey: ["branch-shift-gate"] });
      toast.success("Caja abierta");
    },
    onError: (err: any) => toast.error(err.message),
  });

  const payOrder = useMutation({
    mutationFn: async ({ orderId, itemSelections, paymentSplits, tenderedSplits, isSpecial = false, specialAmount, receivedTotal, totalAmount, cashReceivedDenoms, cashChangeDenoms, preparedTransferProofSession, clienteId, prediccionIdAUsar, transferencia }: PayOrderParams) => {
      if (!user) throw new Error("No user");
      const shift = shiftQuery.data;
      if (!shift) throw new Error("No hay turno abierto");
      if (itemSelections.length === 0) throw new Error("Selecciona al menos un item para cobrar");
      if (paymentSplits.length === 0) throw new Error("Selecciona al menos un metodo de pago");

      const itemIds = itemSelections.map((item) => item.itemId);
      const invalidSelection = itemSelections.find((item) => item.amount <= 0 || item.quantity <= 0 || !Number.isInteger(item.quantity));
      if (invalidSelection) throw new Error("Todos los items seleccionados deben tener cantidad valida");

      const methodIdSet = new Set([...paymentSplits.map((split) => split.methodId), ...tenderedSplits.map((split) => split.methodId)]);
      const methodIds = Array.from(methodIdSet);

      const appliedTotal = roundMoney(paymentSplits.reduce((sum, split) => sum + Number(split.amount), 0));
      if (Math.abs(appliedTotal - totalAmount) > 0.01) {
        throw new Error("La suma aplicada no coincide con el total del cobro");
      }

      const selectionsAmountSum = roundMoney(itemSelections.reduce((sum, item) => sum + Number(item.amount), 0));
      if (Math.abs(selectionsAmountSum - totalAmount) > 0.02) {
        throw new Error("La suma de montos por linea no coincide con el total del cobro");
      }

      const tenderedTotal = roundMoney(tenderedSplits.reduce((sum, split) => sum + Number(split.amount), 0));
      if (Math.abs(tenderedTotal - receivedTotal) > 0.01) {
        throw new Error("Inconsistencia detectada en el total recibido");
      }
      if (receivedTotal + 0.001 < totalAmount) {
        throw new Error("El total recibido es menor al total del cobro");
      }

      const [
        selectedMethods,
        orderData,
        appliedCancelledByItem,
        allDbItems,
        paidRowsData,
        activePaymentsByOrder,
        operationalMaps,
      ] = await Promise.all([
        dbSelect<any>("payment_methods", {
          select: "id, name",
          filters: [{ column: "id", op: "in", value: methodIds }],
          skipLocalCache: true,
        }),
        dbSelect<any>("orders", {
          select: "id, order_number, order_code, order_type, status, is_special, is_tray_order, special_total_manual, table_id, created_by",
          filters: [{ column: "id", op: "eq", value: orderId }],
          skipLocalCache: true,
        }).then((res) => res[0]),
        fetchAppliedCancelledQuantityByOrderItem(itemIds, { skipLocalCache: true }),
        dbSelect<any>("order_items", {
          select: "id, quantity, unit_price, total, status, paid_at",
          filters: [{ column: "order_id", op: "eq", value: orderId }],
          skipLocalCache: true,
        }),
        fetchActivePaymentItemsForOrderItems(itemIds, { skipLocalCache: true }),
        fetchActivePaymentsTotalByOrder([orderId], { skipLocalCache: true }),
        fetchOperationalMapsForOrders([orderId]),
      ]);

      if (selectedMethods.length !== methodIds.length) {
        throw new Error("Hay metodos de pago invalidos en la operacion");
      }

      const cashMethods = selectedMethods.filter((method) => isCashPaymentMethodName(method.name));
      const transferMethodIds = new Set(
        selectedMethods
          .filter((method) => isTransferPaymentMethodName(method.name))
          .map((method) => method.id),
      );
      if (cashMethods.length > 1) throw new Error("Solo puede existir un pago en efectivo por cobro");
      const cashMethodId = cashMethods[0]?.id ?? null;
      if (cashMethodId) {
        const tenderedCash = tenderedSplits
          .filter((split) => split.methodId === cashMethodId)
          .reduce((sum, split) => sum + Number(split.amount), 0);
        const appliedCash = paymentSplits
          .filter((split) => split.methodId === cashMethodId)
          .reduce((sum, split) => sum + Number(split.amount), 0);
        if (hasUnusedCashTender(tenderedCash, appliedCash)) throw new Error(UNUSED_CASH_PAYMENT_MESSAGE);
      }
      const effectiveCashReceivedDenoms = cashMethodId ? cashReceivedDenoms : [];
      /** Cambio puede existir con solo transferencia (sobrepago); antes se descartaba al no haber tramo efectivo. */
      const effectiveCashChangeDenoms = Array.isArray(cashChangeDenoms) ? cashChangeDenoms : [];

      const hasTransferPayment = paymentSplits.some(
        (split) => transferMethodIds.has(split.methodId) && Number(split.amount) > 0.005,
      );
      if (hasTransferPayment) {
        const bancoId = String(transferencia?.bancoId ?? "").trim();
        const numeroTransferencia = String(transferencia?.numeroTransferencia ?? "").trim();
        // Banco y número son opcionales; solo valida unicidad si ambos vienen.
        if (bancoId && numeroTransferencia) {
          const duplicada = await existeTransferenciaDuplicada(bancoId, numeroTransferencia);
          // Solo bloquear si la RPC confirma duplicado. Si falla la consulta (null),
          // el registro en servidor / índice único sigue protegiendo.
          if (duplicada === true) {
            throw new Error(MENSAJE_TRANSFERENCIA_DUPLICADA);
          }
        }
      }

      if (!orderData) throw new Error("Orden no encontrada");
      if (orderData.status === "DRAFT") {
        throw new Error("Una orden borrador no puede cobrarse en caja.");
      }

      if (isDispatchFirstOrder(orderData, activeWorkflowMode)) {
        const orderUndispatchedUnits = (allDbItems ?? [])
          .filter((item: any) => item.status !== "DRAFT")
          .reduce((sum: number, item: any) => {
            const quantities = computeOperationalQuantities({
              quantityOrdered: Number(item.quantity ?? 0),
              quantityReadyTotal: operationalMaps.readyMap[item.id] ?? 0,
              quantityDispatchedTotal: operationalMaps.dispatchedTotalMap[item.id] ?? 0,
              quantityCancelledPending: operationalMaps.cancelledPendingMap[item.id] ?? 0,
              quantityCancelledReady: operationalMaps.cancelledReadyMap[item.id] ?? 0,
              quantityCancelledDispatched: operationalMaps.cancelledDispatchedMap[item.id] ?? 0,
            });
            return sum + computeUndispatchedQuantity(quantities);
          }, 0);

        if (orderUndispatchedUnits > 0) {
          throw new Error("No se puede cobrar: aun hay items sin despachar.");
        }
      }

      const orderRealTotal = roundMoney(
        (allDbItems ?? [])
          .filter((item: any) => item.status !== "DRAFT")
          .reduce((sum: number, item: any) => sum + Number(item.total ?? 0), 0)
      );

      const orderIsSpecial = Boolean(orderData.is_special);
      if (Boolean(isSpecial) !== orderIsSpecial) {
        throw new Error("El tipo de cobro no coincide con la orden");
      }

      if (orderIsSpecial && (!Number.isFinite(Number(specialAmount)) || Number(specialAmount) <= 0)) {
        throw new Error("Selecciona lineas validas para cobrar la orden especial");
      }

      const dbItems = allDbItems.filter(item => itemIds.includes(item.id));
      const paidQtyMap = aggregatePaidQuantityByOrderItem(paidRowsData);
      const dbItemMap = Object.fromEntries(dbItems.map((item) => [item.id, item]));

      for (const itemSelection of itemSelections) {
        const dbItem = dbItemMap[itemSelection.itemId];
        if (!dbItem || dbItem.status === "DRAFT") {
          throw new Error("Un item borrador no puede cobrarse en caja.");
        }
        const quantities = computeOperationalQuantities({
          quantityOrdered: Number(dbItem.quantity ?? 0),
          quantityReadyTotal: operationalMaps.readyMap[itemSelection.itemId] ?? 0,
          quantityDispatchedTotal: operationalMaps.dispatchedTotalMap[itemSelection.itemId] ?? 0,
          quantityCancelledPending: operationalMaps.cancelledPendingMap[itemSelection.itemId] ?? appliedCancelledByItem[itemSelection.itemId] ?? 0,
          quantityCancelledReady: operationalMaps.cancelledReadyMap[itemSelection.itemId] ?? 0,
          quantityCancelledDispatched: operationalMaps.cancelledDispatchedMap[itemSelection.itemId] ?? 0,
        });
        const activeOrderedQty = Math.max(0, quantities.quantityOrdered - quantities.quantityCancelledTotal);
        const payableQty = orderIsSpecial
          ? activeOrderedQty
          : getPayableQuantityForOrderType(
              orderData.order_type as "DINE_IN" | "TAKEOUT" | "EXPRESS",
              quantities,
              activeWorkflowMode,
            );
        const alreadyPaidQty = resolvePaidQuantity({
          payableQuantity: payableQty,
          orderedQuantity: Number(dbItem.quantity ?? 0),
          paidQuantityFromPayments: paidQtyMap[itemSelection.itemId] ?? 0,
          paidAt: dbItem.paid_at,
          allowPaidAtFallback: false,
        });
        const pendingPayableQty = Math.max(0, payableQty - alreadyPaidQty);

        if (itemSelection.quantity > pendingPayableQty) {
          throw new Error(`En el item "${dbItem.id.slice(0, 5)}" quieres cobrar ${itemSelection.quantity} pero solo hay ${pendingPayableQty} pendiente.`);
        }

        if (orderData.order_type === "EXPRESS" && itemSelection.quantity < pendingPayableQty) {
          throw new Error("Las ordenes Express solo admiten cobro total de la orden");
        }

        if (orderData.order_type === "EXTRA" && itemSelection.quantity < pendingPayableQty) {
          throw new Error("Las ordenes Extra solo admiten cobro total de la orden");
        }

        if (Math.abs(Number(dbItem.unit_price) - itemSelection.unitPrice) > 0.01) {
          throw new Error("Inconsistencia detectada en el precio unitario del item");
        }
      }

      if (orderData.order_type === "EXTRA" && !orderIsSpecial) {
        for (const dbItem of allDbItems.filter((item) => item.status !== "DRAFT")) {
          const quantities = computeOperationalQuantities({
            quantityOrdered: Number(dbItem.quantity ?? 0),
            quantityReadyTotal: operationalMaps.readyMap[dbItem.id] ?? 0,
            quantityDispatchedTotal: operationalMaps.dispatchedTotalMap[dbItem.id] ?? 0,
            quantityCancelledPending: operationalMaps.cancelledPendingMap[dbItem.id] ?? appliedCancelledByItem[dbItem.id] ?? 0,
            quantityCancelledReady: operationalMaps.cancelledReadyMap[dbItem.id] ?? 0,
            quantityCancelledDispatched: operationalMaps.cancelledDispatchedMap[dbItem.id] ?? 0,
          });
          const activeOrderedQty = Math.max(0, quantities.quantityOrdered - quantities.quantityCancelledTotal);
          const payableQty = getPayableQuantityForOrderType(
            "EXTRA",
            quantities,
            activeWorkflowMode,
          );
          const alreadyPaidQty = resolvePaidQuantity({
            payableQuantity: payableQty,
            orderedQuantity: Number(dbItem.quantity ?? 0),
            paidQuantityFromPayments: paidQtyMap[dbItem.id] ?? 0,
            paidAt: dbItem.paid_at,
            allowPaidAtFallback: false,
          });
          const pendingPayableQty = Math.max(0, payableQty - alreadyPaidQty);
          if (pendingPayableQty <= 0) continue;

          const selection = itemSelections.find((item) => item.itemId === dbItem.id);
          if (!selection || selection.quantity !== pendingPayableQty) {
            throw new Error("Las ordenes Extra solo admiten cobro total de la orden");
          }
        }
      }



      if (orderIsSpecial) {
        const configuredSpecialTotal = orderData.special_total_manual;
        const effectiveSpecialTotal = configuredSpecialTotal != null ? Number(configuredSpecialTotal) : orderRealTotal;
        const specialPendingAmount = roundMoney(Math.max(0, effectiveSpecialTotal - Number(activePaymentsByOrder[orderId] ?? 0)));
        if (roundMoney(Number(specialAmount ?? totalAmount)) > specialPendingAmount + 0.01) {
          throw new Error("No puedes cobrar mas de lo pendiente en la orden especial");
        }
      }

      const now = new Date().toISOString();
      const shouldMarkSpecialAsPaid =
        orderIsSpecial
        && roundMoney(Number(activePaymentsByOrder[orderId] ?? 0) + appliedTotal) >= roundMoney(Number(orderData.special_total_manual ?? orderRealTotal));
      const paymentGroupId = preparedTransferProofSession?.paymentGroupId ?? generateUUID();
      const tenderedByMethod = Object.fromEntries(tenderedSplits.map((split) => [split.methodId, roundMoney(split.amount)]));
      let anchorPaymentId: string | null = null;
      let cashPaymentId: string | null = null;
      let transferPaymentId: string | null = null;

      const insertCashMovementCompat = async (payload: {
        shift_id: string;
        movement_type: "OPENING" | "PAYMENT_IN" | "CHANGE_OUT";
        qty_delta: number;
        payment_id?: string | null;
        denomination_id?: string | null;
        created_at?: string | null;
      }) => {
        const { error: rpcError } = await supabase.rpc("registrar_movimiento_caja_operativo" as any, {
          p_shift_id: payload.shift_id,
          p_movement_type: payload.movement_type,
          p_qty_delta: payload.qty_delta,
          p_payment_id: payload.payment_id ?? null,
          p_denomination_id: payload.denomination_id ?? null,
          p_created_at: payload.created_at ?? null,
        });

        if (!rpcError) return;
        if (!isMissingRpcSignature(rpcError as any, "registrar_movimiento_caja_operativo")) throw rpcError;

        await dbInsert(
          "cash_movements",
          {
            id: generateUUID(),
            shift_id: payload.shift_id,
            movement_type: payload.movement_type,
            qty_delta: payload.qty_delta,
            payment_id: payload.payment_id ?? null,
            denomination_id: payload.denomination_id ?? null,
            created_at: payload.created_at ?? new Date().toISOString(),
          },
          { hotPath: true },
        );
      };

      if (preparedTransferProofSession) {
        const payments = await dbSelect<any>("payments", {
          select: "id, order_id, payment_method_id, amount, notes",
          filters: [{ column: "id", op: "in", value: preparedTransferProofSession.paymentIds }],
          skipLocalCache: true,
        });

        // En cobro mixto los montos van por método, pero las líneas de ítem
        // solo deben asociarse una vez al pago ancla (ITEMS_ANCHOR).
        let paymentItemsAttached = false;
        const attachPaymentItems = async (paymentId: string) => {
          if (paymentItemsAttached) return;
          await dbInsertMany(
            "payment_items",
            itemSelections.map((itemSelection) => ({
              id: generateUUID(),
              payment_id: paymentId,
              order_item_id: itemSelection.itemId,
              quantity_paid: itemSelection.quantity,
              unit_price: itemSelection.unitPrice,
              total_amount: itemSelection.amount,
            })),
            { hotPath: true },
          );
          paymentItemsAttached = true;
        };
        
        for (const payment of payments) {
          const meta = parsePaymentNotes(payment.notes);
          if (meta.itemsAnchor) anchorPaymentId = payment.id;
          if (transferMethodIds.has(payment.payment_method_id)) {
            transferPaymentId = payment.id;
          }
          
          const updatedNotes = setTransferProofPendingMarker(payment.notes, false);
          await dbUpdate("payments", payment.id, { notes: updatedNotes });
        }

        if (anchorPaymentId) {
          await attachPaymentItems(anchorPaymentId);
        } else if (payments[0]?.id) {
          anchorPaymentId = payments[0].id;
          await attachPaymentItems(anchorPaymentId);
        }

        for (const split of paymentSplits) {
          if (transferMethodIds.has(split.methodId)) continue;
          
          const paymentId = generateUUID();
          const isCash = isCashPaymentMethodName(selectedMethods.find(m => m.id === split.methodId)?.name);
          if (isCash) cashPaymentId = paymentId;
          const transferenciaCampos = resolveTransferenciaCampos(split.methodId, transferMethodIds, transferencia);

          await dbInsert(
            "payments",
            {
              id: paymentId,
              order_id: orderId,
              payment_method_id: split.methodId,
              amount: split.amount,
              change_amount: Math.max(0, Number(tenderedByMethod[split.methodId] ?? split.amount) - Number(split.amount)),
              notes: buildPaymentNote({
                paymentGroupId,
                index: anchorPaymentId ? 1 : 0,
                tenderedAmount: tenderedByMethod[split.methodId] ?? split.amount,
                appliedAmount: Number(split.amount),
                isSpecial: orderIsSpecial,
                cashReceivedDenoms: isCash ? effectiveCashReceivedDenoms : [],
                cashChangeDenoms: effectiveCashChangeDenoms,
              }),
              banco_id: transferenciaCampos.banco_id,
              numero_transferencia: transferenciaCampos.numero_transferencia,
              created_by: user.id,
              created_at: now,
            },
            { hotPath: true },
          );

          if (!anchorPaymentId) {
            anchorPaymentId = paymentId;
            await attachPaymentItems(paymentId);
          }
        }
      } else {
        const paymentRows: RegisterPaymentRpcRow[] = [];
        const paymentItemRows: RegisterPaymentItemRpcRow[] = [];

        for (const [index, split] of paymentSplits.entries()) {
          const paymentId = generateUUID();
          const isCash = isCashPaymentMethodName(selectedMethods.find((m) => m.id === split.methodId)?.name);
          if (isCash) cashPaymentId = paymentId;
          if (transferMethodIds.has(split.methodId)) transferPaymentId = paymentId;
          if (index === 0) anchorPaymentId = paymentId;
          const transferenciaCampos = resolveTransferenciaCampos(split.methodId, transferMethodIds, transferencia);

          paymentRows.push({
            id: paymentId,
            order_id: orderId,
            payment_method_id: split.methodId,
            amount: split.amount,
            change_amount: Math.max(0, Number(tenderedByMethod[split.methodId] ?? split.amount) - Number(split.amount)),
            notes: buildPaymentNote({
              paymentGroupId,
              index,
              tenderedAmount: tenderedByMethod[split.methodId] ?? split.amount,
              appliedAmount: Number(split.amount),
              isSpecial: orderIsSpecial,
              cashReceivedDenoms: isCash ? effectiveCashReceivedDenoms : [],
              cashChangeDenoms: effectiveCashChangeDenoms,
            }),
            banco_id: transferenciaCampos.banco_id,
            numero_transferencia: transferenciaCampos.numero_transferencia,
            created_by: user.id,
            created_at: now,
            validacion_transferencia: transferMethodIds.has(split.methodId)
              ? buildValidacionTransferencia(transferencia)
              : undefined,
          });

          // Solo el pago ancla lleva payment_items; el resto solo aporta monto por método.
          if (index === 0) {
            for (const itemSelection of itemSelections) {
              paymentItemRows.push({
                id: generateUUID(),
                payment_id: paymentId,
                order_item_id: itemSelection.itemId,
                quantity_paid: itemSelection.quantity,
                unit_price: itemSelection.unitPrice,
                total_amount: itemSelection.amount,
              });
            }
          }
        }

        await registerPaymentWithItemsCompat(paymentRows, paymentItemRows);
      }

      const paymentIdForChangeOut = cashPaymentId ?? transferPaymentId ?? anchorPaymentId;
      const cashMovementRows: CashMovementBatchRpcRow[] = [];

      if (cashPaymentId && effectiveCashReceivedDenoms.length > 0) {
        for (const denom of effectiveCashReceivedDenoms) {
          cashMovementRows.push({
            movement_type: "PAYMENT_IN",
            qty_delta: denom.qty,
            payment_id: cashPaymentId,
            denomination_id: denom.denomination_id,
            created_at: now,
          });
        }
      }

      if (paymentIdForChangeOut && effectiveCashChangeDenoms.length > 0) {
        for (const denom of effectiveCashChangeDenoms) {
          cashMovementRows.push({
            movement_type: "CHANGE_OUT",
            qty_delta: denom.qty,
            payment_id: paymentIdForChangeOut,
            denomination_id: denom.denomination_id,
            created_at: now,
          });
        }
      }

      await Promise.all([
        registerCashMovementsBatchCompat(shift.id, cashMovementRows, async (movement) => {
          await insertCashMovementCompat({
            shift_id: shift.id,
            movement_type: movement.movement_type,
            qty_delta: movement.qty_delta,
            payment_id: movement.payment_id,
            denomination_id: movement.denomination_id,
            created_at: movement.created_at,
          });
        }),
        shouldMarkSpecialAsPaid
          ? dbUpdate("orders", orderId, { status: "PAID", paid_at: now })
          : Promise.resolve(),
        clienteId
          ? dbUpdate("orders", orderId, { cliente_id: clienteId })
          : Promise.resolve(),
        prediccionIdAUsar
          ? dbUpdate("predicciones_clientes", prediccionIdAUsar, { cupon_usado_el: now })
          : Promise.resolve(),
      ]);

      if (transferencia?.fotoArchivo && transferPaymentId && activeBranchId) {
        // No bloquear "Cobrando": encola localmente y sube en segundo plano.
        // Si falla, queda pendiente en esta tablet para reintentar.
        const currentOpening = resolveCashierOpening(
          registerSnapshotQuery.data?.openingHistory ?? shift.openingHistory,
          user.id,
        );
        const transferAmount =
          paymentSplits.find((split) => transferMethodIds.has(split.methodId))?.amount
          ?? transferencia.monto
          ?? null;
        if (!currentOpening?.id || currentOpening.status !== "abierta") {
          toast.warning(
            "Pago registrado, pero no se pudo asociar la foto a una apertura de caja activa.",
            { duration: 8000 },
          );
        } else {
          iniciarSubidaComprobanteEnSegundoPlano({
            pagoId: transferPaymentId,
            ordenId: orderId,
            sucursalId: activeBranchId,
            usuarioId: user.id,
            shiftId: shift.id,
            openingId: currentOpening.id,
            ordenNumero: orderData.order_number ?? null,
            ordenCodigo: orderData.order_code ?? null,
            monto: transferAmount,
            archivo: transferencia.fotoArchivo,
            onResult: (ok, errorMessage) => {
              qc.invalidateQueries({ queryKey: [COMPROBANTES_PENDIENTES_QUERY_KEY] });
              qc.invalidateQueries({ queryKey: ["completed-payments"] });
              if (ok) return;
              toast.warning(
                errorMessage
                  ? `Pago registrado. Falta subir la foto: ${errorMessage}`
                  : "Pago registrado. Falta subir la foto del comprobante. Revisa Pendientes en Recaudar.",
                { duration: 8000 },
              );
            },
          });
        }
      }

      /** No bloquear el cierre del cobro en snapshot de mesa (lecturas/updates en cadena). */
      void ensureTableSnapshot(orderId);
    },
    onSuccess: (_data, variables) => {
      /** Deferir invalidaciones para que la UI pueda cerrar "Cobrando" y pintar el resultado antes de los refetch. */
      queueMicrotask(() => {
        invalidateOperationalOrderQueries(qc, {
          branchId: activeBranchId,
          includeCompletedPayments: true,
          includeTables: true,
          includePromotions: true,
          includeCurrentShift: true,
          includeCashMovements: true,
          includeCajaSummary: true,
          includeShiftGate: false,
          orderId: variables.orderId,
        });
        toast.success("Pago registrado");
      });
    },
    onError: (err: unknown) => toast.error(mensajeErrorPago(err)),
  });

  const requestPaymentVoid = useMutation({
    mutationFn: async ({ paymentId, orderId, reason, paymentSelections, cashRefundDenoms, refundAmount, refundMethod, cashChangeReturnDenoms }: {
      paymentId: string;
      orderId: string;
      reason: string;
      paymentSelections: PaymentVoidSelectionInput[];
      cashRefundDenoms: CashRefundDenomInput[];
      refundAmount: number;
      refundMethod: PaymentRefundMethod;
      cashChangeReturnDenoms?: CashRefundDenomInput[];
    }) => {
      if (!user) throw new Error("No user");
      const shift = shiftQuery.data;
      if (!shift) throw new Error("No hay turno abierto");

      const { data: validationRows, error: validationError } = await supabase.rpc("can_void_payment", {
        p_payment_id: paymentId,
        p_current_shift_id: shift.id,
        p_user_id: user.id,
      });
      if (validationError) throw validationError;

      const validation = validationRows?.[0];
      if (!validation?.can_void) {
        throw new Error(validation?.error_message || "Este pago no se puede anular");
      }

      void orderId;
      void refundAmount;
      const { data: requestId, error } = await supabase.rpc("request_void_payment", {
        p_payment_id: paymentId,
        p_current_shift_id: shift.id,
        p_reason: reason,
        p_terminal_id: null,
        p_payment_item_selections: paymentSelections.map((sel) => ({
          payment_item_id: sel.paymentEntryId,
          quantity: sel.quantity,
        })),
        p_cash_refund_detail: cashRefundDenoms,
        p_refund_method: refundMethod,
        p_cash_change_return_detail: cashChangeReturnDenoms ?? [],
      });

      if (error) throw error;

      return { requestId: requestId as string };
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["completed-payments"] });
      toast.success("Solicitud de anulacion enviada");
    },
    onError: (err: any) => toast.error(err.message),
  });

  const voidPaymentWithSupervisor = useMutation({
    mutationFn: async ({ paymentId, requestId, reason, supervisorIdentifier, supervisorPassword, paymentSelections, cashRefundDenoms, cashChangeReturnDenoms }: {
      paymentId: string;
      requestId?: string;
      reason: string;
      supervisorIdentifier: string;
      supervisorPassword: string;
      paymentSelections: PaymentVoidSelectionInput[];
      cashRefundDenoms: CashRefundDenomInput[];
      cashChangeReturnDenoms?: CashRefundDenomInput[];
    }) => {
      const shift = shiftQuery.data;
      if (!shift) throw new Error("No hay turno abierto");
      if (!user) throw new Error("No user");

      const { data, error } = await supabase.functions.invoke("void-payment", {
        body: {
          payment_id: paymentId,
          request_id: requestId ?? undefined,
          current_shift_id: shift.id,
          reason: reason,
          supervisor_identifier: supervisorIdentifier,
          supervisor_password: supervisorPassword,
          payment_item_selections: paymentSelections.map((sel) => ({
            payment_item_id: sel.paymentEntryId,
            quantity: sel.quantity,
          })),
          cash_refund_detail: cashRefundDenoms,
          cash_change_return_detail: cashChangeReturnDenoms ?? [],
        },
      });

      if (error || data?.error) {
        let msg = data?.error || error?.message || "Error al procesar la anulación";
        
        // Try to parse error.context if it's a FunctionsHttpError
        if (error && (error as any).context && typeof (error as any).context.json === 'function') {
          try {
             const contextJson = await (error as any).context.json();
             if (contextJson?.error) msg = contextJson.error;
          } catch {
            // Conserva el mensaje original si la respuesta no contiene JSON.
          }
        }
        
        throw new Error(msg);
      }
    },
    onSuccess: () => {
      invalidateOperationalOrderQueries(qc, {
        branchId: activeBranchId,
        includeTables: true,
        includeCompletedPayments: true,
        includeShiftGate: true,
        includeCurrentShift: true,
        includeCashMovements: true,
        includeCajaSummary: true,
      });
      toast.success("Pago anulado exitosamente");
    },
    onError: (err: any) => toast.error(err.message),
  });

  const closeCashRegister = useMutation({
    mutationFn: async ({ notes, counts }: CloseCashRegisterInput = {}) => {
      if (!user) throw new Error("No user");
      const shift = shiftQuery.data;
      if (!shift) throw new Error("No hay turno abierto");

      if (!activeBranchId) throw new Error("No branch selected");

      const opening = resolveCashierOpening(
        registerSnapshotQuery.data?.openingHistory ?? shift.openingHistory,
        user.id,
      );
      const { error } = await supabase.rpc("close_cash_register" as any, {
        p_shift_id: shift.id,
        p_cashier_id: user.id,
        p_branch_id: activeBranchId,
        p_notes: notes ?? null,
        p_counts: counts && counts.length > 0 ? counts : null,
      });
      if (error) throw error;
      return {
        sucursalId: activeBranchId,
        shiftId: shift.id,
        openingId: opening?.id ?? null,
        usuarioId: user.id,
      };
    },
    onSuccess: async (contextoCerrado) => {
      if (contextoCerrado.openingId) {
        try {
          await archivarComprobantesPagoPendientesDeApertura({
            sucursalId: contextoCerrado.sucursalId,
            shiftId: contextoCerrado.shiftId,
            openingId: contextoCerrado.openingId,
            usuarioId: contextoCerrado.usuarioId,
          });
        } catch (error) {
          console.warn("[useCaja] No se pudieron archivar comprobantes pendientes:", error);
        }
      }
      qc.invalidateQueries({ queryKey: [COMPROBANTES_PENDIENTES_QUERY_KEY] });
      qc.invalidateQueries({ queryKey: ["current-shift"] });
      qc.invalidateQueries({ queryKey: ["branch-shift-gate"] });
      toast.success("Caja cerrada");
    },
    onError: (err: any) => toast.error(err.message),
  });

  const annulCashOpening = useMutation({
    mutationFn: async ({ openingId, reason }: { openingId: string; reason: string }) => {
      if (!user) throw new Error("No user");
      const { error } = await supabase.rpc("annul_cash_opening" as any, {
        p_opening_id: openingId,
        p_admin_id: user.id,
        p_reason: reason,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["current-shift"] });
      qc.invalidateQueries({ queryKey: ["branch-shift-gate"] });
      qc.invalidateQueries({ queryKey: ["cashier-method-summary"] });
      toast.success("Apertura anulada");
    },
    onError: (err: any) => toast.error(err.message),
  });

  const registerCashMovement = useMutation({
    mutationFn: async (params: {
      type: "entrada" | "salida" | "cambio_denominacion";
      amount: number;
      reason: string;
      /** Alias usado por `CashRegisterMovementsDialog` / `ShiftSummary`. */
      detail?: CashRegisterMovementDetail | null;
      movement_detail?: CashRegisterMovementDetail | null;
    }) => {
      const shift = shiftQuery.data;
      if (!shift) throw new Error("No hay turno abierto");
      if (!user) throw new Error("No user");

      const movementDetail = params.movement_detail ?? params.detail ?? null;

      const { error } = await supabase.rpc("registrar_movimiento_caja", {
        p_turno_id: shift.id,
        p_tipo: params.type,
        p_monto: params.amount,
        p_motivo: params.reason,
        p_detail: movementDetail as import("@/integrations/supabase/types").Json | null,
      });
      if (error) throw error;
    },
    onSuccess: async (_, variables) => {
      try {
        await Promise.all([
          qc.refetchQueries({ queryKey: ["current-shift", activeBranchId] }),
          qc.refetchQueries({ queryKey: ["cash-register-movements"], exact: false }),
        ]);
      } catch (e) {
        console.warn("[useCaja] Refetch tras movimiento de caja:", e);
      }
      toast.success(variables.type === "cambio_denominacion" ? "Cambio registrado" : "Movimiento registrado");
    },
    onError: (err: any) => toast.error(err.message),
  });

  const takeCajaControl = useMutation({
    mutationFn: async ({ sessionId, shiftId }: { sessionId: string; shiftId?: string }) => {
      const resolvedShiftId = shiftId || shiftQuery.data?.id;
      if (!resolvedShiftId || !user) throw new Error("Faltan datos");

      const { error } = await supabase.rpc("claim_cash_session_slot" as any, {
        p_shift_id: resolvedShiftId,
        p_session_id: sessionId,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["branch-shift-gate"] });
      toast.success("Sesion de Caja activada");
    },
    onError: (err: any) => toast.error(err.message),
  });

  const prepareOrderForRecharge = useCallback(
    async (args: { orderId: string; successorOrderId: string | null }): Promise<PayableOrder | null> => {
      if (!activeBranchId) return null;

      const { data: preparedId, error } = await supabase.rpc("preparar_orden_para_recobro" as any, {
        p_order_id: args.orderId,
        p_successor_hint: args.successorOrderId,
      });
      if (error) {
        console.warn("[useCaja] preparar_orden_para_recobro:", error);
        throw error;
      }

      const targetId = String(preparedId ?? args.orderId);
      if (!targetId) return null;

      const built = await buildPayableOrderById({
        orderId: targetId,
        branchId: activeBranchId,
        workflowMode: activeWorkflowMode,
        forRecharge: true,
      });
      if (built) {
        void qc.invalidateQueries({
          queryKey: ["payable-orders", activeBranchId, activeWorkflowMode, shiftGate?.shiftId ?? "_"],
        });
        return built;
      }

      // Fallback: lista estándar tras preparar en BD.
      const refreshed = await ordersQuery.refetch();
      return (refreshed.data ?? []).find((entry) => entry.id === targetId) ?? null;
    },
    [activeBranchId, activeWorkflowMode, ordersQuery, qc, shiftGate?.shiftId],
  );

  const payableOrdersRefetchInFlightRef = useRef(false);
  const refetchPayableOrdersQuery = ordersQuery.refetch;
  const isFetchingPayableOrders = ordersQuery.isFetching;
  const refetchPayableOrders = useCallback(async () => {
    if (payableOrdersRefetchInFlightRef.current || isFetchingPayableOrders) return;
    payableOrdersRefetchInFlightRef.current = true;
    try {
      await refetchPayableOrdersQuery();
    } finally {
      payableOrdersRefetchInFlightRef.current = false;
    }
  }, [isFetchingPayableOrders, refetchPayableOrdersQuery]);

  return {
    denominations: denomsQuery.data ?? [],
    shift: shiftQuery.data,
    shiftRegisterSnapshot: registerSnapshotQuery.data ?? null,
    isLoadingShift: shiftQuery.isLoading || denomsQuery.isLoading,
    cashRegisterMovements: movementsQuery.data ?? [],
    isLoadingCashRegisterMovements: movementsQuery.isLoading,
    payableOrders: ordersQuery.data ?? [],
    isFetchingPayableOrders,
    refetchPayableOrders,
    paymentMethods: methodsQuery.data ?? [],
    completedPayments: completedPaymentsQuery.data?.rows ?? [],
    completedPaymentsTotal: completedPaymentsQuery.data?.total ?? 0,
    completedPaymentsMethodSummary: completedPaymentsQuery.data?.methodSummary ?? [],
    completedPaymentsCollectedTotal: completedPaymentsQuery.data?.collectedTotal ?? 0,
    isLoadingCompletedPayments: completedPaymentsQuery.isLoading,
    cashierReverseWindowMinutes: cashierReverseWindowQuery.data ?? DEFAULT_CASHIER_REVERSE_WINDOW_MINUTES,
    branchReferenceTableCount: branchTableSettingsQuery.data?.reference_table_count ?? 0,
    captureCandidates: captureCandidatesQuery.data ?? [],
    enabledShiftUsers: enabledShiftUsersQuery.data ?? [],
    isLoadingCaptureCandidates: captureCandidatesQuery.isLoading,
    cashRegisterTemplates: cashRegisterTemplatesQuery.data ?? [],
    pendingCaptureRequests: pendingCaptureRequestsQuery.data ?? [],
    isLoadingPendingCaptureRequests: pendingCaptureRequestsQuery.isLoading,
    refetchPendingCaptureRequests: pendingCaptureRequestsQuery.refetch,
    openCaptureRequest,
    prepareTransferProof: prepareTransferProof.mutateAsync,
    discardPreparedTransferProof: discardPreparedTransferProof.mutateAsync,
    getTransferProofReadiness,
    openCashRegister,
    payOrder,
    requestPaymentVoid,
    voidPaymentWithSupervisor,
    closeCashRegister,
    annulCashOpening,
    registerCashMovement,
    takeCajaControl: takeCajaControl.mutateAsync,
    prepareOrderForRecharge,
  };
}
