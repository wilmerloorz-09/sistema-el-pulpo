-- Modulo Pedidos Express: usuarios internos, sesiones por token, creacion de ordenes EXPRESS.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.usuarios_express (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  usuario text NOT NULL,
  contraseña_hash text NOT NULL,
  nombre text NOT NULL,
  activo boolean NOT NULL DEFAULT true,
  sucursal_predeterminada_id uuid NOT NULL REFERENCES public.branches(id) ON DELETE RESTRICT,
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now(),
  creado_por uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  CONSTRAINT usuarios_express_usuario_lowercase CHECK (usuario = lower(btrim(usuario))),
  CONSTRAINT usuarios_express_usuario_len CHECK (char_length(btrim(usuario)) >= 3)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_usuarios_express_usuario
  ON public.usuarios_express (lower(btrim(usuario)));

CREATE TABLE IF NOT EXISTS public.sesiones_usuario_express (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  usuario_express_id uuid NOT NULL REFERENCES public.usuarios_express(id) ON DELETE CASCADE,
  token_seguro text NOT NULL,
  expira_en timestamptz NOT NULL,
  creado_en timestamptz NOT NULL DEFAULT now(),
  ultimo_uso_en timestamptz NOT NULL DEFAULT now(),
  revocado boolean NOT NULL DEFAULT false
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_sesiones_usuario_express_token
  ON public.sesiones_usuario_express (token_seguro)
  WHERE revocado = false;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS creado_por_usuario_express_id uuid
  REFERENCES public.usuarios_express(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_orders_creado_por_usuario_express
  ON public.orders (creado_por_usuario_express_id)
  WHERE creado_por_usuario_express_id IS NOT NULL;

ALTER TABLE public.usuarios_express ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sesiones_usuario_express ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public._token_seguro_pedidos_express()
RETURNS text
LANGUAGE sql
VOLATILE
SET search_path = public
AS $$
  SELECT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
$$;

CREATE OR REPLACE FUNCTION public._validar_sesion_pedidos_express(p_token_seguro text)
RETURNS TABLE (
  sesion_id uuid,
  usuario_express_id uuid,
  usuario text,
  nombre text,
  sucursal_predeterminada_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row record;
BEGIN
  IF NULLIF(btrim(p_token_seguro), '') IS NULL THEN
    RAISE EXCEPTION 'Sesion invalida.';
  END IF;

  SELECT
    s.id,
    s.usuario_express_id,
    u.usuario,
    u.nombre,
    u.sucursal_predeterminada_id
  INTO v_row
  FROM public.sesiones_usuario_express s
  JOIN public.usuarios_express u ON u.id = s.usuario_express_id
  WHERE s.token_seguro = p_token_seguro
    AND s.revocado = false
    AND s.expira_en > now()
    AND u.activo = true
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sesion expirada o invalida.';
  END IF;

  UPDATE public.sesiones_usuario_express
  SET ultimo_uso_en = now()
  WHERE id = v_row.id;

  sesion_id := v_row.id;
  usuario_express_id := v_row.usuario_express_id;
  usuario := v_row.usuario;
  nombre := v_row.nombre;
  sucursal_predeterminada_id := v_row.sucursal_predeterminada_id;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public._enviar_orden_express_pedidos_interno(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_now timestamptz := now();
  v_draft_count integer := 0;
  v_new_order_number integer;
  v_branch_token text;
  v_date_part text;
  v_seq bigint;
  v_new_order_code text;
  v_try int := 0;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Orden no encontrada.';
  END IF;

  IF v_order.order_type <> 'EXPRESS' THEN
    RAISE EXCEPTION 'Esta operacion solo aplica a ordenes Express.';
  END IF;

  IF v_order.status IN ('PAID', 'KITCHEN_DISPATCHED', 'CANCELLED') THEN
    RAISE EXCEPTION 'No se puede enviar una orden cerrada.';
  END IF;

  SELECT COUNT(*)
  INTO v_draft_count
  FROM public.order_items oi
  WHERE oi.order_id = p_order_id
    AND oi.status = 'DRAFT'
    AND COALESCE(oi.quantity, 0) > 0;

  IF v_draft_count <= 0 THEN
    RAISE EXCEPTION 'No hay items pendientes por enviar.';
  END IF;

  UPDATE public.order_items oi
  SET
    status = 'SENT',
    sent_to_kitchen_at = COALESCE(oi.sent_to_kitchen_at, v_now)
  WHERE oi.order_id = p_order_id
    AND oi.status = 'DRAFT'
    AND COALESCE(oi.quantity, 0) > 0;

  v_new_order_number := v_order.order_number;
  v_new_order_code := v_order.order_code;

  IF v_new_order_number IS NULL THEN
    v_new_order_number := nextval('orders_order_number_seq');
  END IF;

  IF v_new_order_code IS NULL OR btrim(v_new_order_code) = '' THEN
    SELECT COALESCE(replace(display_code, '-', ''), branch_code, 'SUC000')
    INTO v_branch_token
    FROM public.branches
    WHERE id = v_order.branch_id;

    v_date_part := to_char(COALESCE(v_order.created_at, v_now) AT TIME ZONE 'America/Guayaquil', 'YYMMDD');

    LOOP
      v_try := v_try + 1;
      v_seq := public.next_human_sequence('orders_daily', v_order.branch_id, v_date_part);
      v_new_order_code := v_branch_token || v_date_part || '-' || LPAD(v_seq::text, 4, '0');
      EXIT WHEN NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.order_code = v_new_order_code);
      IF v_try >= 50 THEN
        RAISE EXCEPTION 'No se pudo generar order_code unico';
      END IF;
    END LOOP;
  END IF;

  UPDATE public.orders o
  SET
    status = 'SENT_TO_KITCHEN',
    order_number = v_new_order_number,
    order_code = v_new_order_code,
    sent_to_kitchen_at = COALESCE(o.sent_to_kitchen_at, v_now),
    paid_at = NULL,
    dispatched_at = NULL,
    updated_at = v_now
  WHERE o.id = p_order_id;

  PERFORM public.recompute_order_operational_state(p_order_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.iniciar_sesion_usuario_express(
  p_usuario text,
  p_contraseña text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user record;
  v_token text;
  v_sesion_id uuid;
BEGIN
  IF NULLIF(btrim(p_usuario), '') IS NULL OR NULLIF(p_contraseña, '') IS NULL THEN
    RAISE EXCEPTION 'Usuario y contraseña son obligatorios.';
  END IF;

  SELECT u.*
  INTO v_user
  FROM public.usuarios_express u
  WHERE lower(btrim(u.usuario)) = lower(btrim(p_usuario))
  LIMIT 1;

  IF NOT FOUND OR v_user.activo IS NOT TRUE THEN
    RAISE EXCEPTION 'Credenciales invalidas.';
  END IF;

  IF v_user.contraseña_hash IS DISTINCT FROM crypt(p_contraseña, v_user.contraseña_hash) THEN
    RAISE EXCEPTION 'Credenciales invalidas.';
  END IF;

  UPDATE public.sesiones_usuario_express
  SET revocado = true
  WHERE usuario_express_id = v_user.id
    AND revocado = false;

  v_token := public._token_seguro_pedidos_express();

  INSERT INTO public.sesiones_usuario_express (
    usuario_express_id,
    token_seguro,
    expira_en
  )
  VALUES (
    v_user.id,
    v_token,
    now() + interval '12 hours'
  )
  RETURNING id INTO v_sesion_id;

  RETURN jsonb_build_object(
    'token_seguro', v_token,
    'expira_en', (now() + interval '12 hours'),
    'usuario_express_id', v_user.id,
    'usuario', v_user.usuario,
    'nombre', v_user.nombre,
    'sucursal_predeterminada_id', v_user.sucursal_predeterminada_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.cerrar_sesion_usuario_express(p_token_seguro text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.sesiones_usuario_express
  SET revocado = true
  WHERE token_seguro = p_token_seguro
    AND revocado = false;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.obtener_contexto_sesion_express(p_token_seguro text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sesion record;
  v_sucursal record;
BEGIN
  SELECT * INTO v_sesion
  FROM public._validar_sesion_pedidos_express(p_token_seguro)
  LIMIT 1;

  SELECT b.id, b.name
  INTO v_sucursal
  FROM public.branches b
  WHERE b.id = v_sesion.sucursal_predeterminada_id
    AND b.is_active = true;

  RETURN jsonb_build_object(
    'usuario_express_id', v_sesion.usuario_express_id,
    'usuario', v_sesion.usuario,
    'nombre', v_sesion.nombre,
    'sucursal_predeterminada_id', v_sucursal.id,
    'sucursal_predeterminada_nombre', v_sucursal.name
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.listar_sucursales_pedidos_express(p_token_seguro text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._validar_sesion_pedidos_express(p_token_seguro);

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id', b.id, 'name', b.name) ORDER BY b.name)
    FROM public.branches b
    WHERE b.is_active = true
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.obtener_menu_pedidos_express(
  p_token_seguro text,
  p_sucursal_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._validar_sesion_pedidos_express(p_token_seguro);

  IF NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = p_sucursal_id AND b.is_active = true
  ) THEN
    RAISE EXCEPTION 'La sucursal seleccionada no existe o no esta activa.';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', mn.id,
      'branch_id', mn.branch_id,
      'parent_id', mn.parent_id,
      'name', mn.name,
      'qr_name', NULLIF(btrim(COALESCE(mn.qr_name, '')), ''),
      'node_type', mn.node_type::text,
      'menu_scope', mn.menu_scope::text,
      'display_order', mn.display_order,
      'depth', mn.depth,
      'price', mn.price,
      'image_url', mn.image_url,
      'icon', mn.icon,
      'is_active', mn.is_active,
      'legacy_product_id', mn.legacy_product_id,
      'manual_price_enabled', COALESCE(mn.manual_price_enabled, false)
    ) ORDER BY mn.depth, mn.display_order, mn.name)
    FROM public.menu_nodes mn
    WHERE mn.branch_id = p_sucursal_id
      AND mn.menu_scope = 'TAKEOUT'
      AND mn.is_active = true
      AND COALESCE(mn.is_tray_category, false) = false
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.obtener_modificadores_pedidos_express(
  p_token_seguro text,
  p_sucursal_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._validar_sesion_pedidos_express(p_token_seguro);

  IF NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = p_sucursal_id AND b.is_active = true
  ) THEN
    RAISE EXCEPTION 'La sucursal seleccionada no existe o no esta activa.';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'menu_node_id', mnm.node_id,
      'modifier_id', mnm.modifier_id,
      'display_order', mnm.display_order,
      'modifier_name', m.description
    ) ORDER BY mnm.node_id, mnm.display_order, m.description)
    FROM public.menu_node_modifiers mnm
    JOIN public.modifiers m ON m.id = mnm.modifier_id
    WHERE m.branch_id = p_sucursal_id
      AND m.is_active = true
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.crear_orden_pedidos_express(
  p_token_seguro text,
  p_sucursal_id uuid,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sesion record;
  v_shift_id uuid;
  v_order_id uuid;
  v_item jsonb;
  v_node record;
  v_product_id uuid;
  v_qty integer;
  v_unit_price numeric(10,2);
  v_item_id uuid;
  v_modifier_id uuid;
  v_description text;
  v_note text;
  v_items_count integer := 0;
  v_order public.orders%ROWTYPE;
  v_branch_name text;
BEGIN
  SELECT * INTO v_sesion
  FROM public._validar_sesion_pedidos_express(p_token_seguro)
  LIMIT 1;

  IF p_sucursal_id IS NULL THEN
    RAISE EXCEPTION 'La sucursal es obligatoria.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = p_sucursal_id AND b.is_active = true
  ) THEN
    RAISE EXCEPTION 'La sucursal seleccionada no existe o no esta activa.';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Debes agregar al menos un producto al pedido.';
  END IF;

  SELECT cs.id
  INTO v_shift_id
  FROM public.cash_shifts cs
  WHERE cs.branch_id = p_sucursal_id
    AND cs.status = 'OPEN'
  ORDER BY cs.opened_at DESC NULLS LAST, cs.id DESC
  LIMIT 1;

  IF v_shift_id IS NULL THEN
    RAISE EXCEPTION 'No hay turno abierto en la sucursal seleccionada.';
  END IF;

  INSERT INTO public.orders (
    branch_id,
    order_type,
    menu_scope,
    status,
    is_special,
    is_tray_order,
    created_by,
    cash_shift_id,
    creado_por_usuario_express_id,
    total
  )
  VALUES (
    p_sucursal_id,
    'EXPRESS',
    'TAKEOUT',
    'DRAFT',
    false,
    false,
    NULL,
    v_shift_id,
    v_sesion.usuario_express_id,
    0
  )
  RETURNING id INTO v_order_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_qty := GREATEST(1, COALESCE((v_item->>'quantity')::integer, 1));
    v_note := NULLIF(trim(COALESCE(v_item->>'item_note', '')), '');

    SELECT
      mn.id,
      mn.branch_id,
      mn.menu_scope,
      mn.node_type,
      mn.name,
      mn.is_active,
      mn.legacy_product_id,
      mn.price,
      COALESCE(mn.manual_price_enabled, false) AS manual_price_enabled
    INTO v_node
    FROM public.menu_nodes mn
    WHERE mn.id = NULLIF(v_item->>'menu_node_id', '')::uuid
      AND mn.branch_id = p_sucursal_id
      AND mn.menu_scope = 'TAKEOUT'
      AND mn.node_type = 'product'
      AND mn.is_active = true
      AND COALESCE(mn.is_tray_category, false) = false;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Uno de los productos ya no esta disponible en el menu Express.';
    END IF;

    v_product_id := COALESCE(v_node.legacy_product_id, v_node.id);

    IF NOT EXISTS (
      SELECT 1 FROM public.products p
      WHERE p.id = v_product_id AND p.is_active = true
    ) THEN
      RAISE EXCEPTION 'El producto "%" no tiene ficha activa.', v_node.name;
    END IF;

    IF v_node.manual_price_enabled THEN
      v_unit_price := ROUND(COALESCE((v_item->>'unit_price')::numeric, v_node.price, 0), 2);
    ELSE
      v_unit_price := ROUND(COALESCE(v_node.price, 0), 2);
    END IF;

    IF v_unit_price IS NULL OR v_unit_price <= 0 THEN
      RAISE EXCEPTION 'El producto "%" no tiene un precio valido.', v_node.name;
    END IF;

    v_description := COALESCE(NULLIF(trim(v_node.name), ''), 'Producto');

    INSERT INTO public.order_items (
      order_id,
      product_id,
      description_snapshot,
      quantity,
      unit_price,
      total,
      status,
      item_note
    )
    VALUES (
      v_order_id,
      v_product_id,
      v_description,
      v_qty,
      v_unit_price,
      ROUND((v_qty * v_unit_price)::numeric, 2),
      'DRAFT',
      v_note
    )
    RETURNING id INTO v_item_id;

    IF jsonb_typeof(COALESCE(v_item->'modifier_ids', '[]'::jsonb)) = 'array' THEN
      FOR v_modifier_id IN
        SELECT NULLIF(x, '')::uuid
        FROM jsonb_array_elements_text(COALESCE(v_item->'modifier_ids', '[]'::jsonb)) AS x
        WHERE NULLIF(x, '') IS NOT NULL
      LOOP
        IF NOT EXISTS (
          SELECT 1
          FROM public.modifiers m
          WHERE m.id = v_modifier_id
            AND m.branch_id = p_sucursal_id
            AND m.is_active = true
        ) THEN
          RAISE EXCEPTION 'Uno de los modificadores seleccionados no es valido.';
        END IF;

        INSERT INTO public.order_item_modifiers (id, order_item_id, modifier_id)
        VALUES (gen_random_uuid(), v_item_id, v_modifier_id);
      END LOOP;
    END IF;

    v_items_count := v_items_count + 1;
  END LOOP;

  IF v_items_count = 0 THEN
    RAISE EXCEPTION 'Debes agregar al menos un producto al pedido.';
  END IF;

  UPDATE public.orders o
  SET total = COALESCE((
    SELECT ROUND(SUM(oi.total)::numeric, 2)
    FROM public.order_items oi
    WHERE oi.order_id = o.id
      AND oi.status IS DISTINCT FROM 'CANCELLED'
  ), 0)
  WHERE o.id = v_order_id;

  PERFORM public._enviar_orden_express_pedidos_interno(v_order_id);

  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id;
  SELECT b.name INTO v_branch_name FROM public.branches b WHERE b.id = p_sucursal_id;

  RETURN jsonb_build_object(
    'order_id', v_order.id,
    'order_code', v_order.order_code,
    'order_number', v_order.order_number,
    'total', v_order.total,
    'branch_id', p_sucursal_id,
    'branch_name', v_branch_name,
    'status', v_order.status::text
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_listar_usuarios_express()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_global_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Solo administrador global puede consultar usuarios Express.';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', u.id,
      'usuario', u.usuario,
      'nombre', u.nombre,
      'activo', u.activo,
      'sucursal_predeterminada_id', u.sucursal_predeterminada_id,
      'sucursal_predeterminada_nombre', b.name,
      'creado_en', u.creado_en,
      'actualizado_en', u.actualizado_en
    ) ORDER BY u.nombre, u.usuario)
    FROM public.usuarios_express u
    JOIN public.branches b ON b.id = u.sucursal_predeterminada_id
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_crear_usuario_express(
  p_usuario text,
  p_contraseña text,
  p_nombre text,
  p_sucursal_predeterminada_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_global_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Solo administrador global puede crear usuarios Express.';
  END IF;

  IF NULLIF(btrim(p_usuario), '') IS NULL OR NULLIF(p_contraseña, '') IS NULL OR NULLIF(btrim(p_nombre), '') IS NULL THEN
    RAISE EXCEPTION 'Usuario, contraseña y nombre son obligatorios.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = p_sucursal_predeterminada_id AND b.is_active = true
  ) THEN
    RAISE EXCEPTION 'La sucursal predeterminada no es valida.';
  END IF;

  INSERT INTO public.usuarios_express (
    usuario,
    contraseña_hash,
    nombre,
    sucursal_predeterminada_id,
    creado_por
  )
  VALUES (
    lower(btrim(p_usuario)),
    crypt(p_contraseña, gen_salt('bf')),
    btrim(p_nombre),
    p_sucursal_predeterminada_id,
    auth.uid()
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('id', v_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_actualizar_usuario_express(
  p_id uuid,
  p_nombre text,
  p_sucursal_predeterminada_id uuid,
  p_activo boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_global_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Solo administrador global puede actualizar usuarios Express.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.usuarios_express u WHERE u.id = p_id) THEN
    RAISE EXCEPTION 'Usuario Express no encontrado.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = p_sucursal_predeterminada_id AND b.is_active = true
  ) THEN
    RAISE EXCEPTION 'La sucursal predeterminada no es valida.';
  END IF;

  UPDATE public.usuarios_express
  SET
    nombre = btrim(p_nombre),
    sucursal_predeterminada_id = p_sucursal_predeterminada_id,
    activo = COALESCE(p_activo, activo),
    actualizado_en = now()
  WHERE id = p_id;

  IF COALESCE(p_activo, true) = false THEN
    UPDATE public.sesiones_usuario_express
    SET revocado = true
    WHERE usuario_express_id = p_id
      AND revocado = false;
  END IF;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_cambiar_contraseña_usuario_express(
  p_id uuid,
  p_nueva_contraseña text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_global_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Solo administrador global puede cambiar contraseñas Express.';
  END IF;

  IF NULLIF(p_nueva_contraseña, '') IS NULL THEN
    RAISE EXCEPTION 'La nueva contraseña es obligatoria.';
  END IF;

  UPDATE public.usuarios_express
  SET
    contraseña_hash = crypt(p_nueva_contraseña, gen_salt('bf')),
    actualizado_en = now()
  WHERE id = p_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Usuario Express no encontrado.';
  END IF;

  UPDATE public.sesiones_usuario_express
  SET revocado = true
  WHERE usuario_express_id = p_id
    AND revocado = false;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.iniciar_sesion_usuario_express(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.iniciar_sesion_usuario_express(text, text) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.cerrar_sesion_usuario_express(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cerrar_sesion_usuario_express(text) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.obtener_contexto_sesion_express(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.obtener_contexto_sesion_express(text) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.listar_sucursales_pedidos_express(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.listar_sucursales_pedidos_express(text) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.obtener_menu_pedidos_express(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.obtener_menu_pedidos_express(text, uuid) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.obtener_modificadores_pedidos_express(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.obtener_modificadores_pedidos_express(text, uuid) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.crear_orden_pedidos_express(text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.crear_orden_pedidos_express(text, uuid, jsonb) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.admin_listar_usuarios_express() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_listar_usuarios_express() TO authenticated;

REVOKE ALL ON FUNCTION public.admin_crear_usuario_express(text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_crear_usuario_express(text, text, text, uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.admin_actualizar_usuario_express(uuid, text, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_actualizar_usuario_express(uuid, text, uuid, boolean) TO authenticated;

REVOKE ALL ON FUNCTION public.admin_cambiar_contraseña_usuario_express(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_cambiar_contraseña_usuario_express(uuid, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
