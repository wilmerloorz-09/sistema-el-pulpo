import { supabase } from "@/integrations/supabase/client";

export const PEDIDOS_EXPRESS_TOKEN_KEY = "pedidos-express-token";

export type ContextoSesionExpress = {
  usuario_express_id: string;
  usuario: string;
  nombre: string;
  sucursal_predeterminada_id: string;
  sucursal_predeterminada_nombre: string;
};

export type SucursalExpress = {
  id: string;
  name: string;
};

export type MenuNodeExpress = {
  id: string;
  branch_id: string;
  parent_id: string | null;
  name: string;
  qr_name: string | null;
  node_type: string;
  menu_scope: string;
  display_order: number;
  depth: number;
  price: number | null;
  image_url: string | null;
  icon: string | null;
  is_active: boolean;
  legacy_product_id: string | null;
  manual_price_enabled: boolean;
};

export type ModificadorExpress = {
  menu_node_id: string;
  modifier_id: string;
  display_order: number;
  modifier_name: string;
};

export type ItemExpressPayload = {
  menu_node_id: string;
  quantity: number;
  item_note?: string | null;
  unit_price?: number | null;
  modifier_ids?: string[];
};

export type OrdenExpressCreada = {
  order_id: string;
  order_code: string | null;
  order_number: number | null;
  total: number;
  branch_id: string;
  branch_name: string;
  status: string;
};

export type PedidoEnviadoExpressItem = {
  description: string;
  quantity: number;
  total: number;
  note: string | null;
  modifiers: string[];
};

export type PedidoEnviadoExpress = {
  order_id: string;
  order_code: string | null;
  order_number: number | null;
  created_at: string;
  total: number;
  branch_name: string;
  items: PedidoEnviadoExpressItem[];
};

export type UsuarioExpressAdmin = {
  id: string;
  usuario: string;
  nombre: string;
  cedula: string | null;
  nombres: string | null;
  apellidos: string | null;
  telefono: string | null;
  activo: boolean;
  sucursal_predeterminada_id: string;
  sucursal_predeterminada_nombre: string;
  creado_en: string;
  actualizado_en: string;
};

export type SesionExpressIniciada = ContextoSesionExpress & {
  token_seguro: string;
  expira_en: string;
};

function throwRpcError(error: { message?: string } | null, fallback: string): never {
  throw new Error(error?.message || fallback);
}

export function nombreVisibleExpress(node: Pick<MenuNodeExpress, "name" | "node_type" | "qr_name">): string {
  if (node.node_type === "product") {
    const qrName = node.qr_name?.trim();
    if (qrName) return qrName;
  }
  return node.name;
}

export async function iniciarSesionUsuarioExpress(
  usuario: string,
  contraseña: string,
): Promise<SesionExpressIniciada> {
  const { data, error } = await supabase.rpc("iniciar_sesion_usuario_express" as never, {
    p_usuario: usuario,
    p_contraseña: contraseña,
  } as never);
  if (error) throwRpcError(error, "No se pudo iniciar sesión.");
  return data as SesionExpressIniciada;
}

export async function cerrarSesionUsuarioExpress(tokenSeguro: string): Promise<void> {
  const { error } = await supabase.rpc("cerrar_sesion_usuario_express" as never, {
    p_token_seguro: tokenSeguro,
  } as never);
  if (error) throwRpcError(error, "No se pudo cerrar la sesión.");
}

export async function obtenerContextoSesionExpress(tokenSeguro: string): Promise<ContextoSesionExpress> {
  const { data, error } = await supabase.rpc("obtener_contexto_sesion_express" as never, {
    p_token_seguro: tokenSeguro,
  } as never);
  if (error) throwRpcError(error, "Sesión inválida.");
  return data as ContextoSesionExpress;
}

export async function listarSucursalesPedidosExpress(tokenSeguro: string): Promise<SucursalExpress[]> {
  const { data, error } = await supabase.rpc("listar_sucursales_pedidos_express" as never, {
    p_token_seguro: tokenSeguro,
  } as never);
  if (error) throwRpcError(error, "No se pudieron cargar las sucursales.");
  return (data ?? []) as SucursalExpress[];
}

export async function obtenerMenuPedidosExpress(
  tokenSeguro: string,
  sucursalId: string,
): Promise<MenuNodeExpress[]> {
  const { data, error } = await supabase.rpc("obtener_menu_pedidos_express" as never, {
    p_token_seguro: tokenSeguro,
    p_sucursal_id: sucursalId,
  } as never);
  if (error) throwRpcError(error, "No se pudo cargar el menú.");
  return (data ?? []) as MenuNodeExpress[];
}

export async function obtenerModificadoresPedidosExpress(
  tokenSeguro: string,
  sucursalId: string,
): Promise<ModificadorExpress[]> {
  const { data, error } = await supabase.rpc("obtener_modificadores_pedidos_express" as never, {
    p_token_seguro: tokenSeguro,
    p_sucursal_id: sucursalId,
  } as never);
  if (error) throwRpcError(error, "No se pudieron cargar los modificadores.");
  return (data ?? []) as ModificadorExpress[];
}

export async function crearOrdenPedidosExpress(params: {
  tokenSeguro: string;
  sucursalId: string;
  items: ItemExpressPayload[];
}): Promise<OrdenExpressCreada> {
  const { data, error } = await supabase.rpc("crear_orden_pedidos_express" as never, {
    p_token_seguro: params.tokenSeguro,
    p_sucursal_id: params.sucursalId,
    p_items: params.items,
  } as never);
  if (error) throwRpcError(error, "No se pudo crear el pedido.");
  return data as OrdenExpressCreada;
}

export async function listarPedidosEnviadosExpress(tokenSeguro: string): Promise<PedidoEnviadoExpress[]> {
  const { data, error } = await supabase.rpc("listar_pedidos_enviados_express" as never, {
    p_token_seguro: tokenSeguro,
  } as never);
  if (error) throwRpcError(error, "No se pudieron cargar los pedidos enviados.");
  return (data ?? []) as PedidoEnviadoExpress[];
}

export async function adminListarUsuariosExpress(): Promise<UsuarioExpressAdmin[]> {
  const { data, error } = await supabase.rpc("admin_listar_usuarios_express" as never);
  if (error) throwRpcError(error, "No se pudieron listar los usuarios Express.");
  return (data ?? []) as UsuarioExpressAdmin[];
}

export async function adminCrearUsuarioExpress(params: {
  usuario: string;
  contraseña: string;
  cedula: string;
  nombres: string;
  apellidos: string;
  telefono: string;
  sucursalPredeterminadaId: string;
}): Promise<string> {
  const { data, error } = await supabase.rpc("admin_crear_usuario_express" as never, {
    p_usuario: params.usuario,
    p_contraseña: params.contraseña,
    p_cedula: params.cedula,
    p_nombres: params.nombres,
    p_apellidos: params.apellidos,
    p_telefono: params.telefono,
    p_sucursal_predeterminada_id: params.sucursalPredeterminadaId,
  } as never);
  if (error) throwRpcError(error, "No se pudo crear el usuario Express.");
  return (data as { id: string }).id;
}

export async function adminActualizarUsuarioExpress(params: {
  id: string;
  cedula: string;
  nombres: string;
  apellidos: string;
  telefono: string;
  sucursalPredeterminadaId: string;
  activo: boolean;
}): Promise<void> {
  const { error } = await supabase.rpc("admin_actualizar_usuario_express" as never, {
    p_id: params.id,
    p_cedula: params.cedula,
    p_nombres: params.nombres,
    p_apellidos: params.apellidos,
    p_telefono: params.telefono,
    p_sucursal_predeterminada_id: params.sucursalPredeterminadaId,
    p_activo: params.activo,
  } as never);
  if (error) throwRpcError(error, "No se pudo actualizar el usuario Express.");
}

export async function adminCambiarContraseñaUsuarioExpress(id: string, nuevaContraseña: string): Promise<void> {
  const { error } = await supabase.rpc("admin_cambiar_contraseña_usuario_express" as never, {
    p_id: id,
    p_nueva_contraseña: nuevaContraseña,
  } as never);
  if (error) throwRpcError(error, "No se pudo cambiar la contraseña.");
}
