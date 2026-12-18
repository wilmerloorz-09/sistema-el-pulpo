-- Lista de solo lectura para el repartidor: lo que envió hoy, sin estado ni acciones.

CREATE OR REPLACE FUNCTION public.listar_pedidos_enviados_express(p_token_seguro text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sesion record;
  v_hoy date;
BEGIN
  SELECT * INTO v_sesion
  FROM public._validar_sesion_pedidos_express(p_token_seguro)
  LIMIT 1;

  v_hoy := (now() AT TIME ZONE 'America/Guayaquil')::date;

  RETURN COALESCE((
    SELECT jsonb_agg(q.pedido ORDER BY q.created_at DESC)
    FROM (
      SELECT
        o.created_at,
        jsonb_build_object(
          'order_id', o.id,
          'order_code', o.order_code,
          'order_number', o.order_number,
          'created_at', o.created_at,
          'total', o.total,
          'branch_name', b.name,
          'items', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'description', oi.description_snapshot,
                'quantity', oi.quantity,
                'total', oi.total,
                'note', NULLIF(btrim(COALESCE(oi.item_note, '')), ''),
                'modifiers', COALESCE((
                  SELECT jsonb_agg(m.description ORDER BY m.description)
                  FROM public.order_item_modifiers oim
                  JOIN public.modifiers m ON m.id = oim.modifier_id
                  WHERE oim.order_item_id = oi.id
                ), '[]'::jsonb)
              )
              ORDER BY oi.created_at, oi.id
            )
            FROM public.order_items oi
            WHERE oi.order_id = o.id
              AND oi.status IS DISTINCT FROM 'CANCELLED'
              AND COALESCE(oi.quantity, 0) > 0
          ), '[]'::jsonb)
        ) AS pedido
      FROM public.orders o
      JOIN public.branches b ON b.id = o.branch_id
      WHERE o.creado_por_usuario_express_id = v_sesion.usuario_express_id
        AND o.order_type = 'EXPRESS'
        AND o.status IS DISTINCT FROM 'DRAFT'
        AND o.status IS DISTINCT FROM 'CANCELLED'
        AND (o.created_at AT TIME ZONE 'America/Guayaquil')::date = v_hoy
    ) q
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.listar_pedidos_enviados_express(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.listar_pedidos_enviados_express(text) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
